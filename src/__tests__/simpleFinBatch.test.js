/**
 * Unit tests for the SimpleFIN batch result mapping (#598, ADR 0003).
 */
const { mapBatchResults, batchErrorFor, isMissingHandlerError, UNKNOWN_PROBLEM } = require('../lib/simpleFinBatch');

const accounts = [{ id: 'A' }, { id: 'B' }];
const entry = (accountId, res) => ({ accountId, res: { errors: [], newTransactions: [], matchedTransactions: [], updatedAccounts: [], ...res } });

describe('mapBatchResults (#598)', () => {
    test('an entry with transactions is synced with both counts', () => {
        const out = mapBatchResults([{ id: 'A' }], [entry('A', { newTransactions: ['t1', 't2'], matchedTransactions: ['t3'] })]);
        expect(out.get('A')).toEqual({ kind: 'synced', counts: { added: 2, updated: 1 }, late: false });
    });

    test('an empty entry is synced with 0 counts, never quiet', () => {
        const out = mapBatchResults([{ id: 'A' }], [entry('A')]);
        expect(out.get('A')).toEqual({ kind: 'synced', counts: { added: 0, updated: 0 }, late: false });
    });

    test('a bank sync error entry fails with its code kept', () => {
        const out = mapBatchResults([{ id: 'A' }], [entry('A', { errors: [{ type: 'SyncError', accountId: 'A', message: 'Failed syncing account "x."', category: 'ACCOUNT_NEEDS_ATTENTION', code: 'ACCOUNT_NEEDS_ATTENTION' }] })]);
        const a = out.get('A');
        expect(a.kind).toBe('failed');
        expect(a.failureInfo.code).toBe('ACCOUNT_NEEDS_ATTENTION');
        expect(a.failure.code).toBe('ACCOUNT_NEEDS_ATTENTION');
    });

    test('a TIMED_OUT entry classifies as a timeout', () => {
        const a = mapBatchResults([{ id: 'A' }], [entry('A', { errors: [{ message: 'Failed syncing account "x."', category: 'TIMED_OUT', code: 'TIMED_OUT' }] })]).get('A');
        expect(a.failureInfo).toMatchObject({ category: 'timeout', code: 'TIMED_OUT', safeMessage: 'Operation timed out' });
    });

    test('a PostError-shaped entry (no code) fails with no code', () => {
        const a = mapBatchResults([{ id: 'A' }], [entry('A', { errors: [{ accountId: 'A', message: 'network-failure' }] })]).get('A');
        expect(a.kind).toBe('failed');
        expect(a.failure.code).toBeUndefined();
        expect(a.failureInfo.safeMessage).toBe('network-failure');
    });

    test('the internal stack of a generic entry is never carried', () => {
        const a = mapBatchResults([{ id: 'A' }], [entry('A', { errors: [{ accountId: 'A', message: 'There was an internal error.', internal: 'Error: boom\n    at secretFn (/srv/private/x.js:1:1)' }] })]).get('A');
        expect(a.kind).toBe('failed');
        const text = JSON.stringify({ ...a, failure: { message: a.failure.message, stack: a.failure.stack, ...a.failure } });
        expect(text).not.toContain('secretFn');
        expect(text).not.toContain('/srv/private');
        expect(a.failureInfo.safeMessage).toBe('Unexpected error (details withheld)');
    });

    test('an error with no message gets the unknown-problem text', () => {
        const a = mapBatchResults([{ id: 'A' }], [entry('A', { errors: [{}] })]).get('A');
        expect(a.failure.message).toBe(UNKNOWN_PROBLEM);
    });

    test('a late response: synced entries have unknown counts, errors stay failed', () => {
        const out = mapBatchResults(accounts, [
            entry('A', { newTransactions: ['t'] }),
            entry('B', { errors: [{ message: 'x', code: 'NO_DATA' }] })
        ], { late: true });
        expect(out.get('A')).toEqual({ kind: 'synced', counts: null, late: true });
        expect(out.get('B')).toMatchObject({ kind: 'failed', failureInfo: { code: 'NO_DATA' } });
    });

    test('an account with no entry fails with NO_RESULT; an unrequested entry is ignored', () => {
        const out = mapBatchResults([{ id: 'A' }], [entry('Z', { newTransactions: ['t'] })]);
        expect([...out.keys()]).toEqual(['A']);
        expect(out.get('A')).toMatchObject({ kind: 'failed', failureInfo: { code: 'NO_RESULT' } });
    });

    test('a response that is not an array fails every account with NO_RESULT', () => {
        for (const bad of [undefined, null, {}, 'x']) {
            const out = mapBatchResults(accounts, bad);
            expect([...out.values()].map(o => o.failureInfo.code)).toEqual(['NO_RESULT', 'NO_RESULT']);
        }
    });
});

describe('batchErrorFor (#598)', () => {
    test('keeps message and code only', () => {
        const e = batchErrorFor({ message: 'm', code: 'C', internal: 'stack', category: 'K' });
        expect(e).toBeInstanceOf(Error);
        expect(e.message).toBe('m');
        expect(e.code).toBe('C');
        expect(e.internal).toBeUndefined();
    });
});

describe('isMissingHandlerError (#598)', () => {
    test('true only for the TypeError runHandler throws on an unknown name', () => {
        expect(isMissingHandlerError(new TypeError('handler is not a function'))).toBe(true);
        expect(isMissingHandlerError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe(false);
        expect(isMissingHandlerError(new Error('handler is not a function'))).toBe(false);
        expect(isMissingHandlerError(undefined)).toBe(false);
    });
});
