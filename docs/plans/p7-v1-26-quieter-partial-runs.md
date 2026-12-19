# Plan: P7 v1.26 Quieter partial runs

## Goal
A partial sync whose failures do not change should notify once, not on every run (#565). Two causes,
both reproduced on 2026-12-19 against actualbudget/actual-server 26.12.0 with a fake SimpleFIN
bridge:

- Accounts on a slow provider fail with `TIMED_OUT` on random runs. The 60 second limit is
  hardcoded inside @actual-app/api, so the fix is one retry at the end of the run, not a
  configurable actual-sync timeout (#577).
- Every partial is sent, whatever the notification mode (#578).

#577 lands first. Without it, the rotating timeouts look like a new failed set on every run, and
#578's `changed` mode would still notify each time.

## Done looks like
- A timed-out account is retried once at the end of the run, and a recovered account is reported
  as succeeded. `TIMED_OUT` is reported as "Operation timed out", not "Unexpected error" (#577).
- `notifyOnPartial` (always / changed / never) is resolved like `notifyOnSuccess`. With `changed`,
  two runs with the same failed set notify once, and a recovery sends one close-out (#578).
- The reproduction harness shows both: the slow-once account recovers on retry, and two identical
  partial runs deliver one webhook under `changed`.
- Released with CI green. #565, #577 and #578 are closed with the release named, and a reply on
  #565 explains the split.

## Fails if
It is the end of P7 and it failed badly. What happened?
- Runs got much longer for users with many slow accounts. Guard: one retry only, after the loop,
  never after a stuck session, and `retryTimedOutAccounts: false` turns it off.
- An existing user's notifications changed after the upgrade. Guard: `notifyOnPartial` defaults
  to `always`, and full failures keep their thresholds and rate limiting.
- `changed` stayed silent about a real new failure. Guard: sets are compared by account id, and a
  missing or failed previous run counts as changed (it fails open).
