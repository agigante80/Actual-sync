/**
 * Message Formatter
 * 
 * Creates unified message content for all notification channels.
 * Each channel receives the same information, just formatted for its platform.
 */

const { escapeHtml, escapeSlack, escapeDiscordMarkdown } = require('./channelEscape');

const RECOVERED_HEADLINE = 'All accounts synced again';

class MessageFormatter {
  /**
   * Format sync success/failure notification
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
   * @param {string[]} [result.recoveredAccounts] - Close-out (#578): names of the accounts the previous partial run failed
   * @returns {Object} Formatted messages for all channels
   */
  static formatSyncNotification(result) {
    const isSuccess = result.status === 'success' || result.status === 'partial';
    const hasIssues = result.accountsFailed > 0;
    
    // Determine status emoji and text
    let emoji, statusText;
    if (isSuccess) {
      if (hasIssues) {
        emoji = '⚠️';
        statusText = 'Completed with Issues';
      } else {
        emoji = '✅';
        statusText = 'Successful';
      }
    } else {
      emoji = '❌';
      statusText = 'Failed';
    }
    
    // A close-out (#578) is a success that follows a partial run.
    const recoveredAccounts = isSuccess && !hasIssues && Array.isArray(result.recoveredAccounts)
      ? result.recoveredAccounts : [];
    if (recoveredAccounts.length > 0) statusText = 'Recovered';

    // Format duration
    const duration = result.duration >= 1000 
      ? `${(result.duration / 1000).toFixed(1)}s`
      : `${result.duration}ms`;
    
    // Build common content structure
    const content = {
      emoji,
      statusText,
      serverName: result.serverName,
      duration,
      durationMs: result.duration || 0,
      isSuccess,
      hasIssues,
      error: result.error,
      errorCode: result.errorCode,
      accountsProcessed: result.accountsProcessed || 0,
      accountsFailed: result.accountsFailed || 0,
      totalAccounts: (result.accountsProcessed || 0) + (result.accountsFailed || 0),
      succeededAccounts: result.succeededAccounts || [],
      failedAccounts: result.failedAccounts || [],
      skippedAccounts: result.skippedAccounts || [],
      accountResults: Array.isArray(result.accountResults) ? result.accountResults : [],
      transactionsAdded: this._count(result.transactionsAdded),
      transactionsUpdated: this._count(result.transactionsUpdated),
      recoveredAccounts
    };

    const text = this._formatPlainText(content);
    const status = isSuccess ? (hasIssues ? 'partial' : 'success') : 'failure';

    return {
      text,
      html: this._formatHtml(content),
      slack: this._formatSlack(content),
      discord: this._formatDiscord(content),
      // Generic webhook JSON payload (#111) and ntfy fields (#112)
      generic: {
        event: 'sync',
        status,
        server: content.serverName,
        durationMs: content.durationMs,
        // A close-out names the recovered accounts in `message`, so the payload
        // keeps its shape (#578).
        message: recoveredAccounts.length > 0
          ? `${RECOVERED_HEADLINE}: ${recoveredAccounts.join(', ')}`
          : `Sync ${content.statusText}`,
        accounts: {
          synced: content.succeededAccounts.length,
          failed: content.failedAccounts.length,
          skipped: content.skippedAccounts.length
        },
        // Always present (0 when nothing was imported or the api version does
        // not report it), so a consumer can gate on them without a key check. (#391)
        transactionsAdded: content.transactionsAdded,
        transactionsUpdated: content.transactionsUpdated,
        succeededAccounts: content.succeededAccounts,
        failedAccounts: content.failedAccounts,
        skippedAccounts: content.skippedAccounts,
        // Additive (#427): per-account counts; succeededAccounts stays as names.
        accountResults: content.accountResults,
        timestamp: new Date().toISOString()
      },
      ntfy: {
        // No emoji in the title: HTTP headers are Latin-1 only, so an emoji would
        // be rejected by Node's http layer. ntfy renders the status emoji from the
        // ASCII Tags shortcodes below. (sendNtfy also sanitizes the header.)
        title: `Sync ${content.statusText}: ${content.serverName}`,
        message: text,
        // A partial sync has failures, so treat it as failure-priority for ntfy.
        level: (isSuccess && !hasIssues) ? 'success' : 'failure',
        tags: [isSuccess ? (hasIssues ? 'warning' : 'white_check_mark') : 'x']
      }
    };
  }
  
