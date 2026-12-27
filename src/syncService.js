const actual = require('@actual-app/api');
const fs = require('fs').promises;
const schedule = require('node-schedule'); // Import the scheduler
const moment = require('moment-timezone');
const cronstrue = require('cronstrue');
const ConfigLoader = require('./lib/configLoader');
const { createLogger, withCorrelation, currentCorrelationId } = require('./lib/logger');
const bootstrap = require('./lib/bootstrapLogger');
const { buildLoggerConfig } = require('./lib/loggerConfig');
const { HealthCheckService } = require('./services/healthCheck');
const { SyncHistoryService } = require('./services/syncHistory');
const { NotificationService } = require('./services/notificationService');
const { TelegramBotService } = require('./services/telegramBot');
const PrometheusService = require('./services/prometheusService');
const { enhanceActualApiError, explainBudgetNotOpen } = require('./lib/actualApiError');
const { partitionSyncableAccounts, persistAccountMetadata } = require('./lib/accountFilter');
const { fetchServerVersion, getClientVersion, describeCompatibility } = require('./lib/versionInfo');
const { SyncQueue } = require('./lib/syncQueue');
const { resolveTimezone, describeTimezoneFallback } = require('./lib/timezone');
const { createShutdownGate, resolveShutdownWaitMs } = require('./lib/shutdownGate');
const { createAutoRetry } = require('./lib/autoRetry');
const { timedActual, withTimeout, PhaseTimeoutError, LateCalls, prepareSession, DEFAULT_PHASE_TIMEOUT_SECONDS } = require('./lib/actualTimeouts');
const { maybeRunScheduleAlerts, maybeDeliverScheduleAlerts, persistPaymentSnapshot } = require('./lib/scheduleAlertsStep');
const { bankSyncCounts, describeResultLengths } = require('./lib/bankSyncCounts');
const { mapBatchResults, failedOutcome, isMissingHandlerError } = require('./lib/simpleFinBatch');
const { classifyError, ownFrames } = require('./lib/errorClassifier');
const { buildStartupRecord } = require('./lib/startupRecord');
const { installConsoleBridge } = require('./lib/consoleBridge');

// Get version from environment (CI build-arg) or package.json (#132)
const { resolveVersion } = require('./lib/version');
const VERSION = resolveVersion();

/**
 * Format next sync time in human-readable format
 * @param {Date} nextInvocation - Next scheduled invocation time
 * @returns {string} Human-readable format
 */
/** Stack frames of our own errors, at DEBUG only (#438, D5). */
function logOwnStack(log, error) {
    const stack = ownFrames(error);
    if (stack) log.debug('Error stack', { frames: stack });
}

/**
 * failedAccounts as the log allowlist takes them: `error` is the classified
 * object (#437, #438). The string form stays for notifications and history.
 */
function failedAccountsForLog(failedAccounts) {
    return failedAccounts.map((a) => ({ id: a.id, name: a.name, error: a.errorInfo }));
}

function formatNextSync(nextInvocation) {
    // Ensure nextInvocation is a Date object
    if (!nextInvocation) return 'not scheduled';
    const nextDate = nextInvocation instanceof Date ? nextInvocation : new Date(nextInvocation);
    
    const now = new Date();
    const diff = nextDate - now;
    
    // Convert to different time units
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diff % (1000 * 60)) / 1000);
    
    if (days > 1) {
        return `in ${days} days`;
    } else if (days === 1) {
        return `tomorrow at ${nextDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } else if (hours >= 1) {
        return `in ${hours}h ${minutes}m`;
    } else if (minutes > 1) {
        return `in ${minutes} minutes`;
    } else if (minutes === 1) {
        return `in 1 minute`;
    } else if (seconds > 10) {
        return `in ${seconds} seconds`;
    } else if (seconds > 0) {
        return `in ${seconds} seconds (${nextDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })})`;
    } else {
        // Show exact time if it's in the past or immediate
        return `at ${nextDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    }
}

const { setCrashLogger } = require('./lib/crashHandlers');

/**
 * Convert cron schedule to human-readable format
 * @param {string} cron - Cron expression (e.g., "0 5 * * 2")
 * @returns {string} Human-readable description
 */

// Load environment variables
require('dotenv').config();

