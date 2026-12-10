/**
 * #1008 — Go to Implementation and Find All References from a call through an interface
 * reference (`I &IShut`, `I &= Impl.IShut`, `I.Shut(1)`) reach the implementing body,
 * `Impl.IShut.Shut`, of the overload the call picks. Go to Implementation stopped at the
 * interface prototype, and Find All References from the call left the body out (from the
 * prototype it already listed it, #939). Go to Implementation on the prototype itself found
 * nothing either: the same missing interface-to-body lookup.
 *
 * A call through the reference runs `Impl.IShut.Shut` only, never a class's own same-named
 * method (compiled on C10 and C12).
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { ExpExportIndex } from '../services/ExpExportIndex';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { CancellationToken } from 'vscode-languageserver';

/** A token already cancelled when the request starts. */
const CANCELLED: CancellationToken = { isCancellationRequested: true, onCancellationRequested: () => ({ dispose: () => undefined }) };

/** A one-project solution on disk holding `files`, set up before each test (as in #999's, #1001's and #1003's tests; a shared copy is #1005). */
function useSolution(files: { [rel: string]: string[] }, red = '[Common]\r\n*.clw = .\r\n*.inc = .\r\n') {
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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface1008-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), red);
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-1008}');
        const seedPaths: string[] = [];
        for (const [rel, lines] of Object.entries(files)) {
            const content = lines.join('\r\n');
            const p = path.join(dir, rel);
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, content);
            // A project lists its .clw files; an .inc is reached through INCLUDE and MODULE.
            if (rel.toLowerCase().endsWith('.clw')) project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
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
    /** Go to Implementation's targets, as `file:line`. */
    const implemented = async (file: string, line: number, character: number, token?: CancellationToken): Promise<string[]> => {
        const d = await new ImplementationProvider().provideImplementation(docs.get(file)!, { line, character }, token);        return (d ? (Array.isArray(d) ? d : [d]) : []).map(l => where(l.uri, l.range.start.line));
    };
    /** Find All References' results as `file:line`, sorted. */
    const refs = async (file: string, line: number, character: number): Promise<string[]> => {
        const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
        return [...new Set((locs ?? []).map(l => where(l.uri, l.range.start.line)))].sort();
    };
    return { implemented, refs };
}

const ONE = 'Shut           PROCEDURE(LONG n)';
const TWO = 'Shut           PROCEDURE(LONG n, LONG m)';
const BODY_ONE = 'Impl.IShut.Shut PROCEDURE(LONG n)';
const BODY_TWO = 'Impl.IShut.Shut PROCEDURE(LONG n, LONG m)';

/** The PROGRAM's MAP naming the MEMBER module, then `rest`. */
const programWith = (rest: string[]): string[] => [
    '  PROGRAM',                                    // 0
    '  MAP',                                        // 1
    "    MODULE('v.clw')",                          // 2
    '      V PROCEDURE()',                          // 3
    '    END',                                      // 4
    '  END',                                        // 5
    ...rest,
];

/** The MEMBER module: a reference to IShut, set to Impl's, then `calls` from line 5. */
const memberWith = (calls: string[]): string[] => [
    "  MEMBER('app.clw')",                          // 0
    'V            PROCEDURE()',                     // 1
    'I              &IShut',                        // 2
    '  CODE',                                       // 3
    '  I &= Impl.IShut',                            // 4
    ...calls,
];

