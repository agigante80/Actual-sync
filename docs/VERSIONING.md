# Versioning Strategy

## Overview

Actual-sync uses **Semantic Versioning 2.0.0** with build metadata for consistent, automated version management across all environments.

## Version Format

### Semantic Versioning Pattern

```
MAJOR.MINOR.PATCH[-PRERELEASE][+METADATA]
```

### Version Examples

| Stage          | Version Format      | Example          | Notes                                           |
|----------------|---------------------|------------------|-------------------------------------------------|
| Stable Release | `MAJOR.MINOR.PATCH` | `1.4.0`          | Clean semantic version from git tags            |
| Dev Build      | `X.Y.Z-dev+HASH`    | `1.4.1-dev+abcdef7` | Pre-release + build metadata (all branches) |
| RC Preview     | `X.Y.Z-rc.N`        | `1.5.0-rc.1`     | Not supported by Auto Release (see Pre-Release Versions) |

### Version Components

- **MAJOR**: Breaking changes (incompatible API changes)
- **MINOR**: New features (backwards compatible)
- **PATCH**: Bug fixes (backwards compatible)
- **PRERELEASE**: `-dev`, `-rc.1`, etc. (indicates unstable/pre-release)
- **METADATA**: `+abcdef7` (commit hash, ignored in version precedence)

## How It Works

### 1. Version Source

The base version is stored in the `VERSION` file at the repository root:

```bash
1.1.0
```

**Fallback**: If `VERSION` doesn't exist, reads from `package.json` → `version` field.

### 2. Version Generation

The `scripts/get_version.sh` script generates versions based on Git state:

#### Stable Release (Tagged)
```bash
# On commit with tag v1.4.0
$ ./scripts/get_version.sh
1.4.0
```

#### Development Build (Any Branch)
```bash
# On main branch (no tag)
$ ./scripts/get_version.sh
1.4.1-dev+71f02b6

# On development branch
$ ./scripts/get_version.sh
1.4.1-dev+a3b8f21

# On feature branch
$ ./scripts/get_version.sh
1.4.1-dev+9cd4e12
```

