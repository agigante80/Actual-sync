/**
 * SimpleFIN batch sync results (#598, ADR 0003).
 *
 * actual-sync syncs every SimpleFIN account of a server with one call to the
 * `simplefin-batch-sync` handler of @actual-app/api instead of one
 * runBankSync per account: SimpleFIN expects 24 requests a day or fewer, and
 * a batch gets 300 s where one account gets 60 s.
 *
 * The handler is internal, not public API. It catches its own errors and
 * resolves one entry per account:
 *   [{ accountId, res: { errors, newTransactions, matchedTransactions, updatedAccounts } }]
 * Each error comes from handleSyncError in one of three shapes: a bank sync
 * error with `category` and `code`, `{ accountId, message }`, or a generic one
 * with `internal` set to a stack trace. `internal` is never read here, so no
 * upstream stack can reach a log, history row or notification. `message`
 * carries the account name and goes only to classifyError (#438).
 */

const { classifyError, markOwnError } = require('./errorClassifier');

const UNKNOWN_PROBLEM = 'We had an unknown problem syncing the account.';
const NO_RESULT = 'No result for this account in the SimpleFIN batch sync';

/**
 * The Error for one handler error entry, built the way api/bank-sync does
 * (`withErrorCode(new Error(entry.message), entry.code)`), so the classifier
 * sees what the per-account path gives it: the message and, when present, the code.
 * @param {*} entryError - errors[0] of a handler entry
 * @returns {Error}
 */
function batchErrorFor(entryError) {
    const message = entryError && typeof entryError.message === 'string' && entryError.message
        ? entryError.message
        : UNKNOWN_PROBLEM;
    const error = new Error(message);
    if (entryError && entryError.code != null) error.code = entryError.code;
    return error;
}

/** A failed outcome, classified once here (#438). */
function failedOutcome(failure) {
    return { kind: 'failed', failure, failureInfo: classifyError(failure) };
}

/**
 * One outcome per requested account, keyed by account id.
 *
 * - no errors: `synced` with the two counts (0 and 0 for an empty result: the
 *   #98 "no new transactions" rule matches a thrown message, which a batch
 *   entry never is, so a batch never yields `quiet`)
 * - errors: `failed` from errors[0]
 * - no entry for an account (or a response that is not an array): `failed`
 *   with code NO_RESULT. Entries for ids not requested are ignored.
 * - `late`: the response arrived after our guard; a synced entry's counts are
 *   then unknown (`counts: null`), as on the per-account path (#284, #391).
 *
 * @param {Array<{id: string}>} accounts - the accounts requested
 * @param {*} response - what the handler resolved to
 * @param {{late?: boolean}} [options]
 * @returns {Map<string, Object>}
 */
function mapBatchResults(accounts, response, { late = false } = {}) {
    const entries = new Map();
    if (Array.isArray(response)) {
        for (const entry of response) {
            if (entry && typeof entry === 'object' && !entries.has(entry.accountId)) {
                entries.set(entry.accountId, entry.res);
            }
        }
    }
    const outcomes = new Map();
    for (const account of accounts) {
        const res = entries.get(account.id);
        if (!res || typeof res !== 'object') {
            const missing = new Error(NO_RESULT);
            missing.code = 'NO_RESULT';
            markOwnError(missing, NO_RESULT, 'internal');
            outcomes.set(account.id, failedOutcome(missing));
        } else if (Array.isArray(res.errors) && res.errors.length > 0) {
            outcomes.set(account.id, failedOutcome(batchErrorFor(res.errors[0])));
        } else if (late) {
            outcomes.set(account.id, { kind: 'synced', counts: null, late: true });
        } else {
            const count = (ids) => (Array.isArray(ids) ? ids.length : 0);
            outcomes.set(account.id, {
                kind: 'synced',
                counts: { added: count(res.newTransactions), updated: count(res.matchedTransactions) },
                late: false
            });
        }
    }
    return outcomes;
}

/**
 * True only for the error @actual-app/api's runHandler throws when no handler
 * has the name: it calls `undefined(args)`. Any other error, an unrelated
 * TypeError included, is a sync failure and must not fall back to one request
 * per account, which would spend the SimpleFIN quota this batch protects.
 * @param {*} err
 * @returns {boolean}
 */
function isMissingHandlerError(err) {
    return err instanceof TypeError && err.message === 'handler is not a function';
}

module.exports = { mapBatchResults, batchErrorFor, failedOutcome, isMissingHandlerError, UNKNOWN_PROBLEM };
