# API contract

REST, JSON, shop-scoped. Auth: `Authorization: Bearer <jwt>` or `bb_session` cookie. All booking and payment writes require `Idempotency-Key` (UUID). All timestamps are ISO-8601 UTC; the API also returns `shopLocal` wall times.

Base: `/v1`

## Auth

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/auth/register` | Client signup: `{ shopSlug, name, email, phone, password, tierId }` → user + subscription + ledger grant (manual processor) |
| POST | `/v1/auth/login` | `{ shopSlug, email, password }` |
| GET | `/v1/auth/me` | Current user, shop, subscription, remaining credits / fair-use |

## Public catalog

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/shops/:slug` | Branding + active tiers with `perCutCents` and `nudge` |
| GET | `/v1/shops/:slug/barbers` | Active barbers |

## Booking (client)

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/slots?date=YYYY-MM-DD&barberId=` | Filtered to caller tier; includes `nextAvailable` when empty |
| POST | `/v1/bookings` | `{ slotId }` + Idempotency-Key |
| GET | `/v1/bookings` | Caller’s upcoming + past |
| POST | `/v1/bookings/:id/cancel` | Grace-window policy |
| POST | `/v1/bookings/:id/reschedule` | `{ slotId }` — cancel+book in one transaction |
| POST | `/v1/waitlist` | `{ windowStart, windowEnd, preferredBarberId? }` |

## Subscription

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/subscription/change-tier` | `{ tierId }` upgrade now / downgrade next period |
| POST | `/v1/subscription/cancel` | Requires `{ confirm: true, offeredDowngradeTierId? }` retention gate |
| POST | `/v1/subscription/resume` | Undo `cancelAtPeriodEnd` |

## Admin (owner/staff)

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/admin/utilization?from&to` | Chair heatmap: booked / open / walk-in / subscriber by hour |
| GET | `/v1/admin/subscribers` | Roster: tier, usage, remaining, strikes, `noShowRisk`, `churnRisk` |
| GET/PUT | `/v1/admin/tiers` | Configurable catalog |
| GET/PUT | `/v1/admin/rules` | Slot-release rules |
| POST | `/v1/admin/slots/generate` | Rebuild open future inventory |
| GET | `/v1/admin/reports/revenue` | MRR, per-tier, **breakage rate** |
| GET | `/v1/admin/barbers/performance` | Utilization + no-show rate |
| POST | `/v1/admin/bookings/:id/no-show` | Forfeit + strike |
| POST | `/v1/admin/bookings/:id/complete` | |
| POST | `/v1/admin/subscribers/:id/assign-tier` | Manual Phase 1 assignment |
| GET | `/v1/admin/ledger/:subscriptionId` | Audit trail |

## Billing webhooks

| Method | Path | Notes |
|---|---|---|
| POST | `/v1/webhooks/stripe` | Signature verified; `processorEventId` unique |
| POST | `/v1/webhooks/paystack` | Stub |
| POST | `/v1/webhooks/yoco` | Stub |

## Error shape

```json
{ "error": { "code": "SLOT_UNAVAILABLE", "message": "...", "nextAvailable": [] } }
```

Codes: `UNAUTHENTICATED`, `FORBIDDEN`, `VALIDATION`, `SLOT_UNAVAILABLE`, `TIER_NOT_ALLOWED`, `NO_CREDIT`, `FAIR_USE_EXCEEDED`, `SUBSCRIPTION_INACTIVE`, `LATE_CANCEL_FORFEIT`, `IDEMPOTENT_REPLAY`, `RETENTION_REQUIRED`.