**Key Points:**
- All non-tagged builds use `-dev+HASH` format
- Build metadata (`+HASH`) includes 7-character commit hash
- Fully compliant with [Semantic Versioning 2.0.0](https://semver.org/)

## Automated Releases

Every successful **CI/CD Pipeline** run on `main` triggers the **Auto Release**
workflow (`.github/workflows/auto-release.yml`), which:

1. Runs only if the CI pipeline **succeeded** (`workflow_run.conclusion == 'success'`) — broken code is never released.
2. **Patch-bumps** the version via `npm run version:bump -- patch`, keeping `VERSION`, `package.json`, and `package-lock.json` in sync.
3. Commits `chore(release): bump version to X.Y.Z`, creates the `vX.Y.Z` tag, and pushes both to `main`.
4. Creates the GitHub Release with auto-generated notes.

**Trusted runs only:** the workflow also requires that the CI run was started by
a `push` to this repository. A pull request or a manual CI run never releases.

**Recursion guard:** the bump commit re-triggers CI; the workflow skips when the
head commit message starts with `chore(release): bump version`, or when the
head already carries a `v*` tag that has a GitHub Release, so it releases once
and stops. A `v*` tag with no GitHub Release fails the run with the command that
creates the missing release.

**Authentication:** the workflow uses a **GitHub App token** (`APP_CLIENT_ID` variable /
`APP_PRIVATE_KEY` secret). The default `GITHUB_TOKEN` is intentionally not used —
tags it pushes do not trigger downstream workflows, so the new `v*` tag would not
trigger the tag-based Docker publish.

> Manual bumps are still possible locally with `npm run release:patch` (or
> `:minor` / `:major`), which run the same `version-bump.js` script. The script
> aborts if your local version is behind the latest released tag (use `--force`
> to override).

### CI/CD Integration

The GitHub Actions workflow automatically handles versioning:

#### For Development Builds (All Branches)
```yaml
- name: Generate dynamic version
  id: version
  run: |
    chmod +x ./scripts/get_version.sh
    VERSION=$(./scripts/get_version.sh)
    echo "version=$VERSION" >> $GITHUB_OUTPUT
```

Output: `1.4.1-dev+abcdef7`

#### For Stable Releases (Tags)
Auto Release creates the `v1.4.0` tag (never tag by hand, see
[Automated releases](#automated-releases)). The workflow detects the tag and
generates clean version: `1.4.0`

### Docker Image Tagging

Docker images are tagged based on the version type:

**Important**: Docker tags don't support the `+` character, so build metadata is converted from `+` to `-` for Docker tags only. The full semver version (with `+`) is preserved in image labels and build args.

#### Development Builds
```bash
# Semver version: 1.4.1-dev+abcdef7
# Docker tags (+ replaced with -)
agigante80/actual-sync:1.4.1-dev-abcdef7
agigante80/actual-sync:dev
ghcr.io/agigante80/actual-sync:1.4.1-dev-abcdef7
ghcr.io/agigante80/actual-sync:dev

# Image label still contains full semver
org.opencontainers.image.version=1.4.1-dev+abcdef7
```

#### Stable Releases
```bash
# Semver version: 1.4.0 (no build metadata)
# Docker tags (unchanged)
agigante80/actual-sync:1.4.0
agigante80/actual-sync:1.4
agigante80/actual-sync:1
agigante80/actual-sync:latest   # published by the v* tag build, only for the highest stable tag
ghcr.io/agigante80/actual-sync:1.4.0
ghcr.io/agigante80/actual-sync:latest
```

## Version Bumping Workflow

### Manual Bumping (Recommended)

1. **Update VERSION file** (on `development`, through a pull request, never a push to `main`):
   ```bash
   git checkout development
   git checkout -b chore/release-1.5.0
   echo "1.5.0" > VERSION
   git add VERSION
   git commit -m "chore: bump version to 1.5.0"
   git push origin chore/release-1.5.0
   ```
   Open a pull request into `development`, merge it, then release `development` into
   `main` with the release pull request (see [Release Process](#release-process)).

2. **Do not tag by hand.** Once the release pull request has merged and CI is
   green on `main`, the Auto Release workflow tags `v1.5.0` and creates the
   GitHub Release (see [Automated releases](#automated-releases)). A hand tag
   races it and loses the GitHub Release and SBOM.

3. **GitHub Actions automatically**:
   - Builds Docker images with `1.5.0` tags
   - Publishes to Docker Hub and GHCR
   - Marks images as stable (`:latest` tag, set by the `v*` tag build only, and only for the highest stable tag)

### Automated Bumping (Optional)

You can automate version bumping on merge to `main`:

```yaml
# .github/workflows/bump-version.yml
name: Auto Bump Version
on:
  push:
    branches:
      - main

jobs:
  bump:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          token: ${{ secrets.GITHUB_TOKEN }}
      
      - name: Bump version
        id: bump
        uses: anothrNick/github-tag-action@v1
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          DEFAULT_BUMP: patch
          WITH_V: true
          RELEASE_BRANCHES: main
      
      - name: Update VERSION file
        run: |
          echo "${{ steps.bump.outputs.new_tag }}" | sed 's/^v//' > VERSION
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"
          git add VERSION
          git commit -m "chore: bump VERSION to ${{ steps.bump.outputs.new_tag }}"
          git push
```

**Note**: This is optional and not currently implemented. Manual control is preferred for production releases.

## Version Bumping Guidelines

### When to Bump MAJOR (X.0.0)

Breaking changes that require user action:

- ❌ Configuration schema changes (removed/renamed fields)
- ❌ Removed API endpoints or features
- ❌ Changed CLI argument behavior
- ❌ Database schema changes requiring migration
- ❌ Docker image breaking changes (new required env vars)

**Example**: `1.4.2` → `2.0.0`

### When to Bump MINOR (x.Y.0)

New features that are backwards compatible:

- ✅ New dashboard tabs or features
- ✅ New notification channels
- ✅ New configuration options (with defaults)
- ✅ New API endpoints
- ✅ New CLI commands
- ✅ Enhanced logging or monitoring

**Example**: `1.4.2` → `1.5.0`

### When to Bump PATCH (x.y.Z)

Bug fixes and minor improvements:

- 🐛 Bug fixes
- 🔒 Security patches
- 📝 Documentation updates
- 🎨 UI/styling tweaks
- ⚡ Performance improvements
- 🔧 Dependency updates (no breaking changes)

**Example**: `1.4.2` → `1.4.3`

## Release Process

### Release pull request

`main` receives changes only through a release pull request from `development`. Create it as a
draft with the `release` label, then mark it ready:

```bash
gh pr create --draft --base main --head development --label release --title "Release vX.Y.Z" --body "..."
gh pr ready development
```

Why a draft first: GitHub cannot attach a label at the `opened` event (`gh pr create --label`
adds it a moment after), and the CodeRabbit app skips drafts. Marking the pull request ready after
the label is on is what keeps the release pull request out of the app's automatic review (one
review per change; see [docs/CI_CD.md](CI_CD.md#coderabbit-config-check)). Never skip it with a
title keyword: the title is written by the pull request author.

Never invoke a CodeRabbit finishing touch or write command on a pull request that touches
`.coderabbit.yaml` or whose `coderabbit-config` check fails: the app reads the file from the pull
request head (see [docs/CI_CD.md](CI_CD.md#coderabbit-config-check)).

### Full Release Workflow

1. **Prepare release branch** (optional for complex releases):
   ```bash
   git checkout -b release/1.5.0
   ```

2. **Update VERSION file**:
   ```bash
   echo "1.5.0" > VERSION
   git add VERSION
   git commit -m "chore: prepare release 1.5.0"
   ```

3. **Update CHANGELOG.md** (if maintained):
   ```markdown
   ## [1.5.0] - 2024-12-10
   
   ### Added
   - New feature X
   - Enhanced Y with Z
   
   ### Fixed
   - Bug in component A
   - Issue with B when C
   ```

4. **Merge to main** through the release pull request, never by pushing to `main`.
   Merge the release branch into `development` by pull request, then:
   ```bash
   gh pr create --draft --base main --head development --label release --title "Release v1.5.0" --body "..."
   gh pr ready development
   ```
   The maintainer merges the release pull request.

5. **Do not tag by hand.** Once CI is green on `main`, the Auto Release
   workflow tags `v1.5.0` and creates the GitHub Release itself (see
   [Automated releases](#automated-releases)). A tag pushed by hand races it:
   whoever tags second fails, and if the human wins there is no release.

6. **GitHub Actions handles**:
   - ✅ Runs all tests
   - ✅ Tags and creates the GitHub Release with generated notes
   - ✅ Builds Docker images
   - ✅ Publishes to registries, with provenance attestations and the SBOM
     attached to the release (#252)

   A tag pushed by hand (outside this flow) builds and publishes images but
   does **not** create a GitHub Release or attach the SBOM.

### Quick Patch Release

For urgent fixes:

```bash
# 1. Update VERSION on a branch from development
git checkout development
git checkout -b fix/urgent-1.4.3
echo "1.4.3" > VERSION
git add VERSION
git commit -m "chore: bump to 1.4.3"
git push origin fix/urgent-1.4.3
# Open a pull request into development and merge it.

# 2. Release it through the release pull request (draft + label, then ready)
gh pr create --draft --base main --head development --label release --title "Release v1.4.3" --body "..."
gh pr ready development

# 3. Nothing else: Auto Release tags v1.4.3 and creates the release
#    once CI on main is green.
```

## Pre-Release Versions

RC tags are not supported by Auto Release. Its newest-tag lookup would pick a
tag like `v1.5.0-rc.1` and refuse `1.5.0` as a regression. If one is ever
created, delete it (`git push origin :refs/tags/v1.5.0-rc.1`) before the
release PR merges. See [Automated releases](#automated-releases).

## Version Verification

### Check Current Version

```bash
# From script
./scripts/get_version.sh

# From package.json
node -p "require('./package.json').version"

# From VERSION file
cat VERSION

# From Docker image
docker run --rm agigante80/actual-sync:latest node -p "require('./package.json').version"
```

### View Git Tags

```bash
# List all tags
git tag -l

# Show latest tag
git describe --tags --abbrev=0

# Show tags for current commit
git tag --points-at HEAD
```

## Troubleshooting

### VERSION File Not Found

**Symptom**: Script falls back to `package.json`

**Solution**: Create VERSION file at repository root
```bash
echo "1.1.0" > VERSION
git add VERSION
git commit -m "chore: add VERSION file"
```

### Wrong Version Generated

**Symptom**: Unexpected version format

**Debug**:
```bash
# Run with verbose logging
VERBOSE=true ./scripts/get_version.sh

# Check git state
git status
git describe --tags --exact-match  # Should show tag if on tagged commit
git rev-parse --short HEAD         # Shows commit hash
```

### Docker Image Has Wrong Version

**Symptom**: Image metadata shows incorrect version

**Verify**:
```bash
# Check image labels (should show full semver with +)
docker inspect agigante80/actual-sync:latest | jq '.[0].Config.Labels."org.opencontainers.image.version"'

# Check package.json in image
docker run --rm agigante80/actual-sync:latest cat package.json | jq .version
```

### Docker Build Fails with "invalid tag" Error

**Symptom**: `ERROR: invalid tag "agigante80/actual-sync:1.1.0-dev+abc123": invalid reference format`

**Cause**: Docker tags cannot contain the `+` character (used in semver build metadata)

**Solution**: The CI/CD workflow automatically converts `+` to `-` for Docker tags:
- Semver version: `1.1.0-dev+abc123`
- Docker tag: `1.1.0-dev-abc123`
- Image label: `org.opencontainers.image.version=1.1.0-dev+abc123` (preserves full semver)

This is handled automatically in `.github/workflows/ci-cd.yml`

## Best Practices

### ✅ Do

- **Keep VERSION file in sync** with tags
- **Use semantic versioning** strictly (MAJOR.MINOR.PATCH)
- **Tag releases** from `main` branch only
- **Do not tag by hand**: Auto Release tags once CI on main is green (see [Automated releases](#automated-releases))
- **Test before tagging** (ensure CI passes on main)
- **Document breaking changes** in commit messages and releases

### ❌ Don't

- **Don't delete tags** after publishing (breaks version history)
- **Don't reuse tags** (creates confusion and breaks caching)
- **Don't manually edit** version in Docker images
- **Don't skip version numbers** (go 1.4.0 → 1.5.0, not 1.4.0 → 1.6.0)
- **Don't use custom version formats** (stick to semver)

## Integration with Other Tools

### Dependabot / Renovate

Update `package.json` version automatically:

```json
{
  "version": "1.5.0",
  "name": "actual-sync"
}
```

Keep `VERSION` file synced manually or with automation.

### Docker Compose

Pin to specific versions:

```yaml
services:
  actual-sync:
    image: agigante80/actual-sync:1.5.0  # Stable
    # OR
    image: agigante80/actual-sync:dev    # Latest dev build
```

### Kubernetes

Use image pull policy based on version:

```yaml
spec:
  containers:
    - name: actual-sync
      image: agigante80/actual-sync:1.5.0
      imagePullPolicy: IfNotPresent  # Stable versions
      # OR
      image: agigante80/actual-sync:dev
      imagePullPolicy: Always         # Dev builds
```

## References

- [Semantic Versioning 2.0.0](https://semver.org/)
- [GitHub Tags Documentation](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
- [Docker Image Tagging Best Practices](https://docs.docker.com/engine/reference/commandline/tag/)
- [Keep a Changelog](https://keepachangelog.com/)

## Quick Reference

| Action | Command |
|--------|---------|
| Get current version | `./scripts/get_version.sh` |
| Update base version | `echo "1.5.0" > VERSION` |
| Create release tag | Do not tag by hand: Auto Release tags once CI on `main` is green |
| List all tags | `git tag -l` |
| Delete local tag | `git tag -d v1.5.0` |
| Delete remote tag | `git push origin :refs/tags/v1.5.0` |
| Check tag on commit | `git describe --exact-match` |

---

**Last Updated**: December 2025  
**Versioning Scheme**: Semantic Versioning 2.0.0  
**Current Version**: See `VERSION` file
