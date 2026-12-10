/**
 * #951 - a member access with white space before the dot.
 *
 *     SELF .Total = 2
 *
 * is `SELF.Total = 2`. Built and run on Clarion 10 (10.0.12567) and the Clarion 12 beta
 * (12.0.14204): `SELF .Total`, `Obj .Total` (Obj procedure-local) and `SELF.In .Total` each set
 * the same field as the form without the space, and the calls `SELF .Apply(2)`, `Obj .Apply(4)`,
 * `SELF.In .Apply(3)` and `I .Shut()` (I an interface reference) each run the same method as the
 * form without the space. A space AFTER the dot (`SELF . Total`) is refused by both compilers
 * (the dot ends a structure), so it has no fixture here.
 *
 * Every spaced shape stands next to its twin without the space. With the cursor on the member,
 * Go to Definition, hover, Go to Implementation, Find All References and Rename must answer what
 * they answer on the twin; from the declaration, the reference search must list both.
 */
import * as assert from 'assert';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const SOURCE = [
    '  PROGRAM',                              // 0
    '  MAP',                                  // 1
    '  END',                                  // 2
    'IShut    INTERFACE',                     // 3
    'Shut       PROCEDURE()',                 // 4
    '         END',                           // 5
    'Inner    CLASS,TYPE',                    // 6
    'Total      LONG',                        // 7
    'Apply      PROCEDURE(LONG pValue)',      // 8
    '         END',                           // 9
    'Thing    CLASS,TYPE,IMPLEMENTS(IShut)',  // 10
    'Total      LONG',                        // 11
    'In         &Inner',                      // 12
    'Apply      PROCEDURE(LONG pValue)',      // 13
    '         END',                           // 14
    '  CODE',                                 // 15
    '',                                       // 16
    'Thing.Apply PROCEDURE(LONG pValue)',     // 17
    'Obj      Thing',                         // 18
    'I        &IShut',                        // 19
    '  CODE',                                 // 20
    '  SELF.Total = 1',                       // 21
    '  SELF .Total = 2',                      // 22
    '  SELF   .Total = 3',                    // 23
    '  Obj.Total = 4',                        // 24
    '  Obj .Total = 5',                       // 25
    '  SELF.In.Total = 6',                    // 26
    '  SELF.In .Total = 7',                   // 27
    '  SELF.Apply(1)',                        // 28
    '  SELF .Apply(2)',                       // 29
    '  Obj.Apply(3)',                         // 30
    '  Obj .Apply(4)',                        // 31
    '  SELF.In.Apply(5)',                     // 32
    '  SELF.In .Apply(6)',                    // 33
    '  I &= Obj.IShut',                       // 34
    '  I.Shut()',                             // 35
    '  I .Shut()',                            // 36
    '',                                       // 37
    'Inner.Apply PROCEDURE(LONG pValue)',     // 38
    '  CODE',                                 // 39
    '',                                       // 40
    'Thing.IShut.Shut PROCEDURE()',           // 41
    '  CODE',                                 // 42
];

const row = (t: Token) => `${t.line}:${t.start} ${TokenType[t.type]} ${t.value}`;

suite('#951 - the tokens of a member access with a space before the dot', () => {
    const tokens = new ClarionTokenizer(SOURCE.join('\r\n'), 2).tokenize();
    const on = (line: number) => tokens.filter(t => t.line === line).map(row);

    test('`SELF .Total`, `Obj .Total`, `SELF .Apply` and `I .Shut` are one token each, as without the space', () => {
        assert.deepStrictEqual(on(21).slice(0, 1), ['21:2 StructureField SELF.Total']);
        assert.deepStrictEqual(on(22).slice(0, 1), ['22:2 StructureField SELF .Total']);
        assert.deepStrictEqual(on(23).slice(0, 1), ['23:2 StructureField SELF   .Total']);
        assert.deepStrictEqual(on(25).slice(0, 1), ['25:2 StructureField Obj .Total']);
        assert.deepStrictEqual(on(29).slice(0, 1), ['29:2 StructureField SELF .Apply']);
        assert.deepStrictEqual(on(31).slice(0, 1), ['31:2 StructureField Obj .Apply']);
        assert.deepStrictEqual(on(36).slice(0, 1), ['36:2 StructureField I .Shut']);
    });

    test('`SELF.In .Total` and `SELF.In .Apply` are the chain then the member, as without the space, with no token for the dot', () => {
        assert.deepStrictEqual(on(26).slice(0, 2), ['26:2 StructureField SELF.In', '26:10 Variable Total']);
        assert.deepStrictEqual(on(27).slice(0, 2), ['27:2 StructureField SELF.In', '27:11 Variable Total']);
        assert.deepStrictEqual(on(32).slice(0, 2), ['32:2 StructureField SELF.In', '32:10 Function Apply']);
        assert.deepStrictEqual(on(33).slice(0, 2), ['33:2 StructureField SELF.In', '33:11 Function Apply']);
    });

    test('no token of these lines is a lone dot', () => {
        const dots = tokens.filter(t => t.line >= 21 && t.value.trim() === '.').map(row);
        assert.deepStrictEqual(dots, []);
    });
});

