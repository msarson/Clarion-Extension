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
 * a PKid; SELF in PKid.Go reaches PKid.Shut; PARENT.Shut in PKid.Shut reaches PBase.Shut. GKid
 * (a GROUP member before its Shut) and CKid (its Shut continued with `|`) hide it the same way, as
 * do QMKid (a method named Queue before its Shut), PreKid (a `Pre:G GROUP` member) and TKid (member
 * structures ended by a one-line `GROUP(T) END`, `END ! comment`, a lone `.`, and two nested GROUPs).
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
        "GKid      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 19
        'G           GROUP',                                                   // 20
        'A             LONG',                                                  // 21
        '            END',                                                     // 22
        'Shut        PROCEDURE(LONG n)',                                       // 23
        '          END',                                                       // 24
        "CKid      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 25
        'Shut        PROCEDURE(|',                                             // 26
        '              LONG n)',                                               // 27
        '          END',                                                       // 28
        'PointT    GROUP,TYPE',                                                // 29
        'X           LONG',                                                    // 30
        '          END',                                                       // 31
        "QMKid     CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 32
        'Queue       PROCEDURE(LONG n)',                                       // 33  a method named Queue
        'Shut        PROCEDURE(LONG n)',                                       // 34
        '          END',                                                       // 35
        "PreKid    CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 36
        'Pre:G       GROUP',                                                   // 37
        'F             LONG',                                                  // 38
        '            END',                                                     // 39
        'Shut        PROCEDURE(LONG n)',                                       // 40
        '          END',                                                       // 41
        "TKid      CLASS(PBase),TYPE,MODULE('base.clw'),LINK('base.clw')",     // 42
        'Pt          GROUP(PointT) END',                                       // 43
        'Box         GROUP',                                                   // 44
        'W             LONG',                                                  // 45
        '            END ! box',                                               // 46
        'Sack        GROUP',                                                   // 47
        'N             LONG',                                                  // 48
        '            .',                                                       // 49
        'Nest        GROUP',                                                   // 50
        'Inner         GROUP',                                                 // 51
        'V               LONG',                                                // 52
        '              END',                                                   // 53
        '            END',                                                     // 54
        'Shut        PROCEDURE(LONG n)',                                       // 55
        '          END ! end of TKid',                                         // 56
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
        'GKid.Shut      PROCEDURE(LONG n)',         // 22
        '  CODE',                                   // 23
        'CKid.Shut      PROCEDURE(LONG n)',         // 24
        '  CODE',                                   // 25
        'QMKid.Queue    PROCEDURE(LONG n)',         // 26
        '  CODE',                                   // 27
        'QMKid.Shut     PROCEDURE(LONG n)',         // 28
        '  CODE',                                   // 29
        'PreKid.Shut    PROCEDURE(LONG n)',         // 30
        '  CODE',                                   // 31
        'TKid.Shut      PROCEDURE(LONG n)',         // 32
        '  CODE',                                   // 33
    ],
    'outer.inc': [
        "Outer     CLASS,TYPE,MODULE('outer.clw'),LINK('outer.clw')",          // 0
        'PB          &PBase',                                                  // 1
        'PK          &PKid',                                                   // 2
        'PG          &PGrand',                                                 // 3
        'PS          &PSib',                                                   // 4
        'PSK         &PSibKid',                                                // 5
        'PN          &PNew',                                                   // 6
        'PGK         &GKid',                                                   // 7
        'PCK         &CKid',                                                   // 8
        'PQM         &QMKid',                                                  // 9
        'PPK         &PreKid',                                                 // 10
        'PTK         &TKid',                                                   // 11
        'Run         PROCEDURE()',                                             // 12
        '          END',                                                       // 13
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
        '  SELF.PGK.Shut(8)',                       // 13
        '  SELF.PCK.Shut(9)',                       // 14
        '  SELF.PQM.Shut(10)',                      // 15
        '  SELF.PPK.Shut(11)',                      // 16
        '  SELF.PTK.Shut(12)',                      // 17
    ],
};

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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs994-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-994}');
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