  /**
   * Format startup notification
   * @param {Object} info - Startup information
   * @param {string} info.version - Service version
   * @param {string} info.serverNames - Comma-separated server names
   * @param {string} info.schedules - Schedule information
   * @param {string} info.nextSync - Next sync time
   * @returns {Object} Formatted messages for all channels
   */
  static formatStartupNotification(info) {
    const content = {
      title: '🚀 Service Started',
      version: info.version,
      serverNames: info.serverNames,
      schedules: info.schedules,
      nextSync: info.nextSync
    };
    
    const text = this._formatStartupPlainText(content);
    return {
      text,
      html: this._formatStartupHtml(content),
      slack: this._formatStartupSlack(content),
      discord: this._formatStartupDiscord(content),
      generic: {
        event: 'startup',
        message: 'Service Started',
        version: content.version,
        servers: content.serverNames,
        nextSync: content.nextSync,
        timestamp: new Date().toISOString()
      },
      ntfy: {
        title: 'Service Started',
        message: text,
        level: 'info',
        tags: ['rocket']
      }
    };
  }
  
  // ========== SYNC NOTIFICATION FORMATTERS ==========

  // Truncate a per-account error to keep notifications compact (shared across channels). (#108)
  /** A non-negative integer count, or 0 for anything else. (#391) */
  static _count(value) {
    return Number.isInteger(value) && value > 0 ? value : 0;
  }

  /**
   * "2 new, 1 updated", or null when both counts are 0 so the templates stay
   * exactly as they were before the counts existed. (#391)
   */
  static _transactionsSummary(content) {
    if (!content.transactionsAdded && !content.transactionsUpdated) return null;
    return `${content.transactionsAdded} new, ${content.transactionsUpdated} updated`;
  }

  /**
   * The synced accounts as [{ name, text }], where text is the count wording:
   * "5 new transactions", "1 new transaction, 2 updated", "no new transactions"
   * or "synced, count unknown" (a late success, #284). Falls back to the bare
   * names (text null) when the caller passed no accountResults. (#427)
   */
  static _syncedEntries(content) {
    const synced = content.accountResults.filter(a => a && a.status === 'synced');
    if (synced.length === 0) {
      return content.succeededAccounts.map(name => ({ name, text: null }));
    }
    return synced.map(a => ({ name: a.name, text: this._accountCountText(a) }));
  }

  static _accountCountText(account) {
    if (!account.countsKnown) return 'synced, count unknown';
    const added = this._count(account.added);
    const updated = this._count(account.updated);
    if (!added && !updated) return 'no new transactions';
    const base = `${added} new transaction${added === 1 ? '' : 's'}`;
    return updated ? `${base}, ${updated} updated` : base;
  }

  // One synced line; `esc` escapes the account name for the target channel.
  static _syncedLine(entry, esc = (v) => v) {
    const name = esc(String(entry.name));
    return entry.text ? `${name}: ${entry.text}` : name;
  }

  static _truncateError(error) {
    if (!error) return '';
    return error.length > 80 ? error.substring(0, 77) + '...' : error;
  }

  // Render a failed-account line "• name: error" (error omitted when absent). (#108)
  // `esc` is the channel's escaper (escapeSlack / escapeDiscordMarkdown). (#428)
  static _failedAccountLine(account, esc = (v) => v) {
    const err = this._truncateError(account.error);
    return err ? `• ${esc(account.name)}: ${esc(err)}` : `• ${esc(account.name)}`;
  }

