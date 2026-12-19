/**
 * Tests for NotificationService
 */

const { NotificationService } = require('../services/notificationService');
const { MessageFormatter } = require('../lib/messageFormatter');
const nodemailer = require('nodemailer');

// Mock nodemailer
jest.mock('nodemailer');

describe('NotificationService', () => {
  let mockTransporter;

  beforeEach(() => {
    jest.clearAllMocks();
    
    // Mock transporter
    mockTransporter = {
      sendMail: jest.fn().mockResolvedValue({ messageId: 'test-message-id' })
    };
    
    nodemailer.createTransport.mockReturnValue(mockTransporter);
  });

  describe('Constructor and Initialization', () => {
    test('should initialize with default configuration', () => {
      const service = new NotificationService();
      
      expect(service.config.email.enabled).toBe(false);
      expect(service.config.thresholds.consecutiveFailures).toBe(3);
      expect(service.config.rateLimit.minIntervalMinutes).toBe(15);
      expect(service.consecutiveFailures).toEqual({});
      expect(service.recentSyncs).toEqual({});
    });

    test('should initialize with custom configuration', () => {
      const config = {
        email: {
          enabled: true,
          host: 'smtp.test.com',
          port: 465,
          from: 'test@example.com',
          to: ['admin@example.com']
        },
        thresholds: {
          consecutiveFailures: 5,
          failureRate: 0.7
        },
        rateLimit: {
          minIntervalMinutes: 30,
          maxPerHour: 2
        }
      };

      const service = new NotificationService(config);

      expect(service.config.email.enabled).toBe(true);
      expect(service.config.email.host).toBe('smtp.test.com');
      expect(service.config.thresholds.consecutiveFailures).toBe(5);
      expect(service.config.thresholds.failureRate).toBe(0.7);
      expect(service.config.rateLimit.minIntervalMinutes).toBe(30);
    });

    test('should initialize email transporter when enabled', () => {
      const config = {
        email: {
          enabled: true,
          host: 'smtp.test.com',
          port: 587,
          auth: { user: 'test', pass: 'pass' }
        }
      };

      const service = new NotificationService(config);

      expect(nodemailer.createTransport).toHaveBeenCalledWith({
        host: 'smtp.test.com',
        port: 587,
        secure: false,
        auth: { user: 'test', pass: 'pass' },
        // #297 F5: bounded socket timeouts so a dead SMTP host cannot hold the sync queue
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 30000
      });
      expect(service.emailTransporter).toBeDefined();
    });

    test('should not initialize email transporter when disabled', () => {
      const service = new NotificationService({ email: { enabled: false } });

      expect(nodemailer.createTransport).not.toHaveBeenCalled();
      expect(service.emailTransporter).toBeNull();
    });
  });

  describe('recordSyncResult', () => {
    test('should track consecutive failures', () => {
      const service = new NotificationService();

      service.recordSyncResult('server1', false);
      expect(service.consecutiveFailures.server1).toBe(1);

      service.recordSyncResult('server1', false);
      expect(service.consecutiveFailures.server1).toBe(2);

      service.recordSyncResult('server1', false);
      expect(service.consecutiveFailures.server1).toBe(3);
    });

    test('should reset consecutive failures on success', () => {
      const service = new NotificationService();

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);
      expect(service.consecutiveFailures.server1).toBe(2);

      service.recordSyncResult('server1', true);
      expect(service.consecutiveFailures.server1).toBe(0);
    });

    test('should track recent syncs for rate calculation', () => {
      const service = new NotificationService();

      service.recordSyncResult('server1', true, 'corr-1');
      service.recordSyncResult('server1', false, 'corr-2');
      service.recordSyncResult('server1', false, 'corr-3');

      expect(service.recentSyncs.server1).toHaveLength(3);
      expect(service.recentSyncs.server1[0].success).toBe(true);
      expect(service.recentSyncs.server1[1].success).toBe(false);
      expect(service.recentSyncs.server1[2].success).toBe(false);
    });

    test('should clean old syncs outside rate period', () => {
      const service = new NotificationService({
        thresholds: { ratePeriodMinutes: 60 }
      });

      const now = Date.now();
      
      // Add old sync (2 hours ago)
      service.recentSyncs.server1 = [{
        timestamp: now - (2 * 60 * 60 * 1000),
        success: false
      }];

      // Add new sync
      service.recordSyncResult('server1', true);

      // Old sync should be removed
      expect(service.recentSyncs.server1).toHaveLength(1);
      expect(service.recentSyncs.server1[0].success).toBe(true);
    });

    test('should track different servers independently', () => {
      const service = new NotificationService();

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);
      service.recordSyncResult('server2', false);

      expect(service.consecutiveFailures.server1).toBe(2);
      expect(service.consecutiveFailures.server2).toBe(1);
    });
  });

  describe('checkThresholds', () => {
    test('should detect when consecutive failures threshold exceeded', () => {
      const service = new NotificationService({
        thresholds: { consecutiveFailures: 3 }
      });

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);

      const result = service.checkThresholds('server1');

      expect(result.consecutiveExceeded).toBe(true);
      expect(result.consecutiveCount).toBe(3);
      expect(result.shouldNotify).toBe(true);
    });

    test('should detect when failure rate threshold exceeded', () => {
      const service = new NotificationService({
        thresholds: { 
          consecutiveFailures: 10, // High enough to not trigger
          failureRate: 0.5 
        }
      });

      // 3 failures, 2 successes = 60% failure rate
      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', true);
      service.recordSyncResult('server1', true);

      const result = service.checkThresholds('server1');

      expect(result.rateExceeded).toBe(true);
      expect(result.failureRate).toBe(0.6);
      expect(result.shouldNotify).toBe(true);
    });

    test('should not notify when thresholds not exceeded', () => {
      const service = new NotificationService({
        thresholds: { 
          consecutiveFailures: 3,
          failureRate: 0.5 
        }
      });

      // 2 successes, 1 failure = 33% failure rate (below 50% threshold)
      service.recordSyncResult('server1', true);
      service.recordSyncResult('server1', true);
      service.recordSyncResult('server1', false);

      const result = service.checkThresholds('server1');

      expect(result.consecutiveExceeded).toBe(false);
      expect(result.rateExceeded).toBe(false);
      expect(result.shouldNotify).toBe(false);
    });

    test('should handle server with no history', () => {
      const service = new NotificationService();

      const result = service.checkThresholds('unknown-server');

      expect(result.consecutiveExceeded).toBe(false);
      expect(result.consecutiveCount).toBe(0);
      expect(result.failureRate).toBe(0);
      expect(result.shouldNotify).toBe(false);
    });
  });

  describe('checkRateLimit', () => {
    test('should allow notification when no previous notifications', () => {
      const service = new NotificationService();
      expect(service.checkRateLimit('server1')).toBe(true);
    });

    test('should block notification within minimum interval', () => {
      const service = new NotificationService({
        rateLimit: { minIntervalMinutes: 15 }
      });

      service.lastNotificationTime['server1'] = Date.now();
      expect(service.checkRateLimit('server1')).toBe(false);
    });

    test('should allow notification after minimum interval', () => {
      const service = new NotificationService({
        rateLimit: { minIntervalMinutes: 15 }
      });

      service.lastNotificationTime['server1'] = Date.now() - (20 * 60 * 1000); // 20 minutes ago
      expect(service.checkRateLimit('server1')).toBe(true);
    });

    test('should block notification when max per hour exceeded', () => {
      const service = new NotificationService({
        rateLimit: { 
          minIntervalMinutes: 1, // Very short interval
          maxPerHour: 2 
        }
      });

      const now = Date.now();
      service.notificationHistory['server1'] = [
        now - (10 * 60 * 1000), // 10 min ago
        now - (20 * 60 * 1000)  // 20 min ago
      ];

      expect(service.checkRateLimit('server1')).toBe(false);
    });

    test('should clean old notification history', () => {
      const service = new NotificationService({
        rateLimit: { maxPerHour: 4 }
      });

      const now = Date.now();
      service.notificationHistory = [
        now - (3 * 60 * 60 * 1000), // 3 hours ago (should be cleaned)
        now - (30 * 60 * 1000)      // 30 min ago
      ];

      service.updateRateLimitTracking();

      // After tracking update, old history should remain until checkRateLimit
      expect(service.notificationHistory.length).toBe(2);
    });
  });


  describe('Email Formatting', () => {
    test('should format email text correctly', () => {
      const service = new NotificationService();

      const notification = {
        serverName: 'test-server',
        errorMessage: 'Connection failed',
        errorCode: 'ECONNRESET',
        timestamp: '2025-01-01T00:00:00Z',
        correlationId: 'test-id',
        consecutiveFailures: 3,
        thresholds: {
          consecutiveExceeded: true,
          rateExceeded: false,
          failureRate: 0.6
        },
        context: { detail: 'test-detail' }
      };

      const text = service.formatEmailText(notification);

      expect(text).toContain('test-server');
      expect(text).toContain('Connection failed');
      expect(text).toContain('ECONNRESET');
      expect(text).toContain('test-id');
      expect(text).toContain('Consecutive Failures: 3');
      expect(text).toContain('60.0%');
      expect(text).toContain('Exceeded consecutive failure threshold');
      expect(text).toContain('detail: test-detail');
    });

    test('should format email HTML correctly', () => {
      const service = new NotificationService();

      const notification = {
        serverName: 'test-server',
        errorMessage: 'Connection failed',
        timestamp: '2025-01-01T00:00:00Z',
        consecutiveFailures: 2,
        thresholds: {
          consecutiveExceeded: true,
          rateExceeded: true,
          failureRate: 0.8
        }
      };

      const html = service.formatEmailHtml(notification);

      expect(html).toContain('<html>');
      expect(html).toContain('test-server');
      expect(html).toContain('Connection failed');
      expect(html).toContain('80.0%');
      expect(html).toContain('Exceeded consecutive failure threshold');
      expect(html).toContain('Exceeded failure rate threshold');
    });
  });

  describe('Webhook Notifications', () => {
    test('should send Slack webhook', async () => {
      const service = new NotificationService({
        webhooks: {
          slack: [{ name: 'test-slack', url: 'https://hooks.slack.com/test' }]
        },
        thresholds: { consecutiveFailures: 2 }
      });

      // Mock sendWebhook
      service.sendWebhook = jest.fn().mockResolvedValue({ statusCode: 200 });

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);

      const result = await service.notifySync({
        status: 'failure', serverName: 'server1', accountsFailed: 1,
        error: 'Test error'
      });

      expect(result.sent).toBe(true);
      expect(service.sendWebhook).toHaveBeenCalled();
      
      const webhookCall = service.sendWebhook.mock.calls[0];
      expect(webhookCall[0]).toBe('https://hooks.slack.com/test');
      expect(webhookCall[1]).toHaveProperty('blocks');
    });

    test('should send Discord webhook', async () => {
      const service = new NotificationService({
        webhooks: {
          discord: [{ name: 'test-discord', url: 'https://discord.com/api/webhooks/test' }]
        },
        thresholds: { consecutiveFailures: 2 }
      });

      service.sendWebhook = jest.fn().mockResolvedValue({ statusCode: 200 });

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);

      await service.notifySync({
        status: 'failure', serverName: 'server1', accountsFailed: 1,
        error: 'Test error'
      });

      expect(service.sendWebhook).toHaveBeenCalled();
      
      const webhookCall = service.sendWebhook.mock.calls[0];
      expect(webhookCall[1]).toHaveProperty('embeds');
      expect(webhookCall[1].embeds[0].color).toBe(15158332); // Red
    });

    test('should handle webhook failures gracefully', async () => {
      const service = new NotificationService({
        webhooks: {
          slack: [{ url: 'https://hooks.slack.com/test' }]
        },
        thresholds: { consecutiveFailures: 2 }
      });

      service.sendWebhook = jest.fn().mockRejectedValue(new Error('Webhook failed'));

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);

      const result = await service.notifySync({
        status: 'failure', serverName: 'server1', accountsFailed: 1,
        error: 'Test error'
      });

      // #171: a sole channel that failed to deliver must NOT report success.
      expect(result.sent).toBe(false);
      expect(result.reason).toBe('all_channels_failed');
      expect(result.results.slack[0].success).toBe(false);
      expect(result.results.slack[0].error).toBe('Webhook failed');
    });

  });

  describe('getStats', () => {
    test('should return notification statistics', () => {
      const service = new NotificationService();

      service.recordSyncResult('server1', false);
      service.recordSyncResult('server1', false);
      service.recordSyncResult('server2', true);

      service.lastNotificationTime['server1'] = Date.now() - (10 * 60 * 1000);
      service.notificationHistory['server1'] = [
        Date.now() - (10 * 60 * 1000),
        Date.now() - (40 * 60 * 1000)
      ];

      const stats = service.getStats();

      expect(stats.perServerStats['server1'].lastNotificationTime).toBeTruthy();
      expect(stats.notificationsSentLastHour).toBe(2);
      expect(stats.rateLimitRemaining).toBe(2); // maxPerHour(4) - sent(2)
      expect(stats.consecutiveFailuresByServer.server1).toBe(2);
      expect(stats.recentSyncsByServer.server1.failures).toBe(2);
      expect(stats.recentSyncsByServer.server2.successes).toBe(1);
    });

    test('should handle no notification history', () => {
      const service = new NotificationService();

      const stats = service.getStats();

      expect(stats.lastNotificationTime).toBeNull();
      expect(stats.notificationsSentLastHour).toBe(0);
      expect(stats.rateLimitRemaining).toBe(4);
    });
  });

  describe('notifySync forwards account details (#100)', () => {
    test('passes skippedAccounts (and synced/failed) through to the formatter', async () => {
      const service = new NotificationService(); // no channels → sends are no-ops
      const spy = jest.spyOn(MessageFormatter, 'formatSyncNotification');

      await service.notifySync({
        status: 'failure',
        serverName: "Main's Budget",
        duration: 1200,
        accountsProcessed: 0,
        accountsFailed: 1,
        succeededAccounts: [],
        failedAccounts: [{ name: 'SabadellSync', error: 'Rate limit exceeded.' }],
        skippedAccounts: [
          { name: 'Old Card', reason: 'closed' },
          { name: 'Mortgage', reason: 'not-linked' }
        ],
        error: '1 account(s) failed to sync',
        bypassThresholds: true // skip threshold/rate-limit gating for the test
      });

      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        skippedAccounts: [
          { name: 'Old Card', reason: 'closed' },
          { name: 'Mortgage', reason: 'not-linked' }
        ],
        failedAccounts: [{ name: 'SabadellSync', error: 'Rate limit exceeded.' }]
      }));

      spy.mockRestore();
    });
  });

  describe('sendGenericWebhooks (#111)', () => {
    const payload = { event: 'sync', status: 'success', server: 'B' };

    test('POSTs the payload to each configured URL with headers and content-type', async () => {
      const service = new NotificationService({
        webhooks: { generic: [
          { name: 'a', url: 'https://example.com/a', headers: { Authorization: 'Bearer x' } },
          { name: 'b', url: 'https://example.com/b', contentType: 'application/json' }
        ] }
      });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      const results = await service.sendGenericWebhooks(payload);

      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith('https://example.com/a', payload, { headers: { Authorization: 'Bearer x' }, contentType: undefined });
      expect(results).toEqual([{ name: 'a', success: true }, { name: 'b', success: true }]);
      spy.mockRestore();
    });

    test('a failing URL is captured, not thrown, and does not block others', async () => {
      const service = new NotificationService({
        webhooks: { generic: [{ name: 'bad', url: 'https://x/1' }, { name: 'ok', url: 'https://x/2' }] }
      });
      const spy = jest.spyOn(service, 'sendWebhook')
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ statusCode: 200 });

      const results = await service.sendGenericWebhooks(payload);
      expect(results[0]).toEqual({ name: 'bad', success: false, error: 'boom' });
      expect(results[1]).toEqual({ name: 'ok', success: true });
      spy.mockRestore();
    });

    test('no-op when no generic webhooks configured', async () => {
      const service = new NotificationService();
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({});
      expect(await service.sendGenericWebhooks(payload)).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe('sendNtfy (#112)', () => {
    const ntfy = { title: 'T', message: 'body', level: 'failure', tags: ['x'] };

    test('POSTs to the topic URL with Title/Priority/Tags and Bearer auth', async () => {
      const service = new NotificationService({
        ntfy: { enabled: true, url: 'https://ntfy.sh/topic', token: 'tk_123', tags: ['base'] }
      });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      const res = await service.sendNtfy(ntfy);

      expect(spy).toHaveBeenCalledTimes(1);
      const [url, body, opts] = spy.mock.calls[0];
      expect(url).toBe('https://ntfy.sh/topic');
      expect(body).toBe('body');
      expect(opts.contentType).toBe('text/plain');
      expect(opts.headers.Title).toBe('T');
      expect(opts.headers.Priority).toBe('high'); // failure -> priorityOnFailure default
      expect(opts.headers.Tags).toBe('x,base');
      expect(opts.headers.Authorization).toBe('Bearer tk_123');
      expect(res).toEqual({ success: true });
      spy.mockRestore();
    });

    test('success level uses priorityOnSuccess; no token means no Authorization header', async () => {
      const service = new NotificationService({
        ntfy: { enabled: true, url: 'https://ntfy.sh/topic', priorityOnSuccess: 'low' }
      });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      const opts = spy.mock.calls[0][2];
      expect(opts.headers.Priority).toBe('low');
      expect(opts.headers.Authorization).toBeUndefined();
      spy.mockRestore();
    });

    test('no-op when ntfy disabled or no URL', async () => {
      const disabled = new NotificationService({ ntfy: { enabled: false, url: 'https://ntfy.sh/t' } });
      const spy = jest.spyOn(disabled, 'sendWebhook').mockResolvedValue({});
      expect(await disabled.sendNtfy(ntfy)).toBeNull();
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  // Real HTTP-layer integration tests (sendWebhook is NOT mocked here) so the
  // header-encoding, Content-Length, and timeout behavior is actually exercised.
  describe('webhook HTTP layer (integration, #111/#112)', () => {
    const http = require('http');
    let server, received, baseUrl;

    beforeEach((done) => {
      received = [];
      server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => { received.push({ headers: req.headers, body }); res.writeHead(200); res.end('ok'); });
      });
      server.listen(0, '127.0.0.1', () => { baseUrl = `http://127.0.0.1:${server.address().port}`; done(); });
    });

    afterEach((done) => { server.close(done); });

    test('ntfy delivers with emoji/CJK in the title (Latin-1 header sanitized, no throw)', async () => {
      const service = new NotificationService({ ntfy: { enabled: true, url: `${baseUrl}/topic`, tags: ['日本'] } });
      const res = await service.sendNtfy({
        title: 'Sync Successful: 預算 café ✅',
        message: 'message body intact',
        level: 'success',
        tags: ['white_check_mark']
      });
      expect(res).toEqual({ success: true });
      expect(received).toHaveLength(1);
      // Header carries no character above Latin-1 (emoji/CJK stripped); never threw.
      expect(/[^\x00-\xff]/.test(received[0].headers.title)).toBe(false);
      expect(received[0].headers.title).toContain('Sync Successful:');
      expect(received[0].body).toBe('message body intact');
    });

    test('generic webhook: a user Content-Length header cannot truncate the body', async () => {
      const service = new NotificationService({
        webhooks: { generic: [{ name: 'g', url: `${baseUrl}/g`, headers: { 'content-length': '5', 'X-Custom': 'v' } }] }
      });
      const payload = { event: 'sync', note: 'x'.repeat(40) };
      const results = await service.sendGenericWebhooks(payload);
      expect(results).toEqual([{ name: 'g', success: true }]);
      // Full JSON body received, not truncated to 5 bytes; custom header passed through.
      expect(received[0].body).toBe(JSON.stringify(payload));
      expect(received[0].headers['x-custom']).toBe('v');
    });

    test('sendWebhook rejects on timeout when the endpoint never responds', async () => {
      const blackhole = http.createServer(() => { /* never responds */ });
      await new Promise(r => blackhole.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${blackhole.address().port}/`;
      const service = new NotificationService();
      await expect(service.sendWebhook(url, { a: 1 }, { timeout: 150 }))
        .rejects.toThrow(/timed out/);
      blackhole.close();
    });
  });

  // #294: a payee/account name in an embed or message must never ping
  // @everyone/@here/a user, with or without branding.
  describe('Discord allowed_mentions on non-templated senders (#294)', () => {
    const notification = { serverName: 'S', timestamp: 't', errorMessage: 'e', consecutiveFailures: 1, thresholds: { failureRate: 0, consecutiveExceeded: false, rateExceeded: false } };

    test.each([true, false])('sendDiscordFormattedWebhooks sends allowed_mentions parse [] (branding %s)', async (branding) => {
      const service = new NotificationService({ branding, webhooks: { discord: [{ name: 'd', url: 'https://discord.com/api/webhooks/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendDiscordFormattedWebhooks({ embeds: [] });
      expect(spy.mock.calls[0][1].allowed_mentions).toEqual({ parse: [] });
      spy.mockRestore();
    });

    test.each([true, false])('sendDiscordWebhooks sends allowed_mentions parse [] (branding %s)', async (branding) => {
      const service = new NotificationService({ branding, webhooks: { discord: [{ name: 'd', url: 'https://discord.com/api/webhooks/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendDiscordWebhooks(notification);
      expect(spy.mock.calls[0][1].allowed_mentions).toEqual({ parse: [] });
      spy.mockRestore();
    });
  });

  describe('notification icon branding (#114)', () => {
    const LOGO = 'actual-sync-icon.png';

    test('Slack payload carries username + icon_url', async () => {
      const service = new NotificationService({ webhooks: { slack: [{ name: 's', url: 'https://hooks.slack.com/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendSlackFormattedWebhooks({ text: 'hi', blocks: [] });
      const payload = spy.mock.calls[0][1];
      expect(payload.username).toBe('Actual-sync');
      expect(payload.icon_url).toContain(LOGO);
      spy.mockRestore();
    });

    test('Discord payload carries username + avatar_url', async () => {
      const service = new NotificationService({ webhooks: { discord: [{ name: 'd', url: 'https://discord.com/api/webhooks/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendDiscordFormattedWebhooks({ embeds: [] });
      const payload = spy.mock.calls[0][1];
      expect(payload.username).toBe('Actual-sync');
      expect(payload.avatar_url).toContain(LOGO);
      spy.mockRestore();
    });

    test('ntfy sends an Icon header (default project icon)', async () => {
      const service = new NotificationService({ ntfy: { enabled: true, url: 'https://ntfy.sh/t' } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      const headers = spy.mock.calls[0][2].headers;
      expect(headers.Icon).toContain(LOGO);
      spy.mockRestore();
    });

    test('ntfy Icon header honors a config override', async () => {
      const service = new NotificationService({ ntfy: { enabled: true, url: 'https://ntfy.sh/t', icon: 'https://example.com/custom.png' } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      expect(spy.mock.calls[0][2].headers.Icon).toBe('https://example.com/custom.png');
      spy.mockRestore();
    });

    test('ntfy omits the Icon header when icon is explicitly empty', async () => {
      const service = new NotificationService({ ntfy: { enabled: true, url: 'https://ntfy.sh/t', icon: '' } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      expect(spy.mock.calls[0][2].headers).not.toHaveProperty('Icon');
      spy.mockRestore();
    });

    test('ntfy Icon header is sanitized to Latin-1 (no ERR_INVALID_CHAR)', async () => {
      // A non-Latin-1 char in a custom icon URL must be stripped, not thrown on. (#1)
      const service = new NotificationService({ ntfy: { enabled: true, url: 'https://ntfy.sh/t', icon: 'https://x/icon-😀.png' } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      const icon = spy.mock.calls[0][2].headers.Icon;
      expect(icon).not.toContain('😀');
      expect(icon).toBe('https://x/icon-.png');
      spy.mockRestore();
    });

    test('ntfy warns when an icon URL is altered by sanitization', async () => {
      // Stripping a char silently changes the fetched URL — warn rather than
      // ship a corrupted link with no diagnostic. (#114)
      const service = new NotificationService({ ntfy: { enabled: true, url: 'https://ntfy.sh/t', icon: 'https://x/icon-😀.png' } });
      jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      const warn = jest.spyOn(service.logger, 'warn').mockImplementation(() => {});
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('invalid in an HTTP header'),
        expect.objectContaining({ removedChars: 2 })
      );
      warn.mockRestore();
    });

    test('legacy sendSlackWebhooks brands the payload (dashboard test path)', async () => {
      // The dashboard "test notification" button calls the legacy method; it must
      // brand identically to the formatted production path. (#114)
      const service = new NotificationService({ webhooks: { slack: [{ name: 's', url: 'https://hooks.slack.com/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendSlackWebhooks({ serverName: 'S', timestamp: 't', errorMessage: 'e', consecutiveFailures: 1, thresholds: { failureRate: 0, consecutiveExceeded: false, rateExceeded: false } });
      const payload = spy.mock.calls[0][1];
      expect(payload.username).toBe('Actual-sync');
      expect(payload.icon_url).toContain(LOGO);
      spy.mockRestore();
    });

    test('legacy sendDiscordWebhooks brands the payload (dashboard test path)', async () => {
      const service = new NotificationService({ webhooks: { discord: [{ name: 'd', url: 'https://discord.com/api/webhooks/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendDiscordWebhooks({ serverName: 'S', timestamp: 't', errorMessage: 'e', consecutiveFailures: 1, thresholds: { failureRate: 0, consecutiveExceeded: false, rateExceeded: false } });
      const payload = spy.mock.calls[0][1];
      expect(payload.username).toBe('Actual-sync');
      expect(payload.avatar_url).toContain(LOGO);
      spy.mockRestore();
    });
  });

  describe('notification branding opt-out (#114)', () => {
    test('branding:false leaves Slack payload identity untouched', async () => {
      const service = new NotificationService({ branding: false, webhooks: { slack: [{ name: 's', url: 'https://hooks.slack.com/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendSlackFormattedWebhooks({ text: 'hi', blocks: [] });
      const payload = spy.mock.calls[0][1];
      expect(payload).not.toHaveProperty('username');
      expect(payload).not.toHaveProperty('icon_url');
      spy.mockRestore();
    });

    test('branding:false leaves Discord payload identity untouched', async () => {
      const service = new NotificationService({ branding: false, webhooks: { discord: [{ name: 'd', url: 'https://discord.com/api/webhooks/x' }] } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendDiscordFormattedWebhooks({ embeds: [] });
      const payload = spy.mock.calls[0][1];
      expect(payload).not.toHaveProperty('username');
      expect(payload).not.toHaveProperty('avatar_url');
      spy.mockRestore();
    });

    test('branding:false makes ntfy omit the Icon header by default', async () => {
      // No default project icon => no external GitHub fetch on air-gapped ntfy.
      const service = new NotificationService({ branding: false, ntfy: { enabled: true, url: 'https://ntfy.sh/t' } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      expect(spy.mock.calls[0][2].headers).not.toHaveProperty('Icon');
      spy.mockRestore();
    });

    test('branding:false still honors an explicit ntfy icon override', async () => {
      const service = new NotificationService({ branding: false, ntfy: { enabled: true, url: 'https://ntfy.sh/t', icon: 'https://example.com/custom.png' } });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendNtfy({ title: 'T', message: 'm', level: 'success', tags: [] });
      expect(spy.mock.calls[0][2].headers.Icon).toBe('https://example.com/custom.png');
      spy.mockRestore();
    });
  });

  // ---------------------------------------------------------------------------
  // notifyOnSuccess channel gate (#169)
  // ---------------------------------------------------------------------------
  describe('shouldNotifyChannel (#169)', () => {
    describe('mode x status matrix', () => {
      const CASES = [
        // [mode, status, expected]
        ['always', 'success', true],
        ['always', 'partial', true],
        ['always', 'failure', true],
        ['errors_only', 'success', false],
        ['errors_only', 'partial', true],
        ['errors_only', 'failure', true],
        ['never', 'success', false],
        ['never', 'partial', false],
        ['never', 'failure', false]
      ];

      test.each(CASES)('%s + %s -> %s', (mode, status, expected) => {
        const service = new NotificationService({ notifyOnSuccess: mode });
        expect(service.shouldNotifyChannel('email', status)).toBe(expected);
      });
    });

    describe('resolution precedence', () => {
      test('per-channel value overrides the global default', () => {
        const service = new NotificationService({
          notifyOnSuccess: 'errors_only',
          email: { notifyOnSuccess: 'always' }
        });
        expect(service.shouldNotifyChannel('email', 'success')).toBe(true);
      });

      test('global default applies when the channel sets nothing', () => {
        const service = new NotificationService({ notifyOnSuccess: 'errors_only' });
        expect(service.shouldNotifyChannel('email', 'success')).toBe(false);
        expect(service.shouldNotifyChannel('ntfy', 'success')).toBe(false);
        expect(service.shouldNotifyChannel('telegram', 'success')).toBe(false);
      });

      test('global cannot override an explicit per-channel value', () => {
        const service = new NotificationService({
          notifyOnSuccess: 'always',
          email: { notifyOnSuccess: 'never' }
        });
        expect(service.shouldNotifyChannel('email', 'failure')).toBe(false);
      });

      test('defaults to always when nothing is configured anywhere', () => {
        const service = new NotificationService();
        expect(service.shouldNotifyChannel('email', 'success')).toBe(true);
        expect(service.shouldNotifyChannel('email', 'partial')).toBe(true);
        expect(service.shouldNotifyChannel('email', 'failure')).toBe(true);
      });

      test('treats an undefined per-channel value as unset rather than invalid', () => {
        const service = new NotificationService({
          notifyOnSuccess: 'errors_only',
          email: { notifyOnSuccess: undefined }
        });
        expect(service.shouldNotifyChannel('email', 'success')).toBe(false);
      });
    });

    describe('per-webhook-entry overrides', () => {
      test('uses the entry value when provided', () => {
        const service = new NotificationService({ notifyOnSuccess: 'always' });
        expect(service.shouldNotifyChannel('slack', 'success', { notifyOnSuccess: 'never' })).toBe(false);
      });

      test('falls back to the global default when the entry sets nothing', () => {
        const service = new NotificationService({ notifyOnSuccess: 'errors_only' });
        expect(service.shouldNotifyChannel('slack', 'success', { name: 'ops' })).toBe(false);
        expect(service.shouldNotifyChannel('slack', 'failure', { name: 'ops' })).toBe(true);
      });
    });

    describe('activity_only (#392)', () => {
      const service = () => new NotificationService({ notifyOnSuccess: 'activity_only' });

      test('success with an imported transaction sends', () => {
        expect(service().shouldNotifyChannel('ntfy', 'success', undefined, { transactionsAdded: 2 })).toBe(true);
      });

      test('success with only an updated transaction sends', () => {
        expect(service().shouldNotifyChannel('ntfy', 'success', undefined, { transactionsAdded: 0, transactionsUpdated: 1 })).toBe(true);
      });

      test('success with no activity is suppressed', () => {
        expect(service().shouldNotifyChannel('ntfy', 'success', undefined, { transactionsAdded: 0, transactionsUpdated: 0 })).toBe(false);
      });

      test('success with no counts at all is suppressed (older api)', () => {
        expect(service().shouldNotifyChannel('ntfy', 'success')).toBe(false);
      });

      test.each(['partial', 'failure'])('%s with no activity still sends', (status) => {
        expect(service().shouldNotifyChannel('ntfy', status, undefined, { transactionsAdded: 0 })).toBe(true);
      });

      test('startup is not filtered', () => {
        expect(service().shouldNotifyChannel('ntfy', 'startup', undefined, undefined)).toBe(true);
      });

      test('a per-entry activity_only overrides a global always', () => {
        const s = new NotificationService({ notifyOnSuccess: 'always' });
        expect(s.shouldNotifyChannel('slack', 'success', { notifyOnSuccess: 'activity_only' }, { transactionsAdded: 0 })).toBe(false);
      });

      test('is not listed as muted', () => {
        const s = new NotificationService({
          notifyOnSuccess: 'activity_only',
          email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] }
        });
        expect(s.mutedChannels()).toEqual([]);
      });
    });

    describe('startup notifications', () => {
      test('errors_only does not suppress startup (no sync status to filter on)', () => {
        const service = new NotificationService({ notifyOnSuccess: 'errors_only' });
        expect(service.shouldNotifyChannel('email', 'startup')).toBe(true);
      });

      test('never suppresses startup', () => {
        const service = new NotificationService({ notifyOnSuccess: 'never' });
        expect(service.shouldNotifyChannel('email', 'startup')).toBe(false);
      });
    });
  });

  // Upgrade-path trap: before #169 `notifyOnSuccess` gated nothing, so a config
  // already carrying "never" kept receiving everything, failures included. Now it
  // receives nothing. The name reads like "never notify on success" (= errors_only),
  // which is very likely what such a user meant — so surface it loudly at startup
  // rather than letting failure alerts vanish on a minor upgrade.
  describe('muted-channel startup warning (#169)', () => {
    // The call site, not just the helper. A mutation stubbing the constructor's
    // `if (muted.length > 0)` branch left the whole suite green — mutedChannels()
    // was covered, the warning that uses it was not.
    //
    // createLogger is destructured at module load, so the module has to be
    // re-required inside isolateModules for a mock to take effect.
    function constructWithMockedLogger(config) {
      const warn = jest.fn();
      jest.isolateModules(() => {
        jest.doMock('../lib/logger', () => ({
          createLogger: () => ({ error: jest.fn(), warn, info: jest.fn(), debug: jest.fn() })
        }));
        const { NotificationService: Isolated } = require('../services/notificationService');
        new Isolated(config);
      });
      jest.dontMock('../lib/logger');
      return warn;
    }

    test('the constructor warns, naming the muted channels', () => {
      const warn = constructWithMockedLogger({
        notifyOnSuccess: 'never',
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] }
      });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('NOT notify on failures'),
        expect.objectContaining({ channels: expect.arrayContaining(['email']) })
      );
    });

    test('the constructor stays quiet when nothing is muted', () => {
      const warn = constructWithMockedLogger({
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] }
      });

      expect(warn).not.toHaveBeenCalled();
    });

    test('reports a channel muted by the global default', () => {
      const service = new NotificationService({
        notifyOnSuccess: 'never',
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] }
      });
      expect(service.mutedChannels()).toContain('email');
    });

    test('reports a channel muted by its own override', () => {
      const service = new NotificationService({
        ntfy: { enabled: true, url: 'https://ntfy.test/t', notifyOnSuccess: 'never' }
      });
      expect(service.mutedChannels()).toContain('ntfy');
    });

    test('names the individual webhook entry that is muted', () => {
      const service = new NotificationService({
        webhooks: { slack: [{ name: 'ops', url: 'https://slack.test/h', notifyOnSuccess: 'never' }] }
      });
      expect(service.mutedChannels()).toContain('webhooks.slack[ops]');
    });

    test('does not report channels that are simply not enabled', () => {
      const service = new NotificationService({
        notifyOnSuccess: 'never',
        email: { enabled: false },
        ntfy: { enabled: false }
      });
      expect(service.mutedChannels()).toEqual([]);
    });

    test('does not report anything when nothing is muted', () => {
      const service = new NotificationService({
        notifyOnSuccess: 'errors_only',
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] },
        webhooks: { discord: [{ name: 'd', url: 'https://discord.test/h' }] }
      });
      expect(service.mutedChannels()).toEqual([]);
    });
  });

  // The legacy senders back the dashboard "test notification" button. #169 made
  // `enabled` settable on slack/discord entries for the first time (it was
  // rejected by additionalProperties:false before), and the docs now promise
  // "enabled: false still wins over everything" — which these paths broke.
  describe('legacy senders honour enabled:false (#169)', () => {
    // Shape the dashboard test-notification route actually passes (healthCheck.js).
    const testNotification = {
      serverName: 'S1',
      errorMessage: 'test',
      errorCode: 'TEST',
      timestamp: '2026-01-01T00:00:00.000Z',
      correlationId: 'abc',
      context: {},
      consecutiveFailures: 1,
      thresholds: {
        consecutiveExceeded: false,
        rateExceeded: false,
        failureRate: 0,
        consecutiveFailures: 1
      }
    };

    test('sendSlackWebhooks skips a disabled entry', async () => {
      const service = new NotificationService({
        webhooks: {
          slack: [
            { name: 'on', url: 'https://slack.test/on' },
            { name: 'off', url: 'https://slack.test/off', enabled: false }
          ]
        }
      });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendSlackWebhooks(testNotification);
      expect(spy.mock.calls.map(c => c[0])).toEqual(['https://slack.test/on']);
    });

    test('sendDiscordWebhooks skips a disabled entry', async () => {
      const service = new NotificationService({
        webhooks: {
          discord: [
            { name: 'on', url: 'https://discord.test/on' },
            { name: 'off', url: 'https://discord.test/off', enabled: false }
          ]
        }
      });
      const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      await service.sendDiscordWebhooks(testNotification);
      expect(spy.mock.calls.map(c => c[0])).toEqual(['https://discord.test/on']);
    });
  });

  // #171: notifySync() reported success unconditionally, so a run where every
  // transport failed was indistinguishable from one where all succeeded. Grepping
  // "Sync notification sent" to confirm alerting works gave a false positive
  // exactly when it mattered — during an outage also breaking the transport.
  describe('delivery-outcome honesty (#171)', () => {
    function service() {
      return new NotificationService({
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] },
        ntfy: { enabled: true, url: 'https://ntfy.test/t' },
        webhooks: { generic: [{ name: 'g', url: 'https://generic.test/h' }] },
        thresholds: { consecutiveFailures: 1 },
        rateLimit: { minIntervalMinutes: 0, maxPerHour: 100 }
      });
    }

    const syncArgs = { status: 'success', serverName: 'S1', duration: 1, accountsProcessed: 1 };

    test('reports not-sent when every channel fails', async () => {
      const s = service();
      mockTransporter.sendMail.mockRejectedValue(new Error('smtp down'));
      jest.spyOn(s, 'sendWebhook').mockRejectedValue(new Error('ECONNREFUSED'));

      const result = await s.notifySync(syncArgs);

      expect(result.sent).toBe(false);
      expect(result.reason).toBe('all_channels_failed');
    });

    test('a total delivery failure is distinguishable from a muted run', async () => {
      const muted = new NotificationService({
        notifyOnSuccess: 'never',
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] }
      });
      const result = await muted.notifySync(syncArgs);
      expect(result.reason).toBe('channels_muted');
    });

    test('reports sent when every channel succeeds', async () => {
      const s = service();
      jest.spyOn(s, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      const result = await s.notifySync(syncArgs);

      expect(result.sent).toBe(true);
      expect(result.reason).toBeUndefined();
    });

    test('reports sent when at least one channel succeeds', async () => {
      const s = service();
      mockTransporter.sendMail.mockRejectedValue(new Error('smtp down'));
      jest.spyOn(s, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      const result = await s.notifySync(syncArgs);

      expect(result.sent).toBe(true);
    });

    test('startup reports not-sent when every channel fails', async () => {
      const s = service();
      mockTransporter.sendMail.mockRejectedValue(new Error('smtp down'));
      jest.spyOn(s, 'sendWebhook').mockRejectedValue(new Error('ECONNREFUSED'));

      const result = await s.sendStartupNotification({ version: '1.0.0', serverNames: 'S1' });

      expect(result.sent).toBe(false);
      expect(result.reason).toBe('all_channels_failed');
    });

    // Round-2 review: the `attempted > 0` conjunct left a hole. Two senders return
    // null — the value read as "not attempted" — on real MISCONFIGURATION rather
    // than on "channel off": sendFormattedEmail with an empty `to`, and sendNtfy
    // with an empty `url`. Both are schema-valid, so the likeliest real-world
    // path to a dropped notification still reported success.
    test('an enabled email channel with no recipients is not reported as sent', async () => {
      const s = new NotificationService({ email: { enabled: true, from: 'a@b.c', to: [] } });
      const result = await s.notifySync(syncArgs);
      expect(result.sent).toBe(false);
    });

    test('an enabled ntfy channel with no url is not reported as sent', async () => {
      const s = new NotificationService({ ntfy: { enabled: true, url: '' } });
      const result = await s.notifySync(syncArgs);
      expect(result.sent).toBe(false);
    });

    test('no configured channels at all is not reported as sent', async () => {
      const s = new NotificationService({});
      const result = await s.notifySync(syncArgs);
      expect(result.sent).toBe(false);
      expect(result.reason).toBe('no_channels_delivered');
    });

    // Round-3 review: "no channels configured" is a legitimate deployment and
    // belongs at DEBUG, but an ENABLED channel that produced zero attempts means
    // nobody was alerted — and both notifySync call sites discard the return
    // value, so DEBUG would be the only trace of a failure reaching no one.
    const NO_CHANNEL_MSG = 'No live notification channel for this status';
    const spyLogger = (s) => {
      s.logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
      return s;
    };

    test('zero attempts from an enabled channel is a warning, not a debug line', async () => {
      const s = spyLogger(new NotificationService({ email: { enabled: true, from: 'a@b.c', to: [] } }));

      await s.notifySync({ ...syncArgs, status: 'failure', accountsFailed: 1, bypassThresholds: true });

      expect(s.logger.warn).toHaveBeenCalledWith(NO_CHANNEL_MSG, expect.anything());
    });

    test('zero attempts with nothing configured stays at debug', async () => {
      const s = spyLogger(new NotificationService({}));

      await s.notifySync(syncArgs);

      expect(s.logger.warn).not.toHaveBeenCalled();
      expect(s.logger.debug).toHaveBeenCalledWith(NO_CHANNEL_MSG, expect.anything());
    });

    // Round-4 review: enabledChannelCount() asked "is this channel switched on?"
    // when the level decision needs "switched on AND permitted for this status".
    // A per-channel or per-entry errors_only does not trip the channels_muted
    // early return (anyActive consults the mode only, never enablement), so every
    // SUCCESSFUL sync warned — punishing users for following the documented cure
    // for notification noise.
    test('a per-channel errors_only does not warn on a successful sync', async () => {
      const s = spyLogger(new NotificationService({
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'], notifyOnSuccess: 'errors_only' }
      }));

      await s.notifySync(syncArgs);

      expect(s.logger.warn).not.toHaveBeenCalled();
    });

    test('a per-entry errors_only does not warn on a successful sync', async () => {
      const s = spyLogger(new NotificationService({
        webhooks: { slack: [{ name: 's', url: 'https://slack.test/h', notifyOnSuccess: 'errors_only' }] }
      }));

      await s.notifySync(syncArgs);

      expect(s.logger.warn).not.toHaveBeenCalled();
    });

    test('an enabled-but-undeliverable channel still warns on a failure', async () => {
      const s = spyLogger(new NotificationService({
        email: { enabled: true, from: 'a@b.c', to: [], notifyOnSuccess: 'errors_only' }
      }));

      await s.notifySync({ ...syncArgs, status: 'failure', accountsFailed: 1, bypassThresholds: true });

      expect(s.logger.warn).toHaveBeenCalledWith(NO_CHANNEL_MSG, expect.anything());
    });

    test('nothing-attempted is distinguishable from every-channel-failed', async () => {
      const nothing = new NotificationService({});
      const failed = service();
      mockTransporter.sendMail.mockRejectedValue(new Error('smtp down'));
      jest.spyOn(failed, 'sendWebhook').mockRejectedValue(new Error('ECONNREFUSED'));

      expect((await nothing.notifySync(syncArgs)).reason).toBe('no_channels_delivered');
      expect((await failed.notifySync(syncArgs)).reason).toBe('all_channels_failed');
    });

    // Round-2 review, and the more dangerous of the two: updateRateLimitTracking()
    // ran before the outcome was known, so a failure that reached NOBODY still
    // consumed the hourly slot. The next failure — with a healthy transport — was
    // then refused as rate-limited. A genuine failure alert, silently dropped.
    // A real interval, so checkRateLimit() can actually refuse — with the helper's
    // minIntervalMinutes:0 these assertions would pass no matter what the code did.
    function rateLimited() {
      return new NotificationService({
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] },
        thresholds: { consecutiveFailures: 1 },
        rateLimit: { minIntervalMinutes: 15, maxPerHour: 4 }
      });
    }

    test('an undelivered failure does not consume the rate-limit budget', async () => {
      const s = rateLimited();
      mockTransporter.sendMail.mockRejectedValue(new Error('smtp down'));
      s.recordSyncResult('S1', false);

      const first = await s.notifySync({ ...syncArgs, status: 'failure', accountsFailed: 1 });
      expect(first.sent).toBe(false);

      // The transport recovers; the next failure must still be allowed through.
      expect(s.checkRateLimit('S1')).toBe(true);
    });

    test('a delivered failure still consumes the rate-limit budget', async () => {
      const s = rateLimited();
      s.recordSyncResult('S1', false);

      await s.notifySync({ ...syncArgs, status: 'failure', accountsFailed: 1 });

      expect(s.checkRateLimit('S1')).toBe(false);
    });

    test('rate-limit tracking on failures is unchanged by the outcome check', async () => {
      const s = service();
      jest.spyOn(s, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      const trackSpy = jest.spyOn(s, 'updateRateLimitTracking');
      s.recordSyncResult('S1', false);

      await s.notifySync({ ...syncArgs, status: 'failure', accountsFailed: 1 });

      expect(trackSpy).toHaveBeenCalledWith('S1');
    });
  });

  // #174: the constructor always materialises config.telegram, so
  // `this.config.telegram || this.config.webhooks?.telegram?.[0]` never reached
  // the fallback — the schema-supported webhooks.telegram shape silently
  // delivered nothing, reporting only a DEBUG "not configured".
  describe('legacy webhooks.telegram delivers (#174)', () => {
    const entry = { name: 'legacy', botToken: '999:ZZZ', chatId: '42' };

    test('sends via a webhooks.telegram entry when the top-level block is absent', async () => {
      const s = new NotificationService({ webhooks: { telegram: [entry] } });
      const spy = jest.spyOn(s, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      const ok = await s.sendTelegramMessage('hello');

      expect(ok).toBe(true);
      expect(spy.mock.calls[0][0]).toContain('999:ZZZ');
    });

    test('the top-level block wins when it is enabled', async () => {
      const s = new NotificationService({
        telegram: { enabled: true, botToken: '111:AAA', chatId: '1' },
        webhooks: { telegram: [entry] }
      });
      const spy = jest.spyOn(s, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      await s.sendTelegramMessage('hello');

      expect(spy.mock.calls[0][0]).toContain('111:AAA');
    });

    test('a disabled top-level block falls through to the webhook entry', async () => {
      const s = new NotificationService({
        telegram: { enabled: false, botToken: '111:AAA', chatId: '1' },
        webhooks: { telegram: [entry] }
      });
      const spy = jest.spyOn(s, 'sendWebhook').mockResolvedValue({ statusCode: 200 });

      await s.sendTelegramMessage('hello');

      expect(spy.mock.calls[0][0]).toContain('999:ZZZ');
    });

    test('no telegram configured at all still returns false', async () => {
      const s = new NotificationService({});
      expect(await s.sendTelegramMessage('hello')).toBe(false);
    });

    test('an empty webhooks.telegram array returns false without throwing', async () => {
      const s = new NotificationService({ webhooks: { telegram: [] } });
      expect(await s.sendTelegramMessage('hello')).toBe(false);
    });
  });

  describe('notifyOnSuccess dispatch gate (#169)', () => {
    const URLS = {
      slack: 'https://slack.test/hook',
      discord: 'https://discord.test/hook',
      generic: 'https://generic.test/hook',
      ntfy: 'https://ntfy.test/topic'
    };

    /** Build a service with all six sinks enabled and distinct, identifiable URLs. */
    function allSinks(overrides = {}) {
      return new NotificationService({
        email: { enabled: true, from: 'a@b.c', to: ['d@e.f'] },
        telegram: { enabled: true, botToken: '123:ABC', chatId: '1' },
        ntfy: { enabled: true, url: URLS.ntfy },
        webhooks: {
          slack: [{ name: 's', url: URLS.slack }],
          discord: [{ name: 'd', url: URLS.discord }],
          generic: [{ name: 'g', url: URLS.generic }]
        },
        thresholds: { consecutiveFailures: 1 },
        rateLimit: { minIntervalMinutes: 0, maxPerHour: 100 },
        ...overrides
      });
    }

    /** Spy every transport and report which sinks actually fired. */
    function spyTransports(service) {
      const webhookSpy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
      const telegramSpy = jest.spyOn(service, 'sendTelegramMessage').mockResolvedValue(true);
      return {
        webhookSpy,
        telegramSpy,
        fired() {
          const urls = webhookSpy.mock.calls.map(c => c[0]);
          return {
            email: mockTransporter.sendMail.mock.calls.length > 0,
            slack: urls.includes(URLS.slack),
            discord: urls.includes(URLS.discord),
            generic: urls.includes(URLS.generic),
            ntfy: urls.includes(URLS.ntfy),
            telegram: telegramSpy.mock.calls.length > 0
          };
        }
      };
    }

    async function runSync(service, status, extra = {}) {
      // A failure only clears the pre-existing threshold gate once one has been recorded.
      if (status === 'failure') service.recordSyncResult('S1', false);
      return service.notifySync({
        status,
        serverName: 'S1',
        duration: 100,
        accountsProcessed: 1,
        accountsFailed: status === 'success' ? 0 : 1,
        ...extra
      });
    }

    const SINKS = ['email', 'slack', 'discord', 'generic', 'ntfy', 'telegram'];

    test('a long per-account list is capped to the Telegram limit (#427)', async () => {
      const service = allSinks({ notifyOnSuccess: 'always' });
      const t = spyTransports(service);
      const accountResults = Array.from({ length: 400 }, (_, i) => ({
        id: `a${i}`, name: `Account with a fairly long name ${i}`,
        status: 'synced', added: i, updated: 0, countsKnown: true
      }));
      const succeededAccounts = accountResults.map(a => a.name);
      await runSync(service, 'success', { accountsProcessed: 400, succeededAccounts, accountResults });
      const text = t.telegramSpy.mock.calls[0][0];
      expect(text).toContain("Account with a fairly long name 0");
      expect([...text].length).toBeLessThanOrEqual(4096);
    });

    describe('always sends on every status', () => {
      test.each(['success', 'partial', 'failure'])('%s', async (status) => {
        const service = allSinks({ notifyOnSuccess: 'always' });
        const t = spyTransports(service);
        await runSync(service, status);
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
      });
    });

    describe('errors_only suppresses success on every sink', () => {
      test('success is suppressed everywhere', async () => {
        const service = allSinks({ notifyOnSuccess: 'errors_only' });
        const t = spyTransports(service);
        await runSync(service, 'success');
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(false));
      });

      test.each(['partial', 'failure'])('%s still sends everywhere', async (status) => {
        const service = allSinks({ notifyOnSuccess: 'errors_only' });
        const t = spyTransports(service);
        await runSync(service, status);
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
      });
    });

    describe('activity_only gates success on transaction counts (#392)', () => {
      test('success with activity sends everywhere', async () => {
        const service = allSinks({ notifyOnSuccess: 'activity_only' });
        const t = spyTransports(service);
        await runSync(service, 'success', { transactionsAdded: 2 });
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
      });

      test('success with no activity is suppressed everywhere', async () => {
        const service = allSinks({ notifyOnSuccess: 'activity_only' });
        const t = spyTransports(service);
        const result = await runSync(service, 'success', { transactionsAdded: 0, transactionsUpdated: 0 });
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(false));
        expect(result.sent).toBe(false);
      });

      test.each(['partial', 'failure'])('%s with no activity still sends everywhere', async (status) => {
        const service = allSinks({ notifyOnSuccess: 'activity_only' });
        const t = spyTransports(service);
        await runSync(service, status, { transactionsAdded: 0, transactionsUpdated: 0 });
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
      });
    });

    describe('never suppresses every status on every sink', () => {
      test.each(['success', 'partial', 'failure'])('%s', async (status) => {
        const service = allSinks({ notifyOnSuccess: 'never' });
        const t = spyTransports(service);
        await runSync(service, status);
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(false));
      });
    });

    describe('per-sink independence', () => {
      test('never on email leaves the other five sending', async () => {
        const service = allSinks({
          notifyOnSuccess: 'always',
          email: { enabled: true, from: 'a@b.c', to: ['d@e.f'], notifyOnSuccess: 'never' }
        });
        const t = spyTransports(service);
        await runSync(service, 'success');
        const fired = t.fired();
        expect(fired.email).toBe(false);
        ['slack', 'discord', 'generic', 'ntfy', 'telegram'].forEach(s => expect(fired[s]).toBe(true));
      });

      test('never on ntfy leaves email sending', async () => {
        const service = allSinks({
          notifyOnSuccess: 'always',
          ntfy: { enabled: true, url: URLS.ntfy, notifyOnSuccess: 'never' }
        });
        const t = spyTransports(service);
        await runSync(service, 'success');
        expect(t.fired().ntfy).toBe(false);
        expect(t.fired().email).toBe(true);
      });
    });

    describe('mixed webhook arrays', () => {
      function mixed() {
        return new NotificationService({
          notifyOnSuccess: 'always',
          webhooks: {
            slack: [
              { name: 'a', url: 'https://slack.test/always', notifyOnSuccess: 'always' },
              { name: 'e', url: 'https://slack.test/errors', notifyOnSuccess: 'errors_only' },
              { name: 'n', url: 'https://slack.test/never', notifyOnSuccess: 'never' }
            ]
          },
          thresholds: { consecutiveFailures: 1 },
          rateLimit: { minIntervalMinutes: 0, maxPerHour: 100 }
        });
      }

      test('success reaches only the always entry', async () => {
        const service = mixed();
        const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
        await runSync(service, 'success');
        expect(spy.mock.calls.map(c => c[0])).toEqual(['https://slack.test/always']);
      });

      test('partial reaches the always and errors_only entries', async () => {
        const service = mixed();
        const spy = jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
        await runSync(service, 'partial');
        expect(spy.mock.calls.map(c => c[0])).toEqual([
          'https://slack.test/always',
          'https://slack.test/errors'
        ]);
      });

      test('per-entry results still carry the entry name', async () => {
        const service = mixed();
        jest.spyOn(service, 'sendWebhook').mockResolvedValue({ statusCode: 200 });
        const result = await runSync(service, 'success');
        expect(result.results.slack).toEqual([{ name: 'a', success: true }]);
      });
    });

    describe('interaction with the pre-existing failure gates', () => {
      test('bypassThresholds overrides never so a test notification always sends', async () => {
        const service = allSinks({ notifyOnSuccess: 'never' });
        const t = spyTransports(service);
        await runSync(service, 'failure', { bypassThresholds: true });
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
      });

      test('bypassThresholds does not resurrect a disabled channel', async () => {
        const service = allSinks({
          notifyOnSuccess: 'never',
          email: { enabled: false, from: 'a@b.c', to: ['d@e.f'] }
        });
        const t = spyTransports(service);
        await runSync(service, 'failure', { bypassThresholds: true });
        expect(t.fired().email).toBe(false);
      });

      test('a muted failure does not consume the rate-limit budget', async () => {
        const service = allSinks({ notifyOnSuccess: 'never' });
        spyTransports(service);
        const trackSpy = jest.spyOn(service, 'updateRateLimitTracking');
        await runSync(service, 'failure');
        expect(trackSpy).not.toHaveBeenCalled();
      });

      test('thresholds still gate failures ahead of the channel gate', async () => {
        const service = allSinks({
          notifyOnSuccess: 'errors_only',
          thresholds: { consecutiveFailures: 5 }
        });
        spyTransports(service);
        const result = await service.notifySync({
          status: 'failure', serverName: 'S1', duration: 1, accountsFailed: 1
        });
        expect(result.reason).toBe('thresholds_not_exceeded');
      });

      test('a fully muted sync reports a distinct reason and never formats a message', async () => {
        const service = allSinks({ notifyOnSuccess: 'never' });
        spyTransports(service);
        const formatSpy = jest.spyOn(MessageFormatter, 'formatSyncNotification');
        const result = await runSync(service, 'success');
        expect(result.sent).toBe(false);
        expect(result.reason).toBe('channels_muted');
        expect(formatSpy).not.toHaveBeenCalled();
        formatSpy.mockRestore();
      });
    });

    describe('startup notifications', () => {
      test('errors_only still sends startup on every sink', async () => {
        const service = allSinks({ notifyOnSuccess: 'errors_only' });
        const t = spyTransports(service);
        await service.sendStartupNotification({ version: '1.0.0', serverNames: 'S1' });
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
      });

      test('never suppresses startup on every sink', async () => {
        const service = allSinks({ notifyOnSuccess: 'never' });
        const t = spyTransports(service);
        await service.sendStartupNotification({ version: '1.0.0', serverNames: 'S1' });
        SINKS.forEach(sink => expect(t.fired()[sink]).toBe(false));
      });

      // Caught by running the service: with everything muted the startup path
      // still reported success, and syncService logged "Startup notifications sent
      // to all channels" when nothing had been sent. An operator reading that log
      // would believe their channels were working.
      test('a fully muted startup reports it was not sent', async () => {
        const service = allSinks({ notifyOnSuccess: 'never' });
        spyTransports(service);
        const result = await service.sendStartupNotification({ version: '1.0.0', serverNames: 'S1' });
        expect(result.sent).toBe(false);
        expect(result.reason).toBe('channels_muted');
      });

      test('a startup that does reach a channel still reports sent', async () => {
        const service = allSinks({ notifyOnSuccess: 'errors_only' });
        spyTransports(service);
        const result = await service.sendStartupNotification({ version: '1.0.0', serverNames: 'S1' });
        expect(result.sent).toBe(true);
      });
    });

    describe('backward compatibility', () => {
      test('a config with no notifyOnSuccess anywhere notifies on every status', async () => {
        for (const status of ['success', 'partial', 'failure']) {
          const service = allSinks();
          const t = spyTransports(service);
          await runSync(service, status);
          SINKS.forEach(sink => expect(t.fired()[sink]).toBe(true));
        }
      });
    });
  });
  describe('webhook failure logs never carry the URL (#431)', () => {
    const notification = { serverName: 'S', timestamp: 't', errorMessage: 'e', consecutiveFailures: 1, thresholds: { failureRate: 0, consecutiveExceeded: false, rateExceeded: false } };
    const SLACK = 'https://hooks.slack.com/services/T0AAA/B0BBB/SECRETslacktoken';
    const DISCORD = 'https://discord.com/api/webhooks/123456789/SECRETdiscordtoken';

    test('two unnamed slack webhooks, second 404s: log line labels it slack#1', async () => {
      const service = new NotificationService({ webhooks: { slack: [{ url: SLACK }, { url: SLACK + 'B' }] } });
      const err = new Error('Webhook failed with status 404: nope');
      err.statusCode = 404;
      jest.spyOn(service, 'sendWebhook').mockResolvedValueOnce({ statusCode: 200 }).mockRejectedValueOnce(err);
      const error = jest.spyOn(service.logger, 'error').mockImplementation(() => {});
      await service.sendSlackWebhooks(notification);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][1]).toEqual(expect.objectContaining({ channel: 'slack', label: 'slack#1', statusCode: 404 }));
      expect(JSON.stringify(error.mock.calls)).not.toContain('SECRETslacktoken');
    });

    test('mutedChannels labels an unnamed generic webhook by index, never its URL', () => {
      const url = 'https://ha.example/api/webhook/HASECRETID';
      const service = new NotificationService({ webhooks: { generic: [{ url, notifyOnSuccess: 'never' }] } });
      const muted = service.mutedChannels();
      expect(muted).toEqual(['webhooks.generic[generic#0]']);
      expect(JSON.stringify(muted)).not.toContain('HASECRETID');
    });

    test('sendWebhook timeout error carries code ETIMEDOUT', async () => {
      const server = require('http').createServer(() => {});
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const service = new NotificationService({});
      try {
        await expect(service.sendWebhook(`http://127.0.0.1:${server.address().port}/x`, {}, { timeout: 50 }))
          .rejects.toMatchObject({ code: 'ETIMEDOUT' });
      } finally {
        server.closeAllConnections?.();
        await new Promise(r => server.close(r));
      }
    });

    test.each([
      ['slack', 'sendSlackWebhooks', SLACK, 'SECRETslacktoken'],
      ['discord', 'sendDiscordWebhooks', DISCORD, 'SECRETdiscordtoken']
    ])('%s failure log has channel and status, not the unnamed webhook URL', async (channel, method, url, secret) => {
      const service = new NotificationService({ webhooks: { [channel]: [{ url }] } });
      const err = new Error('Webhook failed with status 404: nope');
      err.statusCode = 404;
      jest.spyOn(service, 'sendWebhook').mockRejectedValue(err);
      const error = jest.spyOn(service.logger, 'error').mockImplementation(() => {});
      await service[method](notification);
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).not.toContain(secret);
      expect(logged).not.toContain(url);
      expect(error.mock.calls[0][1]).toEqual(expect.objectContaining({ channel, statusCode: 404 }));
    });
  });
  describe('notifyOnPartial (#578)', () => {
    const X = { id: 'x', name: 'Savings', error: 'Operation timed out (TIMED_OUT)' };
    const Y = { id: 'y', name: 'Loan', error: 'Account not found (ACCOUNT_MISSING)' };
    const Z = { id: 'z', name: 'Card', error: 'Operation timed out (TIMED_OUT)' };

    // Two generic webhooks, A and B; `sendWebhook` records which one got what.
    function setup({ global = {}, a = {}, b = null } = {}) {
      const generic = [{ name: 'A', url: 'https://a.example/hook', ...a }];
      if (b) generic.push({ name: 'B', url: 'https://b.example/hook', ...b });
      const service = new NotificationService({ ...global, webhooks: { generic } });
      const sent = [];
      service.sendWebhook = jest.fn(async (url, payload) => {
        sent.push({ to: url.includes('a.example') ? 'A' : 'B', payload });
        return { statusCode: 200 };
      });
      return { service, sent };
    }
    const partial = (failed, previousRun) => ({
      status: 'partial', serverName: 'main', accountsProcessed: 1, accountsFailed: failed.length,
      succeededAccounts: ['Checking'], failedAccounts: failed, previousRun
    });
    const success = (previousRun, extra = {}) => ({
      status: 'success', serverName: 'main', accountsProcessed: 3, accountsFailed: 0,
      succeededAccounts: ['Checking', 'Savings', 'Loan'], failedAccounts: [], previousRun,
      accountResults: ['c', 'x', 'y'].map(id => ({ id, status: 'synced' })), ...extra
    });
    const prevPartial = (...accounts) => ({ status: 'partial', failedAccounts: accounts.map(a => ({ id: a.id, name: a.name })) });

    describe('precedence', () => {
      test('entry, then channel, then global, then always', () => {
        const s = new NotificationService({ notifyOnPartial: 'never', ntfy: { notifyOnPartial: 'changed' } });
        expect(s.resolveMode('notifyOnPartial', 'ntfy', { notifyOnPartial: 'always' })).toBe('always');
        expect(s.resolveMode('notifyOnPartial', 'ntfy', {})).toBe('changed');
        expect(s.resolveMode('notifyOnPartial', 'email')).toBe('never');
        expect(new NotificationService().resolveMode('notifyOnPartial', 'email')).toBe('always');
      });

      test('with nothing set, every partial sends as before', async () => {
        const { service, sent } = setup();
        await service.notifySync(partial([X, Y], prevPartial(X, Y)));
        await service.notifySync(partial([X, Y], prevPartial(X, Y)));
        expect(sent).toHaveLength(2);
      });

      test('notifyOnSuccess never is checked before notifyOnPartial', () => {
        const s = new NotificationService({ notifyOnSuccess: 'never', notifyOnPartial: 'always' });
        expect(s.shouldNotifyChannel('email', 'partial', undefined, undefined, true)).toBe(false);
      });
    });

    describe('changed', () => {
      test('an equal failed set is not sent, compared by id and regardless of order or name', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' } });
        const result = await service.notifySync(partial([Y, X], prevPartial({ id: 'x', name: 'Renamed' }, Y)));
        expect(sent).toEqual([]);
        expect(result.sent).toBe(false);
      });

      test('an added id sends a partial listing all three', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' } });
        await service.notifySync(partial([X, Y, Z], prevPartial(X, Y)));
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.status).toBe('partial');
        expect(sent[0].payload.failedAccounts.map(a => a.id)).toEqual(['x', 'y', 'z']);
      });

      test('a removed id sends a partial listing the remaining failure', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' } });
        await service.notifySync(partial([X], prevPartial(X, Y)));
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.failedAccounts.map(a => a.id)).toEqual(['x']);
      });

      test('after a delivered failure, the same partial is sent once again', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' }, global: { thresholds: { consecutiveFailures: 1, failureRate: 2 } } });
        service.recordSyncResult('main', false);
        await service.notifySync({ status: 'failure', serverName: 'main', error: 'down' });
        await service.notifySync(partial([X], prevPartial(X)));
        await service.notifySync(partial([X], prevPartial(X)));
        expect(sent.map(m => m.payload.status)).toEqual(['failure', 'partial']);
      });

      test('a failure muted by thresholds does not count, so the repeat stays silent', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' }, global: { thresholds: { consecutiveFailures: 5, failureRate: 2 } } });
        service.recordSyncResult('main', false);
        await service.notifySync({ status: 'failure', serverName: 'main', error: 'down' });
        await service.notifySync(partial([X], prevPartial(X)));
        expect(sent).toEqual([]);
      });

      test.each([
        ['no previous run', null],
        ['history unavailable', undefined],
        ['a previous success', { status: 'success', failedAccounts: [] }]
      ])('sends when there is %s', async (_label, previousRun) => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' } });
        await service.notifySync(partial([X], previousRun));
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.status).toBe('partial');
      });
    });

    describe('close-out', () => {
      test('after a partial, a changed destination under activity_only gets one recovery message naming X', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed', notifyOnSuccess: 'activity_only' } });
        const result = await service.notifySync(success(prevPartial(X)));
        expect(result.sent).toBe(true);
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.status).toBe('success');
        expect(sent[0].payload.message).toBe('All accounts synced again: Savings');
      });

      test('global modes: the close-out is not lost to the all-channels-muted early return', async () => {
        const { service, sent } = setup({ global: { notifyOnPartial: 'changed', notifyOnSuccess: 'activity_only' } });
        const result = await service.notifySync(success(prevPartial(X, Y)));
        expect(result.sent).toBe(true);
        expect(sent.map(m => m.payload.message)).toEqual(['All accounts synced again: Savings, Loan']);
      });

      test('after a success, there is no close-out and activity_only mutes the quiet success', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed', notifyOnSuccess: 'activity_only' } });
        const result = await service.notifySync(success({ status: 'success', failedAccounts: [] }));
        expect(sent).toEqual([]);
        expect(result.sent).toBe(false);
      });

      test('under notifyOnSuccess always, only the close-out is sent, not the normal success too', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed', notifyOnSuccess: 'always' } });
        await service.notifySync(success(prevPartial(X), { transactionsAdded: 4 }));
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.message).toBe('All accounts synced again: Savings');
      });

      test('an account skipped in this run is not named as recovered', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed', notifyOnSuccess: 'activity_only' } });
        const results = [{ id: 'c', status: 'synced' }, { id: 'x', status: 'synced' }, { id: 'y', status: 'skipped' }];
        await service.notifySync(success(prevPartial(X, Y), { accountResults: results }));
        expect(sent.map(m => m.payload.message)).toEqual(['All accounts synced again: Savings']);
      });

      test('no close-out when every previously failed account was skipped', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed', notifyOnSuccess: 'activity_only' } });
        await service.notifySync(success(prevPartial(Y), { accountResults: [{ id: 'c', status: 'synced' }, { id: 'y', status: 'skipped' }] }));
        expect(sent).toEqual([]);
      });

      test('notifyOnSuccess never beats the close-out', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed', notifyOnSuccess: 'never' } });
        await service.notifySync(success(prevPartial(X)));
        expect(sent).toEqual([]);
      });

      test('mixed destinations: A gets the close-out, B the normal success, none gets both', async () => {
        const { service, sent } = setup({
          a: { notifyOnPartial: 'changed', notifyOnSuccess: 'activity_only' },
          b: { notifyOnPartial: 'always', notifyOnSuccess: 'always' }
        });
        await service.notifySync(success(prevPartial(X)));
        expect(sent.map(m => [m.to, m.payload.message])).toEqual([
          ['B', 'Sync Successful'],
          ['A', 'All accounts synced again: Savings']
        ]);
      });

      test('a test notification never closes out', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'changed' } });
        await service.notifySync(success(prevPartial(X), { bypassThresholds: true }));
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.message).toBe('Sync Successful');
      });

      test('the recovery text, HTML, Slack, Discord and ntfy carry the headline and the account', () => {
        const f = MessageFormatter.formatSyncNotification({
          status: 'success', serverName: 'main', duration: 10, accountsProcessed: 1, accountsFailed: 0,
          succeededAccounts: ['Savings'], failedAccounts: [], recoveredAccounts: ['Sav<ings>']
        });
        expect(f.text).toContain('Sync Recovered');
        expect(f.text).toContain('All accounts synced again');
        expect(f.text).toContain('• Sav<ings>');
        expect(f.html).toContain('Sav&lt;ings&gt;');
        expect(JSON.stringify(f.slack)).toContain('All accounts synced again');
        expect(JSON.stringify(f.discord)).toContain('All accounts synced again');
        expect(f.ntfy.title).toBe('Sync Recovered: main');
      });
    });

    describe('never', () => {
      test('a partial is not sent to that destination', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'never' } });
        await service.notifySync(partial([X], null));
        expect(sent).toEqual([]);
      });

      test('a server-level failure still sends with failure priority, after the thresholds', async () => {
        const { service, sent } = setup({ a: { notifyOnPartial: 'never' }, global: { thresholds: { consecutiveFailures: 2, failureRate: 2 } } });
        const failure = { status: 'failure', serverName: 'main', error: 'Connection refused', errorCode: 'ECONNREFUSED' };
        service.recordSyncResult('main', false);
        expect((await service.notifySync(failure)).reason).toBe('thresholds_not_exceeded');
        service.recordSyncResult('main', false);
        await service.notifySync(failure);
        expect(sent).toHaveLength(1);
        expect(sent[0].payload.status).toBe('failure');
        expect(MessageFormatter.formatSyncNotification(failure).ntfy.level).toBe('failure');
      });
    });
  });
});
