import type { LedgerEntryType, Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "../errors.js";

type Db = PrismaClient | Prisma.TransactionClient;

export async function appendLedger(
  db: Db,
  input: {
    shopId: string;
    subscriptionId: string;
    type: LedgerEntryType;
    delta: number;
    periodStart: Date;
    periodEnd: Date;
    bookingId?: string | null;
    idempotencyKey: string;
    reason?: string;
    createdByUserId?: string | null;
    metadata?: Prisma.InputJsonValue;
  },
) {
  try {
    return await db.entitlementLedgerEntry.create({
      data: {
        shopId: input.shopId,
        subscriptionId: input.subscriptionId,
        type: input.type,
        delta: input.delta,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        bookingId: input.bookingId ?? null,
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
        createdByUserId: input.createdByUserId ?? null,
        metadata: input.metadata ?? {},
      },
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "P2002") {
      const existing = await db.entitlementLedgerEntry.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    throw err;
  }
}

export async function applyBalanceDelta(
  db: Db,
  input: {
    subscriptionId: string;
    periodStart: Date;
    patch: {
      granted?: number;
      used?: number;
      forfeited?: number;
      expired?: number;
      carriedIn?: number;
      remaining?: number;
    };
  },
) {
  const existing = await db.entitlementBalance.findUnique({
    where: {
      subscriptionId_periodStart: {
        subscriptionId: input.subscriptionId,
        periodStart: input.periodStart,
      },
    },
  });

  if (!existing) {
    return db.entitlementBalance.create({
      data: {
        subscriptionId: input.subscriptionId,
        periodStart: input.periodStart,
        granted: input.patch.granted ?? 0,
        used: input.patch.used ?? 0,
        forfeited: input.patch.forfeited ?? 0,
        expired: input.patch.expired ?? 0,
        carriedIn: input.patch.carriedIn ?? 0,
        remaining: input.patch.remaining ?? 0,
        version: 1,
      },
    });
  }

  const remaining = existing.remaining + (input.patch.remaining ?? 0);
  if (remaining < 0) {
    throw new HttpError(409, "NO_CREDIT", "Entitlement balance would go negative.");
  }

  return db.entitlementBalance.update({
    where: {
      subscriptionId_periodStart: {
        subscriptionId: input.subscriptionId,
        periodStart: input.periodStart,
      },
    },
    data: {
      granted: { increment: input.patch.granted ?? 0 },
      used: { increment: input.patch.used ?? 0 },
      forfeited: { increment: input.patch.forfeited ?? 0 },
      expired: { increment: input.patch.expired ?? 0 },
      carriedIn: { increment: input.patch.carriedIn ?? 0 },
      remaining,
      version: { increment: 1 },
    },
  });
}

export async function grantCycleCredits(
  db: Db,
  input: {
    shopId: string;
    subscriptionId: string;
    periodStart: Date;
    periodEnd: Date;
    cuts: number | null;
    actorUserId?: string | null;
    idempotencyKey: string;
  },
) {
  const grant = input.cuts ?? 0;
  await appendLedger(db, {
    shopId: input.shopId,
    subscriptionId: input.subscriptionId,
    type: "CYCLE_GRANT",
    delta: grant,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    idempotencyKey: input.idempotencyKey,
    reason: input.cuts == null ? "Unlimited tier — no monthly credit balance" : "Cycle grant",
    createdByUserId: input.actorUserId,
  });
  if (input.cuts != null) {
    await applyBalanceDelta(db, {
      subscriptionId: input.subscriptionId,
      periodStart: input.periodStart,
      patch: { granted: grant, remaining: grant },
    });
  } else {
    await applyBalanceDelta(db, {
      subscriptionId: input.subscriptionId,
      periodStart: input.periodStart,
      patch: { granted: 0, remaining: 0 },
    });
  }
}

export async function fairUseUsed(
  db: Db,
  subscriptionId: string,
  windowDays: number,
  now: Date,
): Promise<number> {
  const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
  return db.booking.count({
    where: {
      subscriptionId,
      entitlementConsumed: true,
      status: { in: ["CONFIRMED", "COMPLETED", "NO_SHOW"] },
      slot: { startAt: { gte: windowStart } },
    },
  });
}
