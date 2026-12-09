import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CancellationTokenSource } from 'vscode-languageserver';
import { TokenCache } from '../TokenCache';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { WorkspaceSymbolProvider } from '../providers/WorkspaceSymbolProvider';
import { SolutionManager } from '../solution/solutionManager';
import { setServerInitialized } from '../serverState';

/**
 * #941 — what workspace symbol search keeps of the project files the editor does not have open
 * (a list of symbols per file, and where each project file was found), and when it lets go of it.
 */
const procedure = (name: string) => ["  MEMBER('prog.clw')", '  MAP', '  END', `${name} PROCEDURE()`, '  CODE'].join('\r\n');
const uriOf = (file: string) => `file:///${file.replace(/\\/g, '/')}`;
const cache = () => TokenCache.getInstance();
// The module object itself: a test's own `import * as fs` is a copy whose members read through to it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeFs: { readFileSync: (...args: unknown[]) => unknown } = require('fs');

type Lookup = (fileName: string) => Promise<{ path: string; source: string }>;

suite('Workspace symbols: what is kept of unopened project files, and when it goes (#941)', () => {
    const holder = SolutionManager as unknown as { instance: unknown };
    let savedSm: unknown;
    let root: string;
    let lookups: string[];
    let answer: Lookup;
    let sm: { solution: unknown; findFileWithExtension: Lookup };
    let restore: (() => void)[] = [];

    const solutionOf = (files: string[]) => ({ projects: [{ name: 'App', path: path.join(root, 'proj'), sourceFiles: files.map(relativePath => ({ relativePath })) }] });
    const redirected = (fileName: string) => fileName.toLowerCase() === 'far.clw'
        ? { path: path.join(root, 'elsewhere', 'far.clw'), source: 'redirection' }
        : { path: '', source: '' };

    setup(() => {
        setServerInitialized(true);
        cache().clearAllTokens();
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-store-941-'));
        fs.mkdirSync(path.join(root, 'proj'));
        fs.mkdirSync(path.join(root, 'elsewhere'));
        fs.writeFileSync(path.join(root, 'proj', 'near.clw'), procedure('NearProc'));
        fs.writeFileSync(path.join(root, 'elsewhere', 'far.clw'), procedure('FarProc'));
        lookups = [];
        answer = async fileName => redirected(fileName);
        savedSm = holder.instance;
        sm = {
            solution: solutionOf(['near.clw', 'far.clw', 'gone.clw']),
            findFileWithExtension: (fileName: string) => { lookups.push(fileName.toLowerCase()); return answer(fileName); },
        };
        holder.instance = sm;
    });
    teardown(() => {
        for (const undo of restore) undo();
        restore = [];
        holder.instance = savedSm;
        setServerInitialized(true);
        cache().clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    const provider = new WorkspaceSymbolProvider();
    /** Each symbol as `name in folder/file`. */
    const search = async (query: string, token?: CancellationTokenSource['token']) => (await provider.provideWorkspaceSymbols(query, token))
        .map(s => `${s.name} in ${path.relative(root, decodeURIComponent(s.location.uri.replace(/^file:\/\/\//i, ''))).replace(/\\/g, '/').toLowerCase()}`);

    const countingTokenizes = (): { runs: number } => {
        const proto = ClarionTokenizer.prototype as unknown as { tokenize: (...args: unknown[]) => unknown };
        const original = proto.tokenize;
        const counter = { runs: 0 };
        proto.tokenize = function (this: unknown, ...args: unknown[]) {
            counter.runs++;
            return original.apply(this, args);
        };
        restore.push(() => { proto.tokenize = original; });
        return counter;
    };

    /** Runs `body` with the clock `ms` ahead: the dates a query looked at are looked at again. */
    const later = async <T>(ms: number, body: () => Promise<T>): Promise<T> => {
        const realNow = Date.now;
        Date.now = () => realNow() + ms;
        try { return await body(); } finally { Date.now = realNow; }
    };

    // --- where a project file is (#959) ---

    test('each project file missing from its folder is looked up once per solution load', async () => {
        await search('');
        await later(60_000, () => search(''));
        assert.deepStrictEqual(lookups.sort(), ['far.clw', 'gone.clw']);
        sm.solution = solutionOf(['near.clw', 'far.clw', 'gone.clw']);   // a new load of the solution
        await search('');
        assert.deepStrictEqual(lookups.sort(), ['far.clw', 'far.clw', 'gone.clw', 'gone.clw']);
    });

    test('a lookup made before the server is initialized is made again once it is', async () => {
        setServerInitialized(false);
        await search('');
        setServerInitialized(true);
        assert.deepStrictEqual(await search('FarProc'), ['FarProc in elsewhere/far.clw']);
        assert.deepStrictEqual(lookups.sort(), ['far.clw', 'far.clw', 'gone.clw', 'gone.clw']);
    });

    test('a project file created where the lookup finds it is listed after its watched-file event', async () => {
        assert.deepStrictEqual(await search('GoneProc'), []);
        const created = path.join(root, 'elsewhere', 'gone.clw');
        fs.writeFileSync(created, procedure('GoneProc'));
        answer = async fileName => fileName.toLowerCase() === 'gone.clw' ? { path: created, source: 'redirection' } : redirected(fileName);
        cache().clearTokens(uriOf(created));   // what a watched-file event does, for every change
        assert.deepStrictEqual(await search('GoneProc'), ['GoneProc in elsewhere/gone.clw']);
    });

    test('a query still running when the solution is loaded again leaves nothing in the new load\'s store', async () => {
        // The first query's lookup of far.clw is answered only after the reload.
        let answerFirst!: () => void;
        let lookupStarted!: () => void;
        const started = new Promise<void>(resolve => { lookupStarted = resolve; });
        answer = fileName => fileName.toLowerCase() !== 'far.clw' ? Promise.resolve(redirected(fileName)) : new Promise(resolve => {
            lookupStarted();
            answerFirst = () => resolve(redirected(fileName));
        });
        const first = search('');
        await started;

        // The new load places far.clw in another folder.
        fs.mkdirSync(path.join(root, 'other'));
        fs.writeFileSync(path.join(root, 'other', 'far.clw'), procedure('OtherProc'));
        answer = async fileName => fileName.toLowerCase() === 'far.clw' ? { path: path.join(root, 'other', 'far.clw'), source: 'redirection' } : redirected(fileName);
        sm.solution = solutionOf(['near.clw', 'far.clw', 'gone.clw']);
        assert.deepStrictEqual(await search('Proc'), ['NearProc in proj/near.clw', 'OtherProc in other/far.clw']);

        answerFirst();
        await first;
        assert.deepStrictEqual(await search('Proc'), ['NearProc in proj/near.clw', 'OtherProc in other/far.clw']);
    });

    // --- the symbols kept per file ---

    test('an unreadable project file is not read again until its date moves', async () => {
        fs.mkdirSync(path.join(root, 'proj', 'bad.clw'));   // there, and no file can be read from it
        sm.solution = solutionOf(['near.clw', 'bad.clw']);
        const original = nodeFs.readFileSync;
        let reads = 0;
        nodeFs.readFileSync = function (this: unknown, ...args: unknown[]) {
            if (String(args[0]).toLowerCase().endsWith('bad.clw')) reads++;
            return original.apply(this, args);
        };
        restore.push(() => { nodeFs.readFileSync = original; });
        assert.deepStrictEqual(await search('Proc'), ['NearProc in proj/near.clw']);
        assert.deepStrictEqual(await later(60_000, () => search('Proc')), ['NearProc in proj/near.clw']);
        assert.strictEqual(reads, 1);
    });

    test('a deleted project file leaves the list, and is listed again when it comes back', async () => {
        const near = path.join(root, 'proj', 'near.clw');
        assert.deepStrictEqual(await search('NearProc'), ['NearProc in proj/near.clw']);
        fs.rmSync(near);
        assert.deepStrictEqual(await later(60_000, () => search('NearProc')), []);
        fs.writeFileSync(near, procedure('NearProc'));
        assert.deepStrictEqual(await later(120_000, () => search('NearProc')), ['NearProc in proj/near.clw']);
    });

    test('a file is read again when a file its COMPILE decisions were read from changes', async () => {
        const ver = path.join(root, 'proj', 'ver.inc');
        fs.writeFileSync(ver, 'App:Version  EQUATE(1)\r\n');
        fs.writeFileSync(path.join(root, 'proj', 'near.clw'), [
            "  MEMBER('prog.clw')",
            "  INCLUDE('ver.inc'),ONCE",
            "  COMPILE ('###', App:Version = 1)",
            "     INCLUDE('one.inc'),ONCE",
            '! ###',
            '  MAP',
            '  END',
            'NearProc PROCEDURE()',
            '  CODE',
        ].join('\r\n'));
        sm.solution = solutionOf(['near.clw']);
        await search('');
        const runs = countingTokenizes();
        await later(60_000, () => search(''));
        assert.strictEqual(runs.runs, 0, 'nothing has changed');
        fs.writeFileSync(ver, 'App:Version  EQUATE(2)\r\n');
        const moved = new Date(Date.now() + 5000);
        fs.utimesSync(ver, moved, moved);   // the includer keeps its date
        assert.deepStrictEqual(await later(120_000, () => search('NearProc')), ['NearProc in proj/near.clw']);
        assert.strictEqual(runs.runs, 1, 'the includer is read again');
    });

    test('a new load of the solution reads every file again', async () => {
        await search('');
        const runs = countingTokenizes();
        sm.solution = solutionOf(['near.clw', 'far.clw', 'gone.clw']);
        assert.deepStrictEqual(await search('Proc'), ['NearProc in proj/near.clw', 'FarProc in elsewhere/far.clw']);
        assert.strictEqual(runs.runs, 2);
    });

    test('a clear of all tokens reads every file again and looks the missing ones up again', async () => {
        await search('');
        const runs = countingTokenizes();
        cache().clearAllTokens();
        assert.deepStrictEqual(await search('Proc'), ['NearProc in proj/near.clw', 'FarProc in elsewhere/far.clw']);
        assert.deepStrictEqual({ runs: runs.runs, lookups: lookups.sort() }, { runs: 2, lookups: ['far.clw', 'far.clw', 'gone.clw', 'gone.clw'] });
    });

    test('a cancelled query answers nothing and keeps nothing from being listed by the next', async () => {
        const source = new CancellationTokenSource();
        source.cancel();
        assert.deepStrictEqual(await search('Proc', source.token), []);
        assert.deepStrictEqual(await search('Proc'), ['NearProc in proj/near.clw', 'FarProc in elsewhere/far.clw']);
    });
});