suite('References and Rename: a subclass method that hides a method that is not virtual (#994)', () => {
    const { refs, renamed } = useSolution(FILES);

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

    test('a class whose GROUP member comes before its method hides it the same way', async () => {
        assert.deepStrictEqual(await refs('base.inc', 23, 0), ['base.clw:22', 'base.inc:23', 'outer.clw:13']);
    });

    test('a class whose method is continued with a bar hides it the same way', async () => {
        assert.deepStrictEqual(await refs('base.inc', 26, 0), ['base.clw:24', 'base.inc:26', 'outer.clw:14']);
    });

    test('a class with a method named Queue before its method hides it the same way', async () => {
        assert.deepStrictEqual(await refs('base.inc', 34, 0), ['base.clw:28', 'base.inc:34', 'outer.clw:15']);
    });

    test('a class with a GROUP member whose label has a prefix hides it the same way', async () => {
        assert.deepStrictEqual(await refs('base.inc', 40, 0), ['base.clw:30', 'base.inc:40', 'outer.clw:16']);
    });

    test("a class whose member structures end every way a structure can hides it the same way", async () => {
        assert.deepStrictEqual(await refs('base.inc', 55, 0), ['base.clw:32', 'base.inc:55', 'outer.clw:17']);
    });
});

/**
 * #994 — which declarations hide. A *STRING parameter and a STRING one are different prototypes:
 * a child's `Put PROCEDURE(STRING s)` beside its parent's `Put PROCEDURE(*STRING s)` adds an
 * overload, so a call with a variable still runs the parent's (compiled and run on C10 and C12).
 * A local class label declared in several modules (here ThisW and ThisV) leaves the family only
 * when every declaration of it redeclares the method.
 */
const DECLARATIONS: { [rel: string]: string[] } = {
    'app.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('q.inc'),ONCE",                  // 1
        '  MAP',                                    // 2
        '  END',                                    // 3
        '  CODE',                                   // 4
    ],
    'q.inc': [
        "QBase     CLASS,TYPE,MODULE('q.clw'),LINK('q.clw')",                  // 0
        'Put         PROCEDURE(*STRING s)',                                    // 1
        'Shut        PROCEDURE(LONG n)',                                       // 2
        '          END',                                                       // 3
        "QKid      CLASS(QBase),TYPE,MODULE('q.clw'),LINK('q.clw')",           // 4
        'Put         PROCEDURE(STRING s)',                                     // 5
        '          END',                                                       // 6
    ],
    'q.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'QBase.Put      PROCEDURE(*STRING s)',      // 3
        '  CODE',                                   // 4
        'QBase.Shut     PROCEDURE(LONG n)',         // 5
        '  CODE',                                   // 6
        'QKid.Put       PROCEDURE(STRING s)',       // 7
        '  CODE',                                   // 8
    ],
    'use.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    U PROCEDURE()',                        // 2
        '  END',                                    // 3
        'U            PROCEDURE()',                 // 4
        'k              &QKid',                     // 5
        'S              STRING(10)',                // 6
        '  CODE',                                   // 7
        '  k.Put(S)',                               // 8
    ],
    // ThisW: declared twice, only win1's redeclares Shut, so it stays in the family.
    'win1.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    W1 PROCEDURE()',                       // 2
        '  END',                                    // 3
        'ThisW        CLASS(QBase)',                // 4
        'Shut           PROCEDURE(LONG n)',         // 5
        '             END',                         // 6
        'W1           PROCEDURE()',                 // 7
        '  CODE',                                   // 8
        '  ThisW.Shut(1)',                          // 9
        'ThisW.Shut   PROCEDURE(LONG n)',           // 10
        '  CODE',                                   // 11
    ],
    'win2.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    W2 PROCEDURE()',                       // 2
        '  END',                                    // 3
        'ThisW        CLASS(QBase)',                // 4
        'Ping           PROCEDURE()',               // 5
        '             END',                         // 6
        'W2           PROCEDURE()',                 // 7
        '  CODE',                                   // 8
        '  ThisW.Shut(2)',                          // 9
        'ThisW.Ping   PROCEDURE()',                 // 10
        '  CODE',                                   // 11
    ],
    // ThisV: declared twice, both redeclare Shut, so it leaves the family.
    'win3.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    W3 PROCEDURE()',                       // 2
        '  END',                                    // 3
        'ThisV        CLASS(QBase)',                // 4
        'Shut           PROCEDURE(LONG n)',         // 5
        '             END',                         // 6
        'W3           PROCEDURE()',                 // 7
        '  CODE',                                   // 8
        '  ThisV.Shut(3)',                          // 9
        'ThisV.Shut   PROCEDURE(LONG n)',           // 10
        '  CODE',                                   // 11
    ],
    'win4.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '    W4 PROCEDURE()',                       // 2
        '  END',                                    // 3
        'ThisV        CLASS(QBase)',                // 4
        'Shut           PROCEDURE(LONG n)',         // 5
        '             END',                         // 6
        'W4           PROCEDURE()',                 // 7
        '  CODE',                                   // 8
        '  ThisV.Shut(4)',                          // 9
        'ThisV.Shut   PROCEDURE(LONG n)',           // 10
        '  CODE',                                   // 11
    ],
};

