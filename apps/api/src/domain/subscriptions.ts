import type { Prisma, PrismaClient, SubscriptionTier } from "@prisma/client";
import { DateTime } from "luxon";
import { HttpError } from "../errors.js";
import { periodEndFromStart } from "../time.js";
import { appendLedger, applyBalanceDelta, grantCycleCredits } from "./ledger.js";

type Db = PrismaClient | Prisma.TransactionClient;

export async function activateSubscription(
  db: Db,
  input: {
    shopId: string;
    clientUserId: string;
    tier: SubscriptionTier;
    actorUserId?: string | null;
    processorCustomerId?: string | null;
    processorSubscriptionId?: string | null;
  },
) {
  const existing = await db.subscription.findFirst({
    where: { shopId: input.shopId, clientUserId: input.clientUserId, status: { not: "CANCELED" } },
  });
  if (existing) return existing;

  const start = DateTime.utc().startOf("minute").toJSDate();
  const end = periodEndFromStart(start);
  const sub = await db.subscription.create({
    data: {
      shopId: input.shopId,
      clientUserId: input.clientUserId,
      tierId: input.tier.id,
      status: "ACTIVE",
      currentPeriodStart: start,
      currentPeriodEnd: end,
      processorCustomerId: input.processorCustomerId,
      processorSubscriptionId: input.processorSubscriptionId,
    },
  });
  await grantCycleCredits(db, {
    shopId: input.shopId,
    subscriptionId: sub.id,
    periodStart: start,
    periodEnd: end,
    cuts: input.tier.entitlementCuts,
    actorUserId: input.actorUserId,
    idempotencyKey: `ledger:grant:${sub.id}:${start.toISOString()}`,
  });
  return sub;
}

export async function changeTier(
  db: PrismaClient,
  input: { shopId: string; userId: string; tierId: string },
) {
  return db.$transaction(async (tx) => {
    const sub = await tx.subscription.findFirst({
      where: { shopId: input.shopId, clientUserId: input.userId, status: { not: "CANCELED" } },
      include: { tier: true },
    });
    if (!sub) throw new HttpError(404, "NOT_FOUND", "No subscription.");
    const next = await tx.subscriptionTier.findFirst({
      where: { id: input.tierId, shopId: input.shopId, active: true },
    });
    if (!next) throw new HttpError(404, "NOT_FOUND", "Tier not found.");
    if (next.id === sub.tierId) return { subscription: sub, mode: "unchanged" as const };

    const upgrade = next.sortOrder > sub.tier.sortOrder;
    if (upgrade) {
      const extra =
        next.entitlementCuts != null && sub.tier.entitlementCuts != null
          ? Math.max(0, next.entitlementCuts - sub.tier.entitlementCuts)
          : 0;
      await tx.subscription.update({
        where: { id: sub.id },
        data: { tierId: next.id, pendingTierId: null, pendingTierEffectiveAt: null, cancelAtPeriodEnd: false },
      });
      if (extra > 0) {
        await appendLedger(tx, {
          shopId: input.shopId,
          subscriptionId: sub.id,
          type: "TIER_CHANGE_PRORATE",
          delta: extra,
          periodStart: sub.currentPeriodStart,
          periodEnd: sub.currentPeriodEnd,
          idempotencyKey: `ledger:upgrade:${sub.id}:${next.id}:${sub.currentPeriodStart.toISOString()}`,
          reason: `Upgrade ${sub.tier.name} → ${next.name}`,
          createdByUserId: input.userId,
        });
        await applyBalanceDelta(tx, {
          subscriptionId: sub.id,
          periodStart: sub.currentPeriodStart,
          patch: { granted: extra, remaining: extra },
        });
      }
      return { subscription: await tx.subscription.findUniqueOrThrow({ where: { id: sub.id } }), mode: "upgraded" as const };
    }

    await tx.subscription.update({
      where: { id: sub.id },
      data: {
        pendingTierId: next.id,
        pendingTierEffectiveAt: sub.currentPeriodEnd,
        cancelAtPeriodEnd: false,
      },
    });
    return { subscription: await tx.subscription.findUniqueOrThrow({ where: { id: sub.id } }), mode: "scheduled_downgrade" as const };
  });
}

