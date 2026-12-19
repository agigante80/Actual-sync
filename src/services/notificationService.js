/**
 * Notification Service
 * 
 * Handles error notifications via email and webhooks (Slack, Discord, Telegram)
 * with rate limiting and configurable thresholds.
 */

const nodemailer = require('nodemailer');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const { createLogger } = require('../lib/logger');
const { MessageFormatter } = require('../lib/messageFormatter');
const {
  truncateCodePoints,
  truncateWithEllipsis,
  DISCORD_CONTENT_MAX,
  SLACK_TEXT_MAX,
  TELEGRAM_TEXT_MAX
} = require('../lib/channelEscape');

// Public icon + name used to brand notifications. Recipient services (Slack/
// Discord/ntfy) fetch the icon, so it must be a public URL — not the dashboard's
// local /icon.png copy (which is not reachable from those services). (#114)
const BRAND_NAME = 'Actual-sync';
const LOGO_URL = 'https://raw.githubusercontent.com/agigante80/Actual-sync/main/unraid/actual-sync-icon.png';

/** True when two id lists hold the same ids, ignoring order and repeats (#578). */
function sameIdSet(a, b) {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every(id => right.has(id));
}

class NotificationService {
  /**
   * Create a NotificationService instance
   * @param {Object} config - Notification configuration
   * @param {Object} config.email - Email configuration
   * @param {boolean} config.email.enabled - Enable email notifications
   * @param {string} config.email.host - SMTP host
   * @param {number} config.email.port - SMTP port
   * @param {boolean} config.email.secure - Use TLS
   * @param {Object} config.email.auth - SMTP authentication
   * @param {string} config.email.from - From address
   * @param {string[]} config.email.to - Recipient addresses
   * @param {Object} config.webhooks - Webhook configuration
   * @param {Object[]} config.webhooks.slack - Slack webhooks
   * @param {Object[]} config.webhooks.discord - Discord webhooks

   * @param {Object} config.thresholds - Notification thresholds
   * @param {number} config.thresholds.consecutiveFailures - Failures before notification
   * @param {number} config.thresholds.failureRate - Failure rate (0-1) over period
   * @param {number} config.thresholds.ratePeriodMinutes - Period for rate calculation
   * @param {Object} config.rateLimit - Rate limiting
   * @param {number} config.rateLimit.minIntervalMinutes - Min time between notifications
   * @param {number} config.rateLimit.maxPerHour - Max notifications per hour
   * @param {Object} loggerConfig - Logger configuration
   * @param {Object} options - Constructor-only options, never persisted to config
   * @param {string} [options.telegramApiBaseUrl] - Telegram API base URL (default
   *   https://api.telegram.org). Not a config key: it exists purely as a test seam
   *   so tests can point Telegram calls at a local fake-channel server. (#257)
   */
  constructor(config = {}, loggerConfig = {}, options = {}) {
    // Branding (project name + logo on Slack/Discord/ntfy) is on by default but
    // can be turned off with `notifications.branding: false` — e.g. to keep a
    // Slack/Discord webhook's own configured app identity, or to stop ntfy from
    // fetching the project icon from GitHub on an air-gapped network. (#114)
    const brandingEnabled = config.branding !== false;
    this.config = {
      branding: brandingEnabled,
      // Global fallback for the per-channel notifyOnSuccess gate (#169). Kept at
      // 'always' so an existing config that sets nothing keeps its old behavior.
      notifyOnSuccess: config.notifyOnSuccess,
      // Global fallback for notifyOnPartial (#578); unset resolves to 'always'.
      notifyOnPartial: config.notifyOnPartial,
      email: {
        enabled: false,
        host: 'smtp.gmail.com',
        port: 587,
        secure: false,
        auth: {
          user: '',
          pass: ''
        },
        from: '',
        to: [],
        ...config.email
      },
      telegram: {
        enabled: false,
        botToken: '',
        chatId: '',
        ...config.telegram
      },
      webhooks: {
        slack: [],
        discord: [],
        telegram: [],
        generic: [],
        ...config.webhooks
      },
      ntfy: {
        enabled: false,
        url: '',
        token: '',
        priorityOnFailure: 'high',
        priorityOnSuccess: 'default',
        tags: [],
        icon: brandingEnabled ? LOGO_URL : '',
        ...config.ntfy
      },
      thresholds: {
        consecutiveFailures: 3,
        failureRate: 0.5,
        ratePeriodMinutes: 60,
        ...config.thresholds
      },
      rateLimit: {
        minIntervalMinutes: 15,
        maxPerHour: 4,
        ...config.rateLimit
      }
    };

    // A `parent` logger makes this a child of the main logger, so it shares the
    // main level, format, sinks and redaction (#440).
    this.logger = loggerConfig.parent
      ? loggerConfig.parent.child({ component: 'NotificationService' })
      : createLogger({ component: 'NotificationService', ...loggerConfig });

    // Test seam only (#257): never read from config, so a fake-channel server
    // can be swapped in without a config key someone could point at production.
    this.telegramApiBaseUrl = options.telegramApiBaseUrl || 'https://api.telegram.org';

    // Track notification state (per-server)
    this.lastNotificationTime = {}; // Per-server timestamps
    this.notificationHistory = {}; // Per-server notification arrays
    this.consecutiveFailures = {};
    this.recentSyncs = {};
    // Per server, the status of the last sync notification that reached someone
    // (#578). In memory only: after a restart notifyOnPartial falls back to the
    // history comparison alone.
    this.lastDeliveredStatus = {};

    // Initialize email transporter if enabled
    this.emailTransporter = null;
    if (this.config.email.enabled) {
      this.initializeEmailTransporter();
    }

    // `never` mutes failures too, and before #169 the key gated nothing at all —
    // so a config carrying it from an older version silently stops alerting on
    // upgrade. Say so at startup rather than letting failures vanish quietly.
    const muted = this.mutedChannels();
    if (muted.length > 0) {
      this.logger.warn('Channels muted by notifyOnSuccess: "never" — these will NOT notify on failures either', {
        channels: muted
      });
    }
  }

  /**
   * Summarise what a dispatch round actually achieved (#171).
   *
   * The per-channel senders swallow their own transport errors and report the
   * outcome in three different shapes — an object-or-null (email, ntfy), an array
   * of `{ name, success }` (the webhook arrays), or a boolean (telegram) — so the
   * caller has to normalise them before it can honestly claim anything.
   *
   * @param {Object} results - The per-channel results collected during dispatch
   * @returns {{attempted: number, delivered: number, failedChannels: string[]}}
   */
  _deliveryOutcome(results) {
    let attempted = 0;
    let delivered = 0;
    const failedChannels = [];

    // Careful: a failed email/ntfy send resolves to a TRUTHY `{ success: false }`
    // object, so truthiness alone reads a failure as a delivery. Only null/undefined
    // means "not attempted".
    const single = (name, value) => {
      if (value === null || value === undefined) return; // not attempted
      attempted += 1;
      const ok = typeof value === 'object' ? value.success !== false : Boolean(value);
      if (ok) delivered += 1;
      else failedChannels.push(name);
    };

    single('email', results.email);
    single('ntfy', results.ntfy);
    single('telegram', results.telegram);

    for (const channel of ['slack', 'discord', 'generic']) {
      for (const entry of results[channel] || []) {
        attempted += 1;
        if (entry.success) delivered += 1;
        else failedChannels.push(`${channel}[${entry.name || 'unnamed'}]`);
      }
    }

    return { attempted, delivered, failedChannels };
  }

