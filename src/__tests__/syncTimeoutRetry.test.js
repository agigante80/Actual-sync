/**
 * Behavioural tests for the one retry of a TIMED_OUT bank sync (#577).
 *
 * @actual-app/api gives SimpleFIN, Pluggy, Akahu and Enable Banking 60 s per
 * account and then throws BankSyncError code TIMED_OUT. Loads the real
 * src/syncService.js with the harness of syncLateBankSync.test.js.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
    let resolve; let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function makeLogger({ sinksThrow = false } = {}) {
    const l = {
        level: 'info',
        info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
        startTimer: () => () => 1,
        setBroadcastCallback: jest.fn(),
        security: jest.fn(),
        activeSinks: () => { if (sinksThrow) throw new TypeError('boom /srv/alice-private'); return ['console']; }
    };
    l.child = () => l;
    return l;
}

/**
 * Run one sync of a server with `accountIds` bank-linked accounts.
 * `script(actual, advance)` drives the late settlements.
 * Resolves to { recorded, actual }.
 */
async function runSync(accountIds, bankCalls, script, { failEvaluation = false, logging = {}, sinksThrow = false, sync = {}, serverSync } = {}) {
    jest.resetModules();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeout-retry-'));
    const recordSync = jest.fn();
    // #260: maybeRunScheduleAlerts marks failure on the caller's outcome object
    // (as the real step does); persistPaymentSnapshot records what it received.
    const maybeRun = jest.fn(async (server, opts) => {
        if (failEvaluation && opts.outcome) { opts.outcome.failed = true; opts.outcome.errorCode = 'boom'; }
        return null;
    });
    const persist = jest.fn();
    const notifySync = jest.fn().mockResolvedValue(undefined);
    const actual = {
        init: jest.fn().mockResolvedValue(undefined),
        downloadBudget: jest.fn().mockResolvedValue(undefined),
        loadBudget: jest.fn().mockResolvedValue(undefined),
        sync: jest.fn().mockResolvedValue(undefined),
        shutdown: jest.fn().mockResolvedValue(undefined),
        q: () => { const b = { filter: () => b, select: () => b }; return b; },
        aqlQuery: jest.fn().mockResolvedValue({
            data: accountIds.map(id => ({ id, name: id, closed: false, account_sync_source: id.startsWith('manual') ? null : 'goCardless' }))
        }),
        runBankSync: jest.fn(({ accountId }) => bankCalls[accountId]())
    };
    jest.doMock('@actual-app/api', () => actual);
    jest.doMock('node-schedule', () => ({ scheduleJob: jest.fn() }));
    jest.doMock('dotenv', () => ({ config: jest.fn() }));
    jest.doMock('../lib/configLoader', () => function ConfigLoader() {
        this.load = () => ({
            servers: [{ name: 's1', url: 'http://x', password: 'p', syncId: 'b', dataDir, ...(serverSync ? { sync: serverSync } : {}) }],
            // 1 s phase timeout: also the length of the drain after a call timeout
            sync: { maxRetries: 0, baseRetryDelayMs: 1, schedule: '0 0 * * *', phaseTimeoutSeconds: 1, ...sync },
            logging: { level: 'error', format: 'text', ...logging },
            prometheus: { enabled: false }
        });
    });
    const loggers = [];
    jest.doMock('../lib/logger', () => ({ ...jest.requireActual('../lib/logger'), createLogger: () => { const l = makeLogger({ sinksThrow }); loggers.push(l); return l; } }));
    jest.doMock('../lib/versionInfo', () => ({
        fetchServerVersion: async () => null,
        getClientVersion: () => '1.0.0',
        describeCompatibility: () => ({ verdict: 'unknown', level: 'debug', message: '' })
    }));
    jest.doMock('../services/syncHistory', () => ({
        SyncHistoryService: function () { this.recordSync = recordSync; this.persistAccountMetadata = jest.fn(); }
    }));
    jest.doMock('../services/healthCheck', () => ({
        HealthCheckService: function () { this.updateSyncStatus = jest.fn(); this.broadcastLog = jest.fn(); }
    }));
    jest.doMock('../services/notificationService', () => ({
        NotificationService: function () { this.recordSyncResult = jest.fn(); this.notifySync = notifySync; }
    }));
    jest.doMock('../lib/scheduleAlertsStep', () => ({
        maybeRunScheduleAlerts: maybeRun,
        persistPaymentSnapshot: persist,
        maybeDeliverScheduleAlerts: jest.fn().mockResolvedValue(undefined)
    }));
    const argv = process.argv;
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
    process.argv = ['node', 'syncService.js', '--force-run', '--server', 's1'];
    try {
        require('../syncService');
        const advance = async (ms) => {
            for (let i = 0; i < 20; i++) await flush();
            await jest.advanceTimersByTimeAsync(ms);
            for (let i = 0; i < 20; i++) await flush();
        };
        // Real fs work precedes the account loop; wait for it on the real event
        // loop instead of guessing how many ticks it takes under load.
        const until = async (cond) => {
            for (let i = 0; i < 5000 && !cond(); i++) await flush();
        };
        await script(advance, () => until(() => actual.runBankSync.mock.calls.length > 0));
        for (let i = 0; i < 40 && recordSync.mock.calls.length === 0; i++) {
            await advance(1000);
            await until(() => recordSync.mock.calls.length > 0 || i > 3);
        }
        expect(exit).not.toHaveBeenCalled();
        return { loggers, recorded: recordSync.mock.calls[0]?.[0], actual, persist, notified: notifySync.mock.calls[0]?.[0] };
    } finally {
        process.argv = argv;
        exit.mockRestore();
        jest.useRealTimers();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}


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
        const { recorded, actual } = await runSync(['a1', 'a2', 'a3'], {
            a1: timedOut,
            a2: () => new Promise(() => {}),
            a3: () => ok(1)
        }, async (advance, started) => { await started(); for (let i = 0; i < 70; i++) await advance(1000); });
        expect(callsFor(actual, 'a1')).toBe(1);
        expect(callsFor(actual, 'a3')).toBe(0);
        expect(recorded.accountsFailed).toBe(3);
        expect(recorded.accountResults.map(r => [r.id, r.status])).toEqual([['a2', 'failed'], ['a3', 'failed'], ['a1', 'failed']]);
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
