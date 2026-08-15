import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "../errors.js";

export type BillingEvent = {
  processor: "STRIPE" | "PAYSTACK" | "YOCO" | "MANUAL";
  processorEventId: string;
  type: string;
  shopId: string;
  payload: Record<string, unknown>;
};

/**
 * Processor-agnostic billing port. Stripe is the first real adapter;
 * Paystack/Yoco implement the same methods when a shop enables them.
 */
export interface BillingProvider {
  readonly name: BillingEvent["processor"];
  parseWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): Promise<BillingEvent>;
}

export class ManualBillingProvider implements BillingProvider {
  readonly name = "MANUAL" as const;
  async parseWebhook(): Promise<BillingEvent> {
    throw new HttpError(400, "VALIDATION", "Manual billing has no webhooks.");
  }
}

export class StripeBillingProvider implements BillingProvider {
  readonly name = "STRIPE" as const;
  constructor(private secret = process.env.STRIPE_WEBHOOK_SECRET ?? "") {}
  async parseWebhook(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
  ): Promise<BillingEvent> {
    if (!this.secret) {
      throw new HttpError(503, "VALIDATION", "Stripe webhook secret is not configured.");
    }
    const sig = headers["stripe-signature"];
    if (!sig || Array.isArray(sig)) throw new HttpError(400, "VALIDATION", "Missing Stripe signature.");
    const event = JSON.parse(rawBody) as {
      id: string;
      type: string;
      data?: { object?: { metadata?: { shopId?: string } } };
    };
    const shopId = event.data?.object?.metadata?.shopId;
    if (!shopId) throw new HttpError(400, "VALIDATION", "Webhook missing shopId metadata.");
    return {
      processor: "STRIPE",
      processorEventId: event.id,
      type: event.type,
      shopId,
      payload: event as unknown as Record<string, unknown>,
    };
  }
}

export async function ingestPaymentEvent(db: PrismaClient, event: BillingEvent) {
  const dup = await db.paymentEvent.findUnique({ where: { processorEventId: event.processorEventId } });
  if (dup?.processedAt) return { replay: true, event: dup };

  const row = await db.paymentEvent.upsert({
    where: { processorEventId: event.processorEventId },
    create: {
      shopId: event.shopId,
      processor: event.processor,
      processorEventId: event.processorEventId,
      type: event.type,
      payload: event.payload as Prisma.InputJsonValue,
    },
    update: {},
  });

  const processorSubId =
    (event.payload as { data?: { object?: { subscription?: string; id?: string } } }).data?.object?.subscription ??
    (event.payload as { data?: { object?: { id?: string } } }).data?.object?.id;

  const sub = processorSubId
    ? await db.subscription.findFirst({ where: { processorSubscriptionId: String(processorSubId) } })
    : null;

  if (event.type === "invoice.payment_failed" || event.type === "charge.failed") {
    if (sub) {
      await db.subscription.update({
        where: { id: sub.id },
        data: { status: "PAST_DUE", pastDueSince: sub.pastDueSince ?? new Date() },
      });
    }
  }
  if (event.type === "invoice.payment_succeeded" || event.type === "invoice.paid") {
    if (sub) {
      await db.subscription.update({
        where: { id: sub.id },
        data: { status: "ACTIVE", pastDueSince: null },
      });
    }
  }
  if (event.type === "customer.subscription.deleted") {
    if (sub) {
      await db.subscription.update({
        where: { id: sub.id },
        data: { status: "CANCELED", canceledAt: new Date() },
      });
    }
  }

  await db.paymentEvent.update({ where: { id: row.id }, data: { processedAt: new Date() } });
  return { replay: false, event: row };
}

export async function applyDunningFreeze(db: PrismaClient, now = new Date()) {
  const pastDue = await db.subscription.findMany({
    where: { status: "PAST_DUE", pastDueSince: { not: null } },
    include: { shop: true },
  });
  let paused = 0;
  for (const sub of pastDue) {
    if (!sub.pastDueSince) continue;
    const graceMs = sub.shop.dunningGraceDays * 86_400_000;
    if (now.getTime() - sub.pastDueSince.getTime() >= graceMs) {
      await db.subscription.update({ where: { id: sub.id }, data: { status: "PAUSED" } });
      paused += 1;
    }
  }
  return { paused };
}

export async function recordManualFailedPayment(db: PrismaClient, subscriptionId: string) {
  const sub = await db.subscription.findUniqueOrThrow({ where: { id: subscriptionId } });
  return db.subscription.update({
    where: { id: sub.id },
    data: { status: "PAST_DUE", pastDueSince: new Date() },
  });
}
