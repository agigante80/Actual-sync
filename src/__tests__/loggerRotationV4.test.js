/**
 * rotating-file-stream v4 against the REAL library (#541).
 *
 * loggerRotation.test.js replaces the library with a fake, so it could not
 * see that v4 rejects the old two-argument generator. On v4 that rejection is
 * caught in the Logger constructor and file logging is silently turned off.
 *
 * Jest note: errors thrown by Node's fs fail `instanceof Error` under Jest
 * (they come from another realm), so v4 treats the ENOENT of a missing live
 * file or history file as fatal. Production runs in one realm and is
 * unaffected. `precreate` makes both files first, as sentinelLeak.test.js does.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStream } = require('rotating-file-stream');
const { Logger, logFileNameGenerator } = require('../lib/logger');

const SERVICE = 'svc';
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function precreate(dir, liveName) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of [liveName, `${liveName}.txt`]) {
        fs.closeSync(fs.openSync(path.join(dir, name), 'a', 0o600));
    }
}

function waitEvent(emitter, event, ms = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${event} within ${ms} ms`)), ms);
        emitter.once(event, (...args) => { clearTimeout(timer); resolve(args); });
    });
}

describe('logFileNameGenerator (#541)', () => {
    const time = new Date('2026-12-04T10:00:00Z');

    test.each([[1], [0]])('firstIndex %i: one parameter, live and first rotated names keep the v3 shape', (first) => {
        const gen = logFileNameGenerator(SERVICE, first);
        expect(gen).toHaveLength(1);
        expect(gen(null)).toBe('svc.log');
        expect(gen({ time, index: first })).toBe('svc-2026-12-04.log');
        expect(gen({ time, index: first + 1 })).toBe(`svc-2026-12-04-${first + 1}.log`);
    });

    test.each([[1], [0]])('firstIndex %i: the same names v4 probes at startup are distinct', (first) => {
        const gen = logFileNameGenerator(SERVICE, first);
        const past = new Date(1976, 0, 23, 15);
        const names = [null, { index: 0, time: past }, { index: 1, time: past },
            { index: 0, time }, { index: 1, time }].map(gen);
        expect(new Set(names).size).toBe(names.length);
    });

    test.each([
        ['with a size limit', { size: '10M' }, 1],
        ['without a size limit', {}, 0]
    ])('the real v4 createStream accepts it %s', async (_label, extra, first) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfs4-'));
        precreate(dir, 'svc.log');
        let stream;
        expect(() => {
            stream = createStream(logFileNameGenerator(SERVICE, first), { path: dir, interval: '1d', maxFiles: 5, ...extra });
        }).not.toThrow();
        await waitEvent(stream, 'open');
        stream.end();
        await waitEvent(stream, 'finish');
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    test('the v3 two-argument generator is rejected by the real v4 createStream (why the port exists)', () => {
        const v3 = (t, index) => (t ? `svc-${index}.log` : 'svc.log');
        expect(() => createStream(v3, { path: os.tmpdir(), size: '10M' })).toThrow(/exactly one parameter/);
    });
});

describe('Logger on real rotating-file-stream v4 (#541)', () => {
    let dir;
    let logger;
    let errorSpy;
    let logSpy;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-rfs4-'));
        precreate(dir, `${SERVICE}.log`);
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(async () => {
        if (logger && logger.rotatingStream) {
            const s = logger.rotatingStream;
            const done = Promise.race([waitEvent(s, 'finish', 2000), waitEvent(s, 'close', 2000)]).catch(() => {});
            s.end();
            await done;
        }
        errorSpy.mockRestore();
        logSpy.mockRestore();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    test('file logging stays on, two same-day rotations get distinct names, files are 0600 and gzipped', async () => {
        logger = new Logger({
            serviceName: SERVICE,
            logDir: dir,
            format: 'text',
            rotation: { enabled: true, maxSize: '10M', maxFiles: 5, compress: 'gzip' }
        });
        // The silent-disable path: a rejected generator leaves rotatingStream null.
        expect(logger.rotatingStream).not.toBeNull();
        expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('Failed to setup rotating log stream'));

        const stream = logger.rotatingStream;
        const rotated = [];
        for (const line of ['first', 'second']) {
            logger.info(line);
            await new Promise((r) => stream.write('', r));
            const done = waitEvent(stream, 'rotated');
            // Await rotate(): v4 emits `rotated` before reopening the live file,
            // so a write in between would hit a null handle.
            await stream.rotate();
            const [file] = await done;
            rotated.push(path.basename(file));
        }

        const date = rotated[0].slice(SERVICE.length + 1, SERVICE.length + 11);
        expect(date).toMatch(DAY);
        expect(rotated).toEqual([`${SERVICE}-${date}.log`, `${SERVICE}-${date}-2.log`]);

        for (const name of rotated) {
            const buf = fs.readFileSync(path.join(dir, name));
            expect([buf[0], buf[1]]).toEqual([0x1f, 0x8b]); // gzipped in place, name keeps .log
            if (process.platform !== 'win32') {
                expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
            }
        }
    });
});
