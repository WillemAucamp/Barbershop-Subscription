# Architecture decisions

This document records the irreversible (or expensive-to-change) choices for the Barbershop Subscription Platform. Where the spec was ambiguous, both options and the chosen default are listed. Shop-level config can override operational policies without a code change.

## 1. Multi-tenancy: multi-shop SaaS from day one

| | Option A — single shop | Option B — multi-tenant platform |
|---|---|---|
| Speed | Faster first deploy | Slightly more schema discipline |
| Risk | Retrofitting tenant isolation later is a rewrite | Shop-scoped FKs, slugs, and config from v1 |
| Fit | One owner, one location | Spec already requires per-shop tiers and branding |

**Choice: B.** Every operational table has `shopId`. Auth binds a user to a shop (except platform admin). Tier catalogs, slot-release rules, branding, and billing processor config are shop-scoped.

## 2. Unused credits: one-cycle rollover (configurable)

| | Expire at cycle end | Roll over 1 cycle | Unlimited rollover |
|---|---|---|---|
| Unit economics | Highest breakage | Balanced | Worst (liability grows) |
| Subscriber goodwill | Punitive | Fair | Generous |
| Accounting | Simple | Need carry-in vs new grant | Harder liability tracking |

**Choice: `ONE_CYCLE` as the seeded default**, stored on `Shop.creditRolloverPolicy`. The other two policies are implemented in the rollover job so owners can switch after seeing real breakage.

Carry rule: unused credits from period *N* become `carriedIn` on period *N+1*, capped at one cycle of the current tier’s grant. Credits already carried once expire.

Unlimited tiers do not use a monthly credit balance; they use a rolling fair-use window.

## 3. Late cancel / no-show: configurable grace, default 4 hours

**Choice:** `Shop.lateCancelHours = 4`. Cancel ≥ grace window before `slot.startAt` restores the ledger credit. Inside the window (or a no-show) the credit is forfeited, the slot is released back to inventory, and a strike is recorded. After `Shop.noShowStrikeLimit` (default 3) the client is flagged `noShowRisk` for the owner roster.

## 4. Walk-in vs subscriber capacity: shop default + time-based rules

The spec asks for an explicit business decision. We do **not** hardcode a split.

**Choice:** `Shop.defaultWalkInPercent = 30` as a conservative starting point (protects walk-in retail; 70% of generated slots remain eligible for subscribers unless a rule says otherwise). Owners change this in admin, and **slot-release rules override it by day/time/barber** (e.g. Tue–Thu mornings `SUBSCRIBER_ONLY`, Saturday 10:00–14:00 `PREMIUM_PEAK` excluding tiers 1–3).

## 5. Payments: adapter + Stripe first, manual processor for Phase 1

| | Stripe-only | Adapter (`BillingProvider`) |
|---|---|---|
| SA market | Stripe is available but Paystack/Yoco are common | Swap processor per shop |
| Phase 1 | Blocks scheduling validation on PCI/webhooks | Manual/admin assignment ships first |

**Choice: adapter.** `Shop.paymentProcessor` is `STRIPE | PAYSTACK | YOCO | MANUAL`. Phase 1 uses `MANUAL` (owner assigns a tier; ledger initializes immediately). Stripe webhook handlers and dunning are implemented against the same ledger contract so Phase 2 does not fork entitlement logic. Paystack/Yoco are typed stubs.

Proration (upgrades): charged immediately for unused time on the new tier vs old; extra cuts for the remainder of the cycle are granted as `TIER_CHANGE_PRORATE` ledger entries. Downgrades are scheduled for next period (`pendingTierId`) — never silent mid-cycle entitlement shrinkage.

Dunning: `PAST_DUE` keeps booking access for `Shop.dunningGraceDays` (default 7), then `PAUSED`.

## 6. Notifications: channel-agnostic outbox; WhatsApp-ready adapter

**Choice:** write every reminder/billing/booking event to a `Notification` outbox (`whatsapp | sms | push | email`). A `WhatsAppAdapter` (EasySocial/Meta) is the intended production channel; the default runtime is a `LogAdapter` so Phase 1 does not depend on WhatsApp credentials. Jobs enqueue 24h and 2h reminders.

## 7. Frontend: one React PWA, not React Native yet

| | React Native + separate admin | Mobile-first PWA + admin in one web app |
|---|---|---|
| Native feel | Better | Good enough with install prompt |
| Time-to-validate gating IP | Slow | Fast, one design system |
| Later mobile | Already native | Wrap or add RN when booking UX is proven |

**Choice: PWA + admin** (`apps/web`). API is mobile-ready (JWT Bearer) so a native client can attach later without a backend rewrite.

## 8. Slot concurrency: `SELECT FOR UPDATE` in a transaction

Optimistic `version` checks alone can livelock under two simultaneous clicks. **Choice:** `READ COMMITTED` + row lock on the slot, idempotency key on the booking write, and a unique `(barberId, startAt)` constraint as a last line of defense. Holds (`HELD` + TTL) exist for future checkout flows; the primary book path is a single transaction (open → booked).

## 9. Waitlist vs next-available (Phase 1)

**Choice:** Phase 1 returns **next-available suggestions** when a requested window has no released slots for the caller’s tier. `WaitlistEntry` is in the schema; matching/offer flow is Phase 4.

## 10. Stack

- API: Node.js 22, TypeScript, Fastify, Prisma, PostgreSQL 16
- Web: Vite, React, React Router, Tailwind
- Tests: Vitest against a real Postgres database (`barbershop_test`)
