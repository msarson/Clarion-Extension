import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Location, Position } from 'vscode-languageserver-protocol';
import { WordCompletionProvider } from '../providers/WordCompletionProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { FileRelationshipGraph, FileEdge } from '../FileRelationshipGraph';

/**
 * #893: module → program for a module headed by an INCLUDEd shim (`INCLUDE('member.clw')`, the shim
 * holding `MEMBER('app.clw')`). The graph records the MEMBER edge on the shim, so a lookup that
 * asks getProgramFile(module), or looks for a MEMBER in the module's own text, finds no PROGRAM.
 * Each suite drives the feature that uses one such lookup, with a module that has its own MEMBER
 * as the control.
 */

type SmHolder = { instance: unknown };

function uriOf(p: string): string {
    return 'file:///' + p.replace(/\\/g, '/');
}

function openDoc(p: string, text: string): TextDocument {
    fs.writeFileSync(p, text);
    const doc = TextDocument.create(uriOf(p), 'clarion', 1, text);
    TokenCache.getInstance().getTokens(doc);
    return doc;
}

function withTempDir(prefix: string): { dir: () => string; p: (rel: string) => string } {
    let dir = '';
    let savedSm: unknown;
    setup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        savedSm = (SolutionManager as unknown as SmHolder).instance;
        (SolutionManager as unknown as SmHolder).instance = null;
        FileRelationshipGraph.getInstance().reset();
    });
    teardown(() => {
        (SolutionManager as unknown as SmHolder).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });
    return { dir: () => dir, p: (rel: string) => path.join(dir, rel) };
}

// ---------------------------------------------------------------------------------------------
// Site 1: WordCompletionProvider.collectProcedures - the PROGRAM's MAP procedures.
// ---------------------------------------------------------------------------------------------
suite('#893 word completion offers the PROGRAM\'s MAP procedures in a shim-headed module', () => {
    const t = withTempDir('wc893p-');

    const moduleText = (header: string) => [
        header,                 // 0
        '  MAP',                // 1
        '  END',                // 2
        'Work PROCEDURE()',     // 3
        '  CODE',               // 4
        '  ProgPr',             // 5
        '',
    ].join('\r\n');

    const labelsFor = async (fileName: string, header: string, seed?: (p: (rel: string) => string) => FileEdge[]) => {
        // The PROGRAM's MAP is kept off the module's MAP line: ScopeAnalyzer.getMapTokensWithIncludes
        // keys its memo by the module's document and the MAP's line, so two MAPs on the same line
        // collide there (a separate defect, not #893's).
        fs.writeFileSync(t.p('app.clw'), [
            '  PROGRAM',
            '',
            '  MAP',
            "    MODULE('other.clw')",
            '      ProgProcOne PROCEDURE()',
            '    END',
            '  END',
            '  CODE',
            '',
        ].join('\r\n'));
        fs.writeFileSync(t.p('member.clw'), "  MEMBER('app.clw')\r\n");
        if (seed) FileRelationshipGraph.getInstance().seedEdgesForTest(seed(t.p));
        const doc = openDoc(t.p(fileName), moduleText(header));
        const cache = TokenCache.getInstance();
        const provider = new WordCompletionProvider(cache, new ScopeAnalyzer(cache, SolutionManager.getInstance()));
        return (await provider.provide(doc, { line: 5, character: 8 }, 'ProgPr'))
            .map(i => String(i.label).toLowerCase());
    };

    test('control: a module with its own MEMBER gets the PROGRAM\'s procedures', async () => {
        const got = await labelsFor('own.clw', "  MEMBER('app.clw')");
        assert.ok(got.includes('progprocone'), `PROGRAM procedure missing: ${got.join(', ')}`);
    });

    test('a shim-headed module gets the PROGRAM\'s procedures (no-solution graph)', async () => {
        const got = await labelsFor('browse.clw', "  INCLUDE('member.clw')");
        assert.ok(got.includes('progprocone'), `PROGRAM procedure missing: ${got.join(', ')}`);
    });

    test('a shim-headed module gets the PROGRAM\'s procedures (built graph)', async () => {
        const got = await labelsFor('browse.clw', "  INCLUDE('member.clw')", p => [
            { type: 'INCLUDE', fromFile: p('browse.clw'), toFile: p('member.clw'), fromLine: 0 },
            { type: 'MEMBER', fromFile: p('member.clw'), toFile: p('app.clw'), fromLine: 0 },
        ]);
        assert.ok(got.includes('progprocone'), `PROGRAM procedure missing: ${got.join(', ')}`);
    });
});

