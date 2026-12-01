/**
 * Drift guard for the documented image provenance check (#520).
 *
 * `gh attestation verify ... --repo <repo>` alone accepts an attestation made by
 * any workflow ref of this repository. The documented command therefore pins the
 * signer with one anchored `--cert-identity-regex`, rejects self-hosted runners and
 * requires the certificate's Build Trigger to be `push`. Every copy of that command
 * must stay identical, and no copy may drop back to a repository-only check.
 *
 * Style follows docDriftGuards.test.js: files are read from disk, and the scan is
 * forward-only (every full command found must be canonical, and the per-file counts
 * are pinned so a deleted or moved copy fails).
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(__dirname, 'fixtures');

// The one canonical signer regex: this repository's ci-cd.yml workflow at
// refs/heads/main or at a semver release tag. Anchored, dots escaped.
const CANONICAL_REGEX =
    '^https://github\\.com/agigante80/Actual-sync/\\.github/workflows/ci-cd\\.yml@refs/(heads/main|tags/v[0-9]+\\.[0-9]+\\.[0-9]+)$';
const CANONICAL_JQ = 'all(.[]; .verificationResult.signature.certificate.buildTrigger == "push")';

// Historical records are not scanned.
const EXCLUDED = [/^docs\/plans\//, /^docs\/roadmap\.md$/, /(^|\/)CHANGELOG/i];

// Expected full commands per file. Every other scanned file must hold none.
const EXPECTED_COUNTS = {
    'README.md': 1,
    'docs/DOCKER_DEPLOYMENT.md': 1,
    'docs/SECURITY_AND_PRIVACY.md': 1,
    '.github/workflows/ci-cd.yml': 1,
};

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else out.push(full);
    }
    return out;
}

function scannedFiles() {
    const rels = ['README.md'];
    for (const dir of ['docs', 'docker/description', '.github/workflows']) {
        const abs = path.join(ROOT, dir);
        if (fs.existsSync(abs)) {
            walk(abs).forEach((f) => rels.push(path.relative(ROOT, f).split(path.sep).join('/')));
        }
    }
    return rels
        .filter((r) => /\.(md|yml|yaml|txt)$/.test(r))
        .filter((r) => !EXCLUDED.some((re) => re.test(r)));
}

// Strip leading whitespace and `#` comment prefixes, join `\` continuations, and keep
// only full commands: `gh attestation verify` followed by `oci://` in the same command.
// Prose mentions without an image reference are not commands.
function extractCommands(text) {
    const lines = text.split('\n').map((l) => l.replace(/^[\s#]+/, '').trimEnd());
    const commands = [];
    for (let i = 0; i < lines.length; i++) {
        const at = lines[i].indexOf('gh attestation verify');
        if (at === -1) continue;
        let cmd = lines[i].slice(at);
        while (cmd.endsWith('\\') && i + 1 < lines.length) {
            cmd = cmd.slice(0, -1).trimEnd() + ' ' + lines[++i];
        }
        if (cmd.includes('oci://')) commands.push(cmd.replace(/\s+/g, ' ').trim());
    }
    return commands;
}

const flagValue = (cmd, flag) => {
    const m = cmd.match(new RegExp(`${flag}\\s+(?:'([^']*)'|"([^"]*)"|(\\S+))`));
    return m ? (m[1] ?? m[2] ?? m[3]) : null;
};

// Returns the list of problems with one documented command. Empty means it is canonical.
function checkCommand(cmd) {
    const problems = [];
    const re = flagValue(cmd, '--cert-identity-regex');
    if (re === null) problems.push('no --cert-identity-regex (repository-only check)');
    else {
        if (!re.startsWith('^')) problems.push('regex not anchored at the start');
        if (!re.endsWith('$')) problems.push('regex not anchored at the end');
        if (/(^|[^\\])\./.test(re.replace(/\[[^\]]*\]/g, ''))) {
            problems.push('regex has an unescaped dot');
        }
        if (/\.\*|\.\+/.test(re)) problems.push('regex ends open with a wildcard');
        if (!/tags\/v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/.test(re)) {
            problems.push('regex lacks the strict semver tag pattern');
        }
        if (re !== CANONICAL_REGEX) problems.push('regex differs from the canonical regex');
    }
    if (!/--deny-self-hosted-runners(\s|$)/.test(cmd)) problems.push('no --deny-self-hosted-runners');
    if (!/--format json(\s|$)/.test(cmd)) problems.push('no --format json');
    if (flagValue(cmd, '--jq') !== CANONICAL_JQ) problems.push('Build Trigger --jq expression missing or different');
    if (/--source-ref(\s|=)/.test(cmd)) problems.push('uses --source-ref');
    return problems;
}

const SANS = {
    main: 'https://github.com/agigante80/Actual-sync/.github/workflows/ci-cd.yml@refs/heads/main',
    tag: 'https://github.com/agigante80/Actual-sync/.github/workflows/ci-cd.yml@refs/tags/v1.25.2',
    development: 'https://github.com/agigante80/Actual-sync/.github/workflows/ci-cd.yml@refs/heads/development',
    lookalikeBranch: 'https://github.com/agigante80/Actual-sync/.github/workflows/ci-cd.yml@refs/heads/main-x',
    nonSemverTag: 'https://github.com/agigante80/Actual-sync/.github/workflows/ci-cd.yml@refs/tags/v1.2.3-evil',
    otherWorkflow: 'https://github.com/agigante80/Actual-sync/.github/workflows/other.yml@refs/heads/main',
    otherRepo: 'https://github.com/evil/Actual-sync/.github/workflows/ci-cd.yml@refs/heads/main',
};

const grepMatches = (san) => {
    const r = spawnSync('grep', ['-E', CANONICAL_REGEX], { input: san + '\n', encoding: 'utf8' });
    if (r.error) return null; // grep not available: the JS check still runs
    return r.status === 0;
};

describe('documented attestation verify command (#520)', () => {
    const files = scannedFiles();
    const found = {};
    for (const rel of files) {
        const cmds = extractCommands(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
        if (cmds.length) found[rel] = cmds;
    }

    test('the scan covers the files that carry a command', () => {
        for (const rel of Object.keys(EXPECTED_COUNTS)) expect(files).toContain(rel);
        expect(files).not.toContain('docs/roadmap.md');
        expect(files.some((f) => f.startsWith('docs/plans/'))).toBe(false);
    });

    test('per-file command counts are exact (a deleted, extra or moved copy fails)', () => {
        const counts = Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.length]));
        expect(counts).toEqual(EXPECTED_COUNTS);
        expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(4);
    });

    test('every copy is canonical: anchored regex, self-hosted denial, Build Trigger check, no --source-ref', () => {
        for (const [rel, cmds] of Object.entries(found)) {
            for (const cmd of cmds) {
                expect({ rel, problems: checkCommand(cmd) }).toEqual({ rel, problems: [] });
            }
        }
    });

    test('every copy verifies a digest, not a mutable tag', () => {
        for (const [rel, cmds] of Object.entries(found)) {
            for (const cmd of cmds) {
                expect({ rel, ok: /oci:\/\/[^\s]+@sha256:<digest>/.test(cmd) }).toEqual({ rel, ok: true });
            }
        }
    });

    test('the checker reports each known-bad command as a failure', () => {
        const base = found['README.md'][0];
        const withRegex = (re) =>
            base.replace(/--cert-identity-regex '[^']*'/, `--cert-identity-regex '${re}'`);
        const bad = {
            'repo-only command':
                'gh attestation verify oci://ghcr.io/agigante80/actual-sync:latest --repo agigante80/Actual-sync',
            'unanchored regex': withRegex(CANONICAL_REGEX.slice(1, -1)),
            'unescaped dots': withRegex(CANONICAL_REGEX.replace(/\\\./g, '.')),
            'open tag pattern': withRegex(
                '^https://github\\.com/agigante80/Actual-sync/\\.github/workflows/ci-cd\\.yml@refs/(heads/main|tags/v.*)$'
            ),
            'no Build Trigger expression': base.replace(/--format json --jq '[^']*'/, ''),
            'no self-hosted denial': base.replace('--deny-self-hosted-runners', ''),
            'uses --source-ref': base + ' --source-ref refs/tags/v1.25.2',
        };
        for (const [name, cmd] of Object.entries(bad)) {
            expect({ name, failed: checkCommand(cmd).length > 0 }).toEqual({ name, failed: true });
        }
        expect(checkCommand(base)).toEqual([]);
    });

    test('the documented minimum gh version is 2.97.0 or newer', () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs/DOCKER_DEPLOYMENT.md'), 'utf8');
        const m = doc.match(/`gh` (\d+)\.(\d+)\.(\d+) or newer/);
        expect(m).not.toBeNull();
        const [maj, min, pat] = m.slice(1).map(Number);
        const atLeast = maj > 2 || (maj === 2 && (min > 97 || (min === 97 && pat >= 0)));
        expect(atLeast).toBe(true);
    });

    test('the Docker Hub description links the guide and carries no command', () => {
        const long = fs.readFileSync(path.join(ROOT, 'docker/description/long.md'), 'utf8');
        expect(long).not.toMatch(/gh attestation verify/);
        expect(long).toContain('docs/DOCKER_DEPLOYMENT.md#verifying-the-image');
    });

    test('CI/CD docs name the old-tag re-run windows and the run-deletion step', () => {
        const doc = fs.readFileSync(path.join(ROOT, 'docs/CI_CD.md'), 'utf8');
        expect(doc).toContain('gh run delete');
        expect(doc).toContain('46559992617');
        expect(doc).toContain('2026-12-31');
        expect(doc).toMatch(/#524/);
    });
});

describe('signer regex (#520)', () => {
    test.each([
        ['main run', SANS.main],
        ['release tag run', SANS.tag],
    ])('accepts the legitimate SAN: %s', (_n, san) => {
        expect(new RegExp(CANONICAL_REGEX).test(san)).toBe(true);
        const g = grepMatches(san);
        if (g !== null) expect(g).toBe(true);
    });

    test.each([
        ['development branch', SANS.development],
        ['look-alike branch ref', SANS.lookalikeBranch],
        ['non-semver tag ref', SANS.nonSemverTag],
        ['another workflow file', SANS.otherWorkflow],
        ['another repository', SANS.otherRepo],
    ])('rejects: %s', (_n, san) => {
        expect(new RegExp(CANONICAL_REGEX).test(san)).toBe(false);
        const g = grepMatches(san);
        if (g !== null) expect(g).toBe(false);
    });
});

describe('Build Trigger expression against recorded --format json output (#520)', () => {
    const load = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));

    // Same logic as CANONICAL_JQ: every attestation must report buildTrigger == "push".
    const allPush = (docs) => docs.every((d) => d.verificationResult.signature.certificate.buildTrigger === 'push');

    const jq = (file) => {
        const r = spawnSync('jq', [CANONICAL_JQ, path.join(FIXTURES, file)], { encoding: 'utf8' });
        return r.error ? null : r.stdout.trim();
    };

    // attestation-verify-push.json is the certificate part of a real `gh attestation
    // verify --format json` run against ghcr.io/agigante80/actual-sync:latest (gh 2.97.0,
    // v1.25.3 tag build). attestation-verify-dispatch.json is the same record with
    // buildTrigger and githubWorkflowTrigger set to workflow_dispatch: no real dispatched
    // attestation exists, and an old release tag is deliberately not run to make one.
    test('a push build prints true', () => {
        const docs = load('attestation-verify-push.json');
        expect(allPush(docs)).toBe(true);
        expect(new RegExp(CANONICAL_REGEX).test(docs[0].verificationResult.signature.certificate.subjectAlternativeName)).toBe(true);
        const out = jq('attestation-verify-push.json');
        if (out !== null) expect(out).toBe('true');
    });

    test('a manually dispatched build with a matching signer prints false', () => {
        const docs = load('attestation-verify-dispatch.json');
        // The signer is acceptable, so only the Build Trigger check rejects it.
        expect(new RegExp(CANONICAL_REGEX).test(docs[0].verificationResult.signature.certificate.subjectAlternativeName)).toBe(true);
        expect(allPush(docs)).toBe(false);
        const out = jq('attestation-verify-dispatch.json');
        if (out !== null) expect(out).toBe('false');
    });
});
