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
 * #992 — References and Rename on a virtual method. An override of a VIRTUAL method is itself
 * VIRTUAL or DERIVED (the compiler refuses an override with neither: "Procedure in parent CLASS
 * has VIRTUAL mismatch"), and a call through a reference to the base runs the override. So the
 * base's references are every override's too, at every level below it: the scan listed the
 * overrides' implementation headers but not their prototypes, and a rename from the base left
 * each override's prototype under the old name, which no longer compiles.
 *
 * A rename started on an override is refused: renaming one level breaks the link to the levels
 * above it. It names the method at the top, where the rename covers every override.
 *
 * A same-name method of a derived class over a method that is not VIRTUAL hides it (static
 * binding: `&PBase` reaches PBase.Shut, `&PKid` PKid.Shut); neither change applies to it.
 */

/**
 * A one-project solution on disk, with an optional library folder (a libsrc path the
 * redirection file also names) holding include files outside the project.
 */
function useSolution(files: { [rel: string]: string[] }, library: { [rel: string]: string[] } = {}) {
    let dir: string;
    let libDir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    const docs = new Map<string, TextDocument>();

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs992-'));
        libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs992lib-'));
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [libDir];
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), `[Common]\r\n*.clw = .;${libDir}\r\n*.inc = .;${libDir}\r\n`);
        for (const [rel, lines] of Object.entries(library)) fs.writeFileSync(path.join(libDir, rel), lines.join('\r\n'));
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-992}');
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
        for (const d of [dir, libDir]) {
            try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
        }
    });

    const where = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
    return {
        /** References at file:line:character, as `file:line`, sorted. */
        refs: async (file: string, line: number, character: number): Promise<string[]> => {
            const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
            return [...new Set((locs ?? []).map((l: Location) => where(l.uri, l.range.start.line)))].sort();
        },
        /** The lines a rename to Close edits, as `file:line`, sorted. */
        renamed: async (file: string, line: number, character: number): Promise<string[]> => {
            const edit = await new RenameProvider().provideRename(docs.get(file)!, { line, character }, 'Close');
            const changes = (edit?.documentChanges ?? []) as Array<{ textDocument: { uri: string }; edits: Array<{ range: { start: { line: number } } }> }>;
            return [...new Set(changes.flatMap(dc => dc.edits.map(e => where(dc.textDocument.uri, e.range.start.line))))].sort();
        },
        /** The refusal text of a rename from file:line:character, from the pre-flight and from the rename itself. */
        refusals: async (file: string, line: number, character: number): Promise<string[]> => {
            const out: string[] = [];
            const pos = { line, character };
            try { await new RenameProvider().prepareRename(docs.get(file)!, pos); out.push('prepareRename allowed'); }
            catch (e) { out.push((e as Error).message); }
            try { await new RenameProvider().provideRename(docs.get(file)!, pos, 'Close'); out.push('provideRename allowed'); }
            catch (e) { out.push((e as Error).message); }
            return out;
        },
    };
}

const ALLOWED = ['prepareRename allowed', 'provideRename allowed'];

