import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { __resetRvdMemosForTest } from '../providers/diagnostics/ReturnValueDiagnostics';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #944 — a file included twice by one file, once inside a MAP and once outside it. The
 * discarded-return check tells the two apart by the INCLUDE each file-graph edge stands for. It
 * matched an edge to an INCLUDE inside a MAP by line and, failing that, by file name alone: the
 * INCLUDE outside the MAP never matched by line, so it was taken for the one inside, both were
 * read as that one, and the MAP the file holds for itself was never read.
 *
 * Each PROGRAM below builds and links on Clarion 10.0.12567 with its include file as written
 * here (the procedures implemented in the PROGRAM file for that build).
 */
const BOTH_INC = [
    "  SECTION('GLOBALS')",
    '  MAP',
    'Outer PROCEDURE(LONG pValue),LONG',
    '  END',
    "  SECTION('PROTOS')",
    '  Inner(LONG pValue),LONG',
];
const MODONE = [
    "  MEMBER('prog.clw')",
    '  MAP',
    '  END',
    'First PROCEDURE()',
    '  CODE',
    '  Outer(1)',
    '  Inner(2)',
];
const MAP_TAIL = [
    "    MODULE('modone.clw')",
    'First PROCEDURE()',
    '    END',
    '  END',
];
const CODE = ['  CODE', '  First()'];

/** The INCLUDE outside the MAP first, then the one inside it. */
const OUTSIDE_FIRST: Sources = {
    'prog.clw': ['  PROGRAM', "  INCLUDE('both.inc','GLOBALS'),ONCE", '  MAP', "    INCLUDE('both.inc','PROTOS')", ...MAP_TAIL, ...CODE],
    'both.inc': BOTH_INC,
    'modone.clw': MODONE,
};
/** The INCLUDE inside the MAP first. */
const INSIDE_FIRST: Sources = {
    'prog.clw': ['  PROGRAM', '  MAP', "    INCLUDE('both.inc','PROTOS')", ...MAP_TAIL, "  INCLUDE('both.inc','GLOBALS')", ...CODE],
    'both.inc': BOTH_INC,
    'modone.clw': MODONE,
};
/** Both INCLUDEs inside the MAP, each naming its own SECTION. */
const TWO_SECTIONS: Sources = {
    'prog.clw': ['  PROGRAM', '  MAP', "    INCLUDE('two.inc','FIRST')", "    INCLUDE('two.inc','SECOND')", ...MAP_TAIL, ...CODE],
    'two.inc': [
        "  SECTION('FIRST')",
        '  Outer(LONG pValue),LONG',
        "  SECTION('SECOND')",
        '  Inner(LONG pValue),LONG',
        "  SECTION('THIRD')",
        '  Other(LONG pValue),LONG',
    ],
    'modone.clw': [...MODONE, '  Other(3)'],
};

const cache = () => TokenCache.getInstance();

suite('Discarded-return check: a file included inside a MAP and outside it (#944)', () => {
    let fx: ReferencesFixture | undefined;

    setup(() => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
    });

    teardown(async () => {
        await fx?.dispose();
        fx = undefined;
    });

    const warned = async (doc: TextDocument): Promise<string[]> => {
        const diags = await DiagnosticProvider.validateDiscardedReturnValues(cache().getTokens(doc), doc, new MemberLocatorService());
        return diags
            .map(d => /^Return value of '([^']+)' is discarded/.exec(String(d.message)))
            .filter((m): m is RegExpExecArray => m !== null)
            .map(m => m[1])
            .sort();
    };
    const open = async (sources: Sources): Promise<TextDocument> => {
        fx = await createReferencesFixture(sources, { App: ['prog.clw', 'modone.clw'] });
        return fx.open('modone.clw');
    };

    test('outside the MAP first: the MAP the file holds and the prototypes its section gives both warn', async () => {
        assert.deepStrictEqual(await warned(await open(OUTSIDE_FIRST)), ['Inner', 'Outer']);
    });

    test('inside the MAP first: the same', async () => {
        assert.deepStrictEqual(await warned(await open(INSIDE_FIRST)), ['Inner', 'Outer']);
    });

    test('twice inside the MAP under two sections: each section is read, a third is not', async () => {
        assert.deepStrictEqual(await warned(await open(TWO_SECTIONS)), ['Inner', 'Outer']);
    });

    test('the PROGRAM open and edited, its INCLUDEs two lines below where the file graph has them', async () => {
        const doc = await open(OUTSIDE_FIRST);
        const root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        // The graph was built from the saved file: its edges are on lines 1 and 3. The editor's
        // text has them on lines 3 and 5, so the graph's line 3 is now the INCLUDE outside the MAP.
        const edited = ['  PROGRAM', '! a note', '! and another', ...OUTSIDE_FIRST['prog.clw'].slice(1)].join('\r\n');
        cache().getTokens(TextDocument.create(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`, 'clarion', 2, edited));
        assert.deepStrictEqual(await warned(doc), ['Inner', 'Outer']);
    });

    test('control: one INCLUDE inside a MAP, moved by an edit, is still read as MAP content', async () => {
        const sources: Sources = {
            'prog.clw': ['  PROGRAM', '  MAP', "    INCLUDE('both.inc','PROTOS')", ...MAP_TAIL, ...CODE],
            'both.inc': BOTH_INC,
            'modone.clw': MODONE,
        };
        const doc = await open(sources);
        const root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        const edited = ['  PROGRAM', '! a note', ...sources['prog.clw'].slice(1)].join('\r\n');
        cache().getTokens(TextDocument.create(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`, 'clarion', 2, edited));
        assert.deepStrictEqual(await warned(doc), ['Inner']);
    });
});