// Load configuration from file
let config;
let logger;
let healthCheck;
let syncHistory;
let notificationService;
let telegramBot;
let prometheusService;
let scheduledJobsRef = []; // Variable to store scheduled jobs (populated during run())
// Every sync goes through this queue: @actual-app/api is one process-wide
// session, so two syncs at once corrupt each other (#265). The logger is read
// at call time because it is created inside the config block below.
const syncQueue = new SyncQueue({ logger: { info: (message, context) => logger?.info(message, context) } });
const shutdownGate = createShutdownGate({ queue: syncQueue });
// Actual API calls that timed out but are still running (#272). They share the
// one Actual session with every later sync, so the queue waits for them.
// Our guard on one simplefin-batch-sync call (#598): the handler's own 300 s
// limit plus 10 s for importing the result. The margin is a heuristic, not a
// measurement; a batch past it drains like any timed-out call (#284).
const SIMPLEFIN_BATCH_TIMEOUT_MS = 310000;
const lateActualCalls = new LateCalls({ logger: { info: (message, context) => logger?.info(message, context) } });
try {
    const configLoader = new ConfigLoader();
    config = configLoader.load();
    
    // Initialize logger with config. buildLoggerConfig forwards every
    // logger-consumed logging.* key (dropping undefined ones so defaults apply),
    // so options like redact/fileFormat can't be silently lost. (#116)
    const loggerConfig = buildLoggerConfig(config.logging);

    logger = createLogger(loggerConfig);
    setCrashLogger(logger);
    // Startup output buffered before the root logger existed (#442)
    bootstrap.flushTo(logger);
    
    // Static message only: the flag makes @actual-app/api print transactions. (#425)
    if (config.logging?.actualApiVerbose === true) {
        logger.warn('logging.actualApiVerbose is on: @actual-app/api will print transaction data to stdout');
    }

    const timezoneWarning = describeTimezoneFallback(config);
    if (timezoneWarning) logger.warn(timezoneWarning);
    
    // Initialize sync history service
    syncHistory = new SyncHistoryService({
        dbPath: config.syncHistory?.dbPath,
        retentionDays: config.syncHistory?.retentionDays || 90,
        loggerConfig: {
            parent: logger,
            level: config.logging.level,
            format: config.logging.format,
            logDir: config.logging.logDir
        }
    });
    
    // Initialize Prometheus service if enabled
    if (config.prometheus?.enabled !== false) {
        prometheusService = new PrometheusService({
            syncHistory: syncHistory,
            includeDefaultMetrics: config.prometheus?.includeDefaultMetrics !== false,
            loggerConfig: {
                parent: logger,
                level: config.logging.level,
                format: config.logging.format,
                logDir: config.logging.logDir
            }
        });
        logger.info('Prometheus metrics service enabled');
    }
    
    // Initialize notification service
    notificationService = new NotificationService(
        config.notifications || {},
        {
            parent: logger,
            level: config.logging.level,
            format: config.logging.format,
            logDir: config.logging.logDir
        }
    );
    
    // Initialize Telegram bot service if enabled
    if (config.notifications?.telegram?.enabled) {
        telegramBot = new TelegramBotService(
            {
                botToken: config.notifications.telegram.botToken,
                chatId: config.notifications.telegram.chatId || config.notifications.telegram.chatIds?.[0],
                chatIds: config.notifications.telegram.chatIds,
                timezone: resolveTimezone(config),
                // Resolve the same way NotificationService.shouldNotifyChannel() does
                // (per-channel -> global -> 'always'), so /notify reports the mode that
                // actually gates dispatch rather than a second, divergent default (#169).
                notifyOnSuccess: config.notifications.telegram.notifyOnSuccess
                    ?? config.notifications.notifyOnSuccess
                    ?? 'always',
                // Only the channel-specific key counts as an explicit statement about
                // Telegram; it is what lets a persisted /notify value be overridden on
                // restart. A global default deliberately does not block one.
                notifyOnSuccessFromConfig: config.notifications.telegram.notifyOnSuccess
            },
            {
                syncHistory: syncHistory,
                healthCheck: null, // Will be set after healthCheck is created
                getServerConfig: () => config.servers,
                syncBank: syncBank,
                isSyncQueued: (serverName) => syncQueue.has(serverName),
                getRunningSync: () => syncQueue.running(),
                notificationService: notificationService // /notify must reach the dispatch path (#169)
            },
            {
                parent: logger,
                level: config.logging.level,
                format: config.logging.format,
                logDir: config.logging.logDir
            }
        );
        logger.info('Telegram bot service initialized');
    }
    
    // Initialize health check service (after notification services)
    healthCheck = new HealthCheckService({
        port: config.healthCheck?.port || 3000,
        host: config.healthCheck?.host || '0.0.0.0',
        trustProxy: config.healthCheck?.trustProxy,
        hsts: config.healthCheck?.hsts === true,
        dashboardConfig: config.healthCheck?.dashboard || { enabled: true, auth: { type: 'none' } },
        metricsAuth: config.healthCheck?.auth || { type: 'none' },
        prometheusService: prometheusService,
        syncHistory: syncHistory,
        notificationService: notificationService,
        telegramBot: telegramBot,
        syncBank: syncBank,
        isSyncQueued: (serverName) => syncQueue.has(serverName),
        getRunningSync: () => syncQueue.running(),
        getServers: () => config.servers,
        getTimezone: () => resolveTimezone(config),
        getSchedules: () => {
            // Return schedule info for each server
            const scheduleMap = {};
            scheduledJobsRef.forEach(sj => {
                sj.servers.forEach(server => {
                    const nextInvocation = sj.job.nextInvocation();
                    if (nextInvocation) {
                        scheduleMap[server.name] = formatNextSync(nextInvocation);
                    }
                });
            });
            return scheduleMap;
        },
        getCronSchedules: () => {
            // Return cron schedule information for dashboard
            return scheduledJobsRef.map(sj => ({
                cron: sj.schedule,
                cronHuman: cronstrue.toString(sj.schedule),
                servers: sj.servers.map(s => s.name),
                nextInvocation: sj.job.nextInvocation()?.toString()
            }));
        },
        loggerConfig: {
            parent: logger,
            level: config.logging.level,
            format: config.logging.format,
            logDir: config.logging.logDir
        }
    });
    
    // Update Telegram bot with healthCheck reference
    if (telegramBot) {
        telegramBot.services.healthCheck = healthCheck;
    }
    
    // Connect logger to WebSocket broadcasting
    logger.setBroadcastCallback((level, message, metadata) => {
        if (healthCheck && healthCheck.broadcastLog) {
            healthCheck.broadcastLog(level, message, metadata);
        }
    });

    // One startup record, after every sink is attached so `sinks` is accurate (#443)
    // A diagnostic must not stop the service from starting.
    try {
        logger.security('sys_startup', buildStartupRecord(config, logger));
    } catch (error) {
        logger.warn('Could not write the sys_startup record', { error: classifyError(error) });
    }
} catch (error) {
    // The root logger may not exist: the bootstrap logger writes redacted JSON lines to stderr (#442)
    bootstrap.error('Failed to load configuration', { error: error.message });
    bootstrap.error('Please ensure config/config.json exists and is valid. See config/config.example.json for reference.');
    bootstrap.dumpToStderr(); // no-op once the root logger took the records
    process.exit(1);
}

// Extract configuration values
const servers = config.servers;
const globalSyncConfig = config.sync;

// Helper function to get sync config for a server (server-specific overrides global)
function getSyncConfig(server) {
    return {
        maxRetries: server.sync?.maxRetries ?? globalSyncConfig.maxRetries,
        baseRetryDelayMs: server.sync?.baseRetryDelayMs ?? globalSyncConfig.baseRetryDelayMs,
        schedule: server.sync?.schedule ?? globalSyncConfig.schedule,
        phaseTimeoutSeconds: server.sync?.phaseTimeoutSeconds ?? globalSyncConfig.phaseTimeoutSeconds ?? DEFAULT_PHASE_TIMEOUT_SECONDS,
        retryTimedOutAccounts: server.sync?.retryTimedOutAccounts ?? globalSyncConfig.retryTimedOutAccounts ?? true,
        batchSimpleFin: server.sync?.batchSimpleFin ?? globalSyncConfig.batchSimpleFin ?? true,
        autoRetry: {
            enabled: server.sync?.autoRetry?.enabled ?? globalSyncConfig.autoRetry?.enabled ?? true,
            maxAttempts: server.sync?.autoRetry?.maxAttempts ?? globalSyncConfig.autoRetry?.maxAttempts ?? 1,
            delayMinutes: server.sync?.autoRetry?.delayMinutes ?? globalSyncConfig.autoRetry?.delayMinutes ?? 31
        }
    };
}

// Automatic retry after a failed automated sync (#273); policy in lib/autoRetry.js.
// syncBank is looked up lazily because it is declared below.
const autoRetry = createAutoRetry({
    syncBank: (server, options) => syncBank(server, options),
    getSyncConfig,
    logger
});
const cancelPendingRetry = (serverName) => autoRetry.cancel(serverName);

/**
 * Sync one server, after any sync already queued or running (#265).
 * Every caller (cron, auto-retry, dashboard, Telegram, --force-run) comes
 * through here, so no two syncs ever share the Actual API session. A server
 * already waiting or running is not queued twice: the caller gets that run.
 */
function syncBank(server, options = {}) {
    return shutdownGate.run(server.name, () => runSyncBank(server, options));
}

