# Barbershop Subscription Platform

Production-shaped membership booking for barbershops: **configurable tiers**, an **append-only entitlement ledger**, and a **capacity-gating engine** that only releases the chairs the shop wants subscribers to take.

This is not a generic calendar with a Stripe checkbox. The IP is the intersection of pricing psychology (decoy / “most popular” middle-best-value tier), prepaid entitlements, and slot-release rules.

## What shipped (Phase 1 core + Phase 2/3 scaffolding)

- Multi-tenant Postgres schema (shop-scoped everything)
- Decoy-pricing signup (Tier 3 / Member pre-selected, per-cut math on every card)
- Transactional booking with `SELECT FOR UPDATE` (race tested)
- Ledger + rollover policies (`EXPIRE` | `ONE_CYCLE` | `UNLIMITED`)
- Slot-release rules (class, peak min-tier, daily subscriber caps, walk-in %)
- Admin: utilization, roster + churn/no-show flags, tier & rule config, **MRR + breakage**
- Billing adapter (`MANUAL` for Phase 1, Stripe webhook ingest + dunning freeze, Paystack/Yoco stubs)
- Notification outbox (WhatsApp-first templates, log adapter by default)

Design notes live in [`docs/`](docs/): decisions (with rejected alternatives), ER model, gating design, API contract, test plan.

## Demo shop — Atelier Fade (Sea Point)

Walk-in **R250**. Seeded plans:

| Plan | Cuts | Price | Role |
|---|---|---|---|
| Starter | 1 | R225 | Weak entry (~10% off) |
| Regular | 2 | R415 | Bridge (~17% off) |
| **Member** | 3 | R525 | Nudge target (~30% off per cut) |
| Unlimited | fair-use 1 / 7 days | R699 | Anchor |

**Logins** (password `demo-pass-123`):

- Owner: `owner@atelierfade.co.za`
- Member client: `client@example.com`
- Starter / Unlimited: `starter@example.com`, `unlimited@example.com`

## Run locally

Postgres 16, database `barbershop` / user `barber` (see `docker-compose.yml` or the Cloud Agent’s local cluster).

```bash
cp .env.example apps/api/.env
pnpm install
pnpm --filter api prisma generate
pnpm --filter api exec prisma db push
pnpm db:seed
pnpm dev
```

- Client + admin PWA: http://localhost:5173
- API: http://localhost:3001/health

```bash
pnpm test
```

Covers double-booking races, late-cancel forfeiture, fair-use, proration grants, dunning pause, rollover, webhook idempotency, and breakage math.

## Architecture choices that were not assumed

See [`docs/DECISIONS.md`](docs/DECISIONS.md). Short version:

- **Multi-tenant** from the schema, not retrofitted
- Unused credits **roll over one cycle** by default (shop-configurable)
- Late cancel **4 hours**, credit forfeited (shop-configurable)
- **30% walk-in reserve** default, overridden by time-of-week rules
- Stripe-ready **billing port**; Phase 1 uses manual activation so scheduling IP can be proven before money moves
- **PWA**, not React Native, until the gating UX is stable

If you are the shop owner reading this: walk-in vs subscriber split, rollover, and processor are all admin settings — change them after you watch a week of utilization, do not ask for a deploy.
