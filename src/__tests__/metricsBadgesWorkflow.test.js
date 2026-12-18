/**
 * Structural pins for .github/workflows/metrics-badges.yml (#525).
 *
 * The workflow has two jobs. `generate` runs npm with no secrets. `push`
 * holds APP_PRIVATE_KEY (environment release-app) and may run only git and
 * jq, on values that came from `generate` and are therefore untrusted
 * (npm ran there). A later edit that inlines one of those values into a
 * `run:` script would run npm-controlled shell in the job that holds the
 * key while `npm test` stayed green, so these checks fail on it.
 *
 * Scope: the `${{` ban is for job `push` only. A workflow-wide rule would
 * fail on ci-cd.yml and auto-release.yml, which inline expressions in run:
 * scripts on purpose.
 *
 * The App-token rationale (App-token pushes DO start workflows, unlike
 * GITHUB_TOKEN pushes) is at auto-release.yml:29-32.
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const FILE = path.join(__dirname, '..', '..', '.github', 'workflows', 'metrics-badges.yml');
const read = () => fs.readFileSync(FILE, 'utf8');

// The push job may use only these actions. Matched by name, not by SHA: the
// SHA pin and version comment are enforced for every workflow by
// workflowPins.test.js, and a SHA here failed every Dependabot bump of the
// action (#557, #568).
const PUSH_USES_ALLOWLIST = ['actions/checkout', 'actions/create-github-app-token'];
const GUARD_TERMS = [
    "github.event.workflow_run.conclusion == 'success'",
    "github.event.workflow_run.head_branch == 'main'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
];

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const stepsOf = (job) => (job && job.steps) || [];
const usesName = (step) => (step.uses ? String(step.uses).split('@')[0] : null);

/** Returns a list of problem strings; empty means the workflow is sound. */
function check(text) {
    const problems = [];
    const wf = yaml.load(text);
    const jobs = wf.jobs || {};
    const generate = jobs.generate;
    const push = jobs.push;

    // `on:` is parsed by js-yaml as the string key "on" (YAML 1.2 core).
    const triggers = Object.keys(wf.on || wf[true] || {});
    if (triggers.join(',') !== 'workflow_run') {
        problems.push(`workflow: triggers must be exactly workflow_run, found ${triggers.join(',') || 'none'}`);
    }

    const wr = (wf.on || wf[true] || {}).workflow_run || {};
    if (JSON.stringify(wr.workflows) !== JSON.stringify(['Auto Release'])) {
        problems.push('workflow: workflow_run.workflows must be exactly [Auto Release]');
    }
    if (JSON.stringify(wr.branches) !== JSON.stringify(['main'])) {
        problems.push('workflow: workflow_run.branches must be exactly [main]');
    }

    if (!generate) problems.push('workflow: job generate is missing');
    if (!push) problems.push('workflow: job push is missing');
    if (!generate || !push) return problems;

    // No artifacts anywhere.
    for (const [name, job] of Object.entries(jobs)) {
        for (const step of stepsOf(job)) {
            const u = usesName(step);
            if (u === 'actions/upload-artifact' || u === 'actions/download-artifact') {
                problems.push(`job ${name}: uses ${u} (no artifact may cross the job boundary)`);
            }
        }
    }

    // Both jobs carry the whole guard.
    for (const [name, job] of Object.entries(jobs)) {
        const cond = norm(job.if || '');
        for (const term of GUARD_TERMS) {
            if (!cond.includes(term)) problems.push(`job ${name}: guard is missing "${term}"`);
        }
        if (cond !== GUARD_TERMS.join(' && ')) {
            problems.push(`job ${name}: guard must be exactly the three terms joined by &&`);
        }
        if (JSON.stringify(job.permissions) !== JSON.stringify({ contents: 'read' })) {
            problems.push(`job ${name}: permissions must be exactly contents: read at job level`);
        }
        if (cond.includes('workflow_run.event')) {
            problems.push(`job ${name}: guard must not test workflow_run.event (every Auto Release run reports workflow_run)`);
        }
        // Both check out main with credentials dropped.
        const checkouts = stepsOf(job).filter((s) => usesName(s) === 'actions/checkout');
        if (checkouts.length !== 1) problems.push(`job ${name}: expected exactly one checkout, found ${checkouts.length}`);
        for (const c of checkouts) {
            const w = c.with || {};
            if (w.ref !== 'refs/heads/main') problems.push(`job ${name}: checkout must use ref: refs/heads/main (a bare main can resolve to a tag)`);
            if (w['persist-credentials'] !== false) problems.push(`job ${name}: checkout must set persist-credentials: false`);
            if ('token' in w) problems.push(`job ${name}: checkout must not set token:`);
        }
    }

    // generate: no secrets at all.
    if (/secrets\./.test(JSON.stringify(generate))) {
        problems.push('job generate: must reference no secrets.');
    }
    if (generate.environment) problems.push('job generate: must not declare an environment');

    // push: environment, needs, no npm.
    const envName = push.environment && typeof push.environment === 'object' ? push.environment.name : push.environment;
    if (envName !== 'release-app') problems.push('job push: must declare environment: release-app');
    const needs = [].concat(push.needs || []);
    if (!needs.includes('generate')) problems.push('job push: must need generate');

    const pushSteps = stepsOf(push);
    for (const step of pushSteps) {
        const u = usesName(step);
        if (u === 'actions/setup-node') problems.push('job push: must not use actions/setup-node');
        if (step.run && /\bnpm\b|\bnpx\b/.test(step.run)) problems.push('job push: no run: may mention npm or npx');
        if (step.run && /GITHUB_ENV|GITHUB_PATH/.test(step.run)) {
            problems.push('job push: no run: may mention GITHUB_ENV or GITHUB_PATH (BASH_ENV injection into the step holding APP_TOKEN)');
        }
        if (step.run && step.run.includes('${{')) {
            const exprs = [...step.run.matchAll(/\$\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1]);
            problems.push(`job push: run: of step "${step.name}" contains \${{ ${exprs.join(', ') || '...'} }} (pass values through step env: and use shell variables)`);
        }
        // uses: allowlist by action name, and the parsed ref must be a 40-hex
        // commit SHA. The SHA check stays here, not only in workflowPins.test.js:
        // those scanners read `uses:` lines, so a flow-mapping step such as
        // `- {uses: actions/checkout@main}` would pass them (#573 review).
        if (step.uses) {
            const ref = String(step.uses);
            if (!PUSH_USES_ALLOWLIST.includes(u)) {
                problems.push(`job push: uses ${ref} is outside the allowlist (${PUSH_USES_ALLOWLIST.join(', ')})`);
            } else if (!/@[0-9a-f]{40}$/.test(ref)) {
                problems.push(`job push: uses ${ref} is not pinned to a 40-hex commit SHA`);
            }
        }
    }

    // push: token and push steps gated on the one gate step's output.
    const tokenStep = pushSteps.find((s) => usesName(s) === 'actions/create-github-app-token');
    if (!tokenStep) {
        problems.push('job push: create-github-app-token step is missing');
    } else {
        const m = /^steps\.([\w-]+)\.outputs\.changed == 'true'$/.exec(norm(tokenStep.if || ''));
        if (!m) {
            problems.push("job push: token step must carry if: steps.<id>.outputs.changed == 'true'");
        } else {
            const gate = pushSteps.find((s) => s.id === m[1]);
            const gateIdx = pushSteps.indexOf(gate);
            if (!gate || !gate.run || !/changed=true/.test(gate.run) || !/changed=false/.test(gate.run)) {
                problems.push(`job push: gate step "${m[1]}" must write both changed=true and changed=false`);
            } else if (gateIdx > pushSteps.indexOf(tokenStep)) {
                problems.push('job push: gate step must run before the token step');
            }
            // HEAD_SHA reaches the ancestry check through the gate step's own env:.
            if (gate && gate.run && !/git diff --quiet -- \.github\/badges/.test(gate.run)) {
                problems.push('job push: gate step must run git diff --quiet -- .github/badges');
            }
            if (!gate || !gate.env || !/workflow_run\.head_sha/.test(String(gate.env.HEAD_SHA || ''))) {
                problems.push('job push: the gate step env: must set HEAD_SHA from github.event.workflow_run.head_sha');
            }
            const pushRun = pushSteps.find((s) => s.run && /git push/.test(s.run));
            if (!pushRun) {
                problems.push('job push: git push step is missing');
            } else {
                if (norm(pushRun.if || '') !== `steps.${m[1]}.outputs.changed == 'true'`) {
                    problems.push("job push: push step must carry if: steps.<id>.outputs.changed == 'true'");
                }
                if (!pushRun.env || !/steps\.[\w-]+\.outputs\.token/.test(String(pushRun.env.APP_TOKEN || ''))) {
                    problems.push('job push: the push step env: must carry APP_TOKEN from the token step');
                }
                if (!/git add \.github\/badges\/coverage\.json \.github\/badges\/tests\.json/.test(pushRun.run)
                    || /git add (-A|\.(\s|$)|\*)/.test(pushRun.run)) {
                    problems.push('job push: git add must name the two badge files');
                }
                if (/(^|[\s:])main(\s|$)/m.test(pushRun.run.replace(/#.*$/gm, ''))) {
                    problems.push('job push: git pull/push must use refs/heads/main, never bare main');
                }
                if (!/git pull --rebase "\$url" refs\/heads\/main\n/.test(pushRun.run)
                    || !/git push "\$url" HEAD:refs\/heads\/main\s*$/.test(pushRun.run)) {
                    problems.push('job push: must pull --rebase and push HEAD: with refs/heads/main');
                }
                if (!/\[skip ci\]/.test(pushRun.run)) problems.push('job push: badge commit must carry [skip ci]');
            }
        }
        // The token must not appear in any step's env other than the push step.
        const holders = pushSteps.filter((s) => s.env && Object.values(s.env).some((v) => /steps\.[\w-]+\.outputs\.token/.test(String(v))));
        if (holders.length !== 1) problems.push(`job push: the token may reach exactly one step's env:, found ${holders.length}`);
        // Token scope.
        const w = tokenStep.with || {};
        if (w['permission-contents'] !== 'write') problems.push('job push: token step needs permission-contents: write');
        const extra = Object.keys(w).filter((k) => k.startsWith('permission-') && k !== 'permission-contents');
        if (extra.length) problems.push(`job push: token step requests extra permissions: ${extra.join(', ')}`);
    }

    // Strict raw-string shape check runs before jq parses either value.
    const validate = pushSteps.find((x) => x.env && /needs\.generate\.outputs\.coverage/.test(String(x.env.COVERAGE || '')));
    const vr = (validate && validate.run) || '';
    const covIdx = vr.indexOf('"$COVERAGE" =~');
    const testsIdx = vr.indexOf('"$TESTS" =~');
    const firstJq = vr.indexOf('jq -s');
    if (covIdx < 0 || testsIdx < 0 || firstJq < 0 || covIdx > firstJq || testsIdx > firstJq) {
        problems.push('job push: COVERAGE and TESTS must be matched with [[ =~ ]] before jq runs');
    }
    for (const frag of [
        '{"schemaVersion":1,"label":"coverage","message":"',
        '{"schemaVersion":1,"label":"tests","message":"',
    ]) {
        if (!vr.includes(frag.replace(/[{}]/g, (c) => `\\${c}`))) {
            problems.push(`job push: shape pattern for ${frag} is missing`);
        }
    }

    // generate: publishes coverage and tests outputs.
    for (const k of ['coverage', 'tests']) {
        if (!generate.outputs || !/steps\.[\w-]+\.outputs\./.test(String(generate.outputs[k] || ''))) {
            problems.push(`job generate: outputs.${k} is missing`);
        }
    }
    // push reads generate's outputs only through env:.
    const consumers = pushSteps.filter((s) => s.env && Object.values(s.env).some((v) => /needs\.generate\.outputs\./.test(String(v))));
    if (consumers.length === 0) problems.push('job push: no step env: reads needs.generate.outputs.*');

    // No run: anywhere inlines github.event.
    for (const [name, job] of Object.entries(jobs)) {
        for (const step of stepsOf(job)) {
            if (step.run && /\$\{\{\s*github\.event/.test(step.run)) {
                problems.push(`job ${name}: run: inlines \${{ github.event... }}`);
            }
        }
    }

    // Permissions and concurrency.
    if (JSON.stringify(wf.permissions) !== JSON.stringify({ contents: 'read' })) {
        problems.push('workflow: permissions must be exactly contents: read');
    }
    const c = wf.concurrency || {};
    if (c.group !== 'metrics-badges' || c['cancel-in-progress'] !== false) {
        problems.push('workflow: concurrency must be group metrics-badges with cancel-in-progress: false');
    }
    return problems;
}

describe('metrics-badges.yml structure (#525)', () => {
    it('is sound as committed', () => {
        expect(check(read())).toEqual([]);
    });

    it('fails naming job push and the expression when a run: inlines a job output', () => {
        const text = read().replace(/printf '%s' "\$COVERAGE"/, `printf '%s' "\${{ needs.generate.outputs.coverage }}"`);
        expect(text).not.toBe(read());
        const problems = check(text);
        expect(problems.some((p) => p.startsWith('job push:') && p.includes('needs.generate.outputs.coverage'))).toBe(true);
    });

    it('fails naming job push and env.COVERAGE when a run: uses an env expression', () => {
        const text = read().replace(/printf '%s' "\$COVERAGE"/, `printf '%s' "\${{ env.COVERAGE }}"`);
        expect(text).not.toBe(read());
        const problems = check(text);
        expect(problems.some((p) => p.startsWith('job push:') && p.includes('env.COVERAGE'))).toBe(true);
    });

    it('fails when a push run: mentions GITHUB_ENV or GITHUB_PATH', () => {
        for (const name of ['GITHUB_ENV', 'GITHUB_PATH']) {
            const text = read().replace(/printf '%s' "\$COVERAGE"/, `printf '%s' "$COVERAGE" >> "$${name}"`);
            expect(text).not.toBe(read());
            expect(check(text).some((p) => p.startsWith('job push:') && p.includes(name))).toBe(true);
        }
    });

    it('fails when push gains a step outside the uses allowlist', () => {
        const text = read().replace(
            /(  push:\n(?:.*\n)*?    steps:\n)/,
            '$1      - uses: actions/github-script@0000000000000000000000000000000000000000 # v7.0.0\n'
        );
        expect(text).not.toBe(read());
        expect(check(text).some((p) => p.startsWith('job push:') && p.includes('actions/github-script'))).toBe(true);
    });

    it('fails when an allowlisted action in push is not pinned to a SHA, even as a flow mapping', () => {
        const text = read().replace(
            /(  push:\n(?:.*\n)*?    steps:\n)/,
            "$1      - {name: Floating checkout, uses: 'actions/checkout@main'}\n"
        );
        expect(text).not.toBe(read());
        expect(check(text)).toContain('job push: uses actions/checkout@main is not pinned to a 40-hex commit SHA');
    });

    it('fails when push gains setup-node or npm', () => {
        const text = read().replace(/git add \.github/, 'npm ci\n          git add .github');
        expect(text).not.toBe(read());
        expect(check(text).some((p) => p.startsWith('job push:') && p.includes('npm'))).toBe(true);
    });

    it('fails when an artifact action appears', () => {
        const text = read().replace(
            /(  generate:\n(?:.*\n)*?    steps:\n)/,
            '$1      - uses: actions/upload-artifact@0000000000000000000000000000000000000000 # v4.0.0\n'
        );
        expect(check(text).some((p) => p.includes('upload-artifact'))).toBe(true);
    });

    it('fails when the guard loses the same-repository term', () => {
        const text = read().replace(/\s*&&\s*github\.event\.workflow_run\.head_repository\.full_name == github\.repository/g, '');
        expect(text).not.toBe(read());
        expect(check(text).some((p) => p.includes('head_repository.full_name'))).toBe(true);
    });

    it('fails when the token step loses its changed gate', () => {
        const text = read().replace(/if: steps\.gate\.outputs\.changed == 'true'\n(\s+)uses: actions\/create-github-app-token/, 'uses: actions/create-github-app-token');
        expect(text).not.toBe(read());
        expect(check(text).some((p) => p.includes('token step must carry'))).toBe(true);
    });

    it('fails when generate references a secret', () => {
        const text = read().replace(/(  generate:\n(?:.*\n)*?    steps:\n)/, '$1      - run: echo "${{ secrets.APP_ID }}"\n');
        expect(check(text).some((p) => p.startsWith('job generate:') && p.includes('secrets.'))).toBe(true);
    });

    it('fails when a trigger other than workflow_run is added', () => {
        const text = read().replace(/^on:\n/m, 'on:\n  workflow_dispatch: {}\n');
        expect(check(text).some((p) => p.includes('triggers must be exactly workflow_run'))).toBe(true);
    });

    it('fails when the gate stops diffing the badge directory', () => {
        const text = read().replace('git diff --quiet -- .github/badges', 'git diff --quiet');
        expect(text).not.toBe(read());
        expect(check(text).some((p) => p.includes('git diff --quiet -- .github/badges'))).toBe(true);
    });

    it('fails when the trigger workflows or branches change', () => {
        const a = read().replace("workflows: ['Auto Release']", "workflows: ['Auto Release', 'CI/CD']");
        expect(a).not.toBe(read());
        expect(check(a).some((p) => p.includes('workflow_run.workflows'))).toBe(true);
        const b = read().replace('branches: [main]', 'branches: [main, development]');
        expect(b).not.toBe(read());
        expect(check(b).some((p) => p.includes('workflow_run.branches'))).toBe(true);
    });

    it('fails when a checkout ref or the push commands use bare main', () => {
        const a = read().replace('ref: refs/heads/main', 'ref: main');
        expect(check(a).some((p) => p.includes('refs/heads/main'))).toBe(true);
        const b = read().replace('git push "$url" HEAD:refs/heads/main', 'git push "$url" HEAD:main');
        expect(b).not.toBe(read());
        expect(check(b).some((p) => p.includes('refs/heads/main'))).toBe(true);
        const c = read().replace('git pull --rebase "$url" refs/heads/main', 'git pull --rebase "$url" main');
        expect(c).not.toBe(read());
        expect(check(c).some((p) => p.includes('refs/heads/main'))).toBe(true);
    });

    it('fails when the raw shape check is removed or runs after jq', () => {
        const a = read().replace('"$COVERAGE" =~ $cov_re', '"$COVERAGE" == x');
        expect(a).not.toBe(read());
        expect(check(a).some((p) => p.includes('[[ =~ ]]'))).toBe(true);
        const b = read().replace(/\{"schemaVersion":1,"label":"tests"/, '{"label":"tests"');
        expect(b).not.toBe(read());
        expect(check(b).some((p) => p.includes('shape pattern'))).toBe(true);
    });

    it('fails when a job loses its job-level permissions or the guard is not exact', () => {
        const a = read().replace(/(    runs-on: ubuntu-latest\n)    permissions:\n      contents: read\n/, '$1');
        expect(a).not.toBe(read());
        expect(check(a).some((p) => p.includes('permissions must be exactly'))).toBe(true);
        const b = read().replace(/(  push:\n    needs: generate\n    if: >-\n(?:      .*\n)*?)      github\.event\.workflow_run\.head_branch == 'main' &&\n/, "$1      github.event.workflow_run.head_branch == 'main' && always() &&\n");
        expect(b).not.toBe(read());
        expect(check(b).some((p) => p.includes('guard must be exactly'))).toBe(true);
    });
});
