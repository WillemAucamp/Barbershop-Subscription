# Slot-release and capacity-gating design

This is the core IP. Subscribers never see a raw barber calendar. They see the **intersection** of (generated inventory) ∩ (release rules) ∩ (their tier) ∩ (their remaining entitlement / fair-use window).

## 1. Inventory generation

Horizon: `Shop.bookingHorizonDays` (default 28). Slot length: `Shop.defaultSlotMinutes` (default 30).

For each local calendar day in the shop timezone, for each active barber:

1. Resolve hours: barber `off` → skip; else barber window; else shop operating hours; closed → skip.
2. Slice the window into contiguous slots. Persist with `OPEN` and class `OPEN_TO_ALL`.
3. Apply enabled `SlotReleaseRule`s for that shop, **ascending priority then stable id** (later rules override earlier on the same field).
4. Apply walk-in reservation: if after rules a day still has untagged capacity, mark `ceil(slotCount * walkInPercent / 100)` of the **latest** slots that day as `WALK_IN_RESERVED` (protects evening retail walk-ins by default; owners can invert with a rule).

Generation is idempotent: existing future slots that are `OPEN` may be reclassified; `HELD`/`BOOKED` slots are never rewritten.

## 2. Rule language

A rule matches when **all** specified matchers hit:

- `daysOfWeek` empty = every day
- `startTime`/`endTime` empty = whole day (shop-local `HH:mm`)
- `barberIds` empty = every barber

Actions (any subset):

| Action | Effect |
|---|---|
| `setClass` | Overwrite `availabilityClass` |
| `excludedTierIds` | Those tiers cannot book the slot |
| `minTierSortOrder` | Require `tier.sortOrder >= value` |
| `subscriberSlotsPerDay` | After classification, cap how many slots that day stay subscriber-eligible; excess become `WALK_IN_RESERVED` |
| `walkInPercentOverride` | Replace shop default for matching slots' day |

Seeded examples (Atelier Fade):

1. Priority 10 — Tue–Thu 09:00–12:00 → `SUBSCRIBER_ONLY` (steer prepaid demand into troughs).
2. Priority 20 — Saturday 10:00–14:00 → `PREMIUM_PEAK`, `minTierSortOrder = 4` (T1–T3 excluded).
3. Priority 30 — Fri–Sat → `subscriberSlotsPerDay = 8` per barber.

## 3. Booking transaction (no double-book)

```
BEGIN
  SELECT slot WHERE id = $id FOR UPDATE
  SELECT subscription + balance FOR UPDATE
  evaluate gating (pure function, same as GET /slots)
  INSERT booking (idempotency_key unique)
  UPDATE slot SET BOOKED, bookingId, version = version + 1
  INSERT ledger BOOKING_COMMIT
  UPDATE balance remaining -= 1, used += 1, version += 1
COMMIT
```

Failures:

- Slot not `OPEN` or hold not expired → `SLOT_UNAVAILABLE`
- Gating deny → structured `code` + `nextAvailable[]`
- Insufficient entitlement → `NO_CREDIT` / `FAIR_USE_EXCEEDED`
- Unique slot collision (belt and braces) → `SLOT_UNAVAILABLE`
- Duplicate idempotency key → return original booking

`GET /slots` uses the same evaluator **without** locking so the grid can be slightly stale; the write path is authoritative.

## 4. Overflow

If the evaluator rejects a slot (or a day has zero visible slots):

1. Search forward up to 14 days for the next N (5) slots this client *could* book.
2. Optionally `POST /waitlist` (persisted; matcher is Phase 4).

## 5. Concurrency test plan (must pass)

See `docs/TEST_PLAN.md`. The required race: two clients, one slot, `Promise.all` → exactly one `201`, one `SLOT_UNAVAILABLE`, one booking row, one ledger debit.