  /**
   * How many channels the operator has switched on, regardless of whether they
   * are muted or currently working. Used to tell "nothing configured" (fine)
   * apart from "configured but delivered nothing" (worth a warning).
   *
   * @returns {number}
   */
  enabledChannelCount(allow = () => true) {
    let count = 0;
    if (this.config.email?.enabled && allow('email')) count += 1;
    if (this.config.ntfy?.enabled && allow('ntfy')) count += 1;
    if ((this.config.telegram?.enabled || this.config.webhooks?.telegram?.length > 0)
        && allow('telegram')) count += 1;
    for (const channel of ['slack', 'discord', 'generic']) {
      count += (this.config.webhooks?.[channel] || [])
        .filter(w => w.enabled !== false && allow(channel, w)).length;
    }
    return count;
  }

  /**
   * List enabled channels whose resolved notifyOnSuccess is 'never' (#169).
   *
   * Only reports channels that are otherwise live — a disabled channel is already
   * silent for an obvious reason and does not need a warning.
   *
   * @returns {string[]} Channel identifiers, e.g. ['email', 'webhooks.slack[ops]']
   */
  mutedChannels() {
    const muted = [];
    const isMuted = (channel, entry) => !this.shouldNotifyChannel(channel, 'failure', entry);

    if (this.config.email.enabled && isMuted('email')) muted.push('email');
    if (this.config.ntfy?.enabled && isMuted('ntfy')) muted.push('ntfy');
    if ((this.config.telegram?.enabled || this.config.webhooks?.telegram?.length > 0)
        && isMuted('telegram')) muted.push('telegram');

    for (const channel of ['slack', 'discord', 'generic']) {
      const entries = this.config.webhooks?.[channel] || [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.enabled === false) continue;
        // Label only, never the URL: the secret lives in the path (#431).
        if (isMuted(channel, entry)) muted.push(`webhooks.${channel}[${entry.name || `${channel}#${i}`}]`);
      }
    }

    return muted;
  }

  /**
   * Initialize nodemailer transporter
   */
  initializeEmailTransporter() {
    try {
      this.emailTransporter = nodemailer.createTransport({
        host: this.config.email.host,
        port: this.config.email.port,
        secure: this.config.email.secure,
        auth: this.config.email.auth,
        // #297 F5: nodemailer's defaults (2 min connection, 10 min socket) let a dead
        // SMTP host hold the sync queue long after the delivery deadline passed.
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 30000
      });

      this.logger.info('Email transporter initialized', {
        host: this.config.email.host,
        port: this.config.email.port
      });
    } catch (error) {
      this.logger.error('Failed to initialize email transporter', {
        error: error.message
      });
    }
  }

  /**
   * Record a sync result for threshold tracking
   * @param {string} serverName - Server name
   * @param {boolean} success - Whether sync succeeded
   * @param {string} correlationId - Correlation ID
   */
  recordSyncResult(serverName, success, correlationId = null) {
    const timestamp = Date.now();

    // Initialize tracking for this server if needed
    if (!this.recentSyncs[serverName]) {
      this.recentSyncs[serverName] = [];
    }
    if (!this.consecutiveFailures[serverName]) {
      this.consecutiveFailures[serverName] = 0;
    }

    // Add to recent syncs
    this.recentSyncs[serverName].push({
      timestamp,
      success,
      correlationId
    });

    // Clean old syncs outside rate period
    const cutoff = timestamp - (this.config.thresholds.ratePeriodMinutes * 60 * 1000);
    this.recentSyncs[serverName] = this.recentSyncs[serverName].filter(
      sync => sync.timestamp > cutoff
    );

    // Update consecutive failures counter
    if (success) {
      this.consecutiveFailures[serverName] = 0;
    } else {
      this.consecutiveFailures[serverName]++;
    }

    this.logger.debug('Recorded sync result', {
      serverName,
      success,
      consecutiveFailures: this.consecutiveFailures[serverName],
      recentSyncsCount: this.recentSyncs[serverName].length,
      correlationId
    });
  }

  /**
   * Decide whether a channel should receive a notification for this status (#169).
   *
   * Resolution precedence: per-webhook-entry -> per-channel -> global -> 'always'.
   *
   * The per-channel tier exists only for the object-shaped channels (`email`,
   * `telegram`, `ntfy`). `slack`/`discord`/`generic` are arrays with no config
   * object of their own, so they resolve entry -> global; there is deliberately
   * no way to set one mode for "all Slack webhooks" in a single place.
   *
   * `never` means the channel is off entirely (it suppresses failures too) — it is
   * an explicit user opt-out, not a noise filter. The narrower invariant that must
   * hold is that `always`, `errors_only` and `activity_only` never suppress a failure.
   *
   * `partial` counts as an error for `errors_only`: a partial sync is a failure
   * signal, and this matches MessageFormatter, which already maps partial to
   * ntfy `level: 'failure'`.
   *
   * @param {string} channel - 'email' | 'telegram' | 'ntfy' | 'slack' | 'discord' | 'generic'
   * @param {string} status - 'success' | 'partial' | 'failure' | 'startup'
   * `activity_only` (#392) behaves like `errors_only` for `failure` and
   * `partial`, and sends a `success` only when the run imported or updated at
   * least one transaction (`counts`, from #391; missing counts read as 0, so an
   * api version that reports none never sends a success under this mode).
   *
   * @param {Object} [entry] - Webhook array entry, for per-entry overrides
   * @param {{transactionsAdded?: number, transactionsUpdated?: number}} [counts] - The run's transaction counts (#392)
   * @param {boolean} [partialChanged=true] - For a partial: whether its failed account set differs from the previous run's (#578)
   * @returns {boolean} True if the notification should be dispatched
   */
  shouldNotifyChannel(channel, status, entry, counts, partialChanged = true) {
    const mode = this.resolveMode('notifyOnSuccess', channel, entry);

    if (mode === 'never') return false;
    // notifyOnPartial (#578) comes after the notifyOnSuccess opt-out and only
    // filters partials; the modes below never mute a partial.
    if (status === 'partial') {
      const partialMode = this.resolveMode('notifyOnPartial', channel, entry);
      if (partialMode === 'never') return false;
      if (partialMode === 'changed' && !partialChanged) return false;
    }
    // Startup has no sync status, so errors_only has nothing to filter on.
    if (status === 'startup') return true;
    if (mode === 'errors_only') return status !== 'success';
    if (mode === 'activity_only') {
      return status !== 'success' || (counts?.transactionsAdded ?? 0) + (counts?.transactionsUpdated ?? 0) > 0;
    }
    return true;
  }

  /**
   * Resolve a per-destination mode key: webhook entry, then channel, then the
   * global notifications value, then 'always' (#169, #578).
   *
   * @param {'notifyOnSuccess'|'notifyOnPartial'} key
   * @param {string} channel
   * @param {Object} [entry] - Webhook array entry
   * @returns {string}
   */
  resolveMode(key, channel, entry) {
    return entry?.[key] ?? this.config[channel]?.[key] ?? this.config[key] ?? 'always';
  }

