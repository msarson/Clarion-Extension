/**
 * #969 - a PRE whose name is also a word the tokenizer knows.
 *
 * `BOX:Width` names the field Width of `Box GROUP,PRE(BOX)`, exactly as `REC:Qty` names a field
 * of `GROUP,PRE(REC)`. But BOX is also a window control, so the tokenizer hands the use over as
 * three tokens (`BOX` `:` `Width`) instead of one, and References and Rename never rejoined
 * them: they listed the declaration and `Box.Inner.Width` and missed `BOX:Width`. Go to
 * Definition and hover were right. The same split happens for a prefix that is a keyword (KEY),
 * an execution marker (DATA), a property (COLOR) or a directive (INCLUDE); an attribute (MSG,
 * NAME) was already rejoined. A key component split the same way (`KEY(LINE:Depth)`) was taken
 * by hover for the declaration of the field.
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
import { ClarionTokenizer } from '../ClarionTokenizer';
import { ClarionDocumentSymbolProvider, ClarionDocumentSymbol } from '../providers/ClarionDocumentSymbolProvider';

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
    "Crate   FILE,DRIVER('TOPSPEED'),PRE(LINE),CREATE",    // 41 LINE: a window control, like BOX
    'Key1      KEY(LINE:Depth)',                           // 42 a key component (it must be of its own FILE)
    'Record    RECORD',                                    // 43
    'Lid         GROUP',                                   // 44
    'Depth         LONG',                                  // 45
    '            END',                                     // 46
    '          END',                                       // 47
    '        END',                                         // 48
    'Color:Plum EQUATE(1)',                                // 49 a label whose first part is a property
    "Win     WINDOW('w'),AT(0,0,100,100)",                 // 50
    "          BUTTON('b'),AT(1,1,10,10),USE(?Box:Width)", // 51 a field equate
    '        END',                                         // 52
    '  CODE',                                              // 53
    '  Box.Inner.Width = 1',                               // 54
    '  BOX:Width = 2',                                     // 55
    '  KEY:Fk = Color:Plum',                               // 56
    '  DATA:Fd = 4',                                       // 57
    '  COLOR:Fc = 5',                                      // 58
    '  INCLUDE:Fi = 6',                                    // 59
    '  MSG:Fm = 7',                                        // 60
    '  NAME:Fn = 8',                                       // 61
    '  OUT:Deep = 9',                                      // 62
    '  Out.Mid.Low.Deep = 10',                             // 63
    '  PER:Tall = 11',                                     // 64
    '  Pers.Sub.Tall = 12',                                // 65
    '  OPEN(Win)',                                         // 66
    '  ?Box:Width{PROP:Width} = 20',                       // 67
    '  LINE:Depth = 13',                                   // 68
    '  KEY:Fk = COLOR:Red',                                // 69 the built-in equate COLOR:Red
];

interface Answers { f12: number[]; hover: number[] | null; card: string; refs: string[]; rename: string[] | string }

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
                    card: hover ? JSON.stringify(hover.contents) : '',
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
        { name: 'BOX:Width, a nested field (the issue)', word: 'Width', decl: 6, uses: ['6:0', '54:12', '55:6'] },
        { name: 'KEY:Fk', word: 'Fk', decl: 10, uses: ['10:0', '56:6', '69:6'] },
        { name: 'DATA:Fd', word: 'Fd', decl: 13, uses: ['13:0', '57:7'] },
        { name: 'COLOR:Fc', word: 'Fc', decl: 16, uses: ['16:0', '58:8'] },
        { name: 'INCLUDE:Fi', word: 'Fi', decl: 19, uses: ['19:0', '59:10'] },
        { name: 'MSG:Fm (already rejoined)', word: 'Fm', decl: 22, uses: ['22:0', '60:6'] },
        { name: 'NAME:Fn (already rejoined)', word: 'Fn', decl: 25, uses: ['25:0', '61:7'] },
        { name: 'OUT:Deep, two unprefixed levels down', word: 'Deep', decl: 30, uses: ['30:0', '62:6', '63:14'] },
        { name: "PER:Tall, in an unprefixed GROUP of a FILE's RECORD", word: 'Tall', decl: 37, uses: ['37:0', '64:6', '65:11'] },
        { name: 'LINE:Depth, also a KEY component', word: 'Depth', decl: 45, uses: ['42:19', '45:0', '68:7'] },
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

    // A key component split the same way (`KEY(LINE:Depth)` as `LINE` `:` `Depth`) left a bare
    // Depth inside the FILE that was stamped as one of its fields, so hover took the KEY line for
    // the declaration of Depth, with no type. It is a use, and the declaration is line 45.
    test('LINE:Depth, also a KEY component: hover from the KEY, the declaration and the use shows the field', async () => {
        for (const line of [42, 45, 68]) {
            const a = await ask(line, 'Depth');
            assert.deepStrictEqual(a.hover, [45], `hover from line ${line}`);
            assert.ok(a.card.includes('LONG'), `card from line ${line} names the type: ${a.card}`);
            assert.ok(!a.card.includes('KEY('), `card from line ${line} shows the field, not the KEY: ${a.card}`);
        }
    });

    // A use of the EQUATE label Color:Plum split as `Color` `:` `Plum` (COLOR is a property) and
    // was missed: References and Rename listed only the label.
    test('the EQUATE label Color:Plum: every feature from its use reaches the label, and References and Rename list the use', async () => {
        const a = await ask(56, 'Plum');
        assert.deepStrictEqual(a.f12, [49]);
        assert.deepStrictEqual(a.hover, [49]);
        assert.deepStrictEqual(a.refs, ['49:0', '56:11']);
        assert.deepStrictEqual(a.rename, ['49:0', '56:11']);
    });
    test('the EQUATE label Color:Plum: References and Rename from the label list the use', async () => {
        const a = await ask(49, 'Plum');
        assert.deepStrictEqual(a.refs, ['49:0', '56:11']);
        assert.deepStrictEqual(a.rename, ['49:0', '56:11']);
    });

    // Names that must keep their answers.
    test('the field equate ?Box:Width is its own symbol, not the field BOX:Width', async () => {
        for (const [line, nth] of [[51, 0], [67, 0]] as const) {
            const a = await ask(line, 'Width', nth);
            assert.deepStrictEqual(a.f12, [51], `F12 from line ${line}`);
            assert.deepStrictEqual(a.hover, [51], `hover from line ${line}`);
            assert.deepStrictEqual(a.refs, ['51:41', '67:3'], `references from line ${line}`);
            assert.deepStrictEqual(a.rename, ['51:41', '67:3'], `rename from line ${line}`);
        }
    });
    test('PROP:Width inside {...} names no field', async () => {
        const a = await ask(67, 'Width', 1);
        assert.deepStrictEqual(a.f12, []);
        assert.strictEqual(a.hover, null);
        assert.deepStrictEqual(a.refs, []);
        assert.deepStrictEqual(a.rename, []);
    });
    // COLOR:Red is a built-in equate, and Cg's PRE is COLOR too. Cg declares no Red, so since
    // #972 the word is no field of Cg and Go to Definition no longer goes to Cg's line (the
    // program builds, and COLOR:Red is the built-in 255: Clarion 10 and 12). This fixture has no
    // equates.clw, so nothing answers; with one, F12 and hover reach it (UnknownPrefixField972).
    test('the built-in COLOR:Red is not taken for a field of Cg', async () => {
        const a = await ask(69, 'Red');
        assert.deepStrictEqual(a.f12, []);
        assert.strictEqual(a.hover, null);
        assert.deepStrictEqual(a.refs, []);
        assert.deepStrictEqual(a.rename, []);
    });

    test('the outline is the same as before', () => {
        const flat = (symbols: ClarionDocumentSymbol[], depth = 0, out: string[] = []): string[] => {
            for (const s of symbols) {
                out.push(`${'.'.repeat(depth)}${s.name}|${s.detail ?? ''}|${s.kind}|${s.range.start.line}`);
                if (s.children) flat(s.children as ClarionDocumentSymbol[], depth + 1, out);
            }
            return out;
        };
        const tokens = new ClarionTokenizer(SOURCE.join('\r\n')).tokenize();
        assert.deepStrictEqual(flat(new ClarionDocumentSymbolProvider().provideDocumentSymbols(tokens, 'test://p.clw')), [
            'MAP||3|2',
            'GROUP (Box),PRE(BOX)||23|4', '.BOX||19|4', '.GROUP (Inner)||23|5', '..Width LONG||13|6',
            'GROUP (Kg),PRE(KEY)||23|9', '.Fk LONG||13|10',
            'GROUP (Dg),PRE(DATA)||23|12', '.Fd LONG||13|13',
            'GROUP (Cg),PRE(COLOR)||23|15', '.Fc LONG||13|16',
            'GROUP (Ig),PRE(INCLUDE)||23|18', '.Fi LONG||13|19',
            'GROUP (Mg),PRE(MSG)||23|21', '.Fm LONG||13|22',
            'GROUP (Ng),PRE(NAME)||23|24', '.Fn LONG||13|25',
            'GROUP (Out),PRE(OUT)||23|27', '.GROUP (Mid)||23|28', '..GROUP (Low)||23|29', '...Deep LONG||13|30',
            'FILE (Pers),TOPSPEED,PRE(PER)||1|34', '.RECORD (Record)||23|35', '..GROUP (Sub)||23|36', '...Tall LONG||13|37',
            'FILE (Crate),TOPSPEED,PRE(LINE)||1|41', '.Key1 KEY(LINE:Depth)||20|42', '.LINE||19|41', '.LINE||19|42',
            '.RECORD (Record)||23|43', '..GROUP (Lid)||23|44', '...Depth LONG||13|45',
            "WINDOW('w') (Win)||11|50", ".BUTTON('b')|USE(?Box:Width)|17|51",
        ]);
    });
});

/** The same KEY with a prefix that is no other word: the key component is one token, and always was. */
suite('#969 - a key component under a plain prefix', () => {
    const PLAIN = [
        '  PROGRAM',                                        // 0
        "  PRAGMA('link(ClaTPS.lib)')",                     // 1
        '  MAP',                                            // 2
        '  END',                                            // 3
        "Crate   FILE,DRIVER('TOPSPEED'),PRE(CRT),CREATE",  // 4
        'Key1      KEY(CRT:Depth)',                         // 5
        'Record    RECORD',                                 // 6
        'Depth       LONG',                                 // 7
        '          END',                                    // 8
        '        END',                                      // 9
        '  CODE',                                           // 10
        '  CRT:Depth = 1',                                  // 11
    ];
    let fx: ReferencesFixture;
    let doc: TextDocument;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'p.clw': PLAIN });
        doc = fx.open('p.clw');
    });
    suiteTeardown(async () => {
        try {
            await fx.dispose();
        } finally {
            setServerInitialized(false);
        }
    });
    test('hover on Depth from the KEY, the declaration and the use shows the field', async () => {
        for (const line of [5, 7, 11]) {
            const hover = await new HoverProvider().provideHover(doc, { line, character: PLAIN[line].indexOf('Depth') + 1 });
            assert.deepStrictEqual(hover ? hoverLocations(hover).map(l => l.line) : null, [7], `hover from line ${line}`);
        }
    });
});
