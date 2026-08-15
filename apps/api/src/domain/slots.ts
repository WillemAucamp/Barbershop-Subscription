import type { AvailabilityClass, Prisma, PrismaClient, SlotReleaseRule } from "@prisma/client";
import { DateTime } from "luxon";
import { jsWeekday, localDateTime, minutesOfDay } from "../time.js";

type Db = PrismaClient | Prisma.TransactionClient;

function overlaps(
  slotStartMin: number,
  slotEndMin: number,
  ruleStart: string | null,
  ruleEnd: string | null,
): boolean {
  if (!ruleStart && !ruleEnd) return true;
  const rs = ruleStart ? minutesOfDay(ruleStart) : 0;
  const re = ruleEnd ? minutesOfDay(ruleEnd) : 24 * 60;
  return slotStartMin < re && slotEndMin > rs;
}

export function applyRulesToSlot(
  slot: {
    startAt: Date;
    endAt: Date;
    barberId: string;
    availabilityClass: AvailabilityClass;
    excludedTierIds: string[];
    minTierSortOrder: number | null;
  },
  rules: SlotReleaseRule[],
  timezone: string,
): {
  availabilityClass: AvailabilityClass;
  excludedTierIds: string[];
  minTierSortOrder: number | null;
  ruleIds: string[];
  walkInPercentOverride?: number;
  subscriberSlotsPerDay?: number;
} {
  const local = DateTime.fromJSDate(slot.startAt, { zone: "utc" }).setZone(timezone);
  const endLocal = DateTime.fromJSDate(slot.endAt, { zone: "utc" }).setZone(timezone);
  const dow = jsWeekday(local);
  const startMin = local.hour * 60 + local.minute;
  const endMin = endLocal.hour * 60 + endLocal.minute || startMin + 30;

  let availabilityClass = slot.availabilityClass;
  let excludedTierIds = [...slot.excludedTierIds];
  let minTierSortOrder = slot.minTierSortOrder;
  const ruleIds: string[] = [];
  let walkInPercentOverride: number | undefined;
  let subscriberSlotsPerDay: number | undefined;

  const sorted = [...rules].filter((r) => r.enabled).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  for (const rule of sorted) {
    if (rule.daysOfWeek.length && !rule.daysOfWeek.includes(dow)) continue;
    if (rule.barberIds.length && !rule.barberIds.includes(slot.barberId)) continue;
    if (!overlaps(startMin, endMin, rule.startTime, rule.endTime)) continue;

    ruleIds.push(rule.id);
    if (rule.setClass) availabilityClass = rule.setClass;
    if (rule.excludedTierIds.length) excludedTierIds = [...rule.excludedTierIds];
    if (rule.minTierSortOrder != null) minTierSortOrder = rule.minTierSortOrder;
    if (rule.walkInPercentOverride != null) walkInPercentOverride = rule.walkInPercentOverride;
    if (rule.subscriberSlotsPerDay != null) subscriberSlotsPerDay = rule.subscriberSlotsPerDay;
  }

  return {
    availabilityClass,
    excludedTierIds,
    minTierSortOrder,
    ruleIds,
    walkInPercentOverride,
    subscriberSlotsPerDay,
  };
}

