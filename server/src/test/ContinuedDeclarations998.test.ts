import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Location } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { ExpExportIndex } from '../services/ExpExportIndex';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';

/** A one-project solution on disk holding `files`, set up before each test. */
function useSolution(files: { [rel: string]: string[] }) {
    let dir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    const docs = new Map<string, TextDocument>();

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs998-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-998}');
        const seedPaths: string[] = [];
        for (const [rel, lines] of Object.entries(files)) {
            const content = lines.join('\r\n');
            const p = path.join(dir, rel);
            fs.writeFileSync(p, content);
            project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
            seedPaths.push(p);
            const doc = TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, content);
            tc.getTokens(doc);
            docs.set(rel, doc);
        }
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = {
            solution: { projects: [project] },
            findProjectForFile: () => project,
            getProjectPathForFile: () => dir,
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        } as unknown as SolutionManager;
        FileRelationshipGraph.getInstance().reset();
        await FileRelationshipGraph.getInstance().buildInBackground(seedPaths);
        ReferenceCountIndex.getInstance().reset();
        await ReferenceCountIndex.getInstance().buildInBackground(seedPaths);
        StructureDeclarationIndexer.getInstance().clearCache();
        await StructureDeclarationIndexer.getInstance().buildIndex(dir);
    });

    teardown(() => {
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        ExpExportIndex.getInstance().reset();
        StructureDeclarationIndexer.getInstance().clearCache();
        serverSettings.libsrcPaths = savedLibsrc;
        serverSettings.redirectionFile = savedRed;
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    const where = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
    const refs = async (file: string, line: number, character: number): Promise<string[]> => {
        const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
        return [...new Set((locs ?? []).map((l: Location) => where(l.uri, l.range.start.line)))].sort();
    };
    /** The lines a rename to Close edits, as `file:line`, sorted. */
    const renamed = async (file: string, line: number, character: number): Promise<string[]> => {
        const edit = await new RenameProvider().provideRename(docs.get(file)!, { line, character }, 'Close');
        const changes = (edit?.documentChanges ?? []) as Array<{ textDocument: { uri: string }; edits: Array<{ range: { start: { line: number } } }> }>;
        return [...new Set(changes.flatMap(dc => dc.edits.map(e => where(dc.textDocument.uri, e.range.start.line))))].sort();
    };
    return { refs, renamed };
}

/**
 * #998 — a method declaration continued with `|` is read whole (logicalLine, #853) wherever
 * References and Rename read one, as one written on a single line. Compiled and run on C10 and C12:
 * - Base.Open's VIRTUAL and Kid.Open's DERIVED sit on the continuation line. Dispatch is virtual
 *   (`&Base` holding a Kid reaches Kid.Open), so a rename from Kid.Open is refused as one from an
 *   override (#992).
 * - ThisW, a local class, declares `Shut PROCEDURE(|` / `LONG n)` over Base.Shut, which is not
 *   virtual: `ThisW.Shut(1)` reaches ThisW.Shut, so ThisW hides it (#994).
 * - ThisX writes the implementation header of `Shut PROCEDURE(LONG n)` as `ThisX.Shut PROCEDURE(|` /
 *   `LONG n)`, beside a one-line `Shut PROCEDURE(*STRING s)`: `ThisX.Shut(1)` reaches the LONG
 *   overload and `ThisX.Shut(S)` the *STRING one (#989).
 */
const FILES: { [rel: string]: string[] } = {
    'app.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('base.inc'),ONCE",               // 1
        '  MAP',                                    // 2
        '  END',                                    // 3
        '  CODE',                                   // 4
    ],
    'base.inc': [
        "Base      CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 0
        'Open        PROCEDURE(LONG n), |',                                    // 1
        '              VIRTUAL',                                               // 2
        'Shut        PROCEDURE(LONG n)',                                       // 3
        '          END',                                                       // 4
        "Kid       CLASS(Base),TYPE,MODULE('base.clw'),LINK('base.clw')",      // 5
        'Open        PROCEDURE(LONG n), |',                                    // 6
        '              DERIVED',                                               // 7
        '          END',                                                       // 8
    ],
    'base.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Base.Open      PROCEDURE(LONG n)',         // 3
        '  CODE',                                   // 4
        'Base.Shut      PROCEDURE(LONG n)',         // 5
        '  CODE',                                   // 6
        '  SELF.Open(1)',                           // 7
        'Kid.Open       PROCEDURE(LONG n)',         // 8
        '  CODE',                                   // 9
    ],
    'win.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    W PROCEDURE()',                        // 2
        '  END',                                    // 3
        'ThisW        CLASS(Base)',                 // 4
        'Shut           PROCEDURE(|',               // 5
        '                 LONG n)',                 // 6
        '             END',                         // 7
        'W            PROCEDURE()',                 // 8
        '  CODE',                                   // 9
        '  ThisW.Shut(1)',                          // 10
        'ThisW.Shut   PROCEDURE(LONG n)',           // 11
        '  CODE',                                   // 12
    ],
    // ThisV: two Shut overloads, the hiding one continued; *STRING is a new overload.
    'w2.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    V PROCEDURE()',                        // 2
        '  END',                                    // 3
        'ThisV        CLASS(Base)',                 // 4
        'Shut           PROCEDURE(*STRING s)',      // 5
        'Shut           PROCEDURE(|',               // 6
        '                 LONG n)',                 // 7
        '             END',                         // 8
        'V            PROCEDURE()',                 // 9
        'S              STRING(10)',                // 10
        '  CODE',                                   // 11
        '  ThisV.Shut(1)',                          // 12
        '  ThisV.Shut(S)',                          // 13
        'ThisV.Shut   PROCEDURE(*STRING s)',        // 14
        '  CODE',                                   // 15
        'ThisV.Shut   PROCEDURE(LONG n)',           // 16
        '  CODE',                                   // 17
    ],
    'w3.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    X PROCEDURE()',                        // 2
        '  END',                                    // 3
        'ThisX        CLASS(Base)',                 // 4
        'Shut           PROCEDURE(*STRING s)',      // 5
        'Shut           PROCEDURE(LONG n)',         // 6
        '             END',                         // 7
        'X            PROCEDURE()',                 // 8
        'S              STRING(10)',                // 9
        '  CODE',                                   // 10
        '  ThisX.Shut(1)',                          // 11
        '  ThisX.Shut(S)',                          // 12
        'ThisX.Shut   PROCEDURE(*STRING s)',        // 13
        '  CODE',                                   // 14
        'ThisX.Shut   PROCEDURE(|',                 // 15
        '                 LONG n)',                 // 16
        '  CODE',                                   // 17
    ],
};

