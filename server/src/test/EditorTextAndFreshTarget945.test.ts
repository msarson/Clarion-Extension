import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { setServerInitialized } from '../serverState';
import { bumpCrossFileEpoch } from '../utils/crossFileEpoch';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #945 — three readers that read the saved or an old copy of a file where the shared loaders
 * read the editor's text of an open file and the present text of a closed one (#937):
 *
 *  1. the lines of a hover card and the scans for a method's declaration and body read the
 *     saved file of a document that is open and edited;
 *  2. Go to Definition kept its answer for a word until a watched-file event;
 *  3. the VIEW field check read an open, edited MEMBER parent without the rule that an
 *     INCLUDE in a block that does not compile is not followed (#807).
 */
const cache = () => TokenCache.getInstance();
const card = (hover: unknown): string => (hover as { contents?: { value?: string } } | null)?.contents?.value ?? '';
const targets = (found: unknown): string => {
    const list = Array.isArray(found) ? found : found ? [found] : [];
    return list.map((l: any) => `${path.basename(decodeURIComponent(l.uri ?? l.targetUri)).toLowerCase()}:${(l.range ?? l.targetSelectionRange).start.line}`).join(', ');
};
/** The places a card links to, as `file:line` (0-based), in the order shown. */
const links = (hover: unknown): string[] => {
    const out: string[] = [];
    const re = /\]\((file:[^)#\s]+)#L(\d+)\)/g;
    const text = card(hover);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) out.push(`${path.basename(decodeURIComponent(m[1])).toLowerCase()}:${Number(m[2]) - 1}`);
    return out;
};
const fixtureDir = (doc: TextDocument) => path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//, '')));
const uriOf = (filePath: string) => `file:///${filePath.replace(/\\/g, '/')}`;
const positionIn = (lines: string[], on: string, word: string) => {
    const line = lines.findIndex(text => text.includes(on));
    assert.ok(line >= 0, `no line with "${on}"`);
    return { line, character: lines[line].indexOf(word, lines[line].indexOf(on)) + 1 };
};

// ─── 1. Card lines and method scans ────────────────────────────────────────────────────────

const CARD_SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('shapes.inc'),ONCE",             // 1
        '  MAP',                                    // 2
        "    MODULE('modone.clw')",                 // 3
        'First PROCEDURE()',                        // 4
        '    END',                                  // 5
        "    MODULE('modtwo.clw')",                 // 6
        'Second PROCEDURE(LONG pValue),LONG',       // 7
        '    END',                                  // 8
        '  END',                                    // 9
        'Box          Shape',                       // 10
        '  CODE',                                   // 11
        '  First()',                                // 12
    ],
    'shapes.inc': [
        "Shape      CLASS,TYPE,MODULE('shapes.clw'),LINK('shapes.clw')", // 0
        'Draw         PROCEDURE(LONG pSize)',       // 1
        'Draw         PROCEDURE(STRING pName)',     // 2
        '           END',                           // 3
    ],
    'shapes.clw': [
        "  MEMBER('prog.clw')",                     // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Shape.Draw PROCEDURE(LONG pSize)',         // 3
        '  CODE',                                   // 4
        'Shape.Draw PROCEDURE(STRING pName)',       // 5
        '  CODE',                                   // 6
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",                     // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'First PROCEDURE()',                        // 3
        'Got  LONG',                                // 4
        '  CODE',                                   // 5
        '  Got = Second(1)',                        // 6
        '  Box.Draw(Got)',                          // 7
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
const CARD_PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw', 'shapes.clw'] };

suite('A card and a method scan read an open, edited file as the editor holds it (#945)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let dir: string;

    /** Opens `file` in the editor with `lines` as its text. The file on disk keeps what was saved. */
    const edit = (file: string, lines: string[]): TextDocument => {
        const edited = TextDocument.create(uriOf(path.join(dir, file)), 'clarion', 2, lines.join('\r\n'));
        cache().getTokens(edited);
        return edited;
    };
    const at = (on: string, word: string) => positionIn(CARD_SOURCES['modone.clw'], on, word);

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(CARD_SOURCES, CARD_PROJECTS);
        doc = fx.open('modone.clw');
        dir = fixtureDir(doc);
    });
    teardown(async () => { await fx.dispose(); });

    test('the prototype on a procedure card is the line in the editor, not the saved line of that number', async () => {
        // A line added above the MAP, and the prototype given another parameter. Not saved.
        edit('prog.clw', ['  PROGRAM', 'Earlier      LONG', ...CARD_SOURCES['prog.clw'].slice(1)]
            .map(l => l === 'Second PROCEDURE(LONG pValue),LONG' ? 'Second PROCEDURE(LONG pValue, BYTE pMode=0),LONG' : l));
        const shown = card(await new HoverProvider().provideHover(doc, at('Second(1)', 'Second')));
        assert.ok(shown.includes('Second PROCEDURE(LONG pValue, BYTE pMode=0),LONG'), shown);
        assert.ok(shown.includes('#L9)'), shown);
    });

    test('the declaration on a method card is the line in the editor', async () => {
        // A comment line added above the class, and a comment on the declaration. Not saved.
        edit('shapes.inc', ['! shapes', ...CARD_SOURCES['shapes.inc']]
            .map(l => l === 'Draw         PROCEDURE(LONG pSize)' ? 'Draw         PROCEDURE(LONG pSize) ! as edited' : l));
        const hover = await new HoverProvider().provideHover(doc, at('Box.Draw', 'Draw'));
        assert.ok(card(hover).includes('PROCEDURE(LONG pSize) ! as edited'), card(hover));
        assert.strictEqual(links(hover)[0], 'shapes.inc:2', card(hover));
    });

    test('the body a method card links to is where the editor has it', async () => {
        // Two lines added above the bodies. Not saved: on disk the bodies are at 3 and 5.
        edit('shapes.clw', ["  MEMBER('prog.clw')", '! one', '! two', ...CARD_SOURCES['shapes.clw'].slice(1)]);
        const hover = await new HoverProvider().provideHover(doc, at('Box.Draw', 'Draw'));
        assert.ok(links(hover).includes('shapes.clw:5'), card(hover));
    });

    test('Go to Implementation on an overloaded method goes to the body where the editor has it', async () => {
        edit('shapes.clw', ["  MEMBER('prog.clw')", '! one', '! two', ...CARD_SOURCES['shapes.clw'].slice(1)]);
        assert.strictEqual(targets(await new ImplementationProvider().provideImplementation(doc, at('Box.Draw', 'Draw'))), 'shapes.clw:5');
    });

    test('a closed file is still read from disk', async () => {
        const shown = card(await new HoverProvider().provideHover(doc, at('Second(1)', 'Second')));
        assert.ok(shown.includes('Second PROCEDURE(LONG pValue),LONG'), shown);
        assert.strictEqual(targets(await new ImplementationProvider().provideImplementation(doc, at('Box.Draw', 'Draw'))), 'shapes.clw:3');
    });
});

