# Phased build plan

| Phase | Scope | Status in this repo |
|---|---|---|
| **1** | Multi-tenant schema, slot generation + release rules, transactional booking, entitlement ledger, decoy-pricing signup, admin config, utilization + breakage, manual billing | **Implemented** |
| **2** | Stripe provider, webhooks, proration charges, dunning retries | Provider interface + webhook/dunning state machine implemented; live Stripe keys optional |
| **3** | Admin analytics polish (MRR, per-tier, breakage, barber performance) | **Implemented** |
| **4** | Waitlist matcher, no-show scoring sophistication, richer retention offers | Schema + API stubs; scoring is strike-threshold flag |

Do not start Phase 2 payment capture until Phase 1 race tests are green — the ledger must be trustworthy before money moves.
