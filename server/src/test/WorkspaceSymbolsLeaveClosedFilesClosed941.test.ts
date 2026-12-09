import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { WorkspaceSymbolProvider } from '../providers/WorkspaceSymbolProvider';
import { SolutionManager } from '../solution/solutionManager';
import { setServerInitialized } from '../serverState';
import { pathToCanonicalUri } from '../utils/UriUtils';

/**
 * #941 — workspace symbol search (Ctrl+T) made a plain document for every project file the
 * editor does not have open and asked its tokens, which left every one of them in the
 * open-document map for the server's life (never checked against the file's date, never
 * bounded). It is to list what it listed and register nothing: a file it reads is kept as a
 * list of its symbols with the dates it was read at, and a later query reads it again only when
 * a date has moved or the token cache has dropped the file.
 */
const MODULE_A = [
    "  MEMBER('prog.clw')",
    '  MAP',
    '  END',
    'Counter      CLASS,TYPE',
    'Total          LONG',
    'Add            PROCEDURE(LONG pValue)',
    '             END',
    'Alpha PROCEDURE()',
    'Local  LONG',
    '  CODE',
    'Counter.Add PROCEDURE(LONG pValue)',
    '  CODE',
];
const MODULE_B = [
    "  MEMBER('prog.clw')",
    '  MAP',
    '  END',
    'Settings     GROUP,PRE(Set)',
    'Name           STRING(20)',
    '             END',
    'Beta PROCEDURE(LONG pCount),LONG',
    '  CODE',
    '  RETURN pCount',
];
const OPEN = [
    "  MEMBER('prog.clw')",
    '  MAP',
    '  END',
    'Gamma PROCEDURE()',
    '  CODE',
];
const text = (lines: string[]) => lines.join('\r\n');
const uriOf = (file: string) => `file:///${file.replace(/\\/g, '/')}`;
const cache = () => TokenCache.getInstance();

suite('Workspace symbols leave closed project files out of the open-document map (#941)', () => {
    const holder = SolutionManager as unknown as { instance: unknown };
    let savedSm: unknown;
    let root: string;
    let openDoc: TextDocument;
    let restore: (() => void)[] = [];
    const provider = new WorkspaceSymbolProvider();

    setup(() => {
        setServerInitialized(true);
        cache().clearAllTokens();
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-symbols-941-'));
        fs.writeFileSync(path.join(root, 'moda.clw'), text(MODULE_A));
        fs.writeFileSync(path.join(root, 'modb.clw'), text(MODULE_B));
        fs.writeFileSync(path.join(root, 'open.clw'), text(OPEN));
        savedSm = holder.instance;
        holder.instance = {
            solution: { projects: [{ name: 'App', path: root, sourceFiles: [{ relativePath: 'moda.clw' }, { relativePath: 'modb.clw' }, { relativePath: 'open.clw' }] }] },
            findFileWithExtension: async () => ({ path: '', source: '' }),
        };
        // The spelling VS Code gives an open file.
        openDoc = TextDocument.create(pathToCanonicalUri(path.join(root, 'open.clw')), 'clarion', 1, text(OPEN));
        cache().getTokens(openDoc);
    });
    teardown(() => {
        for (const undo of restore) undo();
        restore = [];
        holder.instance = savedSm;
        cache().clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    /** Each symbol as `name | kind | container | line | file`, in the order listed. */
    const search = async (query: string) => (await provider.provideWorkspaceSymbols(query)).map(s => [
        s.name, s.kind, s.containerName ?? '', s.location.range.start.line,
        path.basename(decodeURIComponent(s.location.uri)).toLowerCase(),
    ].join(' | '));

    /** Counts the tokenizer's runs from here on. */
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

    const touch = (file: string, lines: string[]) => {
        fs.writeFileSync(file, text(lines));
        const moved = new Date(Date.now() + 5000);
        fs.utimesSync(file, moved, moved);
    };

    test('a query leaves only the open file in the open-document map', async () => {
        await search('');
        assert.deepStrictEqual(cache().getAllCachedUris(), [openDoc.uri]);
    });

    test('the same list as before: the open file from the editor, then every project file', async () => {
        assert.deepStrictEqual(await search(''), [
            'Gamma | 12 |  | 3 | open.clw',
            'Counter | 5 | CLASS | 3 | moda.clw',
            'Total | 13 | Counter | 4 | moda.clw',
            'Add | 12 | Counter | 5 | moda.clw',
            'Alpha | 12 |  | 7 | moda.clw',
            'Local | 13 | Alpha | 8 | moda.clw',
            'Counter.Add | 12 | ( LONG pValue ) | 10 | moda.clw',
            'Settings | 23 | GROUP,PRE(Set) | 3 | modb.clw',
            'Name | 13 | Settings | 4 | modb.clw',
            'Beta | 12 | ( LONG pCount ) | 6 | modb.clw',
        ]);
        assert.deepStrictEqual(await search('count'), [
            'Counter | 5 | CLASS | 3 | moda.clw',
            'Counter.Add | 12 | ( LONG pValue ) | 10 | moda.clw',
        ]);
    });

    test('a second query tokenizes nothing and leaves the closed-file cache as it was', async () => {
        await search('Alpha');
        const runs = countingTokenizes();
        assert.deepStrictEqual(await search('Beta'), ['Beta | 12 | ( LONG pCount ) | 6 | modb.clw']);
        assert.deepStrictEqual({ runs: runs.runs, closedFileEntries: cache().closedFileCacheSize }, { runs: 0, closedFileEntries: 0 });
    });

    test('a file changed on disk, with no watched-file event: a later query lists what it holds now', async () => {
        assert.strictEqual((await search('Alpha')).length, 1);
        touch(path.join(root, 'moda.clw'), MODULE_A.map(l => l.replace('Alpha PROCEDURE()', 'Renamed PROCEDURE()')));
        const found = await later(60_000, async () => ({ alpha: await search('Alpha'), renamed: await search('Renamed') }));
        assert.deepStrictEqual(found, { alpha: [], renamed: ['Renamed | 12 |  | 7 | moda.clw'] });
        assert.deepStrictEqual(cache().getAllCachedUris(), [openDoc.uri]);
    });

    test('a file the token cache drops is read again, whatever its date', async () => {
        const file = path.join(root, 'modb.clw');
        assert.strictEqual((await search('Beta')).length, 1);
        const { mtime } = fs.statSync(file);
        fs.writeFileSync(file, text(MODULE_B.map(l => l.replace('Beta PROCEDURE', 'Delta PROCEDURE'))));
        fs.utimesSync(file, mtime, mtime);   // the date it was read at: only the clear tells
        cache().clearTokens(uriOf(file));
        assert.deepStrictEqual(await search('Delta'), ['Delta | 12 | ( LONG pCount ) | 6 | modb.clw']);
    });

    test('a file opened in the editor is listed as the editor holds it', async () => {
        await search('');
        const edited = MODULE_A.map(l => l.replace('Alpha PROCEDURE()', 'Typed PROCEDURE()'));
        const doc = TextDocument.create(pathToCanonicalUri(path.join(root, 'moda.clw')), 'clarion', 2, text(edited));
        cache().getTokens(doc);
        assert.deepStrictEqual({ alpha: await search('Alpha'), typed: await search('Typed') },
            { alpha: [], typed: ['Typed | 12 |  | 7 | moda.clw'] });
    });
});
