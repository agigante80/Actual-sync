/**
 * Release secrets live in deployment environments, not repository-wide (#510).
 *
 * `DOCKERHUB_TOKEN` is held by environment `release` (branches main and
 * development, tags v*); `APP_PRIVATE_KEY` by `release-app` (branch main).
 * A job that reads either secret without its environment would work only while
 * a repository-wide copy still exists, and would fail at login once that copy
 * is deleted. The environments and rulesets themselves are maintainer steps
 * (docs/CI_CD.md); this test pins what the repository can carry.
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const WORKFLOW_DIR = path.join(__dirname, '..', '..', '.github', 'workflows');
const files = fs.readdirSync(WORKFLOW_DIR).filter(f => /\.ya?ml$/.test(f));

const SECRET_ENV = {
    DOCKERHUB_TOKEN: 'release',
    APP_PRIVATE_KEY: 'release-app',
};

const read = (file) => fs.readFileSync(path.join(WORKFLOW_DIR, file), 'utf8');
const parse = (text) => yaml.load(text);

function environmentName(job) {
    const env = job.environment;
    return env && typeof env === 'object' ? env.name : env;
}

/** Every string value in a parsed YAML node (keys excluded). */
function strings(node, out = []) {
    if (typeof node === 'string') out.push(node);
    else if (Array.isArray(node)) node.forEach(n => strings(n, out));
    else if (node && typeof node === 'object') Object.values(node).forEach(n => strings(n, out));
    return out;
}

/**
 * secrets.NAME, secrets .NAME, secrets['NAME'] and secrets["NAME"].
 * Case-insensitive: GitHub expressions ignore case (review round 2).
 */
const secretRef = (name) =>
    new RegExp(`secrets\\s*(?:\\.\\s*${name}\\b|\\[\\s*['"]${name}['"]\\s*\\])`, 'i');

/** Every job that reads a pinned secret must name that secret's environment. */
function checkEnvironments(text) {
    const problems = [];
    const matched = [];
    for (const [id, job] of Object.entries(parse(text).jobs || {})) {
        const all = strings(job);
        // Passing every secret defeats the per-name check below.
        if (job.secrets === 'inherit' || all.some(v => /toJSON\(\s*secrets\s*\)/i.test(v))) {
            problems.push(`${id}: passes all secrets; name each secret instead`);
        }
        for (const [secret, wanted] of Object.entries(SECRET_ENV)) {
            const re = secretRef(secret);
            if (!all.some(v => re.test(v))) continue;
            matched.push(`${id}:${secret}`);
            const actual = environmentName(job);
            if (!actual) {
                problems.push(`${id}: references secrets.${secret} without environment: ${wanted}`);
            } else if (actual !== wanted) {
                problems.push(`${id}: secrets.${secret} requires environment: ${wanted}`);
            }
        }
    }
    return { problems, matched };
}

/** A run: script in an environment job must not interpolate attacker-shaped input. */
function checkRunInterpolation(text) {
    const problems = [];
    for (const [id, job] of Object.entries(parse(text).jobs || {})) {
        if (!environmentName(job)) continue;
        for (const step of job.steps || []) {
            const found = (step.run || '').match(/\$\{\{\s*(inputs\.|github\.event\.|github\.head_ref)[^}]*\}\}/g);
            for (const expr of found || []) {
                const name = expr.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
                problems.push(`${id}: run: interpolates ${name}; pass it through env:`);
            }
        }
    }
    return problems;
}

