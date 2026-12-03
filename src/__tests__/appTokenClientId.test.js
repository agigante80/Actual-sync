/**
 * #542: every create-github-app-token step authenticates with the App's
 * Client ID from the APP_CLIENT_ID repository variable. The `app-id` input is
 * deprecated upstream, and a step left on it would break silently when the
 * input is removed, on main only, where these workflows run.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', '..', '.github', 'workflows');
const files = fs.readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));

function tokenSteps(text) {
    // Line-based: a step body is the lines after its `uses:` line that are
    // indented deeper than the step's `- ` marker and are not a new `- ` item.
    // Comment lines are dropped, so a commented-out good line cannot count.
    const lines = text.split('\n');
    const steps = [];
    lines.forEach((line, i) => {
        if (!/^\s*(?:-\s+)?uses:\s*actions\/create-github-app-token@/.test(line)) return;
        const dash = line.match(/^(\s*)-\s/);
        // `uses:` may sit on the `- ` line or under it; find the step marker's indent.
        let markerIndent = dash ? dash[1].length : -1;
        for (let k = i - 1; markerIndent < 0 && k >= 0; k--) {
            const m = lines[k].match(/^(\s*)-\s/);
            if (m) markerIndent = m[1].length;
        }
        const body = [];
        for (let j = i + 1; j < lines.length; j++) {
            const l = lines[j];
            if (l.trim() === '') continue;
            const indent = l.match(/^\s*/)[0].length;
            if (indent <= markerIndent || /^\s*-\s/.test(l) && indent <= markerIndent + 2) break;
            if (/^\s*#/.test(l)) continue;
            body.push(l);
        }
        steps.push(body);
    });
    return steps;
}

const GOOD = /^\s+client-id:\s*\$\{\{\s*vars\.APP_CLIENT_ID\s*\}\}\s*(#.*)?$/;

function stepOk(body) {
    const ids = body.filter((l) => /^\s+client-id:/.test(l));
    return ids.length === 1 && GOOD.test(ids[0]) && !body.some((l) => /^\s+app-id:/.test(l));
}

describe('GitHub App token steps use client-id (#542)', () => {
    test('there is at least one token step', () => {
        const total = files.reduce((n, f) => n + tokenSteps(fs.readFileSync(path.join(DIR, f), 'utf8')).length, 0);
        expect(total).toBeGreaterThanOrEqual(5);
    });

    test.each(files)('%s: no step uses the deprecated app-id input', (f) => {
        const text = fs.readFileSync(path.join(DIR, f), 'utf8');
        expect(text).not.toMatch(/^\s+app-id:/m);
    });

    test.each(files)('%s: every token step reads client-id from vars.APP_CLIENT_ID', (f) => {
        const text = fs.readFileSync(path.join(DIR, f), 'utf8');
        for (const body of tokenSteps(text)) expect(stepOk(body)).toBe(true);
    });

    const step = (id, extra = '') =>
        `      - name: token\n        uses: actions/create-github-app-token@abc # v3\n        with:\n${extra}          client-id: ${id}\n          private-key: \${{ secrets.APP_PRIVATE_KEY }}\n`;
    const GOOD_ID = '${{ vars.APP_CLIENT_ID }}';
    const BAD_ID = '${{ secrets.APP_ID }}';

    test('fixture: a good step passes', () => {
        const steps = tokenSteps('    steps:\n' + step(GOOD_ID));
        expect(steps).toHaveLength(1);
        expect(stepOk(steps[0])).toBe(true);
    });

    test('fixture: a commented good line does not rescue a bad step', () => {
        const steps = tokenSteps('    steps:\n' + step(BAD_ID, `          # client-id: ${GOOD_ID}\n`));
        expect(stepOk(steps[0])).toBe(false);
    });

    test('fixture: adjacent steps are split, so a good neighbour does not rescue a bad step', () => {
        const steps = tokenSteps('    steps:\n' + step(BAD_ID) + step(GOOD_ID));
        expect(steps).toHaveLength(2);
        expect(stepOk(steps[0])).toBe(false);
        expect(stepOk(steps[1])).toBe(true);
    });

    test('fixture: uses on the dash line is parsed', () => {
        const steps = tokenSteps(`    steps:\n      - uses: actions/create-github-app-token@abc\n        with:\n          client-id: ${GOOD_ID}\n      - run: echo hi\n`);
        expect(steps).toHaveLength(1);
        expect(stepOk(steps[0])).toBe(true);
    });
});
