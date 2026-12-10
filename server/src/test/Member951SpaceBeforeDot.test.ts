/**
 * #951 - a member access with white space before the dot.
 *
 *     SELF .Total = 2
 *
 * is `SELF.Total = 2`. Built and run on Clarion 10 (10.0.12567) and the Clarion 12 beta
 * (12.0.14204): `SELF .Total`, `Obj .Total` (Obj procedure-local) and `SELF.In .Total` each set
 * the same field as the form without the space. A space AFTER the dot (`SELF . Total`) is
 * refused by both compilers (the dot ends a structure), so it has no fixture here.
 *
 * Every spaced shape stands next to its twin without the space. With the cursor on the member,
 * Find All References and Rename must answer what they answer on the twin; from the
 * declaration, the reference search must list both.
 */
import * as assert from 'assert';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const SOURCE = [
    '  PROGRAM',                              // 0
    '  MAP',                                  // 1
    '  END',                                  // 2
    'Inner    CLASS,TYPE',                    // 3
    'Total      LONG',                        // 4
    '         END',                           // 5
    'Thing    CLASS,TYPE',                    // 6
    'Total      LONG',                        // 7
    'In         &Inner',                      // 8
    'Apply      PROCEDURE(LONG pValue)',      // 9
    '         END',                           // 10
    '  CODE',                                 // 11
    '',                                       // 12
    'Thing.Apply PROCEDURE(LONG pValue)',     // 13
    'Obj      Thing',                         // 14
    '  CODE',                                 // 15
    '  SELF.Total = 1',                       // 16
    '  SELF .Total = 2',                      // 17
    '  SELF   .Total = 3',                    // 18
    '  Obj.Total = 4',                        // 19
    '  Obj .Total = 5',                       // 20
    '  SELF.In.Total = 6',                    // 21
    '  SELF.In .Total = 7',                   // 22
];

const row = (t: Token) => `${t.line}:${t.start} ${TokenType[t.type]} ${t.value}`;

suite('#951 - the tokens of a member access with a space before the dot', () => {
    const tokens = new ClarionTokenizer(SOURCE.join('\r\n'), 2).tokenize();
    const on = (line: number) => tokens.filter(t => t.line === line).map(row);

    test('`SELF .Total` and `Obj .Total` are one token each, as `SELF.Total` is', () => {
        assert.deepStrictEqual(on(16).slice(0, 1), ['16:2 StructureField SELF.Total']);
        assert.deepStrictEqual(on(17).slice(0, 1), ['17:2 StructureField SELF .Total']);
        assert.deepStrictEqual(on(18).slice(0, 1), ['18:2 StructureField SELF   .Total']);
        assert.deepStrictEqual(on(20).slice(0, 1), ['20:2 StructureField Obj .Total']);
    });

    test('`SELF.In .Total` is the chain then the member, as `SELF.In.Total` is, with no token for the dot', () => {
        assert.deepStrictEqual(on(21).slice(0, 2), ['21:2 StructureField SELF.In', '21:10 Variable Total']);
        assert.deepStrictEqual(on(22).slice(0, 2), ['22:2 StructureField SELF.In', '22:11 Variable Total']);
    });

    test('no token of these lines is a lone dot', () => {
        const dots = tokens.filter(t => t.line >= 16 && t.value.trim() === '.').map(row);
        assert.deepStrictEqual(dots, []);
    });
});

suite('#951 - a member access with a space before the dot, through References and Rename', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    const memo = new Map<string, Promise<{ refs: string[]; rename: string[] | string; prepare: string }>>();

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

    /** References and Rename with the cursor one character into the last `word` on `line`. */
    function ask(line: number, word: string) {
        const key = `${line}|${word}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const at = SOURCE[line].lastIndexOf(word);
                assert.ok(at >= 0, `no "${word}" on line ${line}`);
                const position = { line, character: at + 1 };
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                let rename: string[] | string;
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

    const THING_TOTAL = [7, 16, 17, 18, 19, 20].map(l => place(l, 'Total'));
    const INNER_TOTAL = [4, 21, 22].map(l => place(l, 'Total'));

    test('from its declaration, the field lists every use, spaced or not, and no field of another class', async () => {
        assert.deepStrictEqual((await ask(7, 'Total')).refs, THING_TOTAL);
    });

    test('from its declaration, the field of the class reached through SELF.In lists `SELF.In .Total`', async () => {
        assert.deepStrictEqual((await ask(4, 'Total')).refs, INNER_TOTAL);
    });

    /** [what, the twin's line, the spaced line, the member, what the search lists]. */
    const SHAPES: Array<[string, number, number, string, string[]]> = [
        ['SELF and a field', 16, 17, 'Total', THING_TOTAL],
        ['SELF, several spaces, and a field', 16, 18, 'Total', THING_TOTAL],
        ['a procedure-local object and a field', 19, 20, 'Total', THING_TOTAL],
        ['a chain and a field', 21, 22, 'Total', INNER_TOTAL],
    ];

    for (const [what, twinLine, line, member, expected] of SHAPES) {
        suite(`${what}: line ${line}, "${SOURCE[line].trim()}"`, () => {
            test('Find All References lists every use, as from the twin', async () => {
                assert.deepStrictEqual((await ask(twinLine, member)).refs, expected, 'from the twin');
                assert.deepStrictEqual((await ask(line, member)).refs, expected);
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
