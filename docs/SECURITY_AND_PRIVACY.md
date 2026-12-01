# Security and Privacy

## 🔒 Purpose

Define security policies, privacy protection measures, and safe handling practices for the Actual-sync project.

---

## 🎯 Security Objectives

1. **Protect Credentials**: Prevent exposure of passwords, API keys, and sync IDs
2. **Secure Communications**: Ensure all network traffic is encrypted
3. **Data Privacy**: Minimize data collection and protect sensitive financial information
4. **Access Control**: Limit access to sensitive operations and data
5. **Vulnerability Management**: Rapidly address security issues in dependencies

---

## 🔐 Credential Management

### Storage Requirements

**MUST**:
- ✅ Store credentials in environment variables (`.env` file)
- ✅ Add `.env` to `.gitignore` to prevent commits
- ✅ Use different credentials for development and production
- ✅ Rotate credentials periodically (recommended: quarterly)

**MUST NOT**:
- ❌ Hardcode credentials in source files
- ❌ Commit `.env` files to version control
- ❌ Share credentials in public channels (Slack, email, etc.)
- ❌ Use same password across multiple Actual servers

### Environment Variable Security

**Current Implementation**:
```javascript
const password = process.env.SERVICE_PASSWORD || 'hunter2';
```

**Security Concerns**:
- Default password is visible in code (should only be used for local dev)
- No validation that production password is strong
- No warning when defaults are used

**Recommended Enhancement**:
```javascript
const password = process.env.SERVICE_PASSWORD;
if (!password) {
    console.error('ERROR: SERVICE_PASSWORD not set. Exiting for security.');
    process.exit(1);
}
```

### Password Requirements

**Recommendations**:
- **Minimum Length**: 16 characters
- **Complexity**: Mix of uppercase, lowercase, numbers, symbols
- **Uniqueness**: Don't reuse passwords across servers
- **Storage**: Use password manager for tracking

**Note**: Since Actual Budget is self-hosted, users control their own password policies. Above are recommendations, not enforcements.

