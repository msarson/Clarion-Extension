import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Location } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { ExpExportIndex } from '../services/ExpExportIndex';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';

/**
 * A one-project solution on disk: a PROGRAM and its MEMBER modules, with the classes declared in
 * include files and implemented in modules of their own, so the cursor, the class and the calls
 * are each in a different file.
 */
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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs986-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-986}');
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

    const where = (l: Location) => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`;
    return {
        /** References at file:line:character, as `file:line`, sorted. */
        refs: async (file: string, line: number, character: number): Promise<string[]> => {
            const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
            return [...new Set((locs ?? []).map(where))].sort();
        },
        /** Go to Implementation at file:line:character, as `file:line`. */
        impl: async (file: string, line: number, character: number): Promise<string[]> => {
            const r = await new ImplementationProvider().provideImplementation(docs.get(file)!, { line, character });
            return (r ? (Array.isArray(r) ? r : [r]) : []).map(where).sort();
        },
    };
}

/**
 * #986 — References of a method leave out a call through a chain whose last link is a reference
 * to the class: `SELF.Inner.Open(1)`, Inner a `&Base`, runs Base.Open (compiled). From the
 * method's declaration the call was found only in a module that declares the class itself (the
 * field was looked up in the scanned file's own data); from another module, and from the call or
 * the implementation header anywhere, it was not. A second receiver of the class under another name (`SELF.Other`) is the same
 * method's call, a reference to a derived class (`SELF.KidRef`, whose Open overrides Base.Open) is
 * kept as the declaration route keeps it, and a reference to an unrelated class with its own Open
 * (`SELF.Str`) stays out from every start point.
 */
suite('References: method calls through a chain (#986)', () => {
    const fx = useSolution({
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
            "Stranger  CLASS,TYPE,MODULE('base.clw'),LINK('base.clw')",            // 6
            'Open        PROCEDURE(LONG n)',                                       // 7
            '          END',                                                       // 8
        ],
        'base.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'Base.Open      PROCEDURE(LONG n)',         // 3
            '  CODE',                                   // 4
            'Kid.Open       PROCEDURE(LONG n)',         // 5
            '  CODE',                                   // 6
            'Stranger.Open  PROCEDURE(LONG n)',         // 7
            '  CODE',                                   // 8
        ],
        'outer.inc': [
            "Outer     CLASS,TYPE,MODULE('outer.clw'),LINK('outer.clw')",          // 0
            'Inner       &Base',                                                   // 1
            'Other       &Base',                                                   // 2
            'KidRef      &Kid',                                                    // 3
            'Str         &Stranger',                                               // 4
            'Run         PROCEDURE()',                                             // 5
            '          END',                                                       // 6
        ],
        'outer.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'Outer.Run  PROCEDURE()',                   // 3
            '  CODE',                                   // 4
            '  SELF.Inner.Open(1)',                     // 5
            '  SELF.Other.Open(2)',                     // 6
            '  SELF.KidRef.Open(3)',                    // 7
            '  SELF.Str.Open(4)',                       // 8
        ],
    });

    // The declaration, the implementation, the family's override (Kid.Open's implementation, which
    // the declaration route lists today), and the calls through a reference to Base or to the
    // derived Kid. Stranger's Open is another method.
    const BASE_OPEN = ['base.clw:3', 'base.clw:5', 'base.inc:1', 'outer.clw:5', 'outer.clw:6', 'outer.clw:7'];

    test('from the declaration, the chain calls in another module are listed', async () => {
        assert.deepStrictEqual(await fx.refs('base.inc', 1, 0), BASE_OPEN);
    });

    test('from the implementation header, the chain calls are listed', async () => {
        assert.deepStrictEqual(await fx.refs('base.clw', 3, 5), BASE_OPEN);
    });

    test('from the call SELF.Inner.Open(1), the same list', async () => {
        assert.deepStrictEqual(await fx.refs('outer.clw', 5, 13), BASE_OPEN);
    });

    test('from the call SELF.Other.Open(2), another receiver of the class, the same list', async () => {
        assert.deepStrictEqual(await fx.refs('outer.clw', 6, 13), BASE_OPEN);
    });

    test("an unrelated class's Open through a chain lists its own call, and no other", async () => {
        assert.deepStrictEqual(await fx.refs('outer.clw', 8, 11), ['base.clw:7', 'base.inc:7', 'outer.clw:8']);
    });
});

/**
 * #989 — `Log PROCEDURE(LONG a)` and `Log PROCEDURE(*STRING s)` are a valid overload pair
 * (compiled and run on C10 and C12): a LONG argument reaches the first, a STRING variable the
 * second. References from the implementation header of Log(*STRING) anchored on the first
 * declared overload, by arity, and listed the LONG sites. Each start point must list the sites
 * of its own overload, and every call site must be in the list of the overload Go to
 * Implementation reaches from it.
 */
suite('References: overloaded methods by parameter type (#989)', () => {
    const fx = useSolution({
        'app.clw': [
            '  PROGRAM',                                // 0
            "  INCLUDE('log.inc'),ONCE",                // 1
            '  MAP',                                    // 2
            "    MODULE('caller.clw')",                 // 3
            '      CallLogs PROCEDURE()',               // 4
            '    END',                                  // 5
            '  END',                                    // 6
            'Lg   LogType',                             // 7
            '  CODE',                                   // 8
            '  CallLogs()',                             // 9
        ],
        'log.inc': [
            "LogType   CLASS,TYPE,MODULE('log.clw'),LINK('log.clw')",              // 0
            'Log         PROCEDURE(LONG a)',                                       // 1
            'Log         PROCEDURE(*STRING s)',                                    // 2
            '          END',                                                       // 3
            "LogKid    CLASS(LogType),TYPE,MODULE('kid.clw'),LINK('kid.clw')",     // 4
            'Work        PROCEDURE()',                                             // 5
            '          END',                                                       // 6
        ],
        'log.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'LogType.Log  PROCEDURE(LONG a)',           // 3
            '  CODE',                                   // 4
            'LogType.Log  PROCEDURE(*STRING s)',        // 5
            '  CODE',                                   // 6
        ],
        'kid.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'LogKid.Work  PROCEDURE()',                 // 3
            'L  LONG',                                  // 4
            'S  STRING(20)',                            // 5
            '  CODE',                                   // 6
            '  SELF.Log(L)',                            // 7
            '  SELF.Log(S)',                            // 8
        ],
        'caller.clw': [
            "  MEMBER('app.clw')",                      // 0
            '  MAP',                                    // 1
            '  END',                                    // 2
            'CallLogs  PROCEDURE()',                    // 3
            'L  LONG',                                  // 4
            'S  STRING(20)',                            // 5
            '  CODE',                                   // 6
            '  Lg.Log(L)',                              // 7
            '  Lg.Log(S)',                              // 8
        ],
    });

    const LOG_LONG = ['caller.clw:7', 'kid.clw:7', 'log.clw:3', 'log.inc:1'];
    const LOG_STRING = ['caller.clw:8', 'kid.clw:8', 'log.clw:5', 'log.inc:2'];

    test('control: from each declaration, its own sites', async () => {
        assert.deepStrictEqual(await fx.refs('log.inc', 1, 0), LOG_LONG);
        assert.deepStrictEqual(await fx.refs('log.inc', 2, 0), LOG_STRING);
    });

    test('from the implementation header of Log(LONG a), the LONG sites', async () => {
        assert.deepStrictEqual(await fx.refs('log.clw', 3, 8), LOG_LONG);
    });

    test('from the implementation header of Log(*STRING s), the STRING sites', async () => {
        assert.deepStrictEqual(await fx.refs('log.clw', 5, 8), LOG_STRING);
    });

    test('from each call site, the sites of the overload the call reaches', async () => {
        assert.deepStrictEqual(await fx.refs('kid.clw', 7, 7), LOG_LONG);
        assert.deepStrictEqual(await fx.refs('kid.clw', 8, 7), LOG_STRING);
        assert.deepStrictEqual(await fx.refs('caller.clw', 7, 5), LOG_LONG);
        assert.deepStrictEqual(await fx.refs('caller.clw', 8, 5), LOG_STRING);
    });

    test('References and Go to Implementation agree on the overload at every call site', async () => {
        const calls: Array<[string, number, number]> = [
            ['kid.clw', 7, 7], ['kid.clw', 8, 7], ['caller.clw', 7, 5], ['caller.clw', 8, 5],
        ];
        for (const [file, line, ch] of calls) {
            const reached = await fx.impl(file, line, ch);
            assert.strictEqual(reached.length, 1, `${file}:${line} reaches one implementation: ${reached.join(', ')}`);
            const list = reached[0] === 'log.clw:3' ? LOG_LONG : reached[0] === 'log.clw:5' ? LOG_STRING : null;
            assert.ok(list, `${file}:${line} reaches a Log implementation: ${reached[0]}`);
            assert.ok(list!.includes(`${file}:${line}`), `${file}:${line} is in the list of the overload it reaches (${reached[0]})`);
            assert.deepStrictEqual(await fx.refs('log.clw', reached[0] === 'log.clw:3' ? 3 : 5, 8), list);
        }
    });
});
