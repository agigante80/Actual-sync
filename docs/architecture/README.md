# Architecture

Architecture decision records (ADRs) for this repository live in this folder. A new ADR starts as
`proposed`; an `accepted` ADR is never edited, only superseded by a later one.

## ADR index

| ADR | Title | Status | Decision (one line) |
|---|---|---|---|
| [0001](0001-keep-main-as-default-branch.md) | Keep `main` as the default branch; work lands on `development` by pull request | accepted | Keep `main` as default; feature PRs into `development`, `development` to `main` only by release PRs and the App dependency train |
| [0002](0002-keep-development-and-protect-branches-from-deletion.md) | Keep the `development` integration branch and protect `main` and `development` from deletion with a ruleset that has no bypass | accepted | Keep `development`; ruleset 28711343 blocks deletion of `main` and `development` with no bypass, so auto-delete stays on |
| [0003](0003-batch-simplefin-sync-through-internal-handler.md) | Sync all SimpleFIN accounts in one batched request per run through the internal `simplefin-batch-sync` handler | accepted | One `simplefin-batch-sync` request per run (plus at most one batched retry) via `send`, contract test, per-account fallback only when the handler is missing, `sync.batchSimpleFin` (default true); move to public API after #599 ships |
