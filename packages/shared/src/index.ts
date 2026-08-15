export const AVAILABILITY_CLASSES = [
  "OPEN_TO_ALL",
  "SUBSCRIBER_ONLY",
  "WALK_IN_RESERVED",
  "PREMIUM_PEAK",
] as const;
export type AvailabilityClass = (typeof AVAILABILITY_CLASSES)[number];

export const SLOT_STATUSES = ["OPEN", "HELD", "BOOKED", "BLOCKED"] as const;
export type SlotStatus = (typeof SLOT_STATUSES)[number];

export const BOOKING_STATUSES = [
  "PENDING",
  "CONFIRMED",
  "CANCELED",
  "NO_SHOW",
  "COMPLETED",
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const SUBSCRIPTION_STATUSES = [
  "INCOMPLETE",
  "TRIALING",
  "ACTIVE",
  "PAST_DUE",
  "PAUSED",
  "CANCELED",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const LEDGER_TYPES = [
  "CYCLE_GRANT",
  "BOOKING_RESERVE",
  "BOOKING_COMMIT",
  "BOOKING_RESTORE",
  "FORFEIT_LATE_CANCEL",
  "FORFEIT_NO_SHOW",
  "ADMIN_ADJUST",
  "ROLLOVER_CARRY",
  "ROLLOVER_EXPIRE",
  "REFUND",
  "TIER_CHANGE_PRORATE",
] as const;
export type LedgerEntryType = (typeof LEDGER_TYPES)[number];

export const CREDIT_ROLLOVER_POLICIES = ["EXPIRE", "ONE_CYCLE", "UNLIMITED"] as const;
export type CreditRolloverPolicy = (typeof CREDIT_ROLLOVER_POLICIES)[number];

export const USER_ROLES = [
  "PLATFORM_ADMIN",
  "SHOP_OWNER",
  "SHOP_STAFF",
  "BARBER",
  "CLIENT",
] as const;
export type UserRole = (typeof USER_ROLES)[number];

export function perCutCents(monthlyPriceCents: number, entitlementCuts: number | null): number | null {
  if (!entitlementCuts || entitlementCuts <= 0) return null;
  return Math.round(monthlyPriceCents / entitlementCuts);
}

export function discountPercent(walkInEquivalentCents: number, perCut: number | null): number | null {
  if (perCut == null || walkInEquivalentCents <= 0) return null;
  return Math.round((1 - perCut / walkInEquivalentCents) * 100);
}

export function formatMoney(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-ZA", {
      style: "currency",
      currency,
      maximumFractionDigits: 0,
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(0)} ${currency}`;
  }
}

export type GatingDenialCode =
  | "SLOT_UNAVAILABLE"
  | "TIER_NOT_ALLOWED"
  | "NO_CREDIT"
  | "FAIR_USE_EXCEEDED"
  | "SUBSCRIPTION_INACTIVE"
  | "WALK_IN_RESERVED";

export type GatingInput = {
  now: Date;
  slot: {
    status: SlotStatus;
    startAt: Date;
    availabilityClass: AvailabilityClass;
    excludedTierIds: string[];
    minTierSortOrder: number | null;
    holdExpiresAt: Date | null;
  };
  tier: {
    id: string;
    sortOrder: number;
    entitlementCuts: number | null;
    fairUseMaxBookings: number | null;
    fairUseWindowDays: number | null;
  };
  subscription: {
    status: SubscriptionStatus;
    pastDueSince: Date | null;
  };
  dunningGraceDays: number;
  remainingCredits: number;
  fairUseUsed: number;
};

export type GatingResult =
  | { ok: true }
  | { ok: false; code: GatingDenialCode; message: string };

export function evaluateSlotAccess(input: GatingInput): GatingResult {
  const { slot, tier, subscription, now } = input;

  if (slot.status === "BOOKED" || slot.status === "BLOCKED") {
    return { ok: false, code: "SLOT_UNAVAILABLE", message: "That chair time is no longer open." };
  }
  if (slot.status === "HELD" && slot.holdExpiresAt && slot.holdExpiresAt > now) {
    return { ok: false, code: "SLOT_UNAVAILABLE", message: "That chair time is being held." };
  }
  if (slot.startAt <= now) {
    return { ok: false, code: "SLOT_UNAVAILABLE", message: "That slot has already started." };
  }

  const bookable = subscription.status === "ACTIVE" || subscription.status === "TRIALING";
  const pastDueOk =
    subscription.status === "PAST_DUE" &&
    subscription.pastDueSince != null &&
    now.getTime() - subscription.pastDueSince.getTime() < input.dunningGraceDays * 86_400_000;

  if (!bookable && !pastDueOk) {
    return {
      ok: false,
      code: "SUBSCRIPTION_INACTIVE",
      message: "Booking is paused until billing is current.",
    };
  }

  if (slot.availabilityClass === "WALK_IN_RESERVED") {
    return {
      ok: false,
      code: "WALK_IN_RESERVED",
      message: "This chair is held for walk-ins.",
    };
  }

  if (slot.excludedTierIds.includes(tier.id)) {
    return {
      ok: false,
      code: "TIER_NOT_ALLOWED",
      message: "Your plan cannot redeem this slot. Try a quieter window, or the next available below.",
    };
  }

  if (slot.minTierSortOrder != null && tier.sortOrder < slot.minTierSortOrder) {
    return {
      ok: false,
      code: "TIER_NOT_ALLOWED",
      message: "Peak hours are reserved for the unlimited plan.",
    };
  }

  if (slot.availabilityClass === "PREMIUM_PEAK" && slot.minTierSortOrder != null && tier.sortOrder < slot.minTierSortOrder) {
    return {
      ok: false,
      code: "TIER_NOT_ALLOWED",
      message: "Peak hours are reserved for the unlimited plan.",
    };
  }

  const unlimited = tier.entitlementCuts == null;
  if (unlimited) {
    const cap = tier.fairUseMaxBookings ?? 1;
    if (input.fairUseUsed >= cap) {
      return {
        ok: false,
        code: "FAIR_USE_EXCEEDED",
        message: "Fair-use cap reached for this rolling window. The next opening is listed below.",
      };
    }
  } else if (input.remainingCredits < 1) {
    return {
      ok: false,
      code: "NO_CREDIT",
      message: "No cuts left this cycle. Upgrade, or wait for your next billing date.",
    };
  }

  return { ok: true };
}
