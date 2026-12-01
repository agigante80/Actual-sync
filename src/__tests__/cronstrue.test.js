/**
 * Pins cronstrue's output for the cron strings the app shows (#511).
 * syncService.js passes sj.schedule to cronstrue.toString for the dashboard
 * (cronHuman) and the Telegram schedule listing. The strings below are the
 * schedules in the docs and config examples. A cronstrue bump that rewords
 * any of them fails here instead of changing the dashboard silently.
 */
const cronstrue = require('cronstrue');

describe('cronstrue.toString for the app cron strings', () => {
    test.each([
        ['0 2 * * *', 'At 02:00 AM'],
        ['0 4 * * *', 'At 04:00 AM'],
        ['0 6 * * *', 'At 06:00 AM'],
        ['03 03 */2 * *', 'At 03:03 AM, every 2 days in a month'],
        ['0 5 * * 2', 'At 05:00 AM, only on Tuesday'],
        ['0 5 * * 2,4', 'At 05:00 AM, only on Tuesday and Thursday'],
        ['0 5 * * 1,3,5', 'At 05:00 AM, only on Monday, Wednesday, and Friday'],
        ['0 4 * * 0', 'At 04:00 AM, only on Sunday'],
        ['*/15 * * * *', 'Every 15 minutes'],
        ['*/30 * * * *', 'Every 30 minutes'],
    ])('%s -> %s', (expr, expected) => {
        expect(cronstrue.toString(expr)).toBe(expected);
    });

    test('malformed input throws a plain string, not an Error', () => {
        let thrown;
        try {
            cronstrue.toString('not a cron');
        } catch (e) {
            thrown = e;
        }
        expect(typeof thrown).toBe('string');
        expect(thrown).not.toBeInstanceOf(Error);
        expect(thrown).toMatch(/Expression has only 3 parts\. At least 5 parts are required\./);
    });

    test('empty input throws a plain string', () => {
        let thrown;
        try {
            cronstrue.toString('');
        } catch (e) {
            thrown = e;
        }
        expect(typeof thrown).toBe('string');
        expect(thrown).toMatch(/cron expression is empty/);
    });
});
