import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { CrossFileCache } from '../providers/hover/CrossFileCache';
import { TokenCache } from '../TokenCache';
import { StructureDeclarationIndexer, scanSourceForProcedures } from '../utils/StructureDeclarationIndexer';
import { validateUnresolvedProcedureCalls } from '../providers/diagnostics/UnresolvedProcedureCallDiagnostics';
import { serverSettings } from '../serverSettings';
import { bumpCrossFileEpoch } from '../utils/crossFileEpoch';

/**
 * #912 — a procedure or method body whose label holds a colon (`Fn:Co PROCEDURE()`,
 * `Glo:Class.Method PROCEDURE()`) was missing from the default scan, the one the declaration
 * index caches: its pattern took a label of word characters and dots only. The same label as a
 * MAP prototype was indexed, and the implementations-only scan (#909) found the bodies.
 *
 * A colon is legal in any label (help: Declaration and Statement Labels), and a method body is
 * labelled `ClassLabel.MethodLabel`. Clarion 10 builds every form used here: a colon before the
 * dot, after it, on both sides, and in the three-part interface form.
 */
suite('scanSourceForProcedures: bodies with a colon in the label (#912)', () => {

    const SOURCE = [
        '  PROGRAM',                                  // 0
        '  MAP',                                      // 1
        'Fn:Co PROCEDURE()',                          // 2  prototype
        'Plain PROCEDURE()',                          // 3  prototype
        '  END',                                      // 4
        'Glo:Var   LONG',                             // 5  data, not a procedure
        'Glo:Class CLASS',                            // 6
        'Method      PROCEDURE()',                    // 7  member prototype
        'Pre:Run     PROCEDURE()',                    // 8  member prototype, colon label
        '          END',                              // 9
        'Holder    CLASS',                            // 10
        'Run         PROCEDURE()',                    // 11
        '          END',                              // 12
        'Cus:Rec   GROUP,PRE(Cus)',                   // 13
        'Cus:Name    STRING(20)',                     // 14 prefixed field
        '          END',                              // 15
        '  CODE',                                     // 16
        '  Fn:Co()',                                  // 17
        '',                                           // 18
        'Fn:Co PROCEDURE()',                          // 19 body
        'Loc:Var LONG',                               // 20
        '  CODE',                                     // 21
        '  DO Rt:Do',                                 // 22
        'Rt:Do ROUTINE',                              // 23 routine label
        '  Loc:Var = 1',                              // 24
        '',                                           // 25
        'Plain PROCEDURE()',                          // 26 body
        '  CODE',                                     // 27
        '',                                           // 28
        'Glo:Class.Method PROCEDURE()',               // 29 body
        '  CODE',                                     // 30
        '',                                           // 31
        'Glo:Class.Pre:Run PROCEDURE()',              // 32 body, colon on both sides of the dot
        '  CODE',                                     // 33
        '',                                           // 34
        'Holder.Run PROCEDURE()',                     // 35 body
        '  CODE',                                     // 36
    ].join('\n');

    const at = (source: string, line: number, options?: { implementationsOnly?: boolean }) =>
        scanSourceForProcedures(source, 'C:\\x\\prog.clw', options).filter(p => p.line === line);

    test('the default scan finds a colon-labelled procedure body', () => {
        const found = at(SOURCE, 19);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Fn:Co');
        assert.strictEqual(found[0].kind, 'procedure');
        assert.strictEqual(found[0].signature, '()');
    });

    test('the default scan finds a method body whose class label holds a colon', () => {
        const found = at(SOURCE, 29);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Glo:Class.Method');
        assert.strictEqual(found[0].kind, 'method');
    });

    test('the default scan finds a method body with a colon on both sides of the dot', () => {
        const found = at(SOURCE, 32);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Glo:Class.Pre:Run');
        assert.strictEqual(found[0].kind, 'method');
    });

    test('the default scan finds an interface method body with colons in its three parts', () => {
        const source = ['Glo:Class.I:Work.Do:Work PROCEDURE()', '  CODE'].join('\n');
        const found = at(source, 0);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Glo:Class.I:Work.Do:Work');
        assert.strictEqual(found[0].kind, 'method');
    });

    test('the default scan finds a colon-labelled FUNCTION body', () => {
        const source = ['Fn:Co FUNCTION(LONG id),LONG', '  CODE', '  RETURN 1'].join('\n');
        const found = at(source, 0);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Fn:Co');
        assert.strictEqual(found[0].kind, 'procedure');
        assert.strictEqual(found[0].signature, '(LONG id),LONG');
    });

    test('the default scan finds a body whose label holds two colons together', () => {
        // `Rpt::Proc PROCEDURE()` builds on Clarion 10, as a prototype and as a body.
        const source = ['Rpt::Proc PROCEDURE()', '  CODE'].join('\n');
        const found = at(source, 0);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Rpt::Proc');
        assert.strictEqual(found[0].kind, 'procedure');
    });

    test('the default scan finds a method body with the colon after the dot only', () => {
        const source = ['  MEMBER()', 'Holder.Pre:Run PROCEDURE()', '  CODE'].join('\n');
        const found = at(source, 1);
        assert.strictEqual(found.length, 1, 'one entry for the body line');
        assert.strictEqual(found[0].name, 'Holder.Pre:Run');
        assert.strictEqual(found[0].kind, 'method');
    });

    test('a column-0 colon prototype inside a MAP is one entry, with the signature a plain name has', () => {
        // Before #912 the line was read by the MAP shorthand branch, whose signature is the
        // text after the name (`PROCEDURE(LONG id),LONG`). It is now read as a column-0
        // `Name PROCEDURE` line, as a plain name always was: the text after the keyword.
        const source = ['  MAP', 'Fn:Co PROCEDURE(LONG id),LONG', 'Plain PROCEDURE(LONG id),LONG', '  END'].join('\n');
        const colon = at(source, 1);
        assert.strictEqual(colon.length, 1, 'one entry, not one from each branch');
        assert.strictEqual(colon[0].name, 'Fn:Co');
        assert.strictEqual(colon[0].kind, 'procedure');
        assert.strictEqual(colon[0].signature, '(LONG id),LONG');
        assert.strictEqual(at(source, 2)[0].signature, '(LONG id),LONG', 'the plain name it must match');
    });

    test('a colon MAP prototype keeps its entry and its body is a second one, each once', () => {
        const entries = scanSourceForProcedures(SOURCE, 'C:\\x\\prog.clw').filter(p => p.name === 'Fn:Co');
        assert.deepStrictEqual(entries.map(p => p.line), [2, 19], 'the prototype first, then the body, as for a plain name');
        const plain = scanSourceForProcedures(SOURCE, 'C:\\x\\prog.clw').filter(p => p.name === 'Plain');
        assert.deepStrictEqual(plain.map(p => p.line), [3, 26], 'the plain name it must match');
    });

    test('the whole default scan of the program: every prototype and body, nothing else', () => {
        const entries = scanSourceForProcedures(SOURCE, 'C:\\x\\prog.clw').map(p => `${p.line} ${p.kind} ${p.name}`);
        assert.deepStrictEqual(entries, [
            '2 procedure Fn:Co',
            '3 procedure Plain',
            '19 procedure Fn:Co',
            '26 procedure Plain',
            '29 method Glo:Class.Method',
            '32 method Glo:Class.Pre:Run',
            '35 method Holder.Run',
        ]);
    });

    // Guards: green before the fix, and they must stay green.

    test('guard: a colon label that is not a procedure is not indexed', () => {
        const names = scanSourceForProcedures(SOURCE, 'C:\\x\\prog.clw').map(p => p.name.toLowerCase());
        for (const label of ['glo:var', 'cus:rec', 'cus:name', 'loc:var', 'rt:do']) {
            assert.ok(!names.includes(label), `${label} is data or a routine, not a procedure`);
        }
    });

    test('guard: a colon-labelled member prototype of a class is not indexed as a procedure', () => {
        assert.deepStrictEqual(at(SOURCE, 8), [], 'Pre:Run inside Glo:Class is a member prototype');
        assert.deepStrictEqual(at(SOURCE, 7), [], 'and so is Method');
    });

    test('guard: the implementations-only scan is unchanged', () => {
        const entries = scanSourceForProcedures(SOURCE, '', { implementationsOnly: true }).map(p => `${p.line} ${p.kind} ${p.name}`);
        assert.deepStrictEqual(entries, [
            '19 procedure Fn:Co',
            '26 procedure Plain',
            '29 method Glo:Class.Method',
            '32 method Glo:Class.Pre:Run',
            '35 method Holder.Run',
        ]);
    });
});

