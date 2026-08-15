import { evaluateSlotAccess, type GatingInput } from "@barbershop/shared";
import type { Prisma, PrismaClient, Slot, Subscription, SubscriptionTier } from "@prisma/client";
import { HttpError } from "../errors.js";
import { appendLedger, applyBalanceDelta, fairUseUsed } from "./ledger.js";

type Db = PrismaClient | Prisma.TransactionClient;

type LockedSlot = Slot;

export type NextSlot = {
  id: string;
  startAt: string;
  endAt: string;
  barberId: string;
  barberName: string;
};

export async function loadBookContext(db: Db, userId: string, shopId: string) {
  const sub = await db.subscription.findFirst({
    where: { clientUserId: userId, shopId, status: { not: "CANCELED" } },
    include: { tier: true, shop: true, balances: true },
    orderBy: { createdAt: "desc" },
  });
  if (!sub) throw new HttpError(403, "SUBSCRIPTION_INACTIVE", "No active subscription on this shop.");
  return sub;
}

export async function gatingContext(
  db: Db,
  sub: Subscription & { tier: SubscriptionTier; shop: { dunningGraceDays: number } },
  slot: Pick<Slot, "status" | "startAt" | "availabilityClass" | "excludedTierIds" | "minTierSortOrder" | "holdExpiresAt">,
  now: Date,
): Promise<GatingInput> {
  const balance = await db.entitlementBalance.findUnique({
    where: {
      subscriptionId_periodStart: {
        subscriptionId: sub.id,
        periodStart: sub.currentPeriodStart,
      },
    },
  });
  const windowDays = sub.tier.fairUseWindowDays ?? 7;
  const used = sub.tier.entitlementCuts == null ? await fairUseUsed(db, sub.id, windowDays, now) : 0;
  return {
    now,
    slot,
    tier: {
      id: sub.tier.id,
      sortOrder: sub.tier.sortOrder,
      entitlementCuts: sub.tier.entitlementCuts,
      fairUseMaxBookings: sub.tier.fairUseMaxBookings,
      fairUseWindowDays: sub.tier.fairUseWindowDays,
    },
    subscription: { status: sub.status, pastDueSince: sub.pastDueSince },
    dunningGraceDays: sub.shop.dunningGraceDays,
    remainingCredits: balance?.remaining ?? 0,
    fairUseUsed: used,
  };
}