interface Answers { f12: number[]; hover: number[] | null; impl: number[]; refs: string[]; rename: string[] | string; prepare: string }

suite('#951 - a member access with a space before the dot, through the five navigation features', () => {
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

    const byPlace = (a: string, b: string) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);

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

    const place = (line: number, word: string) => `${line}:${SOURCE[line].lastIndexOf(word)}`;
    const span = (line: number, word: string) => {
        const at = SOURCE[line].lastIndexOf(word);
        return `${line}:${at}-${at + word.length}`;
    };

    const THING_TOTAL = [11, 21, 22, 23, 24, 25].map(l => place(l, 'Total'));
    const INNER_TOTAL = [7, 26, 27].map(l => place(l, 'Total'));
    const THING_APPLY = [13, 17, 28, 29, 30, 31].map(l => place(l, 'Apply'));
    const INNER_APPLY = [8, 32, 33, 38].map(l => place(l, 'Apply'));

    test('from its declaration, the field lists every use, spaced or not, and no field of another class', async () => {
        assert.deepStrictEqual((await ask(11, 'Total')).refs, THING_TOTAL);
    });

    test('from its declaration, the field of the class reached through SELF.In lists both of its uses', async () => {
        assert.deepStrictEqual((await ask(7, 'Total')).refs, INNER_TOTAL);
    });

    test('from its declaration, the method lists every call, spaced or not, and no method of another class', async () => {
        assert.deepStrictEqual((await ask(13, 'Apply')).refs, THING_APPLY);
    });

    test('from its declaration, the method of the class reached through SELF.In lists both of its calls', async () => {
        assert.deepStrictEqual((await ask(8, 'Apply')).refs, INNER_APPLY);
    });

    test('from its declaration, the interface method lists both calls through the reference', async () => {
        const refs = (await ask(4, 'Shut')).refs;
        assert.ok(refs.includes(place(35, 'Shut')), `the call without the space: ${refs.join(' ')}`);
        assert.ok(refs.includes(place(36, 'Shut')), `the spaced call: ${refs.join(' ')}`);
    });

    /** [what, the twin's line, the spaced line, the member, the declaration's line, what the search lists]. */
    const SHAPES: Array<[string, number, number, string, number, string[] | null]> = [
        ['SELF and a field', 21, 22, 'Total', 11, THING_TOTAL],
        ['SELF, several spaces, and a field', 21, 23, 'Total', 11, THING_TOTAL],
        ['a procedure-local object and a field', 24, 25, 'Total', 11, THING_TOTAL],
        ['a chain and a field', 26, 27, 'Total', 7, INNER_TOTAL],
        ['SELF and a call', 28, 29, 'Apply', 13, THING_APPLY],
        ['a procedure-local object and a call', 30, 31, 'Apply', 13, THING_APPLY],
        ['a chain and a call', 32, 33, 'Apply', 8, INNER_APPLY],
        ['an interface reference and a call', 35, 36, 'Shut', 4, null],
    ];

    for (const [what, twinLine, line, member, declaration, listed] of SHAPES) {
        suite(`${what}: line ${line}, "${SOURCE[line].trim()}"`, () => {
            test('Go to Definition goes to the declaration', async () => {
                assert.deepStrictEqual((await ask(twinLine, member)).f12, [declaration], 'the twin');
                assert.deepStrictEqual((await ask(line, member)).f12, [declaration]);
            });

            test('hover shows the card of the twin', async () => {
                const twin = await ask(twinLine, member);
                assert.ok(twin.hover, 'the twin has a card');
                assert.deepStrictEqual((await ask(line, member)).hover, twin.hover);
            });

            test('Go to Implementation answers as on the twin', async () => {
                assert.deepStrictEqual((await ask(line, member)).impl, (await ask(twinLine, member)).impl);
            });

            test('Find All References lists every use, as from the twin', async () => {
                const twin = await ask(twinLine, member);
                const here = await ask(line, member);
                if (listed) assert.deepStrictEqual(twin.refs, listed, 'from the twin');
                assert.ok(twin.refs.includes(place(line, member)), `from the twin, ${place(line, member)} is listed: ${twin.refs.join(' ')}`);
                assert.deepStrictEqual(here.refs, twin.refs);
            });

            test('Rename rewrites the name alone, here and from the twin', async () => {
                const twin = await ask(twinLine, member);
                const here = await ask(line, member);
                assert.strictEqual(here.prepare, span(line, member), 'the range offered for the new name');
                assert.ok(Array.isArray(twin.rename), `the twin renames: ${twin.rename}`);
                assert.ok((twin.rename as string[]).includes(span(line, member)), `from the twin, ${span(line, member)} is rewritten: ${twin.rename}`);
                assert.deepStrictEqual(here.rename, twin.rename);
            });
        });
    }
});