**Dashboard login throttle (#246)**: after 10 wrong dashboard credentials from one client IP within 15 minutes, every dashboard request from that IP gets `429` until the window ends, even with the right credentials. Successful logins and requests with no credentials yet (the browser's first basic-auth prompt) do not count. Credentials are compared in constant time. The throttle slows guessing but does not make a weak secret safe: prefer `auth.type: token` with a long random token (for example `openssl rand -hex 32`) over a chosen password.

---

## 🌐 Network Security

### Live log stream (`/ws/logs`)

The WebSocket log stream carries log metadata (server names, account names, sync errors), so it is protected at the handshake, before any data is sent:

- the same dashboard credentials, via a single-use 30 second ticket from `/api/dashboard/ws-ticket`, for browsers and scripts alike. The handshake does not accept an `Authorization` header, since WebSocket upgrades bypass the HTTP rate limiter;
- an `Origin` check at every auth type, including `none`: only same-origin and `dashboard.allowedOrigins` are accepted, which blocks Cross-Site WebSocket Hijacking from a page the operator happens to visit;
- at most 10 open streams per address.

Credentials are compared in constant time (SHA-256 digests with `crypto.timingSafeEqual`), and the basic-auth username and password are both always compared.

### State-changing dashboard requests (#259)

The four dashboard POSTs (`sync`, `dismiss-error`, `reset-history`, `test-notification`) are protected against cross-site request forgery, after authentication:

- **Origin guard**: a request carrying `Origin` (or, without it, `Referer`) must be same-origin or in `dashboard.allowedOrigins`, otherwise it gets 403 `origin_rejected`. A request with neither header is accepted unless the browser marked it with `Sec-Fetch-Site`. Authentication runs first, so an unauthenticated caller learns nothing about the origin rule. This applies at every auth type, including `none`. `allowedOrigins` therefore also authorizes these POSTs: list only origins you control.
- **DNS rebinding**: the check compares `Origin` with `Host`, which a rebinding page controls. With `auth.type: none`, a rebinding page can still reach all four POSTs; use `basic` or `token`.
- **Opt-in writes**: configuration-changing routes exist only behind `dashboard.allowConfigWrites: true` (default `false`) and are refused while auth is `none` (403 `config_writes_disabled`). Their JSON body is capped at 16 KB.
- **Audit trail**: every configuration change, and every history reset, is recorded with time, server, client address, action, target and changed fields. Values under keys containing `password`, `passwd`, `secret`, `token`, `apikey`, `authorization`, `webhook` or `reason`, SMTP `user`/`pass`, and URLs under slack/discord/ntfy/webhook keys or with embedded credentials are stored as `[redacted]`. An entry is capped at 8 KB. Entries are kept across history resets and purged after `retentionDays`.

### Alert overrides and mute reasons (#261)

The dashboard's alert switch and mute are stored in the sync-history SQLite database (table `payment_alert_override`: server, alert id, on/off, mute start and end, reason, update time; no IP address). Like the rest of that file it is not encrypted at rest.

- The free-text **mute reason** (up to 200 characters) can mention a person or a situation. It is shown in the dashboard as text only and is included in the one summary message sent when the mute ends, so it travels to your configured notification channels (for Telegram, Telegram's servers). Remove `{{reason}}` from the `muteEnded` template to keep it out of messages.
- It is recorded in the configuration audit trail as `[redacted]`, and never written to the logs.
- It is cleared when the summary has been sent, on an early unmute, and at the latest 7 days after the mute's end date even if no summary could be sent. A history reset deletes every override and held-back record. `DELETE /api/dashboard/payments/:server/:alertId/state` removes one, and `GET /api/dashboard/payment-overrides` exports all of them.
- Changes use the same gates as other configuration writes (auth, Origin check, `allowConfigWrites`).

### Schedule snapshot and dashboard rules (#262)

- **Schedule snapshot.** Each sync copies the names, cadence text, amounts, account names, payee names and next dates of Actual's schedules into the sync-history database (table `actual_schedule_snapshot`) so the rule editor can offer a picker without reaching Actual. It is not encrypted at rest. Enable dashboard auth when `scheduleAlerts` is used: `GET /api/dashboard/payment-schedules/:server` serves it.
- **Dashboard rules** are stored in `payment_alert_rule` as the JSON of one `scheduleAlerts.alerts[]` entry (schedule name or prefix, thresholds, channels, templates). Do not put secrets in a rule or a template.
- **Audit rows carry the definition.** Creating, replacing or deleting a rule writes a configuration audit row with the field values (`payment_alert_rule_create|update|delete`), in the same transaction as the change. Only the mute reason of a deleted rule's override is redacted.
- **Test sends** go to your configured channels and write nothing to the alert history. The response shows a webhook's name or an opaque destination key, never a URL, and failures as fixed codes, never exception text. Test sends are limited to 5 per minute.
- **Erasure.** A history reset (one server or all) deletes the schedule snapshot but not the rules, which are configuration; delete a rule with `DELETE /api/dashboard/payment-rules/:server/:alertId`. For a server removed from the config entirely, a reset of that server, or a reset of all history, deletes its rules too (the rule routes no longer accept that server; #372); audit rows are purged after `retentionDays`.

### HTTP security headers (#243)

[`helmet`](https://helmetjs.github.io/) is mounted first in the Express stack, before the rate limiter and the body parser, so every response carries these headers, including `401`s and parse errors:

| Header | Value |
|--------|-------|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` |
| `X-Frame-Options` | `DENY` (clickjacking protection for the state-changing dashboard POSTs) |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `X-Powered-By` | removed |

Notes:

- `script-src` is `'self'` with no `'unsafe-inline'` and no `'unsafe-eval'`: injected markup cannot run script. This is why the dashboard script lives in `src/services/dashboard.js` and not inline.
- `style-src` allows `'unsafe-inline'` because the dashboard uses many `style="..."` attributes. That permits inline styling only, not script.
- `connect-src 'self'` covers `fetch()` and the same-origin `/ws/logs` WebSocket.
- `upgrade-insecure-requests` is deliberately not sent: the service is usually plain HTTP on a LAN and that directive would make the browser rewrite its own sub-requests to HTTPS and break the page.
- **TLS and HSTS remain the reverse proxy's responsibility.** `Strict-Transport-Security` is off by default and opt-in with `healthCheck.hsts` ([CONFIG.md](CONFIG.md#healthcheck-optional)). These headers are not a transport story: they do not encrypt anything.

### Dashboard assets

The dashboard loads no external scripts. Chart.js is declared in `package.json`, so Dependabot, `npm audit` and Trivy cover it like every other dependency, and it is served from the application at the single fixed route `/vendor/chart.umd.min.js` (no directory is exposed). Opening the dashboard contacts no third party, so nothing about the operator's address or use of the tool leaves the host. (#244)

### Transport Encryption

**Policy**: All external communication MUST use HTTPS/TLS

**Current Implementation**:
- Actual Budget API: HTTPS (when properly configured by user)
- GoCardless/Nordigen API: HTTPS (enforced by provider)

**Validation**:
Ensure server URLs use `https://` in production:
```javascript
if (url.startsWith('http://') && !url.includes('localhost')) {
    console.warn('Warning: Using unencrypted HTTP connection');
}
```

### Certificate Validation

**Policy**: SSL/TLS certificates MUST be validated

**Implementation**:
Node.js validates certificates by default. Never disable validation:

**Bad Practice (Don't Do This)**:
```javascript
// NEVER DO THIS:
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
```

### Rate Limiting

**Policy**: HTTP endpoints MUST have rate limiting to prevent abuse

**Current Implementation**:
- Health check endpoint: 60 requests/minute per IP
- Implemented using `express-rate-limit` middleware

```javascript
const limiter = rateLimit({
  windowMs: 60 * 1000,        // 1 minute
  max: 60,                    // 60 requests per minute
  standardHeaders: true,
  message: 'Too many requests, please try again later.'
});
```

**Behind a reverse proxy**: the limit is per client IP only when `healthCheck.trustProxy` is set to match the proxy (see [CONFIG.md](CONFIG.md#healthcheck-optional)). Unset, every request appears to come from the proxy, so all clients share one 60/minute bucket. Set too loosely (`true` on a port that is also reachable directly), clients can fake their IP and bypass the limit. `express-rate-limit`'s own configuration checks stay enabled.

**Note**: Telegram bot API calls currently have no rate limiting (see Improvement Areas).

### Metrics endpoints (#247)

`/metrics` and `/metrics/prometheus` name the configured servers and their last sync result. Network controls are the primary recommendation: bind `healthCheck.host` to `127.0.0.1` where possible, and firewall port 3000 to the monitoring host. `healthCheck.auth` (bearer token or basic) is a second layer for operators who cannot do that. It is off by default so an upgrade never breaks an existing scrape, and it is separate from the dashboard login. `/health` and `/ready` are never authenticated. The dashboard API serves the same server list, so set `healthCheck.dashboard.auth` as well, or disable the dashboard, for the data to be closed. See [HEALTH_CHECK.md](HEALTH_CHECK.md#which-endpoints-are-authenticated).

### Firewall Configuration

**Recommendations**:
- Restrict outbound connections to known Actual servers
- Allow outbound HTTPS to GoCardless API domains
- Inbound: only port 3000, and only from the hosts that use the dashboard or
  scrape the metrics. The shipped `docker-compose.yml` publishes it on
  `127.0.0.1`, so by default nothing beyond the Docker host can connect; see
  [Container hardening](DOCKER_DEPLOYMENT.md#container-hardening-253) before
  opening it.

---

## 🔍 Data Privacy

### Financial Data Handling

**Principle**: Minimize exposure of sensitive financial information

**Current Data Flows**:
1. **Actual Budget Server → Sync Service**: Budget file with transactions
2. **GoCardless API → Actual Budget Server**: Bank transaction data
3. **Sync Service → Logs**: Account IDs and sync status (no balances/amounts)

**Privacy Controls**:
- ✅ Sync service doesn't log transaction amounts, payees or the raw `runBankSync` result, even at DEBUG (only counts, key names and array lengths; covered by `src/__tests__/debugResultLeak.test.js`)
- ✅ Sync service doesn't log account balances
- ✅ Sync service doesn't log account numbers
- ✅ Data cached locally in isolated directories per server
- ⚠️ Account names may appear in logs (consider if PII concern)

### Logging Best Practices

**DO Log**:
- Account IDs (UUIDs, not sensitive)
- Sync success/failure status
- Error types and retry attempts
- Timestamp and duration

**DON'T Log**:
- Transaction amounts
- Account balances
- Account numbers
- Payee names (if present)
- Transaction descriptions

**Example (Good)**:
```javascript
console.log(`Successfully synced account ${account.id}`);
```

**Example (Bad)**:
```javascript
console.log(`Account ${account.name}: Balance is $${account.balance}`);
```

### Data Retention

**Current Implementation**:
- No persistent storage of sync history
- Data directories contain cached budget files
- Logs retained based on system/container log rotation (see "Log retention in Docker" below)

**Recommendations**:
- Clear old cache files periodically (>30 days)
- Rotate logs regularly (daily/weekly)
- Don't store logs in persistent cloud storage without encryption

### Log retention in Docker (#451)

In a container, stdout is the main log sink, and the Docker log driver keeps it. The default `json-file` driver has no size limit, so without a cap the container log grows until the container is removed and holds every logged account name and sync error for that time.

Cap it in `docker-compose.yml` (the shipped file already does):

```yaml
services:
  actual-sync:
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "5"
```

The equivalent for `docker run`:

```bash
docker run --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 ...
```

The Unraid template passes the same `--log-opt` flags in its extra parameters.

- The 30-file rotation (`rotation.maxFiles`) applies to the optional file sink only. It does not limit stdout or the Docker log driver.
- The compose file and the Unraid template both mount `/app/logs`, so the file sink is on and persisted by default in those setups. Set `logging.logDir: null` in config.json to turn it off and keep logs on stdout only.
- Syslog over UDP is plaintext and best effort: anyone on the network path can read it and datagrams can be lost. It is not an audit log. Use it for convenience, not as the record of who did what.

---

## 🛡️ Access Control

### File System Permissions

**Data Directories**:
- Should be readable/writable only by service user
- Recommended permissions: `700` (owner only)
- Should not be in shared/public directories

**Configuration Files**:
- `.env` should be `600` (owner read/write only)
- Source files can be `644` (world-readable)

**Setup Script**:
```bash
chmod 600 .env
chmod 700 /app/dataDir_*
```

### Service Account

**Recommendations**:
- Run service as dedicated user (not root)
- Use least-privilege principle
- Limit access to only required resources

**In the container (#253)**: the image starts as root only to apply
`PUID`/`PGID` and fix ownership of the writable volumes, then drops to
`actualuser`. The shipped compose file, the README examples and the Unraid
template drop every Linux capability except the three that entrypoint needs
(CHOWN, SETUID, SETGID) and set `no-new-privileges`, so the application runs
with no capability and cannot regain one. Setting `user:` instead removes the
root phase altogether and needs no capability. The read-only root filesystem
is an opt-in for the default IDs. Each control, its evidence and how to relax
it: [Container hardening](DOCKER_DEPLOYMENT.md#container-hardening-253).

---

## 🐛 Vulnerability Management

### Dependency Scanning

**Policy**: Check for vulnerabilities monthly at minimum

**Implementation**:
```bash
npm audit --audit-level=high
```

**Enforcement** (#250): CI runs `node scripts/auditGate.js` (a wrapper over `npm audit` at the high level, with an expiring allowlist) on every push and pull request and fails the build on any high or critical advisory. Pull requests also run `actions/dependency-review-action` (`fail-on-severity: high`), which blocks a PR that introduces a vulnerable dependency. An unfixable advisory can be accepted for a limited time in `.github/audit-allowlist.json`; see [CI/CD, Dependency checks](CI_CD.md#dependency-checks).

**Response Protocol**:
1. **Critical/High**: Patch within 7 days
2. **Medium**: Patch within 30 days
3. **Low**: Patch in next regular update cycle

### Image provenance and SBOM (#252)

Every published Docker image carries a BuildKit SBOM (SPDX) and SLSA provenance
in the registry, plus a signed GitHub artifact attestation per registry. The
SBOM is also attached to each GitHub release. Users verify the digest they pulled with a command that pins the signer
workflow and ref and requires a push build (#520). The command and the meaning of each flag
are in [DOCKER_DEPLOYMENT.md](DOCKER_DEPLOYMENT.md#verifying-the-image):

```bash
gh attestation verify oci://ghcr.io/agigante80/actual-sync@sha256:<digest> \
  --repo agigante80/Actual-sync \
  --cert-identity-regex '^https://github\.com/agigante80/Actual-sync/\.github/workflows/ci-cd\.yml@refs/(heads/main|tags/v[0-9]+\.[0-9]+\.[0-9]+)$' \
  --deny-self-hosted-runners \
  --format json \
  --jq 'if length > 0 and all(.[]; .verificationResult.signature.certificate.buildTrigger == "push") then true else error("not a push build from a release ref") end'
```

It passes when it exits 0 and prints `true`; a dispatched build or an empty result exits non-zero. Needs `gh` 2.97.0 or newer (the version the command was verified on).

**Caveat, recorded on purpose:** provenance attests how and where an artifact
was built. It does not attest that the build was authorised, that the commit
was legitimate, or that the source was not malicious. A compromised action
inside the build would be faithfully attested as a legitimate build, which is
why the third-party actions in the workflow are pinned to commit SHAs
([CI/CD](CI_CD.md#pinning-third-party-actions)). Treat the attestation as a
control against a substituted or re-tagged image, not as a review of the code.

**Build cache (#524):** for tags whose commit carries the #524 change (first
covered version: to be filled in at release), the `X.Y.Z` and `latest`
attestations come from uncached `v*` tag builds, and `main` builds publish only
the `main` tag. `main` and `development` builds still use the shared cache.
Tags `v1.25.3` and earlier keep the old workflow (a dispatch or re-run uses the
workflow at the tag's commit, and a new `v*` tag on an older commit runs the
old workflow too), so a dispatch, re-run or new tag there can still
publish and sign cached `X.Y.Z` and `latest`; the re-run window of the `v1.25.3`
push run lasts until about 2026-12-31. Re-runs of pre-change `main` push runs
can likewise move `latest` to a `refs/heads/main` signer and republish `X.Y.Z` until about
2026-12-31; a tag source-ref pin rejects that build. Only a check on the
trigger of the signing run excludes the dispatch route (#520).

### Release secrets (#510)

`DOCKERHUB_TOKEN` lives in the `release` environment (branches `main` and
`development`, tags `v*`) and `APP_PRIVATE_KEY` in `release-app` (branch `main`),
not as repository secrets, so a workflow on an arbitrary pushed branch cannot read
them. Why, the setup order and the Docker Hub token scope are in
[CI/CD](CI_CD.md#release-secrets-and-environments). A Jest test pins that every job
reading either secret declares its environment.

**Residual risk, recorded on purpose:** environments do not cover the GHCR path. A
workflow pushed to any branch can still publish and sign a GHCR image with
`GITHUB_TOKEN`, so an attestation shows where an image was built, not that the build
was authorised. This is outside #510; tracked in
[#520](https://github.com/agigante80/Actual-sync/issues/520). Environments are also only
as strong as the protection of `main` and `development` (setup step 1 in CI/CD).

**What remains after #520.** The documented check now rejects an image attested from
any ref other than `main` or a `v*` tag, and a manually dispatched build. It cannot
tell an authorised build from an unauthorised one on those refs: until the
maintainer applies a `v*` tag ruleset and `main` branch protection, an identity
with write access can still push `main` or a `v*` tag and obtain an attestation that
passes it. Also open, tracked in [#520](https://github.com/agigante80/Actual-sync/issues/520):

- Attestations produced before this check stay valid, because `gh attestation verify`
  has no not-before filter. Pin a known-good digest.
- `DOCKERHUB_TOKEN` and `APP_PRIVATE_KEY` are still repository-level secrets beside
  the environments until they are deleted (#510).
- A release build that reads the shared Actions build cache can sign cache content
  from an earlier run of another trigger: provenance does not cover build-cache
  inputs. Fixed for new builds by [#524](https://github.com/agigante80/Actual-sync/issues/524).
  Re-running an old release push run (tags v1.22.0 to v1.25.2) uses that tag's own
  workflow, so #524 does not close that route; it closes as the re-run windows expire
  (about 2026-12-04 for v1.22.1 to v1.25.1, about 2026-12-31 for v1.25.2) or when the
  maintainer deletes those runs.
- Provenance does not show that an image is current.

### Security Updates

**Automated Tools**:
- Dependabot (GitHub)
- Renovate Bot
- Snyk

**Cooldown (#251)**: Dependabot version updates wait before proposing a new release: 5 days for npm patch and minor, 7 days for npm major, 5 days for GitHub Actions. Malicious package versions are usually detected and unpublished within hours to a couple of days, so a short wait skips most of them. It is a probabilistic control, not a guarantee. Security updates are exempt on purpose: they respond to a known advisory, where waiting only increases exposure. The policy and its rationale live in `.github/dependabot.yml`, and `src/__tests__/dependabotConfig.test.js` fails if a cooldown is added to the security entry.

**Manual Process**:
1. Review `npm audit` output
2. Update vulnerable packages: `npm update`
3. Test thoroughly after updates
4. Document in changelog

---

## 🚨 Incident Response

### Security Incident Definition

A security incident includes:
- Credential exposure (committed to git, leaked in logs)
- Unauthorized access to Actual Budget servers
- Dependency vulnerability exploitation
- Data breach or exposure

### Response Procedure

**Immediate Actions** (within 1 hour):
1. **Contain**: Stop affected service instances
2. **Assess**: Determine scope and impact
3. **Notify**: Alert stakeholders (if applicable)
4. **Document**: Record timeline and actions

**Short-term Actions** (within 24 hours):
1. **Rotate Credentials**: Change all potentially compromised passwords
2. **Patch**: Apply security fixes if vulnerability involved
3. **Verify**: Confirm incident is contained
4. **Communicate**: Update stakeholders on status

**Long-term Actions** (within 1 week):
1. **Root Cause Analysis**: Determine how incident occurred
2. **Prevention**: Implement measures to prevent recurrence
3. **Documentation**: Update security policies and procedures
4. **Review**: Conduct post-incident review

### Credential Exposure Response

**If credentials are committed to git**:
1. Immediately rotate all exposed credentials
2. Use `git filter-branch` or BFG Repo-Cleaner to remove from history
3. Force-push cleaned history
4. Notify anyone who may have cloned the repository
5. Review access logs for unauthorized access

**If credentials appear in logs**:
1. Rotate affected credentials
2. Purge logs containing credentials
3. Fix logging code to prevent recurrence
4. Review log aggregation systems for exposure

---

## 🤖 AI Safety Constraints

### AI Agent Security Rules

When AI agents interact with this codebase (see CLAUDE.md):

**MUST**:
- Validate that `.env` is in `.gitignore`
- Warn if credentials appear in source files
- Check for common security anti-patterns
- Run `npm audit` before dependency changes

**MUST NOT**:
- Disable certificate validation
- Commit `.env` files
- Hardcode credentials
- Disable security features for convenience

### Code Review Triggers

AI agents must request human review for:
- Changes to authentication logic
- Modifications to credential handling
- Network security configuration changes
- Changes affecting rate limiting (DoS risk)

---

## 🔒 Compliance Considerations

### GDPR (EU Users)

**Relevant Provisions**:
- **Data Minimization**: Only collect necessary data
- **Purpose Limitation**: Use data only for sync purposes
- **Storage Limitation**: Don't retain data longer than needed

**Current Compliance**:
- ✅ No unnecessary data collection
- ✅ Data used only for intended sync purpose
- ⚠️ No automatic data cleanup (user responsible)

**User Rights**:
Users control their own Actual Budget data. This sync service doesn't create new data storage obligations.

### PCI-DSS (If Handling Card Data)

**Important**: This sync service should **never** handle raw payment card data.

GoCardless/Nordigen provides bank transaction data (already processed), not raw card numbers. Service is **not in scope** for PCI-DSS as it doesn't process, store, or transmit cardholder data.

---

## 🛠️ Security Testing

### Pre-Deployment Security Checks

Before deploying to production:
- [ ] Run `npm audit` and resolve issues
- [ ] Verify `.env` not committed to git
- [ ] Check no credentials in source files
- [ ] Validate HTTPS used for all external connections
- [ ] Confirm data directories have correct permissions
- [ ] Review logs for sensitive data exposure

### Ongoing Security Practices

**Monthly**:
- Run dependency vulnerability scan
- Review access logs (if available)
- Check for updates to Actual Budget API

**Quarterly**:
- Rotate credentials
- Review and update security policies
- Audit code for security improvements

**Annually**:
- Comprehensive security review
- Penetration testing (if applicable)
- Update threat model

---

## 📋 Security Checklist

### Development Environment

- [ ] `.env` file in `.gitignore`
- [ ] No credentials in source files
- [ ] Using strong, unique passwords
- [ ] Dependencies up to date
- [ ] `npm audit` shows no critical issues

### Production Environment

- [ ] Service running as non-root user
- [ ] Data directories have restrictive permissions (700)
- [ ] `.env` file has restrictive permissions (600)
- [ ] HTTPS used for all Actual server connections
- [ ] Logs don't contain sensitive data
- [ ] Regular backups of `.env` (stored securely)

### Ongoing Operations

- [ ] Monthly dependency vulnerability scans
- [ ] Quarterly credential rotation
- [ ] Log review for suspicious activity
- [ ] Monitoring for failed authentication attempts
- [ ] Incident response plan documented and accessible

---

## 🔍 Security Audit Findings

**Last Audit**: December 7, 2025  
**Overall Security Score**: 86/100 (🟢 GOOD)  
**Risk Level**: 🟡 LOW-MEDIUM

### Summary

- **Critical Vulnerabilities**: 0
- **High Severity**: 0
- **Medium Severity**: 2
- **Low Severity**: 5
- **Informational**: 3

### Positive Security Findings ✅

1. **No Hardcoded Credentials**: All secrets properly externalized
2. **Zero Dependency Vulnerabilities**: npm audit clean (0 CVEs)
3. **SQL Injection Protection**: Parameterized queries throughout
4. **Container Security**: Non-root user, multi-stage build, health checks
5. **Authentication & Authorization**: Chat ID verification implemented
6. **Rate Limiting**: HTTP endpoints protected (60 req/min)
7. **Comprehensive Documentation**: 437 lines of security documentation
8. **Input Validation**: Schema-based config validation
9. **No Dangerous Code Patterns**: No eval(), exec(), innerHTML usage
10. **Proper Error Handling**: Errors logged without exposing sensitive data

### Current Vulnerabilities

**Medium Severity**:
- **M-1**: Missing security headers (CVSS 5.3) - HTTP endpoints lack security headers
- **M-2**: Outdated dependencies (CVSS 4.3) - 3 packages have available updates

**Low Severity**:
- **L-1**: No automated secret scanning (CVSS 3.1)
- **L-2**: Missing HTTPS enforcement warnings (CVSS 3.7)
- **L-3**: No input sanitization for Telegram bot (CVSS 3.1)
- **L-4**: SQLite file permissions not enforced (CVSS 3.3)
- **L-5**: No rate limiting on Telegram API (CVSS 2.7)

**Informational**:
- **I-1**: Bot tokens logged in debug mode
- **I-2**: No security.txt/SECURITY.md file
- **I-3**: No Content Security Policy headers

### Remediation Plan

Security remediation work is tracked via [GitHub issues](https://github.com/agigante80/Actual-sync/issues).

**Immediate Actions** (3 hours):
- Add security headers with helmet package (1h)
- Update dependencies to latest versions (2h)

**Short-Term Actions** (5 hours):
- Setup automated secret scanning with gitleaks (1h)
- Add input sanitization for Telegram bot (1h)
- Enforce SQLite file permissions (30m)
- Add HTTPS enforcement warnings (30m)

**Medium-Term Actions** (9 hours):
- Implement Telegram API rate limiting (2h)
- Create SECURITY.md file (15m)
- Add ESLint security plugin (1h)
- Build CI/CD security pipeline (2h)

### Compliance Assessment

**OWASP Top 10 (2021)**: 90% Compliant (9/10)
- ✅ A01: Broken Access Control - COMPLIANT
- ✅ A02: Cryptographic Failures - COMPLIANT
- ✅ A03: Injection - COMPLIANT
- ✅ A04: Insecure Design - COMPLIANT
- ⚠️ A05: Security Misconfiguration - PARTIAL (missing headers)
- ✅ A06: Vulnerable Components - COMPLIANT
- ✅ A07: Authentication Failures - COMPLIANT
- ✅ A08: Data Integrity Failures - COMPLIANT
- ✅ A09: Security Logging Failures - COMPLIANT
- ✅ A10: SSRF - COMPLIANT

**CIS Docker Benchmark**: Partial Compliance
- ✅ Non-root user implementation
- ✅ Multi-stage builds
- ✅ Health checks configured
- ⚠️ File permissions not explicitly enforced
- ⚠️ Resource limits not configured

### Security Testing Procedures

**Manual Security Checks**:
```bash
# 1. Dependency vulnerability scan
npm audit

# 2. Check for outdated packages
npm outdated

# 3. Secret scanning (requires gitleaks)
gitleaks detect --source . --verbose

# 4. Security linting (requires ESLint security plugin)
npm run lint:security

# 5. Container security scan (requires Docker)
docker scout cves actual-sync:latest
```

**Automated Security Scanning** (Planned):
- Pre-commit hooks with gitleaks
- GitHub Actions security workflow
- Dependabot for dependency updates
- ESLint security rules in CI/CD
- Container scanning with Trivy

### Tool Integration

**Recommended Security Tools**:

1. **gitleaks** - Secret scanning
   ```bash
   brew install gitleaks
   gitleaks detect --source . --verbose
   ```

2. **npm audit** - Dependency scanning (built-in)
   ```bash
   npm audit --audit-level=high
   ```

3. **ESLint Security Plugin** - Code pattern analysis
   ```bash
   npm install --save-dev eslint-plugin-security
   ```

4. **Snyk** - Comprehensive vulnerability scanning
   ```bash
   npm install -g snyk
   snyk test
   ```

5. **Trivy** - Container vulnerability scanning
   ```bash
   trivy image actual-sync:latest
   ```

6. **OpenSSF Scorecard** - Weekly supply chain posture check (workflow `scorecard.yml`, results in the Security tab next to CodeQL and Trivy). It measures rather than fixes; the checks the project acts on and the ones it ignores on purpose are listed in [CI/CD: OpenSSF Scorecard](CI_CD.md#openssf-scorecard).

---

## 🔍 Automated Security Scanning

### CI/CD Security Pipeline

Actual-sync includes automated security scanning in the CI/CD pipeline via GitHub Actions.

**Workflow File**: `.github/workflows/ci-cd.yml`

### Security Scanning Jobs

#### 1. Dependency Auditing

**Tool**: `npm audit`

**Runs**: Every push, pull request, and manual trigger

**Location**: Test job in CI/CD workflow

**What It Checks**:
- Known vulnerabilities in npm packages
- Dependency tree for security issues
- Severity levels: CRITICAL, HIGH, MEDIUM, LOW

**Action on Findings**:
- Pipeline continues (warnings only)
- Results logged in workflow summary
- Manual review recommended for HIGH/CRITICAL

**Example**:
```bash
# In CI/CD pipeline:
npm audit --audit-level=high
```

#### 2. Container Vulnerability Scanning

**Tool**: [Trivy](https://github.com/aquasecurity/trivy) by Aqua Security

**Runs**: After Docker test build completes

**Supply chain** (#249): every GitHub Action in every workflow is pinned to a full commit SHA with a version comment, so a repointed tag or compromised upstream branch cannot run new code in CI, where Docker Hub, GitHub App and Codecov credentials are in scope. `scripts/check-action-pins.sh` fails CI on any unpinned reference, and Dependabot's `github-actions` entry keeps the pins current. See [CI/CD: Pinning third-party actions](CI_CD.md#pinning-third-party-actions). The Docker base image is pinned the same way (`node:22-alpine` by digest), and Dependabot's `docker` entry proposes a digest bump when a patched base is published (#362).

**Location**: `security-scan` job in CI/CD workflow

**What It Scans**:
- Alpine Linux OS packages
- Node.js application dependencies
- Filesystem for misconfigurations
- Hardcoded secrets (basic detection)

**Scan Coverage**:
```
┌─────────────────────┐
│  Docker Image Scan  │
│                     │
│  ├─ OS Packages     │  ← Alpine Linux CVEs
│  ├─ npm Packages    │  ← Node.js vulnerabilities
│  ├─ Filesystem      │  ← Config issues
│  └─ Secrets         │  ← Hardcoded credentials
└─────────────────────┘
```

**Severity Filters**:
- **CRITICAL**: Actively exploited, fix immediately
- **HIGH**: Serious vulnerabilities with known exploits
- **MEDIUM**: Moderate risk issues

**Report Formats**:
1. **SARIF** - Uploaded to GitHub Security tab
2. **Table** - Displayed in workflow summary
3. **JSON** - Archived for historical tracking

#### 3. SARIF Integration

**What is SARIF?**: Static Analysis Results Interchange Format

**Benefits**:
- Centralized security findings in GitHub Security tab
- Integration with GitHub Advanced Security
- Automated alerts for new vulnerabilities
- Historical vulnerability tracking
- Pull request annotations

**Where to View**:
1. Repository → **Security** tab
2. Click **Code scanning** alerts
3. Filter by tool: **Trivy**

**Alert Example**:
```
┌────────────────────────────────────────────┐
│ High Severity - CVE-2024-12345             │
│ Package: express@4.17.1                    │
│ Fixed in: express@4.18.2                   │
│ CVSS Score: 7.5                            │
│ Description: XSS vulnerability in query... │
└────────────────────────────────────────────┘
```

#### 4. Security Scanning Workflow

```
┌──────────────────┐
│  Docker Build    │
│  Completed       │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  Build Image     │
│  for Scanning    │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  Run Trivy       │
│  Scan (SARIF)    │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  Upload SARIF    │
│  to GitHub       │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  Run Trivy       │
│  Scan (Table)    │
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│  Display Summary │
│  in Workflow     │
└──────────────────┘
```

**Duration**: ~2-3 minutes per scan

### Scan Frequency

| Event | Frequency | Purpose |
|-------|-----------|---------|
| **Push to main** | Every push | Production security validation |
| **Push to development** | Every push | Development build verification |
| **Pull Requests** | Every PR | Pre-merge security check |
| **Manual Trigger** | On-demand | Ad-hoc security validation |
| **Scheduled** | (Optional) | Continuous monitoring |

**Note**: Scheduled scans can be added via workflow cron trigger for continuous vulnerability monitoring.

### Handling Scan Results

#### Critical/High Severity Vulnerabilities

**Immediate Actions**:
1. Review finding in GitHub Security tab
2. Click vulnerability for detailed information
3. Check if exploit affects your use case
4. Review suggested fixes from Trivy

**Remediation Steps**:
```bash
# Update affected package
npm update <package>

# Or specific version
npm install <package>@<fixed-version>

# Run audit to verify fix
npm audit

# Test locally
npm test

# Commit and push
git add package*.json
git commit -m "fix: update <package> to resolve CVE-XXXX-XXXXX"
git push
```

**Verification**:
- New CI/CD run will re-scan
- Check GitHub Security tab for resolution
- Alert should auto-close if fixed

#### Medium/Low Severity Vulnerabilities

**Actions**:
1. Track in issue tracker
2. Prioritize in backlog
3. Include in next maintenance release
4. Monitor for exploit activity

**Documentation**:
- Track in a GitHub issue
- Link GitHub Security alert
- Estimate fix effort

#### False Positives

**Suppression via .trivyignore**:
```bash
# Create suppression file
cat > .trivyignore << 'EOF'
# False positive: Not used in our code path
CVE-2024-12345

# Accepted risk: No fix available, low impact
CVE-2024-67890

# Waiting for upstream fix
CVE-2024-11111
EOF

# Commit suppression
git add .trivyignore
git commit -m "chore: suppress false positive security alerts"
git push
```

**Document Suppression**:
- Add comment explaining why suppressed
- Link to GitHub issue tracking fix
- Set reminder to review quarterly

### Security Scan Configuration

#### Customizing Trivy Scan

Edit `.github/workflows/ci-cd.yml`:

```yaml
- name: Run Trivy vulnerability scanner
  uses: aquasecurity/trivy-action@master
  with:
    image-ref: ${{ env.DOCKER_IMAGE_NAME }}:scan
    format: 'sarif'
    output: 'trivy-results.sarif'
    
    # Severity levels to scan for
    severity: 'CRITICAL,HIGH,MEDIUM'
    
    # Ignore vulnerabilities with no fix
    ignore-unfixed: true
    
    # Exit code on findings (0 = continue, 1 = fail)
    exit-code: '0'
    
    # Vulnerability database
    vuln-type: 'os,library'
    
    # Scan secrets
    scanners: 'vuln,secret'
```

#### Pipeline Failure Thresholds

**Current Behavior**: Pipeline continues even with vulnerabilities (warnings only)

**To Fail on Vulnerabilities**:
```yaml
- name: Run Trivy vulnerability scanner
  uses: aquasecurity/trivy-action@master
  with:
    exit-code: '1'  # Fail pipeline on findings
    severity: 'CRITICAL,HIGH'  # Only fail on serious issues
```

**Recommendation**: Keep as warnings initially, then enable failure after baseline fixes are complete.

### Security Notifications

#### GitHub Security Alerts

**Automatic Notifications**:
- GitHub sends email when new vulnerabilities detected
- Dependabot alerts for dependency vulnerabilities
- Code scanning alerts for Trivy findings

**Configure**:
1. Settings → Security & analysis
2. Enable **Dependabot alerts**
3. Enable **Dependabot security updates**
4. Enable **Code scanning** (for Trivy)

#### Custom Notifications

Add to CI/CD workflow for Slack/Discord/Email:

```yaml
- name: Notify on security findings
  if: steps.trivy.outputs.vulnerabilities != '0'
  uses: slackapi/slack-github-action@v1
  with:
    webhook-url: ${{ secrets.SLACK_WEBHOOK }}
    payload: |
      {
        "text": "⚠️ Security vulnerabilities found in ${{ github.repository }}",
        "blocks": [
          {
            "type": "section",
            "text": {
              "type": "mrkdwn",
              "text": "Security scan found vulnerabilities.\nCheck: ${{ github.server_url }}/${{ github.repository }}/security/code-scanning"
            }
          }
        ]
      }
```

### Security Metrics

#### Tracking Security Posture

**Metrics to Monitor**:
1. **Vulnerability Count**: Total open security findings
2. **Time to Remediation**: Days from discovery to fix
3. **Critical/High Count**: Serious vulnerabilities only
4. **Fix Rate**: Percentage resolved each sprint
5. **False Positive Rate**: Suppressed vs. actual issues

**View in GitHub**:
- Security tab → Overview → Metrics
- Insights tab → Security (for organizations)

#### Security Dashboard

Create custom dashboard using GitHub API:
```javascript
// Fetch code scanning alerts
GET /repos/{owner}/{repo}/code-scanning/alerts

// Filter by tool
?tool_name=Trivy

// Filter by severity
&severity=critical,high

// Get metrics
&state=open
```

### Security Best Practices

#### 1. Regular Dependency Updates

**Schedule**: Monthly dependency updates

**Process**:
```bash
# Check outdated packages
npm outdated

# Update non-breaking changes
npm update

# Check for security updates
npm audit

# Test after updates
npm test

# Commit if tests pass
git add package*.json
git commit -m "chore: update dependencies"
git push
```

#### 2. Monitor Security Advisories

**Resources**:
- GitHub Security Advisories: https://github.com/advisories
- npm Security Advisories: https://github.com/advisories?query=ecosystem%3Anpm
- Node.js Security Releases: https://nodejs.org/en/blog/vulnerability/

**Subscribe to**:
- GitHub repository watch → Security alerts
- npm security mailing list
- Dependabot pull requests

#### 3. Security Review Checklist

Before each release:

- [ ] Run `npm audit` and resolve HIGH/CRITICAL
- [ ] Check GitHub Security tab for open alerts
- [ ] Review `.trivyignore` suppressions (still valid?)
- [ ] Update dependencies to latest patch versions
- [ ] Run full test suite
- [ ] Scan Docker image with Trivy locally
- [ ] Review open security issues on GitHub
- [ ] Update security documentation if needed

#### 4. Incident Response

If critical vulnerability discovered:

**Hour 0-1: Assessment**
- Confirm vulnerability affects your deployment
- Determine exploit likelihood
- Assess potential impact

**Hour 1-4: Mitigation**
- Apply temporary workaround if available
- Update to patched version
- Run full test suite
- Deploy fix to production

**Hour 4-24: Verification**
- Monitor for exploitation attempts
- Verify fix resolves vulnerability
- Update security documentation
- Notify stakeholders

**Day 1-7: Post-Incident**
- Conduct post-mortem
- Update incident response plan
- Improve detection/prevention

### Security Scanning Documentation

For complete CI/CD documentation including security scanning setup, see:
- **[docs/CI_CD.md](CI_CD.md)** - Comprehensive CI/CD guide
- **Security Scanning section** - Trivy configuration, SARIF integration, troubleshooting

---

## 🎓 Security Resources

### Documentation

- **Security issues & remediation tracking**: [GitHub issues](https://github.com/agigante80/Actual-sync/issues)
- **Security Policy**: `SECURITY.md` (planned)
- Actual Budget Security: https://actualbudget.org/docs/security
- OWASP Top 10: https://owasp.org/www-project-top-ten/
- Node.js Security Best Practices: https://nodejs.org/en/docs/guides/security/
- CIS Docker Benchmark: https://www.cisecurity.org/benchmark/docker

### Tools

- **npm audit**: Built-in vulnerability scanner
- **gitleaks**: Secret scanning and pre-commit hooks
- **Snyk**: Dependency vulnerability scanning
- **Trivy**: Container security scanning
- **ESLint Security**: Code pattern analysis
- **Semgrep**: Static application security testing (SAST)
- **Docker Scout**: Container vulnerability analysis

---

## 📞 Security Contacts

### Reporting Vulnerabilities

The reporting policy lives in one place: **[SECURITY.md](../SECURITY.md)** at the repository root (supported versions, the private channel, what to include and what to leave out, response targets, and coordinated disclosure). Report privately through GitHub's [Report a vulnerability](https://github.com/agigante80/Actual-sync/security/advisories/new) form, never as a public issue or pull request.

---

## 📜 Security Policy Version

**Version**: 1.0

**Last Updated**: December 4, 2025

**Next Review**: March 4, 2026 (Quarterly)

**Changelog**:
- December 4, 2025: Initial security policy created

---

**Note**: This security policy should be reviewed and updated regularly as the project evolves and new threats emerge.
