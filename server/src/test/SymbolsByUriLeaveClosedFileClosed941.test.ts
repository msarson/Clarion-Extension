import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { ClarionDocumentSymbol, ClarionDocumentSymbolProvider } from '../providers/ClarionDocumentSymbolProvider';
import { documentSymbolsOfClosedFile } from '../utils/ClosedFileSymbols';
import { setServerInitialized } from '../serverState';

/**
 * #941 — a file's symbols asked for by uri (the solution tree asks for files that are not
 * open). The file was read, made into a plain document under the asked uri and tokenized,
 * which left it in the open-document map for the server's life. It is read through the
 * closed-file cache of the path it was found at, and answered under the asked uri.
 */
const SOURCE = [
    "  MEMBER('prog.clw')",
    '  MAP',
    '  END',
    'Counter      CLASS,TYPE',
    'Total          LONG',
    'Add            PROCEDURE(LONG pValue)',
    '             END',
    'First PROCEDURE()',
    'Local  LONG',
    '  CODE',
    'Counter.Add PROCEDURE(LONG pValue)',
    '  CODE',
];
const text = (lines: string[]) => lines.join('\r\n');

const cache = () => TokenCache.getInstance();
const uriOf = (file: string) => `file:///${file.replace(/\\/g, '/')}`;
const openMap = () => cache().getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()).sort();
/** The outline as indented `name @line` lines. */
const outline = (symbols: ClarionDocumentSymbol[], depth = 0): string[] =>
    symbols.flatMap(s => [`${'  '.repeat(depth)}${s.name} @${s.range.start.line}`, ...outline(s.children ?? [], depth + 1)]);

suite('A file\'s symbols asked for by uri leave a closed file out of the open-document map (#941)', () => {
    let root: string;
    let file: string;
    const provider = new ClarionDocumentSymbolProvider();
    const ask = (askedUri = uriOf(file), foundPath = file) => outline(documentSymbolsOfClosedFile(askedUri, foundPath, provider, cache()));

    setup(() => {
        setServerInitialized(true);
        cache().clearAllTokens();
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'symbols-by-uri-'));
        file = path.join(root, 'modone.clw');
        fs.writeFileSync(file, text(SOURCE));
    });
    teardown(() => {
        cache().clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    const OUTLINE: string[] = [
        'MAP @1',
        'CLASS (Counter) @3',
        '  Total LONG @4',
        '  Add @5',
        'First ( ) @7',
        '  Local LONG @8',
        'Counter.Add ( LONG pValue ) @10',
    ];

    test('a closed file: the same outline, nothing registered', () => {
        assert.deepStrictEqual(ask(), OUTLINE);
        assert.deepStrictEqual(openMap(), []);
    });

    test('asked under a uri that is not where the file was found: the same outline, neither registered', () => {
        const asked = uriOf(path.join(root, 'elsewhere', 'modone.clw'));
        assert.deepStrictEqual(ask(asked), OUTLINE);
        assert.deepStrictEqual(cache().getAllCachedUris(), []);
    });

    test('asked again after the file changed on disk, with no watched-file event: the new outline', () => {
        assert.deepStrictEqual(ask(), OUTLINE);
        fs.writeFileSync(file, text(SOURCE.map(l => l.replace('First PROCEDURE()', 'Renamed PROCEDURE()'))));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(file, later, later);
        // The cache trusts a date it has looked at for a short while.
        const realNow = Date.now;
        Date.now = () => realNow() + 60_000;
        try {
            assert.deepStrictEqual(ask(), OUTLINE.map(l => l.replace('First', 'Renamed')));
            assert.deepStrictEqual(openMap(), []);
        } finally {
            Date.now = realNow;
        }
    });

    test('the file open under another spelling of its uri, with an unsaved edit: the editor\'s outline, and the editor\'s text is kept', () => {
        const edited = text(SOURCE.map(l => l.replace('First PROCEDURE()', 'Typed PROCEDURE()')));
        const open = TextDocument.create(uriOf(file), 'clarion', 2, edited);
        const held = cache().getTokens(open);
        const asked = uriOf(file).replace(/^file:\/\/\/([A-Za-z]):/, (_m, drive: string) => `file:///${drive.toUpperCase()}%3A`);
        assert.notStrictEqual(asked, open.uri, 'the asked uri is spelled differently');
        assert.deepStrictEqual(ask(asked), OUTLINE.map(l => l.replace('First', 'Typed')));
        assert.strictEqual(cache().getTokensByUri(open.uri), held, 'the open file keeps its tokens');
        assert.strictEqual(cache().getDocumentText(open.uri), edited, 'and the text the editor holds');
        assert.deepStrictEqual(cache().getAllCachedUris().length, 1);
    });
});