  // Join account lines, capping the result at maxChars so it cannot exceed a
  // platform field/section limit (Discord field = 1024, Slack section = 3000).
  // When it would overflow, keep as many whole lines as fit and append
  // "…and N more", so a large failure batch still delivers instead of being
  // rejected by the platform with HTTP 400. (#108)
  static _joinCapped(lines, maxChars) {
    if (lines.length === 0) return '';
    const kept = [];
    let used = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const sep = kept.length ? 1 : 0;
      if (used + sep + line.length > maxChars) {
        let remaining = lines.length - kept.length;
        let suffix = `…and ${remaining} more`;
        while (kept.length && used + 1 + suffix.length > maxChars) {
          const popped = kept.pop();
          used -= popped.length + (kept.length ? 1 : 0);
          remaining = lines.length - kept.length;
          suffix = `…and ${remaining} more`;
        }
        kept.push(suffix);
        return kept.join('\n');
      }
      kept.push(line);
      used += sep + line.length;
    }
    return kept.join('\n');
  }

  static _formatPlainText(content) {
    let text = `${content.emoji} Sync ${content.statusText}\n\n`;
    text += `Server: ${content.serverName}\n`;
    text += `Duration: ${content.duration}\n`;

    if (content.recoveredAccounts.length > 0) {
      text += `\n${RECOVERED_HEADLINE}. These had failed on the previous run:\n`;
      content.recoveredAccounts.forEach(name => { text += `  • ${name}\n`; });
    }

    // Server-level error (e.g. connection/auth) shown regardless of account data.
    if (!content.isSuccess && content.error) {
      text += `Error: ${content.error}\n`;
      if (content.errorCode) {
        text += `Code: ${content.errorCode}\n`;
      }
    }

    // Account breakdown — shown on both success and failure, suppressed entirely
    // when no accounts were reached (server-level failure). (#100)
    const synced = content.succeededAccounts.length;
    const failed = content.failedAccounts.length;
    const skipped = content.skippedAccounts.length;
    if (synced || failed || skipped) {
      text += `\nAccounts: ${synced} synced, ${failed} failed, ${skipped} skipped\n`;
      const transactions = this._transactionsSummary(content);
      if (transactions) {
        text += `Transactions: ${transactions}\n`;
      }

      if (synced > 0) {
        text += `\n✅ Synced:\n`;
        this._syncedEntries(content).forEach(entry => {
          text += `  • ${this._syncedLine(entry)}\n`;
        });
      }

      if (failed > 0) {
        text += `\n❌ Failed:\n`;
        content.failedAccounts.forEach(account => {
          text += `  • ${account.name}\n`;
          if (account.error) {
            text += `    ${this._truncateError(account.error)}\n`;
          }
        });
      }

      if (skipped > 0) {
        text += `\n⏭️ Skipped (not bank-linked / closed): ${skipped}\n`;
        content.skippedAccounts.forEach(account => {
          text += `  • ${account.name} (${account.reason})\n`;
        });
      }
    }

    return text;
  }
  
  static _formatHtml(content) {
    const bgColor = content.isSuccess ? (content.hasIssues ? '#ffc107' : '#28a745') : '#dc3545';
    
    let html = `
<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: ${bgColor}; color: white; padding: 15px; border-radius: 5px 5px 0 0; }
    .content { background: #f8f9fa; padding: 20px; border: 1px solid #dee2e6; }
    .field { margin: 10px 0; }
    .label { font-weight: bold; color: #495057; }
    .value { color: #212529; }
    .account-list { list-style: none; padding-left: 0; }
    .account-item { padding: 5px 0; }
    .error-detail { color: #6c757d; font-size: 0.9em; margin-left: 20px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>${content.emoji} Sync ${content.statusText}</h2>
    </div>
    <div class="content">
      <div class="field">
        <span class="label">Server:</span>
        <span class="value">${escapeHtml(content.serverName)}</span>
      </div>
      <div class="field">
        <span class="label">Duration:</span>
        <span class="value">${escapeHtml(content.duration)}</span>
      </div>`;
    
    if (content.recoveredAccounts.length > 0) {
      html += `
      <div class="field">
        <span class="label">${escapeHtml(RECOVERED_HEADLINE)}. These had failed on the previous run:</span>
        <ul class="account-list">`;
      content.recoveredAccounts.forEach(name => {
        html += `<li class="account-item">• ${escapeHtml(name)}</li>`;
      });
      html += `</ul>
      </div>`;
    }

    if (!content.isSuccess && content.error) {
      html += `
      <div class="field">
        <span class="label">Error:</span>
        <span class="value">${escapeHtml(content.error)}</span>
      </div>`;
      if (content.errorCode) {
        html += `
      <div class="field">
        <span class="label">Code:</span>
        <span class="value">${escapeHtml(content.errorCode)}</span>
      </div>`;
      }
    }

    // Account breakdown on both paths; suppressed when no accounts were reached. (#100)
    {
      const synced = content.succeededAccounts.length;
      const failed = content.failedAccounts.length;
      const skipped = content.skippedAccounts.length;
      if (synced || failed || skipped) {
        html += `
      <div class="field">
        <span class="label">Accounts:</span>
        <span class="value">${synced} synced, ${failed} failed, ${skipped} skipped</span>
      </div>`;
        const transactions = this._transactionsSummary(content);
        if (transactions) {
          html += `
      <div class="field">
        <span class="label">Transactions:</span>
        <span class="value">${escapeHtml(transactions)}</span>
      </div>`;
        }
      }

      if (synced > 0) {
        html += `
      <div class="field">
        <span class="label">✅ Synced Accounts:</span>
        <ul class="account-list">`;
        this._syncedEntries(content).forEach(entry => {
          html += `<li class="account-item">• ${escapeHtml(this._syncedLine(entry))}</li>`;
        });
        html += `</ul>
      </div>`;
      }

      if (failed > 0) {
        html += `
      <div class="field">
        <span class="label">❌ Failed Accounts:</span>
        <ul class="account-list">`;
        content.failedAccounts.forEach(account => {
          html += `<li class="account-item">• ${escapeHtml(account.name)}`;
          if (account.error) {
            html += `<div class="error-detail">${escapeHtml(account.error)}</div>`;
          }
          html += `</li>`;
        });
        html += `</ul>
      </div>`;
      }

      if (skipped > 0) {
        html += `
      <div class="field">
        <span class="label">⏭️ Skipped (not bank-linked / closed):</span>
        <ul class="account-list">`;
        content.skippedAccounts.forEach(account => {
          html += `<li class="account-item">• ${escapeHtml(account.name)} (${escapeHtml(account.reason)})</li>`;
        });
        html += `</ul>
      </div>`;
      }
    }

    html += `
    </div>
  </div>
</body>
</html>`;

    return html;
  }
  
  static _formatSlack(content) {
    const payload = {
      text: `*${content.emoji} Sync ${content.statusText}*`,
      blocks: [
        {
          type: 'header',
          text: {
            type: 'plain_text',
            text: `${content.emoji} Sync ${content.statusText}`
          }
        },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*Server:*\n${escapeSlack(content.serverName)}` },
            { type: 'mrkdwn', text: `*Duration:*\n${escapeSlack(content.duration)}` }
          ]
        }
      ]
    };
    
    if (content.recoveredAccounts.length > 0) {
      payload.blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${RECOVERED_HEADLINE}.* These had failed on the previous run:\n${this._joinCapped(content.recoveredAccounts.map(n => `• ${escapeSlack(n)}`), 900)}`
        }
      });
    }

    // Server-level error first (failure path).
    if (!content.isSuccess && content.error) {
      payload.blocks.push({
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Error:*\n${escapeSlack(content.error)}${content.errorCode ? `\n*Code:* ${escapeSlack(content.errorCode)}` : ''}`
        }
      });
    }

    // Account breakdown on both paths; suppressed when no accounts were reached. (#100)
    const synced = content.succeededAccounts.length;
    const failed = content.failedAccounts.length;
    const skipped = content.skippedAccounts.length;
    if (synced || failed || skipped) {
      payload.blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `*Accounts:* ${synced} synced, ${failed} failed, ${skipped} skipped` }
      });
      const transactions = this._transactionsSummary(content);
      if (transactions) {
        payload.blocks.push({
          type: 'section',
          text: { type: 'mrkdwn', text: `*Transactions:* ${transactions}` }
        });
      }
      let accountsText = '';
      if (synced > 0) {
        accountsText += `*✅ Synced:*\n${this._joinCapped(this._syncedEntries(content).map(e => `• ${this._syncedLine(e, escapeSlack)}`), 900)}`;
      }
      if (failed > 0) {
        if (accountsText) accountsText += '\n\n';
        accountsText += `*❌ Failed:*\n${this._joinCapped(content.failedAccounts.map(a => this._failedAccountLine(a, escapeSlack)), 900)}`;
      }
      if (skipped > 0) {
        if (accountsText) accountsText += '\n\n';
        accountsText += `*⏭️ Skipped (not bank-linked / closed):*\n${this._joinCapped(content.skippedAccounts.map(a => `• ${escapeSlack(a.name)} (${escapeSlack(a.reason)})`), 900)}`;
      }
      if (accountsText) {
        payload.blocks.push({ type: 'section', text: { type: 'mrkdwn', text: accountsText } });
      }
    }
    
    return payload;
  }
  
  static _formatDiscord(content) {
    const color = content.isSuccess ? (content.hasIssues ? 15844367 : 5025616) : 15158332; // Warning, Green, Red
    
    const fields = [
      { name: 'Server', value: escapeDiscordMarkdown(content.serverName), inline: true },
      { name: 'Duration', value: escapeDiscordMarkdown(content.duration), inline: true }
    ];
    
    if (content.recoveredAccounts.length > 0) {
      fields.push({
        name: `${RECOVERED_HEADLINE}. These had failed on the previous run:`,
        value: this._joinCapped(content.recoveredAccounts.map(n => `• ${escapeDiscordMarkdown(n)}`), 1000)
      });
    }

    if (!content.isSuccess && content.error) {
      fields.push({ name: 'Error', value: escapeDiscordMarkdown(content.error) });
      if (content.errorCode) {
        fields.push({ name: 'Code', value: escapeDiscordMarkdown(content.errorCode), inline: true });
      }
    }

    // Account breakdown on both paths; suppressed when no accounts were reached. (#100)
    const synced = content.succeededAccounts.length;
    const failed = content.failedAccounts.length;
    const skipped = content.skippedAccounts.length;
    if (synced || failed || skipped) {
      fields.push({ name: 'Accounts', value: `${synced} synced, ${failed} failed, ${skipped} skipped` });
      const transactions = this._transactionsSummary(content);
      if (transactions) {
        fields.push({ name: 'Transactions', value: transactions });
      }
      if (synced > 0) {
        fields.push({ name: '✅ Synced Accounts', value: this._joinCapped(this._syncedEntries(content).map(e => `• ${this._syncedLine(e, escapeDiscordMarkdown)}`), 1000) });
      }
      if (failed > 0) {
        fields.push({ name: '❌ Failed Accounts', value: this._joinCapped(content.failedAccounts.map(a => this._failedAccountLine(a, escapeDiscordMarkdown)), 1000) });
      }
      if (skipped > 0) {
        fields.push({ name: '⏭️ Skipped (not bank-linked / closed)', value: this._joinCapped(content.skippedAccounts.map(a => `• ${escapeDiscordMarkdown(a.name)} (${escapeDiscordMarkdown(a.reason)})`), 1000) });
      }
    }
    
    return {
      embeds: [{
        title: `${content.emoji} Sync ${content.statusText}`,
        color,
        fields,
        timestamp: new Date().toISOString()
      }]
    };
  }
  
  // ========== STARTUP NOTIFICATION FORMATTERS ==========
  
  static _formatStartupPlainText(content) {
    let text = `${content.title}\n\n`;
    text += `✅ Service is now running\n`;
    text += `📦 Version: ${content.version}\n\n`;
    text += `Servers: ${content.serverNames}\n\n`;
    text += `Schedules:\n${content.schedules}\n\n`;
    text += `Next sync: ${content.nextSync}`;
    return text;
  }
  
  static _formatStartupHtml(content) {
    return `
<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { background: #28a745; color: white; padding: 15px; border-radius: 5px 5px 0 0; }
    .content { background: #f8f9fa; padding: 20px; border: 1px solid #dee2e6; }
    pre { background: #e9ecef; padding: 10px; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>${escapeHtml(content.title)}</h2>
    </div>
    <div class="content">
      <p>✅ <strong>Service is now running</strong></p>
      <p>📦 <strong>Version:</strong> ${escapeHtml(content.version)}</p>
      <p><strong>Servers:</strong> ${escapeHtml(content.serverNames)}</p>
      <h3>Schedules:</h3>
      <pre>${escapeHtml(content.schedules)}</pre>
      <p><strong>Next sync:</strong> ${escapeHtml(content.nextSync)}</p>
    </div>
  </div>
</body>
</html>`;
  }
  
  static _formatStartupSlack(content) {
    return {
      text: `*${content.title}*`,
      blocks: [
        {
          type: 'header',
          text: {
            type: 'plain_text',
            text: content.title
          }
        },
        {
          type: 'section',
          fields: [
            { type: 'mrkdwn', text: `*Status:*\n✅ Service is now running` },
            { type: 'mrkdwn', text: `*Version:*\n${content.version}` },
            { type: 'mrkdwn', text: `*Servers:*\n${content.serverNames}` },
            { type: 'mrkdwn', text: `*Next Sync:*\n${content.nextSync}` }
          ]
        },
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*Schedules:*\n\`\`\`\n${content.schedules}\n\`\`\``
          }
        }
      ]
    };
  }
  
  static _formatStartupDiscord(content) {
    return {
      embeds: [{
        title: content.title,
        color: 5025616, // Green
        fields: [
          { name: 'Status', value: '✅ Service is now running', inline: true },
          { name: 'Version', value: content.version, inline: true },
          { name: 'Servers', value: content.serverNames },
          { name: 'Schedules', value: `\`\`\`\n${content.schedules}\n\`\`\`` },
          { name: 'Next Sync', value: content.nextSync }
        ],
        timestamp: new Date().toISOString()
      }]
    };
  }
}

module.exports = { MessageFormatter };
