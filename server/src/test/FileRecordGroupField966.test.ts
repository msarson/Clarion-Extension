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

interface Answers { f12: number[]; hover: number[] | null; refs: string[]; rename: string[] | string }

const byPlace = (a: string, b: string) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);

suite('#966 - a field of a GROUP inside a FILE record, and a class member of the same name', () => {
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

    /** The answers with the cursor one character into the last `word` on `line`. */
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
            test('Go to Definition goes nowhere else', async () => {
                const f12 = (await ask(f.declaration, f.name)).f12;
                assert.ok(f12.every(l => l === f.declaration), `Go to Definition: ${f12}`);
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