describe('release secrets sit behind environments (#510)', () => {
    it('every job reading a release secret declares the matching environment', () => {
        const matched = [];
        for (const file of files) {
            const r = checkEnvironments(read(file));
            expect(r.problems).toEqual([]);
            matched.push(...r.matched);
        }
        // Selector sanity: the six jobs (seven references) the ticket names.
        expect(matched.sort()).toEqual([
            'auto-release:APP_PRIVATE_KEY',
            'docker-hub-description:DOCKERHUB_TOKEN',
            'docker-publish:DOCKERHUB_TOKEN',
            'push:APP_PRIVATE_KEY',
            'release-train:APP_PRIVATE_KEY',
            'retarget:APP_PRIVATE_KEY',
        ]);
    });

    it('catches a job that drops its environment', () => {
        const text = read('ci-cd.yml').replace(/^ {4}environment: release\n/m, '');
        expect(checkEnvironments(text).problems).toEqual([
            'docker-publish: references secrets.DOCKERHUB_TOKEN without environment: release',
        ]);
    });

    it('catches a job under the wrong environment', () => {
        const text = read('dependency-update.yml').replace('environment: release-app', 'environment: release');
        expect(checkEnvironments(text).problems).toEqual([
            'release-train: secrets.APP_PRIVATE_KEY requires environment: release-app',
        ]);
    });

    const inMemory = (step, extra = {}) => ({
        jobs: { j: { 'runs-on': 'ubuntu-latest', environment: 'release', ...extra, steps: [step] } },
    });
    const check = (wf) => checkEnvironments(yaml.dump(wf)).problems;

    it.each([
        ['dot', { run: 'echo ${{ secrets.APP_PRIVATE_KEY }}' }, 'j: secrets.APP_PRIVATE_KEY requires environment: release-app'],
        ['single-quote bracket', { run: "echo ${{ secrets['APP_PRIVATE_KEY'] }}" }, 'j: secrets.APP_PRIVATE_KEY requires environment: release-app'],
        ['double-quote bracket', { run: 'echo ${{ secrets["APP_PRIVATE_KEY"] }}' }, 'j: secrets.APP_PRIVATE_KEY requires environment: release-app'],
        ['toJSON', { run: 'echo ${{ toJSON(secrets) }}' }, 'j: passes all secrets; name each secret instead'],
        ['lower-case dot', { run: 'echo ${{ secrets.app_private_key }}' }, 'j: secrets.APP_PRIVATE_KEY requires environment: release-app'],
        ['lower-case toJSON', { run: 'echo ${{ tojson(secrets) }}' }, 'j: passes all secrets; name each secret instead'],
    ])('flags the %s form', (_form, step, expected) => {
        expect(check(inMemory(step))).toEqual([expected]);
    });

    it('flags secrets: inherit', () => {
        const wf = { jobs: { j: { uses: './.github/workflows/x.yml', secrets: 'inherit' } } };
        expect(check(wf)).toEqual(['j: passes all secrets; name each secret instead']);
    });

    it.each(files)('%s interpolates no event data in an environment job run: script', (file) => {
        expect(checkRunInterpolation(read(file))).toEqual([]);
    });

    it('catches the dispatch input interpolated into a run: script again', () => {
        const text = read('ci-cd.yml').replace(
            'if [[ -n "$SUFFIX" ]]; then',
            'SUFFIX="${{ github.event.inputs.docker_tag_suffix }}"\n          if [[ -n "$SUFFIX" ]]; then',
        );
        expect(checkRunInterpolation(text)).toEqual([
            'docker-publish: run: interpolates github.event.inputs.docker_tag_suffix; pass it through env:',
        ]);
    });
});

describe('docker_tag_suffix check (#510)', () => {
    const text = read('ci-cd.yml');
    const step = parse(text).jobs['docker-publish'].steps.find(s => s.name === 'Generate Docker tags');
    const m = step.run.match(/\[\[ "\$SUFFIX" =~ (\S+) \]\]/);

    it('reaches the script only through env:', () => {
        // Exactly these two, deliberately (#524): REF_NAME carries the tag name
        // for the latest-only-on-highest-tag check. Both reach the script as
        // env, never as interpolated text. Add a third only with the same care.
        expect(step.env).toEqual({
            SUFFIX: '${{ github.event.inputs.docker_tag_suffix }}',
            REF_NAME: '${{ github.ref_name }}',
        });
    });

    it('is validated before any tag is built', () => {
        expect(m).not.toBeNull();
        const msg = "echo '::error::docker_tag_suffix must match ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'\n  exit 1";
        expect(step.run).toContain(msg);
        expect(step.run.indexOf(msg)).toBeLessThan(step.run.indexOf('TAGS='));
    });

    it.each(['a"b', 'a b', 'a;b', '-x', 'a'.repeat(65), '$(id)', 'a\nb'])('rejects %j', (v) => {
        expect(new RegExp(m[1]).test(v)).toBe(false);
    });

    it.each(['rc1', 'test_2', 'a.b-c', 'a'.repeat(64)])('accepts %j', (v) => {
        expect(new RegExp(m[1]).test(v)).toBe(true);
    });
});

describe('no workflow names the nonexistent develop branch (#510)', () => {
    it.each(files)('%s', (file) => {
        const hits = read(file).split('\n')
            .map((line, i) => ({ line, n: i + 1 }))
            .filter(({ line }) => /\bdevelop\b/.test(line))
            .map(({ line, n }) => `${file}:${n} ${line.trim()}`);
        expect(hits).toEqual([]);
    });
});

describe('auto-release stays push-only (#509)', () => {
    it('does not offer workflow_dispatch', () => {
        expect(parse(read('auto-release.yml')).on.workflow_dispatch).toBeUndefined();
    });
});