async function runSyncBank(server, options = {}) {
    const { isAutomated = false, retryAttempt = 0 } = options;
    const { name, url, password, syncId, dataDir, encryptionPassword } = server;
    const syncIdLog = syncId ? syncId : "your_budget_name";
    const isEncrypted = !!encryptionPassword;
    
    // Get sync configuration for this server (server-specific or global)
    const syncConfig = getSyncConfig(server);
    // Every server-facing Actual API call is bounded, so a server that never
    // answers fails this sync instead of blocking the queue forever. (#272)
    const phaseTimeoutMs = syncConfig.phaseTimeoutSeconds * 1000;
    const api = timedActual(actual, phaseTimeoutMs, lateActualCalls);
    // Set once this sync touches the session; until then its finally must not
    // call shutdown(), which would close a session a late call still uses.
    let sessionOpened = false;
    let restoreConsole = null; // undoes the #426 console bridge
    // Set by the schedule-alerts read phase (#295 review, M3) while the
    // session is still open; the write phase runs after the session is shut
    // down and after endTimer()/recordSync(), see the call after `finally` below.
    let scheduleAlertsEvaluated = null;
    // What this run reports to its caller (#273). runSyncBank never rejects, so
    // the auto-retry policy reads this status instead of waiting for an error.
    let syncOutcome = 'failure';
    
    // Per-server level is a child option, never a log field (#433). Per-server
    // `format` is deprecated and ignored: one format per sink.
    const serverLogger = logger.child({ server: name }, { level: server.logging?.level });

    // The scope SyncQueue opened for this task; every record of this sync carries it.
    const correlationId = currentCorrelationId();
    
    // Cancel any pending auto-retry if this is a manual sync
    if (!isAutomated) {
        const cancelled = cancelPendingRetry(name);
        if (cancelled) {
            serverLogger.info('Cancelled pending auto-retry due to manual sync');
        }
    }
    
    // Log retry information if applicable
    if (retryAttempt > 0) {
        serverLogger.info('Executing automatic retry', {
            attemptNumber: retryAttempt,
            maxAttempts: syncConfig.autoRetry.maxAttempts
        });
    }
    
    // Start performance timer
    const endTimer = serverLogger.startTimer(`sync-${name}`);
    
    // Track sync start time and account stats
    const syncStartTime = Date.now();
    let accountsProcessed = 0;
    let accountsSucceeded = 0;
    let accountsFailed = 0;
    // Run-level transaction counts from runBankSync's result (#391). Since
    // @actual-app/api 26.11.0 (actualbudget/actual#8998) it resolves to
    // { newTransactions, matchedTransactions, updatedAccounts }; older versions
    // resolve undefined, which counts as 0.
    let transactionsAdded = 0;
    let transactionsUpdated = 0;
    const succeededAccounts = [];
    const succeededAccountIds = []; // same order; the log keeps ids when names are off (#448)
    const failedAccounts = [];
    let skippedAccounts = []; // accounts skipped (manual / closed) — see partitionSyncableAccounts (#98)
    // Per-account outcome for the notifications (#427), in processing order. The
    // shape is shared with #429 (persistence) and #430 (dashboard): keep it as is.
    const processedResults = [];
    const recordAccountResult = (account, status, counts = null) => {
        processedResults.push({
            id: account.id,
            name: account.name,
            status,
            added: counts ? counts.added : 0,
            updated: counts ? counts.updated : 0,
            countsKnown: Boolean(counts)
        });
    };
    // Processed accounts first, then the ones that were never attempted.
    const buildAccountResults = () => [
        ...processedResults,
        ...skippedAccounts.map(a => ({
            id: a.id, name: a.name, status: 'skipped', added: 0, updated: 0, countsKnown: false
        }))
    ];
    // Version compatibility (#154): populated at connect time, reused by the error
    // path (#155) to explain a server-ahead "No budget file is open" failure.
    let serverVersion = null;
    let versionVerdict = 'unknown';
    const clientVersion = getClientVersion();
    
    try {
        const syncType = isAutomated ? (retryAttempt > 0 ? `automated (retry ${retryAttempt})` : 'automated') : 'manual';
        serverLogger.info(`Starting ${syncType} sync for server: ${name}`, { 
            dataDir,
            isAutomated,
            retryAttempt,
            maxRetries: syncConfig.maxRetries,
            baseRetryDelayMs: syncConfig.baseRetryDelayMs,
            schedule: syncConfig.schedule
        });
        
        serverLogger.debug('Checking if data directory exists', { dataDir });
        await fs.mkdir(dataDir, { recursive: true });
        serverLogger.debug('Data directory ready', { dataDir });

        // A call from an earlier sync that timed out may still be running in the
        // shared session. Give it one more phase timeout; if it is still busy,
        // fail this sync rather than mix two budgets. (#272, #284) No extra
        // shutdown runs here (Actual's is a no-op before init); a budget a late
        // call left open is closed by Actual's own close-budget step in
        // download-budget / load-budget.
        const prepared = await prepareSession({
            lateCalls: lateActualCalls,
            timeoutMs: phaseTimeoutMs
        });
        if (!prepared.ok) {
            // Refuse this one sync, then stop waiting: a call that does not
            // settle in time must not block every later sync until restart.
            serverLogger.error('Gave up waiting for Actual API calls that did not finish in time; the next sync will proceed', { abandoned: prepared.abandoned });
            const busy = new Error(`An earlier Actual API call is still running after its timeout; skipped this sync so two budgets are not mixed in one session`);
            busy.code = 'ACTUAL_SESSION_BUSY';
            throw busy;
        }

        serverLogger.info(`Connecting to Actual server`);
        sessionOpened = true;
        // @actual-app/api prints warn/error to the global console whatever
        // `verbose` says; route it through our logger for this session. (#426)
        restoreConsole = installConsoleBridge(serverLogger, { verbose: config.logging?.actualApiVerbose === true });
        // init resolves to the library object, whose send() reaches the
        // internal simplefin-batch-sync handler (#598, ADR 0003).
        const actualLib = await api.init({
            serverURL: url,
            password: password,
            dataDir: dataDir,
            // The library defaults to verbose and prints transactions (payees,
            // amounts, notes). Off unless logging.actualApiVerbose is true. (#425)
            verbose: config.logging?.actualApiVerbose === true,
        });
        serverLogger.info('Connected to Actual server');

        // Version compatibility check (#154). Non-fatal: a failed /info fetch just
        // logs "unknown" and the sync proceeds. Logged per server; server-ahead is
        // a WARN recommending an Actual-sync update (the #142 failure mode).
        serverVersion = await fetchServerVersion(url);
        const compat = describeCompatibility({ serverName: name, serverVersion, clientVersion });
        versionVerdict = compat.verdict;
        serverLogger[compat.level]('Version compatibility', {
            testedUpTo: compat.testedUpTo,
            serverVersion: compat.serverVersion,
            verdict: compat.verdict
        });
        if (healthCheck && typeof healthCheck.updateServerVersion === 'function') {
            healthCheck.updateServerVersion(name, {
                testedUpTo: compat.testedUpTo,
                serverVersion: compat.serverVersion,
                verdict: compat.verdict,
            });
        }

        serverLogger.info(`Loading budget file`, {
            syncId: syncIdLog,
            encrypted: !!encryptionPassword
        });
        
        // Download budget with encryption password if provided
        const downloadOptions = encryptionPassword ? { password: encryptionPassword } : undefined;
        
        // Download budget — one immediate retry on failure before clearing cache.
        // @actual-app/api 26.4.x propagates errors that 26.1.x swallowed (e.g. the
        // internal loadBudget failure caused by resetClock:true on a cold download).
        // The retry succeeds once the server has established its sync state, or
        // surfaces a real persistent error that warrants clearing the cache.
        let downloadError;
        try {
            await api.downloadBudget(syncId, downloadOptions);
            // Honest logging (#156): the download completing does NOT guarantee the
            // budget can actually be opened (e.g. a server/client version mismatch
            // downloads fine then fails to open). Report the download step here; the
            // operable confirmation is "Accounts fetched successfully" below.
            serverLogger.info('Budget file downloaded', {
                encrypted: !!encryptionPassword
            });
        } catch (error) {
            // A download that timed out may still be writing to dataDir. Retrying
            // or clearing the cache now would race it, so fail straight away. (#272)
            if (error instanceof PhaseTimeoutError) throw error;
            downloadError = error;
            serverLogger.warn('Budget download failed, retrying once before clearing cache', {
                error: classifyError(error),
            });
        }

        if (downloadError) {
            let retryError = null;
            try {
                await new Promise(r => setTimeout(r, 5000));
                await api.downloadBudget(syncId, downloadOptions);
                serverLogger.info('Budget file downloaded on retry', {
                    encrypted: !!encryptionPassword
                });
                downloadError = null; // retry succeeded — fall through to loadBudget workaround
            } catch (err) {
                if (err instanceof PhaseTimeoutError) throw err; // same reason as above (#272)
                retryError = err;
            }

            if (retryError) {
                // Both attempts failed — clear partial/corrupted cache and give up.
                try {
                    await fs.rm(dataDir, { recursive: true, force: true });
                    await fs.mkdir(dataDir, { recursive: true });
                    serverLogger.warn('Cleared local budget cache after two failed downloads', { dataDir });
                } catch (cleanupErr) {
                    serverLogger.warn('Failed to clear local budget cache', {
                        dataDir,
                        error: classifyError(cleanupErr),
                    });
                }
                const enhancedError = enhanceActualApiError(downloadError, {
                    phase: 'download',
                    serverUrl: url,
                    syncId,
                    isEncrypted: !!encryptionPassword
                }, serverLogger);
                enhancedError.syncId = syncId;
                enhancedError.serverUrl = url;
                throw enhancedError;
            }
        }

        // Workaround for @actual-app/api 26.x: when the server sets resetClock:true
        // (first-time client or after a sync reset in the UI), downloadBudget writes
        // db.sqlite and metadata.json to disk but does not open the budget in memory.
        // Scanning dataDir for the matching metadata.json and calling loadBudget
        // explicitly ensures subsequent API calls succeed regardless of resetClock state.
        try {
            const entries = await fs.readdir(dataDir);
            for (const entry of entries) {
                try {
                    const meta = JSON.parse(
                        await fs.readFile(`${dataDir}/${entry}/metadata.json`, 'utf8')
                    );
                    if (meta.groupId === syncId && meta.id) {
                        await api.loadBudget(meta.id);
                        serverLogger.debug('Explicitly loaded budget after download', {
                            localBudgetId: meta.id,
                        });
                        break;
                    }
                } catch (entryErr) {
                    // A hung loadBudget must fail the sync, not be skipped as "not a budget". (#272)
                    if (entryErr instanceof PhaseTimeoutError) throw entryErr;
                    /* not a budget directory, skip */
                }
            }
        } catch (loadErr) {
            if (loadErr instanceof PhaseTimeoutError) throw loadErr;
            serverLogger.debug('loadBudget workaround skipped', { error: classifyError(loadErr) });
        }

        serverLogger.debug('Fetching accounts...');
        // getAccounts() strips the bank-linkage fields (account_sync_source), so we
        // query via ActualQL, which exposes them. Only bank-linked, open accounts
        // can actually bank-sync; runBankSync is a silent no-op on manual/closed
        // accounts (which we'd otherwise miscount as successful). (#98)
        const { data: allAccounts } = await api.aqlQuery(
            api.q('accounts')
                .filter({ tombstone: false })
                .select(['id', 'name', 'closed', 'account_sync_source'])
        );
        const { syncable: accounts, skipped } = partitionSyncableAccounts(allAccounts);
        skippedAccounts = skipped;
        serverLogger.info('Accounts fetched successfully', {
            accountCount: allAccounts?.length || 0,
            syncable: accounts.length,
            skipped: skippedAccounts.length
        });
        if (skippedAccounts.length > 0) {
            serverLogger.info('Skipping non-syncable accounts', {
                skippedAccounts: skippedAccounts.map(a => ({ id: a.id, name: a.name, reason: a.reason }))
            });
        }

        // Persist the account snapshot so the dashboard can show syncable / manual /
        // closed badges without a live Actual connection. Best-effort and non-fatal
        // (see persistAccountMetadata). (#99)
        persistAccountMetadata(syncHistory, name, { syncable: accounts, skipped }, serverLogger);

        serverLogger.info('Starting file sync');
        try {
            await api.sync();
            serverLogger.info('File sync completed');
        } catch (syncError) {
            throw enhanceActualApiError(syncError, {
                phase: 'sync',
                serverUrl: url,
                syncId,
                isEncrypted: isEncrypted
            }, serverLogger);
        }
            
        // One runBankSync attempt for an account, with the #284 drain. It
        // decides the outcome and changes no counters, so the timed-out retry
        // (#577) can run it a second time; recordBankOutcome records it.
        const attemptBankSync = async (account) => {
            let sessionStuck = false;
            let lateBankSync = null; // 'ok' / 'failed' once a timed-out runBankSync settles (#284)
            let lateBankError = null; // what it failed with
            const timer = serverLogger.startTimer(`account-sync-${account.id}`);
            serverLogger.info(`Starting bank sync for account`, {
                accountId: account.id,
                accountName: account.name
            });
            try {
                serverLogger.debug('Calling runBankSync for account', {
                    accountId: account.id,
                    accountName: account.name
                });

                // Wrap runBankSync with timeout (60 seconds) to catch hung promises
                const bankCall = Promise.resolve(actual.runBankSync({ accountId: account.id }));
                bankCall.then(() => { lateBankSync = 'ok'; }, (err) => { lateBankSync = 'failed'; lateBankError = err; });
                const result = await withTimeout(bankCall, 60000, 'runBankSync', lateActualCalls);

                // Add a small delay to allow any background operations to complete
                // This works around a race condition in Actual API where runBankSync
                // can resolve before background sync operations fully complete
                await new Promise(resolve => setTimeout(resolve, 500));

                // The result carries transaction data and its shape depends on the
                // @actual-app/api version. Log only the two counts, the key names
                // and array lengths, never the result itself. (#391, #434)
                const counts = bankSyncCounts(result);
                serverLogger.debug('runBankSync result', {
                    accountId: account.id,
                    accountName: account.name,
                    added: counts.added,
                    updated: counts.updated,
                    keys: result && typeof result === 'object' ? Object.keys(result) : [],
                    lengths: describeResultLengths(result)
                });
                return { kind: 'synced', counts, late: false, sessionStuck, timer };
            } catch (bankSyncError) {
                // A timed-out runBankSync is still running in the one shared
                // session. Give it a phase timeout to finish before the next
                // account starts; if it does not, stop the loop. (#284)
                let failure = bankSyncError;
                if (bankSyncError instanceof PhaseTimeoutError) {
                    sessionStuck = !(await lateActualCalls.drain(phaseTimeoutMs));
                    // It finished during the drain and worked: the account
                    // is fine, so do not report it failed. (#284)
                    if (!sessionStuck && lateBankSync === 'ok') {
                        return { kind: 'synced', counts: null, late: true, sessionStuck, timer };
                    }
                    // It finished during the drain and failed: report and
                    // classify its real error (so a late "No new
                    // transactions" still gets the #98 rule below), not the
                    // timeout. (#284)
                    if (!sessionStuck && lateBankSync === 'failed' && lateBankError) {
                        failure = lateBankError;
                    }
                }
                // The raw text is read here to recognise a healthy outcome and
                // goes no further: every record, the history row and the
                // notification get the classified safe text. (#438)
                const rawMsg = failure?.message || failure?.toString() || String(failure) || 'Unknown error';
                // "No new transactions" is a healthy outcome, not a failure -
                // count it as a success so a quiet linked account isn't reported
                // as failed. (#98)
                if (rawMsg && /no new transactions|no transactions found|nothing to sync/i.test(rawMsg)) {
                    return { kind: 'quiet', sessionStuck, timer };
                }
                return { kind: 'failed', failure, failureInfo: classifyError(failure), sessionStuck, timer };
            }
        };

        const recordBankOutcome = (account, outcome) => {
            if (outcome.kind === 'synced' || outcome.kind === 'quiet') {
                accountsSucceeded++;
                succeededAccounts.push(account.name);
                succeededAccountIds.push(account.id);
            }
            if (outcome.kind === 'synced' && !outcome.late) {
                transactionsAdded += outcome.counts.added;
                transactionsUpdated += outcome.counts.updated;
                recordAccountResult(account, 'synced', outcome.counts);
                const accountDuration = outcome.timer();
                serverLogger.info('Bank sync completed for account', {
                    accountId: account.id,
                    durationMs: accountDuration
                });
            } else if (outcome.kind === 'synced') {
                recordAccountResult(account, 'synced'); // late: counts unknown
                outcome.timer();
                // Its result arrived after withTimeout gave up, so its
                // transaction counts are not known and add 0. (#391)
                serverLogger.info('Bank sync finished after its timeout; counted as succeeded, transaction counts unknown (0 added, 0 updated)', {
                    accountId: account.id,
                    accountName: account.name
                });
            } else if (outcome.kind === 'quiet') {
                recordAccountResult(account, 'synced', { added: 0, updated: 0 });
                outcome.timer();
                serverLogger.info('No new transactions for account', {
                    accountId: account.id,
                    accountName: account.name
                });
            } else {
                const { failure, failureInfo } = outcome;
                const errorMsg = failureInfo.safeMessage;
                // A batch outcome never called runBankSync: say which request failed.
                serverLogger.warn(outcome.viaBatch ? 'SimpleFIN batch sync failed for account' : 'runBankSync threw error', {
                    accountId: account.id,
                    accountName: account.name,
                    error: failureInfo
                });
                accountsFailed++;
                failedAccounts.push({
                    id: account.id,
                    name: account.name,
                    error: failureInfo.code ? `${errorMsg} (${failureInfo.code})` : errorMsg,
                    errorInfo: failureInfo
                });
                recordAccountResult(account, 'failed');
                outcome.timer();
                serverLogger.error('Error syncing bank for account', {
                    accountId: account.id,
                    accountName: account.name,
                    error: failureInfo
                });
                logOwnStack(serverLogger, failure);
            }
        };

        // Every syncable SimpleFIN account in one simplefin-batch-sync call
        // (#598, ADR 0003): SimpleFIN expects 24 requests a day or fewer, and
        // a batch gets 300 s inside @actual-app/api where one account gets 60 s.
        // The handler resolves one entry per account, also when the whole batch
        // fails (its TIMED_OUT and network errors arrive as entries); it
        // rejects only when it is missing, when its account query throws, or
        // when our guard fires. Returns { unavailable: true } when the handler
        // is missing, else { outcomes: Map(id -> outcome), sessionStuck }.
        const attemptSimpleFinBatch = async (batchAccounts) => {
            // An empty ids array makes the handler sync EVERY SimpleFIN account
            // in the budget, also those this run does not cover. Both callers
            // guarantee at least one id: the account loop calls this only on
            // reaching a SimpleFIN account, the retry only with batchRetry
            // non-empty. Those call sites are the guard (mutation
            // 598-empty-batch-sent); a second check here could not be tested.
            const ids = batchAccounts.map(a => a.id);
            if (typeof actualLib?.send !== 'function') return { unavailable: true };
            // startTimer returns a no-op when logging.performance is off (the
            // default), so keep a clock of our own for elapsedMs.
            const startedAt = Date.now();
            const timer = serverLogger.startTimer('simplefin-batch-sync');
            serverLogger.info('Starting SimpleFIN batch sync', { batchAccounts: ids.length });
            let settled = null; // { ok, value | error } once the call settles (#284)
            let response;
            let rejection = null;
            let lateResponse = false;
            let batchStuck = false;
            try {
                const batchCall = Promise.resolve().then(() => actualLib.send('simplefin-batch-sync', { ids }));
                batchCall.then((value) => { settled = { ok: true, value }; }, (error) => { settled = { ok: false, error }; });
                response = await withTimeout(batchCall, SIMPLEFIN_BATCH_TIMEOUT_MS, 'simplefinBatchSync', lateActualCalls);
            } catch (batchError) {
                if (isMissingHandlerError(batchError)) return { unavailable: true };
                rejection = batchError;
                if (batchError instanceof PhaseTimeoutError) {
                    // Still running in the shared session: give it a phase
                    // timeout, as a single bank sync gets (#284).
                    const drained = await lateActualCalls.drain(phaseTimeoutMs);
                    batchStuck = !drained;
                    if (drained && settled?.ok) {
                        rejection = null;
                        response = settled.value;
                        lateResponse = true;
                    } else if (drained && settled) {
                        rejection = settled.error;
                    }
                }
            }
            const timed = timer();
            const elapsedMs = Number.isFinite(timed) ? timed : Date.now() - startedAt;
            const mapped = rejection
                ? new Map(ids.map(id => [id, failedOutcome(rejection)]))
                : mapBatchResults(batchAccounts, response, { late: lateResponse });
            const outcomes = new Map();
            for (const [id, outcome] of mapped) {
                outcomes.set(id, { ...outcome, viaBatch: true, sessionStuck: batchStuck, timer: () => elapsedMs });
            }
            serverLogger.info('SimpleFIN batch sync finished', {
                batchAccounts: ids.length,
                batchFailed: [...outcomes.values()].filter(o => o.kind === 'failed').length,
                elapsedMs
            });
            return { outcomes, sessionStuck: batchStuck };
        };

        // A TIMED_OUT failure comes from the provider's 60 s limit inside
        // @actual-app/api (not this file's withTimeout), so raising our own
        // limit cannot help; one retry after the other accounts can. Never
        // retried: any other code, and anything once the session is stuck. (#577)
        const isRetryableTimeout = (outcome) =>
            syncConfig.retryTimedOutAccounts && outcome.kind === 'failed' && !outcome.sessionStuck &&
            outcome.failureInfo.code === 'TIMED_OUT';

        const recordSkippedAccount = (skipped) => {
            accountsFailed++;
            failedAccounts.push({
                id: skipped.id,
                name: skipped.name,
                error: 'Skipped: an earlier bank sync is still running in the session',
                errorInfo: { category: 'timeout', safeMessage: 'Skipped: an earlier bank sync is still running in the session' }
            });
            recordAccountResult(skipped, 'failed');
        };

        let sessionStuckAfterLoop = false;
        const timedOut = []; // [account, first outcome] held back for the retry (#577)
        // SimpleFIN outcomes from the batch, recorded below in account order (#598)
        let batchOutcomes = new Map();
        if (accounts && accounts.length > 0) {
            const simpleFinAccounts = syncConfig.batchSimpleFin
                ? accounts.filter(a => a.account_sync_source === 'simpleFin')
                : [];
            const batchIds = new Set(simpleFinAccounts.map(a => a.id));
            let batchSent = false;
            for (const [accountIndex, account] of accounts.entries()) {
                // The batch runs when the loop reaches the first SimpleFIN
                // account, so accounts before it sync exactly as they did
                // before #598, even if the batch then gets stuck.
                if (!batchSent && batchIds.has(account.id)) {
                    batchSent = true;
                    const batch = await attemptSimpleFinBatch(simpleFinAccounts);
                    if (batch.unavailable) {
                        serverLogger.warn('SimpleFIN batch sync unavailable; using one request per account', {
                            batchAccounts: simpleFinAccounts.length
                        });
                    } else {
                        batchOutcomes = batch.outcomes;
                    }
                    if (batch.sessionStuck) {
                        // The batch never settled: record its accounts as failed
                        // and skip every later account, retry and the final
                        // sync (#284).
                        let skippedCount = 0;
                        for (const rest of accounts.slice(accountIndex)) {
                            accountsProcessed++;
                            if (batchOutcomes.has(rest.id)) {
                                recordBankOutcome(rest, batchOutcomes.get(rest.id));
                            } else {
                                recordSkippedAccount(rest);
                                skippedCount++;
                            }
                        }
                        serverLogger.error('A timed-out SimpleFIN batch sync is still running; skipped the other accounts', {
                            skipped: skippedCount
                        });
                        sessionStuckAfterLoop = true;
                        break;
                    }
                }
                accountsProcessed++;
                const outcome = batchOutcomes.get(account.id) || await attemptBankSync(account);
                if (isRetryableTimeout(outcome)) {
                    timedOut.push([account, outcome]);
                    serverLogger.info('Bank sync timed out; it will be retried once at the end of the run', {
                        accountId: account.id,
                        accountName: account.name
                    });
                    continue;
                }
                recordBankOutcome(account, outcome);
                if (outcome.sessionStuck) {
                    for (const skipped of accounts.slice(accountIndex + 1)) {
                        accountsProcessed++;
                        // A SimpleFIN account already has its batch result (#598).
                        if (batchOutcomes.has(skipped.id)) recordBankOutcome(skipped, batchOutcomes.get(skipped.id));
                        else recordSkippedAccount(skipped);
                    }
                    serverLogger.error('A timed-out bank sync is still running; skipped the remaining accounts', {
                        skipped: accounts.slice(accountIndex + 1).filter(a => !batchOutcomes.has(a.id)).length
                    });
                    sessionStuckAfterLoop = true;
                    break;
                }
            }
            // The one retry (#577). After a stuck session nothing is retried,
            // and each held-back account keeps its first failure.
            if (sessionStuckAfterLoop && timedOut.length > 0) {
                serverLogger.warn('Skipped the timed-out bank sync retries: a bank sync is still running in the session', {
                    skipped: timedOut.length
                });
            }
            // Timed-out SimpleFIN accounts are retried together, in one batched
            // call of only their ids (#598): one extra request at most.
            const batchRetry = timedOut.filter(([account]) => batchOutcomes.has(account.id));
            if (batchRetry.length > 0 && sessionStuckAfterLoop) {
                for (const [account, firstOutcome] of batchRetry) recordBankOutcome(account, firstOutcome);
            } else if (batchRetry.length > 0) {
                serverLogger.info('Retrying timed-out SimpleFIN accounts in one batched request', { batchAccounts: batchRetry.length });
                const retry = await attemptSimpleFinBatch(batchRetry.map(([account]) => account));
                for (const [account, firstOutcome] of batchRetry) {
                    const retried = retry.unavailable ? firstOutcome : retry.outcomes.get(account.id);
                    if (retried.kind !== 'failed') {
                        serverLogger.info('Bank sync succeeded on retry', { accountId: account.id, accountName: account.name });
                    } else if (retried.failureInfo.code === 'TIMED_OUT') {
                        serverLogger.info('Bank sync timed out again on retry', { accountId: account.id, accountName: account.name });
                    } else {
                        serverLogger.info('Bank sync failed on retry', { accountId: account.id, accountName: account.name });
                    }
                    recordBankOutcome(account, retried);
                }
                if (retry.sessionStuck) {
                    serverLogger.error('A retried SimpleFIN batch sync is still running; skipped the remaining retries');
                    sessionStuckAfterLoop = true;
                }
            }
            for (const [account, firstOutcome] of timedOut.filter(([account]) => !batchOutcomes.has(account.id))) {
                if (sessionStuckAfterLoop) {
                    recordBankOutcome(account, firstOutcome);
                    continue;
                }
                serverLogger.info('Retrying timed-out bank sync for account', {
                    accountId: account.id,
                    accountName: account.name
                });
                const outcome = await attemptBankSync(account);
                if (outcome.kind === 'failed') {
                    serverLogger.info(outcome.failureInfo.code === 'TIMED_OUT'
                        ? 'Bank sync timed out again on retry'
                        : 'Bank sync failed on retry', { accountId: account.id, accountName: account.name });
                } else {
                    serverLogger.info('Bank sync succeeded on retry', { accountId: account.id, accountName: account.name });
                }
                recordBankOutcome(account, outcome);
                if (outcome.sessionStuck) {
                    serverLogger.error('A retried bank sync is still running; skipped the remaining retries');
                    sessionStuckAfterLoop = true;
                }
            }
        } else {
            serverLogger.warn('No accounts found to sync');
        }

        // A bank sync still running in the session is not given a second
        // explicit sync or the alert reads. The finally block's drain and
        // api.shutdown() (which syncs, then closes the budget) can still run
        // while it is in flight: that overlap is pre-existing and remains. (#284)
        if (sessionStuckAfterLoop) {
            serverLogger.warn('Skipping the final file sync and schedule alerts: a timed-out bank sync is still running');
        } else {
            serverLogger.info('Starting final file sync');
            try {
                await api.sync();
                serverLogger.info('Final file sync completed');
            } catch (syncError) {
                throw enhanceActualApiError(syncError, {
                    phase: 'sync',
                    serverUrl: url,
                    syncId,
                    isEncrypted: isEncrypted
                }, serverLogger);
            }

            // Missing-payment alerts (#258): evaluated once per sync, after the
            // final file sync so schedules and transactions are current. Only the
            // read side (getSchedules/queries/evaluate) runs here, while the
            // Actual session is still open; the write side (render/send/record)
            // is run after this try/catch/finally block, once the session is
            // closed and the sync's own durationMs is already recorded (#295
            // review, M3 - see the call site after this function's `finally`).
            // This is best-effort throughout: any failure is logged and never
            // changes the sync's own result (syncStatus, syncHistory.recordSync).
            // The step itself lives in ./lib/scheduleAlertsStep so it can be
            // exercised directly in scheduleAlertsSync.test.js.
            const paymentOutcome = {};
            scheduleAlertsEvaluated = await maybeRunScheduleAlerts(server, {
                api,
                serverName: name,
                timezone: resolveTimezone(config),
                logger: serverLogger,
                syncHistory,
                outcome: paymentOutcome
            });
            // Payment snapshot for the dashboard (#260): synchronous, best-effort,
            // never changes the sync result (see persistPaymentSnapshot).
            persistPaymentSnapshot(server, scheduleAlertsEvaluated, {
                syncHistory,
                serverName: name,
                outcome: paymentOutcome,
                logger: serverLogger
            });
        }

        // Calculate sync duration and log performance
        let durationMs = endTimer({ 
            accountsProcessed: accountsSucceeded,
            accountsFailed 
        });
        
        // Fallback to manual calculation if performance tracking is disabled
        if (durationMs === undefined || isNaN(durationMs)) {
            durationMs = Date.now() - syncStartTime;
        }
        
        // Determine sync status based on account results
        const syncStatus = accountsFailed > 0 && accountsSucceeded === 0 ? 'failure' : 
                          accountsFailed > 0 ? 'partial' : 'success';
        syncOutcome = syncStatus;
        const errorMessage = accountsFailed > 0 ? 
            `${accountsFailed} account(s) failed to sync: ${failedAccounts.map(a => a.error).join('; ')}` : 
            null;
        const errorCode = null; // No error code in success/partial case
        
        // Log detailed sync results
        serverLogger.info('Sync completed', {
            status: syncStatus,
            accountsProcessed,
            accountsSucceeded,
            accountsFailed,
            transactionsAdded,
            transactionsUpdated,
            succeededAccounts: succeededAccounts.length > 0 ? succeededAccounts : undefined,
            succeededAccountIds: succeededAccountIds.length > 0 ? succeededAccountIds : undefined,
            failedAccounts: failedAccounts.length > 0 ? failedAccountsForLog(failedAccounts) : undefined,
            encrypted: isEncrypted,
            durationMs
        });
        
        // Update health check with sync status
        // Note: Partial failures are treated as success for overall health, but error details are preserved
        if (healthCheck) {
            healthCheck.updateSyncStatus({ 
                status: syncStatus === 'partial' ? 'success' : syncStatus, 
                serverName: name,
                error: syncStatus === 'partial' ? `Partial sync: ${errorMessage}` : errorMessage
            });
        }
        
        // Cancel any pending auto-retry on successful sync (success or partial)
        if (syncStatus !== 'failure') {
            cancelPendingRetry(name);
        }
        
        // The previous run's failed accounts for notifyOnPartial (#578), read
        // before this run is recorded. It never throws; null means unknown.
        const previousRun = syncHistory?.getPreviousRunFailures ? syncHistory.getPreviousRunFailures(name) : null;

        // Record sync in history
        if (syncHistory) {
            syncHistory.recordSync({
                serverName: name,
                status: syncStatus,
                durationMs,
                accountsProcessed,
                accountsSucceeded,
                accountsFailed,
                accountsSkipped: skippedAccounts.length,
                transactionsAdded,
                transactionsUpdated,
                accountResults: buildAccountResults(),
                errorMessage,
                correlationId
            });
        }

        // Record metrics in Prometheus
        // Note: Partial status recorded as success but with accountsFailed count for monitoring
        if (prometheusService) {
            prometheusService.recordSync({
                server: name,
                status: syncStatus === 'partial' ? 'success' : syncStatus,
                duration: durationMs,
                accountsProcessed: accountsSucceeded,
                accountsFailed: accountsFailed
            });
        }
        
        // Record sync result for notification tracking
        // Note: Partial failures treated as success to avoid alert fatigue, but tracked separately
        if (notificationService) {
            const isSuccess = syncStatus !== 'failure';
            notificationService.recordSyncResult(name, isSuccess, correlationId);
            if (syncStatus === 'partial') {
                serverLogger.warn('Partial sync completed with some account failures', {
                    serverName: name,
                    succeededCount: accountsSucceeded,
                    failedCount: accountsFailed,
                    failedAccounts: failedAccountsForLog(failedAccounts)
                });
            }
            
            // Send unified sync notification to all channels
            try {
                await notificationService.notifySync({
                    status: syncStatus,
                    serverName: name,
                    duration: durationMs,
                    accountsProcessed: accountsSucceeded,
                    accountsFailed: accountsFailed,
                    succeededAccounts: succeededAccounts,
                    failedAccounts: failedAccounts,
                    skippedAccounts: skippedAccounts,
                    accountResults: buildAccountResults(),
                    transactionsAdded,
                    transactionsUpdated,
                    error: errorMessage,
                    errorCode: errorCode,
                    correlationId,
                    context: {},
                    bypassThresholds: false,
                    previousRun
                });
            } catch (notifyError) {
                logger.error('Failed to send sync notification', { 
                    error: classifyError(notifyError),
                    correlationId
                });
            }
        }
        
    } catch (error) {
        syncOutcome = 'failure';
        let durationMs = endTimer({ error: classifyError(error) });
        
        // Fallback to manual calculation if performance tracking is disabled
        if (durationMs === undefined || isNaN(durationMs)) {
            durationMs = Date.now() - syncStartTime;
        }
        
        // Normalize error information (#438): the classifier is the only source
        // of error text for the record, the history row and the notification.
        // Upstream text is never echoed; our own text comes from errors marked
        // with markOwnError.
        const errorInfo = classifyError(error);
        let errorMessage = errorInfo.safeMessage;
        let errorCode = errorInfo.code || 'UNKNOWN';
        let errorRecord = errorInfo;

        // "No budget file is open" is opaque and usually a server/client version
        // mismatch: explain it and set a stable errorCode using the versions
        // captured at connect (#155). Applies wherever the error was thrown
        // (e.g. the bare aqlQuery), not just the enhanceActualApiError paths.
        // The explanation is our own text.
        const rawMessage = typeof error?.message === 'string' ? error.message : '';
        if (rawMessage.includes('No budget file is open')) {
            const explained = explainBudgetNotOpen({ serverVersion, clientVersion, verdict: versionVerdict });
            errorMessage = explained.message;
            errorCode = explained.errorCode;
            errorRecord = { ...errorInfo, code: explained.errorCode, safeMessage: explained.message };
        }

        serverLogger.error(`Error syncing bank for server`, {
            error: errorRecord,
            accountsProcessed,
            accountsSucceeded,
            accountsFailed,
            encrypted: isEncrypted,
            phase: accountsProcessed === 0 ? 'initialization' : accountsSucceeded > 0 ? 'final-sync' : 'bank-sync'
        });
        logOwnStack(serverLogger, error);
        
        // Update health check with failed sync
        if (healthCheck) {
            healthCheck.updateSyncStatus({ 
                status: 'failure', 
                serverName: name, 
                error: errorMessage 
            });
        }
        
        // Record failed sync in history
        if (syncHistory) {
            syncHistory.recordSync({
                serverName: name,
                status: 'failure',
                durationMs,
                accountsProcessed,
                accountsSucceeded,
                accountsFailed,
                accountsSkipped: skippedAccounts.length,
                transactionsAdded,
                transactionsUpdated,
                accountResults: buildAccountResults(),
                errorMessage: errorMessage,
                errorCode: errorCode,
                correlationId
            });
        }
        
        // Record metrics in Prometheus
        if (prometheusService) {
            prometheusService.recordSync({
                server: name,
                status: 'error',
                duration: durationMs,
                accountsProcessed: accountsSucceeded,
                accountsFailed: accountsFailed,
                errorCode: errorCode
            });
        }
        
        // Record failed sync result and send unified notification to all channels
        if (notificationService) {
            notificationService.recordSyncResult(name, false, correlationId);
            
            try {
                await notificationService.notifySync({
                    status: 'failure',
                    serverName: name,
                    duration: durationMs,
                    accountsProcessed: accountsSucceeded,
                    accountsFailed: accountsFailed,
                    succeededAccounts: succeededAccounts,
                    failedAccounts: failedAccounts,
                    skippedAccounts: skippedAccounts,
                    accountResults: buildAccountResults(),
                    transactionsAdded,
                    transactionsUpdated,
                    error: errorMessage,
                    errorCode: errorCode,
                    correlationId,
                    context: {
                        accountsProcessed,
                        accountsSucceeded,
                        accountsFailed,
                        durationMs
                    },
                    bypassThresholds: false
                });
            } catch (notifyError) {
                logger.error('Failed to send sync notification', {
                    error: classifyError(notifyError),
                    originalError: errorRecord,
                    correlationId
                });
            }
        }
    } finally {
        if (sessionOpened) {
            // Wait for this sync's timed-out calls BEFORE shutdown: a late
            // download that lands after shutdown would leave its budget open
            // for the next server's sync. (#272)
            if (lateActualCalls.size > 0 && !(await lateActualCalls.drain(phaseTimeoutMs))) {
                serverLogger.error('Actual API calls still running after their timeout; the next sync will wait for them', {
                    pending: lateActualCalls.size
                });
            }
            try {
                serverLogger.debug('Shutting down Actual API connection');
                await api.shutdown();
                serverLogger.debug('Shutdown complete');
            } catch (shutdownError) {
                serverLogger.error('Error during shutdown', {
                    error: classifyError(shutdownError)
                });
            }
            // The catch above swallows shutdown errors, so this always runs.
            if (restoreConsole) restoreConsole();
        }
    }

    // #295 review, M3: the schedule-alerts write phase runs here, after the
    // Actual session is closed and after the sync's own durationMs/history
    // are already recorded above, so a slow or dead notification channel
    // cannot inflate this sync's duration or hold the session open. It is
    // still bounded (DELIVER_BUDGET_MS, inside maybeDeliverScheduleAlerts)
    // so it cannot block the next server queued behind this one (#265)
    // indefinitely either. The budget only stops NEW sends; an in-flight
    // email send is bounded by the transport's connection/greeting/socket
    // timeouts (15s/15s/30s, notificationService.initializeEmailTransporter,
    // #297 F5) and a webhook by its 15s request timeout.
    await maybeDeliverScheduleAlerts(scheduleAlertsEvaluated, {
        syncHistory,
        notificationService,
        logger: serverLogger
    });

    return { status: syncOutcome };
}

