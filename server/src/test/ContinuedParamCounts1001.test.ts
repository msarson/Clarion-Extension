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

/** A one-project solution on disk holding `files`, set up before each test (as in #999's test). */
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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counts1001-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-1001}');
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
    return { defined, implemented, linked };
}

/**
 * #1001 - a call to an overloaded MAP procedure continued with `|` picks its prototype from the
 * whole call, as on one line. Compiled and run on C10 and C12: `Calc(|` / `1, 2)` reaches
 * Calc(LONG a, LONG b). Read from its first line alone the call had no arguments to type, and
 * the first prototype of the name won: wrong whenever the one-parameter Calc came first.
 */
function mapCall(oneFirst: boolean): { files: { [rel: string]: string[] }; two: number; twoBody: number; one: number; oneBody: number } {
    const p1 = 'Calc         PROCEDURE(LONG a)', p2 = 'Calc         PROCEDURE(LONG a, LONG b)';
    const [d1, d2] = oneFirst ? [p1, p2] : [p2, p1];
    return {
        files: {
            'app.clw': [
                '  PROGRAM',            // 0
                '  MAP',                // 1
                d1,                     // 2
                d2,                     // 3
                '  END',                // 4
                '  CODE',               // 5
                '  Calc(1, 2)',         // 6
                '  Calc(|',             // 7
                '       1, 2)',         // 8
                '  Calc(1, |',          // 9
                '       2)',            // 10
                '  Calc(1)',            // 11
                d1,                     // 12
                '  CODE',               // 13
                d2,                     // 14
                '  CODE',               // 15
            ],
        },
        two: oneFirst ? 3 : 2, twoBody: oneFirst ? 14 : 12,
        one: oneFirst ? 2 : 3, oneBody: oneFirst ? 12 : 14,
    };
}

for (const oneFirst of [true, false]) {
    suite(`A split call to an overloaded MAP procedure, ${oneFirst ? 'the one-parameter' : 'the two-parameter'} prototype first (#1001)`, () => {
        const fx = mapCall(oneFirst);
        const { defined, implemented, linked } = useSolution(fx.files);

        for (const [line, shape] of [[7, 'Calc(| / 1, 2)'], [9, 'Calc(1, | / 2)']] as Array<[number, string]>) {
            test(`${shape}: Go to Definition, Go to Implementation and hover reach the two-parameter Calc`, async () => {
                assert.deepStrictEqual(await defined('app.clw', line, 3), [`app.clw:${fx.two}`], 'Go to Definition');
                assert.deepStrictEqual(await implemented('app.clw', line, 3), [`app.clw:${fx.twoBody}`], 'Go to Implementation');
                assert.deepStrictEqual((await linked('app.clw', line, 3)).slice(0, 2), [`app.clw:${fx.two}`, `app.clw:${fx.twoBody}`], 'hover');
            });
        }

        test('the one-line calls keep their own overloads', async () => {
            assert.deepStrictEqual(await defined('app.clw', 6, 3), [`app.clw:${fx.two}`]);
            assert.deepStrictEqual(await implemented('app.clw', 6, 3), [`app.clw:${fx.twoBody}`]);
            assert.deepStrictEqual(await defined('app.clw', 11, 3), [`app.clw:${fx.one}`]);
            assert.deepStrictEqual(await implemented('app.clw', 11, 3), [`app.clw:${fx.oneBody}`]);
        });
    });
}

/**
 * #1001 - a method's implementation header or prototype continued with `|` is read whole when
 * its overload is matched. Compiled and run on C10 and C12: ThisX declares Shut(LONG n) and
 * Shut(LONG n, LONG m), and either one's prototype or header may be split after `PROCEDURE(`.
 * Read from its first line, `PROCEDURE(|` counted one parameter, so the split two-parameter
 * header or prototype was taken for the one-parameter overload.
 */
type Layout = { splitProtos: boolean; splitBodies: boolean };
function methods(oneFirst: boolean, { splitProtos, splitBodies }: Layout) {
    const proto = (params: string) => splitProtos
        ? ['Shut           PROCEDURE(|', `                 ${params})`]
        : [`Shut           PROCEDURE(${params})`, '! -'];
    const body = (params: string) => splitBodies
        ? ['ThisX.Shut   PROCEDURE(|', `               ${params})`]
        : [`ThisX.Shut   PROCEDURE(${params})`, '! -'];
    const [pa, pb] = oneFirst ? [proto('LONG n'), proto('LONG n, LONG m')] : [proto('LONG n, LONG m'), proto('LONG n')];
    const [ba, bb] = oneFirst ? [body('LONG n'), body('LONG n, LONG m')] : [body('LONG n, LONG m'), body('LONG n')];
    return {
        files: {
            'app.clw': [
                '  PROGRAM',            // 0
                '  MAP',                // 1
                '  END',                // 2
                'ThisX        CLASS',   // 3
                ...pa,                  // 4, 5
                ...pb,                  // 6, 7
                '             END',     // 8
                '  CODE',               // 9
                '  ThisX.Shut(1)',      // 10
                ...ba,                  // 11, 12
                '  CODE',               // 13
                ...bb,                  // 14, 15
                '  CODE',               // 16
            ],
        },
        // [prototype, body] of each overload
        one: oneFirst ? [4, 11] : [6, 14],
        two: oneFirst ? [6, 14] : [4, 11],
    };
}

