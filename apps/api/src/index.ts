import { buildApp } from "./app.js";
import { prisma } from "./db.js";
import { applyDunningFreeze } from "./domain/billing.js";
import { dispatchDueNotifications, LogNotificationAdapter } from "./domain/notifications.js";

const port = Number(process.env.PORT ?? 3001);

const app = await buildApp();

const adapter = new LogNotificationAdapter();
setInterval(() => {
  dispatchDueNotifications(prisma, adapter).catch((err) => app.log.error(err));
  applyDunningFreeze(prisma).catch((err) => app.log.error(err));
}, 60_000);

await app.listen({ port, host: "0.0.0.0" });
console.log(`API listening on :${port}`);