/**
 * A TAB before the dot is white space as a space is: `SELF<TAB>.Total = 5` sets SELF.Total and
 * `Obj<TAB>.Apply(4)` runs Thing.Apply (compiled and run on Clarion 10 and 12).
 */
const TABBED = [
    '  PROGRAM',                              // 0
    '  MAP',                                  // 1
    '  END',                                  // 2
    'Thing    CLASS,TYPE',                    // 3
    'Total      LONG',                        // 4
    'Apply      PROCEDURE(LONG pValue)',      // 5
    '         END',                           // 6
    '  CODE',                                 // 7
    '',                                       // 8
    'Thing.Apply PROCEDURE(LONG pValue)',     // 9
    'Obj      Thing',                         // 10
    '  CODE',                                 // 11
    '  SELF.Total = 1',                       // 12
    '  SELF\t.Total = 5',                     // 13
    '  Obj.Apply(3)',                         // 14
    '  Obj\t.Apply(4)',                       // 15
];

suite('#951 - a TAB before the dot, through Find All References and Rename', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'tabbed.clw': TABBED });
        doc = fx.open('tabbed.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const at = (line: number, word: string) => ({ line, character: TABBED[line].lastIndexOf(word) + 1 });
    const refs = async (line: number, word: string) =>
        ((await new ReferencesProvider().provideReferences(doc, at(line, word), { includeDeclaration: true })) ?? [])
            .map(l => `${l.range.start.line}:${l.range.start.character}`).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const renamed = async (line: number, word: string) => {
        const edit = await new RenameProvider().provideRename(doc, at(line, word), 'Renamed');
        const all = [...Object.values(edit?.changes ?? {}).flat(),
            ...((edit?.documentChanges ?? []) as any[]).flatMap(c => c.edits ?? [])];
        return all.map(e => `${e.range.start.line}:${e.range.start.character}-${e.range.end.character}`).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    };

    for (const [what, twin, line, member, listed, edits] of [
        ['SELF and a field', 12, 13, 'Total', ['4:0', '12:7', '13:8'], ['4:0-5', '12:7-12', '13:8-13']],
        ['a procedure-local object and a call', 14, 15, 'Apply', ['5:0', '9:6', '14:6', '15:7'], ['5:0-5', '9:6-11', '14:6-11', '15:7-12']],
    ] as Array<[string, number, number, string, string[], string[]]>) {
        test(`${what}: References and Rename from the tabbed use answer as from the twin`, async () => {
            assert.deepStrictEqual(await refs(twin, member), listed, 'References from the twin');
            assert.deepStrictEqual(await refs(line, member), listed, 'References from the tabbed use');
            assert.deepStrictEqual(await renamed(twin, member), edits, 'Rename from the twin');
            assert.deepStrictEqual(await renamed(line, member), edits, 'Rename from the tabbed use');
        });
    }
});