  /**
   * Check if notification thresholds are exceeded
   * @param {string} serverName - Server name
   * @returns {Object} Threshold status
   */
  checkThresholds(serverName) {
    const consecutiveCount = this.consecutiveFailures[serverName] || 0;
    const consecutiveExceeded = 
      consecutiveCount >= this.config.thresholds.consecutiveFailures;

    let rateExceeded = false;
    let failureRate = 0;

    if (this.recentSyncs[serverName] && this.recentSyncs[serverName].length > 0) {
      const failures = this.recentSyncs[serverName].filter(s => !s.success).length;
      const total = this.recentSyncs[serverName].length;
      failureRate = failures / total;
      rateExceeded = failureRate >= this.config.thresholds.failureRate;
    }

    return {
      consecutiveExceeded,
      consecutiveCount,
      rateExceeded,
      failureRate,
      shouldNotify: consecutiveExceeded || rateExceeded
    };
  }

  /**
   * Check if rate limit allows sending notification
   * @param {string} serverName - Server name for per-server rate limiting
   * @returns {boolean} True if notification allowed
   */
  checkRateLimit(serverName) {
    const now = Date.now();
    const minInterval = this.config.rateLimit.minIntervalMinutes * 60 * 1000;
    const oneHour = 60 * 60 * 1000;

    // Initialize server tracking if needed
    if (!this.notificationHistory[serverName]) {
      this.notificationHistory[serverName] = [];
    }

    // Check minimum interval (per-server)
    const lastTime = this.lastNotificationTime[serverName];
    if (lastTime && (now - lastTime) < minInterval) {
      this.logger.debug('Rate limit: minimum interval not met', {
        serverName,
        timeSinceLastMs: now - lastTime,
        minIntervalMs: minInterval
      });
      return false;
    }

    // Check max per hour (per-server)
    const recentNotifications = this.notificationHistory[serverName].filter(
      time => (now - time) < oneHour
    );

    if (recentNotifications.length >= this.config.rateLimit.maxPerHour) {
      this.logger.debug('Rate limit: max per hour exceeded', {
        serverName,
        count: recentNotifications.length,
        max: this.config.rateLimit.maxPerHour
      });
      return false;
    }

    return true;
  }

  /**
   * Update rate limit tracking after sending notification
   * @param {string} serverName - Server name for per-server tracking
   */
  updateRateLimitTracking(serverName) {
    const now = Date.now();
    
    // Initialize if needed
    if (!this.notificationHistory[serverName]) {
      this.notificationHistory[serverName] = [];
    }
    
    this.lastNotificationTime[serverName] = now;
    this.notificationHistory[serverName].push(now);

    // Clean old history (keep last 2 hours)
    const twoHours = 2 * 60 * 60 * 1000;
    this.notificationHistory[serverName] = this.notificationHistory[serverName].filter(
      time => (now - time) < twoHours
    );
  }

  /**
   * Send sync notification (success, partial, or failure)
   * @param {Object} result - Sync result
   * @param {string} result.status - 'success', 'failure', or 'partial'
   * @param {string} result.serverName - Server name
   * @param {number} result.duration - Duration in ms
   * @param {number} result.accountsProcessed - Successful account count
   * @param {number} result.accountsFailed - Failed account count
   * @param {Array} result.succeededAccounts - Successful account names
   * @param {Array} result.failedAccounts - Failed accounts with errors
   * @param {Array} result.accountResults - Per-account { id, name, status, added, updated, countsKnown } (#427)
   * @param {number} result.transactionsAdded - Transactions the bank sync imported (#391)
   * @param {number} result.transactionsUpdated - Existing transactions it matched and updated (#391)
   * @param {string} result.error - Error message (for failures)
   * @param {string} result.errorCode - Error code (for failures)
   * @param {string} result.correlationId - Correlation ID
   * @param {Object} result.context - Additional context
   * @param {boolean} result.bypassThresholds - Skip threshold checks (for tests)
   * @param {?{status: string, failedAccounts: Array<{id: string, name: ?string}>}} [result.previousRun] -
   *   The server's previous success or partial run, from sync history (#578). null or missing: unknown.
   * @returns {Promise<Object>} Notification result
   */
  async notifySync(result) {
    const { 
      status, 
      serverName, 
      duration, 
      accountsProcessed = 0,
      accountsFailed = 0,
      succeededAccounts = [],
      failedAccounts = [],
      skippedAccounts = [],
      accountResults = [],
      transactionsAdded = 0,
      transactionsUpdated = 0,
      error,
      errorCode,
      correlationId,
      bypassThresholds = false,
      previousRun = null
    } = result;

    // For failures, check thresholds unless bypassed (test notifications)
    if (status === 'failure' && !bypassThresholds) {
      const thresholds = this.checkThresholds(serverName);
      if (!thresholds.shouldNotify) {
        this.logger.debug('Thresholds not exceeded, skipping notification', {
          serverName,
          thresholds,
          correlationId
        });
        return {
          sent: false,
          reason: 'thresholds_not_exceeded',
          thresholds
        };
      }
    }

    // Check rate limit for failures (success/partial always notify)
    if (status === 'failure' && !bypassThresholds && !this.checkRateLimit(serverName)) {
      this.logger.warn('Rate limit exceeded, skipping notification', {
        serverName,
        correlationId
      });
      return {
        sent: false,
        reason: 'rate_limit_exceeded'
      };
    }

    // Per-channel notifyOnSuccess gate (#169). A test notification
    // (bypassThresholds) is an explicit user action and always sends, otherwise a
    // muted channel could never be verified.
    //
    // Note: today the dashboard's test-notification route calls the per-channel
    // senders directly rather than notifySync(), so no production caller passes
    // bypassThresholds:true — this branch is exercised only by tests. It is kept
    // so the invariant holds if that route is ever migrated onto notifySync().
    //
    // notifyOnPartial (#578). `changed` compares failed account ids with the
    // previous success or partial run. An unknown previous run counts as
    // changed, so a history outage sends rather than hides a partial.
    // History skips `failure` rows (see getPreviousRunFailures), so a failure
    // that was delivered in between is caught here instead: after "Sync Failed"
    // the user must hear that the server is back, even with the same set.
    const previousFailed = previousRun?.status === 'partial' ? (previousRun.failedAccounts || []) : null;
    const partialChanged = status !== 'partial' || !previousFailed ||
      this.lastDeliveredStatus[serverName] === 'failure' ||
      !sameIdSet(previousFailed.map(a => a.id), failedAccounts.map(a => a.id));
    // Close-out: after a partial, the first fully successful run tells every
    // `changed` destination once that the failures cleared, even where
    // errors_only or activity_only would mute the success. notifyOnSuccess:
    // never still wins. A test notification (bypassThresholds) never closes out.
    // It names only accounts that synced in this run: one that was unlinked or
    // closed since is skipped, not recovered.
    const syncedIds = new Set(accountResults.filter(r => r.status === 'synced').map(r => r.id));
    const recovered = (previousFailed || []).filter(a => syncedIds.has(a.id));
    const closeOutApplies = !bypassThresholds && recovered.length > 0 &&
      status === 'success' && accountsFailed === 0 && failedAccounts.length === 0;
    const allowCloseOut = (channel, entry) => closeOutApplies &&
      this.resolveMode('notifyOnPartial', channel, entry) === 'changed' &&
      this.resolveMode('notifyOnSuccess', channel, entry) !== 'never';
    // A destination that gets the close-out never also gets the normal success.
    const allow = (channel, entry) =>
      bypassThresholds || (!allowCloseOut(channel, entry) &&
        this.shouldNotifyChannel(channel, status, entry, { transactionsAdded, transactionsUpdated }, partialChanged));
    const allowAny = (channel, entry) => allow(channel, entry) || allowCloseOut(channel, entry);

    const anyActive =
      allowAny('email') || allowAny('ntfy') || allowAny('telegram') ||
      (this.config.webhooks.slack || []).some(w => allowAny('slack', w)) ||
      (this.config.webhooks.discord || []).some(w => allowAny('discord', w)) ||
      (this.config.webhooks.generic || []).some(w => allowAny('generic', w));

    if (!anyActive) {
      this.logger.debug('All channels muted for this status, skipping notification', {
        serverName,
        status,
        correlationId
      });
      return {
        sent: false,
        reason: 'channels_muted'
      };
    }

    // Format unified message content
    const syncContent = {
      status,
      serverName,
      duration,
      accountsProcessed,
      accountsFailed,
      succeededAccounts,
      failedAccounts,
      skippedAccounts,
      accountResults,
      transactionsAdded,
      transactionsUpdated,
      error,
      errorCode
    };
    const subject = status === 'success' && accountsFailed === 0
      ? `[Actual Budget Sync] ✅ Sync Successful: ${serverName}`
      : status === 'partial' || accountsFailed > 0
      ? `[Actual Budget Sync] ⚠️ Sync Issues: ${serverName}`
      : `[Actual Budget Sync] ❌ Sync Failed: ${serverName}`;

    try {
      const results = await this._dispatchSync(MessageFormatter.formatSyncNotification(syncContent), subject, allow);
      if (closeOutApplies) {
        const closeOut = await this._dispatchSync(
          MessageFormatter.formatSyncNotification({
            ...syncContent,
            recoveredAccounts: recovered.map(a => a.name || a.id)
          }),
          `[Actual Budget Sync] ✅ Sync Recovered: ${serverName}`,
          allowCloseOut
        );
        // allow and allowCloseOut never both pass one destination, so a
        // single-valued channel is set by at most one of the two dispatches.
        results.email = results.email ?? closeOut.email;
        results.ntfy = results.ntfy ?? closeOut.ntfy;
        results.telegram = results.telegram ?? closeOut.telegram;
        for (const channel of ['slack', 'discord', 'generic']) {
          results[channel] = [...results[channel], ...closeOut[channel]];
        }
      }

      // Only claim delivery if something actually got through (#171). The
      // per-channel ERRORs already carry the detail, so a total failure is WARN
      // here rather than a second ERROR — the alerting path is broken, but the
      // sync outcome itself was already reported.
      const outcome = this._deliveryOutcome(results);

      if (outcome.delivered === 0) {
        // "Nothing attempted" is not success. sendFormattedEmail returns null on
        // an empty `to` list and sendNtfy on an empty `url` — both schema-valid
        // misconfigurations of an *enabled* channel, so gating on attempted > 0
        // would report those as sent.
        if (outcome.attempted === 0) {
          // "No channels configured" is a legitimate deployment and belongs at
          // DEBUG. An *enabled* channel that produced zero attempts is different:
          // nobody was alerted, and both notifySync() call sites discard the
          // return value, so this line is the only trace.
          //
          // Pass `allow`: the count must mean "switched on AND permitted for this
          // status", not merely "switched on". A per-channel or per-entry
          // errors_only does not trip the channels_muted early return above —
          // anyActive consults the mode without checking enablement — so counting
          // enablement alone warned on every successful sync, punishing exactly
          // the config the docs recommend for reducing noise.
          const level = this.enabledChannelCount(allowAny) > 0 ? 'warn' : 'debug';
          this.logger[level]('No live notification channel for this status', {
            status,
            serverName,
            correlationId
          });
          return { sent: false, reason: 'no_channels_delivered', results, status };
        }

        this.logger.warn('Sync notification failed on every channel', {
          status,
          serverName,
          correlationId,
          failedChannels: outcome.failedChannels
        });

        return {
          sent: false,
          reason: 'all_channels_failed',
          results,
          status
        };
      }

      // Only a notification that actually reached someone consumes the budget.
      // Charging an undelivered attempt would let one transport blip suppress the
      // NEXT failure — a genuine alert dropped because of an unrelated outage.
      // The cost is that a broken transport is retried each sync, which is bounded
      // by the schedule and by checkThresholds(); that is the safer side to err on.
      if (status === 'failure') {
        this.updateRateLimitTracking(serverName);
      }
      if (!bypassThresholds) this.lastDeliveredStatus[serverName] = status;

      this.logger.info('Sync notification sent', {
        status,
        serverName,
        correlationId,
        delivered: outcome.delivered,
        attempted: outcome.attempted,
        failedChannels: outcome.failedChannels.length > 0 ? outcome.failedChannels : undefined,
        email: !!results.email,
        webhooks: {
          slack: results.slack.length,
          discord: results.discord.length
        },
        telegram: !!results.telegram
      });

      return {
        sent: true,
        results,
        status
      };
    } catch (err) {
      this.logger.error('Failed to send notification', {
        error: err.message,
        serverName,
        correlationId
      });
      throw err;
    }
  }

