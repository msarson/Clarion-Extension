import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { TokenType } from '../ClarionTokenizer';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { __resetRvdMemosForTest } from '../providers/diagnostics/ReturnValueDiagnostics';
import { pathToCanonicalUri } from '../utils/UriUtils';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #944 — a file a MAP includes whole is MAP content, and its keyword-less prototypes are marked
 * as MAP declarations (#593). A directive that starts a line and takes a parameter list has the
 * shape of such a prototype (a name, then `(`), and was marked as one: SECTION, OMIT, COMPILE,
 * INCLUDE and PRAGMA each became a prototype of that name. None declares a return type, so no
 * warning came of it; the marks were wrong data for every other reader.
 *
 * The included file below builds and links as it stands on Clarion 10.0.12567, inside the MAP
 * of a PROGRAM that calls and implements One, Two, Four and Five.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    INCLUDE('sect.inc')",
        "    MODULE('modone.clw')",
        'First PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
        '  First()',
    ],
    'sect.inc': [
        "  SECTION('ONE')",
        '  One(LONG pValue),LONG',
        "  SECTION('TWO')",
        '  Two(LONG pValue),LONG',
        "  OMIT('***')",
        '  ! nothing to leave out',
        '  ***',
        "  COMPILE('***')",
        '  Four(LONG pValue),LONG',
        '  ***',
        "  INCLUDE('other.inc')",
        "  PRAGMA('project(#pragma define(Probe944=>1))')",
    ],
    'other.inc': [
        '  Five(LONG pValue),LONG',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        '  CODE',
        '  One(1)',
        '  Two(2)',
        '  Four(4)',
    ],
};

const cache = () => TokenCache.getInstance();

suite('A directive line of a file a MAP includes is not a prototype (#944)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    setup(async () => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
        fx = await createReferencesFixture(SOURCES, { App: ['prog.clw', 'modone.clw'] });
        doc = fx.open('modone.clw');
    });

    teardown(async () => {
        await fx.dispose();
    });

    const warned = async (): Promise<string[]> => {
        const diags = await DiagnosticProvider.validateDiscardedReturnValues(cache().getTokens(doc), doc, new MemberLocatorService());
        return diags
            .map(d => /^Return value of '([^']+)' is discarded/.exec(String(d.message)))
            .filter((m): m is RegExpExecArray => m !== null)
            .map(m => m[1])
            .sort();
    };

    test('control: the prototypes of the included file warn', async () => {
        assert.deepStrictEqual(await warned(), ['Four', 'One', 'Two']);
    });

    test('the marked tokens are the prototypes and nothing else', async () => {
        await warned();
        const root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        const tokens = cache().getTokensForClosedFile(pathToCanonicalUri(path.join(root, 'sect.inc')), true);
        const marked = tokens.filter(t => t.subType === TokenType.MapProcedure).map(t => `${t.line}:${t.label}`);
        assert.deepStrictEqual(marked, ['1:One', '3:Two', '8:Four']);
    });
});
