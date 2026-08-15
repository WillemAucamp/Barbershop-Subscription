# Test plan

Integration tests run against PostgreSQL (`barbershop_test`), not mocks of the ledger or slot table.

## Concurrent booking

- Two clients, one `OPEN` slot, simultaneous `book()`.
- Assert: exactly one success, one `SLOT_UNAVAILABLE`, `Booking` count = 1, one `BOOKING_COMMIT` ledger row, slot `BOOKED`.

## Entitlement consistency

- Limited tier with 1 remaining cannot book two different slots sequentially — second is `NO_CREDIT`.
- On-time cancel restores remaining and reopens slot.
- Cancel inside `lateCancelHours` forfeits (remaining stays 0, `FORFEIT_LATE_CANCEL`, slot reopens).
- Unlimited fair-use: second booking inside 7 days is `FAIR_USE_EXCEEDED`; after window, allowed.

## Billing / ledger

- Manual signup grants exactly `entitlementCuts` with `CYCLE_GRANT`.
- Failed payment → `PAST_DUE`; within grace, booking still allowed; after grace, `PAUSED` and book denied.
- Mid-cycle upgrade (1→3 cuts): `TIER_CHANGE_PRORATE` grants the difference; remaining increases.
- Mid-cycle downgrade: `pendingTierId` set, current remaining unchanged until rollover.

## Rollover

- `ONE_CYCLE`: unused 2 cuts carry into next period; a second unused cycle expires the older carry.
- `EXPIRE`: remaining → `ROLLOVER_EXPIRE`, new grant only.

## Gating

- Saturday peak slot with `minTierSortOrder = 4` is hidden/denied for T1–T3, allowed for unlimited.
- `WALK_IN_RESERVED` never appears in client slot lists.

## Idempotency

- Same `Idempotency-Key` + body twice → one booking, identical response.
- Same key different body → conflict.

## Breakage report

- Paid grant 3, used 1, expired 1, remaining 1 still in-cycle: breakage is expired / granted (period closed) — fixture uses a closed period so rate is deterministic.