// ─── 2. Go to Definition's memo ────────────────────────────────────────────────────────────

const MEMO_SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',                                // 0
        '  MAP',                                    // 1
        "    MODULE('modone.clw')",                 // 2
        'First PROCEDURE(LONG pStart)',             // 3
        '    END',                                  // 4
        '  END',                                    // 5
        'GlobalCount  LONG',                        // 6
        '  CODE',                                   // 7
        '  First(1)',                               // 8
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",                     // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        '! notes',                                  // 3
        'Totals GROUP,PRE(TOT)',                    // 4
        'Amount   LONG',                            // 5
        '       END',                               // 6
        'First PROCEDURE(LONG pStart)',             // 7
        'Got  LONG',                                // 8
        'Spare LONG',                               // 9
        '  CODE',                                   // 10
        '  GlobalCount = 1',                        // 11
        '  Got = pStart',                           // 12
        '  TOT:Amount = 3',                         // 13
    ],
};
const MEMO_PROJECTS = { App: ['prog.clw', 'modone.clw'] };

suite('Go to Definition gives the place a word is declared at now (#945)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let progPath: string;
    let stamp = Date.now() / 1000 + 60;
    const realNow = Date.now;
    let later = 0;

    const at = (on: string, word: string) => positionIn(MEMO_SOURCES['modone.clw'], on, word);
    const withEarlier = () => ['  PROGRAM', 'Earlier      LONG', ...MEMO_SOURCES['prog.clw'].slice(1)];
    /** How often `provider` has worked an answer out, as opposed to giving the one it kept. */
    const countWalks = (provider: DefinitionProvider) => {
        const inner = provider as unknown as { findSymbolDefinitionUncached: (...args: unknown[]) => Promise<unknown> };
        const walk = inner.findSymbolDefinitionUncached.bind(provider);
        const count = { walks: 0 };
        inner.findSymbolDefinitionUncached = (...args: unknown[]) => { count.walks++; return walk(...args); };
        return count;
    };

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(MEMO_SOURCES, MEMO_PROJECTS);
        doc = fx.open('modone.clw');
        progPath = path.join(fixtureDir(doc), 'prog.clw');
        later = 0;
        Date.now = () => realNow() + later;
    });
    teardown(async () => { Date.now = realNow; await fx.dispose(); });

    test('a global whose declaring file changed on disk, with no event: the same provider gives the new line', async () => {
        const provider = new DefinitionProvider();
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        fs.writeFileSync(progPath, withEarlier().join('\r\n'));
        stamp += 60;
        fs.utimesSync(progPath, stamp, stamp);
        later += 60_000; // past the while the closed-file cache trusts a date it has looked at
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:7');
    });

    test('a global whose declaring file is open and edited, not saved: the same provider gives the new line', async () => {
        const provider = new DefinitionProvider();
        const progUri = uriOf(progPath);
        cache().getTokens(TextDocument.create(progUri, 'clarion', 1, MEMO_SOURCES['prog.clw'].join('\r\n')));
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        cache().getTokens(TextDocument.create(progUri, 'clarion', 2, withEarlier().join('\r\n')));
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:7');
    });

    // A label of the file itself is found before the memo is asked; a prefixed field and a
    // parameter are not. In both edits the use stays on its line and the declaration does not.
    const editOwnFile = (change: (lines: string[]) => string[]): TextDocument => {
        const edited = TextDocument.create(doc.uri, 'clarion', 2, change([...MEMO_SOURCES['modone.clw']]).join('\r\n'));
        cache().getTokens(edited);
        return edited;
    };

    test('a prefixed field whose declaration moved by an edit in the file itself: the same provider gives the new line', async () => {
        const provider = new DefinitionProvider();
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('TOT:Amount = 3', 'Amount'))), 'modone.clw:5');
        // The comment line goes from above the GROUP to below it.
        const edited = editOwnFile(lines => [...lines.slice(0, 3), ...lines.slice(4, 7), lines[3], ...lines.slice(7)]);
        assert.strictEqual(targets(await provider.provideDefinition(edited, at('TOT:Amount = 3', 'Amount'))), 'modone.clw:4');
    });

    test('a parameter whose procedure moved by an edit in the file itself: the same provider gives the new line', async () => {
        const provider = new DefinitionProvider();
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('Got = pStart', 'pStart'))), 'modone.clw:7');
        // A line is added above the procedure and one of its data lines is removed.
        const edited = editOwnFile(lines => [...lines.slice(0, 7), '! more', ...lines.slice(7, 9), ...lines.slice(10)]);
        assert.strictEqual(targets(await provider.provideDefinition(edited, at('Got = pStart', 'pStart'))), 'modone.clw:8');
    });

    test('asked again with nothing changed, the answer is the one kept: no second walk', async () => {
        const provider = new DefinitionProvider();
        const count = countWalks(provider);
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        assert.strictEqual(count.walks, 1);
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        later += 60_000; // the file's date is looked at again, and holds
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        assert.strictEqual(count.walks, 1, 'the second and third asks were answered from the memo');
    });

    /** As countWalks, and `during` runs when a walk has its answer and has not yet handed it back. */
    const countWalksAnd = (provider: DefinitionProvider, during: () => void) => {
        const inner = provider as unknown as { findSymbolDefinitionUncached: (...args: unknown[]) => Promise<unknown> };
        const walk = inner.findSymbolDefinitionUncached.bind(provider);
        const count = { walks: 0 };
        inner.findSymbolDefinitionUncached = async (...args: unknown[]) => {
            count.walks++;
            const answer = await walk(...args);
            if (count.walks === 1) during();
            return answer;
        };
        return count;
    };

    // The editor's document is one object, changed in place by an edit. An answer worked out
    // from the text before the edit must not be kept as the answer for the version after it.
    test('an edit of the asking document that lands during the walk: the answer is not kept', async () => {
        const provider = new DefinitionProvider();
        const count = countWalksAnd(provider, () => {
            TextDocument.update(doc, [{ text: [...MEMO_SOURCES['modone.clw'], '  Got = 4'].join('\r\n') }], doc.version + 1);
            cache().getTokens(doc);
        });
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        assert.strictEqual(doc.version, 2, 'the edit landed');
        assert.strictEqual(targets(await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'))), 'prog.clw:6');
        assert.strictEqual(count.walks, 2, 'the second ask was worked out for the document as it is now');
        await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'));
        assert.strictEqual(count.walks, 2, 'and that answer is kept');
    });

    test('a watched-file event that lands during the walk: the answer is not kept', async () => {
        const provider = new DefinitionProvider();
        const count = countWalksAnd(provider, () => bumpCrossFileEpoch());
        await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'));
        await provider.provideDefinition(doc, at('GlobalCount = 1', 'GlobalCount'));
        assert.strictEqual(count.walks, 2);
    });
});

