# Plan: P6 v1.23 Sync activity

Written after the fact (2026-12-19): the phase shipped on 2026-11-04 before it had a plan file.

## Goal
Use the transaction counts that `runBankSync` returns from @actual-app/api 26.11.0 on.

## Done looks like
- The run summary and the generic payload carry `transactionsAdded` and `transactionsUpdated` (#391).
- `notifyOnSuccess: activity_only` sends a success only when a run imported or updated at least one
  transaction (#392).
- Schedule occurrences come from the api's getScheduleDates instead of the vendored copy (#298).

## Fails if
It is the end of P6 and it failed badly. What happened?
- An older api returned no counts, and `activity_only` sent nothing or crashed. Guard: missing
  counts read as 0, and a run with unknown counts never sends a success under that mode (#392).
- Schedule alerts fired on the wrong dates after the switch to getScheduleDates. Guard: the
  schedule alert tests feed occurrence dates as fixtures and stub getScheduleDates in the fake
  api (#298).

## Outcome
Released as v1.23.0 on 2026-11-04, with all three tickets closed and the release named on each.
