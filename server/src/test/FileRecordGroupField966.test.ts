/**
 * #966 - a field of a GROUP inside a FILE's RECORD, and a class member of the same name.
 *
 *     Thing    CLASS,TYPE
 *     Street     STRING(20)
 *              END
 *     Pers     FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE
 *     Record     RECORD
 *     Code         LONG
 *     Addr         GROUP
 *     Street         STRING(20)
 *                  END
 *                END
 *              END
 *
 * A field of the RECORD is named through the FILE's label with or without the RECORD's
 * (`Pers.Addr.Street`, `Pers.Record.Addr.Street`, `Pers.Code`, `Pers.Record.Code`), through the
 * prefix with or without it (`PER:Record.Addr.Street`, `PER:Addr.Street`, `PER:Code`,
 * `PER:Record.Code`), and a field of the nested GROUP by the prefix alone (`PER:Street`). Every
 * line of SOURCE builds on Clarion 10 (10.0.12567) and on the Clarion 12 beta (12.0.14204) with
 * the TOPSPEED driver.
 *
 * The field is its own symbol: hover, Go to Definition, Find All References and Rename answer for
 * its declaration from the declaration and from every form, and never for `Thing.Street`, which
 * keeps its own uses.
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
import { SymbolDefinitionResolver } from '../utils/SymbolDefinitionResolver';
import { TokenCache } from '../TokenCache';
import { Token } from '../tokenizer/TokenTypes';

const SOURCE = [
    '  PROGRAM',                                           // 0
    '  MAP',                                               // 1
    '  END',                                               // 2
    'Thing    CLASS,TYPE',                                 // 3
    'Street     STRING(20)',                               // 4  the class member
    '         END',                                        // 5
    'Obj      Thing',                                      // 6
    "Pers     FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE",    // 7
    'Record     RECORD',                                   // 8
    'Code         LONG',                                   // 9
    'Addr         GROUP',                                  // 10
    'Street         STRING(20)',                           // 11 the field of the GROUP in the RECORD
    '             END',                                    // 12
    '           END',                                      // 13
    '         END',                                        // 14
    '  CODE',                                              // 15
    "  Obj.Street = 'a'",                                  // 16
    "  Pers.Addr.Street = 'b'",                            // 17
    "  Pers.Record.Addr.Street = 'c'",                     // 18
    "  PER:Record.Addr.Street = 'd'",                      // 19
    "  PER:Addr.Street = 'e'",                             // 20
    "  PER:Street = 'f'",                                  // 21
    '  Pers.Record.Code = 1',                              // 22
    '  Pers.Code = 2',                                     // 23
    '  PER:Code = 3',                                      // 24
    '  PER:Record.Code = 4',                               // 25
];

interface Answers { f12: number[]; hover: number[] | null; card: string; refs: string[]; rename: string[] | string }

const byPlace = (a: string, b: string) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);

/**
 * One fixture file, opened for the length of the enclosing suite, and `ask(line, word)`: the
 * answers with the cursor one character into the last `word` on `line`, memoised.
 */