const OVERRIDE = 'Open overrides Base.Open: rename Base.Open to rename every override';

suite('References and Rename: a declaration continued with a bar (#998)', () => {
    const { refs, renamed } = useSolution(FILES);

    /** The refusal text of a rename from file:line:character, or 'allowed'. */
    const refusal = async (file: string, line: number, character: number): Promise<string> => {
        try { await renamed(file, line, character); return 'allowed'; }
        catch (e) { return (e as Error).message; }
    };

    test('a rename from an override whose DERIVED is on the continuation line is refused', async () => {
        assert.strictEqual(await refusal('base.inc', 6, 0), OVERRIDE);
    });

    test("a rename from that override's implementation header is refused", async () => {
        assert.strictEqual(await refusal('base.clw', 8, 6), OVERRIDE);
    });

    test("the virtual method's references hold the override", async () => {
        const list = await refs('base.inc', 1, 0);
        assert.deepStrictEqual(['base.inc:6', 'base.clw:8'].filter(w => !list.includes(w)), [], list.join(', '));
    });

    test('a local class whose hiding prototype is continued is left out of the method it hides', async () => {
        assert.deepStrictEqual(await refs('base.inc', 3, 0), ['base.clw:5', 'base.inc:3']);
    });

    test('from the hiding prototype, its own list', async () => {
        assert.deepStrictEqual(await refs('win.clw', 5, 0), ['win.clw:10', 'win.clw:11', 'win.clw:5']);
    });

    test('from the hiding implementation header, its own list', async () => {
        assert.deepStrictEqual(await refs('win.clw', 11, 6), ['win.clw:10', 'win.clw:11', 'win.clw:5']);
    });

    test("from the continued overload's implementation header, that overload's list", async () => {
        assert.deepStrictEqual(await refs('w2.clw', 16, 6), ['w2.clw:12', 'w2.clw:16', 'w2.clw:6']);
    });

    test("from the continued overload's prototype, that overload's list", async () => {
        assert.deepStrictEqual(await refs('w2.clw', 6, 0), ['w2.clw:12', 'w2.clw:16', 'w2.clw:6']);
    });

    test("from an overload's implementation header continued with a bar, that overload's list", async () => {
        assert.deepStrictEqual(await refs('w3.clw', 15, 6), ['w3.clw:11', 'w3.clw:15', 'w3.clw:6']);
    });

    test("from the other overload's one-line implementation header, its own list", async () => {
        assert.deepStrictEqual(await refs('w3.clw', 13, 6), ['w3.clw:12', 'w3.clw:13', 'w3.clw:5']);
    });

    test("a rename from an overload's implementation header continued with a bar edits that overload", async () => {
        assert.deepStrictEqual(await renamed('w3.clw', 15, 6), ['w3.clw:11', 'w3.clw:15', 'w3.clw:6']);
    });
});
