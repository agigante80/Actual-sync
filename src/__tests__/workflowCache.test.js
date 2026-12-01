/**
 * Release image builds must not reuse the shared Actions build cache (#524).
 *
 * Guards on `.github/workflows/ci-cd.yml`:
 *  - checkReleaseCache: tag builds evaluate cache-from and cache-to to '',
 *    branch builds keep type=gha.
 *  - checkPublishedTags: runs the REAL `Generate Docker tags` script under bash
 *    and asserts the tag list per ref; a main push publishes no X.Y.Z or latest.
 *  - checkDeploymentImage: deployment-test pulls by the digest this run built.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const yaml = require('js-yaml');

const WORKFLOW = path.join(__dirname, '..', '..', '.github', 'workflows', 'ci-cd.yml');
const real = fs.readFileSync(WORKFLOW, 'utf8');
const parse = (text) => yaml.load(text);

const BUILD = 'docker-publish/Build and push Docker images';
const TAGS_STEP = 'docker-publish/Generate Docker tags';
const DIGEST = '${{ needs.docker-publish.outputs.digest }}';

function publishSteps(text) {
    return parse(text).jobs['docker-publish'].steps;
}

function buildStep(text) {
    const matches = publishSteps(text).filter(s => s.id === 'build');
    if (matches.length !== 1) throw new Error('docker-publish: step with id build not found');
    return matches[0];
}

/**
 * Evaluates a literal, or the one expression shape the workflow uses:
 * ${{ !startsWith(github.ref, '<prefix>') && '<a>' || '' }}.
 * Anything else returns null so the caller fails loudly.
 */
