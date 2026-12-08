import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — a lookup into a closed file needs the file's text for the document it hands on. The
 * closed-file cache keeps the text it tokenized, so a lookup into a file that has not changed
 * costs a look at its date and no read; a changed file is read once; a file the editor has open
 * is never read from disk.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        "  INCLUDE('shapes.inc'),ONCE",
        '  MAP',
        "    INCLUDE('protos.inc')",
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
        "Customers    FILE,DRIVER('TOPSPEED'),PRE(CUS)",
        'Record         RECORD',
        'Name             STRING(20)',
        '               END',
        '             END',
        '  CODE',
        '  First()',
    ],
    'protos.inc': ["    MODULE('helper.clw')", 'Helper PROCEDURE(LONG pValue),LONG', '    END'],
    'shapes.inc': ['Square       CLASS,TYPE', 'Side           LONG', 'Grow           PROCEDURE(LONG pBy)', '             END'],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        'Box  Square',
        'Got  LONG',
        '  CODE',
        '  GlobalCount = 1',
        "  CUS:Name = 'x'",
        '  Got = Second(1)',
        '  Got = Helper(2)',
        '  Box.Grow(3)',
        '  Totals.Amount = 4',
    ],
    'modtwo.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'Second PROCEDURE(LONG pValue)', '  CODE', '  RETURN pValue'],
    'helper.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'Helper PROCEDURE(LONG pValue)', '  CODE', '  RETURN pValue'],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw', 'helper.clw'] };
const ASKS: Array<[string, string]> = [
    ['GlobalCount = 1', 'GlobalCount'], ['CUS:Name', 'Name'], ['Second(1)', 'Second'], ['Helper(2)', 'Helper'],
    ['Box.Grow(3)', 'Grow'], ['Totals.Amount', 'Amount'], ['First PROCEDURE()', 'First'], ['Box  Square', 'Square'],
];
function positionOf(on: string, word: string) {
    const lines = SOURCES['modone.clw'];
    const line = lines.findIndex(text => text.includes(on));
    return { line, character: lines[line].indexOf(word, lines[line].indexOf(on)) + 1 };
}

