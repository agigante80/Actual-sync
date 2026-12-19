/**
 * Behavioural tests for the one retry of a TIMED_OUT bank sync (#577).
 *
 * @actual-app/api gives a SimpleFIN account 60 s and then throws BankSyncError
 * code TIMED_OUT (Pluggy, Akahu and Enable Banking time out as a codeless
 * network failure, which is not retried). Loads the real src/syncService.js
 * through the shared harness in helpers/syncRunHarness.js.
 */
const { runSync, deferred, flush } = require('./helpers/syncRunHarness');

function timedOut() {
    const e = new Error('Failed syncing account "x."');
    e.code = 'TIMED_OUT';
    e.type = 'BankSyncError';
    return Promise.reject(e);
}
function coded(code) { const e = new Error('nope'); e.code = code; return Promise.reject(e); }
const ok = (added = 1) => Promise.resolve({ newTransactions: Array(added).fill('t'), matchedTransactions: [] });
// Hand out the given call results in order, one per runBankSync call.
const seq = (...calls) => { let i = 0; return () => calls[Math.min(i++, calls.length - 1)](); };
const drive = async (advance, started) => { await started(); for (let i = 0; i < 6; i++) await advance(1000); };
const infoMsgs = (loggers) => loggers.flatMap(l => l.info.mock.calls.map(c => c[0]));
const callsFor = (actual, id) => actual.runBankSync.mock.calls.filter(c => c[0].accountId === id).length;

describe('retry of a timed-out bank sync (#577)', () => {
    afterEach(() => jest.dontMock('@actual-app/api'));

    test('an account that times out and then answers is reported as succeeded, after the others', async () => {
        const { recorded, actual, loggers } = await runSync(['a1', 'a2'], {
            a1: seq(timedOut, () => ok(2)),
            a2: () => ok(1)
        }, drive);
        expect(actual.runBankSync.mock.calls.map(c => c[0].accountId)).toEqual(['a1', 'a2', 'a1']);
        expect(recorded.status).toBe('success');
        expect(recorded.accountsSucceeded).toBe(2);
        expect(recorded.accountsFailed).toBe(0);
        expect(recorded.transactionsAdded).toBe(3);
        expect(infoMsgs(loggers)).toEqual(expect.arrayContaining(['Retrying timed-out bank sync for account', 'Bank sync succeeded on retry']));
    });

    test('a TIMED_OUT that arrives late, during the #284 drain, is retried too', async () => {
        // The real case: actual-sync's own 60 s limit fires first and Actual's
        // TIMED_OUT lands about 150 ms later, inside the drain.
        const lateTimedOut = () => new Promise((_, rej) => setTimeout(
            () => rej(Object.assign(new Error('x'), { code: 'TIMED_OUT' })), 60500));
        const { recorded, actual } = await runSync(['a1', 'a2'], {
            a1: seq(lateTimedOut, () => ok(1)),
            a2: () => ok(1)
        }, async (advance, started) => { await started(); for (let i = 0; i < 80; i++) await advance(1000); });
        expect(actual.runBankSync.mock.calls.map(c => c[0].accountId)).toEqual(['a1', 'a2', 'a1']);
        expect(recorded.status).toBe('success');
        expect(recorded.accountsFailed).toBe(0);
    });

    test('a late success during the drain is synced with counts unknown and not retried', async () => {
        const lateOk = () => new Promise(res => setTimeout(() => res(ok(5)), 60500));
        const { recorded, actual, loggers } = await runSync(['a1'], { a1: lateOk },
            async (advance, started) => { await started(); for (let i = 0; i < 80; i++) await advance(1000); });
        expect(callsFor(actual, 'a1')).toBe(1);
        expect(infoMsgs(loggers)).not.toContain('Retrying timed-out bank sync for account');
        expect(recorded.status).toBe('success');
        expect(recorded.accountResults).toEqual([expect.objectContaining({ id: 'a1', status: 'synced', countsKnown: false })]);
    });

    test('an account that times out twice is failed once, with the timeout category and code', async () => {
        const { recorded, actual, loggers, notified } = await runSync(['a1', 'a2'], {
            a1: timedOut,
            a2: () => ok(1)
        }, drive);
        expect(callsFor(actual, 'a1')).toBe(2);
        expect(recorded.status).toBe('partial');
        expect(recorded.accountsFailed).toBe(1);
        expect(recorded.accountResults.map(r => [r.id, r.status])).toEqual([['a2', 'synced'], ['a1', 'failed']]);
        expect(notified.failedAccounts).toHaveLength(1);
        expect(notified.failedAccounts[0]).toMatchObject({ id: 'a1', error: 'Operation timed out (TIMED_OUT)' });
        expect(notified.failedAccounts[0].errorInfo).toMatchObject({ category: 'timeout', code: 'TIMED_OUT' });
        expect(infoMsgs(loggers)).toContain('Bank sync timed out again on retry');
    });

    test('another error code is not retried', async () => {
        const { recorded, actual } = await runSync(['a1'], { a1: () => coded('ACCOUNT_MISSING') }, drive);
        expect(callsFor(actual, 'a1')).toBe(1);
        expect(recorded.accountsFailed).toBe(1);
    });

    test('retryTimedOutAccounts false turns the retry off', async () => {
        const { recorded, actual } = await runSync(['a1'], { a1: seq(timedOut, () => ok(1)) }, drive,
            { sync: { retryTimedOutAccounts: false } });
        expect(callsFor(actual, 'a1')).toBe(1);
        expect(recorded.status).toBe('failure');
    });

    test('a server-level value overrides the global one', async () => {
        const { actual } = await runSync(['a1'], { a1: seq(timedOut, () => ok(1)) }, drive,
            { sync: { retryTimedOutAccounts: false }, serverSync: { retryTimedOutAccounts: true } });
        expect(callsFor(actual, 'a1')).toBe(2);
    });

    test('nothing is retried once a bank sync is stuck in the session', async () => {
        // a2 never settles: its 60 s call timeout and 1 s drain leave the session stuck.
        const { recorded, actual, loggers } = await runSync(['a1', 'a2', 'a3'], {
            a1: timedOut,
            a2: () => new Promise(() => {}),
            a3: () => ok(1)
        }, async (advance, started) => { await started(); for (let i = 0; i < 70; i++) await advance(1000); });
        expect(callsFor(actual, 'a1')).toBe(1);
        expect(callsFor(actual, 'a3')).toBe(0);
        expect(recorded.accountsFailed).toBe(3);
        expect(recorded.accountResults.map(r => [r.id, r.status])).toEqual([['a2', 'failed'], ['a3', 'failed'], ['a1', 'failed']]);
        expect(loggers.flatMap(l => l.warn.mock.calls)).toEqual(expect.arrayContaining([
            ['Skipped the timed-out bank sync retries: a bank sync is still running in the session', { skipped: 1 }]
        ]));
    });

    test('a retry that leaves the session stuck stops the remaining retries', async () => {
        const { recorded, actual } = await runSync(['a1', 'a2'], {
            a1: seq(timedOut, () => new Promise(() => {})),
            a2: timedOut
        }, async (advance, started) => { await started(); for (let i = 0; i < 70; i++) await advance(1000); });
        expect(callsFor(actual, 'a1')).toBe(2);
        expect(callsFor(actual, 'a2')).toBe(1);
        expect(recorded.accountsFailed).toBe(2);
        expect(recorded.accountsSucceeded).toBe(0);
    });
});