for (const oneFirst of [true, false]) {
    suite(`#1008 an overloaded interface method called through a reference in a MEMBER file (${oneFirst ? 'one-argument' : 'two-argument'} overload declared first)`, () => {
        // Prototypes at app.clw 7 and 8, bodies at 14 and 16, in the order the suite names.
        const protoOne = oneFirst ? 'app.clw:7' : 'app.clw:8';
        const protoTwo = oneFirst ? 'app.clw:8' : 'app.clw:7';
        const bodyOne = oneFirst ? 'app.clw:14' : 'app.clw:16';
        const bodyTwo = oneFirst ? 'app.clw:16' : 'app.clw:14';
        const fx = useSolution({
            'app.clw': programWith([
                'IShut        INTERFACE',                   // 6
                oneFirst ? ONE : TWO,                       // 7
                oneFirst ? TWO : ONE,                       // 8
                '             END',                         // 9
                'Impl         CLASS,IMPLEMENTS(IShut)',     // 10
                '             END',                         // 11
                '  CODE',                                   // 12
                '  V()',                                    // 13
                oneFirst ? BODY_ONE : BODY_TWO,             // 14
                '  CODE',                                   // 15
                oneFirst ? BODY_TWO : BODY_ONE,             // 16
                '  CODE',                                   // 17
            ]),
            'v.clw': memberWith([
                '  I.Shut(1, 2)',                           // 5
                '  I.Shut(|',                               // 6
                '         1, 2)',                           // 7
                '  I.Shut(1)',                              // 8
            ]),
        });

        // Column 4 is inside `Shut` on each call line, column 1 on each prototype line.
        for (const [line, form] of [[5, 'one-line'], [6, 'split']] as const) {
            test(`Go to Implementation from a ${form} two-argument call opens the two-argument body`, async () => {
                assert.deepStrictEqual(await fx.implemented('v.clw', line, 4), [bodyTwo]);
            });
        }
        test('Go to Implementation from a one-argument call opens the one-argument body', async () => {
            assert.deepStrictEqual(await fx.implemented('v.clw', 8, 4), [bodyOne]);
        });

        test('Find All References from a two-argument call lists the two-argument body', async () => {
            const found = await fx.refs('v.clw', 5, 4);
            for (const want of [protoTwo, bodyTwo, 'v.clw:5', 'v.clw:6']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
            for (const not of [protoOne, bodyOne, 'v.clw:8']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
        });
        test('Find All References from a split two-argument call lists the two-argument body', async () => {
            const found = await fx.refs('v.clw', 6, 4);
            for (const want of [protoTwo, bodyTwo, 'v.clw:5', 'v.clw:6']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
            for (const not of [protoOne, bodyOne, 'v.clw:8']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
        });
        test('Find All References from a one-argument call lists the one-argument body', async () => {
            const found = await fx.refs('v.clw', 8, 4);
            for (const want of [protoOne, bodyOne, 'v.clw:8']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
            for (const not of [protoTwo, bodyTwo, 'v.clw:5', 'v.clw:6']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
        });

        test('Go to Implementation on the two-argument prototype opens the two-argument body', async () => {
            assert.deepStrictEqual(await fx.implemented('app.clw', Number(protoTwo.split(':')[1]), 1), [bodyTwo]);
        });
        test('Go to Implementation on the one-argument prototype opens the one-argument body', async () => {
            assert.deepStrictEqual(await fx.implemented('app.clw', Number(protoOne.split(':')[1]), 1), [bodyOne]);
        });
    });
}

suite('#1008 a method the interface declares once, called from a MEMBER file', () => {
    const fx = useSolution({
        'app.clw': programWith([
            'IShut        INTERFACE',                   // 6
            ONE,                                        // 7
            '             END',                         // 8
            'Impl         CLASS,IMPLEMENTS(IShut)',     // 9
            '             END',                         // 10
            '  CODE',                                   // 11
            '  V()',                                    // 12
            BODY_ONE,                                   // 13
            '  CODE',                                   // 14
        ]),
        'v.clw': memberWith([
            '  I.Shut(1)',                              // 5
        ]),
    });

    test('Go to Implementation from the call opens the body', async () => {
        assert.deepStrictEqual(await fx.implemented('v.clw', 5, 4), ['app.clw:13']);
    });
    test('Find All References from the call lists what it lists from the prototype', async () => {
        assert.deepStrictEqual(await fx.refs('v.clw', 5, 4), ['app.clw:13', 'app.clw:7', 'v.clw:5']);
    });
    test('Go to Implementation on the prototype opens the body', async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 7, 1), ['app.clw:13']);
    });
});

suite('#1008 an overloaded interface method called through a reference in the same file', () => {
    const fx = useSolution({
        'app.clw': [
            '  PROGRAM',                                // 0
            'IShut        INTERFACE',                   // 1
            ONE,                                        // 2
            TWO,                                        // 3
            '             END',                         // 4
            'Impl         CLASS,IMPLEMENTS(IShut)',     // 5
            '             END',                         // 6
            'I            &IShut',                      // 7
            '  CODE',                                   // 8
            '  I &= Impl.IShut',                        // 9
            '  I.Shut(1, 2)',                           // 10
            '  I.Shut(1)',                              // 11
            BODY_ONE,                                   // 12
            '  CODE',                                   // 13
            BODY_TWO,                                   // 14
            '  CODE',                                   // 15
        ],
    });

    test('Go to Implementation from each call opens its own overload\'s body', async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 10, 4), ['app.clw:14']);
        assert.deepStrictEqual(await fx.implemented('app.clw', 11, 4), ['app.clw:12']);
    });
    test('Find All References from each call lists its own overload\'s prototype, body and call', async () => {
        assert.deepStrictEqual(await fx.refs('app.clw', 10, 4), ['app.clw:10', 'app.clw:14', 'app.clw:3']);
        assert.deepStrictEqual(await fx.refs('app.clw', 11, 4), ['app.clw:11', 'app.clw:12', 'app.clw:2']);
    });
    test('Go to Implementation on each prototype opens its own body', async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 2, 1), ['app.clw:12']);
        assert.deepStrictEqual(await fx.implemented('app.clw', 3, 1), ['app.clw:14']);
    });
});

