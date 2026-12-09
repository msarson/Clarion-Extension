/**
 * #969 - a PRE whose name is also a word the tokenizer knows.
 *
 * `BOX:Width` names the field Width of `Box GROUP,PRE(BOX)`, exactly as `REC:Qty` names a field
 * of `GROUP,PRE(REC)`. But BOX is also a window control, so the tokenizer hands the use over as
 * three tokens (`BOX` `:` `Width`) instead of one, and References and Rename never rejoined
 * them: they listed the declaration and `Box.Inner.Width` and missed `BOX:Width`. Go to
 * Definition and hover were right. The same split happens for a prefix that is a keyword (KEY),
 * an execution marker (DATA), a property (COLOR) or a directive (INCLUDE); an attribute (MSG,
 * NAME) was already rejoined.
 *
 * Every line of SOURCE builds without a warning on Clarion 10 (10.0.12567) and on the Clarion
 * 12 beta (12.0.14204) with the TOPSPEED driver.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const SOURCE = [
    '  PROGRAM',                                           // 0
    "  PRAGMA('link(ClaTPS.lib)')",                        // 1
    '  MAP',                                               // 2
    '  END',                                               // 3
    'Box     GROUP,PRE(BOX)',                              // 4  BOX: a window control
    'Inner     GROUP',                                     // 5
    'Width       LONG',                                    // 6
    '          END',                                       // 7
    '        END',                                         // 8
    'Kg      GROUP,PRE(KEY)',                              // 9  KEY: a keyword
    'Fk        LONG',                                      // 10
    '        END',                                         // 11
    'Dg      GROUP,PRE(DATA)',                             // 12 DATA: an execution marker
    'Fd        LONG',                                      // 13
    '        END',                                         // 14
    'Cg      GROUP,PRE(COLOR)',                            // 15 COLOR: a property
    'Fc        LONG',                                      // 16
    '        END',                                         // 17
    'Ig      GROUP,PRE(INCLUDE)',                          // 18 INCLUDE: a directive
    'Fi        LONG',                                      // 19
    '        END',                                         // 20
    'Mg      GROUP,PRE(MSG)',                              // 21 MSG: an attribute
    'Fm        LONG',                                      // 22
    '        END',                                         // 23
    'Ng      GROUP,PRE(NAME)',                             // 24 NAME: an attribute
    'Fn        LONG',                                      // 25
    '        END',                                         // 26
    'Out     GROUP,PRE(OUT)',                              // 27
    'Mid       GROUP',                                     // 28
    'Low         GROUP',                                   // 29
    'Deep          LONG',                                  // 30
    '            END',                                     // 31
    '          END',                                       // 32
    '        END',                                         // 33
    "Pers    FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE",     // 34
    'Record    RECORD',                                    // 35
    'Sub         GROUP',                                   // 36
    'Tall          LONG',                                  // 37
    '            END',                                     // 38
    '          END',                                       // 39
    '        END',                                         // 40
    'Color:Plum EQUATE(1)',                                // 41 a label whose first part is a property
    "Win     WINDOW('w'),AT(0,0,100,100)",                 // 42
    "          BUTTON('b'),AT(1,1,10,10),USE(?Box:Width)", // 43 a field equate
    '        END',                                         // 44
    '  CODE',                                              // 45
    '  Box.Inner.Width = 1',                               // 46
    '  BOX:Width = 2',                                     // 47
    '  KEY:Fk = Color:Plum',                               // 48
    '  DATA:Fd = 4',                                       // 49
    '  COLOR:Fc = 5',                                      // 50
    '  INCLUDE:Fi = 6',                                    // 51
    '  MSG:Fm = 7',                                        // 52
    '  NAME:Fn = 8',                                       // 53
    '  OUT:Deep = 9',                                      // 54
    '  Out.Mid.Low.Deep = 10',                             // 55
    '  PER:Tall = 11',                                     // 56
    '  Pers.Sub.Tall = 12',                                // 57
    '  OPEN(Win)',                                         // 58
    '  ?Box:Width{PROP:Width} = 20',                       // 59
];

interface Answers { f12: number[]; hover: number[] | null; refs: string[]; rename: string[] | string }

const byPlace = (a: string, b: string) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);

suite('#969 - a PRE named like a window control, keyword, marker, property or directive', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'p.clw': SOURCE });
        doc = fx.open('p.clw');
    });
    suiteTeardown(async () => {
        try {
            await fx.dispose();
        } finally {
            setServerInitialized(false);
        }
    });

    /** The answers with the cursor one character into the `nth` (from 0) `word` on `line`. */
    function ask(line: number, word: string, nth = 0): Promise<Answers> {
        const key = `${line}|${word}|${nth}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                let at = -1;
                for (let k = 0; k <= nth; k++) at = SOURCE[line].indexOf(word, at + 1);
                assert.ok(at >= 0, `no "${word}" #${nth} on line ${line}`);
                const position = { line, character: at + 1 };
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const hover = await new HoverProvider().provideHover(doc, position);
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                let rename: Answers['rename'];
                try {
                    const edit = await new RenameProvider().provideRename(doc, position, 'Renamed');
                    const edits = [
                        ...Object.values(edit?.changes ?? {}).flat(),
                        ...((edit?.documentChanges ?? []) as any[]).flatMap(c => c.edits ?? []),
                    ] as Array<{ range: { start: { line: number; character: number } } }>;
                    rename = edits.map(e => `${e.range.start.line}:${e.range.start.character}`).sort(byPlace);
                } catch (e) {
                    rename = `refused: ${(e as Error).message}`;
                }
                return {
                    f12: definitionLocations(def).map(l => l.line),
                    hover: hover ? hoverLocations(hover).map(l => l.line) : null,
                    refs: (refs ?? []).map(l => `${l.range.start.line}:${l.range.start.character}`).sort(byPlace),
                    rename,
                };
            })();
            memo.set(key, pending);
        }
        return pending;
    }

    /**
     * Each field: its declaration line, the word, and every place References lists, the
     * declaration first. Asked from the declaration and from every use.
     */
    const FIELDS: Array<{ name: string; word: string; decl: number; uses: string[] }> = [
        { name: 'BOX:Width, a nested field (the issue)', word: 'Width', decl: 6, uses: ['6:0', '46:12', '47:6'] },
        { name: 'KEY:Fk', word: 'Fk', decl: 10, uses: ['10:0', '48:6'] },
        { name: 'DATA:Fd', word: 'Fd', decl: 13, uses: ['13:0', '49:7'] },
        { name: 'COLOR:Fc', word: 'Fc', decl: 16, uses: ['16:0', '50:8'] },
        { name: 'INCLUDE:Fi', word: 'Fi', decl: 19, uses: ['19:0', '51:10'] },
        { name: 'MSG:Fm (already rejoined)', word: 'Fm', decl: 22, uses: ['22:0', '52:6'] },
        { name: 'NAME:Fn (already rejoined)', word: 'Fn', decl: 25, uses: ['25:0', '53:7'] },
        { name: 'OUT:Deep, two unprefixed levels down', word: 'Deep', decl: 30, uses: ['30:0', '54:6', '55:14'] },
        { name: "PER:Tall, in an unprefixed GROUP of a FILE's RECORD", word: 'Tall', decl: 37, uses: ['37:0', '56:6', '57:11'] },
    ];

    for (const f of FIELDS) {
        for (const place of f.uses) {
            const line = parseInt(place, 10);
            const from = line === f.decl ? 'the declaration' : `line ${line}`;
            test(`${f.name}: References and Rename from ${from} list every use`, async () => {
                const a = await ask(line, f.word);
                assert.deepStrictEqual(a.refs, f.uses);
                assert.deepStrictEqual(a.rename, f.uses);
            });
            if (line !== f.decl) {
                test(`${f.name}: Go to Definition and hover from line ${line} reach the declaration`, async () => {
                    const a = await ask(line, f.word);
                    assert.deepStrictEqual(a.f12, [f.decl]);
                    assert.deepStrictEqual(a.hover, [f.decl]);
                });
            }
        }
    }

    // Names that already carry a colon-joined prefix and must not change.
    test('an EQUATE label Color:Plum: References from its use lists the label and the use', async () => {
        const a = await ask(48, 'Plum');
        assert.deepStrictEqual(a.f12, [41]);
        assert.deepStrictEqual(a.hover, [41]);
        assert.deepStrictEqual(a.refs, ['41:0', '48:11']);
    });
    test('an EQUATE label Color:Plum: References from the label lists the label and the use', async () => {
        const a = await ask(41, 'Plum');
        assert.deepStrictEqual(a.refs, ['41:0', '48:11']);
    });
    test('the field equate ?Box:Width is its own symbol, not the field BOX:Width', async () => {
        for (const [line, nth] of [[43, 0], [59, 0]] as const) {
            const a = await ask(line, 'Width', nth);
            assert.deepStrictEqual(a.f12, [43], `F12 from line ${line}`);
            assert.deepStrictEqual(a.hover, [43], `hover from line ${line}`);
            assert.deepStrictEqual(a.refs, ['43:41', '59:3'], `references from line ${line}`);
            assert.deepStrictEqual(a.rename, ['43:41', '59:3'], `rename from line ${line}`);
        }
    });
    test('PROP:Width inside {...} names no field', async () => {
        const a = await ask(59, 'Width', 1);
        assert.deepStrictEqual(a.f12, []);
        assert.strictEqual(a.hover, null);
        assert.deepStrictEqual(a.refs, []);
        assert.deepStrictEqual(a.rename, []);
    });
});
