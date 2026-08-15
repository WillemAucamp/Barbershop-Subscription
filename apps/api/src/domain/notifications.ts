import type { Prisma, PrismaClient } from "@prisma/client";

export async function enqueueNotification(
  db: PrismaClient,
  input: {
    shopId: string;
    userId: string;
    channel: "WHATSAPP" | "SMS" | "PUSH" | "EMAIL";
    template: string;
    payload: Record<string, unknown>;
    scheduledFor: Date;
    idempotencyKey: string;
  },
) {
  return db.notification.upsert({
    where: { idempotencyKey: input.idempotencyKey },
    create: {
      ...input,
      payload: input.payload as Prisma.InputJsonValue,
    },
    update: {},
  });
}

export async function enqueueBookingReminders(
  db: PrismaClient,
  bookingId: string,
) {
  const booking = await db.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { slot: true, client: true },
  });
  const t24 = new Date(booking.slot.startAt.getTime() - 24 * 3600_000);
  const t2 = new Date(booking.slot.startAt.getTime() - 2 * 3600_000);
  await enqueueNotification(db, {
    shopId: booking.shopId,
    userId: booking.clientUserId,
    channel: "WHATSAPP",
    template: "booking_reminder_24h",
    payload: { bookingId, startAt: booking.slot.startAt.toISOString() },
    scheduledFor: t24,
    idempotencyKey: `notif:24h:${booking.id}`,
  });
  await enqueueNotification(db, {
    shopId: booking.shopId,
    userId: booking.clientUserId,
    channel: "WHATSAPP",
    template: "booking_reminder_2h",
    payload: { bookingId, startAt: booking.slot.startAt.toISOString() },
    scheduledFor: t2,
    idempotencyKey: `notif:2h:${booking.id}`,
  });
}

export interface NotificationAdapter {
  send(n: { channel: string; template: string; payload: unknown; userId: string }): Promise<void>;
}

export class LogNotificationAdapter implements NotificationAdapter {
  async send(n: { channel: string; template: string; payload: unknown; userId: string }) {
    console.log(`[notify:${n.channel}] user=${n.userId} template=${n.template}`, n.payload);
  }
}

export async function dispatchDueNotifications(db: PrismaClient, adapter: NotificationAdapter, now = new Date()) {
  const due = await db.notification.findMany({
    where: { status: "PENDING", scheduledFor: { lte: now } },
    take: 50,
  });
  for (const n of due) {
    try {
      await adapter.send(n);
      await db.notification.update({ where: { id: n.id }, data: { status: "SENT", sentAt: new Date() } });
    } catch {
      await db.notification.update({ where: { id: n.id }, data: { status: "FAILED" } });
    }
  }
  return due.length;
}
