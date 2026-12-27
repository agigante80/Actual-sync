/**
 * Behavioural tests for the batched SimpleFIN sync (#598, ADR 0003).
 *
 * Loads the real src/syncService.js through the shared harness. SimpleFIN
 * accounts A, B, C go through one `simplefin-batch-sync` call on the library
 * object init resolves to; the GoCardless account G keeps runBankSync.
 */
const { runSync } = require('./helpers/syncRunHarness');

const SF = { A: 'simpleFin', B: 'simpleFin', C: 'simpleFin' };
const entry = (accountId, res = {}) => ({ accountId, res: { errors: [], newTransactions: [], matchedTransactions: [], updatedAccounts: [], ...res } });
const err = (code, message = 'Failed syncing account "secret-name."') => ({ type: 'SyncError', message, category: code, code });
const errEntry = (id, code) => entry(id, { errors: [err(code)] });
const ok = (added = 1) => Promise.resolve({ newTransactions: Array(added).fill('t'), matchedTransactions: [] });
const drive = (seconds = 8) => async (advance, started) => { await started(); for (let i = 0; i < seconds; i++) await advance(1000); };
// One response per send call, in order (the last repeats).
const seqSend = (...responses) => { let i = 0; return () => responses[Math.min(i++, responses.length - 1)](); };
const batchCalls = (actual) => (actual.lib?.send.mock.calls || []).filter(c => c[0] === 'simplefin-batch-sync').map(c => c[1].ids);
const bankCalls = (actual) => actual.runBankSync.mock.calls.map(c => c[0].accountId);
const msgs = (loggers, level) => loggers.flatMap(l => l[level].mock.calls.map(c => c[0]));
const statusOf = (recorded) => Object.fromEntries(recorded.accountResults.map(r => [r.id, r.status]));
const FALLBACK = 'SimpleFIN batch sync unavailable; using one request per account';

