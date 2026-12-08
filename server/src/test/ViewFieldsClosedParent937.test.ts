import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — the VIEW field check looks for a FILE in what the MEMBER parent includes. An INCLUDE in
 * a block of the parent that does not compile is not followed (#807); that was decided only on
 * tokens the open-document map held, so with the parent closed the check followed it and judged
 * the fields against a FILE the build never sees. The closed parent is read through the
 * closed-file cache, which decides its INCLUDEs the same way.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        "  OMIT('***')",
        "  INCLUDE('dead.inc')",
        '  ***',
        "  INCLUDE('live.inc')",
        '  MAP',
        "    MODULE('member.clw')",
        'First PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
    ],
    'dead.inc': [
        "Customers FILE,DRIVER('TOPSPEED'),PRE(CUS)",
        'Record  RECORD',
        'Name      STRING(20)',
        '        END',
        '      END',
    ],
    'live.inc': [
        "Customers FILE,DRIVER('TOPSPEED'),PRE(CUS)",
        'Record  RECORD',
        'Name      STRING(20)',
        'Phone     STRING(20)',
        '        END',
        '      END',
    ],
    'member.clw': [
        "  MEMBER('prog.clw')",
        'First PROCEDURE()',
        'V  VIEW(Customers)',
        '     PROJECT(CUS:Phone)',
        '     PROJECT(CUS:Fax)',
        '   END',
        '  CODE',
    ],
};
const PROJECTS = { App: ['prog.clw', 'member.clw'] };

const cache = () => TokenCache.getInstance();
const openMap = () => cache().getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()).sort();

suite('The VIEW field check with the MEMBER parent closed (#937)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let progPath: string;

    const check = async (): Promise<string[]> =>
        (await DiagnosticProvider.validateViewProjectFields(cache().getTokens(doc), doc, () => null))
            .map(d => `${d.range.start.line}:${d.message}`);

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('member.clw');
        progPath = path.join(path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//, ''))), 'prog.clw');
    });
    teardown(async () => { await fx.dispose(); });

    const NOT_A_FIELD = ["4:'CUS:Fax' is not a field on FILE 'Customers'."];

    test('with the parent open, the FILE is the one of the INCLUDE that compiles', async () => {
        cache().getTokens(TextDocument.create(`file:///${progPath.replace(/\\/g, '/')}`, 'clarion', 1, fs.readFileSync(progPath, 'utf8')));
        assert.deepStrictEqual(await check(), NOT_A_FIELD);
    });

    test('with the parent closed, the same diagnostics, and the parent stays closed', async () => {
        assert.deepStrictEqual(await check(), NOT_A_FIELD);
        assert.deepStrictEqual(openMap(), ['member.clw']);
    });
});
