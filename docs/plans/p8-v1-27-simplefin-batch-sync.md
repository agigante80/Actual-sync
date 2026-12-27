# Plan: P8 v1.27 SimpleFIN batch sync

## Goal
Sync every SimpleFIN account with one request per run, and get per-account results for a batched
sync into the public Actual API.

## Done looks like
- actual-sync sends one `simplefin-batch-sync` request per run for all its SimpleFIN accounts,
  reports each account's result, and falls back to per-account sync when the batch cannot run
  (#598, released in v1.27.0, ADR 0003).
- The upstream pull request actualbudget/actual#10165 (#599) is merged, or closed with the
  maintainers' reason recorded on #599.
- #600 holds a trigger it can start from: the @actual-app/api release that carries #599's change.

## Fails if
It is the end of P8 and it failed badly. What happened?
- The batch made syncs worse for users it was meant to help: one stuck SimpleFIN request blocked
  the other accounts. Guard: the batch runs at the first SimpleFIN account, a stuck batch still
  lets earlier accounts sync, and `batchSimpleFin: false` turns it off.
- The upstream pull request stalled for months with no answer, and the phase stayed open with
  nothing to do. Guard: if the maintainers have not engaged by the next actual-sync phase, close
  P8 as re-shaped and move #599 to Backlog.
- Upstream merged a different shape, and #600 was written against ours. Guard: #600 is shaped
  only after the release that carries the change, against its published types.

## Expected work
- #598 (done, v1.27.0).
- #599, the upstream pull request (actualbudget/actual#10165, in review).

## Out of scope
- #600, moving to the public API: backlog, until an @actual-app/api release includes #599.