suite('References: which declarations hide a method that is not virtual (#994)', () => {
    const { refs } = useSolution(DECLARATIONS);

    test("a STRING overload beside the parent's *STRING one does not hide it", async () => {
        const list = await refs('q.inc', 1, 0);
        assert.ok(list.includes('use.clw:8'), `the call with a variable runs QBase.Put: ${list.join(', ')}`);
        assert.ok(!list.includes('q.inc:5') && !list.includes('q.clw:7'), `QKid.Put is another overload: ${list.join(', ')}`);
    });

    test('a local class label stays while one of its declarations does not redeclare the method', async () => {
        const list = await refs('q.inc', 2, 0);
        assert.ok(list.includes('win2.clw:9'), `ThisW in win2 runs QBase.Shut: ${list.join(', ')}`);
    });

    test('a local class label leaves when every declaration of it redeclares the method', async () => {
        const list = await refs('q.inc', 2, 0);
        const gone = ['win3.clw:9', 'win3.clw:10', 'win4.clw:9', 'win4.clw:10'].filter(w => list.includes(w));
        assert.deepStrictEqual(gone, [], `ThisV runs its own Shut: ${list.join(', ')}`);
    });
});

/**
 * #994 — a local class label declared in several modules may derive from different classes, as a
 * generated app's ThisWindow does from WindowManager in one procedure and from a subclass of it
 * in another. Every parent of the label counts: `PARENT.Open` inside a ThisW derived from VMid
 * reaches VMid.Open (a VIRTUAL method, so its overrides are its references too, #992), whichever
 * module declared ThisW last.
 */
const LOCAL_PARENTS: { [rel: string]: string[] } = {
    'app.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('v.inc'),ONCE",                  // 1
        '  MAP',                                    // 2
        '  END',                                    // 3
        '  CODE',                                   // 4
    ],
    'v.inc': [
        "VBase     CLASS,TYPE,MODULE('v.clw'),LINK('v.clw')",                  // 0
        'Open        PROCEDURE(),VIRTUAL',                                     // 1
        '          END',                                                       // 2
        "VMid      CLASS(VBase),TYPE,MODULE('v.clw'),LINK('v.clw')",           // 3
        'Open        PROCEDURE(),DERIVED',                                     // 4
        '          END',                                                       // 5
    ],
    'v.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'VBase.Open     PROCEDURE()',               // 3
        '  CODE',                                   // 4
        'VMid.Open      PROCEDURE()',               // 5
        '  CODE',                                   // 6
        '  PARENT.Open()',                          // 7
    ],
    'a.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'ThisW        CLASS(VMid)',                 // 3
        'Open           PROCEDURE(),DERIVED',       // 4
        '             END',                         // 5
        'ThisW.Open   PROCEDURE()',                 // 6
        '  CODE',                                   // 7
        '  PARENT.Open()',                          // 8
    ],
    'b.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'ThisW        CLASS(VMid)',                 // 3
        'Open           PROCEDURE(),DERIVED',       // 4
        '             END',                         // 5
        'ThisW.Open   PROCEDURE()',                 // 6
        '  CODE',                                   // 7
        '  PARENT.Open()',                          // 8
    ],
    // Declared last: ThisW derived from VBase.
    'z.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'ThisW        CLASS(VBase)',                // 3
        'Open           PROCEDURE(),DERIVED',       // 4
        '             END',                         // 5
        'ThisW.Open   PROCEDURE()',                 // 6
        '  CODE',                                   // 7
        '  PARENT.Open()',                          // 8
    ],
};

suite('References: a local class label derived from different classes (#994)', () => {
    const { refs } = useSolution(LOCAL_PARENTS);

    test("PARENT.Open in an override lists every override's PARENT call and prototype", async () => {
        const list = await refs('a.clw', 8, 9);
        const want = ['v.inc:4', 'v.clw:5', 'a.clw:4', 'a.clw:6', 'a.clw:8', 'b.clw:4', 'b.clw:6', 'b.clw:8'];
        assert.deepStrictEqual(want.filter(w => !list.includes(w)), [], `VMid.Open: ${list.join(', ')}`);
    });
});
