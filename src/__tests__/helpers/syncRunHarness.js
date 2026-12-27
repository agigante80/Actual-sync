/**
 * Harness that loads the real src/syncService.js (which runs a --force-run
 * sync on require) with its collaborators stubbed, and drives the real account
 * loop with scripted runBankSync calls under fake timers. Shared by
 * syncLateBankSync.test.js (#284) and syncTimeoutRetry.test.js (#577).
 *
 * Options: failEvaluation, logging, sinksThrow, sync (merged into the global
 * sync block), serverSync (the server's own sync block), sources (account id
 * to account_sync_source; default goCardless, null for `manual*` ids), send
 * (what the library's send(name, args) does; init then resolves to a library
 * with it, for the SimpleFIN batch of #598; without it init resolves undefined).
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

function makeLogger({ sinksThrow = false, noopTimer = false } = {}) {
    const l = {
        level: 'info',
        info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
        // noopTimer mirrors the real logger with logging.performance off.
        startTimer: () => (noopTimer ? () => {} : () => 1),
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
async function runSync(accountIds, bankCalls, script, { failEvaluation = false, logging = {}, sinksThrow = false, sync = {}, serverSync, previousRun = null, sources = {}, send, noopTimer = false } = {}) {
    jest.resetModules();
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-bank-'));
    // `order` records the history calls in sequence: #578 reads the previous
    // run before this one is recorded.
    const order = [];
    const recordSync = jest.fn(() => { order.push('recordSync'); });
    const getPreviousRunFailures = jest.fn(() => { order.push('getPreviousRunFailures'); return previousRun; });
    // #260: maybeRunScheduleAlerts marks failure on the caller's outcome object
    // (as the real step does); persistPaymentSnapshot records what it received.
    const maybeRun = jest.fn(async (server, opts) => {
        if (failEvaluation && opts.outcome) { opts.outcome.failed = true; opts.outcome.errorCode = 'boom'; }
        return null;
    });
    const persist = jest.fn();
    const notifySync = jest.fn().mockResolvedValue(undefined);
    const lib = send ? { send: jest.fn(send) } : undefined;
    const actual = {
        lib,
        init: jest.fn().mockResolvedValue(lib),
        downloadBudget: jest.fn().mockResolvedValue(undefined),
        loadBudget: jest.fn().mockResolvedValue(undefined),
        sync: jest.fn().mockResolvedValue(undefined),
        shutdown: jest.fn().mockResolvedValue(undefined),
        q: () => { const b = { filter: () => b, select: () => b }; return b; },
        aqlQuery: jest.fn().mockResolvedValue({
            data: accountIds.map(id => ({ id, name: id, closed: false, account_sync_source: id in sources ? sources[id] : (id.startsWith('manual') ? null : 'goCardless') }))
        }),
        runBankSync: jest.fn(({ accountId }) => bankCalls[accountId]())
    };
    jest.doMock('@actual-app/api', () => actual);
    jest.doMock('node-schedule', () => ({ scheduleJob: jest.fn() }));
    jest.doMock('dotenv', () => ({ config: jest.fn() }));
    jest.doMock('../../lib/configLoader', () => function ConfigLoader() {
        this.load = () => ({
            servers: [{ name: 's1', url: 'http://x', password: 'p', syncId: 'b', dataDir, ...(serverSync ? { sync: serverSync } : {}) }],
            // 1 s phase timeout: also the length of the drain after a call timeout
            sync: { maxRetries: 0, baseRetryDelayMs: 1, schedule: '0 0 * * *', phaseTimeoutSeconds: 1, ...sync },
            logging: { level: 'error', format: 'text', ...logging },
            prometheus: { enabled: false }
        });
    });
    const loggers = [];
    jest.doMock('../../lib/logger', () => ({ ...jest.requireActual('../../lib/logger'), createLogger: () => { const l = makeLogger({ sinksThrow, noopTimer }); loggers.push(l); return l; } }));
    jest.doMock('../../lib/versionInfo', () => ({
        fetchServerVersion: async () => null,
        getClientVersion: () => '1.0.0',
        describeCompatibility: () => ({ verdict: 'unknown', level: 'debug', message: '' })
    }));
    jest.doMock('../../services/syncHistory', () => ({
        SyncHistoryService: function () {
            this.recordSync = recordSync;
            this.getPreviousRunFailures = getPreviousRunFailures;
            this.persistAccountMetadata = jest.fn();
        }
    }));
    jest.doMock('../../services/healthCheck', () => ({
        HealthCheckService: function () { this.updateSyncStatus = jest.fn(); this.broadcastLog = jest.fn(); }
    }));
    jest.doMock('../../services/notificationService', () => ({
        NotificationService: function () { this.recordSyncResult = jest.fn(); this.notifySync = notifySync; }
    }));
    jest.doMock('../../lib/scheduleAlertsStep', () => ({
        maybeRunScheduleAlerts: maybeRun,
        persistPaymentSnapshot: persist,
        maybeDeliverScheduleAlerts: jest.fn().mockResolvedValue(undefined)
    }));
    const argv = process.argv;
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
    process.argv = ['node', 'syncService.js', '--force-run', '--server', 's1'];
    try {
        require('../../syncService');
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
        await script(advance, () => until(() => actual.runBankSync.mock.calls.length > 0 || (lib?.send.mock.calls.length ?? 0) > 0));
        for (let i = 0; i < 40 && recordSync.mock.calls.length === 0; i++) {
            await advance(1000);
            await until(() => recordSync.mock.calls.length > 0 || i > 3);
        }
        expect(exit).not.toHaveBeenCalled();
        return { loggers, recorded: recordSync.mock.calls[0]?.[0], actual, persist, notified: notifySync.mock.calls[0]?.[0], order, getPreviousRunFailures };
    } finally {
        process.argv = argv;
        exit.mockRestore();
        jest.useRealTimers();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

module.exports = { runSync, deferred, flush, makeLogger };