suite('References and Rename: overrides of a virtual method (#992)', () => {
    const { refs, renamed, refusals } = useSolution({
        'app.clw': [
            '  PROGRAM',                                // 0
            "  INCLUDE('base.inc'),ONCE",               // 1
            "  INCLUDE('outer.inc'),ONCE",              // 2
            '  MAP',                                    // 3
            '  END',                                    // 4
            '  CODE',                                   // 5
        ],
        'base.inc': [
            "Base      CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 0
            'Open        PROCEDURE(LONG n),VIRTUAL',                               // 1
            '          END',                                                       // 2
            "Kid       CLASS(Base),TYPE,MODULE('base.clw'),LINK('base.clw')",      // 3
            'Open        PROCEDURE(LONG n),DERIVED',                               // 4
            '          END',                                                       // 5
            "Grand     CLASS(Kid),TYPE,MODULE('base.clw'),LINK('base.clw')",       // 6
            'Open        PROCEDURE(LONG n),DERIVED',                               // 7
            '          END',                                                       // 8
            "Stranger  CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 9
            'Open        PROCEDURE(LONG n)',                                       // 10
            '          END',                                                       // 11
            "PBase     CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 12
            'Shut        PROCEDURE(LONG n)',                                       // 13
            '          END',                                                       // 14
            "PKid      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 15
            'Shut        PROCEDURE(LONG n)',                                       // 16
            '          END',                                                       // 17
        ],
        'base.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'Base.Open      PROCEDURE(LONG n)',         // 3
            '  CODE',                                   // 4
            'Kid.Open       PROCEDURE(LONG n)',         // 5
            '  CODE',                                   // 6
            '  PARENT.Open(n)',                         // 7
            'Grand.Open     PROCEDURE(LONG n)',         // 8
            '  CODE',                                   // 9
            '  PARENT.Open(n)',                         // 10
            'Stranger.Open  PROCEDURE(LONG n)',         // 11
            '  CODE',                                   // 12
            'PBase.Shut     PROCEDURE(LONG n)',         // 13
            '  CODE',                                   // 14
            'PKid.Shut      PROCEDURE(LONG n)',         // 15
            '  CODE',                                   // 16
        ],
        'outer.inc': [
            "Outer     CLASS,TYPE,MODULE('outer.clw'),LINK('outer.clw')",          // 0
            'BaseRef     &Base',                                                   // 1
            'KidRef      &Kid',                                                    // 2
            'GrandRef    &Grand',                                                  // 3
            'Str         &Stranger',                                               // 4
            'PB          &PBase',                                                  // 5
            'PK          &PKid',                                                   // 6
            'Run         PROCEDURE()',                                             // 7
            '          END',                                                       // 8
        ],
        'outer.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'Outer.Run  PROCEDURE()',                   // 3
            '  CODE',                                   // 4
            '  SELF.BaseRef.Open(1)',                   // 5
            '  SELF.KidRef.Open(2)',                    // 6
            '  SELF.GrandRef.Open(3)',                  // 7
            '  SELF.Str.Open(4)',                       // 8
            '  SELF.PB.Shut(5)',                        // 9
            '  SELF.PK.Shut(6)',                        // 10
        ],
    });

    // Base.Open and every override below it: the three prototypes, the three implementation
    // headers, the PARENT.Open calls in Kid's and Grand's overrides (each runs the method one level
    // up, a member of the family), and the calls through a reference to any of the three classes.
    // Stranger's Open is another method.
    const BASE_OPEN = [
        'base.clw:10', 'base.clw:3', 'base.clw:5', 'base.clw:7', 'base.clw:8',
        'base.inc:1', 'base.inc:4', 'base.inc:7',
        'outer.clw:5', 'outer.clw:6', 'outer.clw:7',
    ];

    test("from the base's prototype, every override's prototype is listed", async () => {
        assert.deepStrictEqual(await refs('base.inc', 1, 0), BASE_OPEN);
    });

    test("from the base's implementation header, the same list", async () => {
        assert.deepStrictEqual(await refs('base.clw', 3, 5), BASE_OPEN);
    });

    test('from a call through a reference to the base, the same list', async () => {
        assert.deepStrictEqual(await refs('outer.clw', 5, 16), BASE_OPEN);
    });

    // Kid.Open, the middle: its own subtree (Kid and Grand), not Base. The PARENT.Open in Kid.Open
    // runs Base.Open; the one in Grand.Open runs Kid.Open.
    const KID_OPEN = ['base.clw:10', 'base.clw:5', 'base.clw:8', 'base.inc:4', 'base.inc:7', 'outer.clw:6', 'outer.clw:7'];

    test("from the middle override's prototype, its own subtree", async () => {
        assert.deepStrictEqual(await refs('base.inc', 4, 0), KID_OPEN);
    });

    test("from the middle override's implementation header, its own subtree", async () => {
        assert.deepStrictEqual(await refs('base.clw', 5, 5), KID_OPEN);
    });

    test('a rename from the base edits every prototype and implementation of the family', async () => {
        assert.deepStrictEqual(await renamed('base.inc', 1, 0), BASE_OPEN);
    });

    const REFUSED = 'Open overrides Base.Open: rename Base.Open to rename every override';

    test('a rename from the middle override is refused, naming the base', async () => {
        assert.deepStrictEqual(await refusals('base.inc', 4, 0), [REFUSED, REFUSED]);
        assert.deepStrictEqual(await refusals('base.clw', 5, 5), [REFUSED, REFUSED]);
        assert.deepStrictEqual(await refusals('outer.clw', 6, 15), [REFUSED, REFUSED]);
    });

    test('a rename from the bottom override is refused, naming the top, not its own parent', async () => {
        assert.deepStrictEqual(await refusals('base.inc', 7, 0), [REFUSED, REFUSED]);
        assert.deepStrictEqual(await refusals('base.clw', 8, 7), [REFUSED, REFUSED]);
        assert.deepStrictEqual(await refusals('outer.clw', 7, 17), [REFUSED, REFUSED]);
    });

    test('a rename from the base is not refused', async () => {
        assert.deepStrictEqual(await refusals('base.inc', 1, 0), ALLOWED);
    });

    test("an unrelated class's method of the same name stays out, and its rename is not refused", async () => {
        assert.deepStrictEqual(await refs('base.inc', 10, 0), ['base.clw:11', 'base.inc:10', 'outer.clw:8']);
        assert.deepStrictEqual(await refusals('base.inc', 10, 0), ALLOWED);
    });

    // Hiding, not overriding: PBase.Shut is not VIRTUAL, so PKid.Shut is a method of its own.
    // (References from PBase.Shut list PKid.Shut's implementation header: #994.)
    test("a method that is not virtual does not list the derived class's same-name prototype", async () => {
        assert.ok(!(await refs('base.inc', 13, 0)).includes('base.inc:16'));
        assert.ok(!(await refs('base.clw', 13, 6)).includes('base.inc:16'));
    });

    test("a rename from the derived class's same-name method over one that is not virtual is not refused", async () => {
        assert.deepStrictEqual(await refusals('base.inc', 16, 0), ALLOWED);
        assert.ok((await renamed('base.inc', 16, 0)).includes('base.inc:16'));
    });
});

