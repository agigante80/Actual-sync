# 0003. Sync all SimpleFIN accounts in one batched request per run through the internal `simplefin-batch-sync` handler

- Status: accepted
- Date: 2026-12-27

## Context

actual-sync calls `runBankSync({ accountId })` once per account (`src/syncService.js`, around line
645).

In `@actual-app/api` 26.12.0, `downloadSimpleFinTransactions`
(`node_modules/@actual-app/api/dist/index.js` line 121709) gives a single-account SimpleFIN request
60 s and an array request 300 s. `simplefin-batch-sync` calls it with an array of account ids
(dist line 122266), so a batched request always gets the 300 s limit.

Reporter data on issue #565 (2026-12-25): at 60 s every run was partial (17 timeouts over 8 accounts
in 6 runs); a test build at 300 s had zero timeouts, and slow accounts finished in 23 to 172 s.

One request per account means 36 requests a day for 18 accounts synced twice daily. The SimpleFIN
Developer Guide expects 24 or fewer, gives single-account requests their own quota, and disables the
access token above the warning level. Over-quota responses carry an empty accounts list, which
actual-server reports as `ACCOUNT_MISSING`.

The public `api/bank-sync` with no `accountId` (dist line 128335) batches SimpleFIN through
`simplefin-batch-sync` (dist line 123001), but it throws on the first account error and flattens
per-account results. Using it would lose per-account results (#427), history (#429) and dashboard
rows (#430).

## Options considered

### A. Keep v1.26.0 (60 s, one retry)

- Pros: no work or risk.
- Cons: the reporter's runs stay partial every run; the quota is exceeded daily and the access token
  is at risk.

### B. Upstream pull request raising the single-account limit to 300 s

- Pros: a one-number upstream change, proven by reporter data.
- Cons: does not fix the quota; depends on an upstream release; a stuck bank costs 5 minutes per
  account.

### C. Public batched `runBankSync()` plus an upstream pull request for per-account results

- Pros: fixes both the timeout and the quota, using the public API only.
- Cons: until upstream ships, per-account errors and counts are lost, breaking `failedAccounts`
  reporting and notifications.

### D. Internal `simplefin-batch-sync` once per run, plus the upstream half of C (chosen)

- Pros: fixes both the timeout and the quota today; keeps per-account reporting; syncs exactly the
  accounts actual-sync is configured for.
- Cons: the handler name is not a documented API and can change on an upgrade (mitigated by a
  contract test and a fallback); two code paths, since other providers stay per-account.

## Decision

actual-sync syncs all SimpleFIN accounts in one batched request per run, through the internal
`simplefin-batch-sync` handler of `@actual-app/api`, reached through the `send` method of the object
that `actual.init()` resolves to, passing its own account list.

- A contract test checks that the handler exists and behaves as expected.
- It falls back to one request per account only when the handler is missing.
- A `sync.batchSimpleFin` configuration switch (default `true`) turns batching off.
- Other providers keep one `runBankSync({ accountId })` call per account.

In parallel, an upstream pull request asks actualbudget/actual for per-account results from the
public batched `runBankSync`. Once that is released, actual-sync moves to the public API.

## Consequences

- One SimpleFIN request per run, plus at most one batched retry when accounts time out (#577), and
  each request gets the 300 s array limit instead of the 60 s single-account limit. The request
  count no longer grows with the number of accounts; staying within the 24 a day still depends on
  the schedule (a cron that runs more than 12 times a day can exceed it with retries).
- Per-account results, history, dashboard rows and `failedAccounts` notifications keep working.
- An `@actual-app/api` upgrade that renames or removes the handler fails the contract test; at run
  time the fallback to per-account requests keeps sync working.
- Two code paths to maintain until the move to the public API (#600).
- Deferred: move to the public batched API (#600) when an `@actual-app/api` release includes the
  #599 upstream change. If #599 is closed unmerged, the internal call stays and the contract test
  protects it.

## Sources

- `node_modules/@actual-app/api/dist/index.js`, `@actual-app/api` 26.12.0, lines 121709, 122266,
  123001, 128335, 143391 (checked 2026-12-27)
- `src/syncService.js` (around line 645)
- https://beta-bridge.simplefin.org/info/developers (checked 2026-12-27)
- https://github.com/agigante80/Actual-sync/issues/565
- Implementation ticket: https://github.com/agigante80/Actual-sync/issues/598
- Upstream ticket: https://github.com/agigante80/Actual-sync/issues/599
- Follow-up: https://github.com/agigante80/Actual-sync/issues/600
- Related: issues #427, #429, #430

## Revisit when

- An `@actual-app/api` release includes the #599 upstream change.
- The contract test fails on an `@actual-app/api` upgrade.