const LAYOUTS: Array<[string, Layout]> = [
    ['split bodies', { splitProtos: false, splitBodies: true }],
    ['split prototypes', { splitProtos: true, splitBodies: false }],
    ['split prototypes and bodies', { splitProtos: true, splitBodies: true }],
    ['nothing split', { splitProtos: false, splitBodies: false }],
];

for (const oneFirst of [true, false]) {
    for (const [name, layout] of LAYOUTS) {
        suite(`Overloaded methods, ${name}, ${oneFirst ? 'Shut(LONG n)' : 'Shut(LONG n, LONG m)'} first (#1001)`, () => {
            const fx = methods(oneFirst, layout);
            const { defined, implemented, linked } = useSolution(fx.files);

            for (const [overload, [proto, body]] of [['Shut(LONG n)', fx.one], ['Shut(LONG n, LONG m)', fx.two]] as Array<[string, number[]]>) {
                test(`${overload}: Go to Definition and hover from its header reach its prototype`, async () => {
                    assert.deepStrictEqual(await defined('app.clw', body, 7), [`app.clw:${proto}`], 'Go to Definition');
                    assert.deepStrictEqual((await linked('app.clw', body, 7))[0], `app.clw:${proto}`, 'hover');
                });

                test(`${overload}: Go to Implementation and hover from its prototype reach its body`, async () => {
                    assert.deepStrictEqual(await implemented('app.clw', proto, 1), [`app.clw:${body}`], 'Go to Implementation');
                    assert.deepStrictEqual((await linked('app.clw', proto, 1))[0], `app.clw:${body}`, 'hover');
                });
            }
        });
    }
}

/**
 * #1001 - Go to Implementation from a prototype of a class whose bodies are in its MODULE file
 * reads each continued header there whole.
 */
for (const splitBodies of [true, false]) {
    suite(`Overloaded methods with their bodies in the MODULE file, ${splitBodies ? 'split' : 'one-line'} headers (#1001)`, () => {
        const body = (params: string) => splitBodies
            ? ['ThisX.Shut   PROCEDURE(|', `               ${params})`]
            : [`ThisX.Shut   PROCEDURE(${params})`, '! -'];
        const { implemented, linked } = useSolution({
            'app.clw': [
                '  PROGRAM',                                  // 0
                '  MAP',                                      // 1
                '  END',                                      // 2
                "ThisX        CLASS,MODULE('w.clw')",         // 3
                'Shut           PROCEDURE(LONG n)',           // 4
                'Shut           PROCEDURE(LONG n, LONG m)',   // 5
                '             END',                           // 6
                '  CODE',                                     // 7
            ],
            'w.clw': [
                "  MEMBER('app.clw')",                        // 0
                '  MAP',                                      // 1
                '  END',                                      // 2
                ...body('LONG n'),                            // 3, 4
                '  CODE',                                     // 5
                ...body('LONG n, LONG m'),                    // 6, 7
                '  CODE',                                     // 8
            ],
        });

        for (const [overload, proto, bodyLine] of [['Shut(LONG n)', 4, 3], ['Shut(LONG n, LONG m)', 5, 6]] as Array<[string, number, number]>) {
            test(`${overload}: Go to Implementation and hover from its prototype reach its body`, async () => {
                assert.deepStrictEqual(await implemented('app.clw', proto, 1), [`w.clw:${bodyLine}`], 'Go to Implementation');
                assert.deepStrictEqual((await linked('app.clw', proto, 1))[0], `w.clw:${bodyLine}`, 'hover');
            });
        }
    });
}

/**
 * #962 - an overloaded MAP procedure's implementation header continued with `|`: Go to
 * Definition and hover from it reached the parameterless prototype, because no parameter types
 * were read from the header's first line.
 */
for (const split of [true, false]) {
    suite(`Overloaded MAP procedure bodies with ${split ? 'continued' : 'one-line'} headers (#962, #1001)`, () => {
        const header = (first: string, rest: string) => split
            ? [`Zed          PROCEDURE(${first}|`, `              ${rest})`]
            : [`Zed          PROCEDURE(${first}${rest})`, '! -'];
        const { defined, implemented, linked } = useSolution({
            'app.clw': [
                '  PROGRAM',                                   // 0
                '  MAP',                                       // 1
                'Zed          PROCEDURE()',                    // 2
                'Zed          PROCEDURE(*STRING s)',           // 3
                'Zed          PROCEDURE(*STRING s, LONG n)',   // 4
                '  END',                                       // 5
                '  CODE',                                      // 6
                ...header('*STRING s, ', 'LONG n'),            // 7, 8
                '  CODE',                                      // 9
                ...header('', '*STRING s'),                    // 10, 11
                '  CODE',                                      // 12
                'Zed          PROCEDURE()',                    // 13
                '  CODE',                                      // 14
            ],
        });

        for (const [overload, proto, body] of [['Zed()', 2, 13], ['Zed(*STRING s)', 3, 10], ['Zed(*STRING s, LONG n)', 4, 7]] as Array<[string, number, number]>) {
            test(`${overload}: Go to Definition and hover from its header reach its prototype`, async () => {
                assert.deepStrictEqual(await defined('app.clw', body, 1), [`app.clw:${proto}`], 'Go to Definition');
                assert.deepStrictEqual((await linked('app.clw', body, 1))[0], `app.clw:${proto}`, 'hover');
            });

            test(`${overload}: Go to Implementation from its prototype reaches its body`, async () => {
                assert.deepStrictEqual(await implemented('app.clw', proto, 1), [`app.clw:${body}`]);
            });
        }
    });
}
