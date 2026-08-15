# Data model

Shop-scoped relational model. Every ledger mutation is append-only; `EntitlementBalance` is a materialized view of those entries for the current period (optimistic `version` for concurrent debit).

```mermaid
erDiagram
  Shop ||--o{ User : employs
  Shop ||--o{ Barber : has
  Shop ||--o{ SubscriptionTier : catalogs
  Shop ||--o{ SlotReleaseRule : configures
  Shop ||--o{ ShopOperatingHours : opens
  Shop ||--o{ Subscription : sells
  Shop ||--o{ Slot : inventories
  Shop ||--o{ Booking : accepts

  User ||--o{ Subscription : holds
  SubscriptionTier ||--o{ Subscription : prices
  Subscription ||--o{ EntitlementLedgerEntry : audits
  Subscription ||--o| EntitlementBalance : materializes

  Barber ||--o{ BarberHours : works
  Barber ||--o{ Slot : offers
  Slot ||--o| Booking : reserved_by
  Booking }o--o| Subscription : consumes
  Booking ||--o{ EntitlementLedgerEntry : caused_by
```

## Core entities

| Entity | Responsibility |
|---|---|
| `Shop` | Tenant. Timezone, currency, rollover/late-cancel/dunning defaults, walk-in %, processor. |
| `User` | Owner, staff, barber, or client. Unique email per shop. `noShowRisk` flag. |
| `Barber` | Bookable resource (chair). Weekly hours overlay shop hours. |
| `SubscriptionTier` | Configurable entitlement + price + decoy (`isNudgeTarget`). `entitlementCuts = null` means unlimited. |
| `Subscription` | Current tier, period window, processor IDs, scheduled downgrade. |
| `EntitlementLedgerEntry` | Immutable credit/debit with `idempotencyKey` and cause enum. |
| `EntitlementBalance` | Period snapshot: granted / used / forfeited / expired / carriedIn / remaining. |
| `Slot` | Atomic inventory unit. Class, optional tier exclusions, hold TTL, `version`. Unique `(barberId, startAt)`. |
| `SlotReleaseRule` | Declarative matcher → class / daily subscriber cap / excluded tiers / walk-in override. |
| `Booking` | Reservation bound to one slot. Idempotent create. |
| `WaitlistEntry` | Phase 4 placeholder. |
| `PaymentEvent` | Processor webhook log (exactly-once via `processorEventId`). |
| `Notification` | Outbox for WhatsApp/SMS/push/email. |
| `IdempotencyRecord` | HTTP write replay protection. |
| `NoShowStrike` | Feeds roster risk flag. |

## Entitlement math (limited tiers)

```
remaining = granted + carriedIn - used - forfeited - expired
```

`used` increments on `BOOKING_COMMIT` (booking path decrements in the same transaction as the slot lock). A late cancel writes `FORFEIT_LATE_CANCEL` (no restore). An on-time cancel writes `BOOKING_RESTORE`.

Unlimited tiers ignore `remaining` and count `BOOKING_COMMIT` rows inside `fairUseWindowDays` (default 7), capped at `fairUseMaxBookings` (default 1).

## Availability classes

| Class | Who can book in-app |
|---|---|
| `OPEN_TO_ALL` | Any active subscriber whose tier is not excluded |
| `SUBSCRIBER_ONLY` | Same, intended for low-utilization fill |
| `WALK_IN_RESERVED` | Nobody via the subscriber app (front desk / walk-in) |
| `PREMIUM_PEAK` | Tiers with `sortOrder >= slot.minTierSortOrder` (seed: unlimited only) |
