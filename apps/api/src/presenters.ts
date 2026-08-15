import { discountPercent, formatMoney, perCutCents } from "@barbershop/shared";
import type { Shop, SubscriptionTier } from "@prisma/client";

export function presentTier(tier: SubscriptionTier, currency: string) {
  const perCut = perCutCents(tier.monthlyPriceCents, tier.entitlementCuts);
  return {
    id: tier.id,
    name: tier.name,
    sortOrder: tier.sortOrder,
    monthlyPriceCents: tier.monthlyPriceCents,
    monthlyPrice: formatMoney(tier.monthlyPriceCents, currency),
    walkInEquivalentCents: tier.walkInEquivalentCents,
    entitlementCuts: tier.entitlementCuts,
    fairUseMaxBookings: tier.fairUseMaxBookings,
    fairUseWindowDays: tier.fairUseWindowDays,
    isNudgeTarget: tier.isNudgeTarget,
    description: tier.description,
    perCutCents: perCut,
    perCut: perCut != null ? formatMoney(perCut, currency) : "Fair-use unlimited",
    discountPercent: discountPercent(tier.walkInEquivalentCents, perCut),
    unlimited: tier.entitlementCuts == null,
  };
}

export function presentShop(shop: Shop, tiers: SubscriptionTier[]) {
  const branding = (shop.branding ?? {}) as Record<string, unknown>;
  return {
    id: shop.id,
    name: shop.name,
    slug: shop.slug,
    timezone: shop.timezone,
    currency: shop.currency,
    branding,
    defaultWalkInPercent: shop.defaultWalkInPercent,
    lateCancelHours: shop.lateCancelHours,
    creditRolloverPolicy: shop.creditRolloverPolicy,
    tiers: tiers.map((t) => presentTier(t, shop.currency)),
  };
}
