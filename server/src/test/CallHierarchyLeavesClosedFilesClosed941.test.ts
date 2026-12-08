import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CallHierarchyItem } from 'vscode-languageserver/node';
import { TokenCache } from '../TokenCache';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #941 — call hierarchy reads the file of each item it is asked about and of each caller and
 * callee it finds. Each was made into a plain document and tokenized, which left a file the
 * editor does not have open in the open-document map for the server's life; for an open file
 * the document was made from the map's text at version 1, which replaced the version the
 * editor gave it. A closed file is read through the closed-file cache; an open one is read as
 * the editor holds it and left as it is.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('modone.clw')",
        'Alpha PROCEDURE()',
        '    END',
        "    MODULE('modtwo.clw')",
        'Beta PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
        '  Alpha()',
    ],
    'modone.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'Alpha PROCEDURE()', '  CODE', '  Beta()'],
    'modtwo.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'Beta PROCEDURE()', '  CODE', '  Alpha()'],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw'] };
/** The PROGRAM with two lines typed under its first and not saved: every line below is two down. */
const EDITED_PROGRAM = [SOURCES['prog.clw'][0], '! typed', '! not saved', ...SOURCES['prog.clw'].slice(1)].join('\r\n');

const cache = () => TokenCache.getInstance();
const name = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();
const openMap = () => cache().getAllCachedUris().map(name).sort();
const show = (item: CallHierarchyItem | undefined) => item ? `${item.name} ${name(item.uri)}:${item.range.start.line}` : null;

suite('Call hierarchy leaves a closed file out of the open-document map (#941)', () => {
    let fx: ReferencesFixture;
    let root: string;
    let doc: TextDocument;
    let provider: CallHierarchyProvider;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        provider = new CallHierarchyProvider();
    });
    teardown(async () => { await fx.dispose(); });

    const uriOf = (file: string) => `file:///${path.join(root, file).replace(/\\/g, '/')}`;
    const prepare = async (line: number, character: number) => (await provider.prepare(doc, { line, character }))?.[0];
    const callers = async (item: CallHierarchyItem) =>
        (await provider.incomingCalls(item)).map(c => `${show(c.from)} at ${c.fromRanges.map(r => r.start.line).join(',')}`).sort();
    const callees = async (item: CallHierarchyItem) =>
        (await provider.outgoingCalls(item)).map(c => `${show(c.to)} at ${c.fromRanges.map(r => r.start.line).join(',')}`).sort();

    test('prepare on a call to a procedure of a closed module: the same item, nothing registered', async () => {
        assert.strictEqual(show(await prepare(5, 3)), 'Beta modtwo.clw:3');
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('incoming calls from closed files: the same callers, nothing registered', async () => {
        const alpha = (await prepare(3, 1))!;
        assert.deepStrictEqual(await callers(alpha), ['Beta modtwo.clw:3 at 5', 'PROGRAM prog.clw:9 at 10']);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('an item of a closed file, asked for its callers and its callees: the same answers, nothing registered', async () => {
        const beta = (await prepare(5, 3))!;
        assert.deepStrictEqual(await callers(beta), ['Alpha modone.clw:3 at 5']);
        assert.deepStrictEqual(await callees(beta), ['Alpha modone.clw:3 at 5']);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('a caller in a file open with an unsaved edit: placed by the editor\'s text, and what the editor holds is kept', async () => {
        const program = TextDocument.create(uriOf('prog.clw'), 'clarion', 2, EDITED_PROGRAM);
        const held = cache().getTokens(program);
        const entry = () => (cache() as unknown as { cache: Map<string, { version: number }> }).cache.get(TokenCache.canonicalKey(program.uri));
        const alpha = (await prepare(3, 1))!;
        assert.deepStrictEqual(await callers(alpha), ['Beta modtwo.clw:3 at 5', 'PROGRAM prog.clw:11 at 12']);
        assert.strictEqual(cache().getTokensByUri(program.uri), held, 'the open PROGRAM keeps its tokens');
        assert.strictEqual(cache().getDocumentText(program.uri), EDITED_PROGRAM, 'and its text');
        assert.strictEqual(entry()?.version, 2, 'and the version the editor gave it');
        assert.deepStrictEqual(openMap(), ['modone.clw', 'prog.clw']);
    });
});