// ---------------------------------------------------------------------------------------------
// Site 2: WordCompletionProvider.resolveProgramViaMember - the PROGRAM's globals. The token walk
// already follows a shim it can find beside the module; the graph also knows one it reached
// through the search paths, in another folder.
// ---------------------------------------------------------------------------------------------
suite('#893 word completion offers the PROGRAM\'s globals through a graph-resolved shim', () => {
    const t = withTempDir('wc893g-');

    const labelsFor = async (fileName: string, header: string, shimRel: string) => {
        fs.mkdirSync(t.p('shared'), { recursive: true });
        fs.writeFileSync(t.p('app.clw'), ['  PROGRAM', '  MAP', '  END', 'Glob:Own            LONG', '  CODE', ''].join('\r\n'));
        fs.writeFileSync(t.p(shimRel), "  MEMBER('app.clw')\r\n");
        const modulePath = t.p(fileName);
        const edges: FileEdge[] = header.includes('MEMBER')
            ? [{ type: 'MEMBER', fromFile: modulePath, toFile: t.p('app.clw'), fromLine: 0 }]
            : [
                { type: 'INCLUDE', fromFile: modulePath, toFile: t.p(shimRel), fromLine: 0 },
                { type: 'MEMBER', fromFile: t.p(shimRel), toFile: t.p('app.clw'), fromLine: 0 },
            ];
        FileRelationshipGraph.getInstance().seedEdgesForTest(edges);
        const doc = openDoc(modulePath, [header, '  MAP', '  END', 'Work PROCEDURE()', '  CODE', '  Glob:', ''].join('\r\n'));
        const cache = TokenCache.getInstance();
        const provider = new WordCompletionProvider(cache, new ScopeAnalyzer(cache, SolutionManager.getInstance()));
        return (await provider.provide(doc, { line: 5, character: 7 }, 'Glob:'))
            .map(i => String(i.label).toLowerCase());
    };

    test('control: a module with its own MEMBER gets the PROGRAM\'s globals', async () => {
        const got = await labelsFor('own.clw', "  MEMBER('app.clw')", 'shared\\member.clw');
        assert.ok(got.includes('own'), `PROGRAM global missing: ${got.join(', ')}`);
    });

    test('a module whose shim the graph found in another folder gets the PROGRAM\'s globals', async () => {
        const got = await labelsFor('browse.clw', "  INCLUDE('member.clw')", 'shared\\member.clw');
        assert.ok(got.includes('own'), `PROGRAM global missing: ${got.join(', ')}`);
    });
});

// ---------------------------------------------------------------------------------------------
// Site 3: MethodOverloadResolver.gatherScopeMethodDeclarations - the scan root for a class method
// declared only in the PROGRAM's INCLUDE chain. F12 picks the overload by the argument.
// ---------------------------------------------------------------------------------------------
suite('#893 F12 picks a class method overload declared in the PROGRAM\'s INCLUDEs from a shim-headed module', () => {
    const t = withTempDir('mor893-');

    const CLASS_INC = [
        'ctText CLASS,TYPE',                                    // 0
        'SetValue PROCEDURE(LONG pLen),VIRTUAL',                // 1
        'SetValue PROCEDURE(STRING pValue),VIRTUAL',            // 2
        '        END',                                          // 3
    ].join('\r\n');

    const callerText = (header: string) => [
        header,                         // 0
        '',                             // 1
        'TestProc PROCEDURE()',         // 2
        'st &ctText',                   // 3
        '  CODE',                       // 4
        '  st &= NEW(ctText)',          // 5
        "  st.SetValue('Hello')",       // 6
        '  RETURN',                     // 7
    ].join('\r\n');
    const CALL_POS: Position = { line: 6, character: 6 };

    const lineOf = (r: Location | Location[] | null | undefined): number =>
        !r ? -1 : Array.isArray(r) ? (r[0]?.range.start.line ?? -1) : r.range.start.line;
    const uriOfResult = (r: Location | Location[] | null | undefined): string =>
        !r ? '' : Array.isArray(r) ? (r[0]?.uri ?? '') : r.uri;

    const f12 = async (fileName: string, header: string, edges: (p: (rel: string) => string) => FileEdge[]) => {
        fs.writeFileSync(t.p('app.clw'), ['  PROGRAM', "  INCLUDE('cttext.inc')", '  MAP', '  END', '  CODE', '  RETURN'].join('\r\n'));
        fs.writeFileSync(t.p('cttext.inc'), CLASS_INC);
        fs.writeFileSync(t.p('member.clw'), "  MEMBER('app.clw')\r\n");
        FileRelationshipGraph.getInstance().seedEdgesForTest(edges(t.p));
        const doc = openDoc(t.p(fileName), callerText(header));
        return new DefinitionProvider().provideDefinition(doc, CALL_POS);
    };

    test('control: a module with its own MEMBER', async () => {
        const result = await f12('own.clw', "  MEMBER('app.clw')", p => [
            { type: 'MEMBER', fromFile: p('own.clw'), toFile: p('app.clw'), fromLine: 0 },
            { type: 'INCLUDE', fromFile: p('app.clw'), toFile: p('cttext.inc'), fromLine: 1 },
        ]);
        assert.ok(uriOfResult(result).toLowerCase().includes('cttext.inc'), `F12 target: ${uriOfResult(result)}`);
        assert.strictEqual(lineOf(result), 2, 'the STRING overload');
    });

    test('a shim-headed module', async () => {
        const result = await f12('browse.clw', "  INCLUDE('member.clw')", p => [
            { type: 'INCLUDE', fromFile: p('browse.clw'), toFile: p('member.clw'), fromLine: 0 },
            { type: 'MEMBER', fromFile: p('member.clw'), toFile: p('app.clw'), fromLine: 0 },
            { type: 'INCLUDE', fromFile: p('app.clw'), toFile: p('cttext.inc'), fromLine: 1 },
        ]);
        assert.ok(uriOfResult(result).toLowerCase().includes('cttext.inc'), `F12 target: ${uriOfResult(result)}`);
        assert.strictEqual(lineOf(result), 2, 'the STRING overload');
    });
});