  /**
   * Send one formatted sync notification to every destination `allow` passes.
   * @param {Object} formatted - MessageFormatter.formatSyncNotification output
   * @param {string} subject - Email subject
   * @param {(channel: string, entry?: Object) => boolean} allow
   * @returns {Promise<Object>} Per-channel results, as _deliveryOutcome reads them
   */
  async _dispatchSync(formatted, subject, allow) {
    const results = { email: null, slack: [], discord: [], generic: [], ntfy: null, telegram: null };

    if (this.config.email.enabled && this.emailTransporter && allow('email')) {
      results.email = await this.sendFormattedEmail(subject, formatted.text, formatted.html);
    }

    results.slack = await this.sendSlackFormattedWebhooks(formatted.slack, allow);
    results.discord = await this.sendDiscordFormattedWebhooks(formatted.discord, allow);
    results.generic = await this.sendGenericWebhooks(formatted.generic, allow);
    results.ntfy = allow('ntfy') ? await this.sendNtfy(formatted.ntfy) : null;

    if ((this.config.telegram?.enabled || this.config.webhooks?.telegram?.length > 0) && allow('telegram')) {
      // Plain text (no parse_mode); a long per-account list must not exceed
      // Telegram's 4096 limit, or the API rejects the whole message (#427).
      results.telegram = await this.sendTelegramMessage(truncateWithEllipsis(formatted.text, TELEGRAM_TEXT_MAX));
    }
    return results;
  }