export async function nextAvailable(
  db: Db,
  shopId: string,
  sub: Subscription & { tier: SubscriptionTier; shop: { dunningGraceDays: number } },
  now: Date,
  limit = 5,
): Promise<NextSlot[]> {
  const candidates = await db.slot.findMany({
    where: {
      shopId,
      status: "OPEN",
      startAt: { gt: now },
      availabilityClass: { not: "WALK_IN_RESERVED" },
    },
    include: { barber: true },
    orderBy: { startAt: "asc" },
    take: 80,
  });
  const out: NextSlot[] = [];
  for (const slot of candidates) {
    const ctx = await gatingContext(db, sub, slot, now);
    const result = evaluateSlotAccess(ctx);
    if (!result.ok) continue;
    out.push({
      id: slot.id,
      startAt: slot.startAt.toISOString(),
      endAt: slot.endAt.toISOString(),
      barberId: slot.barberId,
      barberName: slot.barber.displayName,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function listVisibleSlots(
  db: PrismaClient,
  input: { shopId: string; userId: string; date: string; barberId?: string; timezone: string },
) {
  const sub = await loadBookContext(db, input.userId, input.shopId);
  const { DateTime } = await import("luxon");
  const start = DateTime.fromISO(input.date, { zone: input.timezone }).startOf("day").toUTC().toJSDate();
  const end = DateTime.fromISO(input.date, { zone: input.timezone }).endOf("day").toUTC().toJSDate();
  const now = new Date();
  const slots = await db.slot.findMany({
    where: {
      shopId: input.shopId,
      startAt: { gte: start, lte: end },
      ...(input.barberId ? { barberId: input.barberId } : {}),
    },
    include: { barber: true },
    orderBy: [{ barberId: "asc" }, { startAt: "asc" }],
  });

  const visible = [];
  for (const slot of slots) {
    const ctx = await gatingContext(db, sub, slot, now);
    const result = evaluateSlotAccess(ctx);
    visible.push({
      id: slot.id,
      barberId: slot.barberId,
      barberName: slot.barber.displayName,
      startAt: slot.startAt.toISOString(),
      endAt: slot.endAt.toISOString(),
      availabilityClass: slot.availabilityClass,
      bookable: result.ok,
      reason: result.ok ? null : result.code,
    });
  }

  const bookable = visible.filter((s) => s.bookable);
  return {
    slots: visible.filter((s) => s.availabilityClass !== "WALK_IN_RESERVED"),
    nextAvailable: bookable.length === 0 ? await nextAvailable(db, input.shopId, sub, now) : [],
  };
}

export async function bookSlot(
  db: PrismaClient,
  input: {
    shopId: string;
    userId: string;
    slotId: string;
    idempotencyKey: string;
  },
) {
  const existing = await db.booking.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) return { booking: existing, replay: true };

  try {
    return await db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<LockedSlot[]>`
        SELECT * FROM "Slot" WHERE id = ${input.slotId} AND "shopId" = ${input.shopId} FOR UPDATE
      `;
      const slot = locked[0];
      if (!slot) throw new HttpError(404, "SLOT_UNAVAILABLE", "Slot not found.");

      const sub = await tx.subscription.findFirst({
        where: { clientUserId: input.userId, shopId: input.shopId, status: { not: "CANCELED" } },
        include: { tier: true, shop: true },
        orderBy: { createdAt: "desc" },
      });
      if (!sub) throw new HttpError(403, "SUBSCRIPTION_INACTIVE", "No active subscription on this shop.");

      await tx.$executeRaw`
        SELECT 1 FROM "EntitlementBalance"
        WHERE "subscriptionId" = ${sub.id} AND "periodStart" = ${sub.currentPeriodStart}
        FOR UPDATE
      `;

      const now = new Date();
      const ctx = await gatingContext(tx, sub, slot, now);
      const access = evaluateSlotAccess(ctx);
      if (!access.ok) {
        const suggestions = await nextAvailable(tx, input.shopId, sub, now);
        throw new HttpError(409, access.code, access.message, { nextAvailable: suggestions });
      }

      const booking = await tx.booking.create({
        data: {
          shopId: input.shopId,
          slotId: slot.id,
          clientUserId: input.userId,
          subscriptionId: sub.id,
          barberId: slot.barberId,
          status: "CONFIRMED",
          entitlementConsumed: true,
          idempotencyKey: input.idempotencyKey,
        },
      });

      const updated = await tx.slot.updateMany({
        where: { id: slot.id, status: { in: ["OPEN", "HELD"] } },
        data: { status: "BOOKED", bookingId: booking.id, version: { increment: 1 }, holdExpiresAt: null, holdByUserId: null },
      });
      if (updated.count !== 1) {
        throw new HttpError(409, "SLOT_UNAVAILABLE", "That chair time was just taken.");
      }

      await appendLedger(tx, {
        shopId: input.shopId,
        subscriptionId: sub.id,
        type: "BOOKING_COMMIT",
        delta: sub.tier.entitlementCuts == null ? 0 : -1,
        periodStart: sub.currentPeriodStart,
        periodEnd: sub.currentPeriodEnd,
        bookingId: booking.id,
        idempotencyKey: `ledger:book:${booking.id}`,
        reason: "Booking confirmed",
        createdByUserId: input.userId,
      });

      if (sub.tier.entitlementCuts != null) {
        await applyBalanceDelta(tx, {
          subscriptionId: sub.id,
          periodStart: sub.currentPeriodStart,
          patch: { used: 1, remaining: -1 },
        });
      }

      return { booking, replay: false };
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "P2002") {
      const replay = await db.booking.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (replay) return { booking: replay, replay: true };
      throw new HttpError(409, "SLOT_UNAVAILABLE", "That chair time was just taken.");
    }
    throw err;
  }
}

export async function cancelBooking(
  db: PrismaClient,
  input: { shopId: string; userId: string; bookingId: string; reason?: string; asAdmin?: boolean },
) {
  return db.$transaction(async (tx) => {
    const booking = await tx.booking.findFirst({
      where: { id: input.bookingId, shopId: input.shopId },
      include: { slot: true, subscription: { include: { tier: true, shop: true } } },
    });
    if (!booking) throw new HttpError(404, "NOT_FOUND", "Booking not found.");
    if (!input.asAdmin && booking.clientUserId !== input.userId) {
      throw new HttpError(403, "FORBIDDEN", "Not your booking.");
    }
    if (booking.status !== "CONFIRMED" && booking.status !== "PENDING") {
      throw new HttpError(409, "VALIDATION", "Booking cannot be canceled.");
    }

    await tx.$queryRaw`SELECT * FROM "Slot" WHERE id = ${booking.slotId} FOR UPDATE`;

    const shop = booking.subscription?.shop;
    const lateHours = shop?.lateCancelHours ?? 4;
    const cutoff = new Date(booking.slot.startAt.getTime() - lateHours * 3600_000);
    const late = new Date() > cutoff;

    await tx.booking.update({
      where: { id: booking.id },
      data: {
        status: "CANCELED",
        canceledAt: new Date(),
        cancelReason: input.reason,
        lateCancel: late,
      },
    });
    await tx.slot.update({
      where: { id: booking.slotId },
      data: { status: "OPEN", bookingId: null, version: { increment: 1 } },
    });

    const sub = booking.subscription;
    if (sub && booking.entitlementConsumed) {
      if (late) {
        await appendLedger(tx, {
          shopId: input.shopId,
          subscriptionId: sub.id,
          type: "FORFEIT_LATE_CANCEL",
          delta: 0,
          periodStart: sub.currentPeriodStart,
          periodEnd: sub.currentPeriodEnd,
          bookingId: booking.id,
          idempotencyKey: `ledger:late:${booking.id}`,
          reason: `Canceled inside ${lateHours}h grace window`,
          createdByUserId: input.userId,
        });
        if (sub.tier.entitlementCuts != null) {
          await applyBalanceDelta(tx, {
            subscriptionId: sub.id,
            periodStart: sub.currentPeriodStart,
            patch: { forfeited: 1 },
          });
        }
      } else {
        await appendLedger(tx, {
          shopId: input.shopId,
          subscriptionId: sub.id,
          type: "BOOKING_RESTORE",
          delta: sub.tier.entitlementCuts == null ? 0 : 1,
          periodStart: sub.currentPeriodStart,
          periodEnd: sub.currentPeriodEnd,
          bookingId: booking.id,
          idempotencyKey: `ledger:restore:${booking.id}`,
          reason: "On-time cancellation",
          createdByUserId: input.userId,
        });
        if (sub.tier.entitlementCuts != null) {
          await applyBalanceDelta(tx, {
            subscriptionId: sub.id,
            periodStart: sub.currentPeriodStart,
            patch: { used: -1, remaining: 1 },
          });
        }
        await tx.booking.update({
          where: { id: booking.id },
          data: { entitlementConsumed: false },
        });
      }
    }

    return { late };
  });
}

export async function rescheduleBooking(
  db: PrismaClient,
  input: { shopId: string; userId: string; bookingId: string; slotId: string; idempotencyKey: string },
) {
  const canceled = await cancelBooking(db, {
    shopId: input.shopId,
    userId: input.userId,
    bookingId: input.bookingId,
    reason: "reschedule",
  });
  if (canceled.late) {
    throw new HttpError(
      409,
      "LATE_CANCEL_FORFEIT",
      "Too close to the original time to reschedule without forfeiting a cut. Book a new slot with a remaining credit.",
    );
  }
  return bookSlot(db, {
    shopId: input.shopId,
    userId: input.userId,
    slotId: input.slotId,
    idempotencyKey: input.idempotencyKey,
  });
}

export async function markNoShow(db: PrismaClient, input: { shopId: string; bookingId: string; actorUserId: string }) {
  return db.$transaction(async (tx) => {
    const booking = await tx.booking.findFirst({
      where: { id: input.bookingId, shopId: input.shopId },
      include: { subscription: { include: { tier: true } }, shop: true },
    });
    if (!booking) throw new HttpError(404, "NOT_FOUND", "Booking not found.");
    if (booking.status !== "CONFIRMED") throw new HttpError(409, "VALIDATION", "Only confirmed visits can be no-shows.");

    await tx.booking.update({
      where: { id: booking.id },
      data: { status: "NO_SHOW", noShowAt: new Date() },
    });
    await tx.slot.update({
      where: { id: booking.slotId },
      data: { status: "OPEN", bookingId: null, version: { increment: 1 } },
    });

    if (booking.subscriptionId && booking.subscription) {
      await appendLedger(tx, {
        shopId: input.shopId,
        subscriptionId: booking.subscriptionId,
        type: "FORFEIT_NO_SHOW",
        delta: 0,
        periodStart: booking.subscription.currentPeriodStart,
        periodEnd: booking.subscription.currentPeriodEnd,
        bookingId: booking.id,
        idempotencyKey: `ledger:noshow:${booking.id}`,
        reason: "No-show",
        createdByUserId: input.actorUserId,
      });
      if (booking.subscription.tier.entitlementCuts != null) {
        await applyBalanceDelta(tx, {
          subscriptionId: booking.subscriptionId,
          periodStart: booking.subscription.currentPeriodStart,
          patch: { forfeited: 1 },
        });
      }
    }

    await tx.noShowStrike.create({
      data: {
        shopId: input.shopId,
        clientUserId: booking.clientUserId,
        bookingId: booking.id,
      },
    });
    const strikes = await tx.noShowStrike.count({
      where: { shopId: input.shopId, clientUserId: booking.clientUserId },
    });
    const limit = booking.shop.noShowStrikeLimit;
    if (strikes >= limit) {
      await tx.user.update({ where: { id: booking.clientUserId }, data: { noShowRisk: true } });
    }
    return { strikes, noShowRisk: strikes >= limit };
  });
}