/**
 * #912 — the readers of the procedure index that already take a name with a colon: the
 * unresolved-call diagnostic and the hover walk's index fast path
 * (MapProcedureResolver.findDeclarationInMapIncludes). The index is built from files on a
 * search path, as in SdiProcedureIndex362 and HoverProcIndexFastPath362.
 */
suite('procedure index: bodies with a colon in the label, read from another file (#912)', () => {
    let tmpDir: string;
    let savedLibsrc: string[] = [];
    const indexer = StructureDeclarationIndexer.getInstance();

    const BODIES = [
        'Fn:Co PROCEDURE()',                          // 0
        '  CODE',                                     // 1
        'LongPrefix:Init PROCEDURE()',                // 2  prefix longer than the tokenizer's cap
        '  CODE',                                     // 3
        'Shared:Init PROCEDURE()',                    // 4  its prototype is in protos.inc
        '  CODE',                                     // 5
        'Glo:Class.Method PROCEDURE()',               // 6
        '  CODE',                                     // 7
    ].join('\n');
    const PROTOS = [
        "  MODULE('lib.clw')",                        // 0
        'Shared:Init PROCEDURE()',                    // 1
        'Only:Proto  PROCEDURE(LONG id)',             // 2
        '  END',                                      // 3
    ].join('\n');

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colon-bodies-912-'));
        fs.writeFileSync(path.join(tmpDir, 'bodies.inc'), BODIES);
        fs.writeFileSync(path.join(tmpDir, 'protos.inc'), PROTOS);
        savedLibsrc = serverSettings.libsrcPaths;
        serverSettings.libsrcPaths = [tmpDir];
        indexer.clearCache();
    });

    teardown(async () => {
        await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        await (indexer as unknown as { whenValidated(p: string): Promise<void> }).whenValidated(tmpDir);
        serverSettings.libsrcPaths = savedLibsrc;
        indexer.clearCache();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    const where = (name: string) => indexer.findProcedure(name)
        .map(h => `${path.basename(h.filePath)}:${h.line} ${h.kind}`).sort();

    /** A module on disk in the fixture folder, with the given MAP lines and no code of its own. */
    function host(mapLines: string[] = []) {
        const hostPath = path.join(tmpDir, 'host.clw');
        const content = ['  MEMBER()', '  MAP', ...mapLines, '  END', '  CODE'].join('\n');
        fs.writeFileSync(hostPath, content);
        const doc = TextDocument.create('file:///' + hostPath.replace(/\\/g, '/'), 'clarion', 1, content);
        return { doc, tokens: new ClarionTokenizer(content).tokenize() };
    }

    test('the index answers for a colon-labelled procedure body and a colon-qualified method body', async () => {
        await indexer.buildIndex(tmpDir);
        assert.deepStrictEqual(where('Fn:Co'), ['bodies.inc:0 procedure']);
        assert.deepStrictEqual(where('fn:co'), ['bodies.inc:0 procedure'], 'in any case');
        assert.deepStrictEqual(where('LongPrefix:Init'), ['bodies.inc:2 procedure']);
        assert.deepStrictEqual(where('Glo:Class.Method'), ['bodies.inc:6 method']);
    });

    test('a colon prototype and its body are two entries, the prototype still there', async () => {
        await indexer.buildIndex(tmpDir);
        assert.deepStrictEqual(where('Shared:Init'), ['bodies.inc:4 procedure', 'protos.inc:1 procedure']);
        assert.deepStrictEqual(where('Only:Proto'), ['protos.inc:2 procedure'], 'a prototype with no body here is one entry');
    });

    test('the unresolved-call check takes a colon-labelled body from the index', async () => {
        await indexer.buildIndex(tmpDir);
        const code = ['Caller PROCEDURE()', '  CODE', '  Fn:Co()', '  LongPrefix:Init()', '  No:Such()', '  RETURN'].join('\n');
        const doc = TextDocument.create('file:///caller912.clw', 'clarion', 1, code);
        const tokens = new ClarionTokenizer(code).tokenize();
        // The index predicate is the real one; the cross-file fallback is stubbed as "declared
        // nowhere else", so only the index can keep a call from being flagged.
        const diagnostics = await validateUnresolvedProcedureCalls(tokens, doc, undefined, true, async () => 'unresolved');
        assert.deepStrictEqual(diagnostics.map(d => d.message), ["Procedure 'No:Such' is not declared in this solution."]);
    });

    // Guards: green before the fix, and they must stay green.

    test('guard: the hover walk does not take a body for a declaration', async () => {
        await indexer.buildIndex(tmpDir);
        const { doc, tokens } = host();
        bumpCrossFileEpoch();
        const resolver = new MapProcedureResolver(new CrossFileCache(TokenCache.getInstance()));
        assert.strictEqual(await resolver.findDeclarationInMapIncludes('Fn:Co', doc, tokens), null);
    });

    test('guard: the hover walk still resolves a colon prototype that has no body in the index', async () => {
        await indexer.buildIndex(tmpDir);
        const { doc, tokens } = host();
        bumpCrossFileEpoch();
        const resolver = new MapProcedureResolver(new CrossFileCache(TokenCache.getInstance()));
        const hit = await resolver.findDeclarationInMapIncludes('Only:Proto', doc, tokens);
        assert.ok(hit, 'resolved through the index: the module does not include protos.inc');
        assert.ok(hit!.doc.uri.toLowerCase().endsWith('protos.inc'));
        assert.strictEqual(hit!.declLine, 2);
    });

    test('guard: with its body indexed too, a colon prototype the module includes is still the answer', async () => {
        await indexer.buildIndex(tmpDir);
        const { doc, tokens } = host(["    INCLUDE('protos.inc'),ONCE"]);
        bumpCrossFileEpoch();
        const resolver = new MapProcedureResolver(new CrossFileCache(TokenCache.getInstance()));
        const hit = await resolver.findDeclarationInMapIncludes('Shared:Init', doc, tokens);
        assert.ok(hit, 'the prototype, not the body and not nothing');
        assert.ok(hit!.doc.uri.toLowerCase().endsWith('protos.inc'), `got ${hit!.doc.uri}`);
        assert.strictEqual(hit!.declLine, 1);
    });
});
