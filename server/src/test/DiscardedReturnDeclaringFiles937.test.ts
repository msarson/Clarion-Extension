import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import * as returnValueDiagnostics from '../providers/diagnostics/ReturnValueDiagnostics';
import { __lastCrossFileFilesScannedForTest, __resetRvdMemosForTest } from '../providers/diagnostics/ReturnValueDiagnostics';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — which of the files a PROGRAM includes the discarded-return check tokenizes. A prototype
 * is read from a MAP or a MODULE block, so a file with neither (a class header, an equates file)
 * is passed over without being tokenized, while the files it includes are still followed. A file
 * a MAP includes is MAP content whatever it holds: its bare prototypes are read on the first
 * pass, under the SECTION the INCLUDE names.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        "  INCLUDE('shapes.inc'),ONCE",
        "  INCLUDE('equates.inc'),ONCE",
        "  INCLUDE('globalmap.inc'),ONCE",
        '  MAP',
        "    INCLUDE('bare.inc')",
        "    INCLUDE('sect.inc','PROTOS')",
        "    MODULE('modone.clw')",
        'First PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
        '  First()',
    ],
    // A class header: MODULE is an attribute here, not a block.
    'shapes.inc': [
        "  INCLUDE('nested.inc'),ONCE",
        "Square       CLASS,MODULE('shapes.clw'),TYPE",
        'Side           LONG',
        'Grow           PROCEDURE(LONG pBy),LONG',
        '             END',
    ],
    // Reached only through the class header.
    'nested.inc': [
        '  MAP',
        "    MODULE('deep.clw')",
        'Deep PROCEDURE(),LONG',
        '    END',
        '  END',
    ],
    // The word in a comment and in a string only.
    'equates.inc': [
        '! a map of the colours',
        'Red          EQUATE(1)',
        "Title        EQUATE('the MAP and the MODULE')",
    ],
    'globalmap.inc': [
        '  MAP',
        'GlobalOne PROCEDURE(),LONG',
        '  END',
    ],
    'bare.inc': [
        '  Bare(LONG pValue),LONG',
    ],
    'sect.inc': [
        "  SECTION('OTHER')",
        '  NotMine(LONG pValue),LONG',
        "  SECTION('PROTOS')",
        '  InSect(LONG pValue),LONG',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        '  CODE',
        '  Bare(1)',
        '  InSect(2)',
        '  NotMine(3)',
        '  Deep()',
        '  GlobalOne()',
        '  Late()',
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw'] };

const lastSkipped = () =>
    (returnValueDiagnostics as unknown as { __lastCrossFileFilesSkippedForTest?: () => number }).__lastCrossFileFilesSkippedForTest?.();

const cache = () => TokenCache.getInstance();

async function warned(doc: TextDocument): Promise<string[]> {
    const diags = await DiagnosticProvider.validateDiscardedReturnValues(cache().getTokens(doc), doc, new MemberLocatorService());
    return diags
        .map(d => /^Return value of '([^']+)' is discarded/.exec(String(d.message)))
        .filter((m): m is RegExpExecArray => m !== null)
        .map(m => m[1])
        .sort();
}

suite('Discarded-return check tokenizes only the files that can hold a prototype (#937)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let root: string;

    setup(async () => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
    });

    teardown(async () => {
        await fx.dispose();
    });

    test('the first pass warns bare prototypes of a file the MAP includes, under the section the INCLUDE names', async () => {
        const all = await warned(doc);
        assert.deepStrictEqual(all.filter(n => ['Bare', 'InSect', 'NotMine'].includes(n)), ['Bare', 'InSect']);
    });

    test('a MAP in a file reached only through a file that is passed over is still read', async () => {
        assert.deepStrictEqual(await warned(doc), ['Bare', 'Deep', 'GlobalOne', 'InSect']);
    });

    test('a class header and an equates file are passed over without being tokenized', async () => {
        await warned(doc);
        // Tokenized: the PROGRAM, the two files its MAP includes, and the two that hold a MAP.
        assert.deepStrictEqual({ scanned: __lastCrossFileFilesScannedForTest(), skipped: lastSkipped() }, { scanned: 5, skipped: 2 });
    });

    test('the warnings and the counts are the same on a second pass and after a hover', async () => {
        const first = await warned(doc);
        const second = await warned(doc);
        const line = SOURCES['modone.clw'].indexOf('  Bare(1)');
        await new HoverProvider().provideHover(doc, { line, character: 3 });
        const afterHover = await warned(doc);
        assert.deepStrictEqual({ first, second, afterHover, scanned: __lastCrossFileFilesScannedForTest(), skipped: lastSkipped() }, {
            first: ['Bare', 'Deep', 'GlobalOne', 'InSect'],
            second: ['Bare', 'Deep', 'GlobalOne', 'InSect'],
            afterHover: ['Bare', 'Deep', 'GlobalOne', 'InSect'],
            scanned: 5, skipped: 2,
        });
    });

    test('validating then hovering, and hovering then validating, give the same warnings and the same card', async () => {
        const position = { line: SOURCES['modone.clw'].indexOf('  Bare(1)'), character: 3 };
        const card = async (d: TextDocument) => {
            const hover = await new HoverProvider().provideHover(d, position);
            const value = (hover?.contents as { value?: string } | undefined)?.value ?? '';
            return value.replace(/refs-fixture-[^/\\)#]+/g, 'root');
        };
        const validateFirst = { warnings: await warned(doc), card: await card(doc) };

        await fx.dispose();
        __resetRvdMemosForTest();
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        const hoverCard = await card(doc);
        const hoverFirst = { warnings: await warned(doc), card: hoverCard };

        assert.ok(validateFirst.card.includes('Bare'), 'the card names the procedure');
        assert.deepStrictEqual(hoverFirst, validateFirst);
    });

    test('a file passed over is read once it holds a MAP on disk, with no watched-file event', async () => {
        assert.ok(!(await warned(doc)).includes('Late'));
        const file = path.join(root, 'equates.inc');
        fs.writeFileSync(file, [...SOURCES['equates.inc'], '  MAP', 'Late PROCEDURE(),LONG', '  END'].join('\r\n'));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(file, later, later);
        assert.ok((await warned(doc)).includes('Late'));
    });

    test('the pass registers no file', async () => {
        await warned(doc);
        assert.deepStrictEqual(cache().getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()), ['modone.clw']);
    });
});
