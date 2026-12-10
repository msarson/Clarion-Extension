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
import { MemberLocatorService } from '../services/MemberLocatorService';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { validateDiscardedReturnValues } from '../providers/diagnostics/ReturnValueDiagnostics';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { countParametersInCall } from '../utils/ClassMemberScan';
import { scanCallArguments } from '../utils/CallArguments';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { serverSettings } from '../serverSettings';

/**
 * #1002 - a call's arguments are counted outside string literals. A comma or a parenthesis
 * inside a quoted argument is text, and a doubled '' inside a string is a quote character.
 * Compiled and run on C10 and C12: ThisX.Shut('a,b') reaches Shut(STRING s); the argument is
 * three characters. Counted as syntax, 'a,b' was two arguments and 'x)' ended the call.
 */
suite('Call arguments are counted outside string literals (#1002)', () => {
    const cases: Array<[string, number]> = [
        ["  ThisX.Shut('a,b')", 1],
        ["  ThisX.Shut('it''s, ok')", 1],
        ["  ThisX.Shut('x)', 'y')", 2],
        ["  ThisX.Shut('it'')s', 'y')", 2],
        ["  ThisX.Shut('a', 'b')", 2],
        ["  ThisX.Shut('a')", 1],
        ['  ThisX.Shut()', 0],
        ['  ThisX.Shut(Fmt(1, 2), 3)', 2],
    ];
    for (const [line, count] of cases) {
        test(`countParametersInCall: ${line.trim()} has ${count}`, () => {
            assert.strictEqual(countParametersInCall(line, 'Shut'), count);
        });
    }

    test('callArgumentTexts keeps a quoted comma, parenthesis and doubled quote in their argument', () => {
        assert.deepStrictEqual(MapProcedureResolver.callArgumentTexts('Shut', "  ThisX.Shut('a,b', 'x)', 'it''s')"), ["'a,b'", " 'x)'", " 'it''s'"]);
    });

    // A subscript list separates its subscripts with commas inside brackets (DIM, Language
    // Reference): `Grid[1,2]` is one argument.
    test('countParametersInCall: a multi-dimension subscript is one argument', () => {
        assert.strictEqual(countParametersInCall('  ThisX.Shut(Grid[1,2])', 'Shut'), 1);
        assert.strictEqual(countParametersInCall('  ThisX.Shut(Grid[1,2], Grid[2,1])', 'Shut'), 2);
    });

    test('callArgumentTexts: a multi-dimension subscript is one argument', () => {
        assert.deepStrictEqual(MapProcedureResolver.callArgumentTexts('Shut', "  Shut(Grid[1,2], 'x')"), ['Grid[1,2]', " 'x'"]);
    });

    test('scanCallArguments: an unmatched ] or ) does not stop the split or the close', () => {
        const scan = scanCallArguments('f(a], b)', 2);
        assert.deepStrictEqual(scan.args, ['a]', ' b']);
        assert.strictEqual(scan.close, 7);
        assert.strictEqual(countParametersInCall('  ThisX.Shut(a], b)', 'Shut'), 2);
    });
});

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
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'args1002-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-1002}');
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
    /** The hover card's text. */
    const hovered = async (file: string, line: number, character: number): Promise<string> => {
        const h = await new HoverProvider().provideHover(docs.get(file)!, { line, character });
        const c = h?.contents as unknown as string | { value?: string } | undefined;
        return typeof c === 'string' ? c : c?.value ?? '';
    };
    /** The places the hover card links to, as `file:line` (0-based), in order. */
    const linked = async (file: string, line: number, character: number): Promise<string[]> =>
        [...(await hovered(file, line, character)).matchAll(/\[([\w.]+):(\d+)\]\(/g)].map(m => `${m[1].toLowerCase()}:${Number(m[2]) - 1}`);
    return { refs, renamed, defined, implemented, hovered, linked };
}

/**
 * #1002 - where the argument count decides the overload: ThisX derives from Base and adds a
 * two-parameter Shut beside Base's one-parameter Shut (the #999 shape, with STRING parameters so
 * the argument types cannot tell them apart). Compiled and run on C10 and C12.
 */