// ─── 3. The VIEW field check's open, edited parent ─────────────────────────────────────────

const VIEW_SOURCES: Sources = {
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
const VIEW_PROJECTS = { App: ['prog.clw', 'member.clw'] };

suite('The VIEW field check with the MEMBER parent open and edited (#945)', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    let progPath: string;

    /** The check, with the editor answering `buffer` for the parent (null: the parent is closed). */
    const check = async (buffer: string | null): Promise<string[]> => {
        const wanted = progPath.toLowerCase().replace(/\\/g, '/');
        const editor = (absPath: string) => (buffer !== null && absPath.toLowerCase().replace(/\\/g, '/') === wanted ? buffer : null);
        return (await DiagnosticProvider.validateViewProjectFields(cache().getTokens(doc), doc, editor))
            .map(d => `${d.range.start.line}:${d.message}`);
    };

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(VIEW_SOURCES, VIEW_PROJECTS);
        doc = fx.open('member.clw');
        progPath = path.join(fixtureDir(doc), 'prog.clw');
    });
    teardown(async () => { await fx.dispose(); });

    const NOT_A_FIELD = ["4:'CUS:Fax' is not a field on FILE 'Customers'."];

    test('the parent closed: the FILE is the one of the INCLUDE that compiles', async () => {
        assert.deepStrictEqual(await check(null), NOT_A_FIELD);
    });

    // An edit clears the parent's entry in the open-document map; until it is tokenized again
    // the check has the editor's text and no tokens for it.
    test('the parent open, edited, its entry cleared: the same diagnostics as closed', async () => {
        const buffer = [...VIEW_SOURCES['prog.clw'], '  First()'].join('\r\n');
        assert.strictEqual(cache().getTokensByUri(uriOf(progPath)), null, 'no entry is held for the parent');
        assert.deepStrictEqual(await check(buffer), NOT_A_FIELD);
    });
});

