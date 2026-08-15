import type { PrismaClient } from "@prisma/client";

export async function revenueReport(db: PrismaClient, shopId: string) {
  const subs = await db.subscription.findMany({
    where: { shopId, status: { in: ["ACTIVE", "PAST_DUE", "PAUSED"] } },
    include: { tier: true },
  });
  const byTier = new Map<string, { name: string; subscribers: number; mrrCents: number }>();
  let mrrCents = 0;
  for (const sub of subs) {
    mrrCents += sub.tier.monthlyPriceCents;
    const row = byTier.get(sub.tierId) ?? { name: sub.tier.name, subscribers: 0, mrrCents: 0 };
    row.subscribers += 1;
    row.mrrCents += sub.tier.monthlyPriceCents;
    byTier.set(sub.tierId, row);
  }

  const closed = await db.entitlementBalance.findMany({
    where: { subscription: { shopId } },
    include: { subscription: true },
  });
  const closedOnly = closed.filter((b) => b.periodStart.getTime() < b.subscription.currentPeriodStart.getTime());
  const currentPeriod = await db.entitlementBalance.findMany({
    where: { subscription: { shopId, status: { in: ["ACTIVE", "PAST_DUE", "PAUSED"] } } },
  });

  const closedGranted = closedOnly.reduce((s, b) => s + b.granted + b.carriedIn, 0);
  const closedExpired = closedOnly.reduce((s, b) => s + b.expired, 0);
  const openGranted = currentPeriod.reduce((s, b) => s + b.granted + b.carriedIn, 0);
  const openUsed = currentPeriod.reduce((s, b) => s + b.used, 0);
  const openRemaining = currentPeriod.reduce((s, b) => s + b.remaining, 0);

  const breakageRate = closedGranted === 0 ? 0 : closedExpired / closedGranted;
  const inCycleUnusedRate = openGranted === 0 ? 0 : openRemaining / openGranted;

  return {
    mrrCents,
    subscriberCount: subs.length,
    byTier: [...byTier.entries()].map(([tierId, v]) => ({ tierId, ...v })),
    breakage: {
      closedPeriodsGranted: closedGranted,
      closedPeriodsExpired: closedExpired,
      breakageRate,
      inCycleGranted: openGranted,
      inCycleUsed: openUsed,
      inCycleRemaining: openRemaining,
      inCycleUnusedRate,
    },
  };
}

export async function utilization(db: PrismaClient, shopId: string, from: Date, to: Date) {
  const slots = await db.slot.findMany({
    where: { shopId, startAt: { gte: from, lt: to } },
    include: { barber: true, booking: true },
    orderBy: { startAt: "asc" },
  });
  const hours: Record<
    string,
    { hour: string; open: number; booked: number; walkIn: number; subscriber: number; premium: number }
  > = {};
  for (const slot of slots) {
    const hour = slot.startAt.toISOString().slice(0, 13) + ":00:00.000Z";
    const row = hours[hour] ?? { hour, open: 0, booked: 0, walkIn: 0, subscriber: 0, premium: 0 };
    if (slot.status === "BOOKED" || slot.booking) row.booked += 1;
    else row.open += 1;
    if (slot.availabilityClass === "WALK_IN_RESERVED") row.walkIn += 1;
    if (slot.availabilityClass === "SUBSCRIBER_ONLY") row.subscriber += 1;
    if (slot.availabilityClass === "PREMIUM_PEAK") row.premium += 1;
    hours[hour] = row;
  }
  return { cells: Object.values(hours), slotCount: slots.length };
}

export async function subscriberRoster(db: PrismaClient, shopId: string) {
  const subs = await db.subscription.findMany({
    where: { shopId, status: { not: "CANCELED" } },
    include: {
      client: true,
      tier: true,
      balances: { orderBy: { periodStart: "desc" }, take: 1 },
    },
    orderBy: { createdAt: "desc" },
  });
  const now = Date.now();
  return subs.map((s) => {
    const bal = s.balances[0];
    const elapsed =
      s.currentPeriodEnd.getTime() === s.currentPeriodStart.getTime()
        ? 1
        : (now - s.currentPeriodStart.getTime()) / (s.currentPeriodEnd.getTime() - s.currentPeriodStart.getTime());
    const unused = (bal?.remaining ?? 0) > 0 && (bal?.used ?? 0) === 0 && elapsed > 0.5;
    const churnRisk = s.cancelAtPeriodEnd || s.client.noShowRisk || unused;
    return {
      userId: s.client.id,
      subscriptionId: s.id,
      name: s.client.name,
      email: s.client.email,
      phone: s.client.phone,
      tier: s.tier.name,
      tierId: s.tier.id,
      status: s.status,
      remaining: bal?.remaining ?? 0,
      used: bal?.used ?? 0,
      granted: bal?.granted ?? 0,
      noShowRisk: s.client.noShowRisk,
      cancelAtPeriodEnd: s.cancelAtPeriodEnd,
      churnRisk,
    };
  });
}

export async function barberPerformance(db: PrismaClient, shopId: string, from: Date, to: Date) {
  const barbers = await db.barber.findMany({ where: { shopId, active: true } });
  const out = [];
  for (const barber of barbers) {
    const slots = await db.slot.count({ where: { barberId: barber.id, startAt: { gte: from, lt: to } } });
    const booked = await db.booking.count({
      where: {
        barberId: barber.id,
        createdAt: { gte: from, lt: to },
        status: { in: ["CONFIRMED", "COMPLETED", "NO_SHOW"] },
      },
    });
    const noShows = await db.booking.count({
      where: { barberId: barber.id, status: "NO_SHOW", noShowAt: { gte: from, lt: to } },
    });
    out.push({
      barberId: barber.id,
      name: barber.displayName,
      slots,
      booked,
      utilization: slots === 0 ? 0 : booked / slots,
      noShows,
      noShowRate: booked === 0 ? 0 : noShows / booked,
    });
  }
  return out;
}