suite('#1008 an implementing class declaring its own same-named VIRTUAL methods', () => {
    // Compiled and run on C10 and C12: Impl's own Shut methods are separate from IShut's, and a
    // call through `I &IShut` runs the Impl.IShut.Shut bodies only. Whether Find All References
    // should list the class's own methods is #1010; Go to Implementation never opens them.
    const fx = useSolution({
        'app.clw': programWith([
            'IShut        INTERFACE',                   // 6
            ONE,                                        // 7
            TWO,                                        // 8
            '             END',                         // 9
            'Impl         CLASS,IMPLEMENTS(IShut)',     // 10
            'Shut           PROCEDURE(LONG n),VIRTUAL', // 11
            'Shut           PROCEDURE(LONG n, LONG m),VIRTUAL', // 12
            '             END',                         // 13
            '  CODE',                                   // 14
            '  V()',                                    // 15
            'Impl.Shut       PROCEDURE(LONG n)',        // 16
            '  CODE',                                   // 17
            'Impl.Shut       PROCEDURE(LONG n, LONG m)', // 18
            '  CODE',                                   // 19
            BODY_ONE,                                   // 20
            '  CODE',                                   // 21
            BODY_TWO,                                   // 22
            '  CODE',                                   // 23
        ]),
        'v.clw': memberWith([
            '  I.Shut(1, 2)',                           // 5
            '  I.Shut(1)',                              // 6
        ]),
    });

    test("Go to Implementation from a call opens the interface's body, not the class's own method", async () => {
        assert.deepStrictEqual(await fx.implemented('v.clw', 5, 4), ['app.clw:22']);
        assert.deepStrictEqual(await fx.implemented('v.clw', 6, 4), ['app.clw:20']);
    });
    test("Go to Implementation on an interface prototype opens the interface's body, not the class's own method", async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 7, 1), ['app.clw:20']);
        assert.deepStrictEqual(await fx.implemented('app.clw', 8, 1), ['app.clw:22']);
    });
    test('a cancelled Go to Implementation from a call answers nothing, not another method', async () => {
        assert.deepStrictEqual(await fx.implemented('v.clw', 5, 4, CANCELLED), []);
    });
    test('a cancelled Go to Implementation on an interface prototype answers nothing, not another method', async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 8, 1, CANCELLED), []);
    });
    test("control: Go to Implementation on the class's own prototype still opens the class's own body", async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 11, 1), ['app.clw:16']);
        assert.deepStrictEqual(await fx.implemented('app.clw', 12, 1), ['app.clw:18']);
    });
});

