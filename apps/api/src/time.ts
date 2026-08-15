import { DateTime } from "luxon";

export function shopNow(timezone: string): DateTime {
  return DateTime.utc().setZone(timezone);
}

export function localDateTime(timezone: string, isoDate: string, hhmm: string): DateTime {
  const [hour, minute] = hhmm.split(":").map(Number);
  const dt = DateTime.fromISO(isoDate, { zone: timezone }).set({
    hour,
    minute,
    second: 0,
    millisecond: 0,
  });
  if (!dt.isValid) throw new Error(`Invalid local datetime ${isoDate} ${hhmm} ${timezone}`);
  return dt;
}

export function minutesOfDay(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function slotLocalParts(startAt: Date, timezone: string) {
  const dt = DateTime.fromJSDate(startAt, { zone: "utc" }).setZone(timezone);
  return {
    isoDate: dt.toISODate()!,
    dayOfWeek: dt.weekday % 7, // luxon 1=Mon..7=Sun → convert to 0=Sun like JS
    minutes: dt.hour * 60 + dt.minute,
    weekdayLuxon: dt.weekday,
  };
}

/** JS getDay() compatible: 0 Sunday … 6 Saturday */
export function jsWeekday(dt: DateTime): number {
  return dt.weekday % 7;
}

export function addDaysIso(isoDate: string, days: number, timezone: string): string {
  return DateTime.fromISO(isoDate, { zone: timezone }).plus({ days }).toISODate()!;
}

export function periodEndFromStart(start: Date, months = 1): Date {
  return DateTime.fromJSDate(start, { zone: "utc" }).plus({ months }).toJSDate();
}