// The same check, where which INCLUDE compiles is decided by an EQUATE in a file beside the parent.
const SWITCHED_SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        "  INCLUDE('layout.inc')",
        "  COMPILE('***', WideLayout = 1)",
        "  INCLUDE('wide.inc')",
        '  ***',
        "  COMPILE('***', WideLayout = 0)",
        "  INCLUDE('narrow.inc')",
        '  ***',
        '  MAP',
        "    MODULE('member.clw')",
        'First PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
    ],
    'layout.inc': ['WideLayout  EQUATE(1)'],
    'wide.inc': VIEW_SOURCES['live.inc'],
    'narrow.inc': VIEW_SOURCES['dead.inc'],
    'member.clw': VIEW_SOURCES['member.clw'],
};

suite('The VIEW field check with an open, edited parent whose INCLUDEs a file beside it decides (#945)', () => {
    let fx: ReferencesFixture;
    let dir: string;
    let progPath: string;
    let version = 1;

    /** The check on the member as a document of a new version, so that its own answer is not the one kept. */
    const check = async (buffer: string): Promise<string[]> => {
        const member = TextDocument.create(uriOf(path.join(dir, 'member.clw')), 'clarion', ++version, SWITCHED_SOURCES['member.clw'].join('\r\n'));
        const wanted = progPath.toLowerCase().replace(/\\/g, '/');
        const editor = (absPath: string) => (absPath.toLowerCase().replace(/\\/g, '/') === wanted ? buffer : null);
        return (await DiagnosticProvider.validateViewProjectFields(cache().getTokens(member), member, editor))
            .map(d => `${d.range.start.line}:${d.message}`);
    };

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SWITCHED_SOURCES, { App: ['prog.clw', 'member.clw'] });
        dir = fixtureDir(fx.open('member.clw'));
        progPath = path.join(dir, 'prog.clw');
    });
    teardown(async () => { await fx.dispose(); });

    test('the file beside it changes on disk, the buffer does not: the parent is decided again', async () => {
        const buffer = [...SWITCHED_SOURCES['prog.clw'], '  First()'].join('\r\n');
        assert.deepStrictEqual(await check(buffer), ["4:'CUS:Fax' is not a field on FILE 'Customers'."], 'the wide layout compiles');
        assert.deepStrictEqual(await check(buffer), ["4:'CUS:Fax' is not a field on FILE 'Customers'."], 'asked again, the same');

        const layout = path.join(dir, 'layout.inc');
        fs.writeFileSync(layout, 'WideLayout  EQUATE(0)');
        const later = Date.now() / 1000 + 120;
        fs.utimesSync(layout, later, later);
        assert.strictEqual(cache().getTokensByUri(uriOf(progPath)), null, 'no entry is held for the parent');
        assert.deepStrictEqual(await check(buffer), [
            "3:'CUS:Phone' is not a field on FILE 'Customers'.",
            "4:'CUS:Fax' is not a field on FILE 'Customers'.",
        ], 'the narrow layout compiles now');
    });
});
