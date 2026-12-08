import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { __resetRvdMemosForTest } from '../providers/diagnostics/ReturnValueDiagnostics';
import { setServerInitialized } from '../serverState';
import { serverSettings } from '../serverSettings';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #944 — the discarded-return check reads the files the file graph says can declare a call. For
 * a document the graph did not know it scanned the files the open-document map held instead, so
 * what it warned depended on what had been looked at: a module of a PROGRAM that no project
 * lists got no warning for a call into the PROGRAM's MAP until its first edit taught the graph
 * the file, and with no solution none until a document link request had built a graph.
 *
 * The pass now has the graph learn the document first, once, and scans the open-document map
 * only for a document the graph still does not know.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('modone.clw')",
        'First PROCEDURE()',
        '    END',
        'Second PROCEDURE(),LONG',
        '  END',
        '  CODE',
        '  First()',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        '  CODE',
        '  Second()',
    ],
    // A module of the PROGRAM that no project lists and no MAP names.
    'stray.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        "    INCLUDE('strayprotos.inc')",
        '  END',
        'Stray PROCEDURE()',
        '  CODE',
        '  Second()',
        '  Bare(1)',
    ],
    'strayprotos.inc': [
        '  Bare(LONG pValue),LONG',
    ],
    // Refers to no other file: nothing for a graph to record.
    'alone.clw': [
        '  PROGRAM',
        '  MAP',
        '  END',
        'Count  LONG',
        '  CODE',
        '  Count = 1',   // a pass over a file with no code ends before it looks at other files
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw'] };

const cache = () => TokenCache.getInstance();
const graph = () => FileRelationshipGraph.getInstance();
const fsPathOf = (doc: TextDocument) => decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, ''));

async function warned(doc: TextDocument): Promise<string[]> {
    const diags = await DiagnosticProvider.validateDiscardedReturnValues(cache().getTokens(doc), doc, new MemberLocatorService());
    return diags
        .map(d => /^Return value of '([^']+)' is discarded/.exec(String(d.message)))
        .filter((m): m is RegExpExecArray => m !== null)
        .map(m => m[1])
        .sort();
}

suite('Discarded-return check: a document the file graph does not know (#944)', () => {
    let fx: ReferencesFixture | undefined;
    let restore: (() => void)[] = [];

    setup(() => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
    });

    teardown(async () => {
        for (const undo of restore) undo();
        restore = [];
        await fx?.dispose();
        fx = undefined;
    });

    /** Counts the calls of one of the graph's methods, which still runs. */
    const counting = (method: 'updateFile' | 'ensureNoSolutionGraphForDocument'): { calls: number } => {
        const g = graph() as unknown as Record<string, (...args: unknown[]) => unknown>;
        const original = g[method];
        const counter = { calls: 0 };
        g[method] = function (this: unknown, ...args: unknown[]) {
            counter.calls++;
            return original.apply(this, args);
        };
        restore.push(() => { g[method] = original; });
        return counter;
    };

    test('a module no project lists: the first pass warns what a pass after its first edit warns', async () => {
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        const doc = fx.open('stray.clw');
        assert.strictEqual(graph().isKnown(fsPathOf(doc)), false, 'the graph was built without the file');
        const first = await warned(doc);
        await graph().updateFile(doc.uri);   // what the first edit does
        const later = await warned(doc);
        assert.deepStrictEqual({ first, later }, { first: ['Bare', 'Second'], later: ['Bare', 'Second'] });
    });

    test('no solution: the first pass warns what a pass after a document link request warns', async () => {
        fx = await createReferencesFixture(SOURCES);
        const doc = fx.open('modone.clw');
        const first = await warned(doc);
        graph().ensureNoSolutionGraphForDocument(doc);   // what a document link request does
        const later = await warned(doc);
        assert.deepStrictEqual({ first, later }, { first: ['Second'], later: ['Second'] });
    });

    test('the graph is taught a document it does not know once, whatever the number of passes', async () => {
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        const doc = fx.open('stray.clw');
        const updates = counting('updateFile');
        await warned(doc);
        await warned(doc);
        await warned(doc);
        assert.strictEqual(updates.calls, 1);
    });

    test('control: a document the graph knows costs no update of the graph', async () => {
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        const doc = fx.open('modone.clw');
        const updates = counting('updateFile');
        const builds = counting('ensureNoSolutionGraphForDocument');
        assert.deepStrictEqual(await warned(doc), ['Second']);
        await warned(doc);
        assert.deepStrictEqual({ updates: updates.calls, builds: builds.calls }, { updates: 0, builds: 0 });
    });

    test('no solution: a document the graph has nothing to record for is offered to it once', async () => {
        fx = await createReferencesFixture(SOURCES);
        const doc = fx.open('alone.clw');
        const builds = counting('ensureNoSolutionGraphForDocument');
        await warned(doc);
        await warned(doc);
        await warned(doc);
        assert.deepStrictEqual({ known: graph().isKnown(fsPathOf(doc)), builds: builds.calls }, { known: false, builds: 1 });
    });

    test('two passes of one document at once: both wait for the one update and warn the same', async () => {
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        const doc = fx.open('stray.clw');
        const updates = counting('updateFile');
        // Not awaited in between: the second pass reaches the graph while the first is teaching it.
        const [first, second] = await Promise.all([warned(doc), warned(doc)]);
        assert.deepStrictEqual({ first, second, updates: updates.calls }, { first: ['Bare', 'Second'], second: ['Bare', 'Second'], updates: 1 });
    });

    test('no solution: a graph built around one document is not rebuilt around another by its pass', async () => {
        fx = await createReferencesFixture(SOURCES);
        // The fixture lists its folder as library source, which every build scans again. Without
        // that a build around a document elsewhere holds nothing of this folder.
        serverSettings.libsrcPaths = [];
        const one = fx.open('modone.clw');
        const builds = counting('ensureNoSolutionGraphForDocument');
        const before = await warned(one);
        const edgesBefore = graph().getForwardEdges(fsPathOf(one)).length;

        // A module of another program, in another folder: the graph built around the first
        // document has not seen it.
        const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'refs-fixture-other-'));
        restore.push(() => { try { fs.rmSync(elsewhere, { recursive: true, force: true }); } catch { /* best effort */ } });
        const otherProgram = ['  PROGRAM', '  MAP', "    MODULE('modtwo.clw')", 'Third PROCEDURE()', '    END', '  END', '  CODE', '  Third()'];
        const otherModule = ["  MEMBER('otherprog.clw')", '  MAP', '  END', 'Third PROCEDURE()', 'Count  LONG', '  CODE', '  Count = 1'];
        fs.writeFileSync(path.join(elsewhere, 'otherprog.clw'), otherProgram.join('\r\n'));
        fs.writeFileSync(path.join(elsewhere, 'modtwo.clw'), otherModule.join('\r\n'));
        const two = TextDocument.create(`file:///${path.join(elsewhere, 'modtwo.clw').replace(/\\/g, '/')}`, 'clarion', 1, otherModule.join('\r\n'));
        cache().getTokens(two);
        // Its own warnings come from what the open-document map holds, as before #944.
        await warned(two);

        const after = await warned(one);
        assert.deepStrictEqual(
            { before, after, edges: graph().getForwardEdges(fsPathOf(one)).length, builds: builds.calls },
            { before: ['Second'], after: ['Second'], edges: edgesBefore, builds: 1 });
        assert.ok(edgesBefore > 0, 'the first document has its MEMBER edge');
    });
});