suite('Reads of a closed file\'s text by hover and navigation (#937)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let root: string;
    let hover: HoverProvider;
    // The module object itself: the imported namespace is a read-only view of it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodeFs: any = require('fs');
    const reads: string[] = [];
    const readFileSync = fs.readFileSync;
    const readFile = fs.promises.readFile;
    // The cache trusts a date it has looked at for a short while (ClosedFileFreshness937): a
    // test that changes a file with no event moves the clock past it.
    const realNow = Date.now;
    let clockAhead = 0;
    const note = (file: unknown) => {
        if (typeof file !== 'string' || !root || !path.normalize(file).toLowerCase().startsWith(root.toLowerCase())) return;
        reads.push(path.basename(file).toLowerCase());
    };

    /** Every ask through hover, Go to Definition and Go to Implementation. A provider keeps
     *  its own answers by word, so the two navigation providers are new each time. */
    const lookEverywhere = async () => {
        for (const [on, word] of ASKS) {
            await hover.provideHover(doc, positionOf(on, word));
            await new DefinitionProvider().provideDefinition(doc, positionOf(on, word));
            await new ImplementationProvider().provideImplementation(doc, positionOf(on, word));
        }
    };

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//, '')).replace(/\//g, path.sep));
        hover = new HoverProvider();
        nodeFs.readFileSync = function (file: unknown, ...rest: unknown[]) { note(file); return (readFileSync as any).call(nodeFs, file, ...rest); };
        nodeFs.promises.readFile = function (file: unknown, ...rest: unknown[]) { note(file); return (readFile as any).call(nodeFs.promises, file, ...rest); };
        reads.length = 0;
        clockAhead = 0;
        Date.now = () => realNow() + clockAhead;
    });
    teardown(async () => {
        Date.now = realNow;
        nodeFs.readFileSync = readFileSync;
        nodeFs.promises.readFile = readFile;
        await fx.dispose();
    });

    test('the first lookups read each closed file', async () => {
        await lookEverywhere();
        for (const file of ['prog.clw', 'protos.inc', 'shapes.inc', 'modtwo.clw', 'helper.clw']) {
            assert.ok(reads.includes(file), `${file} was read`);
        }
    });

    test('lookups into files that have not changed read none of them again', async () => {
        await lookEverywhere();
        reads.length = 0;
        await lookEverywhere();
        assert.deepStrictEqual(reads, []);
    });

    test('a file whose date has moved is read once more, and only that file', async () => {
        await lookEverywhere();
        const progPath = path.join(root, 'prog.clw');
        fs.writeFileSync(progPath, SOURCES['prog.clw'].map(l => l === 'GlobalCount  LONG' ? 'GlobalCount  SHORT' : l).join('\r\n'));
        const later = Date.now() / 1000 + 120;
        fs.utimesSync(progPath, later, later);
        clockAhead += 60_000;
        reads.length = 0;
        const card = await new DefinitionProvider().provideDefinition(doc, positionOf('Second(1)', 'Second'));
        assert.ok(card, 'the procedure is still found');
        assert.deepStrictEqual(reads, ['prog.clw']);
    });

    test('the cache counts its hits, its misses, its reloads and the files it read', async () => {
        const cache = TokenCache.getInstance();
        cache.resetClosedFileStats();
        await lookEverywhere();
        const first = cache.closedFileStats();
        assert.ok(first.misses >= 5, `a miss for each closed file, got ${first.misses}`);
        assert.ok(first.textReads >= first.misses, 'each miss read a file');
        assert.strictEqual(first.dateReloads, 0);
        assert.strictEqual(first.evictions, 0);
        assert.ok(first.entriesWithText >= 5 && first.entriesWithText <= first.entries);

        await lookEverywhere();
        const second = cache.closedFileStats();
        assert.ok(second.hits > first.hits, 'the second round is answered from the cache');
        assert.strictEqual(second.misses, first.misses);
        assert.strictEqual(second.textReads, first.textReads, 'and reads no file');

        const progPath = path.join(root, 'prog.clw');
        const later = Date.now() / 1000 + 120;
        fs.utimesSync(progPath, later, later);
        clockAhead += 60_000;
        await new DefinitionProvider().provideDefinition(doc, positionOf('Second(1)', 'Second'));
        const third = cache.closedFileStats();
        assert.strictEqual(third.dateReloads, 1);
        assert.strictEqual(third.textReads, second.textReads + 1);
        assert.strictEqual(third.misses, second.misses);
    });

    // The document of a file the editor has open. A reader of a card's lines (a signature, a
    // comment above a declaration) reads the saved file whether or not it is open, as it did
    // before: that is not this call.
    test('the document of a file the editor has open is the editor\'s text, and the file is not read', () => {
        const cache = TokenCache.getInstance();
        const progUri = `file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`;
        const buffer = SOURCES['prog.clw'].map(l => l === 'GlobalCount  LONG' ? 'GlobalCount  BYTE' : l).join('\r\n');
        const open = cache.getTokens(TextDocument.create(progUri, 'clarion', 2, buffer));
        cache.resetClosedFileStats();
        reads.length = 0;

        const first = cache.closedFileDocumentFor(progUri);
        const second = cache.closedFileDocumentFor(progUri);
        assert.strictEqual(first?.getText(), buffer);
        assert.strictEqual(second?.getText(), buffer);
        assert.strictEqual(cache.getTokens(first!), open, 'its tokens are the editor\'s');
        assert.deepStrictEqual(reads, []);
        assert.strictEqual(cache.closedFileStats().textReads, 0);
    });

    test('the document of a closed file is read once, and a reader of its lines is given that text', () => {
        const cache = TokenCache.getInstance();
        const helperPath = path.join(root, 'helper.clw');
        const helperUri = `file:///${helperPath.replace(/\\/g, '/')}`;
        cache.clearTokens(helperUri);
        reads.length = 0;

        const document = cache.closedFileDocumentFor(helperUri);
        assert.strictEqual(document?.getText(), fs.readFileSync(helperPath, 'utf8'));
        reads.length = 0;
        assert.strictEqual(cache.closedFileDocumentFor(helperUri), document, 'the same document while the file holds');
        assert.strictEqual(cache.diskText(helperPath), document!.getText());
        assert.deepStrictEqual(reads, []);

        assert.strictEqual(cache.closedFileDocumentFor(`file:///${path.join(root, 'nothere.clw').replace(/\\/g, '/')}`), null);
        assert.throws(() => cache.diskText(path.join(root, 'nothere.clw')));
    });

    test('tokens read without their structure keep no text', () => {
        const cache = TokenCache.getInstance();
        const helperPath = path.join(root, 'helper.clw');
        const helperUri = `file:///${helperPath.replace(/\\/g, '/')}`;
        cache.clearAllTokens();
        cache.resetClosedFileStats();
        assert.ok(cache.getTokensForClosedFile(helperUri).length > 0);
        assert.ok(cache.getTokensForNameSearch(`file:///${path.join(root, 'modtwo.clw').replace(/\\/g, '/')}`, 'Second').tokens.length > 0);
        assert.strictEqual(cache.closedFileStats().entriesWithText, 0);
        reads.length = 0;
        cache.diskText(helperPath);
        assert.deepStrictEqual(reads, ['helper.clw'], 'a reader of its lines reads the file');
    });
});
