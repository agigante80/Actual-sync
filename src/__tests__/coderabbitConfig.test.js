/**
 * CodeRabbit advisory-reviewer config (#508).
 *
 * `scripts/check-coderabbit-config.sh` is the tripwire for the pinned keys. This pins the
 * project-specific choices the checker does not: which branches and bots are in scope, that
 * the release pull request is skipped by label and never by title, and that learnings stay off.
 */
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const root = path.join(__dirname, '..', '..');
const config = yaml.load(fs.readFileSync(path.join(root, '.coderabbit.yaml'), 'utf8'));
const autoReview = config.reviews.auto_review;

describe('.coderabbit.yaml (#508)', () => {
    it('reviews task pull requests into development only', () => {
        expect(autoReview.base_branches).toEqual(['^development$']);
    });

    it('skips the release pull request by label, never by title', () => {
        expect(autoReview.labels).toEqual(['!release']);
        expect(autoReview).not.toHaveProperty('ignore_title_keywords');
    });

    it('skips drafts and ignores only the dependency bots this repository uses', () => {
        expect(autoReview.drafts).toBe(false);
        expect(autoReview.ignore_usernames).toEqual([
            'dependabot[bot]',
            'actual-mcp-dependency-updater[bot]',
        ]);
    });

    it('keeps learnings off', () => {
        expect(config.knowledge_base.opt_out).toBe(true);
    });

    it('scopes AGENTS.md to the whole repository', () => {
        expect(config.knowledge_base.code_guidelines.filePatterns).toEqual([
            { files: 'AGENTS.md', applyTo: '**' },
        ]);
    });

    it('keeps the checker header so a stale copy is noticed', () => {
        const checker = fs.readFileSync(path.join(root, 'scripts', 'check-coderabbit-config.sh'), 'utf8');
        expect(checker).toMatch(/^# check-coderabbit-config-version: \d+$/m);
    });

    it('declares the release label the config relies on', () => {
        const labels = fs.readFileSync(path.join(root, '.github', 'labels.yml'), 'utf8');
        expect(labels).toMatch(/^- name: release$/m);
    });
});
