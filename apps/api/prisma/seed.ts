import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { generateSlots } from "../src/domain/slots.js";

const prisma = new PrismaClient();

async function main() {
  const passwordHash = await bcrypt.hash("demo-pass-123", 10);

  await prisma.slotReleaseRule.deleteMany();
  await prisma.entitlementLedgerEntry.deleteMany();
  await prisma.entitlementBalance.deleteMany();
  await prisma.booking.deleteMany();
  await prisma.slot.deleteMany();
  await prisma.subscription.deleteMany();
  await prisma.subscriptionTier.deleteMany();
  await prisma.barberHours.deleteMany();
  await prisma.barber.deleteMany();
  await prisma.shopOperatingHours.deleteMany();
  await prisma.user.deleteMany();
  await prisma.shop.deleteMany();

  const shop = await prisma.shop.create({
    data: {
      name: "Atelier Fade",
      slug: "atelier-fade",
      timezone: "Africa/Johannesburg",
      currency: "ZAR",
      defaultWalkInPercent: 30,
      creditRolloverPolicy: "ONE_CYCLE",
      lateCancelHours: 4,
      branding: {
        tagline: "Membership cuts. Predictable chairs.",
        city: "Sea Point, Cape Town",
        walkInPrice: "R250",
      },
    },
  });

  const hours = [
    { day: 0, closed: true, open: "10:00", close: "14:00" },
    { day: 1, closed: true, open: "09:00", close: "18:00" },
    { day: 2, closed: false, open: "09:00", close: "18:00" },
    { day: 3, closed: false, open: "09:00", close: "18:00" },
    { day: 4, closed: false, open: "09:00", close: "18:00" },
    { day: 5, closed: false, open: "09:00", close: "18:00" },
    { day: 6, closed: false, open: "09:00", close: "17:00" },
  ];
  for (const h of hours) {
    await prisma.shopOperatingHours.create({
      data: {
        shopId: shop.id,
        dayOfWeek: h.day,
        openTime: h.open,
        closeTime: h.close,
        closed: h.closed,
      },
    });
  }

  const owner = await prisma.user.create({
    data: {
      shopId: shop.id,
      email: "owner@atelierfade.co.za",
      name: "Willem du Toit",
      phone: "+27821234567",
      passwordHash,
      role: "SHOP_OWNER",
    },
  });

  const barberSpecs = [
    { name: "Sipho Nkosi", bio: "Fades and tape-ups. 12 years on the chair.", color: "#c4a574" },
    { name: "Maya Abrahams", bio: "Texture, curls, and precise scissor work.", color: "#d9c7b0" },
    { name: "Luca Ferreira", bio: "Classic cuts, hot towel, unhurried.", color: "#8a6a45" },
  ];
  const barbers = [];
  for (const b of barberSpecs) {
    const barber = await prisma.barber.create({
      data: { shopId: shop.id, displayName: b.name, bio: b.bio, accentColor: b.color },
    });
    barbers.push(barber);
    for (const h of hours) {
      await prisma.barberHours.create({
        data: {
          barberId: barber.id,
          dayOfWeek: h.day,
          startTime: h.open,
          endTime: h.close,
          off: h.closed,
        },
      });
    }
  }

  const t1 = await prisma.subscriptionTier.create({
    data: {
      shopId: shop.id,
      name: "Starter",
      sortOrder: 1,
      monthlyPriceCents: 22500,
      walkInEquivalentCents: 25000,
      entitlementCuts: 1,
      isNudgeTarget: false,
      description: "One cut a month — a light discount on the walk-in rate.",
    },
  });
  const t2 = await prisma.subscriptionTier.create({
    data: {
      shopId: shop.id,
      name: "Regular",
      sortOrder: 2,
      monthlyPriceCents: 41500,
      walkInEquivalentCents: 25000,
      entitlementCuts: 2,
      isNudgeTarget: false,
      description: "Two cuts. Better per-cut math, still not the best.",
    },
  });
  const t3 = await prisma.subscriptionTier.create({
    data: {
      shopId: shop.id,
      name: "Member",
      sortOrder: 3,
      monthlyPriceCents: 52500,
      walkInEquivalentCents: 25000,
      entitlementCuts: 3,
      isNudgeTarget: true,
      description: "Three cuts. Strongest per-unit value — the plan most clients should pick.",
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
      isNudgeTarget: false,
      description: "Fair-use unlimited: at most one booking per rolling 7 days. Priced as an anchor.",
    },
  });

  await prisma.slotReleaseRule.createMany({
    data: [
      {
        shopId: shop.id,
        name: "Tue–Thu mornings subscriber-priority",
        priority: 10,
        enabled: true,
        daysOfWeek: [2, 3, 4],
        startTime: "09:00",
        endTime: "12:00",
        setClass: "SUBSCRIBER_ONLY",
        notes: "Fill troughs with prepaid demand.",
      },
      {
        shopId: shop.id,
        name: "Saturday peak — unlimited / walk-in only",
        priority: 20,
        enabled: true,
        daysOfWeek: [6],
        startTime: "10:00",
        endTime: "14:00",
        setClass: "PREMIUM_PEAK",
        minTierSortOrder: 4,
        notes: "Protect Saturday retail. T1–T3 cannot redeem.",
      },
      {
        shopId: shop.id,
        name: "Fri–Sat subscriber cap",
        priority: 30,
        enabled: true,
        daysOfWeek: [5, 6],
        subscriberSlotsPerDay: 8,
        notes: "At most 8 subscriber-eligible slots per barber on weekend days.",
      },
    ],
  });

  const { activateSubscription } = await import("../src/domain/subscriptions.js");

  const clients = [
    { email: "client@example.com", name: "Jordan Patel", tier: t3 },
    { email: "starter@example.com", name: "Alex Mokoena", tier: t1 },
    { email: "unlimited@example.com", name: "Sam Brooks", tier: t4 },
  ];
  for (const c of clients) {
    const u = await prisma.user.create({
      data: {
        shopId: shop.id,
        email: c.email,
        name: c.name,
        passwordHash,
        role: "CLIENT",
      },
    });
    await activateSubscription(prisma, {
      shopId: shop.id,
      clientUserId: u.id,
      tier: c.tier,
      actorUserId: owner.id,
    });
  }

  const gen = await generateSlots(prisma, shop.id);
  console.log(`Seeded Atelier Fade. Owner ${owner.email}. Slots created=${gen.created} updated=${gen.updated}.`);
  console.log("Demo password for all seeded users: demo-pass-123");
  console.log(`Tiers: ${t1.name}, ${t2.name}, ${t3.name} (nudge), ${t4.name}. Barbers: ${barbers.map((b) => b.displayName).join(", ")}`);
}

main()
  .then(() => prisma.$disconnect())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
