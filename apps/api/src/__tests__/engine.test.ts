import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { evaluateSlotAccess } from "@barbershop/shared";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { bookSlot, cancelBooking } from "../domain/booking.js";
import { applyDunningFreeze, ingestPaymentEvent, recordManualFailedPayment } from "../domain/billing.js";
import { revenueReport } from "../domain/analytics.js";
import { activateSubscription, changeTier, rolloverSubscription } from "../domain/subscriptions.js";
import { hashPassword } from "../auth.js";

process.env.DATABASE_URL ??= "postgresql://barber:barber@localhost:5432/barbershop_test";
process.env.JWT_SECRET ??= "test-secret";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
execSync("pnpm prisma db push --skip-generate --accept-data-loss", {
  cwd: path.resolve(__dirname, "../.."),
  stdio: "inherit",
  env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
});

const prisma = new PrismaClient();

async function reset() {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "IdempotencyRecord", "Notification", "PaymentEvent", "NoShowStrike", "WaitlistEntry",
      "EntitlementLedgerEntry", "EntitlementBalance", "Booking", "Slot",
      "Subscription", "SubscriptionTier", "BarberHours", "Barber",
      "ShopOperatingHours", "SlotReleaseRule", "User", "Shop"
    RESTART IDENTITY CASCADE
  `);
}

async function shopFixture(opts?: { lateCancelHours?: number; walkIn?: number }) {
  const passwordHash = await hashPassword("demo-pass-123");
  const shop = await prisma.shop.create({
    data: {
      name: "Test Shop",
      slug: `shop-${Math.random().toString(36).slice(2, 8)}`,
      timezone: "Africa/Johannesburg",
      currency: "ZAR",
      lateCancelHours: opts?.lateCancelHours ?? 4,
      defaultWalkInPercent: opts?.walkIn ?? 0,
      dunningGraceDays: 7,
    },
  });
  const t1 = await prisma.subscriptionTier.create({
    data: {
      shopId: shop.id,
      name: "T1",
      sortOrder: 1,
      monthlyPriceCents: 22500,
      walkInEquivalentCents: 25000,
      entitlementCuts: 1,
    },
  });
  const t3 = await prisma.subscriptionTier.create({
    data: {
      shopId: shop.id,
      name: "T3",
      sortOrder: 3,
      monthlyPriceCents: 52500,
      walkInEquivalentCents: 25000,
      entitlementCuts: 3,
      isNudgeTarget: true,
    },
  });
  const t4 = await prisma.subscriptionTier.create({
    data: {
      shopId: shop.id,
      name: "Unlimited",
      sortOrder: 4,
      monthlyPriceCents: 69900,
      walkInEquivalentCents: 25000,
      entitlementCuts: null,
      fairUseMaxBookings: 1,
      fairUseWindowDays: 7,
    },
  });
  const barber = await prisma.barber.create({ data: { shopId: shop.id, displayName: "Test Barber" } });
  const makeUser = async (email: string, role: "CLIENT" | "SHOP_OWNER" = "CLIENT") =>
    prisma.user.create({
      data: { shopId: shop.id, email, name: email, passwordHash, role },
    });
  return { shop, t1, t3, t4, barber, makeUser };
}

async function futureSlot(
  shopId: string,
  barberId: string,
  hoursAhead = 24,
  extra?: { availabilityClass?: "OPEN_TO_ALL" | "PREMIUM_PEAK" | "WALK_IN_RESERVED"; minTierSortOrder?: number },
) {
  const startAt = new Date(Date.now() + hoursAhead * 3600_000);
  startAt.setSeconds(0, 0);
  const endAt = new Date(startAt.getTime() + 30 * 60_000);
  return prisma.slot.create({
    data: {
      shopId,
      barberId,
      startAt,
      endAt,
      availabilityClass: extra?.availabilityClass ?? "OPEN_TO_ALL",
      minTierSortOrder: extra?.minTierSortOrder ?? null,
    },
  });
}

beforeEach(async () => {
  await reset();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("evaluateSlotAccess (pure)", () => {
  it("blocks walk-in reserved and peak below min sort", () => {
    const base = {
      now: new Date("2026-08-15T10:00:00Z"),
      slot: {
        status: "OPEN" as const,
        startAt: new Date("2026-08-16T10:00:00Z"),
        availabilityClass: "WALK_IN_RESERVED" as const,
        excludedTierIds: [] as string[],
        minTierSortOrder: null as number | null,
        holdExpiresAt: null,
      },
      tier: { id: "t1", sortOrder: 1, entitlementCuts: 1, fairUseMaxBookings: null, fairUseWindowDays: null },
      subscription: { status: "ACTIVE" as const, pastDueSince: null },
      dunningGraceDays: 7,
      remainingCredits: 1,
      fairUseUsed: 0,
    };
    expect(evaluateSlotAccess(base).ok).toBe(false);
    const peak = evaluateSlotAccess({
      ...base,
      slot: { ...base.slot, availabilityClass: "PREMIUM_PEAK", minTierSortOrder: 4 },
    });
    expect(peak.ok).toBe(false);
    if (!peak.ok) expect(peak.code).toBe("TIER_NOT_ALLOWED");
  });
});

describe("concurrent booking", () => {
  it("allows exactly one winner for the same slot", async () => {
    const { shop, t3, barber, makeUser } = await shopFixture();
    const a = await makeUser("a@test.com");
    const b = await makeUser("b@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: a.id, tier: t3 });
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: b.id, tier: t3 });
    const slot = await futureSlot(shop.id, barber.id);

    const results = await Promise.allSettled([
      bookSlot(prisma, { shopId: shop.id, userId: a.id, slotId: slot.id, idempotencyKey: "k-a" }),
      bookSlot(prisma, { shopId: shop.id, userId: b.id, slotId: slot.id, idempotencyKey: "k-b" }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await prisma.booking.count()).toBe(1);
    expect(await prisma.entitlementLedgerEntry.count({ where: { type: "BOOKING_COMMIT" } })).toBe(1);
    const locked = await prisma.slot.findUniqueOrThrow({ where: { id: slot.id } });
    expect(locked.status).toBe("BOOKED");
  });
});

describe("entitlement ledger", () => {
  it("refuses a second booking when credits are exhausted", async () => {
    const { shop, t1, barber, makeUser } = await shopFixture();
    const u = await makeUser("one@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t1 });
    const s1 = await futureSlot(shop.id, barber.id, 24);
    const s2 = await futureSlot(shop.id, barber.id, 26);
    await bookSlot(prisma, { shopId: shop.id, userId: u.id, slotId: s1.id, idempotencyKey: "b1" });
    await expect(
      bookSlot(prisma, { shopId: shop.id, userId: u.id, slotId: s2.id, idempotencyKey: "b2" }),
    ).rejects.toMatchObject({ code: "NO_CREDIT" });
  });

  it("restores credit on an on-time cancel", async () => {
    const { shop, t1, barber, makeUser } = await shopFixture();
    const u = await makeUser("cancel@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t1 });
    const slot = await futureSlot(shop.id, barber.id, 48);
    const { booking } = await bookSlot(prisma, {
      shopId: shop.id,
      userId: u.id,
      slotId: slot.id,
      idempotencyKey: "c1",
    });
    const result = await cancelBooking(prisma, {
      shopId: shop.id,
      userId: u.id,
      bookingId: booking.id,
    });
    expect(result.late).toBe(false);
    const sub = await prisma.subscription.findFirstOrThrow({ where: { clientUserId: u.id } });
    const bal = await prisma.entitlementBalance.findUniqueOrThrow({
      where: { subscriptionId_periodStart: { subscriptionId: sub.id, periodStart: sub.currentPeriodStart } },
    });
    expect(bal.remaining).toBe(1);
    expect(bal.used).toBe(0);
    expect((await prisma.slot.findUniqueOrThrow({ where: { id: slot.id } })).status).toBe("OPEN");
  });

  it("forfeits credit on a late cancel", async () => {
    const { shop, t1, barber, makeUser } = await shopFixture({ lateCancelHours: 4 });
    const u = await makeUser("late@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t1 });
    const slot = await futureSlot(shop.id, barber.id, 1);
    const { booking } = await bookSlot(prisma, {
      shopId: shop.id,
      userId: u.id,
      slotId: slot.id,
      idempotencyKey: "late1",
    });
    const result = await cancelBooking(prisma, { shopId: shop.id, userId: u.id, bookingId: booking.id });
    expect(result.late).toBe(true);
    const sub = await prisma.subscription.findFirstOrThrow({ where: { clientUserId: u.id } });
    const bal = await prisma.entitlementBalance.findUniqueOrThrow({
      where: { subscriptionId_periodStart: { subscriptionId: sub.id, periodStart: sub.currentPeriodStart } },
    });
    expect(bal.remaining).toBe(0);
    expect(bal.forfeited).toBe(1);
    expect(await prisma.entitlementLedgerEntry.count({ where: { type: "FORFEIT_LATE_CANCEL" } })).toBe(1);
  });

  it("enforces unlimited fair-use of 1 booking per 7 days", async () => {
    const { shop, t4, barber, makeUser } = await shopFixture();
    const u = await makeUser("unl@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t4 });
    const s1 = await futureSlot(shop.id, barber.id, 24);
    const s2 = await futureSlot(shop.id, barber.id, 30);
    await bookSlot(prisma, { shopId: shop.id, userId: u.id, slotId: s1.id, idempotencyKey: "u1" });
    await expect(
      bookSlot(prisma, { shopId: shop.id, userId: u.id, slotId: s2.id, idempotencyKey: "u2" }),
    ).rejects.toMatchObject({ code: "FAIR_USE_EXCEEDED" });
  });
});

describe("gating", () => {
  it("denies T1 on premium peak Saturday-style slots", async () => {
    const { shop, t1, t4, barber, makeUser } = await shopFixture();
    const limited = await makeUser("lim@test.com");
    const unl = await makeUser("peak@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: limited.id, tier: t1 });
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: unl.id, tier: t4 });
    const peak = await futureSlot(shop.id, barber.id, 24, {
      availabilityClass: "PREMIUM_PEAK",
      minTierSortOrder: 4,
    });
    await expect(
      bookSlot(prisma, { shopId: shop.id, userId: limited.id, slotId: peak.id, idempotencyKey: "p1" }),
    ).rejects.toMatchObject({ code: "TIER_NOT_ALLOWED" });
    const ok = await bookSlot(prisma, {
      shopId: shop.id,
      userId: unl.id,
      slotId: peak.id,
      idempotencyKey: "p2",
    });
    expect(ok.booking.status).toBe("CONFIRMED");
  });

  it("never lets a subscriber book a walk-in reserved slot", async () => {
    const { shop, t3, barber, makeUser } = await shopFixture();
    const u = await makeUser("wi@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t3 });
    const slot = await futureSlot(shop.id, barber.id, 24, { availabilityClass: "WALK_IN_RESERVED" });
    await expect(
      bookSlot(prisma, { shopId: shop.id, userId: u.id, slotId: slot.id, idempotencyKey: "w1" }),
    ).rejects.toMatchObject({ code: "WALK_IN_RESERVED" });
  });
});

describe("idempotency", () => {
  it("replays the same booking for a duplicate key", async () => {
    const { shop, t3, barber, makeUser } = await shopFixture();
    const u = await makeUser("id@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t3 });
    const slot = await futureSlot(shop.id, barber.id, 24);
    const first = await bookSlot(prisma, {
      shopId: shop.id,
      userId: u.id,
      slotId: slot.id,
      idempotencyKey: "same",
    });
    const second = await bookSlot(prisma, {
      shopId: shop.id,
      userId: u.id,
      slotId: slot.id,
      idempotencyKey: "same",
    });
    expect(second.replay).toBe(true);
    expect(second.booking.id).toBe(first.booking.id);
    expect(await prisma.booking.count()).toBe(1);
  });
});

describe("billing and proration", () => {
  it("keeps PAST_DUE bookable inside grace, then pauses", async () => {
    const { shop, t1, barber, makeUser } = await shopFixture();
    const u = await makeUser("bill@test.com");
    const sub = await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t1 });
    await recordManualFailedPayment(prisma, sub.id);
    const slot = await futureSlot(shop.id, barber.id, 24);
    const booked = await bookSlot(prisma, {
      shopId: shop.id,
      userId: u.id,
      slotId: slot.id,
      idempotencyKey: "grace",
    });
    expect(booked.booking.status).toBe("CONFIRMED");

    await prisma.subscription.update({
      where: { id: sub.id },
      data: { pastDueSince: new Date(Date.now() - 8 * 86_400_000) },
    });
    await applyDunningFreeze(prisma);
    const frozen = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
    expect(frozen.status).toBe("PAUSED");
    const s2 = await futureSlot(shop.id, barber.id, 28);
    await expect(
      bookSlot(prisma, { shopId: shop.id, userId: u.id, slotId: s2.id, idempotencyKey: "paused" }),
    ).rejects.toMatchObject({ code: "SUBSCRIPTION_INACTIVE" });
  });

  it("grants extra cuts on mid-cycle upgrade", async () => {
    const { shop, t1, t3, makeUser } = await shopFixture();
    const u = await makeUser("up@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t1 });
    await changeTier(prisma, { shopId: shop.id, userId: u.id, tierId: t3.id });
    const sub = await prisma.subscription.findFirstOrThrow({
      where: { clientUserId: u.id },
      include: { balances: true },
    });
    expect(sub.tierId).toBe(t3.id);
    expect(sub.balances[0].remaining).toBe(3);
    expect(await prisma.entitlementLedgerEntry.count({ where: { type: "TIER_CHANGE_PRORATE" } })).toBe(1);
  });

  it("schedules downgrade for next period without shrinking remaining", async () => {
    const { shop, t1, t3, makeUser } = await shopFixture();
    const u = await makeUser("down@test.com");
    await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t3 });
    const result = await changeTier(prisma, { shopId: shop.id, userId: u.id, tierId: t1.id });
    expect(result.mode).toBe("scheduled_downgrade");
    const sub = await prisma.subscription.findFirstOrThrow({
      where: { clientUserId: u.id },
      include: { balances: true },
    });
    expect(sub.tierId).toBe(t3.id);
    expect(sub.pendingTierId).toBe(t1.id);
    expect(sub.balances[0].remaining).toBe(3);
  });

  it("is idempotent on processor webhook ids", async () => {
    const { shop, t1, makeUser } = await shopFixture();
    const u = await makeUser("wh@test.com");
    const sub = await activateSubscription(prisma, {
      shopId: shop.id,
      clientUserId: u.id,
      tier: t1,
      processorSubscriptionId: "sub_123",
    });
    const event = {
      processor: "STRIPE" as const,
      processorEventId: "evt_1",
      type: "invoice.payment_failed",
      shopId: shop.id,
      payload: { data: { object: { id: "sub_123", subscription: "sub_123" } } },
    };
    await ingestPaymentEvent(prisma, event);
    const again = await ingestPaymentEvent(prisma, event);
    expect(again.replay).toBe(true);
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe("PAST_DUE");
    expect(await prisma.paymentEvent.count()).toBe(1);
  });
});

describe("rollover", () => {
  it("carries unused credits once under ONE_CYCLE", async () => {
    const { shop, t3, makeUser } = await shopFixture();
    const u = await makeUser("roll@test.com");
    const sub = await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t3 });
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { currentPeriodEnd: new Date(Date.now() - 1000) },
    });
    await rolloverSubscription(prisma, sub.id);
    const next = await prisma.subscription.findUniqueOrThrow({
      where: { id: sub.id },
      include: { balances: { orderBy: { periodStart: "desc" } } },
    });
    const latest = next.balances[0];
    expect(latest.carriedIn).toBe(3);
    expect(latest.granted).toBe(3);
    expect(latest.remaining).toBe(6);
  });

  it("expires leftover under EXPIRE policy", async () => {
    const { shop, t3, makeUser } = await shopFixture();
    await prisma.shop.update({ where: { id: shop.id }, data: { creditRolloverPolicy: "EXPIRE" } });
    const u = await makeUser("exp@test.com");
    const sub = await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t3 });
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { currentPeriodEnd: new Date(Date.now() - 1000) },
    });
    await rolloverSubscription(prisma, sub.id);
    expect(await prisma.entitlementLedgerEntry.count({ where: { type: "ROLLOVER_EXPIRE" } })).toBe(1);
    const next = await prisma.subscription.findUniqueOrThrow({
      where: { id: sub.id },
      include: { balances: { orderBy: { periodStart: "desc" } } },
    });
    expect(next.balances[0].carriedIn).toBe(0);
    expect(next.balances[0].remaining).toBe(3);
  });
});

describe("breakage report", () => {
  it("computes expired / granted on a closed period", async () => {
    const { shop, t3, makeUser } = await shopFixture();
    const u = await makeUser("brk@test.com");
    const sub = await activateSubscription(prisma, { shopId: shop.id, clientUserId: u.id, tier: t3 });
    const closedStart = new Date("2026-01-01T00:00:00Z");
    await prisma.entitlementBalance.create({
      data: {
        subscriptionId: sub.id,
        periodStart: closedStart,
        granted: 3,
        used: 1,
        expired: 2,
        remaining: 0,
        forfeited: 0,
        carriedIn: 0,
      },
    });
    const report = await revenueReport(prisma, shop.id);
    expect(report.mrrCents).toBe(52500);
    expect(report.breakage.closedPeriodsGranted).toBe(3);
    expect(report.breakage.closedPeriodsExpired).toBe(2);
    expect(report.breakage.breakageRate).toBeCloseTo(2 / 3);
  });
});
