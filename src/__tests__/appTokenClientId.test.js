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
    // Each step that uses the action, up to the next step or job.
    const steps = [];
    const re = /uses:\s*actions\/create-github-app-token@[^\n]*\n((?:[ \t]+(?!-\s)[^\n]*\n)*)/g;
    let m;
    while ((m = re.exec(text)) !== null) steps.push(m[1]);
    return steps;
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
        for (const body of tokenSteps(text)) {
            expect(body).toMatch(/client-id:\s*\$\{\{\s*vars\.APP_CLIENT_ID\s*\}\}/);
        }
    });

    test('the step parser sees a client-id line it should reject', () => {
        const bad = 'steps:\n      - uses: actions/create-github-app-token@abc # v3\n        with:\n          client-id: ${{ secrets.APP_ID }}\n';
        const [body] = tokenSteps(bad);
        expect(body).toMatch(/client-id:/);
        expect(body).not.toMatch(/vars\.APP_CLIENT_ID/);
    });
});
