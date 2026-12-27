/**
 * Contract with the installed @actual-app/api for the SimpleFIN batch (#598, ADR 0003).
 *
 * actual-sync calls the internal `simplefin-batch-sync` handler through the
 * library object init() resolves to. The handler is not public API, so an
 * upgrade may change it without notice. These source-level checks on the
 * installed dist fail loudly when it does; the runtime mapping of the
 * handler's entries is covered by simpleFinBatch.test.js and
 * syncSimpleFinBatch.test.js.
 */
const fs = require('fs');

const dist = fs.readFileSync(require.resolve('@actual-app/api'), 'utf8');

function functionBody(name) {
    const start = dist.indexOf(`async function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const end = dist.indexOf('\n}\n', start);
    return dist.slice(start, end);
}

describe('@actual-app/api contract for the SimpleFIN batch (#598)', () => {
    test('the public init resolves to the library object', () => {
        expect(dist).toMatch(/async function init\(config = \{\}\) \{[\s\S]{0,120}internal = await init\$1\(config\);[\s\S]{0,120}return internal;/);
        expect(functionBody('init$1')).toMatch(/\n\treturn lib;$/);
    });

    test('lib.send runs the named handler directly, so an unknown name throws "handler is not a function"', () => {
        expect(dist).toMatch(/send: async \(name, args\) => \{\s*return await runHandler\(app\$\d+\.handlers\[name\], args\);/);
        // runHandler calls the handler with no guard: undefined(args) is the TypeError the fallback matches.
        expect(functionBody('runHandler')).toMatch(/const promise = handler\(args\);/);
    });

    test('simplefin-batch-sync is registered', () => {
        expect(dist).toMatch(/\.method\("simplefin-batch-sync", simpleFinBatchSync\)/);
    });

    test('a batch gets 300 s where one account gets 60 s', () => {
        expect(functionBody('downloadSimpleFinTransactions')).toMatch(/Array\.isArray\(acctId\) \? 3e5 : 6e4/);
    });

    test('simpleFinBatchSync resolves { accountId, res: { errors, newTransactions, matchedTransactions, updatedAccounts } }', () => {
        const body = functionBody('simpleFinBatchSync');
        expect(body).toMatch(/async function simpleFinBatchSync\(\{ ids = \[\] \}\)/);
        // An empty ids list drops the filter (every SimpleFIN account): the reason for our guard.
        expect(body).toMatch(/ids\.length \? `AND a\.id IN/);
        const pushes = body.match(/retVal\.push\(\{[\s\S]*?\}\s*\}\);/g) || [];
        expect(pushes.length).toBeGreaterThanOrEqual(2); // per entry, and per account in the catch
        for (const push of pushes) {
            expect(push).toMatch(/accountId:/);
            for (const key of ['errors', 'newTransactions', 'matchedTransactions', 'updatedAccounts']) {
                expect(push).toMatch(new RegExp(`\\b${key}\\b`));
            }
        }
        // Whole-batch failures resolve as error entries; the handler does not reject.
        expect(body).toMatch(/\} catch \(err\) \{\s*for \(const account of accounts\)/);
    });
});
