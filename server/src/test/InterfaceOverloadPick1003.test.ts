/**
 * #1003 / #1007 — a call through an interface reference in a MEMBER file, to an overloaded
 * method of an INTERFACE declared in the PROGRAM file:
 *
 *   I  &IShut   ...   I &= Impl.IShut   ...   I.Shut(1, 2)
 *
 * Hover showed the first overload under an "IShut Field" title whatever the argument count, and
 * Go to Definition, Go to Implementation and Find All References from the call found nothing.
 * Find All References from either prototype listed both overloads' bodies and calls together.
 *
 * Two Shut methods in one INTERFACE, told apart by their parameter count, compile on C10 and C12
 * (see ContinuedCallArity999.test.ts).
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
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';
import { ReferencesProvider } from '../providers/ReferencesProvider';

/** A one-project solution on disk holding `files`, set up before each test (as in #999's and #1001's tests; a shared copy is #1005). */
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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface1003-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-1003}');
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
    /** Go to Definition's targets, as `file:line`. */
    const defined = async (file: string, line: number, character: number): Promise<string[]> => {
        const d = await new DefinitionProvider().provideDefinition(docs.get(file)!, { line, character });
        const all = (d ? (Array.isArray(d) ? d : [d]) : []) as Array<{ uri?: string; targetUri?: string; range?: { start: { line: number } }; targetSelectionRange?: { start: { line: number } } }>;
        return all.map(l => where((l.uri ?? l.targetUri)!, (l.range ?? l.targetSelectionRange)!.start.line));
    };
    /** Go to Implementation's targets, as `file:line`. */
    const implemented = async (file: string, line: number, character: number): Promise<string[]> => {
        const d = await new ImplementationProvider().provideImplementation(docs.get(file)!, { line, character });
        return (d ? (Array.isArray(d) ? d : [d]) : []).map(l => where(l.uri, l.range.start.line));
    };
    /**
     * The places the hover card links to, as `file:line` (0-based), in order: a declaration card
     * links its declaration first, a prototype's card the body it reaches.
     */
    const linked = async (file: string, line: number, character: number): Promise<string[]> => {
        const h = await new HoverProvider().provideHover(docs.get(file)!, { line, character });
        const c = h?.contents as unknown as string | { value?: string } | undefined;
        const text = typeof c === 'string' ? c : c?.value ?? '';
        return [...text.matchAll(/\[([\w.]+):(\d+)\]\(/g)].map(m => `${m[1].toLowerCase()}:${Number(m[2]) - 1}`);
    };
    const hoverText = async (file: string, line: number, character: number): Promise<string> => {
        const h = await new HoverProvider().provideHover(docs.get(file)!, { line, character });
        const c = h?.contents as unknown as string | { value?: string } | undefined;
        return (typeof c === 'string' ? c : c?.value ?? '').replace(/\s+/g, ' ').replace(/\(file:[^)]*#/g, '(#');
    };
    const refs = async (file: string, line: number, character: number): Promise<string[]> => {
        const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
        return [...new Set((locs ?? []).map(l => where(l.uri, l.range.start.line)))].sort();
    };
    /** Find All References' results as `file:line:column`, for two references on one line. */
    const refsAt = async (file: string, line: number, character: number): Promise<string[]> => {
        const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
        return [...new Set((locs ?? []).map(l => `${where(l.uri, l.range.start.line)}:${l.range.start.character}`))].sort();
    };
    return { defined, implemented, linked, hoverText, refs, refsAt };
}

const ONE = 'Shut           PROCEDURE(LONG n)';
const TWO = 'Shut           PROCEDURE(LONG n, LONG m)';
const BODY_ONE = 'Impl.IShut.Shut PROCEDURE(LONG n)';
const BODY_TWO = 'Impl.IShut.Shut PROCEDURE(LONG n, LONG m)';

for (const oneFirst of [true, false]) {
    suite(`#1003 interface overload through a reference in a MEMBER file (${oneFirst ? 'one-argument' : 'two-argument'} overload declared first)`, () => {
        // Prototypes at app.clw 7 and 8, bodies at 14 and 16, in the order the suite names.
        const protoOne = oneFirst ? 'app.clw:7' : 'app.clw:8';
        const protoTwo = oneFirst ? 'app.clw:8' : 'app.clw:7';
        const bodyOne = oneFirst ? 'app.clw:14' : 'app.clw:16';
        const bodyTwo = oneFirst ? 'app.clw:16' : 'app.clw:14';
        const fx = useSolution({
            'app.clw': [
                '  PROGRAM',                                // 0
                '  MAP',                                    // 1
                "    MODULE('v.clw')",                      // 2
                '      V PROCEDURE()',                      // 3
                '    END',                                  // 4
                '  END',                                    // 5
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
            ],
            'v.clw': [
                "  MEMBER('app.clw')",                      // 0
                'V            PROCEDURE()',                 // 1
                'I              &IShut',                    // 2
                '  CODE',                                   // 3
                '  I &= Impl.IShut',                        // 4
                '  I.Shut(1, 2)',                           // 5
                '  I.Shut(|',                               // 6
                '         1, 2)',                           // 7
                '  I.Shut(1)',                              // 8
            ],
        });

        // Column 4 is inside `Shut` on each call line.
        for (const [line, form] of [[5, 'one-line'], [6, 'split']] as const) {
            test(`hover on a ${form} two-argument call shows the two-argument prototype`, async () => {
                assert.strictEqual((await fx.linked('v.clw', line, 4))[0], protoTwo);
            });
            test(`Go to Definition from a ${form} two-argument call reaches the two-argument prototype (#1007)`, async () => {
                assert.deepStrictEqual(await fx.defined('v.clw', line, 4), [protoTwo]);
            });
        }
        test('hover on a one-argument call shows the one-argument prototype', async () => {
            assert.strictEqual((await fx.linked('v.clw', 8, 4))[0], protoOne);
        });
        test('Go to Definition from a one-argument call reaches the one-argument prototype (#1007)', async () => {
            assert.deepStrictEqual(await fx.defined('v.clw', 8, 4), [protoOne]);
        });

        test('the hover card is titled as an interface method, not as a field', async () => {
            const text = await fx.hoverText('v.clw', 5, 4);
            assert.ok(!/\bField\b/.test(text), `card reads as a field: ${text}`);
            assert.ok(/Interface Method · IShut/.test(text), `card is not titled as an interface method: ${text}`);
        });

        test('Go to Implementation from a call finds the picked overload (#1007)', async () => {
            // #1008: today it stops at the prototype, as it does when everything is in one file;
            // once #1008 is fixed this becomes the body, bodyTwo.
            assert.deepStrictEqual(await fx.implemented('v.clw', 5, 4), [protoTwo]);
        });

        test('Find All References from a two-argument call lists that overload and its calls only (#1007)', async () => {
            const found = await fx.refs('v.clw', 5, 4);
            for (const want of [protoTwo, 'v.clw:5', 'v.clw:6']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
            for (const not of [protoOne, bodyOne, 'v.clw:8']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
        });

        // Column 1 is inside `Shut` on each prototype line.
        test('Find All References from the two-argument prototype leaves the one-argument overload out', async () => {
            const found = await fx.refs('app.clw', Number(protoTwo.split(':')[1]), 1);
            for (const want of [protoTwo, bodyTwo, 'v.clw:5', 'v.clw:6']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
            for (const not of [protoOne, bodyOne, 'v.clw:8']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
        });
        test('Find All References from the one-argument prototype leaves the two-argument overload out', async () => {
            const found = await fx.refs('app.clw', Number(protoOne.split(':')[1]), 1);
            for (const want of [protoOne, bodyOne, 'v.clw:8']) assert.ok(found.includes(want), `${want} missing from ${found.join(', ')}`);
            for (const not of [protoTwo, bodyTwo, 'v.clw:5', 'v.clw:6']) assert.ok(!found.includes(not), `${not} wrongly in ${found.join(', ')}`);
        });
    });
}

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

suite('#1003 a method the interface declares once: Find All References from its prototype is unchanged', () => {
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
        'v.clw': [
            "  MEMBER('app.clw')",                      // 0
            'V            PROCEDURE()',                 // 1
            'I              &IShut',                    // 2
            '  CODE',                                   // 3
            '  I &= Impl.IShut',                        // 4
            '  I.Shut(1)',                              // 5
        ],
    });

    test('the prototype, its body and the call', async () => {
        assert.deepStrictEqual(await fx.refs('app.clw', 7, 1), ['app.clw:13', 'app.clw:7', 'v.clw:5']);
    });
});

suite('#1003 an implementing class declaring its own same-named VIRTUAL methods', () => {
    // Compiled and run on C10 and C12: Impl's own Shut methods are separate from IShut's, and a
    // call through `I &IShut` runs the Impl.IShut.Shut bodies only.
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
        'v.clw': [
            "  MEMBER('app.clw')",                      // 0
            'V            PROCEDURE()',                 // 1
            'I              &IShut',                    // 2
            '  CODE',                                   // 3
            '  I &= Impl.IShut',                        // 4
            '  I.Shut(1, 2)',                           // 5
        ],
    });

    // Only what #1003 adds is asserted: the other overload's VIRTUAL declaration is left out.
    // Whether a class's own same-named method belongs in the list at all is #1010.
    test("from the two-argument prototype, the class's one-argument declaration is left out", async () => {
        const found = await fx.refs('app.clw', 8, 1);
        assert.ok(!found.includes('app.clw:11'), `app.clw:11 wrongly in ${found.join(', ')}`);
    });
    test("from the one-argument prototype, the class's two-argument declaration is left out", async () => {
        const found = await fx.refs('app.clw', 7, 1);
        assert.ok(!found.includes('app.clw:12'), `app.clw:12 wrongly in ${found.join(', ')}`);
    });
});

suite('#1003 two calls of an overloaded interface method on one line', () => {
    const CALLS = '  I.Shut(1); I.Shut(1, 2)';
    const first = CALLS.indexOf('Shut');
    const second = CALLS.lastIndexOf('Shut');
    const fx = useSolution({
        'app.clw': programWith([
            'IShut        INTERFACE',                   // 6
            ONE,                                        // 7
            TWO,                                        // 8
            '             END',                         // 9
            'Impl         CLASS,IMPLEMENTS(IShut)',     // 10
            '             END',                         // 11
            '  CODE',                                   // 12
            '  V()',                                    // 13
            BODY_ONE,                                   // 14
            '  CODE',                                   // 15
            BODY_TWO,                                   // 16
            '  CODE',                                   // 17
        ]),
        'v.clw': [
            "  MEMBER('app.clw')",                      // 0
            'V            PROCEDURE()',                 // 1
            'I              &IShut',                    // 2
            '  CODE',                                   // 3
            '  I &= Impl.IShut',                        // 4
            CALLS,                                      // 5
        ],
    });

    test('Find All References from the one-argument prototype lists the first call only', async () => {
        const found = await fx.refsAt('app.clw', 7, 1);
        assert.ok(found.includes(`v.clw:5:${first}`), `first call missing from ${found.join(', ')}`);
        assert.ok(!found.includes(`v.clw:5:${second}`), `second call wrongly in ${found.join(', ')}`);
    });
    test('Find All References from the two-argument prototype lists the second call only', async () => {
        const found = await fx.refsAt('app.clw', 8, 1);
        assert.ok(found.includes(`v.clw:5:${second}`), `second call missing from ${found.join(', ')}`);
        assert.ok(!found.includes(`v.clw:5:${first}`), `first call wrongly in ${found.join(', ')}`);
    });
});
