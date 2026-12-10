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

/**
 * #994 — a method that is not VIRTUAL is bound statically. A subclass that declares a method of
 * the same name and signature hides it: a call through a reference typed as that subclass (or a
 * class below it) runs the subclass's method, SELF inside the subclass's methods is the subclass,
 * and `PARENT.Shut` inside it reaches the parent's. So the hiding class and its subtree are not
 * the parent method's references. They were listed: the family was every subclass, and a rename
 * of the parent method rewrote the hiding class's implementation header (not its prototype), so
 * the build broke.
 *
 * Compiled and run on C10 and C12: `&PBase` holding a PKid reaches PBase.Shut; `&PKid` and
 * `&PGrand` reach PKid.Shut; `&PSib` reaches PBase.Shut; SELF in PBase.Run reaches PBase.Shut on
 * a PKid; SELF in PKid.Go reaches PKid.Shut; PARENT.Shut in PKid.Shut reaches PBase.Shut.
 */
const FILES: { [rel: string]: string[] } = {
    'app.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('base.inc'),ONCE",               // 1
        "  INCLUDE('outer.inc'),ONCE",              // 2
        '  MAP',                                    // 3
        '  END',                                    // 4
        '  CODE',                                   // 5
    ],
    'base.inc': [
        "PBase     CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 0
        'Shut        PROCEDURE(LONG n)',                                       // 1
        'Run         PROCEDURE()',                                             // 2
        '          END',                                                       // 3
        "PKid      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 4
        'Shut        PROCEDURE(LONG n)',                                       // 5
        'Go          PROCEDURE()',                                             // 6
        '          END',                                                       // 7
        "PGrand    CLASS(PKid),TYPE,MODULE('base.clw'),LINK('base.clw')",      // 8
        '          END',                                                       // 9
        "PSib      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 10
        'Hop         PROCEDURE()',                                             // 11
        '          END',                                                       // 12
        "PSibKid   CLASS(PSib),TYPE,MODULE('base.clw'),LINK('base.clw')",      // 13
        'Shut        PROCEDURE(LONG n)',                                       // 14
        '          END',                                                       // 15
        "PNew      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 16
        'Shut        PROCEDURE(*STRING s)',                                    // 17
        '          END',                                                       // 18
    ],
    'base.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'PBase.Shut     PROCEDURE(LONG n)',         // 3
        '  CODE',                                   // 4
        'PBase.Run      PROCEDURE()',               // 5
        '  CODE',                                   // 6
        '  SELF.Shut(1)',                           // 7
        'PKid.Shut      PROCEDURE(LONG n)',         // 8
        '  CODE',                                   // 9
        '  PARENT.Shut(n)',                         // 10
        'PKid.Go        PROCEDURE()',               // 11
        '  CODE',                                   // 12
        '  SELF.Shut(2)',                           // 13
        'PSib.Hop       PROCEDURE()',               // 14
        '  CODE',                                   // 15
        '  SELF.Shut(3)',                           // 16
        'PSibKid.Shut   PROCEDURE(LONG n)',         // 17
        '  CODE',                                   // 18
        '  PARENT.Shut(n)',                         // 19
        'PNew.Shut      PROCEDURE(*STRING s)',      // 20
        '  CODE',                                   // 21
    ],
    'outer.inc': [
        "Outer     CLASS,TYPE,MODULE('outer.clw'),LINK('outer.clw')",          // 0
        'PB          &PBase',                                                  // 1
        'PK          &PKid',                                                   // 2
        'PG          &PGrand',                                                 // 3
        'PS          &PSib',                                                   // 4
        'PSK         &PSibKid',                                                // 5
        'PN          &PNew',                                                   // 6
        'Run         PROCEDURE()',                                             // 7
        '          END',                                                       // 8
    ],
    'outer.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Outer.Run  PROCEDURE()',                   // 3
        'k            &PKid',                       // 4
        '  CODE',                                   // 5
        '  SELF.PB.Shut(1)',                        // 6
        '  SELF.PK.Shut(2)',                        // 7
        '  SELF.PG.Shut(3)',                        // 8
        '  SELF.PS.Shut(4)',                        // 9
        '  SELF.PSK.Shut(5)',                       // 10
        '  SELF.PN.Shut(6)',                        // 11
        '  k.Shut(7)',                              // 12
    ],
};

suite('References and Rename: a subclass method that hides a method that is not virtual (#994)', () => {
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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs994-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-994}');
        const seedPaths: string[] = [];
        for (const [rel, lines] of Object.entries(FILES)) {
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

    // PBase.Shut: its prototype and implementation, SELF.Shut in its own Run and in PSib.Hop
    // (PSib declares no Shut), PARENT.Shut in PKid.Shut and in PSibKid.Shut (PSib's parent's), and
    // the calls through &PBase, &PSib and &PNew (whose Shut(*STRING) is a new overload: a call
    // with a LONG runs PBase.Shut). Not PKid, PGrand or PSibKid: they hide it.
    const PBASE_SHUT = [
        'base.clw:10', 'base.clw:16', 'base.clw:19', 'base.clw:3', 'base.clw:7',
        'base.inc:1',
        'outer.clw:11', 'outer.clw:6', 'outer.clw:9',
    ];

    test("from the method's prototype, the hiding classes and their subtrees are left out", async () => {
        assert.deepStrictEqual(await refs('base.inc', 1, 0), PBASE_SHUT);
    });

    test("from the method's implementation header, the same list", async () => {
        assert.deepStrictEqual(await refs('base.clw', 3, 7), PBASE_SHUT);
    });

    test('from a call through a reference to the class, the same list', async () => {
        assert.deepStrictEqual(await refs('outer.clw', 6, 11), PBASE_SHUT);
    });

    test('from a call through a reference to a subclass that does not hide it, the same list', async () => {
        assert.deepStrictEqual(await refs('outer.clw', 9, 11), PBASE_SHUT);
    });

    test('from PARENT.Shut in the hiding method, the same list', async () => {
        assert.deepStrictEqual(await refs('base.clw', 10, 10), PBASE_SHUT);
    });

    // PKid.Shut: its own subtree. The local `k &PKid` is PKid's call.
    const PKID_SHUT = ['base.clw:13', 'base.clw:8', 'base.inc:5', 'outer.clw:12', 'outer.clw:7', 'outer.clw:8'];

    test("from the hiding method, its own subtree", async () => {
        assert.deepStrictEqual(await refs('base.inc', 5, 0), PKID_SHUT);
        assert.deepStrictEqual(await refs('base.clw', 8, 6), PKID_SHUT);
        assert.deepStrictEqual(await refs('outer.clw', 8, 11), PKID_SHUT);
    });

    test('from the method hidden two levels down, its own subtree', async () => {
        assert.deepStrictEqual(await refs('base.inc', 14, 0), ['base.clw:17', 'base.inc:14', 'outer.clw:10']);
    });

    test("a rename of the method leaves the hiding classes' methods and calls alone", async () => {
        assert.deepStrictEqual(await renamed('base.inc', 1, 0), PBASE_SHUT);
    });

    test('a rename of the hiding method edits its own subtree', async () => {
        assert.deepStrictEqual(await renamed('base.inc', 5, 0), PKID_SHUT);
    });
});
