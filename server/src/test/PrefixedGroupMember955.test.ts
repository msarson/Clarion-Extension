/**
 * #955 - a member reached through a field of a prefixed GROUP.
 *
 *     Rec      GROUP,PRE(REC)
 *     Item       &Thing
 *     Grp        GROUP
 *     Qty          LONG
 *                END
 *              END
 *       REC:Item.Total = 1
 *       REC:Grp.Qty = 2
 *
 * `REC:Item` and `REC:Grp` are fields named by the GROUP's prefix, and what follows the dot is a
 * member of what each field is: a member of the class `Item` refers to, a field of the nested
 * GROUP. The same fields are reached by the GROUP's label (`Rec.Item`, `Rec.Grp`), the access may
 * be continued onto the next line (#940), and a field of the nested GROUP is also named by the
 * outer prefix alone (`REC:Qty`). Every line of SOURCE builds on Clarion 10 (10.0.12567) and on
 * the Clarion 12 beta (12.0.14204); `REC:Nope = 9` added to it is refused by both.
 *
 * With the cursor on the member, hover, Go to Definition, Go to Implementation, Find All References
 * and Rename must answer for the member's declaration from every form. A second class declares a
 * member of the same name (`Other.Total`), so a form that finds `Total` by its name alone, not
 * through its receiver, answers wrongly.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const SOURCE = [
    '  PROGRAM',                             // 0
    '  MAP',                                 // 1
    '  END',                                 // 2
    'Thing    CLASS,TYPE',                   // 3
    'Total      LONG',                       // 4
    'Apply      PROCEDURE(LONG pValue)',     // 5
    '         END',                          // 6
    'Other    CLASS,TYPE',                   // 7
    'Total      LONG',                       // 8  the same name in another class
    '         END',                          // 9
    'Obj      Thing',                        // 10
    'Oth      Other',                        // 11
    'Rec      GROUP,PRE(REC)',               // 12
    'Item       &Thing',                     // 13
    'Grp        GROUP',                      // 14
    'Qty          LONG',                     // 15
    '           END',                        // 16
    '         END',                          // 17
    'Box      GROUP,PRE(BOX)',               // 18
    'Grp        GROUP',                      // 19
    'Size         LONG',                     // 20  a field named like a built-in (#963)
    '           END',                        // 21
    '         END',                          // 22
    '  CODE',                                // 23
    '  REC:Item &= Obj',                     // 24
    '  REC:Item.Total = 1',                  // 25
    '  Rec.Item.Total = 2',                  // 26
    '  REC:Item |',                          // 27
    '    .Total = 3',                        // 28
    '  Obj.Total = 4',                       // 29
    '  Oth.Total = 5',                       // 30
    '  REC:Item.Apply(6)',                   // 31
    '  Rec.Item.Apply(7)',                   // 32
    '  Rec.Grp.Qty = 1',                     // 33
    '  REC:Grp.Qty = 2',                     // 34
    '  REC:Grp |',                           // 35
    '    .Qty = 3',                          // 36
    '  REC:Qty = 4',                         // 37
    '  Box.Grp.Size = 1',                    // 38
    '  BOX:Grp.Size = 2',                    // 39
    '  BOX:Size = 3',                        // 40
    '',                                      // 41
    'Thing.Apply PROCEDURE(LONG pValue)',    // 42
    '  CODE',                                // 43
];

interface Answers { f12: number[]; hover: number[] | null; impl: number[]; refs: string[]; rename: string[] | string; prepare: string }

const byPlace = (a: string, b: string) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);
/** The Rename edits that rewrite `name` at each `line:column` of `uses`. */
const renamed = (uses: string[], name: string) => uses.map(u => `${u}-${Number(u.split(':')[1]) + name.length}`);

