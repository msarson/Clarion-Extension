import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WordCompletionProvider } from '../providers/WordCompletionProvider';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { setServerInitialized } from '../serverState';

/**
 * #941 — word completion in a MEMBER module reads the PROGRAM, and the files the PROGRAM
 * INCLUDEs in its data section, for the globals and procedures to offer. Each was read from
 * disk, made into a plain document and tokenized, which left it in the open-document map for
 * the server's life: never bounded, and never checked against the file's date, so a change
 * on disk was not seen. They are read through the closed-file cache; the list of the
 * PROGRAM's globals is still worked out once and replayed while the files are unchanged.
 */
const PROGRAM = [
    '  PROGRAM',
    "  INCLUDE('globals.inc'),ONCE",
    '  MAP',
    "    MODULE('mod.clw')",
    'Second PROCEDURE(LONG pValue)',
    '    END',
    '  END',
    'GlobalCount  LONG',
    '  CODE',
];
const INCLUDED = ['IncTotal     LONG'];
const MEMBER = ["  MEMBER('prog.clw')", '  MAP', '  END', 'Second PROCEDURE(LONG pValue)', '  CODE', '  X = 1'];
const text = (lines: string[]) => lines.join('\r\n');

suite('Word completion leaves the PROGRAM and its INCLUDEs out of the open-document map (#941)', () => {
    const holder = SolutionManager as unknown as { instance: unknown };
    const cache = TokenCache.getInstance();
    let dir = '';
    let savedSm: unknown;
    let savedMax: number;
    let memberDoc: TextDocument;
    let provider: WordCompletionProvider;
    /** How many times a file's globals were worked out from its tokens. */
    let walks = 0;

    const uriOf = (file: string) => `file:///${path.join(dir, file).replace(/\\/g, '/')}`;
    const openMap = () => cache.getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()).sort();
    const offered = async (partial: string) =>
        (await provider.provide(memberDoc, { line: 5, character: 2 + partial.length }, partial)).map(i => String(i.label)).sort();
    /** What the three kinds of name read from the other files give: a global, an INCLUDE's global, a procedure. */
    const fromProgram = async () => ({ G: await offered('G'), I: await offered('I'), S: await offered('S') });

    setup(() => {
        setServerInitialized(true);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc941-'));
        fs.writeFileSync(path.join(dir, 'prog.clw'), text(PROGRAM));
        fs.writeFileSync(path.join(dir, 'globals.inc'), text(INCLUDED));
        fs.writeFileSync(path.join(dir, 'other.clw'), text(["  MEMBER('prog.clw')", 'Other PROCEDURE()', '  CODE']));
        fs.writeFileSync(path.join(dir, 'mod.clw'), text(MEMBER));
        savedSm = holder.instance;
        holder.instance = null;
        savedMax = TokenCache.closedFileCacheMax;
        FileRelationshipGraph.getInstance().reset();
        cache.clearAllTokens();
        memberDoc = TextDocument.create(uriOf('mod.clw'), 'clarion', 1, text(MEMBER));
        cache.getTokens(memberDoc);
        provider = new WordCompletionProvider(cache, new ScopeAnalyzer(cache, SolutionManager.getInstance()));
        walks = 0;
        const spied = provider as unknown as { collectFileDataGlobals: (...args: unknown[]) => void };
        const real = spied.collectFileDataGlobals;
        spied.collectFileDataGlobals = function (this: unknown, ...args: unknown[]) { walks++; return real.apply(this, args); };
    });
    teardown(() => {
        holder.instance = savedSm;
        TokenCache.closedFileCacheMax = savedMax;
        FileRelationshipGraph.getInstance().reset();
        cache.clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    const OFFERED = { G: ['GlobalCount'], I: ['IncTotal'], S: ['Second'] };
    const picked = (all: { G: string[]; I: string[]; S: string[] }) => ({
        G: all.G.filter(l => l === 'GlobalCount' || l === 'GlobalTyped' || l === 'GlobalSaved'),
        I: all.I.filter(l => l === 'IncTotal'),
        S: all.S.filter(l => l === 'Second'),
    });

    test('the PROGRAM and its INCLUDE closed: the same names offered, nothing registered', async () => {
        assert.deepStrictEqual(picked(await fromProgram()), OFFERED);
        assert.deepStrictEqual(openMap(), ['mod.clw']);
    });

    test('a second completion works out the PROGRAM\'s globals zero times', async () => {
        const first = await fromProgram();
        assert.ok(walks > 0, 'the first completion works them out');
        walks = 0;
        assert.deepStrictEqual(await fromProgram(), first);
        assert.strictEqual(walks, 0);
    });

    test('after the PROGRAM has been evicted from the closed-file cache: the same names, worked out again', async () => {
        const first = await fromProgram();
        TokenCache.closedFileCacheMax = 1;
        cache.getTokensForClosedFile(uriOf('other.clw'));
        TokenCache.closedFileCacheMax = savedMax;
        assert.deepStrictEqual(await fromProgram(), first);
        assert.deepStrictEqual(openMap(), ['mod.clw']);
    });

    test('the PROGRAM changed on disk, with no watched-file event: the new global is offered', async () => {
        assert.deepStrictEqual(picked(await fromProgram()), OFFERED);
        fs.writeFileSync(path.join(dir, 'prog.clw'), text(PROGRAM.map(l => l.replace('GlobalCount  LONG', 'GlobalSaved  LONG'))));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(path.join(dir, 'prog.clw'), later, later);
        // The cache trusts a date it has looked at for a short while.
        const realNow = Date.now;
        Date.now = () => realNow() + 60_000;
        try {
            assert.deepStrictEqual(picked(await fromProgram()), { ...OFFERED, G: ['GlobalSaved'] });
        } finally {
            Date.now = realNow;
        }
    });

    test('the PROGRAM open with an unsaved edit: the editor\'s names, and what the editor holds is kept', async () => {
        const edited = text(PROGRAM.map(l => l.replace('GlobalCount  LONG', 'GlobalTyped  LONG')));
        const program = TextDocument.create(uriOf('prog.clw'), 'clarion', 2, edited);
        const held = cache.getTokens(program);
        const entry = () => (cache as unknown as { cache: Map<string, { version: number }> }).cache.get(TokenCache.canonicalKey(program.uri));
        assert.deepStrictEqual(picked(await fromProgram()), { ...OFFERED, G: ['GlobalTyped'] });
        assert.strictEqual(cache.getTokensByUri(program.uri), held, 'the open PROGRAM keeps its tokens');
        assert.strictEqual(cache.getDocumentText(program.uri), edited, 'and its text');
        assert.strictEqual(entry()?.version, 2, 'and the version the editor gave it');
        assert.deepStrictEqual(openMap(), ['mod.clw', 'prog.clw']);
    });
});
