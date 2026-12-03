# 0001. Keep `main` as the default branch; work lands on `development` by pull request

- Status: accepted
- Date: 2026-12-02

## Context

Work lands through pull requests from feature branches into `development`, and `development` reaches
`main` only through release pull requests (and the App-driven dependency-update train). Since
2026-12-02 this is enforced by repository ruleset 28590361 on `main` and `development`: restrict
updates, pull request required with 0 approvals, required checks; bypass only for the admin role and
the project App 2603676. The question is which branch should be the repository's default.

## Options considered

### A. Keep `main` as the default (chosen)

- Pros: `schedule` and `workflow_run` workflows (dependency-update, retarget-dependabot, the release
  chain) run released, reviewed code from `main`; the `release-app` environment holding
  `APP_PRIVATE_KEY` stays limited to branch `main`; visitors see the released README.
- Cons: Dependabot security updates ignore `target-branch` and open against the default branch, so
  `retarget-dependabot.yml` must keep moving them to `development`; outside contributors' pull
  requests default to `main` and need retargeting.

### B. Make `development` the default

- Pros: security-update and contributor pull requests land on `development` directly;
  retarget-dependabot could be retired; CodeRabbit could skip release pull requests via
  `base_branches` without the `release` label.
- Cons: scheduled and `workflow_run` jobs would run unreleased code from `development`;
  `release-app` would have to admit `development`, widening where the App key is reachable; several
  workflows, docs and tests would need rewiring; visitors see unreleased docs.

## Decision

Keep `main` as the repository's default branch. All work lands through pull requests from feature
branches into `development`; `development` reaches `main` only through release pull requests and the
App-driven dependency-update train.

## Consequences

- `.github/workflows/retarget-dependabot.yml` stays in service to move Dependabot security-update
  pull requests from `main` to `development`.
- Outside contributors' pull requests opened against `main` must be retargeted to `development`.
- Scheduled and `workflow_run` workflows keep executing released code from `main`, and the
  `release-app` environment stays restricted to `main`.
- Ruleset 28590361 enforces the flow on both branches; only the admin role and App 2603676 bypass it.

## Sources

- https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows
  (checked 2026-12-02: `schedule` runs on the latest commit of the default branch)
- https://github.com/dependabot/dependabot-core/issues/2767, as cited in
  `.github/workflows/retarget-dependabot.yml`
- `.github/dependabot.yml`
- Issues #508 and #510
- Merged pull request history: 33 of the last 40 pull requests based on `development`

## Revisit when

- A steady flow of outside contributor pull requests is opened against `main`.
- The retarget-dependabot workflow fails repeatedly.
