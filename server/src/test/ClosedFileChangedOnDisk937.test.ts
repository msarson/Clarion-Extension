import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — a closed file that a lookup has read is read again once it has changed on disk, with
 * no watched-file event and nothing cleared: the closed-file cache checks the file's date.
 * It trusts a date it has looked at for a short while (ClosedFileFreshness937), so the change
 * is seen once that while has passed: these tests move the clock on with the file's date.
 * A file the editor has open is answered from the editor, whatever disk says.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('modone.clw')",
        'First PROCEDURE()',
        '    END',
        "    MODULE('modtwo.clw')",
        'Second PROCEDURE(LONG pValue),LONG',
        '    END',
        '  END',
        'GlobalCount  LONG',
        'Totals       GROUP',
        'Amount         LONG',
        '             END',
        '  CODE',
        '  First()',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        'Got  LONG',
        '  CODE',
        '  GlobalCount = 1',
        '  Got = Second(1)',
        '  Totals.Amount = 4',
    ],
    'modtwo.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Second PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw'] };

const cache = () => TokenCache.getInstance();
const card = (hover: unknown): string => (hover as { contents?: { value?: string } } | null)?.contents?.value ?? '';
const targets = (found: unknown): string => {
    const list = Array.isArray(found) ? found : found ? [found] : [];
    return list.map((l: any) => `${path.basename(decodeURIComponent(l.uri ?? l.targetUri)).toLowerCase()}:${(l.range ?? l.targetSelectionRange).start.line}`).join(', ');
};
function positionOf(on: string, word: string) {
    const lines = SOURCES['modone.clw'];
    const line = lines.findIndex(text => text.includes(on));
    return { line, character: lines[line].indexOf(word, lines[line].indexOf(on)) + 1 };
}

suite('A closed file changed on disk is read again by the next lookup (#937)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let progPath: string;
    let stamp = Date.now() / 1000 + 60;

    const realNow = Date.now;
    let later = 0;

    /** Rewrites the PROGRAM on disk and moves its date on. No event, nothing cleared; the
     *  clock moves past the while the cache trusts a date it has looked at. */
    const rewriteProgram = (change: (lines: string[]) => string[]) => {
        fs.writeFileSync(progPath, change([...SOURCES['prog.clw']]).join('\r\n'));
        stamp += 60;
        fs.utimesSync(progPath, stamp, stamp);
        later += 60_000;
    };

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        progPath = path.join(path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//, ''))), 'prog.clw');
        later = 0;
        Date.now = () => realNow() + later;
    });
    teardown(async () => { Date.now = realNow; await fx.dispose(); });

    test('hover on a global variable shows the type now on disk', async () => {
        const provider = new HoverProvider();
        assert.ok(card(await provider.provideHover(doc, positionOf('GlobalCount = 1', 'GlobalCount'))).includes('GlobalCount  LONG'));
        rewriteProgram(lines => lines.map(l => l === 'GlobalCount  LONG' ? 'GlobalCount  SHORT' : l));
        const after = card(await provider.provideHover(doc, positionOf('GlobalCount = 1', 'GlobalCount')));
        assert.ok(after.includes('GlobalCount  SHORT'), after);
    });

    // A provider keeps the answer it gave for a word until a watched-file event moves the
    // cross-file epoch; that memo is the provider's, not a loader's. The second ask is of a new
    // provider, so what is seen is the read of the file.
    test('Go to Definition on a global variable goes to the line it is on now', async () => {
        assert.strictEqual(targets(await new DefinitionProvider().provideDefinition(doc, positionOf('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:9');
        rewriteProgram(lines => ['  PROGRAM', 'Earlier      LONG', ...lines.slice(1)]);
        assert.strictEqual(targets(await new DefinitionProvider().provideDefinition(doc, positionOf('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:10');
    });

    test('Go to Definition on a procedure of the MAP goes to the line it is on now', async () => {
        const provider = new DefinitionProvider();
        assert.strictEqual(targets(await provider.provideDefinition(doc, positionOf('Second(1)', 'Second'))), 'prog.clw:6');
        rewriteProgram(lines => ['  PROGRAM', 'Earlier      LONG', ...lines.slice(1)]);
        assert.strictEqual(targets(await provider.provideDefinition(doc, positionOf('Second(1)', 'Second'))), 'prog.clw:7');
    });

    test('hover on a field of a global GROUP shows the type now on disk', async () => {
        const provider = new HoverProvider();
        assert.ok(card(await provider.provideHover(doc, positionOf('Totals.Amount', 'Amount'))).includes('Amount         LONG'));
        rewriteProgram(lines => lines.map(l => l === 'Amount         LONG' ? 'Amount         SHORT' : l));
        const after = card(await provider.provideHover(doc, positionOf('Totals.Amount', 'Amount')));
        assert.ok(after.includes('Amount         SHORT'), after);
    });

    test('a file open in the editor is answered from the editor, not from disk', async () => {
        const buffer = SOURCES['prog.clw'].map(l => l === 'GlobalCount  LONG' ? 'GlobalCount  BYTE' : l).join('\r\n');
        const progDoc = TextDocument.create(`file:///${progPath.replace(/\\/g, '/')}`, 'clarion', 3, buffer);
        const editorTokens = cache().getTokens(progDoc);
        const hover = card(await new HoverProvider().provideHover(doc, positionOf('GlobalCount = 1', 'GlobalCount')));
        assert.ok(hover.includes('GlobalCount  BYTE'), hover);
        await new DefinitionProvider().provideDefinition(doc, positionOf('Second(1)', 'Second'));
        await new HoverProvider().provideHover(doc, positionOf('Totals.Amount', 'Amount'));
        assert.strictEqual(cache().getTokensByUri(progDoc.uri), editorTokens, 'the editor\'s tokens are still the ones held');
        assert.strictEqual(cache().getDocumentText(progDoc.uri), buffer);
    });
});