export async function requestCancel(
  db: PrismaClient,
  input: { shopId: string; userId: string; confirm: boolean; offeredDowngradeTierId?: string },
) {
  const sub = await db.subscription.findFirst({
    where: { shopId: input.shopId, clientUserId: input.userId, status: { not: "CANCELED" } },
    include: { tier: true },
  });
  if (!sub) throw new HttpError(404, "NOT_FOUND", "No subscription.");
  if (!input.confirm) {
    const cheaper = await db.subscriptionTier.findMany({
      where: { shopId: input.shopId, active: true, sortOrder: { lt: sub.tier.sortOrder } },
      orderBy: { sortOrder: "desc" },
    });
    throw new HttpError(409, "RETENTION_REQUIRED", "Consider a lower tier before canceling.", {
      suggestedTiers: cheaper,
    });
  }
  if (input.offeredDowngradeTierId) {
    return changeTier(db, { shopId: input.shopId, userId: input.userId, tierId: input.offeredDowngradeTierId });
  }
  return db.subscription.update({
    where: { id: sub.id },
    data: { cancelAtPeriodEnd: true, canceledAt: new Date() },
  });
}

export async function rolloverSubscription(
  db: PrismaClient,
  subscriptionId: string,
  now = new Date(),
) {
  return db.$transaction(async (tx) => {
    const sub = await tx.subscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      include: { tier: true, shop: true, balances: true },
    });
    if (sub.currentPeriodEnd > now) return sub;
    if (sub.cancelAtPeriodEnd) {
      return tx.subscription.update({ where: { id: sub.id }, data: { status: "CANCELED" } });
    }

    const prevBalance = sub.balances.find((b) => b.periodStart.getTime() === sub.currentPeriodStart.getTime());
    const leftover = prevBalance?.remaining ?? 0;
    const policy = sub.shop.creditRolloverPolicy;
    let carry = 0;
    let expire = leftover;
    if (sub.tier.entitlementCuts != null) {
      if (policy === "UNLIMITED") {
        carry = leftover;
        expire = 0;
      } else if (policy === "ONE_CYCLE") {
        const alreadyCarried = prevBalance?.carriedIn ?? 0;
        const freshUnused = Math.max(0, leftover - alreadyCarried);
        carry = Math.min(freshUnused, sub.tier.entitlementCuts);
        expire = leftover - carry;
      }
    }

    if (expire > 0) {
      await appendLedger(tx, {
        shopId: sub.shopId,
        subscriptionId: sub.id,
        type: "ROLLOVER_EXPIRE",
        delta: -expire,
        periodStart: sub.currentPeriodStart,
        periodEnd: sub.currentPeriodEnd,
        idempotencyKey: `ledger:expire:${sub.id}:${sub.currentPeriodStart.toISOString()}`,
        reason: "Unused credits expired at cycle end",
      });
      await applyBalanceDelta(tx, {
        subscriptionId: sub.id,
        periodStart: sub.currentPeriodStart,
        patch: { expired: expire, remaining: -expire },
      });
    }

    const nextTierId = sub.pendingTierId ?? sub.tierId;
    const nextTier = nextTierId === sub.tierId ? sub.tier : await tx.subscriptionTier.findUniqueOrThrow({ where: { id: nextTierId } });
    const nextStart = sub.currentPeriodEnd;
    const nextEnd = periodEndFromStart(nextStart);

    await tx.subscription.update({
      where: { id: sub.id },
      data: {
        tierId: nextTier.id,
        pendingTierId: null,
        pendingTierEffectiveAt: null,
        currentPeriodStart: nextStart,
        currentPeriodEnd: nextEnd,
      },
    });

    if (carry > 0) {
      await appendLedger(tx, {
        shopId: sub.shopId,
        subscriptionId: sub.id,
        type: "ROLLOVER_CARRY",
        delta: carry,
        periodStart: nextStart,
        periodEnd: nextEnd,
        idempotencyKey: `ledger:carry:${sub.id}:${nextStart.toISOString()}`,
        reason: "One-cycle rollover",
      });
      await applyBalanceDelta(tx, {
        subscriptionId: sub.id,
        periodStart: nextStart,
        patch: { carriedIn: carry, remaining: carry },
      });
    }

    await grantCycleCredits(tx, {
      shopId: sub.shopId,
      subscriptionId: sub.id,
      periodStart: nextStart,
      periodEnd: nextEnd,
      cuts: nextTier.entitlementCuts,
      idempotencyKey: `ledger:grant:${sub.id}:${nextStart.toISOString()}`,
    });

    return tx.subscription.findUniqueOrThrow({ where: { id: sub.id } });
  });
}

export function prorateUpgradeCents(oldMonthly: number, newMonthly: number, periodStart: Date, periodEnd: Date, now = new Date()) {
  const total = periodEnd.getTime() - periodStart.getTime();
  const left = Math.max(0, periodEnd.getTime() - now.getTime());
  const fraction = total <= 0 ? 0 : left / total;
  return Math.round((newMonthly - oldMonthly) * fraction);
}