/**
 * What is not an override, and where the parent cannot be read. Every shape compiled on C10 and
 * C12, except `Orphan`, whose parent is in an include the solution cannot find (it compiles
 * where that include exists).
 */
suite('References and Rename: what is not an override (#992)', () => {
    const { refs, refusals } = useSolution({
        'app.clw': [
            '  PROGRAM',                                // 0
            "  INCLUDE('shapes.inc'),ONCE",             // 1
            '  MAP',                                    // 2
            '  END',                                    // 3
            '  CODE',                                   // 4
        ],
        'shapes.inc': [
            "  INCLUDE('far.inc'),ONCE",                                           // 0
            "  INCLUDE('libwin.inc'),ONCE",                                        // 1
            "Base      CLASS,TYPE,MODULE('shapes.clw'),LINK('shapes.clw')",        // 2
            'Open        PROCEDURE(LONG n),VIRTUAL',                               // 3
            '          END',                                                       // 4
            "Kid2      CLASS(Base),TYPE,MODULE('shapes.clw'),LINK('shapes.clw')",  // 5
            'Open        PROCEDURE(LONG n),DERIVED',                               // 6
            'Open        PROCEDURE(*STRING s)',                                    // 7
            '          END',                                                       // 8
            "Kid3      CLASS(Base),TYPE,MODULE('shapes.clw'),LINK('shapes.clw')",  // 9
            'Open        PROCEDURE(LONG n),DERIVED',                               // 10
            'Open        PROCEDURE(*STRING s),VIRTUAL',                            // 11
            '          END',                                                       // 12
            "PBase     CLASS,TYPE,MODULE('shapes.clw'),LINK('shapes.clw')",        // 13
            'Shut        PROCEDURE(LONG n)',                                       // 14
            '          END',                                                       // 15
            "VKid      CLASS(PBase),TYPE,MODULE('shapes.clw'),LINK('shapes.clw')", // 16
            'Close       PROCEDURE(LONG n),VIRTUAL',                               // 17
            '          END',                                                       // 18
            "LBase     CLASS,TYPE,MODULE('shapes.clw'),LINK('shapes.clw')",        // 19
            'Log         PROCEDURE(LONG a),VIRTUAL',                               // 20
            'Log         PROCEDURE(*STRING s),VIRTUAL',                            // 21
            '          END',                                                       // 22
            "LKid      CLASS(LBase),TYPE,MODULE('shapes.clw'),LINK('shapes.clw')", // 23
            'Log         PROCEDURE(*STRING s),DERIVED',                            // 24
            '          END',                                                       // 25
            "Orphan    CLASS(FarBase),TYPE,MODULE('shapes.clw'),LINK('shapes.clw')", // 26
            'Open        PROCEDURE(LONG n),DERIVED',                               // 27
            '          END',                                                       // 28
            "AppWin    CLASS(LibWin),TYPE,MODULE('shapes.clw'),LINK('shapes.clw')", // 29
            'Open        PROCEDURE(LONG n),DERIVED',                               // 30
            '          END',                                                       // 31
        ],
        'shapes.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'Base.Open    PROCEDURE(LONG n)',           // 3
            '  CODE',                                   // 4
            'Kid2.Open    PROCEDURE(LONG n)',           // 5
            '  CODE',                                   // 6
            'Kid2.Open    PROCEDURE(*STRING s)',        // 7
            '  CODE',                                   // 8
            'Kid3.Open    PROCEDURE(LONG n)',           // 9
            '  CODE',                                   // 10
            'Kid3.Open    PROCEDURE(*STRING s)',        // 11
            '  CODE',                                   // 12
            'PBase.Shut   PROCEDURE(LONG n)',           // 13
            '  CODE',                                   // 14
            'VKid.Close   PROCEDURE(LONG n)',           // 15
            '  CODE',                                   // 16
            'LBase.Log    PROCEDURE(LONG a)',           // 17
            '  CODE',                                   // 18
            'LBase.Log    PROCEDURE(*STRING s)',        // 19
            '  CODE',                                   // 20
            'LKid.Log     PROCEDURE(*STRING s)',        // 21
            '  CODE',                                   // 22
            'Orphan.Open  PROCEDURE(LONG n)',           // 23
            '  CODE',                                   // 24
            'AppWin.Open  PROCEDURE(LONG n)',           // 25
            '  CODE',                                   // 26
        ],
    }, {
        'libwin.inc': [
            "LibWin    CLASS,TYPE,MODULE('libwin.clw'),LINK('libwin.clw')",        // 0
            'Open        PROCEDURE(LONG n),VIRTUAL',                               // 1
            '          END',                                                       // 2
        ],
    });

    test("a new overload in the subclass is not listed from the base's method", async () => {
        const list = await refs('shapes.inc', 3, 0);
        assert.ok(list.includes('shapes.inc:6') && list.includes('shapes.inc:10'), `the overrides: ${list}`);
        assert.ok(!list.includes('shapes.inc:7') && !list.includes('shapes.inc:11'), `no new overload: ${list}`);
    });

    test('a rename of a new overload in the subclass is not refused', async () => {
        assert.deepStrictEqual(await refusals('shapes.inc', 7, 0), ALLOWED);
    });

    test('a rename of a new virtual in the subclass is not refused: by a new signature, or by a new name', async () => {
        assert.deepStrictEqual(await refusals('shapes.inc', 11, 0), ALLOWED);
        assert.deepStrictEqual(await refusals('shapes.inc', 17, 0), ALLOWED);
    });

    // LBase.Log has two virtual overloads of one argument; LKid overrides the second. The parent's
    // overload is the one of the same signature, not the first of the same arity.
    test("an override of the parent's second same-arity overload is refused", async () => {
        const refused = 'Log overrides LBase.Log: rename LBase.Log to rename every override';
        assert.deepStrictEqual(await refusals('shapes.inc', 24, 0), [refused, refused]);
        assert.deepStrictEqual(await refusals('shapes.clw', 21, 6), [refused, refused]);
    });

    test("the parent's overloads list only their own override", async () => {
        assert.ok((await refs('shapes.inc', 21, 0)).includes('shapes.inc:24'));
        assert.ok(!(await refs('shapes.inc', 20, 0)).includes('shapes.inc:24'));
    });

    // Fail-open: the parent cannot be read, so nothing says the method overrides one.
    test('a rename of an override whose parent is in an include the solution cannot find is not refused', async () => {
        assert.deepStrictEqual(await refusals('shapes.inc', 27, 0), ALLOWED);
    });

    test('a rename of an override of a library class names the library method', async () => {
        const refused = 'Open overrides LibWin.Open: rename LibWin.Open to rename every override';
        assert.deepStrictEqual(await refusals('shapes.inc', 30, 0), [refused, refused]);
    });
});
