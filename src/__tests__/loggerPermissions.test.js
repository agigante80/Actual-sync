/**
 * Tests for log dir and file permissions (#446, D10).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('Logger file permissions (#446)', () => {
    let tmpDir;
    let Logger;

    const mode = (p) => fs.statSync(p).mode & 0o777;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logperm-'));
        jest.resetModules();
        Logger = require('../lib/logger').Logger;
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('creates a new dir 0700 and rotating file 0600', () => {
        // Runs in a child Node process: under Jest, Node's fs errors fail
        // `instanceof Error` (another realm), so rotating-file-stream v4 treats
        // the ENOENT of the not-yet-created live file as fatal and never opens
        // it. A plain Node process is the production path. (#541)
        const dir = path.join(tmpDir, 'new');
        const script = `
            const { Logger } = require(${JSON.stringify(require.resolve('../lib/logger'))});
            console.log = () => {};
            const logger = new Logger({ logDir: process.argv[1], rotation: { enabled: true, maxSize: '10M', maxFiles: 5 } });
            logger.info('hello');
            logger.rotatingStream.end();
        `;
        require('child_process').execFileSync(process.execPath, ['-e', script, dir], { stdio: 'pipe', timeout: 20000 });
        expect(mode(dir)).toBe(0o700);
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log'));
        expect(files.length).toBeGreaterThan(0);
        for (const f of files) expect(mode(path.join(dir, f))).toBe(0o600);
    });

    test('creates the plain daily file 0600 when rotation is off', () => {
        const dir = path.join(tmpDir, 'plain');
        const logger = new Logger({ logDir: dir, rotation: { enabled: false } });
        logger.info('hello');
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log'));
        expect(files.length).toBe(1);
        expect(mode(path.join(dir, files[0]))).toBe(0o600);
    });

    test('tightens an existing dir and existing log files at startup', () => {
        const dir = path.join(tmpDir, 'old');
        fs.mkdirSync(dir, { mode: 0o775 });
        fs.chmodSync(dir, 0o775);
        const file = path.join(dir, 'svc-2026-01-01.log');
        fs.writeFileSync(file, 'x\n');
        fs.chmodSync(file, 0o664);
        const other = path.join(dir, 'notes.txt');
        fs.writeFileSync(other, 'x');
        fs.chmodSync(other, 0o664);
        new Logger({ logDir: dir, rotation: { enabled: false } });
        expect(mode(dir)).toBe(0o700);
        expect(mode(file)).toBe(0o600);
        expect(mode(other)).toBe(0o664);
    });

    test('a chmod failure never throws and warns once with a static message', () => {
        const dir = path.join(tmpDir, 'fail');
        fs.mkdirSync(dir);
        jest.spyOn(fs, 'fchmodSync').mockImplementation(() => { throw new Error(`EPERM ${dir}`); });
        expect(() => new Logger({ logDir: dir, rotation: { enabled: false } })).not.toThrow();
        expect(() => new Logger({ logDir: dir, rotation: { enabled: false } })).not.toThrow();
        const warns = console.warn.mock.calls.filter((c) => /permissions/.test(c[0]));
        expect(warns).toHaveLength(1);
        expect(warns[0]).toHaveLength(1);
        expect(warns[0][0]).not.toContain(dir);
    });

    test('does not chmod through a symlinked .log file', () => {
        const dir = path.join(tmpDir, 'sym');
        fs.mkdirSync(dir);
        const target = path.join(tmpDir, 'target.txt');
        fs.writeFileSync(target, 'x');
        fs.chmodSync(target, 0o644);
        fs.symlinkSync(target, path.join(dir, 'link.log'));
        new Logger({ logDir: dir, rotation: { enabled: false } });
        expect(mode(target)).toBe(0o644);
        // A non-regular .log entry counts as a failure, so the operator is told.
        expect(console.warn.mock.calls.some((c) => /permissions/.test(c[0]))).toBe(true);
    });

    test('a symlinked log dir (volume mount) is resolved and its real dir tightened', () => {
        const real = path.join(tmpDir, 'real');
        fs.mkdirSync(real);
        fs.chmodSync(real, 0o755);
        const link = path.join(tmpDir, 'linkdir');
        fs.symlinkSync(real, link);
        const file = path.join(real, 'svc.log');
        fs.writeFileSync(file, 'x');
        fs.chmodSync(file, 0o664);
        new Logger({ logDir: link, rotation: { enabled: false } });
        expect(mode(real)).toBe(0o700);
        expect(mode(file)).toBe(0o600);
        expect(console.warn.mock.calls.some((c) => /permissions/.test(c[0]))).toBe(false);
    });

    test('one unchmoddable file does not stop the others', () => {
        const dir = path.join(tmpDir, 'partial');
        fs.mkdirSync(dir);
        const a = path.join(dir, 'a.log');
        const b = path.join(dir, 'b.log');
        for (const f of [a, b]) { fs.writeFileSync(f, 'x'); fs.chmodSync(f, 0o664); }
        const realOpen = fs.openSync.bind(fs);
        jest.spyOn(fs, 'openSync').mockImplementation((p, ...rest) => {
            if (path.basename(String(p)) === 'a.log') throw new Error('EPERM');
            return realOpen(p, ...rest);
        });
        expect(() => new Logger({ logDir: dir, rotation: { enabled: false } })).not.toThrow();
        expect(mode(b)).toBe(0o600);
        expect(mode(a)).toBe(0o664);
        expect(mode(dir)).toBe(0o700);
        expect(console.warn.mock.calls.filter((c) => /permissions/.test(c[0]))).toHaveLength(1);
    });
});
