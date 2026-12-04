# 0002. Keep the `development` integration branch and protect `main` and `development` from deletion with a ruleset that has no bypass

- Status: accepted
- Date: 2026-12-04

## Context

On 2026-12-03 "Automatically delete head branches" (`delete_branch_on_merge`) was turned on. Release
pull request #547 (head `development`, base `main`) merged with admin bypass, and GitHub deleted
`development`; open pull request #533 was retargeted to `main`. `development` was restored the same
day.

Ruleset 28590361 already had the `deletion` rule, but the admin role (RepositoryRole 5) bypasses it
with bypass mode `always`, so the rule did not stop the automatic deletion.

Every green CI run on `main` cuts a release automatically (`auto-release.yml`), so `development`
batches merged work before it is released.

Two questions follow: whether to keep the `development` integration branch at all, and how to stop
`main` and `development` from being deleted while keeping automatic deletion of merged head branches.

## Options considered

### Branch model

#### A. Keep `development` (chosen)

- Pros: no workflow change; releases stay batched and deliberate; Dependabot (`target-branch:
  development`) and `retarget-dependabot.yml` already point at it.
- Cons: one more branch; a release pull request each time; `main` must be synced back after the
  `@actual-app/api` release train (for example pull request #545).

#### B. Drop `development`, GitHub flow (feature branches into `main`)

- Pros: simpler; no sync pull requests.
- Cons: every merge becomes a release; requires rewiring `auto-release.yml`, `dependabot.yml`,
  `retarget-dependabot.yml`, docs and tests.

### Deletion protection

#### 1. Turn auto-delete off and delete branches per pull request with `--delete-branch`

- Pros: no new ruleset.
- Cons: manual and easy to forget.

#### 2. Remove the admin bypass from ruleset 28590361

- Cons: the admin loses bypass for updates and required checks, which the release flow uses.

#### 3. New ruleset with only the `deletion` rule and no bypass actors (chosen)

- Ruleset 28711343 "Never delete main or development": rule `deletion` only, empty bypass list;
  auto-delete turned back on.
- Verified 2026-12-04 on throwaway branches: with one ruleset granting admin bypass plus one with
  none, an admin DELETE of the ref returned 422 "Cannot delete this branch", and merging throwaway
  pull request #548 with auto-delete on left its head branch in place.
- After creation, an admin DELETE of `development` also returned 422.

## Decision

Keep the `development` integration branch: work branches merge into `development`, and `development`
reaches `main` only by release pull request. Protect `main` and `development` from deletion with a
separate ruleset (28711343) that has the `deletion` rule only and no bypass actors, so "Automatically
delete head branches" can stay on.

## Consequences

- Deleting `main` or `development` requires first editing or disabling ruleset 28711343.
- Merged work branches are deleted automatically.
- Ruleset 28590361 keeps its admin bypass for updates and required checks, so the release flow is
  unchanged.

## Sources

- https://docs.github.com/en/enterprise-cloud@latest/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-the-automatic-deletion-of-branches
  (checked 2026-12-04: rules can prevent automatic deletion)
- https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets
  (checked 2026-12-04: restrict deletions, only bypass actors may delete)
- https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets
  (checked 2026-12-04: rulesets layer, the most restrictive applies)
- https://docs.github.com/en/get-started/using-github/github-flow (checked 2026-12-04)
- Pull requests #547, #548 and #545
- `docs/architecture/0001-keep-main-as-default-branch.md`

## Revisit when

- Releases should ship on every merge (then option B).
- GitHub changes how bypass interacts across layered rulesets.
