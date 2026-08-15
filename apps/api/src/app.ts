import { Prisma } from "@prisma/client";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { discountPercent, formatMoney, perCutCents } from "@barbershop/shared";
import { hashPassword, requireAdmin, requireUser, setSession, signToken, verifyPassword } from "./auth.js";
import { prisma } from "./db.js";
import { HttpError } from "./errors.js";
import { barberPerformance, revenueReport, subscriberRoster, utilization } from "./domain/analytics.js";
import {
  applyDunningFreeze,
  ingestPaymentEvent,
  ManualBillingProvider,
  recordManualFailedPayment,
  StripeBillingProvider,
} from "./domain/billing.js";
import {
  bookSlot,
  cancelBooking,
  listVisibleSlots,
  loadBookContext,
  markNoShow,
  rescheduleBooking,
} from "./domain/booking.js";
import { enqueueBookingReminders } from "./domain/notifications.js";
import { generateSlots } from "./domain/slots.js";
import { activateSubscription, changeTier, requestCancel, rolloverSubscription } from "./domain/subscriptions.js";
import { presentShop, presentTier } from "./presenters.js";

const stripe = new StripeBillingProvider();
const manual = new ManualBillingProvider();

function parseIdempotency(header: string | string[] | undefined) {
  const key = Array.isArray(header) ? header[0] : header;
  if (!key) throw new HttpError(400, "VALIDATION", "Idempotency-Key header is required.");
  return key;
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cors, {
    origin: process.env.WEB_ORIGIN ?? true,
    credentials: true,
  });
  await app.register(cookie);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "VALIDATION", message: (err as Error).message } });
    }
    app.log.error(err);
    return reply.status(500).send({ error: { code: "INTERNAL", message: "Unexpected error." } });
  });

  app.get("/health", async () => ({ ok: true }));

  app.get("/v1/shops/:slug", async (req) => {
    const { slug } = req.params as { slug: string };
    const shop = await prisma.shop.findUnique({
      where: { slug },
      include: { tiers: { where: { active: true }, orderBy: { sortOrder: "asc" } } },
    });
    if (!shop) throw new HttpError(404, "NOT_FOUND", "Shop not found.");
    return presentShop(shop, shop.tiers);
  });

  app.get("/v1/shops/:slug/barbers", async (req) => {
    const { slug } = req.params as { slug: string };
    const shop = await prisma.shop.findUnique({ where: { slug } });
    if (!shop) throw new HttpError(404, "NOT_FOUND", "Shop not found.");
    return prisma.barber.findMany({
      where: { shopId: shop.id, active: true },
      select: { id: true, displayName: true, bio: true, accentColor: true },
    });
  });

  app.post("/v1/auth/register", async (req, reply) => {
    const body = z
      .object({
        shopSlug: z.string(),
        name: z.string().min(1),
        email: z.string().email(),
        phone: z.string().optional(),
        password: z.string().min(8),
        tierId: z.string(),
      })
      .parse(req.body);
    const shop = await prisma.shop.findUnique({ where: { slug: body.shopSlug } });
    if (!shop) throw new HttpError(404, "NOT_FOUND", "Shop not found.");
    const tier = await prisma.subscriptionTier.findFirst({
      where: { id: body.tierId, shopId: shop.id, active: true },
    });
    if (!tier) throw new HttpError(400, "VALIDATION", "Choose a valid plan.");
    const exists = await prisma.user.findUnique({
      where: { shopId_email: { shopId: shop.id, email: body.email.toLowerCase() } },
    });
    if (exists) throw new HttpError(409, "VALIDATION", "An account with that email already exists.");
    const user = await prisma.user.create({
      data: {
        shopId: shop.id,
        email: body.email.toLowerCase(),
        name: body.name,
        phone: body.phone,
        passwordHash: await hashPassword(body.password),
        role: "CLIENT",
      },
    });
    await activateSubscription(prisma, {
      shopId: shop.id,
      clientUserId: user.id,
      tier,
      actorUserId: user.id,
    });
    const token = await signToken({ sub: user.id, shopId: shop.id, role: user.role });
    setSession(reply, token);
    return { token, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
  });

  app.post("/v1/auth/login", async (req, reply) => {
    const body = z.object({ shopSlug: z.string(), email: z.string(), password: z.string() }).parse(req.body);
    const shop = await prisma.shop.findUnique({ where: { slug: body.shopSlug } });
    if (!shop) throw new HttpError(404, "NOT_FOUND", "Shop not found.");
    const user = await prisma.user.findUnique({
      where: { shopId_email: { shopId: shop.id, email: body.email.toLowerCase() } },
    });
    if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
      throw new HttpError(401, "UNAUTHENTICATED", "Invalid email or password.");
    }
    const token = await signToken({ sub: user.id, shopId: user.shopId, role: user.role });
    setSession(reply, token);
    return { token, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
  });

  app.post("/v1/auth/logout", async (_req, reply) => {
    reply.clearCookie("bb_session", { path: "/" });
    return { ok: true };
  });

  app.get("/v1/auth/me", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) return { user, shop: null, subscription: null };
    const sub = await prisma.subscription.findFirst({
      where: { clientUserId: user.id, shopId: user.shopId, status: { not: "CANCELED" } },
      include: { tier: true, balances: { orderBy: { periodStart: "desc" }, take: 1 } },
    });
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: user.shopId } });
    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        noShowRisk: user.noShowRisk,
      },
      shop: { id: shop.id, name: shop.name, slug: shop.slug, currency: shop.currency, timezone: shop.timezone },
      subscription: sub
        ? {
            id: sub.id,
            status: sub.status,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
            currentPeriodEnd: sub.currentPeriodEnd,
            pendingTierId: sub.pendingTierId,
            tier: presentTier(sub.tier, shop.currency),
            remaining: sub.balances[0]?.remaining ?? 0,
            used: sub.balances[0]?.used ?? 0,
            granted: sub.balances[0]?.granted ?? 0,
          }
        : null,
    };
  });

  app.get("/v1/slots", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop on this account.");
    const q = z.object({ date: z.string(), barberId: z.string().optional() }).parse(req.query);
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: user.shopId } });
    return listVisibleSlots(prisma, {
      shopId: user.shopId,
      userId: user.id,
      date: q.date,
      barberId: q.barberId,
      timezone: shop.timezone,
    });
  });

  app.post("/v1/bookings", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop on this account.");
    const body = z.object({ slotId: z.string() }).parse(req.body);
    const key = parseIdempotency(req.headers["idempotency-key"]);
    const result = await bookSlot(prisma, {
      shopId: user.shopId,
      userId: user.id,
      slotId: body.slotId,
      idempotencyKey: key,
    });
    if (!result.replay) await enqueueBookingReminders(prisma, result.booking.id);
    return result;
  });

  app.get("/v1/bookings", async (req) => {
    const user = await requireUser(req);
    return prisma.booking.findMany({
      where: { clientUserId: user.id },
      include: { slot: true, barber: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  });

  app.post("/v1/bookings/:id/cancel", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const { id } = req.params as { id: string };
    const body = z.object({ reason: z.string().optional() }).partial().parse(req.body ?? {});
    return cancelBooking(prisma, { shopId: user.shopId, userId: user.id, bookingId: id, reason: body.reason });
  });

  app.post("/v1/bookings/:id/reschedule", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const { id } = req.params as { id: string };
    const body = z.object({ slotId: z.string() }).parse(req.body);
    const key = parseIdempotency(req.headers["idempotency-key"]);
    return rescheduleBooking(prisma, {
      shopId: user.shopId,
      userId: user.id,
      bookingId: id,
      slotId: body.slotId,
      idempotencyKey: key,
    });
  });

  app.post("/v1/waitlist", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const body = z
      .object({
        windowStart: z.string(),
        windowEnd: z.string(),
        preferredBarberId: z.string().optional(),
      })
      .parse(req.body);
    return prisma.waitlistEntry.create({
      data: {
        shopId: user.shopId,
        clientUserId: user.id,
        preferredBarberId: body.preferredBarberId,
        windowStart: new Date(body.windowStart),
        windowEnd: new Date(body.windowEnd),
      },
    });
  });

  app.post("/v1/subscription/change-tier", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const body = z.object({ tierId: z.string() }).parse(req.body);
    return changeTier(prisma, { shopId: user.shopId, userId: user.id, tierId: body.tierId });
  });

  app.post("/v1/subscription/cancel", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const body = z
      .object({ confirm: z.boolean().default(false), offeredDowngradeTierId: z.string().optional() })
      .parse(req.body ?? {});
    return requestCancel(prisma, {
      shopId: user.shopId,
      userId: user.id,
      confirm: body.confirm,
      offeredDowngradeTierId: body.offeredDowngradeTierId,
    });
  });

  app.post("/v1/subscription/resume", async (req) => {
    const user = await requireUser(req);
    if (!user.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const sub = await prisma.subscription.findFirst({
      where: { clientUserId: user.id, shopId: user.shopId, status: { not: "CANCELED" } },
    });
    if (!sub) throw new HttpError(404, "NOT_FOUND", "No subscription.");
    return prisma.subscription.update({
      where: { id: sub.id },
      data: { cancelAtPeriodEnd: false, canceledAt: null },
    });
  });

  app.get("/v1/admin/utilization", async (req) => {
    const admin = await requireAdmin(req);
    if (!admin.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    const q = z.object({ from: z.string(), to: z.string() }).parse(req.query);
    return utilization(prisma, admin.shopId, new Date(q.from), new Date(q.to));
  });

  app.get("/v1/admin/subscribers", async (req) => {
    const admin = await requireAdmin(req);
    if (!admin.shopId) throw new HttpError(400, "VALIDATION", "No shop.");
    return subscriberRoster(prisma, admin.shopId);
  });

  app.get("/v1/admin/tiers", async (req) => {
    const admin = await requireAdmin(req);
    const shop = await prisma.shop.findUniqueOrThrow({ where: { id: admin.shopId! } });
    const tiers = await prisma.subscriptionTier.findMany({
      where: { shopId: admin.shopId! },
      orderBy: { sortOrder: "asc" },
    });
    return tiers.map((t) => presentTier(t, shop.currency));
  });

  app.put("/v1/admin/tiers", async (req) => {
    const admin = await requireAdmin(req);
    const body = z
      .object({
        tiers: z.array(
          z.object({
            id: z.string().optional(),
            name: z.string(),
            sortOrder: z.number(),
            monthlyPriceCents: z.number(),
            walkInEquivalentCents: z.number(),
            entitlementCuts: z.number().nullable(),
            fairUseMaxBookings: z.number().nullable().optional(),
            fairUseWindowDays: z.number().nullable().optional(),
            isNudgeTarget: z.boolean(),
            description: z.string().nullable().optional(),
            active: z.boolean().optional(),
          }),
        ),
      })
      .parse(req.body);
    const saved = [];
    for (const t of body.tiers) {
      const { id, ...fields } = t;
      if (id) {
        saved.push(
          await prisma.subscriptionTier.update({
            where: { id },
            data: { ...fields, shopId: admin.shopId! },
          }),
        );
      } else {
        saved.push(
          await prisma.subscriptionTier.create({
            data: { ...fields, shopId: admin.shopId! },
          }),
        );
      }
    }
    return saved;
  });

  app.get("/v1/admin/rules", async (req) => {
    const admin = await requireAdmin(req);
    return prisma.slotReleaseRule.findMany({ where: { shopId: admin.shopId! }, orderBy: { priority: "asc" } });
  });

  app.put("/v1/admin/rules", async (req) => {
    const admin = await requireAdmin(req);
    const body = z
      .object({
        rules: z.array(
          z.object({
            id: z.string().optional(),
            name: z.string(),
            priority: z.number(),
            enabled: z.boolean().optional(),
            daysOfWeek: z.array(z.number()),
            startTime: z.string().nullable().optional(),
            endTime: z.string().nullable().optional(),
            barberIds: z.array(z.string()).optional(),
            setClass: z.enum(["OPEN_TO_ALL", "SUBSCRIBER_ONLY", "WALK_IN_RESERVED", "PREMIUM_PEAK"]).nullable().optional(),
            subscriberSlotsPerDay: z.number().nullable().optional(),
            excludedTierIds: z.array(z.string()).optional(),
            minTierSortOrder: z.number().nullable().optional(),
            walkInPercentOverride: z.number().nullable().optional(),
            notes: z.string().nullable().optional(),
          }),
        ),
      })
      .parse(req.body);
    await prisma.slotReleaseRule.deleteMany({
      where: { shopId: admin.shopId!, id: { notIn: body.rules.map((r) => r.id).filter(Boolean) as string[] } },
    });
    const saved = [];
    for (const r of body.rules) {
      const { id, ...rest } = r;
      const data = { ...rest, shopId: admin.shopId!, barberIds: r.barberIds ?? [], excludedTierIds: r.excludedTierIds ?? [] };
      if (id) saved.push(await prisma.slotReleaseRule.update({ where: { id }, data }));
      else saved.push(await prisma.slotReleaseRule.create({ data }));
    }
    return saved;
  });

  app.post("/v1/admin/slots/generate", async (req) => {
    const admin = await requireAdmin(req);
    return generateSlots(prisma, admin.shopId!);
  });

  app.get("/v1/admin/reports/revenue", async (req) => {
    const admin = await requireAdmin(req);
    return revenueReport(prisma, admin.shopId!);
  });

  app.get("/v1/admin/barbers/performance", async (req) => {
    const admin = await requireAdmin(req);
    const q = z.object({ from: z.string(), to: z.string() }).parse(req.query);
    return barberPerformance(prisma, admin.shopId!, new Date(q.from), new Date(q.to));
  });

  app.post("/v1/admin/bookings/:id/no-show", async (req) => {
    const admin = await requireAdmin(req);
    const { id } = req.params as { id: string };
    return markNoShow(prisma, { shopId: admin.shopId!, bookingId: id, actorUserId: admin.id });
  });

  app.post("/v1/admin/bookings/:id/complete", async (req) => {
    const admin = await requireAdmin(req);
    const { id } = req.params as { id: string };
    return prisma.booking.update({
      where: { id },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
  });

  app.post("/v1/admin/subscribers/:id/assign-tier", async (req) => {
    const admin = await requireAdmin(req);
    const { id } = req.params as { id: string };
    const body = z.object({ tierId: z.string() }).parse(req.body);
    const user = await prisma.user.findFirst({ where: { id, shopId: admin.shopId! } });
    if (!user) throw new HttpError(404, "NOT_FOUND", "Client not found.");
    const tier = await prisma.subscriptionTier.findFirst({
      where: { id: body.tierId, shopId: admin.shopId! },
    });
    if (!tier) throw new HttpError(404, "NOT_FOUND", "Tier not found.");
    const existing = await prisma.subscription.findFirst({
      where: { clientUserId: user.id, shopId: admin.shopId!, status: { not: "CANCELED" } },
    });
    if (existing) {
      return changeTier(prisma, { shopId: admin.shopId!, userId: user.id, tierId: tier.id });
    }
    return activateSubscription(prisma, {
      shopId: admin.shopId!,
      clientUserId: user.id,
      tier,
      actorUserId: admin.id,
    });
  });

  app.get("/v1/admin/ledger/:subscriptionId", async (req) => {
    const admin = await requireAdmin(req);
    const { subscriptionId } = req.params as { subscriptionId: string };
    return prisma.entitlementLedgerEntry.findMany({
      where: { subscriptionId, shopId: admin.shopId! },
      orderBy: { createdAt: "asc" },
    });
  });

  app.post("/v1/admin/dunning/run", async (req) => {
    await requireAdmin(req);
    return applyDunningFreeze(prisma);
  });

  app.post("/v1/admin/subscriptions/:id/fail-payment", async (req) => {
    const admin = await requireAdmin(req);
    const { id } = req.params as { id: string };
    return recordManualFailedPayment(prisma, id);
  });

  app.post("/v1/admin/subscriptions/:id/rollover", async (req) => {
    await requireAdmin(req);
    const { id } = req.params as { id: string };
    return rolloverSubscription(prisma, id);
  });

  app.put("/v1/admin/shop", async (req) => {
    const admin = await requireAdmin(req);
    const body = z
      .object({
        defaultWalkInPercent: z.number().min(0).max(100).optional(),
        creditRolloverPolicy: z.enum(["EXPIRE", "ONE_CYCLE", "UNLIMITED"]).optional(),
        lateCancelHours: z.number().min(0).optional(),
        dunningGraceDays: z.number().min(0).optional(),
        noShowStrikeLimit: z.number().min(1).optional(),
        branding: z.record(z.unknown()).optional(),
      })
      .parse(req.body);
    return prisma.shop.update({
      where: { id: admin.shopId! },
      data: { ...body, branding: body.branding as Prisma.InputJsonValue | undefined },
    });
  });

  app.post("/v1/webhooks/stripe", async (req) => {
    const event = await stripe.parseWebhook(req.headers as Record<string, string>, JSON.stringify(req.body ?? {}));
    return ingestPaymentEvent(prisma, event);
  });

  app.post("/v1/webhooks/paystack", async () => {
    throw new HttpError(501, "VALIDATION", "Paystack adapter is stubbed — enable when the shop’s processor is Paystack.");
  });

  app.post("/v1/webhooks/yoco", async () => {
    throw new HttpError(501, "VALIDATION", "Yoco adapter is stubbed — enable when the shop’s processor is Yoco.");
  });

  // silence unused import in case tree-shaking flags it
  void discountPercent;
  void formatMoney;
  void perCutCents;
  void loadBookContext;
  void manual;

  return app;
}