function useFixture(source: string[]): (line: number, word: string) => Promise<Answers> {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'p.clw': source });
        doc = fx.open('p.clw');
    });
    suiteTeardown(async () => {
        try {
            await fx.dispose();
        } finally {
            setServerInitialized(false);
        }
    });

    return (line: number, word: string) => {
        const key = `${line}|${word}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const at = source[line].lastIndexOf(word);
                assert.ok(at >= 0, `no "${word}" on line ${line}`);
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
    };
}

suite('#966 - a field of a GROUP inside a FILE record, and a class member of the same name', () => {
    const ask = useFixture(SOURCE);

    interface Field { name: string; declaration: number; uses: string[]; forms: Array<[string, number]> }

    const FIELDS: Field[] = [
        {
            name: 'Street', declaration: 11,
            uses: ['11:0', '17:12', '18:19', '19:18', '20:11', '21:6'],
            forms: [
                ['the FILE label: Pers.Addr.Street', 17],
                ['the FILE and RECORD labels: Pers.Record.Addr.Street', 18],
                ['the prefix and the RECORD label: PER:Record.Addr.Street', 19],
                ['the prefix: PER:Addr.Street', 20],
                ['the prefix alone: PER:Street', 21],
            ],
        },
        {
            name: 'Code', declaration: 9,
            uses: ['9:0', '22:14', '23:7', '24:6', '25:13'],
            forms: [
                ['the FILE and RECORD labels: Pers.Record.Code', 22],
                ['the FILE label: Pers.Code', 23],
                ['the prefix: PER:Code', 24],
                ['the prefix and the RECORD label: PER:Record.Code', 25],
            ],
        },
    ];

    for (const f of FIELDS) {
        for (const [what, line] of f.forms) {
            suite(`${f.name} through ${what} (line ${line})`, () => {
                test('Go to Definition goes to the field', async () => {
                    assert.deepStrictEqual((await ask(line, f.name)).f12, [f.declaration]);
                });
                test('hover shows the card of the field', async () => {
                    assert.deepStrictEqual((await ask(line, f.name)).hover, [f.declaration]);
                });
                test('Find All References lists every use of the field', async () => {
                    assert.deepStrictEqual((await ask(line, f.name)).refs, f.uses);
                });
                test('Rename rewrites the field at every use, and nothing else', async () => {
                    assert.deepStrictEqual((await ask(line, f.name)).rename, f.uses);
                });
            });
        }

        suite(`${f.name} from its declaration (line ${f.declaration})`, () => {
            test('Go to Definition goes nowhere', async () => {
                assert.deepStrictEqual((await ask(f.declaration, f.name)).f12, []);
            });
            test('hover shows the card of the field', async () => {
                assert.deepStrictEqual((await ask(f.declaration, f.name)).hover, [f.declaration]);
            });
            test('Find All References lists every use of the field', async () => {
                assert.deepStrictEqual((await ask(f.declaration, f.name)).refs, f.uses);
            });
            test('Rename rewrites the field at every use, and nothing else', async () => {
                assert.deepStrictEqual((await ask(f.declaration, f.name)).rename, f.uses);
            });
        });
    }

    test('the class member keeps its own uses, from its declaration and from a use', async () => {
        for (const line of [4, 16]) {
            const here = await ask(line, 'Street');
            assert.deepStrictEqual(here.refs, ['4:0', '16:6'], `Find All References, line ${line}`);
            assert.deepStrictEqual(here.rename, ['4:0', '16:6'], `Rename, line ${line}`);
        }
        assert.deepStrictEqual((await ask(16, 'Street')).f12, [4], 'Go to Definition on Obj.Street');
        assert.deepStrictEqual((await ask(16, 'Street')).hover, [4], 'hover on Obj.Street');
    });

    test('the RECORD reached through the FILE label goes to the RECORD', async () => {
        assert.deepStrictEqual((await ask(18, 'Record')).f12, [8], 'Pers.Record');
        assert.deepStrictEqual((await ask(22, 'Record')).f12, [8], 'Pers.Record');
        assert.deepStrictEqual((await ask(17, 'Addr')).f12, [10], 'Pers.Addr');
    });
});

/**
 * The declaration of a field of any PRE'd structure, not only a FILE's: a QUEUE's and a GROUP's
 * fields, a GROUP nested in a PRE'd GROUP and in a RECORD, and a GROUP with a PRE of its own in the
 * RECORD and in a PRE'd QUEUE. Every line builds on Clarion 10 (10.0.12567) and the Clarion 12 beta (12.0.14204).
 *
 * The prefix of a nested structure names nothing: its fields take the outermost prefix
 * (`PER:Width`), and `BOX:Width` is `Unknown identifier` on both compilers, as is the inner
 * prefix of a GROUP nested in a GROUP. CLASS takes no PRE (the CLASS page lists no such
 * attribute), so no method prototype carries a prefix.
 */
const SHAPES = [
    '  PROGRAM',                                           // 0
    '  MAP',                                               // 1
    '  END',                                               // 2
    'Que      QUEUE,PRE(Q)',                               // 3
    'Name       STRING(20)',                               // 4
    '         END',                                        // 5
    'Grp      GROUP,PRE(G)',                               // 6
    'Size       LONG',                                     // 7
    'Inner      GROUP',                                    // 8  a GROUP nested in a PRE'd GROUP
    'Deep         LONG',                                   // 9
    '           END',                                      // 10
    '         END',                                        // 11
    "Pers     FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE",    // 12
    'Record     RECORD',                                   // 13
    'Id           LONG',                                   // 14
    'Box          GROUP,PRE(BOX)',                         // 15 a GROUP in the RECORD with its own PRE
    'Width          LONG',                                 // 16
    '             END',                                    // 17
    'Part         GROUP',                                  // 18 a GROUP nested in the RECORD
    'Mark           LONG',                                 // 19
    '             END',                                    // 20
    '           END',                                      // 21
    '         END',                                        // 22
    'Lq       QUEUE,PRE(LQ)',                              // 23
    'Pair       GROUP,PRE(PR)',                            // 24 a GROUP with its own PRE in a PRE'd QUEUE
    'Lo           LONG',                                   // 25
    '           END',                                      // 26
    '         END',                                        // 27
    '  CODE',                                              // 28
    "  Q:Name = 'a'",                                      // 29
    "  Que.Name = 'b'",                                    // 30
    '  G:Size = 1',                                        // 31
    '  Grp.Size = 2',                                      // 32
    '  G:Deep = 3',                                        // 33
    '  Grp.Inner.Deep = 4',                                // 34
    '  G:Inner = 5',                                       // 35
    '  PER:Id = 6',                                        // 36
    '  PER:Width = 7',                                     // 37
    '  PER:Box = 8',                                       // 38
    '  PER:Part = 9',                                      // 39
    '  PER:Mark = 10',                                     // 40
    '  Pers.Part.Mark = 11',                               // 41
    '  LQ:Lo = 12',                                        // 42
    '  Lq.Pair.Lo = 13',                                   // 43
];

suite('#966 - the label candidates of a colon word (SymbolDefinitionResolver)', () => {
    const URI = 'test://colon966.clw';
    const COLON = [
        '  PROGRAM',                                           // 0
        '  MAP',                                               // 1
        '  END',                                               // 2
        'Thing    CLASS,TYPE',                                 // 3
        'Street     STRING(20)',                               // 4  a class member named like the field
        'Red        LONG',                                     // 5  and one named like the equate's tail
        '         END',                                        // 6
        'Rec      GROUP,PRE(REC)',                             // 7
        'Street     STRING(20)',                               // 8  the field
        '         END',                                        // 9
        'Color:Red  EQUATE(1)',                                // 10 a label spelled as the whole colon word
        '  CODE',                                              // 11
    ];
    let doc: TextDocument;
    let tokens: Token[];

    suiteSetup(() => {
        setServerInitialized(true);
        doc = TextDocument.create(URI, 'clarion', 1, COLON.join('\n'));
        tokens = TokenCache.getInstance().getTokens(doc);
    });
    suiteTeardown(() => {
        try {
            TokenCache.getInstance().clearTokens(URI);
        } finally {
            setServerInitialized(false);
        }
    });

    const candidateLines = (word: string) =>
        new SymbolDefinitionResolver().findAllLabelCandidates(word, doc, tokens).map(l => l.range.start.line);

    test('PRE:Field names the field of the structure with that prefix, not the class member', () => {
        assert.deepStrictEqual(candidateLines('REC:Street'), [8]);
    });
    test('a colon word spelled as a whole label names that label, not a class member named like its tail', () => {
        assert.deepStrictEqual(candidateLines('Color:Red'), [10]);
    });
});

suite('#966 - the tokens of a field of a GROUP with its own PRE inside a PRE\'d structure', () => {
    const URI = 'test://shapes966.clw';
    let tokens: Token[];

    suiteSetup(() => {
        setServerInitialized(true);
        tokens = TokenCache.getInstance().getTokens(TextDocument.create(URI, 'clarion', 1, SHAPES.join('\n')));
    });
    suiteTeardown(() => {
        try {
            TokenCache.getInstance().clearTokens(URI);
        } finally {
            setServerInitialized(false);
        }
    });

    test('the field takes the outer prefix, and its structure is still the GROUP it sits in', () => {
        const width = tokens.find(t => t.line === 16 && t.start === 0 && t.value === 'Width');
        assert.ok(width, 'no Width label on line 16');
        assert.strictEqual(width!.structurePrefix, 'PER', 'prefix');
        assert.strictEqual(width!.isStructureField, true, 'a structure field');
        assert.strictEqual(width!.structureParent?.line, 15, 'its structure: Box GROUP,PRE(BOX) on line 15');
    });
});

suite('#966 - the declaration of a field of any PRE\'d structure', () => {
    const ask = useFixture(SHAPES);

    const DECLARATIONS: Array<{ what: string; name: string; line: number; uses: string[] }> = [
        { what: "a QUEUE's field", name: 'Name', line: 4, uses: ['4:0', '29:4', '30:6'] },
        { what: "a GROUP's field", name: 'Size', line: 7, uses: ['7:0', '31:4', '32:6'] },
        { what: "a GROUP nested in a PRE'd GROUP", name: 'Inner', line: 8, uses: ['8:0', '34:6', '35:4'] },
        { what: "a field of a GROUP nested in a PRE'd GROUP", name: 'Deep', line: 9, uses: ['9:0', '33:4', '34:12'] },
        { what: "a RECORD's field", name: 'Id', line: 14, uses: ['14:0', '36:6'] },
        { what: 'a field of a GROUP with its own PRE, named by the outer prefix', name: 'Width', line: 16, uses: ['16:0', '37:6'] },
        { what: 'a GROUP nested in the RECORD', name: 'Part', line: 18, uses: ['18:0', '39:6', '41:7'] },
        { what: 'a field of a GROUP nested in the RECORD', name: 'Mark', line: 19, uses: ['19:0', '40:6', '41:12'] },
        { what: "a field of a GROUP with its own PRE in a PRE'd QUEUE", name: 'Lo', line: 25, uses: ['25:0', '42:5', '43:10'] },
    ];

    for (const d of DECLARATIONS) {
        suite(`${d.name}, ${d.what} (line ${d.line})`, () => {
            test('Go to Definition goes nowhere', async () => {
                assert.deepStrictEqual((await ask(d.line, d.name)).f12, []);
            });
            test('hover shows the card of the field', async () => {
                assert.deepStrictEqual((await ask(d.line, d.name)).hover, [d.line]);
            });
            test('Find All References lists every use of the field', async () => {
                assert.deepStrictEqual((await ask(d.line, d.name)).refs, d.uses);
            });
            test('Rename rewrites the field at every use, and nothing else', async () => {
                assert.deepStrictEqual((await ask(d.line, d.name)).rename, d.uses);
            });
        });
    }

    // The GROUP with its own PRE: its references also list the `BOX` of `PRE(BOX)` (15:23), as they
    // did before #966; reported separately.
    test('Box, a GROUP in the RECORD with its own PRE: Go to Definition goes nowhere, hover shows it', async () => {
        assert.deepStrictEqual((await ask(15, 'Box')).f12, []);
        assert.deepStrictEqual((await ask(15, 'Box')).hover, [15]);
    });
    test('PER:Width, the outer prefix, names the field of the GROUP with its own PRE', async () => {
        const at = await ask(37, 'Width');
        assert.deepStrictEqual(at.f12, [16], 'Go to Definition');
        assert.deepStrictEqual(at.hover, [16], 'hover');
        assert.deepStrictEqual(at.refs, ['16:0', '37:6'], 'Find All References');
    });
    test('the card of PER:Width names the GROUP the field sits in, not the FILE', async () => {
        const card = (await ask(37, 'Width')).card;
        assert.ok(card.includes('`Box`'), `card: ${card}`);
        assert.ok(!card.includes('`Pers`'), `card: ${card}`);
    });
});
