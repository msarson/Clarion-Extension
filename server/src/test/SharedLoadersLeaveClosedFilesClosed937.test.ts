import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { setServerInitialized } from '../serverState';
import { serverSettings } from '../serverSettings';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — a hover, a Go to Definition or a Go to Implementation that reads a file the editor
 * does not have open reads it through the closed-file cache: the answer is what it was, and
 * the file is not left in the open-document map (the one getAllCachedUris lists, which is
 * never checked against the file's date and never bounded).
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
    'protos.inc': [
        "    MODULE('helper.clw')",
        'Helper PROCEDURE(LONG pValue),LONG',
        '    END',
    ],
    'shapes.inc': [
        'IShape       INTERFACE',
        'Area           PROCEDURE(),LONG',
        '             END',
        'Square       CLASS,IMPLEMENTS(IShape),TYPE',
        'Side           LONG',
        'Grow           PROCEDURE(LONG pBy)',
        '             END',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        'Box  Square',
        'Got  LONG',
        'Round  CLASS,IMPLEMENTS(IShape)',
        '       END',
        '  CODE',
        '  GlobalCount = 1',
        "  CUS:Name = 'x'",
        '  Got = Second(1)',
        '  Got = Helper(2)',
        '  Box.Grow(3)',
        '  Totals.Amount = 4',
        '  Got = Box.Side',
    ],
    'modtwo.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Second PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
    ],
    'helper.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Helper PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw', 'helper.clw'] };

const cache = () => TokenCache.getInstance();
const openMap = () => cache().getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()).sort();
/** A card with its links cut down to the file name, the folder being a temporary one. */
const card = (hover: unknown): string | null => {
    const contents = (hover as { contents?: { value?: string } } | null)?.contents;
    return contents?.value === undefined ? null : contents.value.replace(/\(file:\/\/\/[^)]*\/([^/)]+)\)/g, '($1)');
};
const targets = (found: unknown): string => {
    const list = Array.isArray(found) ? found : found ? [found] : [];
    return list.map((l: any) => `${path.basename(decodeURIComponent(l.uri ?? l.targetUri)).toLowerCase()}:${(l.range ?? l.targetSelectionRange).start.line}`).join(', ');
};

interface Ask { on: string; word: string; hover: string | null; definition: string; implementation?: string }
/** The answers are the ones given before the change. */
const ASKS: Ask[] = [
    { on: 'GlobalCount = 1', word: 'GlobalCount', hover: '**GlobalCount** — `LONG`\n\n🌍 Global variable\n\n```clarion\nGlobalCount  LONG\n```\n[prog.clw:12](prog.clw#L12)', definition: 'prog.clw:11' },
    { on: 'CUS:Name', word: 'Name', hover: '**Name** — `STRING`\n\n🔷 `Customers` field\n\n```clarion\nName             STRING(20)\n```\n[prog.clw:18](prog.clw#L18)', definition: 'prog.clw:17' },
    { on: 'Second(1)', word: 'Second', hover: '**Second** 🌍 Global Procedure\n\n```clarion\nSecond PROCEDURE(LONG pValue),LONG\n```\n[prog.clw:9](prog.clw#L9) → [modtwo.clw:4](modtwo.clw#L4)', definition: 'prog.clw:8', implementation: 'modtwo.clw:3' },
    { on: 'Helper(2)', word: 'Helper', hover: '**Helper** (Procedure)\n\n```clarion\nHelper PROCEDURE(LONG pValue),LONG\n```\n[protos.inc:2](protos.inc#L2) → [helper.clw:4](helper.clw#L4)', definition: 'protos.inc:1', implementation: 'helper.clw:3' },
    { on: 'Box.Grow(3)', word: 'Grow', hover: '**Grow** — Class Method · Square\n\n```clarion\nGrow           PROCEDURE(LONG pBy)\n```\n[shapes.inc:6](shapes.inc#L6)', definition: 'shapes.inc:5' },
    { on: 'Totals.Amount', word: 'Amount', hover: '**Totals.Amount** — `LONG`\n\n🌍 Field of global GROUP `Totals`\n\n```clarion\nAmount         LONG\n```\n[prog.clw:14](prog.clw#L14)', definition: 'prog.clw:13' },
    { on: 'Got = Box.Side', word: 'Side', hover: '**Side** — Class Property · Square\n\n```clarion\nSide           LONG\n```\n[shapes.inc:5](shapes.inc#L5)', definition: 'shapes.inc:4' },
    { on: 'First PROCEDURE()', word: 'First', hover: '**First** 🌍 Global Procedure\n\n```clarion\nFirst PROCEDURE()\n```\n[prog.clw:6](prog.clw#L6)', definition: 'prog.clw:5' },
    { on: 'Box  Square', word: 'Square', hover: '**Square** — `CLASS`\n\n🌍 Global CLASS structure\n\n```clarion\nSquare       CLASS,IMPLEMENTS(IShape),TYPE\n```\n[shapes.inc:4](shapes.inc#L4)', definition: 'shapes.inc:3' },
];

function positionOf(ask: { on: string; word: string }) {
    const lines = SOURCES['modone.clw'];
    const line = lines.findIndex(text => text.includes(ask.on));
    assert.ok(line >= 0, ask.on);
    return { line, character: lines[line].indexOf(ask.word, lines[line].indexOf(ask.on)) + 1 };
}