describe('SimpleFIN batch sync (#598)', () => {
    afterEach(() => jest.dontMock('@actual-app/api'));

    test('one batch, mixed results', async () => {
        const { recorded, actual, notified, loggers } = await runSync(['A', 'B', 'C', 'G'], { G: () => ok(1) }, drive(), {
            sources: SF,
            send: async () => [entry('A', { newTransactions: ['t1', 't2'] }), entry('B'), errEntry('C', 'ACCOUNT_NEEDS_ATTENTION')]
        });
        expect(batchCalls(actual)).toEqual([['A', 'B', 'C']]);
        expect(bankCalls(actual)).toEqual(['G']);
        expect(recorded.status).toBe('partial');
        expect(recorded.accountResults.map(r => [r.id, r.status, r.added])).toEqual([
            ['A', 'synced', 2], ['B', 'synced', 0], ['C', 'failed', 0], ['G', 'synced', 1]
        ]);
        expect(notified.failedAccounts.map(a => a.id)).toEqual(['C']);
        expect(notified.failedAccounts[0].errorInfo.code).toBe('ACCOUNT_NEEDS_ATTENTION');
        // C's failure names the batch request, not a runBankSync that never ran.
        const failWarns = loggers.flatMap(l => l.warn.mock.calls).filter(c => c[1]?.accountId === 'C').map(c => c[0]);
        expect(failWarns).toEqual(['SimpleFIN batch sync failed for account']);
    });

    test('whole batch times out, retried once together', async () => {
        const { recorded, actual, loggers } = await runSync(['A', 'B', 'C'], {}, drive(), {
            sources: SF,
            send: seqSend(
                async () => ['A', 'B', 'C'].map(id => errEntry(id, 'TIMED_OUT')),
                async () => ['A', 'B', 'C'].map(id => entry(id, { newTransactions: ['t'] }))
            )
        });
        expect(batchCalls(actual)).toEqual([['A', 'B', 'C'], ['A', 'B', 'C']]);
        expect(recorded.status).toBe('success');
        expect(recorded.accountsSucceeded).toBe(3);
        // No WARN or ERROR line for any account (the harness's metadata stub warns on its own)
        const forAccounts = (level) => loggers.flatMap(l => l[level].mock.calls).filter(c => c[1]?.accountId);
        expect(forAccounts('warn')).toEqual([]);
        expect(forAccounts('error')).toEqual([]);
    });

    test('retry also times out: exactly two calls, each account fails with TIMED_OUT', async () => {
        const { actual, notified } = await runSync(['A', 'B', 'C'], {}, drive(), {
            sources: SF,
            send: async () => ['A', 'B', 'C'].map(id => errEntry(id, 'TIMED_OUT'))
        });
        expect(batchCalls(actual)).toHaveLength(2);
        expect(notified.failedAccounts.map(a => [a.id, a.error])).toEqual([
            ['A', 'Operation timed out (TIMED_OUT)'], ['B', 'Operation timed out (TIMED_OUT)'], ['C', 'Operation timed out (TIMED_OUT)']
        ]);
    });

    test('only the timed-out accounts are retried', async () => {
        const { recorded, actual } = await runSync(['A', 'B', 'C'], {}, drive(), {
            sources: SF,
            send: seqSend(
                async () => [entry('A'), entry('B'), errEntry('C', 'TIMED_OUT')],
                async () => [entry('C', { newTransactions: ['t'] })]
            )
        });
        expect(batchCalls(actual)).toEqual([['A', 'B', 'C'], ['C']]);
        expect(recorded.status).toBe('success');
    });

    test('nothing timed out: exactly one batch call, never an empty ids list', async () => {
        const { actual } = await runSync(['A', 'B'], {}, drive(), {
            sources: SF,
            send: async () => [entry('A'), errEntry('B', 'NO_DATA')]
        });
        expect(batchCalls(actual)).toEqual([['A', 'B']]);
    });

    test('no SimpleFIN accounts, no batch call', async () => {
        const { recorded, actual } = await runSync(['G'], { G: () => ok(1) }, drive(), {
            sources: {},
            send: async () => { throw new Error('must not be called'); }
        });
        expect(actual.lib.send).not.toHaveBeenCalled();
        expect(recorded.status).toBe('success');
    });

    test('late batch response keeps per-account errors', async () => {
        // Settles after the 310 s guard, inside the 1 s drain.
        const late = () => new Promise(res => setTimeout(() => res([entry('A', { newTransactions: ['t'] }), errEntry('B', 'NO_DATA')]), 310500));
        const { recorded, actual, notified } = await runSync(['A', 'B'], {}, drive(320), { sources: SF, send: late });
        expect(batchCalls(actual)).toHaveLength(1);
        expect(recorded.accountResults).toEqual([
            expect.objectContaining({ id: 'A', status: 'synced', countsKnown: false }),
            expect.objectContaining({ id: 'B', status: 'failed' })
        ]);
        expect(notified.failedAccounts[0].errorInfo.code).toBe('NO_DATA');
        expect(actual.sync).toHaveBeenCalledTimes(2); // not stuck: final sync ran
    });

    test('a 120 s batch succeeds: no 60 s limit applies', async () => {
        const slow = () => new Promise(res => setTimeout(() => res(['A', 'B', 'C'].map(id => entry(id, { newTransactions: ['t'] }))), 120000));
        const { recorded, actual } = await runSync(['A', 'B', 'C'], {}, drive(125), { sources: SF, send: slow });
        expect(batchCalls(actual)).toHaveLength(1);
        expect(recorded.status).toBe('success');
        expect(recorded.accountResults.every(r => r.countsKnown)).toBe(true);
    });

    test('elapsedMs is logged when performance logging is off (no-op timer)', async () => {
        const slow = () => new Promise(res => setTimeout(() => res(['A', 'B'].map(id => entry(id))), 120000));
        const { loggers } = await runSync(['A', 'B'], {}, drive(125), { sources: SF, send: slow, noopTimer: true });
        const finished = loggers.flatMap(l => l.info.mock.calls).find(c => c[0] === 'SimpleFIN batch sync finished');
        expect(finished[1].elapsedMs).toBeGreaterThanOrEqual(120000);
        expect(finished[1].elapsedMs).toBeLessThan(125000);
    });

    test('fallback when the handler is missing', async () => {
        const { recorded, actual, loggers } = await runSync(['A', 'B', 'C'], { A: () => ok(), B: () => ok(), C: () => ok() }, drive(), {
            sources: SF,
            send: async () => { throw new TypeError('handler is not a function'); }
        });
        expect(msgs(loggers, 'warn').filter(m => m === FALLBACK)).toHaveLength(1);
        expect(bankCalls(actual)).toEqual(['A', 'B', 'C']);
        expect(recorded.status).toBe('success');
    });

    test('an unrelated TypeError does not fall back', async () => {
        const { actual, loggers, notified } = await runSync(['A', 'B', 'C'], {}, drive(), {
            sources: SF,
            send: async () => { throw new TypeError("Cannot read properties of undefined (reading 'x')"); }
        });
        expect(bankCalls(actual)).toEqual([]);
        expect(msgs(loggers, 'warn')).not.toContain(FALLBACK);
        expect(notified.failedAccounts.map(a => a.error)).toEqual(Array(3).fill('Unexpected error (details withheld)'));
    });

    test('switch off: no batch, one runBankSync per account as in v1.26.0', async () => {
        const { actual } = await runSync(['A', 'B', 'C'], { A: () => ok(), B: () => ok(), C: () => ok() }, drive(), {
            sources: SF,
            serverSync: { batchSimpleFin: false },
            send: async () => { throw new Error('must not be called'); }
        });
        expect(actual.lib.send).not.toHaveBeenCalled();
        expect(bankCalls(actual)).toEqual(['A', 'B', 'C']);
    });

    test('guard timeout, session stuck: G skipped, final sync skipped', async () => {
        const { recorded, actual, notified } = await runSync(['A', 'G', 'B', 'C'], { G: () => ok() }, drive(320), {
            sources: SF,
            send: () => new Promise(() => {})
        });
        expect(bankCalls(actual)).toEqual([]);
        expect(statusOf(recorded)).toEqual({ A: 'failed', G: 'failed', B: 'failed', C: 'failed' });
        const byId = Object.fromEntries(notified.failedAccounts.map(a => [a.id, a]));
        expect(byId.G.error).toBe('Skipped: an earlier bank sync is still running in the session');
        expect(byId.A.errorInfo.code).toBe('PHASE_TIMEOUT');
        expect(actual.sync).toHaveBeenCalledTimes(1); // the initial sync only
        expect(batchCalls(actual)).toHaveLength(1); // no retry after a stuck session
    });

    test('accounts before the first SimpleFIN account sync even when the batch gets stuck', async () => {
        const { recorded, actual } = await runSync(['G', 'A', 'H', 'B'], { G: () => ok(2), H: () => ok() }, drive(320), {
            sources: { A: 'simpleFin', B: 'simpleFin' },
            send: () => new Promise(() => {})
        });
        expect(bankCalls(actual)).toEqual(['G']);
        expect(batchCalls(actual)).toEqual([['A', 'B']]);
        expect(recorded.accountResults.map(r => [r.id, r.status])).toEqual([
            ['G', 'synced'], ['A', 'failed'], ['H', 'failed'], ['B', 'failed']
        ]);
        expect(recorded.status).toBe('partial');
        expect(recorded.accountsFailed).toBe(3);
    });

    test('handler message text and internal stacks never reach a log line', async () => {
        const { loggers } = await runSync(['A', 'B'], {}, drive(), {
            sources: SF,
            send: async () => [
                errEntry('A', 'ACCOUNT_NEEDS_ATTENTION'),
                entry('B', { errors: [{ accountId: 'B', message: 'internal secret-name', internal: 'Error: x\n    at leakFrame (/srv/private.js:1:1)' }] })
            ]
        });
        const all = JSON.stringify(loggers.flatMap(l => ['info', 'warn', 'error', 'debug'].flatMap(level => l[level].mock.calls)));
        expect(all).not.toContain('secret-name');
        expect(all).not.toContain('leakFrame');
    });
});