suite('#1008 two classes implementing the interface', () => {
    // Either class's object can be behind `I`, so Go to Implementation offers both bodies.
    const fx = useSolution({
        'app.clw': programWith([
            'IShut        INTERFACE',                   // 6
            ONE,                                        // 7
            '             END',                         // 8
            'Impl         CLASS,IMPLEMENTS(IShut)',     // 9
            '             END',                         // 10
            'Other        CLASS,IMPLEMENTS(IShut)',     // 11
            '             END',                         // 12
            '  CODE',                                   // 13
            '  V()',                                    // 14
            BODY_ONE,                                   // 15
            '  CODE',                                   // 16
            'Other.IShut.Shut PROCEDURE(LONG n)',       // 17
            '  CODE',                                   // 18
        ]),
        'v.clw': memberWith([
            '  I.Shut(1)',                              // 5
        ]),
    });

    test('Go to Implementation from the call offers each class\'s body', async () => {
        assert.deepStrictEqual((await fx.implemented('v.clw', 5, 4)).sort(), ['app.clw:15', 'app.clw:17']);
    });
    test('Go to Implementation on the prototype offers each class\'s body', async () => {
        assert.deepStrictEqual((await fx.implemented('app.clw', 7, 1)).sort(), ['app.clw:15', 'app.clw:17']);
    });
});

suite('#1008 SELF.IFace.Method in a class that implements IFace (#779) runs that class\'s own body', () => {
    // `SELF.IFace.F()` always dispatches to the class's own `Cls.IFace.F`, whichever other classes
    // implement IFace. A member of the interface type (`SELF.I`) may hold any implementer's object.
    const CODE = [
        '  PROGRAM',                                    // 0
        'IFace        INTERFACE',                       // 1
        'F              PROCEDURE()',                   // 2
        '             END',                             // 3
        'Cls          CLASS,TYPE,IMPLEMENTS(IFace)',    // 4
        'I              &IFace',                        // 5
        'Run            PROCEDURE()',                   // 6
        '             END',                             // 7
        'Other        CLASS,TYPE,IMPLEMENTS(IFace)',    // 8
        '             END',                             // 9
        '  CODE',                                       // 10
        'Cls.Run      PROCEDURE()',                     // 11
        '  CODE',                                       // 12
        '  SELF.IFace.F()',                             // 13
        '  SELF.I.F()',                                 // 14
        'Cls.IFace.F  PROCEDURE()',                     // 15
        '  CODE',                                       // 16
        'Other.IFace.F PROCEDURE()',                    // 17
        '  CODE',                                       // 18
    ];
    const fx = useSolution({ 'app.clw': CODE });

    test('Go to Implementation from SELF.IFace.F() opens the class\'s own body only', async () => {
        assert.deepStrictEqual(await fx.implemented('app.clw', 13, CODE[13].lastIndexOf('F')), ['app.clw:15']);
    });
    test('Go to Implementation from SELF.I.F(), through a member of the interface type, offers each class\'s body', async () => {
        assert.deepStrictEqual((await fx.implemented('app.clw', 14, CODE[14].lastIndexOf('F'))).sort(), ['app.clw:15', 'app.clw:17']);
    });
});