async function syncAllBanks() {
    for (const server of servers) {
        await syncBank(server);
    }
}

// Check for the force run argument and optional server filter
async function run() {
    const forceRun = process.argv.includes('--force-run');
    const serverFlag = process.argv.indexOf('--server');
    const serverName = serverFlag !== -1 ? process.argv[serverFlag + 1] : null;

    if (forceRun) {
        if (serverName) {
            // Sync specific server only
            const server = servers.find(s => s.name === serverName);
            if (!server) {
                logger.error('Server not found', { 
                    requestedServer: serverName,
                    availableServers: servers.map(s => s.name)
                });
                process.exit(1);
            }
            logger.info('Force running bank sync for specific server', { 
                forceRun: true, 
                server: serverName 
            });
            await syncBank(server);
            logger.info('Forced bank sync complete for server', { server: serverName });
        } else {
            // Sync all servers
            logger.info('Force running bank sync for all servers', { forceRun: true });
            await syncAllBanks();
            logger.info('Forced bank sync complete');
        }
    } else {
        // Group servers by their effective schedule
        const scheduleGroups = new Map();
        for (const server of servers) {
            const syncConfig = getSyncConfig(server);
            const scheduleStr = syncConfig.schedule;
            if (!scheduleGroups.has(scheduleStr)) {
                scheduleGroups.set(scheduleStr, []);
            }
            scheduleGroups.get(scheduleStr).push(server);
        }

        
        // Create one job per unique schedule
        const scheduledJobs = [];
        for (const [scheduleStr, serversWithSchedule] of scheduleGroups) {
            logger.info('Scheduling sync job', { 
                schedule: scheduleStr, 
                servers: serversWithSchedule.map(s => s.name) 
            });
            
            const job = schedule.scheduleJob({ rule: scheduleStr, tz: resolveTimezone(config) }, () => withCorrelation(async () => {
                logger.info('Scheduled sync starting', { 
                    schedule: scheduleStr,
                    servers: serversWithSchedule.map(s => s.name)
                });
                for (const server of serversWithSchedule) {
                    // Failure handling and the retry live in autoRetry.runAutomated (#273).
                    await autoRetry.runAutomated(server);
                }
                logger.info('Scheduled sync completed', { schedule: scheduleStr });
            }));
            
            scheduledJobs.push({ schedule: scheduleStr, job, servers: serversWithSchedule });
        }
        
        // Update the reference for health check service by clearing and repopulating
        // (this maintains the same array reference that getCronSchedules closure captured)
        scheduledJobsRef.length = 0; // Clear the array
        scheduledJobsRef.push(...scheduledJobs); // Add all scheduled jobs

        const now = moment().tz(resolveTimezone(config));
        logger.info('Sync service initialized', {
            timezone: resolveTimezone(config),
            currentTime: now.format(),
            scheduleCount: scheduledJobs.length,
            schedules: scheduledJobs.map(sj => ({
                schedule: sj.schedule,
                servers: sj.servers.map(s => s.name),
                nextInvocation: sj.job.nextInvocation()?.toString()
            }))
        });

        logger.info('Service started - periodic bank sync scheduled', { 
            forceRun: false
        });
        
        // Start health check service (must be after scheduledJobsRef is populated)
        healthCheck.start().catch((error) => {
            logger.error('Failed to start health check service', { error: classifyError(error) });
        });
        
        // Start Telegram bot if enabled
        if (telegramBot) {
            try {
                telegramBot.start();
                logger.info('Telegram bot started and polling for commands');
            } catch (error) {
                logger.error('Failed to start Telegram bot', { error: classifyError(error) });
            }
        }
        
        // Send startup notification to all configured channels
        if (notificationService) {
            try {
                const serverNames = servers.map(s => s.name).join(', ');
                const scheduleInfo = scheduledJobs.map(sj => 
                    `  • ${sj.servers.map(s => s.name).join(', ')}\n    ${cronstrue.toString(sj.schedule)} (${sj.schedule})`
                ).join('\n');
                const nextSync = scheduledJobs[0]?.job.nextInvocation();
                // node-schedule hands back a CronDate whose toLocaleString ignores its
                // options, so convert to a real Date first (#266).
                const nextSyncStr = nextSync ? (nextSync.toDate ? nextSync.toDate() : nextSync).toLocaleString('en-US', { 
                    timeZone: resolveTimezone(config),
                    dateStyle: 'short',
                    timeStyle: 'short'
                }) : 'N/A';
                
                // Send unified startup notification to all channels
                const startupResult = await notificationService.sendStartupNotification({
                    version: VERSION,
                    serverNames,
                    schedules: scheduleInfo,
                    nextSync: nextSyncStr
                });

                // Only claim it was sent if it was (#171). sendStartupNotification
                // reports channels_muted / all_channels_failed / no_channels_delivered,
                // and logging success over any of those is exactly the dishonest log
                // line that fix set out to remove.
                if (startupResult?.sent) {
                    logger.info('Startup notifications sent to all channels');
                } else {
                    logger.debug('Startup notification not sent', { reason: startupResult?.reason });
                }
                
            } catch (error) {
                logger.error('Failed to send startup notification', { error: classifyError(error) });
            }
        }
    }
}