function evalInput(value, ref) {
    if (typeof value !== 'string') return null;
    if (!value.includes('${{')) return value;
    const m = value.match(/^\$\{\{ !startsWith\(github\.ref, '([^']*)'\) && '([^']*)' \|\| '' \}\}$/);
    if (!m) return null;
    return ref.startsWith(m[1]) ? '' : m[2];
}

/** Problems for the cache inputs of the publish build on `ref`. */
function checkReleaseCache(text, ref) {
    const problems = [];
    const step = buildStep(text);
    const isTag = ref.startsWith('refs/tags/');
    for (const key of ['cache-from', 'cache-to']) {
        const raw = step.with[key];
        const got = evalInput(raw, ref);
        if (got === null) {
            problems.push(`${BUILD}: ${key} unrecognised expression: ${raw}`);
        } else if (isTag && got !== '') {
            problems.push(`${BUILD}: ${key} is "${got}" on a tag ref; tag builds must not ${key === 'cache-from' ? 'read' : 'write'} the shared cache`);
        }
    }
    return problems;
}

const CONTEXT = {
    'secrets.DOCKERHUB_USER': 'hubuser',
    'env.DOCKER_IMAGE_NAME': 'actual-sync',
    'github.repository_owner': 'agigante80',
};

/** Runs the real `Generate Docker tags` script; returns { tags, problems }. */
function checkPublishedTags(text, ref, dockerVersion, suffix = '', repoTags = null) {
    const step = publishSteps(text).find(s => s.name === 'Generate Docker tags');
    if (!step) throw new Error('docker-publish: step Generate Docker tags not found');
    const isRelease = ref === 'refs/heads/main' || ref.startsWith('refs/tags/v');
    const map = {
        ...CONTEXT,
        'github.ref': ref,
        'needs.version.outputs.docker_version': dockerVersion,
        'needs.version.outputs.is_release': String(isRelease),
    };
    const script = step.run.replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (whole, expr) => {
        if (!(expr in map)) throw new Error(`${TAGS_STEP}: unmapped expression ${whole}`);
        return map[expr];
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tags-'));
    const out = path.join(dir, 'output');
    fs.writeFileSync(out, '');
    // repoTags: a scratch git repo with these tags (the job checks out all tags);
    // null leaves a plain directory, the "checkout without tags" case.
    // Git hooks (pre-commit, pre-push) export GIT_DIR and friends; without this
    // the scratch repo commands would run against the real repository.
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    if (repoTags) {
        const git = (...a) => {
            const g = spawnSync('git', a, { cwd: work, encoding: 'utf8', env: cleanEnv });
            if (g.status !== 0) throw new Error(`git ${a.join(' ')}: ${g.stderr}`);
        };
        git('init', '-q');
        git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'c');
        for (const t of repoTags) git('tag', t);
    }
    try {
        const r = spawnSync('bash', ['-c', script], {
            cwd: work,
            env: {
                PATH: process.env.PATH, SUFFIX: suffix, GITHUB_OUTPUT: out, GITHUB_REF: ref,
                REF_NAME: ref.replace(/^refs\/(heads|tags)\//, ''),
                GIT_CEILING_DIRECTORIES: dir,
            },
            encoding: 'utf8',
        });
        if (r.status !== 0) throw new Error(`script exited ${r.status}: ${r.stderr}${r.stdout}`);
        const line = fs.readFileSync(out, 'utf8').split('\n').find(l => l.startsWith('tags='));
        const tags = line.slice('tags='.length);
        const problems = [];
        if (ref === 'refs/heads/main'
            && tags.split(',').some(t => t.endsWith(`:${dockerVersion}`) || t.endsWith(':latest'))) {
            problems.push(`${TAGS_STEP}: a main push must not publish the X.Y.Z or latest tag`);
        }
        return { tags, problems };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

// Image reference of a docker pull or docker run: registry image, then : or @.
const IMAGE_REF = /(?:\$\{\{ secrets\.DOCKERHUB_USER \}\}|ghcr\.io\/\$\{\{ github\.repository_owner \}\})\/\$\{\{ env\.DOCKER_IMAGE_NAME \}\}[:@]\$\{\{ [^}]+? \}\}/g;

/**
 * Takes the token matching the registry-image pattern (the docker run image
 * sits on its own continuation line, so the last token on a line is not it).
 */
function checkDeploymentImage(text, dockerVersion) {
    const job = parse(text).jobs['deployment-test'];
    const refs = job.steps.flatMap(s => (s.run || '').match(IMAGE_REF) || []);
    const problems = [];
    if (refs.length !== 4) problems.push(`deployment-test: expected 4 image references, found ${refs.length}`);
    for (const r of refs) {
        if (r.endsWith(':${{ needs.version.outputs.docker_version }}')) {
            problems.push(`deployment-test: pulls tag ${dockerVersion}, which a main push does not publish`);
        } else if (!r.endsWith(`@${DIGEST}`)) {
            problems.push(`deployment-test: image reference ${r} is not pinned to needs.docker-publish.outputs.digest`);
        }
    }
    return problems;
}

/** Mutates only the docker-publish build step (docker-test has its own cache lines). */
function mutateBuild(text, from, to) {
    const i = text.indexOf('        id: build\n');
    const out = text.slice(0, i) + text.slice(i).replace(from, to);
    if (out === text) throw new Error('mutation did not apply');
    return out;
}

describe('selector sanity (#524)', () => {
    it('docker-publish has exactly one build step with the digest consumers intact', () => {
        const step = buildStep(real);
        expect(step.name).toBe('Build and push Docker images');
        const doc = parse(real).jobs['docker-publish'];
        expect(doc.outputs.digest).toBe('${{ steps.build.outputs.digest }}');
        const consumers = doc.steps.filter(s => JSON.stringify(s).includes('steps.build.outputs.digest'));
        expect(consumers.length).toBeGreaterThanOrEqual(3);
    });

    it('a missing or renamed step fails loudly', () => {
        expect(() => buildStep(real.replace('id: build\n', 'id: other\n')))
            .toThrow('docker-publish: step with id build not found');
    });
});

describe('checkReleaseCache (#524)', () => {
    it.each(['refs/tags/v1.25.4', 'refs/tags/rc1'])('tag ref %s reads and writes no cache', (ref) => {
        const step = buildStep(real);
        expect(evalInput(step.with['cache-from'], ref)).toBe('');
        expect(evalInput(step.with['cache-to'], ref)).toBe('');
        expect(checkReleaseCache(real, ref)).toEqual([]);
    });

    it.each(['refs/heads/main', 'refs/heads/development'])('branch ref %s keeps the cache', (ref) => {
        const step = buildStep(real);
        expect(evalInput(step.with['cache-from'], ref)).toBe('type=gha');
        expect(evalInput(step.with['cache-to'], ref)).toBe('type=gha,mode=max');
        expect(step.with.provenance).toBe('mode=max');
        expect(step.with.sbom).toBe(true);
        expect(step.with.tags).toBe('${{ steps.meta.outputs.tags }}');
        expect(checkReleaseCache(real, ref)).toEqual([]);
    });

    it('rejects an unconditional gha cache-from on a tag ref', () => {
        const bad = mutateBuild(real, /cache-from: .*/, 'cache-from: type=gha');
        expect(checkReleaseCache(bad, 'refs/tags/v1.25.4')).toEqual([
            `${BUILD}: cache-from is "type=gha" on a tag ref; tag builds must not read the shared cache`,
        ]);
    });

    it('rejects an unconditional gha cache-to on a tag ref', () => {
        const bad = mutateBuild(real, /cache-to: .*/, 'cache-to: type=gha,mode=max');
        expect(checkReleaseCache(bad, 'refs/tags/v1.25.4')).toEqual([
            `${BUILD}: cache-to is "type=gha,mode=max" on a tag ref; tag builds must not write the shared cache`,
        ]);
    });

    it('rejects a v-only tag condition (rc1 tags would be cached)', () => {
        const bad = real.split("startsWith(github.ref, 'refs/tags/')").join("startsWith(github.ref, 'refs/tags/v')");
        expect(bad).not.toBe(real);
        expect(checkReleaseCache(bad, 'refs/tags/rc1')).toContain(
            `${BUILD}: cache-from is "type=gha" on a tag ref; tag builds must not read the shared cache`);
    });

    it('rejects the reversed expression form', () => {
        const bad = mutateBuild(real, /cache-from: .*/,
            "cache-from: ${{ startsWith(github.ref, 'refs/tags/') && '' || 'type=gha' }}");
        expect(checkReleaseCache(bad, 'refs/tags/v1.25.4')).toEqual([
            `${BUILD}: cache-from unrecognised expression: ${"${{ startsWith(github.ref, 'refs/tags/') && '' || 'type=gha' }}"}`,
        ]);
    });
});

describe('checkPublishedTags runs the real Generate Docker tags script (#524)', () => {
    const H = 'hubuser/actual-sync';
    const G = 'ghcr.io/agigante80/actual-sync';

    it('a main push publishes only the main tag', () => {
        expect(checkPublishedTags(real, 'refs/heads/main', '1.25.4')).toEqual({
            tags: `${H}:main,${G}:main`,
            problems: [],
        });
    });

    it('the highest stable v* tag publishes X.Y.Z and latest', () => {
        expect(checkPublishedTags(real, 'refs/tags/v1.25.4', '1.25.4', '', ['v1.25.3', 'v1.25.4', 'v1.9.0'])).toEqual({
            tags: `${H}:1.25.4,${G}:1.25.4,${H}:latest,${G}:latest`,
            problems: [],
        });
    });

    it('an older tag publishes X.Y.Z but not latest', () => {
        expect(checkPublishedTags(real, 'refs/tags/v1.25.3', '1.25.3', '', ['v1.25.3', 'v1.25.4'])).toEqual({
            tags: `${H}:1.25.3,${G}:1.25.3`,
            problems: [],
        });
    });

    it('compares versions, not strings (v1.9.0 is older than v1.10.0)', () => {
        expect(checkPublishedTags(real, 'refs/tags/v1.9.0', '1.9.0', '', ['v1.9.0', 'v1.10.0']).tags)
            .toBe(`${H}:1.9.0,${G}:1.9.0`);
    });

    it('a prerelease-looking tag never wins latest', () => {
        expect(checkPublishedTags(real, 'refs/tags/v1.26.0-rc1', '1.26.0-rc1', '', ['v1.25.4', 'v1.26.0-rc1']).tags)
            .toBe(`${H}:1.26.0-rc1,${G}:1.26.0-rc1`);
    });

    it('a prerelease tag does not block the stable tag from latest', () => {
        expect(checkPublishedTags(real, 'refs/tags/v1.25.4', '1.25.4', '', ['v1.25.4', 'v1.26.0-rc1']).tags)
            .toBe(`${H}:1.25.4,${G}:1.25.4,${H}:latest,${G}:latest`);
    });

    it('a checkout without tags fails closed: no latest', () => {
        expect(checkPublishedTags(real, 'refs/tags/v1.25.4', '1.25.4').tags)
            .toBe(`${H}:1.25.4,${G}:1.25.4`);
        expect(checkPublishedTags(real, 'refs/tags/v1.25.4', '1.25.4', '', []).tags)
            .toBe(`${H}:1.25.4,${G}:1.25.4`);
    });

    it('rejects a latest that ignores the highest-tag check', () => {
        const bad = real.replace('[[ "$REF_NAME" == "$HIGHEST" ]]', 'true');
        expect(bad).not.toBe(real);
        expect(checkPublishedTags(bad, 'refs/tags/v1.25.3', '1.25.3', '', ['v1.25.3', 'v1.25.4']).tags)
            .toContain(':latest');
    });

    it('rejects a prerelease filter removed from the highest-tag lookup', () => {
        const bad = real.replace(' | grep -E "$STABLE"', '');
        expect(bad).not.toBe(real);
        expect(checkPublishedTags(bad, 'refs/tags/v1.25.4', '1.25.4', '', ['v1.25.4', 'v1.26.0-rc1']).tags)
            .not.toContain(':latest');
    });

    it('a main push with tags present still publishes only main', () => {
        expect(checkPublishedTags(real, 'refs/heads/main', '1.25.4', '', ['v1.25.4']).tags)
            .toBe(`${H}:main,${G}:main`);
    });

    it('development keeps its dev tags', () => {
        expect(checkPublishedTags(real, 'refs/heads/development', '1.25.5-dev-abc1234')).toEqual({
            tags: `${H}:1.25.5-dev-abc1234,${G}:1.25.5-dev-abc1234,${H}:development,${G}:development`,
            problems: [],
        });
    });

    it('a main dispatch with a suffix keeps the suffix tags, no X.Y.Z or latest', () => {
        expect(checkPublishedTags(real, 'refs/heads/main', '1.25.4', 'hotfix')).toEqual({
            tags: `${H}:main,${G}:main,${H}:1.25.4-hotfix,${G}:1.25.4-hotfix`,
            problems: [],
        });
    });

    it('rejects latest added back to the main block', () => {
        const bad = real.replace(
            'TAGS="${DOCKER_HUB_IMAGE}:main,${GHCR_IMAGE}:main"',
            'TAGS="${DOCKER_HUB_IMAGE}:main,${GHCR_IMAGE}:main,${DOCKER_HUB_IMAGE}:latest,${GHCR_IMAGE}:latest"');
        expect(bad).not.toBe(real);
        expect(checkPublishedTags(bad, 'refs/heads/main', '1.25.4').problems)
            .toEqual([`${TAGS_STEP}: a main push must not publish the X.Y.Z or latest tag`]);
    });

    it('throws on an unmapped expression', () => {
        const bad = real.replace('          DOCKER_VERSION="${{ needs.version.outputs.docker_version }}"', '          echo "${{ github.sha }}"\n          DOCKER_VERSION="${{ needs.version.outputs.docker_version }}"');
        expect(() => checkPublishedTags(bad, 'refs/heads/main', '1.25.4'))
            .toThrow(`${TAGS_STEP}: unmapped expression \${{ github.sha }}`);
    });
});

describe('QEMU setup does not use the Actions cache (#524)', () => {
    const qemu = (text) => publishSteps(text).find(s => s.name === 'Set up QEMU');

    it('sets cache-image false', () => {
        expect(qemu(real).with['cache-image']).toBe(false);
    });

    it('rejects cache-image removed or true', () => {
        const removed = real.replace(/ *cache-image: false\n/, '');
        expect(removed).not.toBe(real);
        expect(qemu(removed).with['cache-image']).not.toBe(false);
        const on = real.replace('cache-image: false', 'cache-image: true');
        expect(qemu(on).with['cache-image']).not.toBe(false);
    });
});

describe('checkDeploymentImage (#524)', () => {
    it('pulls and runs the image this run built, by digest, on both registries', () => {
        const job = parse(real).jobs['deployment-test'];
        const refs = job.steps.flatMap(s => (s.run || '').match(IMAGE_REF) || []);
        expect(refs).toHaveLength(4);
        expect(checkDeploymentImage(real, '1.25.5')).toEqual([]);
    });

    it('rejects a reference to the version tag', () => {
        const bad = real.replace(
            'docker pull ${{ secrets.DOCKERHUB_USER }}/${{ env.DOCKER_IMAGE_NAME }}@${{ needs.docker-publish.outputs.digest }}',
            'docker pull ${{ secrets.DOCKERHUB_USER }}/${{ env.DOCKER_IMAGE_NAME }}:${{ needs.version.outputs.docker_version }}');
        expect(bad).not.toBe(real);
        expect(checkDeploymentImage(bad, '1.25.5'))
            .toEqual(['deployment-test: pulls tag 1.25.5, which a main push does not publish']);
    });

    it('rejects any other unpinned reference', () => {
        const bad = real.replace(
            'docker pull ghcr.io/${{ github.repository_owner }}/${{ env.DOCKER_IMAGE_NAME }}@${{ needs.docker-publish.outputs.digest }}',
            'docker pull ghcr.io/${{ github.repository_owner }}/${{ env.DOCKER_IMAGE_NAME }}:${{ github.sha }}');
        expect(checkDeploymentImage(bad, '1.25.5')).toEqual([
            'deployment-test: image reference ghcr.io/${{ github.repository_owner }}/${{ env.DOCKER_IMAGE_NAME }}:${{ github.sha }} is not pinned to needs.docker-publish.outputs.digest',
        ]);
    });
});