suite('A lookup into a closed file leaves it out of the open-document map (#937)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });
    teardown(async () => { await fx.dispose(); });

    for (const ask of ASKS) {
        test(`hover on ${ask.word}: the same card, nothing registered`, async () => {
            const hover = await new HoverProvider().provideHover(doc, positionOf(ask));
            assert.strictEqual(card(hover), ask.hover);
            assert.deepStrictEqual(openMap(), ['modone.clw']);
        });
        test(`Go to Definition on ${ask.word}: the same target, nothing registered`, async () => {
            const found = await new DefinitionProvider().provideDefinition(doc, positionOf(ask));
            assert.strictEqual(targets(found), ask.definition);
            assert.deepStrictEqual(openMap(), ['modone.clw']);
        });
        if (ask.implementation === undefined) continue;
        test(`Go to Implementation on ${ask.word}: the same target, nothing registered`, async () => {
            const found = await new ImplementationProvider().provideImplementation(doc, positionOf(ask));
            assert.strictEqual(targets(found), ask.implementation);
            assert.deepStrictEqual(openMap(), ['modone.clw']);
        });
    }

    test('a second hover is answered like the first, and still registers nothing', async () => {
        const provider = new HoverProvider();
        for (const ask of ASKS) {
            assert.strictEqual(card(await provider.provideHover(doc, positionOf(ask))), ask.hover, `first ${ask.word}`);
        }
        for (const ask of ASKS) {
            assert.strictEqual(card(await provider.provideHover(doc, positionOf(ask))), ask.hover, `second ${ask.word}`);
        }
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('a global variable looked up in the MEMBER parent: found, nothing registered', async () => {
        const found = await new CrossFileResolver(cache()).findGlobalVariableInMemberFile('GlobalCount', 'prog.clw', doc);
        assert.strictEqual(found?.line, 11);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('tokens loaded for a check from a file on disk: nothing registered', () => {
        const fsPath = decodeURIComponent(doc.uri.replace(/^file:\/\/\//, '')).replace(/modone\.clw$/, 'prog.clw');
        const loaded = CrossFileResolver.loadExternalFileTokens(cache(), undefined, fsPath);
        assert.ok(loaded && loaded.tokens.some(t => t.label === 'Second'));
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('tokens loaded for a check from an unsaved buffer are the buffer\'s, kept as the editor\'s', () => {
        const fsPath = decodeURIComponent(doc.uri.replace(/^file:\/\/\//, '')).replace(/modone\.clw$/, 'prog.clw');
        const buffer = SOURCES['prog.clw'].join('\r\n').replace('Second PROCEDURE', 'Third PROCEDURE');
        const loaded = CrossFileResolver.loadExternalFileTokens(cache(), undefined, fsPath, () => buffer);
        assert.ok(loaded && loaded.tokens.some(t => t.label === 'Third'));
        assert.ok(!loaded.tokens.some(t => t.label === 'Second'));
        assert.deepStrictEqual(openMap(), ['modone.clw', 'prog.clw']);
    });
});

/**
 * The interface named in IMPLEMENTS( ). Where the structure index knows the interface (a
 * solution with its redirection file) the card is the interface's own. Where nothing finds it,
 * the card is its name, followed by its file only if the editor has that file open: the file
 * was looked for in the open-document map, so the line used to appear after any lookup that
 * had left the file there.
 */
suite('The card for the interface named in IMPLEMENTS reads the same whatever was looked at (#937)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let savedRedirectionFile: string;
    const NAME_ONLY = '**INTERFACE** `IShape`';
    const INTERFACE_CARD = '```clarion\nIShape INTERFACE\n  Area\nEND\n```\n\n*Interface — defines a contract implemented by classes.*\n\n' +
        '**1 class implements this interface in this file:**\n- `Round` — [modone.clw:7](modone.clw#L7)';
    const onInterface = () => positionOf({ on: 'Round  CLASS', word: 'IShape' });
    const lookElsewhere = async () => {
        await new HoverProvider().provideHover(doc, positionOf({ on: 'Got = Box.Side', word: 'Side' }));
        await new DefinitionProvider().provideDefinition(doc, positionOf({ on: 'Box  Square', word: 'Square' }));
    };

    setup(() => {
        setServerInitialized(true);
        savedRedirectionFile = serverSettings.redirectionFile;
    });
    teardown(async () => {
        serverSettings.redirectionFile = savedRedirectionFile;
        await fx.dispose();
    });

    test('with the structure index: the interface\'s own card, before and after other lookups', async () => {
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        // The index is built on demand only where a redirection file is configured.
        serverSettings.redirectionFile = 'test.red';
        doc = fx.open('modone.clw');
        assert.strictEqual(card(await new HoverProvider().provideHover(doc, onInterface())), INTERFACE_CARD);
        await lookElsewhere();
        assert.strictEqual(card(await new HoverProvider().provideHover(doc, onInterface())), INTERFACE_CARD);
    });

    test('without it: the name alone, before and after other lookups', async () => {
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        doc = fx.open('modone.clw');
        assert.strictEqual(card(await new HoverProvider().provideHover(doc, onInterface())), NAME_ONLY);
        await lookElsewhere();
        assert.strictEqual(card(await new HoverProvider().provideHover(doc, onInterface())), NAME_ONLY);
    });

    test('without it: the file is named once the editor has it open', async () => {
        fx = await createReferencesFixture(SOURCES);
        doc = fx.open('modone.clw');
        assert.strictEqual(card(await new HoverProvider().provideHover(doc, onInterface())), NAME_ONLY);
        fx.open('shapes.inc');
        assert.strictEqual(card(await new HoverProvider().provideHover(doc, onInterface())), `${NAME_ONLY}\n\nshapes.inc`);
    });
});