// Graceful shutdown (#273). A sync in flight holds the process-wide Actual
// session; exiting under it leaves a half-written budget in dataDir. The gate
// refuses new syncs, then we wait for the running one, but only for
// SHUTDOWN_WAIT_MS: a hung sync must not make the container ignore SIGTERM.
//
// Default 8000 ms, overridable with the SHUTDOWN_WAIT_MS env var (see
// resolveShutdownWaitMs). A sync cut at the deadline is not "finished
// cleanly": the fallback closes the session under it, so an operator with a
// longer stop_grace_period should raise the wait to match.
const SHUTDOWN_WAIT_MS = resolveShutdownWaitMs();
let shuttingDown = false;

async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down gracefully...`);
    try {
        logger.info('Cancelling all pending auto-retries');
        autoRetry.cancelAll();

        if (telegramBot) {
            telegramBot.stop();
        }

        // Refuse syncs that would start after the signal (a serial cron loop,
        // a dashboard request) and stop the cron jobs from firing new ones.
        shutdownGate.close();
        scheduledJobsRef.forEach(sj => { try { sj.job.cancel(); } catch (e) { /* already gone */ } });

        if (syncQueue.running() || syncQueue.size() > 0) {
            logger.info('Waiting for the running sync to finish', { timeoutMs: SHUTDOWN_WAIT_MS });
            const finished = await shutdownGate.drain(SHUTDOWN_WAIT_MS);
            if (!finished) {
                logger.warn('Sync still running after the shutdown wait; closing the Actual session');
                try { await actual.shutdown(); } catch (shutdownError) {
                    logger.error('Error closing the Actual session', { error: classifyError(shutdownError) });
                }
            }
        }

        await healthCheck.stop();
        syncHistory.close();
        process.exit(0);
    } catch (error) {
        logger.error('Error during shutdown', { error: classifyError(error) });
        process.exit(1);
    }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Uncaught exception, unhandled rejection and warning handlers are installed
// first in index.js (crashHandlers, #439); they only need the logger from here.

run().catch((error) => {
    logger.error('Fatal error during service initialization', { error: classifyError(error) });
    logOwnStack(logger, error);
    process.exit(1);
});