function addMinutes(hhmm: string, minutes: number): string {
  const total = minutesOfDay(hhmm) + minutes;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export async function generateSlots(
  db: Db,
  shopId: string,
  fromIsoDate?: string,
): Promise<{ created: number; updated: number }> {
  const shop = await db.shop.findUniqueOrThrow({
    where: { id: shopId },
    include: {
      operatingHours: true,
      releaseRules: true,
      barbers: { where: { active: true }, include: { hours: true } },
    },
  });

  const tz = shop.timezone;
  const start = fromIsoDate
    ? DateTime.fromISO(fromIsoDate, { zone: tz }).startOf("day")
    : DateTime.utc().setZone(tz).startOf("day");
  const end = start.plus({ days: shop.bookingHorizonDays });
  const hoursByDay = new Map(shop.operatingHours.map((h) => [h.dayOfWeek, h]));

  let created = 0;
  let updated = 0;

  type Built = {
    barberId: string;
    startAt: Date;
    endAt: Date;
    availabilityClass: AvailabilityClass;
    excludedTierIds: string[];
    minTierSortOrder: number | null;
    generatedFromRuleIds: string[];
    isoDate: string;
  };

  const built: Built[] = [];
  const dailyCaps = new Map<string, { cap?: number; walkInPct: number }>();

  for (let day = start; day < end; day = day.plus({ days: 1 })) {
    const isoDate = day.toISODate()!;
    const dow = jsWeekday(day);
    const shopHours = hoursByDay.get(dow);
    if (!shopHours || shopHours.closed) continue;

    for (const barber of shop.barbers) {
      const bh = barber.hours.find((h) => h.dayOfWeek === dow);
      if (bh?.off) continue;
      const open = bh?.startTime ?? shopHours.openTime;
      const close = bh?.endTime ?? shopHours.closeTime;

      for (let t = open; minutesOfDay(t) + shop.defaultSlotMinutes <= minutesOfDay(close); t = addMinutes(t, shop.defaultSlotMinutes)) {
        const startAt = localDateTime(tz, isoDate, t).toUTC().toJSDate();
        const endAt = localDateTime(tz, isoDate, addMinutes(t, shop.defaultSlotMinutes)).toUTC().toJSDate();
        const classified = applyRulesToSlot(
          {
            startAt,
            endAt,
            barberId: barber.id,
            availabilityClass: "OPEN_TO_ALL",
            excludedTierIds: [],
            minTierSortOrder: null,
          },
          shop.releaseRules,
          tz,
        );
        built.push({
          barberId: barber.id,
          startAt,
          endAt,
          availabilityClass: classified.availabilityClass,
          excludedTierIds: classified.excludedTierIds,
          minTierSortOrder: classified.minTierSortOrder,
          generatedFromRuleIds: classified.ruleIds,
          isoDate,
        });
        const key = `${barber.id}:${isoDate}`;
        const prev = dailyCaps.get(key) ?? { walkInPct: shop.defaultWalkInPercent };
        dailyCaps.set(key, {
          cap: classified.subscriberSlotsPerDay ?? prev.cap,
          walkInPct: classified.walkInPercentOverride ?? prev.walkInPct,
        });
      }
    }
  }

  const grouped = new Map<string, Built[]>();
  for (const slot of built) {
    const key = `${slot.barberId}:${slot.isoDate}`;
    const list = grouped.get(key) ?? [];
    list.push(slot);
    grouped.set(key, list);
  }

  for (const [key, list] of grouped) {
    list.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
    const meta = dailyCaps.get(key)!;
    const subscriberEligible = list.filter(
      (s) => s.availabilityClass !== "WALK_IN_RESERVED" && s.availabilityClass !== "PREMIUM_PEAK",
    );
    let walkInCount = Math.ceil((list.length * meta.walkInPct) / 100);
    if (meta.cap != null) {
      const excess = Math.max(0, subscriberEligible.length - meta.cap);
      walkInCount = Math.max(walkInCount, excess);
    }
    const toReserve = subscriberEligible.slice(-walkInCount);
    const reserveSet = new Set(toReserve.map((s) => s.startAt.toISOString()));
    for (const slot of list) {
      if (reserveSet.has(slot.startAt.toISOString()) && slot.availabilityClass !== "PREMIUM_PEAK") {
        slot.availabilityClass = "WALK_IN_RESERVED";
      }
    }
  }

  const existing = await db.slot.findMany({
    where: { shopId, startAt: { gte: start.toUTC().toJSDate(), lt: end.toUTC().toJSDate() } },
  });
  const existingByKey = new Map(existing.map((s) => [`${s.barberId}:${s.startAt.toISOString()}`, s]));
  const toCreate = [];
  for (const slot of built) {
    const found = existingByKey.get(`${slot.barberId}:${slot.startAt.toISOString()}`);
    if (!found) {
      toCreate.push({
        shopId,
        barberId: slot.barberId,
        startAt: slot.startAt,
        endAt: slot.endAt,
        availabilityClass: slot.availabilityClass,
        excludedTierIds: slot.excludedTierIds,
        minTierSortOrder: slot.minTierSortOrder,
        generatedFromRuleIds: slot.generatedFromRuleIds,
      });
      created += 1;
      continue;
    }
    if (found.status !== "OPEN") continue;
    await db.slot.update({
      where: { id: found.id },
      data: {
        availabilityClass: slot.availabilityClass,
        excludedTierIds: slot.excludedTierIds,
        minTierSortOrder: slot.minTierSortOrder,
        generatedFromRuleIds: slot.generatedFromRuleIds,
        endAt: slot.endAt,
      },
    });
    updated += 1;
  }
  const chunk = 200;
  for (let i = 0; i < toCreate.length; i += chunk) {
    await db.slot.createMany({ data: toCreate.slice(i, i + chunk) });
  }

  return { created, updated };
}