suite('#1008 a call through a class member of interface type (SELF.I.Method), implementers in their own MEMBER modules', () => {
    // The interface in its own .inc; the calling class keeps the reference as a member; the
    // implementing class is declared in an .inc with MODULE and written in its own MEMBER module.
    const fx = useSolution({
        'app.clw': [
            '  PROGRAM',                                        // 0
            "  INCLUDE('ishut.inc'),ONCE",                      // 1
            "  INCLUDE('calc.inc'),ONCE",                       // 2
            "  INCLUDE('impl.inc'),ONCE",                       // 3
            '  CODE',                                           // 4
        ],
        'ishut.inc': [
            'IShut        INTERFACE',                           // 0
            ONE,                                                // 1
            TWO,                                                // 2
            '             END',                                 // 3
        ],
        'calc.inc': [
            "Calc         CLASS,TYPE,MODULE('calc.clw')",       // 0
            'I              &IShut',                            // 1
            'Run            PROCEDURE()',                       // 2
            '             END',                                 // 3
        ],
        'impl.inc': [
            "Impl         CLASS,TYPE,IMPLEMENTS(IShut),MODULE('impl.clw')", // 0
            '             END',                                 // 1
        ],
        'impl.clw': [
            "  MEMBER('app.clw')",                              // 0
            BODY_ONE,                                           // 1
            '  CODE',                                           // 2
            BODY_TWO,                                           // 3
            '  CODE',                                           // 4
        ],
        'calc.clw': [
            "  MEMBER('app.clw')",                              // 0
            'Calc.Run     PROCEDURE()',                         // 1
            '  CODE',                                           // 2
            '  SELF.I.Shut(1, 2)',                              // 3
            '  SELF.I.Shut(1)',                                 // 4
        ],
    });

    // Column 10 is inside `Shut` on each call line.
    test('Go to Implementation from each call opens its own overload\'s body', async () => {
        assert.deepStrictEqual(await fx.implemented('calc.clw', 3, 10), ['impl.clw:3']);
        assert.deepStrictEqual(await fx.implemented('calc.clw', 4, 10), ['impl.clw:1']);
    });
    test('Find All References from a call lists its own overload\'s prototype, body and calls', async () => {
        const found = await fx.refs('calc.clw', 3, 10);
        for (const want of ['ishut.inc:2', 'impl.clw:3', 'calc.clw:3']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
        for (const not of ['ishut.inc:1', 'impl.clw:1', 'calc.clw:4']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
    });
    test('Go to Implementation on each prototype opens its own body', async () => {
        assert.deepStrictEqual(await fx.implemented('ishut.inc', 1, 1), ['impl.clw:1']);
        assert.deepStrictEqual(await fx.implemented('ishut.inc', 2, 1), ['impl.clw:3']);
    });
});

suite('#1008 Find All References from SELF.I.Method keeps the calls, the class that declares I in another directory', () => {
    // The interface's .inc is in a directory of its own (on the redirection path); the calling
    // class's .inc, which declares `I &IShut`, is INCLUDEd by a relative path from another one.
    const fx = useSolution({
        'app.clw': [
            '  PROGRAM',                                        // 0
            "  INCLUDE('ishut.inc'),ONCE",                      // 1
            "  INCLUDE('cls\\calc.inc'),ONCE",                  // 2
            "  INCLUDE('impl.inc'),ONCE",                       // 3
            '  CODE',                                           // 4
        ],
        'iface/ishut.inc': [
            'IShut        INTERFACE',                           // 0
            'Shut           PROCEDURE(LONG n),LONG',            // 1
            '             END',                                 // 2
        ],
        'cls/calc.inc': [
            "Calc         CLASS,TYPE,MODULE('calc.clw')",       // 0
            'I              &IShut',                            // 1
            'Run            PROCEDURE()',                       // 2
            'Stop           PROCEDURE()',                       // 3
            '             END',                                 // 4
        ],
        'impl.inc': [
            "Impl         CLASS,TYPE,IMPLEMENTS(IShut),MODULE('impl.clw')", // 0
            '             END',                                 // 1
        ],
        'impl.clw': [
            "  MEMBER('app.clw')",                              // 0
            'Impl.IShut.Shut PROCEDURE(LONG n),LONG',           // 1
            '  CODE',                                           // 2
        ],
        'calc.clw': [
            "  MEMBER('app.clw')",                              // 0
            'Calc.Run     PROCEDURE()',                         // 1
            'Shut           LONG',                              // 2
            '  CODE',                                           // 3
            '  Shut = SELF.I.Shut(1)',                          // 4: a local of the method's name
            'Calc.Stop    PROCEDURE()',                         // 5
            '  CODE',                                           // 6
            '  IF SELF.I.Shut(2) THEN END',                     // 7
        ],
    }, '[Common]\r\n*.clw = .\r\n*.inc = .;iface\r\n');

    const at = '  Shut = SELF.I.Shut(1)'.lastIndexOf('Shut') + 1;
    test('from the call: the call itself, the other call through I, the prototype and the body', async () => {
        assert.deepStrictEqual(await fx.refs('calc.clw', 4, at), ['calc.clw:4', 'calc.clw:7', 'impl.clw:1', 'ishut.inc:1']);
    });
    test('from the prototype: the body (the calls through I are not found yet)', async () => {
        // Pre-existing, as before #1008: from the prototype the names declared `&IShut` are read
        // only from .inc files beside the interface's own and on the redirection path, so the
        // class's .inc that declares I is not read, and its calls are not listed. To be filed.
        assert.deepStrictEqual(await fx.refs('iface/ishut.inc', 1, 1), ['impl.clw:1', 'ishut.inc:1']);
    });
});