suite('A quoted comma or parenthesis does not change the overload a method call picks (#1002)', () => {
    const { refs, renamed, defined, implemented, linked } = useSolution({
        'app.clw': [
            '  PROGRAM',                                    // 0
            '  MAP',                                        // 1
            '  END',                                        // 2
            'Base         CLASS,TYPE',                      // 3
            'Shut           PROCEDURE(STRING s)',           // 4
            '             END',                             // 5
            'ThisX        CLASS(Base)',                     // 6
            'Shut           PROCEDURE(STRING s, STRING t)', // 7
            '             END',                             // 8
            '  CODE',                                       // 9
            "  ThisX.Shut('a,b')",                          // 10 one
            "  ThisX.Shut('it''s, ok')",                    // 11 one
            "  ThisX.Shut('x)', 'y')",                      // 12 two
            "  ThisX.Shut('x)', |",                         // 13 two
            "             'y')",                            // 14
            '  ThisX.Shut(|',                               // 15 one
            "             'a,b')",                          // 16
            "  ThisX.Shut('a', 'b')",                       // 17 two (control)
            "  ThisX.Shut('a')",                            // 18 one (control)
            'Base.Shut    PROCEDURE(STRING s)',             // 19
            '  CODE',                                       // 20
            'ThisX.Shut   PROCEDURE(STRING s, STRING t)',   // 21
            '  CODE',                                       // 22
        ],
    });
    const ONE = { proto: 'app.clw:4', body: 'app.clw:19', refs: ['app.clw:10', 'app.clw:11', 'app.clw:15', 'app.clw:18', 'app.clw:19', 'app.clw:4'] };
    const TWO = { proto: 'app.clw:7', body: 'app.clw:21', refs: ['app.clw:12', 'app.clw:13', 'app.clw:17', 'app.clw:21', 'app.clw:7'] };
    const calls: Array<[number, string, typeof ONE]> = [
        [10, "ThisX.Shut('a,b')", ONE],
        [11, "ThisX.Shut('it''s, ok')", ONE],
        [12, "ThisX.Shut('x)', 'y')", TWO],
        [13, "ThisX.Shut('x)', | / 'y')", TWO],
        [15, "ThisX.Shut(| / 'a,b')", ONE],
        [17, "ThisX.Shut('a', 'b')", TWO],
        [18, "ThisX.Shut('a')", ONE],
    ];
    for (const [line, shape, want] of calls) {
        test(`${shape}: Go to Definition, Go to Implementation, hover, References and Rename agree on ${want === ONE ? 'Base.Shut(STRING s)' : 'ThisX.Shut(STRING s, STRING t)'}`, async () => {
            assert.deepStrictEqual(await defined('app.clw', line, 9), [want.proto], 'Go to Definition');
            assert.deepStrictEqual(await implemented('app.clw', line, 9), [want.body], 'Go to Implementation');
            assert.deepStrictEqual((await linked('app.clw', line, 9)).slice(0, 2), [want.proto, want.body], 'hover');
            assert.deepStrictEqual(await refs('app.clw', line, 9), want.refs, 'References');
            assert.deepStrictEqual(await renamed('app.clw', line, 9), want.refs, 'Rename');
        });
    }
});

/**
 * #1002 - an interface reference's member hover counts the call's arguments on its own path
 * (StructureFieldResolver, #999); BIND's hover narrows its signatures by the same count.
 */
suite('Hover counts a quoted comma or parenthesis as text (#1002)', () => {
    const { linked, hovered } = useSolution({
        'app.clw': [
            '  PROGRAM',                                    // 0
            '  MAP',                                        // 1
            '  END',                                        // 2
            'IShut        INTERFACE',                       // 3
            'Shut           PROCEDURE(STRING s)',           // 4
            'Shut           PROCEDURE(STRING s, STRING t)', // 5
            '             END',                             // 6
            'I            &IShut',                          // 7
            'V            LONG',                            // 8
            '  CODE',                                       // 9
            "  I.Shut('a,b')",                              // 10 one
            "  I.Shut('x)', 'y')",                          // 11 two
            "  I.Shut('a', 'b')",                           // 12 two (control)
            "  I.Shut('a')",                                // 13 one (control)
            "  BIND('x)', V)",                              // 14
            "  BIND('a', V)",                               // 15 (control)
        ],
    });

    for (const [line, shape, proto] of [[10, "I.Shut('a,b')", 4], [11, "I.Shut('x)', 'y')", 5], [12, "I.Shut('a', 'b')", 5], [13, "I.Shut('a')", 4]] as Array<[number, string, number]>) {
        test(`hover on ${shape} links the ${proto === 4 ? 'one' : 'two'}-parameter prototype`, async () => {
            assert.deepStrictEqual((await linked('app.clw', line, 5))[0], `app.clw:${proto}`);
        });
    }

    for (const [line, shape] of [[14, "BIND('x)', V)"], [15, "BIND('a', V)"]] as Array<[number, string]>) {
        test(`hover on ${shape} shows BIND(name, label)`, async () => {
            const text = await hovered('app.clw', line, 3);
            assert.ok(/BIND\(name, label\)/.test(text) && !/BIND\(groupLabel\)/.test(text), text);
        });
    }
});

/**
 * #1002 - the discarded-return check picks the overload a dot call reaches by its argument
 * count: Shut(STRING s) returns a LONG, Shut(STRING s, STRING t) returns nothing.
 */
suite('The discarded-return check counts a quoted comma or parenthesis as text (#1002)', () => {
    let dir: string;
    suiteSetup(() => {
        setServerInitialized(true);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rvd1002-'));
    });
    suiteTeardown(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });
    teardown(() => TokenCache.getInstance().clearAllTokens());

    test('a call reaching the LONG-returning Shut warns; the two-parameter one does not', async () => {
        const code = [
            "  MEMBER('prog.clw')",                    // 0
            '  MAP',                                   // 1
            '  END',                                   // 2
            'MyClass CLASS',                           // 3
            'Shut  PROCEDURE(STRING s),LONG',          // 4
            'Shut  PROCEDURE(STRING s, STRING t)',     // 5
            '      END',                               // 6
            'Caller PROCEDURE()',                      // 7
            '  CODE',                                  // 8
            "  MyClass.Shut('a,b')",                   // 9 warns
            "  MyClass.Shut('it''s, ok')",             // 10 warns
            "  MyClass.Shut('x)')",                    // 11 warns
            "  MyClass.Shut('x)', 'y')",               // 12 silent
            "  MyClass.Shut('a', 'b')",                // 13 silent (control)
            "  MyClass.Shut('a')",                     // 14 warns (control)
        ].join('\r\n');
        const p = path.join(dir, 'rvd1002.clw');
        fs.writeFileSync(p, code);
        const doc = TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, code);
        const diags = await validateDiscardedReturnValues(TokenCache.getInstance().getTokens(doc), doc, new MemberLocatorService());
        const warned = diags.filter(d => /is discarded/.test(String(d.message))).map(d => d.range.start.line).sort((a, b) => a - b);
        assert.deepStrictEqual(warned, [9, 10, 11, 14]);
    });
});