  /**
   * Send formatted email
   * @param {string} subject - Email subject
   * @param {string} text - Plain text content
   * @param {string} html - HTML content
   * @returns {Promise<Object>} Send result
   */
  async sendFormattedEmail(subject, text, html) {
    if (!this.emailTransporter || this.config.email.to.length === 0) {
      return null;
    }

    try {
      const info = await this.emailTransporter.sendMail({
        from: this.config.email.from,
        to: this.config.email.to.join(', '),
        subject,
        text,
        html
      });

      this.logger.debug('Email sent', {
        recipients: this.config.email.to.length
      });

      return {
        success: true,
        messageId: info.messageId
      };
    } catch (error) {
      this.logger.error('Failed to send email', {
        error: error.message
      });
      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Stamp the project name + logo onto a webhook payload so Slack/Discord show
   * branded sender info. The image field differs per platform (Slack uses
   * icon_url, Discord uses avatar_url). No-op when there is no payload. (#114)
   * @param {Object} payload - Formatted webhook payload (mutated in place)
   * @param {string} imageField - 'icon_url' (Slack) or 'avatar_url' (Discord)
   */
  _brandPayload(payload, imageField) {
    // Skip when branding is off so the webhook keeps its own configured
    // app name/avatar, or when there is no payload to stamp. (#114)
    if (!payload || !this.config.branding) return;
    payload.username = payload.username || BRAND_NAME;
    payload[imageField] = payload[imageField] || LOGO_URL;
  }

  /**
   * Stop a Discord payload from pinging anyone. Account, payee and error text
   * is not vetted, so `@everyone`, `@here` or `<@id>` inside it could mention
   * real users; `allowed_mentions.parse: []` suppresses all of them at the
   * Discord API level. Applied whatever the branding setting. (#294)
   * @param {Object} payload - Discord webhook payload (mutated in place)
   */
  _suppressDiscordMentions(payload) {
    if (payload) payload.allowed_mentions = { parse: [] };
  }

  /**
   * Send Slack webhooks with formatted payload
   * @param {Object} payload - Formatted Slack payload
   * @returns {Promise<Array>} Send results
   */
  async sendSlackFormattedWebhooks(payload, allow) {
    const results = [];
    const webhooks = this.config.webhooks.slack || [];
    this._brandPayload(payload, 'icon_url'); // Slack honors username + icon_url (#114)

    for (const webhook of webhooks) {
      if (webhook.enabled === false) continue;
      if (allow && !allow('slack', webhook)) continue; // per-entry notifyOnSuccess (#169)

      try {
        await this.sendWebhook(webhook.url, payload);
        results.push({
          name: webhook.name,
          success: true
        });
      } catch (error) {
        this.logger.error('Failed to send Slack webhook', {
          name: webhook.name,
          error: error.message
        });
        results.push({
          name: webhook.name,
          success: false,
          error: error.message
        });
      }
    }

    return results;
  }

  /**
   * Send Discord webhooks with formatted payload
   * @param {Object} payload - Formatted Discord payload
   * @returns {Promise<Array>} Send results
   */
  async sendDiscordFormattedWebhooks(payload, allow) {
    const results = [];
    const webhooks = this.config.webhooks.discord || [];
    this._brandPayload(payload, 'avatar_url'); // Discord honors username + avatar_url (#114)
    this._suppressDiscordMentions(payload);

    for (const webhook of webhooks) {
      if (webhook.enabled === false) continue;
      if (allow && !allow('discord', webhook)) continue; // per-entry notifyOnSuccess (#169)

      try {
        await this.sendWebhook(webhook.url, payload);
        results.push({
          name: webhook.name,
          success: true
        });
      } catch (error) {
        this.logger.error('Failed to send Discord webhook', {
          name: webhook.name,
          error: error.message
        });
        results.push({
          name: webhook.name,
          success: false,
          error: error.message
        });
      }
    }

    return results;
  }

  /**
   * Send generic webhooks: POST the documented JSON payload to each configured
   * URL with optional custom headers. Works with ntfy (JSON publish), Gotify,
   * Home Assistant, n8n, and any custom endpoint. (#111)
   * @param {Object} payload - The generic JSON payload (formatted.generic)
   * @returns {Promise<Array>} Per-URL send results
   */
  async sendGenericWebhooks(payload, allow) {
    const results = [];
    const webhooks = this.config.webhooks.generic || [];

    for (const webhook of webhooks) {
      if (!webhook.url || webhook.enabled === false) continue;
      if (allow && !allow('generic', webhook)) continue; // per-entry notifyOnSuccess (#169)

      try {
        await this.sendWebhook(webhook.url, payload, {
          headers: webhook.headers,
          contentType: webhook.contentType
        });
        results.push({ name: webhook.name, success: true });
      } catch (error) {
        this.logger.error('Failed to send generic webhook', {
          name: webhook.name,
          error: error.message
        });
        results.push({ name: webhook.name, success: false, error: error.message });
      }
    }

    return results;
  }

  /**
   * Send an ntfy notification (#112). ntfy's API is a plain-text POST to the
   * topic URL with Title / Priority / Tags headers (and Bearer auth when a token
   * is set). Priority is mapped from the notification level via config.
   * @param {Object} ntfy - formatted.ntfy: { title, message, level, tags }
   * @returns {Promise<Object|null>} Send result, or null when disabled
   */
  async sendNtfy(ntfy) {
    const cfg = this.config.ntfy;
    if (!cfg?.enabled || !cfg.url || !ntfy) return null;

    const priority = ntfy.level === 'failure'
      ? (cfg.priorityOnFailure || 'high')
      : (cfg.priorityOnSuccess || 'default');
    // HTTP headers are Latin-1 only: strip anything outside printable Latin-1
    // (drops emoji/CJK from a server name or custom tag, and prevents CR/LF
    // header injection) so a non-ASCII value can never break the request.
    const headerSafe = (s) => String(s).replace(/[^\x20-\x7E\xA0-\xFF]/g, '').trim();
    const tags = [...(ntfy.tags || []), ...(cfg.tags || [])]
      .map(headerSafe).filter(Boolean).join(',');

    const headers = {
      'Title': headerSafe(ntfy.title) || BRAND_NAME,
      'Priority': String(priority)
    };
    if (tags) headers['Tags'] = tags;
    // Sanitize the Icon URL like Title/Tags: a user-supplied override could
    // contain a non-Latin-1 char that would make the whole request throw
    // ERR_INVALID_CHAR. An empty result means "no icon header". (#114)
    const rawIcon = String(cfg.icon || '').trim();
    const icon = headerSafe(rawIcon);
    if (icon) {
      // Stripping changed the URL: it had characters invalid in an HTTP header,
      // so the icon ntfy fetches is now a different (likely broken) URL. Warn
      // rather than silently shipping a corrupted link. (#114)
      if (icon !== rawIcon) {
        this.logger.warn('ntfy icon URL contained characters invalid in an HTTP header and was altered', {
          // Counts, not the URLs: a log never carries a URL (D8, #437)
          removedChars: rawIcon.length - icon.length
        });
      }
      headers['Icon'] = icon; // ntfy shows this icon in the notification (#114)
    }
    if (cfg.token) headers['Authorization'] = `Bearer ${cfg.token}`;

    try {
      await this.sendWebhook(cfg.url, ntfy.message, { headers, contentType: 'text/plain' });
      return { success: true };
    } catch (error) {
      this.logger.error('Failed to send ntfy notification', { error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Send email notification (backward compatibility)
   * @param {Object} notification - Notification details
   * @returns {Promise<Object>} Send result
   */
  async sendEmail(notification) {
    if (!this.emailTransporter || this.config.email.to.length === 0) {
      return null;
    }

    const isTest = notification.serverName?.includes('🧪') || notification.errorCode === 'TEST_NOTIFICATION';
    const subject = isTest 
      ? `[Actual Budget Sync] 🧪 Test Notification`
      : `[Actual Budget Sync] Error: ${notification.serverName}`;
    const text = this.formatEmailText(notification);
    const html = this.formatEmailHtml(notification);

    try {
      const info = await this.emailTransporter.sendMail({
        from: this.config.email.from,
        to: this.config.email.to.join(', '),
        subject,
        text,
        html
      });

      this.logger.debug('Email sent', {
        recipients: this.config.email.to.length
      });

      return {
        success: true,
        messageId: info.messageId
      };
    } catch (error) {
      this.logger.error('Failed to send email', {
        error: error.message
      });
      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Format email text content
   * @param {Object} notification - Notification details
   * @returns {string} Formatted text
   */
  formatEmailText(notification) {
    return `
Actual Budget Sync Error

Server: ${notification.serverName}
Time: ${notification.timestamp}
Error: ${notification.errorMessage}
${notification.errorCode ? `Code: ${notification.errorCode}` : ''}
${notification.correlationId ? `Correlation ID: ${notification.correlationId}` : ''}

Alert Triggered:
- Consecutive Failures: ${notification.consecutiveFailures}
- Failure Rate: ${(notification.thresholds.failureRate * 100).toFixed(1)}%
${notification.thresholds.consecutiveExceeded ? '- Exceeded consecutive failure threshold' : ''}
${notification.thresholds.rateExceeded ? '- Exceeded failure rate threshold' : ''}

${notification.context && Object.keys(notification.context).length > 0 ? 
  'Additional Context:\n' + Object.entries(notification.context).map(([k, v]) => `  ${k}: ${v}`).join('\n') : ''}

Please investigate and resolve the issue.
`.trim();
  }

  /**
   * Format email HTML content
   * @param {Object} notification - Notification details
   * @returns {string} Formatted HTML
   */
  formatEmailHtml(notification) {
    return `
<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: #dc3545; color: white; padding: 15px; border-radius: 5px 5px 0 0; }
    .content { background: #f8f9fa; padding: 20px; border: 1px solid #dee2e6; }
    .field { margin: 10px 0; }
    .label { font-weight: bold; color: #495057; }
    .value { color: #212529; }
    .alert { background: #fff3cd; border: 1px solid #ffc107; padding: 10px; margin: 15px 0; border-radius: 4px; }
    .footer { padding: 15px; text-align: center; color: #6c757d; font-size: 0.9em; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>🚨 Actual Budget Sync Error</h2>
    </div>
    <div class="content">
      <div class="field">
        <span class="label">Server:</span>
        <span class="value">${notification.serverName}</span>
      </div>
      <div class="field">
        <span class="label">Time:</span>
        <span class="value">${notification.timestamp}</span>
      </div>
      <div class="field">
        <span class="label">Error:</span>
        <span class="value">${notification.errorMessage}</span>
      </div>
      ${notification.errorCode ? `
      <div class="field">
        <span class="label">Code:</span>
        <span class="value">${notification.errorCode}</span>
      </div>
      ` : ''}
      ${notification.correlationId ? `
      <div class="field">
        <span class="label">Correlation ID:</span>
        <span class="value">${notification.correlationId}</span>
      </div>
      ` : ''}
      
      <div class="alert">
        <strong>Alert Triggered:</strong>
        <ul>
          <li>Consecutive Failures: ${notification.consecutiveFailures}</li>
          <li>Failure Rate: ${(notification.thresholds.failureRate * 100).toFixed(1)}%</li>
          ${notification.thresholds.consecutiveExceeded ? '<li>⚠️ Exceeded consecutive failure threshold</li>' : ''}
          ${notification.thresholds.rateExceeded ? '<li>⚠️ Exceeded failure rate threshold</li>' : ''}
        </ul>
      </div>

      ${notification.context && Object.keys(notification.context).length > 0 ? `
      <div class="field">
        <span class="label">Additional Context:</span>
        <ul>
          ${Object.entries(notification.context).map(([k, v]) => `<li>${k}: ${v}</li>`).join('')}
        </ul>
      </div>
      ` : ''}
    </div>
    <div class="footer">
      Please investigate and resolve the issue.
    </div>
  </div>
</body>
</html>
`.trim();
  }

  /**
   * Send Slack webhook notifications
   * @param {Object} notification - Notification details
   * @returns {Promise<Array>} Send results
   */
  async sendSlackWebhooks(notification) {
    if (!this.config.webhooks.slack || this.config.webhooks.slack.length === 0) {
      return [];
    }

    const isTest = notification.serverName?.includes('🧪') || notification.errorCode === 'TEST_NOTIFICATION';
    const headerText = isTest ? '🧪 Test Notification' : '🚨 Actual Budget Sync Error';
    const payload = {
      text: `*${headerText}*`,
      blocks: [
        {
          type: 'header',
          text: {
            type: 'plain_text',
            text: headerText
          }
        },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*Server:*\n${notification.serverName}` },
            { type: 'mrkdwn', text: `*Time:*\n${notification.timestamp}` },
            { type: 'mrkdwn', text: `*Error:*\n${notification.errorMessage}` },
            { type: 'mrkdwn', text: `*Consecutive Failures:*\n${notification.consecutiveFailures}` }
          ]
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Alert Triggered:*\n• Failure Rate: ${(notification.thresholds.failureRate * 100).toFixed(1)}%\n${notification.thresholds.consecutiveExceeded ? '• ⚠️ Exceeded consecutive failure threshold\n' : ''}${notification.thresholds.rateExceeded ? '• ⚠️ Exceeded failure rate threshold' : ''}`
          }
        }
      ]
    };

    if (notification.correlationId) {
      payload.blocks[1].fields.push({
        type: 'mrkdwn',
        text: `*Correlation ID:*\n\`${notification.correlationId}\``
      });
    }

    // Brand the same way as the formatted path, so the dashboard "test
    // notification" looks identical to a real alert. (#114)
    this._brandPayload(payload, 'icon_url');

    const results = [];
    for (const [i, webhook] of this.config.webhooks.slack.entries()) {
      if (webhook.enabled === false) continue; // #169: enabled:false wins everywhere
      try {
        const result = await this.sendWebhook(webhook.url, payload);
        results.push({ webhook: webhook.name || webhook.url, success: true, result });
      } catch (error) {
        // Never log the URL: the secret is in the path (#431). Channel + status only.
        this.logger.error('Failed to send Slack webhook', {
          channel: 'slack',
          label: webhook.name || `slack#${i}`,
          statusCode: error.statusCode,
          code: error.code
        });
        results.push({ webhook: webhook.name || webhook.url, success: false, error: error.message });
      }
    }

    return results;
  }

  /**
   * Send Discord webhook notifications
   * @param {Object} notification - Notification details
   * @returns {Promise<Array>} Send results
   */
  async sendDiscordWebhooks(notification) {
    if (!this.config.webhooks.discord || this.config.webhooks.discord.length === 0) {
      return [];
    }

    const isTest = notification.serverName?.includes('🧪') || notification.errorCode === 'TEST_NOTIFICATION';
    const payload = {
      embeds: [{
        title: isTest ? '🧪 Test Notification' : '🚨 Actual Budget Sync Error',
        color: isTest ? 3447003 : 15158332, // Blue for test, Red for error
        fields: [
          { name: 'Server', value: notification.serverName, inline: true },
          { name: 'Time', value: notification.timestamp, inline: true },
          { name: 'Error', value: notification.errorMessage },
          { name: 'Consecutive Failures', value: notification.consecutiveFailures.toString(), inline: true },
          { name: 'Failure Rate', value: `${(notification.thresholds.failureRate * 100).toFixed(1)}%`, inline: true },
          {
            name: 'Alert Status',
            value: [
              notification.thresholds.consecutiveExceeded ? '⚠️ Exceeded consecutive failure threshold' : '',
              notification.thresholds.rateExceeded ? '⚠️ Exceeded failure rate threshold' : ''
            ].filter(Boolean).join('\n') || 'Threshold exceeded'
          }
        ],
        timestamp: notification.timestamp
      }]
    };

    if (notification.correlationId) {
      payload.embeds[0].fields.push({
        name: 'Correlation ID',
        value: `\`${notification.correlationId}\``,
        inline: false
      });
    }

    // Brand the same way as the formatted path, so the dashboard "test
    // notification" looks identical to a real alert. (#114)
    this._brandPayload(payload, 'avatar_url');
    this._suppressDiscordMentions(payload);

    const results = [];
    for (const [i, webhook] of this.config.webhooks.discord.entries()) {
      if (webhook.enabled === false) continue; // #169: enabled:false wins everywhere
      try {
        const result = await this.sendWebhook(webhook.url, payload);
        results.push({ webhook: webhook.name || webhook.url, success: true, result });
      } catch (error) {
        // Never log the URL: the secret is in the path (#431). Channel + status only.
        this.logger.error('Failed to send Discord webhook', {
          channel: 'discord',
          label: webhook.name || `discord#${i}`,
          statusCode: error.statusCode,
          code: error.code
        });
        results.push({ webhook: webhook.name || webhook.url, success: false, error: error.message });
      }
    }

    return results;
  }




  /**
   * Send HTTP webhook
   * @param {string} url - Webhook URL
   * @param {Object} payload - JSON payload
   * @returns {Promise<Object>} Response
   */
  sendWebhook(url, payload, opts = {}) {
    return new Promise((resolve, reject) => {
      const urlObj = new URL(url);
      const protocol = urlObj.protocol === 'https:' ? https : http;
      // A string payload is sent verbatim (e.g. ntfy's plain-text body); an object
      // is JSON-encoded (Slack/Discord/generic). Extra headers and a custom
      // content-type can be supplied for the generic webhook and ntfy channels.
      const isString = typeof payload === 'string';
      const body = isString ? payload : JSON.stringify(payload);
      const contentType = opts.contentType || (isString ? 'text/plain' : 'application/json');

      const options = {
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        // Spread caller headers FIRST so the framework's Content-Type/Length
        // always win — a user header (any casing) must not override and corrupt
        // request framing (e.g. a wrong Content-Length truncating the body).
        headers: {
          ...(opts.headers || {}),
          'Content-Type': contentType,
          'Content-Length': Buffer.byteLength(body)
        },
        // Bound the request so a flaky/black-holed endpoint can't hang the whole
        // notification dispatch (generic webhooks point at arbitrary user URLs).
        timeout: opts.timeout || 15000
      };

      const req = protocol.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, body: data });
          } else {
            // statusCode is set on the error (not just in the message text) so a
            // caller can react to specific codes, e.g. sendTemplated()'s single
            // retry on a Telegram 400 (#257).
            const error = new Error(`Webhook failed with status ${res.statusCode}: ${data}`);
            error.statusCode = res.statusCode;
            reject(error);
          }
        });
      });

      req.on('timeout', () => req.destroy(Object.assign(new Error('Webhook request timed out'), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  }

  /**
   * Get notification statistics
   * @returns {Object} Statistics
   */
  getStats() {
    const now = Date.now();
    const oneHour = 60 * 60 * 1000;
    
    // Aggregate all server notification counts
    let totalRecentCount = 0;
    const perServerStats = {};
    
    for (const [serverName, history] of Object.entries(this.notificationHistory)) {
      if (!Array.isArray(history)) continue; // Skip non-array entries
      const recentCount = history.filter(t => (now - t) < oneHour).length;
      totalRecentCount += recentCount;
      perServerStats[serverName] = {
        lastNotificationTime: this.lastNotificationTime[serverName] 
          ? new Date(this.lastNotificationTime[serverName]).toISOString() 
          : null,
        notificationsSentLastHour: recentCount,
        rateLimitRemaining: Math.max(0, this.config.rateLimit.maxPerHour - recentCount)
      };
    }

    return {
      lastNotificationTime: null, // Deprecated - use perServerStats
      notificationsSentLastHour: totalRecentCount,
      rateLimitRemaining: Math.max(0, this.config.rateLimit.maxPerHour - totalRecentCount),
      perServerStats,
      consecutiveFailuresByServer: { ...this.consecutiveFailures },
      recentSyncsByServer: Object.fromEntries(
        Object.entries(this.recentSyncs).map(([server, syncs]) => [
          server,
          {
            total: syncs.length,
            failures: syncs.filter(s => !s.success).length,
            successes: syncs.filter(s => s.success).length
          }
        ])
      )
    };
  }

  /**
   * Send startup notification to all configured channels
   * @param {Object} info - Startup information
   * @param {string} info.version - Service version
   * @param {string} info.serverNames - Comma-separated server names
   * @param {string} info.schedules - Schedule information
   * @param {string} info.nextSync - Next sync time
   * @returns {Promise<Object>} Notification results
   */
  async sendStartupNotification(info) {
    // Format unified message content
    const formatted = MessageFormatter.formatStartupNotification(info);
    
    const results = {
      email: null,
      slack: [],
      discord: [],
      telegram: null
    };

    // Startup has no sync status, so only `never` (channel off entirely) applies (#169).
    const allow = (channel, entry) => this.shouldNotifyChannel(channel, 'startup', entry);

    // Mirror notifySync()'s short-circuit. Without it a fully muted startup still
    // reported success, and the caller logged "Startup notifications sent to all
    // channels" having sent nothing — a false success claim in the operator's log.
    const anyActive =
      allow('email') || allow('ntfy') || allow('telegram') ||
      (this.config.webhooks.slack || []).some(w => allow('slack', w)) ||
      (this.config.webhooks.discord || []).some(w => allow('discord', w)) ||
      (this.config.webhooks.generic || []).some(w => allow('generic', w));

    if (!anyActive) {
      this.logger.debug('All channels muted, skipping startup notification');
      return { sent: false, reason: 'channels_muted' };
    }

    try {
      // Send email
      if (this.config.email.enabled && this.emailTransporter && allow('email')) {
        const subject = '[Actual Budget Sync] 🚀 Service Started';
        results.email = await this.sendFormattedEmail(subject, formatted.text, formatted.html);
      }

      // Send webhooks using unified payloads
      results.slack = await this.sendSlackFormattedWebhooks(formatted.slack, allow);
      results.discord = await this.sendDiscordFormattedWebhooks(formatted.discord, allow);
      results.generic = await this.sendGenericWebhooks(formatted.generic, allow);
      results.ntfy = allow('ntfy') ? await this.sendNtfy(formatted.ntfy) : null;

      // Send Telegram
      if ((this.config.telegram?.enabled || this.config.webhooks?.telegram?.length > 0) && allow('telegram')) {
        // Plain text (no parse_mode); a long per-account list must not exceed
        // Telegram's 4096 limit, or the API rejects the whole message (#427).
        const success = await this.sendTelegramMessage(truncateWithEllipsis(formatted.text, TELEGRAM_TEXT_MAX));
        results.telegram = success;
      }

      // Same honesty rule as notifySync() (#171).
      const outcome = this._deliveryOutcome(results);

      if (outcome.delivered === 0) {
        if (outcome.attempted === 0) {
          this.logger.debug('No live notification channel for the startup notification');
          return { sent: false, reason: 'no_channels_delivered', results };
        }

        this.logger.warn('Startup notification failed on every channel', {
          failedChannels: outcome.failedChannels
        });

        return {
          sent: false,
          reason: 'all_channels_failed',
          results
        };
      }

      this.logger.info('Startup notification sent', {
        delivered: outcome.delivered,
        attempted: outcome.attempted,
        failedChannels: outcome.failedChannels.length > 0 ? outcome.failedChannels : undefined,
        email: !!results.email,
        webhooks: {
          slack: results.slack.length,
          discord: results.discord.length
        },
        telegram: !!results.telegram
      });

      return {
        sent: true,
        results
      };
    } catch (err) {
      this.logger.error('Failed to send startup notification', {
        error: err.message
      });
      throw err;
    }
  }

  /**
   * Send a Telegram message and report the outcome in detail (#257).
   *
   * `sendTelegramMessage` (below) is the boolean-returning form every existing
   * caller uses. This method is the same send, with the status visibility
   * `sendTemplated` needs to decide whether a Telegram 400 is worth retrying.
   *
   * @param {string} message - Message text
   * @param {Object} options - Additional options (parse_mode, etc.)
   * @returns {Promise<{ok: boolean, statusCode: number|null}>} statusCode is
   *   null when Telegram was never reached: not configured, or a network error.
   */
  async sendTelegramMessageDetailed(message, options = {}) {
    // The constructor always materialises config.telegram, so a plain
    // `config.telegram || webhooks.telegram[0]` never reached the fallback and the
    // schema-supported legacy shape silently delivered nothing (#174). A
    // webhooks.telegram entry has no `enabled` key, since the schema forbids
    // extras, so its presence IS its enablement.
    const legacyEntry = this.config.webhooks?.telegram?.[0];
    const telegram = this.config.telegram?.enabled
      ? this.config.telegram
      : (legacyEntry ? { ...legacyEntry, enabled: true } : this.config.telegram);

    if (!telegram || !telegram.enabled) {
      this.logger.debug('Telegram not configured or not enabled');
      return { ok: false, statusCode: null };
    }

    // Get chatId - handle both chatId (string) and chatIds (array)
    const chatId = telegram.chatId || telegram.chatIds?.[0];
    if (!chatId) {
      this.logger.error('Telegram chat ID not configured');
      return { ok: false, statusCode: null };
    }

    try {
      const url = `${this.telegramApiBaseUrl}/bot${telegram.botToken}/sendMessage`;
      const payload = {
        chat_id: chatId,
        text: message,
        disable_web_page_preview: true,
        ...options
      };

      const result = await this.sendWebhook(url, payload);
      this.logger.debug('Telegram message sent successfully');
      return { ok: true, statusCode: result.statusCode };
    } catch (error) {
      this.logger.error('Failed to send Telegram message', {
        error: error.message
      });
      return { ok: false, statusCode: typeof error.statusCode === 'number' ? error.statusCode : null };
    }
  }

  /**
   * Send a simple Telegram message (for startup notifications, etc.)
   * @param {string} message - Message text
   * @param {Object} options - Additional options (parse_mode, etc.)
   * @returns {Promise<boolean>} Success status
   */
  async sendTelegramMessage(message, options = {}) {
    return (await this.sendTelegramMessageDetailed(message, options)).ok;
  }

  /**
   * Send a set of already-rendered, per-channel template outputs (#257).
   *
   * This is the templated counterpart to `notifySync()` and
   * `sendStartupNotification()`: those format built-in sync/startup content
   * via `MessageFormatter`, while this sends content a consumer already
   * rendered from its own `compileTemplateSet()` (`src/lib/templateRenderer.js`).
   * It is infrastructure only. No consumer in this ticket calls it: #258 is
   * the first one.
   *
   * Each key is optional. Only the channels the caller populates are sent.
   *
   * @param {Object} channelOutputs
   * @param {Object} [channelOutputs.telegram] - `{ html, plain }`. `html` is
   *   rendered for the 'telegram' channel (HTML-escaped, truncated to 4096)
   *   and is sent first with `parse_mode: 'HTML'`. On a Telegram 400, `plain`
   *   (rendered for 'email_text', unescaped) is sent once as a fallback with
   *   no `parse_mode`, and a WARN is logged. Any other failure is not retried.
   * @param {Object} [channelOutputs.email] - `{ subject, text, html }`
   * @param {Object} [channelOutputs.webhook] - `{ url, text, fields }`. Sent as
   *   `{ ...fields, text }` (the rendered text always wins): raw variables travel as structured JSON fields
   *   alongside the rendered text.
   * @param {Object} [channelOutputs.slack] - `{ url, text }`
   * @param {Object} [channelOutputs.discord] - `{ url, text }`. Sent with
   *   `allowed_mentions: { parse: [] }` so a rendered value cannot ping
   *   @everyone/@here/a user id.
   * @param {Object} [channelOutputs.ntfy] - `{ title, text, level }`
   * @returns {Promise<Object>} per-channel results
   */
  async sendTemplated(channelOutputs = {}) {
    const results = {};

    if (channelOutputs.telegram) {
      results.telegram = await this._sendTemplatedTelegram(channelOutputs.telegram);
    }

    if (channelOutputs.email) {
      const { subject, text, html } = channelOutputs.email;
      results.email = await this.sendFormattedEmail(subject, text, html);
    }

    if (channelOutputs.webhook) {
      const { url, text, fields } = channelOutputs.webhook;
      try {
        await this.sendWebhook(url, { ...(fields || {}), text });
        results.webhook = { success: true };
      } catch (error) {
        this.logger.error('Failed to send templated webhook', { error: error.message });
        results.webhook = { success: false, error: error.message };
      }
    }

    if (channelOutputs.slack) {
      const { url, text } = channelOutputs.slack;
      try {
        await this.sendWebhook(url, { text: truncateWithEllipsis(text, SLACK_TEXT_MAX) });
        results.slack = { success: true };
      } catch (error) {
        this.logger.error('Failed to send templated Slack webhook', { error: error.message });
        results.slack = { success: false, error: error.message };
      }
    }

    if (channelOutputs.discord) {
      const { url, text } = channelOutputs.discord;
      try {
        // A rendered template can contain a payee/note value an operator did
        // not vet for @everyone/@here or <@id> mentions. allowed_mentions
        // suppresses all of them at the Discord API level. The non-templated
        // sends in sendDiscordFormattedWebhooks suppress mentions too, via
        // _suppressDiscordMentions (#294).
        await this.sendWebhook(url, { content: truncateWithEllipsis(text, DISCORD_CONTENT_MAX), allowed_mentions: { parse: [] } });
        results.discord = { success: true };
      } catch (error) {
        this.logger.error('Failed to send templated Discord webhook', { error: error.message });
        results.discord = { success: false, error: error.message };
      }
    }

    if (channelOutputs.ntfy) {
      const { title, text, level } = channelOutputs.ntfy;
      results.ntfy = await this.sendNtfy({ title, message: text, level });
    }

    return results;
  }

  /**
   * Telegram half of `sendTemplated`: send the HTML render with `parse_mode`,
   * and on a 400 (the literal-markup rule in `templateRenderer.js` should have
   * caught this at startup, but Telegram is the final authority) retry once
   * with the plain-text render and no `parse_mode`, truncated to Telegram's
   * 4096-code-point limit. Any other failure, including no response at all
   * (`statusCode: null`), is not retried. (#257)
   *
   * @param {{html: string, plain: string}} templateOutput
   * @returns {Promise<{ok: boolean, statusCode: number|null}>}
   */
  async _sendTemplatedTelegram({ html, plain }) {
    const result = await this.sendTelegramMessageDetailed(html, { parse_mode: 'HTML' });
    if (result.ok || result.statusCode !== 400) {
      return result;
    }

    this.logger.warn('Telegram rejected templated message with a 400, retrying once without parse_mode', {});
    // Telegram's 4096 limit applies to this retry too. truncateCodePoints
    // (not a plain substring, which counts UTF-16 units) keeps the cut from
    // landing inside a surrogate pair. (#257 review)
    return this.sendTelegramMessageDetailed(truncateCodePoints(plain ?? html));
  }

}

module.exports = { NotificationService };