suite('#955 - a member reached through a field of a prefixed GROUP', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'prog.clw': SOURCE });
        doc = fx.open('prog.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    /** The five answers with the cursor one character into the last `word` on `line`. */
    function ask(line: number, word: string): Promise<Answers> {
        const key = `${line}|${word}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const at = SOURCE[line].lastIndexOf(word);
                assert.ok(at >= 0, `no "${word}" on line ${line}`);
                const position = { line, character: at + 1 };
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const hover = await new HoverProvider().provideHover(doc, position);
                const impl = await new ImplementationProvider().provideImplementation(doc, position);
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                let rename: Answers['rename'];
                let prepare = '';
                try {
                    const renamer = new RenameProvider();
                    const range = await renamer.prepareRename(doc, position);
                    prepare = range ? `${range.start.line}:${range.start.character}-${range.end.character}` : 'none';
                    const edit = await renamer.provideRename(doc, position, 'Renamed');
                    const edits: string[] = [];
                    const add = (e: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }) => {
                        assert.strictEqual(e.range.start.line, e.range.end.line, 'an edit stays on one line');
                        assert.strictEqual(e.newText, 'Renamed');
                        edits.push(`${e.range.start.line}:${e.range.start.character}-${e.range.end.character}`);
                    };
                    for (const list of Object.values(edit?.changes ?? {})) list.forEach(add);
                    for (const change of (edit?.documentChanges ?? []) as any[]) (change.edits ?? []).forEach(add);
                    rename = edits.sort(byPlace);
                } catch (e) {
                    rename = `refused: ${(e as Error).message}`;
                }
                return {
                    f12: definitionLocations(def).map(l => l.line),
                    hover: hover ? hoverLocations(hover).map(l => l.line) : null,
                    impl: definitionLocations(impl).map(l => l.line),
                    refs: (refs ?? []).map(l => `${l.range.start.line}:${l.range.start.character}`).sort(byPlace),
                    rename,
                    prepare,
                };
            })();
            memo.set(key, pending);
        }
        return pending;
    }

    /** Every form of one member: its declaration, its uses, the one-line twin through a plain variable. */
    interface Member { name: string; declaration: number; uses: string[]; twin?: number; forms: Array<[string, number]> }

    const MEMBERS: Member[] = [
        {
            // Shape 1 of the issue: a member of the class a reference field refers to.
            name: 'Total', declaration: 4, twin: 29,
            uses: ['4:0', '25:11', '26:11', '28:5', '29:6'],
            forms: [
                ['the prefix: REC:Item.Total', 25],
                ['the label: Rec.Item.Total', 26],
                ['the prefix, continued onto the next line', 28],
            ],
        },
        {
            name: 'Apply', declaration: 5, twin: 32,
            uses: ['5:0', '31:11', '32:11', '42:6'],
            forms: [
                ['the prefix: REC:Item.Apply(6)', 31],
                ['the label: Rec.Item.Apply(7)', 32],
            ],
        },
        {
            // Shape 2 of the issue: a field of a GROUP nested in a prefixed GROUP.
            name: 'Qty', declaration: 15, twin: 33,
            uses: ['15:0', '33:10', '34:10', '36:5', '37:6'],
            forms: [
                ['the label: Rec.Grp.Qty', 33],
                ['the prefix: REC:Grp.Qty', 34],
                ['the prefix, continued onto the next line', 36],
                ['the outer prefix alone: REC:Qty', 37],
            ],
        },
    ];

    for (const m of MEMBERS) {
        for (const [what, line] of m.forms) {
            suite(`${m.name} through ${what} (line ${line})`, () => {
                test('Go to Definition goes to the declaration', async () => {
                    assert.deepStrictEqual((await ask(line, m.name)).f12, [m.declaration]);
                });

                test('hover shows the card of the declaration, as on the form through a variable', async () => {
                    const twin = await ask(m.twin!, m.name);
                    assert.ok(twin.hover?.includes(m.declaration), `the card links the declaration: ${twin.hover}`);
                    assert.deepStrictEqual((await ask(line, m.name)).hover, twin.hover);
                });

                test('Go to Implementation answers as on the label form', async () => {
                    const impl = (await ask(line, m.name)).impl;
                    // `REC:Qty` has no dot: Go to Implementation answers it as every PRE:Field
                    // (nothing), which the #636 rule accepts for data (HoverDefinitionAgreement).
                    const dotted = SOURCE[line][SOURCE[line].lastIndexOf(m.name) - 1] === '.';
                    assert.deepStrictEqual(impl, dotted ? (await ask(m.twin!, m.name)).impl : []);
                });

                test('Find All References lists every use, this one included', async () => {
                    assert.deepStrictEqual((await ask(line, m.name)).refs, m.uses);
                });

                test('Rename rewrites the name at every use, and nothing else', async () => {
                    const here = await ask(line, m.name);
                    const from = SOURCE[line].lastIndexOf(m.name);
                    // After a dot the range offered is the member's name; `REC:Qty` offers the
                    // whole prefixed name, as every PRE:Field does, and is not this issue's.
                    if (SOURCE[line][from - 1] === '.') {
                        assert.strictEqual(here.prepare, `${line}:${from}-${from + m.name.length}`, 'the range offered for the new name');
                    }
                    assert.deepStrictEqual(here.rename, renamed(m.uses, m.name));
                });
            });
        }

        test(`${m.name} from its declaration: every use is listed and Rename rewrites each`, async () => {
            const decl = await ask(m.declaration, m.name);
            assert.deepStrictEqual(decl.refs, m.uses, 'Find All References');
            assert.deepStrictEqual(decl.rename, renamed(m.uses, m.name), 'Rename');
        });
    }

    test('Go to Implementation on a method reached through the prefix goes to its body', async () => {
        assert.deepStrictEqual((await ask(31, 'Apply')).impl, [42]);
        assert.deepStrictEqual((await ask(32, 'Apply')).impl, [42], 'the label form');
    });

    test('Total through a variable of the class lists the uses through the GROUP field (the dot twin)', async () => {
        const twin = await ask(29, 'Total');
        assert.deepStrictEqual(twin.refs, MEMBERS[0].uses, 'Find All References');
        assert.deepStrictEqual(twin.rename, renamed(MEMBERS[0].uses, 'Total'), 'Rename');
    });

    test('the same name in another class keeps its own uses', async () => {
        const other = await ask(8, 'Total');
        assert.deepStrictEqual(other.refs, ['8:0', '30:6']);
        assert.deepStrictEqual((await ask(30, 'Total')).f12, [8], 'Go to Definition on Oth.Total');
    });

    test('the receiver of each form goes to the field it names', async () => {
        assert.deepStrictEqual((await ask(25, 'Item')).f12, [13], 'REC:Item');
        assert.deepStrictEqual((await ask(26, 'Item')).f12, [13], 'Rec.Item');
        assert.deepStrictEqual((await ask(34, 'Grp')).f12, [14], 'REC:Grp');
        assert.deepStrictEqual((await ask(33, 'Grp')).f12, [14], 'Rec.Grp');
    });

    // The issue's own shape names the nested field `Size`, which is also a built-in. Hover and Go to
    // Definition are asserted; Find All References and Rename on such a field answer nothing from
    // its declaration or a dotted use whatever its GROUP (#963), so they are not asserted here.
    test('a nested field named like a built-in: Go to Definition and hover through the prefix (references: #963)', async () => {
        for (const line of [38, 39]) {
            const here = await ask(line, 'Size');
            assert.deepStrictEqual(here.f12, [20], `Go to Definition, line ${line}`);
            assert.deepStrictEqual(here.hover, [20], `hover, line ${line}`);
        }
        assert.deepStrictEqual((await ask(40, 'Size')).f12, [20], 'Go to Definition, BOX:Size');
    });
});

/**
 * The same shapes through a FILE: `PER:Record.Code` and `PER:Addr.Street` name fields of its
 * RECORD, and `Pers.Addr.Street` is a field of the FILE that the reference search cannot read
 * through its receiver. Every line builds on Clarion 10 (10.0.12567) and the Clarion 12 beta
 * (12.0.14204) with the TOPSPEED driver; `REC:Nope = 1` added is refused by both.
 */
const FILES = [
    '  PROGRAM',                                           // 0
    '  MAP',                                               // 1
    '  END',                                               // 2
    'Thing    CLASS,TYPE',                                 // 3
    'Street     STRING(20)',                               // 4
    '         END',                                        // 5
    'Obj      Thing',                                      // 6
    "Pers     FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE",    // 7
    'Record     RECORD',                                   // 8
    'Code         LONG',                                   // 9
    'Addr         GROUP',                                  // 10
    'Street         STRING(20)',                           // 11
    '             END',                                    // 12
    '           END',                                      // 13
    '         END',                                        // 14
    '  CODE',                                              // 15
    "  Obj.Street = 'a'",                                  // 16
    "  Pers.Addr.Street = 'b'",                            // 17
    "  PER:Addr.Street = 'c'",                             // 18
    '  PER:Record.Code = 1',                               // 19
    '  Pers.Record.Code = 2',                              // 20
    '  Pers.Code = 3',                                     // 21
];

suite('#955 - fields of a FILE reached through its prefix, and a class member of the same name', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'files.clw': FILES });
        doc = fx.open('files.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const at = (line: number, word: string) => ({ line, character: FILES[line].lastIndexOf(word) + 1 });
    const f12At = async (line: number, word: string) =>
        definitionLocations(await new DefinitionProvider().provideDefinition(doc, at(line, word))).map(l => l.line);
    const hoverAt = async (line: number, word: string) => {
        const hover = await new HoverProvider().provideHover(doc, at(line, word));
        return hover ? hoverLocations(hover).map(l => l.line) : null;
    };
    const refsAt = async (line: number, word: string) =>
        ((await new ReferencesProvider().provideReferences(doc, at(line, word), { includeDeclaration: true })) ?? [])
            .map(l => `${l.range.start.line}:${l.range.start.character}`).sort(byPlace);
    const renameAt = async (line: number, word: string) => {
        const edit = await new RenameProvider().provideRename(doc, at(line, word), 'Renamed');
        const edits = [
            ...Object.values(edit?.changes ?? {}).flat(),
            ...((edit?.documentChanges ?? []) as any[]).flatMap(c => c.edits ?? []),
        ] as Array<{ range: { start: { line: number; character: number } } }>;
        return edits.map(e => `${e.range.start.line}:${e.range.start.character}`).sort(byPlace);
    };

    // A field access the search cannot read through its receiver (`Pers.Addr`, a FILE's field
    // without its RECORD) is no use of a class member: Rename would rewrite a FILE's field.
    test('the class member lists its own uses only, from its declaration and from a use', async () => {
        for (const line of [4, 16]) {
            assert.deepStrictEqual(await refsAt(line, 'Street'), ['4:0', '16:6'], `Find All References, line ${line}`);
            assert.deepStrictEqual(await renameAt(line, 'Street'), ['4:0', '16:6'], `Rename, line ${line}`);
        }
    });

    test('PER:Record.Code: Go to Definition and hover name the RECORD field, and every use is listed', async () => {
        assert.deepStrictEqual(await f12At(19, 'Code'), [9], 'Go to Definition');
        assert.deepStrictEqual(await hoverAt(19, 'Code'), [9], 'hover');
        assert.deepStrictEqual(await refsAt(19, 'Code'), ['9:0', '19:13', '20:14', '21:7'], 'Find All References');
    });

    test('PER:Addr.Street: Go to Definition and hover name the field of the GROUP in the RECORD', async () => {
        assert.deepStrictEqual(await f12At(18, 'Street'), [11], 'Go to Definition');
        assert.deepStrictEqual(await hoverAt(18, 'Street'), [11], 'hover');
    });
});
