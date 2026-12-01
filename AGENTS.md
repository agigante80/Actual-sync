# AGENTS.md

Map for contributors and AI agents. It points at the tracked docs and does not copy them. When two
docs disagree, the code wins, then the doc named here for that topic, then this file.

## Setup and validation

```bash
npm ci                 # install
npm test               # unit and integration tests, must pass before a commit
npm run test:e2e       # browser tests (needs Chromium)
npm run validate-config
npm run dead:check     # unused code (knip)
```

Run one test file: `npx jest src/__tests__/<name>.test.js`.

## Rules that break things if missed

- **Branches.** Work branches from `development` and lands as a pull request into `development`.
  `main` is the release branch: it receives only the release pull request from `development`
  (see `docs/VERSIONING.md`). Never push to `main` or `development` directly.
- **Release pull request.** Create it as a draft with the `release` label, then `gh pr ready development`
  (`docs/VERSIONING.md`). Never tag by hand: the Auto Release workflow tags and releases.
- **Commits.** Conventional Commits (`feat`, `fix`, `docs`, `chore`, `ci`), and reference the issue.
- **GitHub Actions.** Every `uses:` is a full 40-character commit SHA with a trailing `# vX.Y.Z`
  comment. CI and `src/__tests__/workflowPins.test.js` fail otherwise (`docs/CI_CD.md`).
- **Tests are required** for new behaviour. Coverage thresholds are enforced (`docs/TESTING.md`).
- **Labels** are declared in `.github/labels.yml` and applied with `bash scripts/sync-labels.sh`
  (`docs/guides/labels.md`). Do not create labels by hand.
- **No personal data or host paths** in tracked files: the leak guard fails the pull request.
- **Do not weaken `.coderabbit.yaml`.** It pins the CodeRabbit app to advisory only. Check it with
  `bash scripts/check-coderabbit-config.sh --branch development`. Changes to this file, to the
  checker and to `AGENTS.md` are reviewed by hand. The app reads the file from the pull request head,
  so never invoke a finishing touch or write command on a pull request that touches
  `.coderabbit.yaml` or whose `coderabbit-config` check fails; `check-coderabbit-applied.sh` does
  not prove the pins on such a pull request.

## Documentation map

| Doc | Read it when |
|---|---|
| `README.md` | overview, install, configuration summary |
| `docs/ARCHITECTURE.md` | changing how the sync service is built |
| `docs/CONFIG.md` | adding or changing a configuration option |
| `docs/TESTING.md` | writing or running tests |
| `docs/CI_CD.md` | touching workflows, pinning actions, release automation |
| `docs/VERSIONING.md` | bumping versions or cutting a release |
| `docs/DOCKER_DEPLOYMENT.md` | changing the image or compose files |
| `docs/SECURITY_AND_PRIVACY.md` and `SECURITY.md` | anything touching secrets, auth or reports |
| `docs/guides/labels.md` and `docs/guides/ticket-standards.md` | labels and ticket format |
| `docs/roadmap.md` | planned work |
