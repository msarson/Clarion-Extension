/**
 * #970 - a field of a GROUP without PRE, and a class member of the same name.
 *
 *     Thing    CLASS,TYPE
 *     Total      LONG
 *              END
 *     Obj      Thing
 *     Sums     GROUP
 *     Total      LONG
 *              END
 *
 * A field of a structure without PRE is reached only through its structure (`Sums.Total`,
 * `Outer.Inner.Total`): a bare `Total` is `Unknown identifier` on Clarion 10 (10.0.12567) and on
 * the Clarion 12 beta (12.0.14204), for a global GROUP and a local one, with the class beside it
 * or without. Both files of SOURCES build on both compilers.
 *
 * The field is its own symbol: hover, Go to Definition, Find All References and Rename answer for
 * its declaration from the declaration and from every qualified use, and never for `Thing.Total`,
 * which keeps its own uses.
 */
import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

const SOURCES: Sources = {
    'p.clw': [
        '  PROGRAM',                       // 0
        '  MAP',                           // 1
        '    Proc()',                      // 2
        "    MODULE('m.clw')",             // 3
        '      Other()',                   // 4
        '    END',                         // 5
        '  END',                           // 6
        'Thing    CLASS,TYPE',             // 7
        'Total      LONG',                 // 8  the class member
        '         END',                    // 9
        'Obj      Thing',                  // 10
        'Sums     GROUP',                  // 11
        'Total      LONG',                 // 12 a field of a global GROUP
        '         END',                    // 13
        'Outer    GROUP',                  // 14
        'Inner      GROUP',                // 15
        'Total        LONG',               // 16 a field of a GROUP nested in a GROUP
        '           END',                  // 17
        '         END',                    // 18
        'Que      QUEUE',                  // 19
        'Total      LONG',                 // 20 a field of a QUEUE
        '         END',                    // 21
        '  CODE',                          // 22
        '  Obj.Total = 1',                 // 23
        '  Sums.Total = 2',                // 24
        '  Outer.Inner.Total = 3',         // 25
        '  Que.Total = 4',                 // 26
        '  Proc()',                        // 27
        '  Other()',                       // 28
        'Proc     PROCEDURE',              // 29
        'Loc      GROUP',                  // 30
        'Total      LONG',                 // 31 a field of a local GROUP
        '         END',                    // 32
        '  CODE',                          // 33
        '  Loc.Total = 5',                 // 34
        '  Sums.Total = 6',                // 35
    ],
    'm.clw': [
        "  MEMBER('p.clw')",               // 0
        '  MAP',                           // 1
        '  END',                           // 2
        'Other    PROCEDURE',              // 3
        '  CODE',                          // 4
        '  Sums.Total = 7',                // 5
        '  Obj.Total = 8',                 // 6
    ],
};

interface Answers { f12: string[]; hover: string[] | null; card: string; refs: string[]; rename: string[] | string }

const where = (uri: string, line: number, character?: number) =>
    `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}${character === undefined ? '' : `:${character}`}`;

const byPlace = (a: string, b: string) => {
    const [fa, la, ca] = a.split(':');
    const [fb, lb, cb] = b.split(':');
    return fa.localeCompare(fb) || parseInt(la, 10) - parseInt(lb, 10) || parseInt(ca ?? '0', 10) - parseInt(cb ?? '0', 10);
};

/** The four answers with the cursor one character into the last `word` on `line` of `file`, memoised. */
function useFixture(sources: Sources): (file: string, line: number, word: string) => Promise<Answers> {
    let fx: ReferencesFixture;
    const docs = new Map<string, TextDocument>();
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(sources, { App: Object.keys(sources) });
        for (const file of Object.keys(sources)) docs.set(file, fx.open(file));
    });
    suiteTeardown(async () => {
        try {
            await fx.dispose();
        } finally {
            setServerInitialized(false);
        }
    });

    return (file: string, line: number, word: string) => {
        const key = `${file}|${line}|${word}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const doc = docs.get(file)!;
                const at = sources[file][line].lastIndexOf(word);
                assert.ok(at >= 0, `no "${word}" on ${file} line ${line}`);
                const position = { line, character: at + 1 };
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const hover = await new HoverProvider().provideHover(doc, position);
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                let rename: Answers['rename'];
                try {
                    const edit = await new RenameProvider().provideRename(doc, position, 'Renamed');
                    const edits: string[] = [];
                    for (const [uri, list] of Object.entries(edit?.changes ?? {})) {
                        for (const e of list) edits.push(where(uri, e.range.start.line, e.range.start.character));
                    }
                    for (const c of (edit?.documentChanges ?? []) as any[]) {
                        for (const e of c.edits ?? []) edits.push(where(c.textDocument.uri, e.range.start.line, e.range.start.character));
                    }
                    rename = edits.sort(byPlace);
                } catch (e) {
                    rename = `refused: ${(e as Error).message}`;
                }
                return {
                    f12: definitionLocations(def).map(l => where(l.file, l.line)),
                    hover: hover ? hoverLocations(hover).map(l => where(l.file, l.line)) : null,
                    card: hover ? JSON.stringify(hover.contents) : '',
                    refs: (refs ?? []).map(l => where(l.uri, l.range.start.line, l.range.start.character)).sort(byPlace),
                    rename,
                };
            })();
            memo.set(key, pending);
        }
        return pending;
    };
}

suite('#970 - a field of a GROUP without PRE, and a class member of the same name', () => {
    const ask = useFixture(SOURCES);

    interface Field { what: string; declaration: number; uses: string[]; forms: Array<[string, string, number]> }

    const FIELDS: Field[] = [
        {
            what: 'a field of a global GROUP', declaration: 12,
            uses: ['m.clw:5:7', 'p.clw:12:0', 'p.clw:24:7', 'p.clw:35:7'],
            forms: [
                ['Sums.Total in PROGRAM code', 'p.clw', 24],
                ['Sums.Total in a procedure', 'p.clw', 35],
                ['Sums.Total in a MEMBER module', 'm.clw', 5],
            ],
        },
        {
            what: 'a field of a GROUP nested in a GROUP', declaration: 16,
            uses: ['p.clw:16:0', 'p.clw:25:14'],
            forms: [['Outer.Inner.Total', 'p.clw', 25]],
        },
        {
            what: 'a field of a QUEUE', declaration: 20,
            uses: ['p.clw:20:0', 'p.clw:26:6'],
            forms: [['Que.Total', 'p.clw', 26]],
        },
        {
            what: 'a field of a local GROUP', declaration: 31,
            uses: ['p.clw:31:0', 'p.clw:34:6'],
            forms: [['Loc.Total', 'p.clw', 34]],
        },
    ];

    for (const f of FIELDS) {
        const declared = [`p.clw:${f.declaration}`];

        suite(`${f.what}, from its declaration (line ${f.declaration})`, () => {
            test('Go to Definition goes nowhere', async () => {
                assert.deepStrictEqual((await ask('p.clw', f.declaration, 'Total')).f12, []);
            });
            test('hover shows the card of the field', async () => {
                assert.deepStrictEqual((await ask('p.clw', f.declaration, 'Total')).hover, declared);
            });
            test('Find All References lists every use of the field', async () => {
                assert.deepStrictEqual((await ask('p.clw', f.declaration, 'Total')).refs, f.uses);
            });
            test('Rename rewrites the field at every use, and nothing else', async () => {
                assert.deepStrictEqual((await ask('p.clw', f.declaration, 'Total')).rename, f.uses);
            });
        });

        for (const [form, file, line] of f.forms) {
            suite(`${f.what}, through ${form} (${file} line ${line})`, () => {
                test('Go to Definition goes to the field', async () => {
                    assert.deepStrictEqual((await ask(file, line, 'Total')).f12, declared);
                });
                test('hover shows the card of the field', async () => {
                    assert.deepStrictEqual((await ask(file, line, 'Total')).hover, declared);
                });
                test('Find All References lists every use of the field', async () => {
                    assert.deepStrictEqual((await ask(file, line, 'Total')).refs, f.uses);
                });
                test('Rename rewrites the field at every use, and nothing else', async () => {
                    assert.deepStrictEqual((await ask(file, line, 'Total')).rename, f.uses);
                });
            });
        }
    }

    suite('the class member keeps its own answers', () => {
        const uses = ['m.clw:6:6', 'p.clw:8:0', 'p.clw:23:6'];
        for (const [file, line] of [['p.clw', 8], ['p.clw', 23], ['m.clw', 6]] as Array<[string, number]>) {
            test(`from ${file} line ${line}`, async () => {
                const here = await ask(file, line, 'Total');
                assert.deepStrictEqual(here.hover, ['p.clw:8'], 'hover');
                assert.deepStrictEqual(here.refs, uses, 'Find All References');
                assert.deepStrictEqual(here.rename, uses, 'Rename');
                if (line !== 8) assert.deepStrictEqual(here.f12, ['p.clw:8'], 'Go to Definition');
            });
        }
    });
});

/**
 * Shapes around the field's own declaration. Every line builds on Clarion 10 (10.0.12567) and the
 * Clarion 12 beta (12.0.14204). A bare `Total` names the global here: `Total LIKE(Total)` types
 * the field of `Sums` from it. `Sums2 LIKE(Sums)` is a copy with fields of its own.
 */
const SHAPES: Sources = {
    'q.clw': [
        '  PROGRAM',                                   // 0
        "  PRAGMA('link(ClaTPS.lib)')",                // 1
        '  MAP',                                       // 2
        '    Proc()',                                  // 3
        '  END',                                       // 4
        'Thing    CLASS,TYPE',                         // 5
        'Total      LONG',                             // 6  the class member
        'Totals     GROUP',                            // 7  a GROUP in a CLASS body
        'Total        LONG',                           // 8
        '           END',                              // 9
        '         END',                                // 10
        'Obj      Thing',                              // 11
        'Total    LONG',                               // 12 a global
        'Sums     GROUP',                              // 13
        'Total      LIKE(Total)',                      // 14 a field typed from the global
        '         END',                                // 15
        'Sums2    LIKE(Sums)',                         // 16
        'Pg       GROUP,PRE(PG)',                      // 17
        'Total      LONG',                             // 18 a field of a PRE'd GROUP
        '         END',                                // 19
        "Fil      FILE,DRIVER('TOPSPEED'),PRE(FI),CREATE", // 20
        'Record     RECORD',                           // 21
        'Total        LONG',                           // 22 a field of a FILE's record
        '           END',                              // 23
        '         END',                                // 24
        '  CODE',                                      // 25
        '  Obj.Total = 1',                             // 26
        '  Obj.Totals.Total = 2',                      // 27
        '  Total = 3',                                 // 28
        '  Sums.Total = 4',                            // 29
        '  Sums2.Total = 5',                           // 30
        '  PG:Total = 6',                              // 31
        '  Pg.Total = 7',                              // 32
        '  FI:Total = 8',                              // 33
        '  Fil.Total = 9',                             // 34
        '  Fil.Record.Total = 10',                     // 35
        '  Proc()',                                    // 36
        'Proc     PROCEDURE',                          // 37
        "Win      WINDOW('t'),AT(,,100,50)",           // 38
        "Total      STRING('x'),AT(1,1)",              // 39 a window control's label
        '         END',                                // 40
        '  CODE',                                      // 41
        '  OPEN(Win)',                                 // 42
        '  CLOSE(Win)',                                // 43
    ],
};

suite('#970 - shapes around a field\'s own declaration', () => {
    const ask = useFixture(SHAPES);

    // Which declaration the name inside LIKE(...) goes to is a separate question: a bare global
    // declared after a same-named class member resolves to the member. Pinned here is only that
    // the cursor there is not on the field's own declaration.
    test('the name inside LIKE(...) on a field\'s line is not the field', async () => {
        const here = await ask('q.clw', 14, 'Total');
        assert.ok(here.f12.length > 0 && !here.f12.includes('q.clw:14'), `Go to Definition: ${here.f12.join(' ')}`);
        assert.ok(!(here.hover ?? []).includes('q.clw:14'), `hover: ${(here.hover ?? []).join(' ')}`);
        assert.ok(!here.card.includes('Sums.Total'), `hover card: ${here.card}`);
        assert.ok(!here.refs.includes('q.clw:29:7'), `Find All References: ${here.refs.join(' ')}`);
    });

    test('a field of a GROUP in a CLASS body is its own symbol, from its declaration and its use', async () => {
        const uses = ['q.clw:8:0', 'q.clw:27:13'];
        for (const line of [8, 27]) {
            const here = await ask('q.clw', line, 'Total');
            assert.deepStrictEqual(here.f12, line === 8 ? [] : ['q.clw:8'], `Go to Definition, line ${line}`);
            assert.deepStrictEqual(here.hover, ['q.clw:8'], `hover, line ${line}`);
            assert.deepStrictEqual(here.refs, uses, `Find All References, line ${line}`);
            assert.deepStrictEqual(here.rename, uses, `Rename, line ${line}`);
        }
    });

    test('the field typed by LIKE(...) is its own symbol, and the copy LIKE(Sums) is not it', async () => {
        const uses = ['q.clw:14:0', 'q.clw:29:7'];
        for (const line of [14, 29]) {
            const here = await ask('q.clw', line, line === 14 ? 'Total ' : 'Total');
            assert.deepStrictEqual(here.refs, uses, `Find All References, line ${line}`);
            assert.deepStrictEqual(here.rename, uses, `Rename, line ${line}`);
        }
        assert.deepStrictEqual((await ask('q.clw', 14, 'Total ')).f12, [], 'Go to Definition on the declaration');
        assert.deepStrictEqual((await ask('q.clw', 14, 'Total ')).hover, ['q.clw:14'], 'hover on the declaration');
    });

    interface Field { what: string; declaration: number; uses: string[]; forms: number[] }
    const FIELDS: Field[] = [
        { what: 'a field of a PRE\'d GROUP', declaration: 18, uses: ['q.clw:18:0', 'q.clw:31:5', 'q.clw:32:5'], forms: [31, 32] },
        { what: 'a field of a FILE\'s record', declaration: 22, uses: ['q.clw:22:0', 'q.clw:33:5', 'q.clw:34:6', 'q.clw:35:13'], forms: [33, 34, 35] },
    ];
    for (const f of FIELDS) {
        test(`${f.what}, beside the class member, from its declaration and every use`, async () => {
            const declared = [`q.clw:${f.declaration}`];
            for (const line of [f.declaration, ...f.forms]) {
                const here = await ask('q.clw', line, 'Total');
                assert.deepStrictEqual(here.f12, line === f.declaration ? [] : declared, `Go to Definition, line ${line}`);
                assert.deepStrictEqual(here.hover, declared, `hover, line ${line}`);
                assert.deepStrictEqual(here.refs, f.uses, `Find All References, line ${line}`);
                assert.deepStrictEqual(here.rename, f.uses, `Rename, line ${line}`);
            }
        });
    }

    test('the class member keeps its own uses', async () => {
        for (const line of [6, 26]) {
            const here = await ask('q.clw', line, 'Total');
            assert.deepStrictEqual(here.refs, ['q.clw:6:0', 'q.clw:26:6'], `Find All References, line ${line}`);
            assert.deepStrictEqual(here.hover, ['q.clw:6'], `hover, line ${line}`);
        }
    });

    test('a window control\'s label is not taken for a field of its WINDOW', async () => {
        const here = await ask('q.clw', 39, 'Total');
        assert.ok(!here.card.includes('Win.Total'), `hover card: ${here.card}`);
        assert.ok(!here.refs.includes('q.clw:29:7'), `Find All References: ${here.refs.join(' ')}`);
    });
});

/**
 * Uses whose receiver is not a bare label before the dot: an element of a DIM'd GROUP
 * (`Sums[2].Total`), a field of a DIM'd GROUP nested in a GROUP (`Outer.Inner[1].Total`) and a
 * space before the dot (`Plain .Total`), and a field of a TYPE structure. Every line builds on
 * Clarion 10 (10.0.12567) and the Clarion 12 beta (12.0.14204).
 */
const RECEIVERS: Sources = {
    'r.clw': [
        '  PROGRAM',                   // 0
        '  MAP',                       // 1
        '  END',                       // 2
        'Thing    CLASS,TYPE',         // 3
        'Total      LONG',             // 4  the class member
        '         END',                // 5
        'Obj      Thing',              // 6
        'Sums     GROUP,DIM(3)',       // 7
        'Total      LONG',             // 8
        '         END',                // 9
        'Outer    GROUP',              // 10
        'Inner      GROUP,DIM(2)',     // 11
        'Total        LONG',           // 12
        '           END',              // 13
        '         END',                // 14
        'T        GROUP,TYPE',         // 15
        'Total      LONG',             // 16 a field of a TYPE structure
        '         END',                // 17
        'Tv       LIKE(T)',            // 18
        'Plain    GROUP',              // 19
        'Total      LONG',             // 20
        '         END',                // 21
        '  CODE',                      // 22
        '  Obj.Total = 1',             // 23
        '  Sums[2].Total = 2',         // 24
        '  Outer.Inner[1].Total = 3',  // 25
        '  Tv.Total = 4',              // 26
        '  Plain .Total = 5',          // 27
    ],
};

suite('#970 - a field reached through a subscript or a spaced dot, and a TYPE structure\'s field', () => {
    const ask = useFixture(RECEIVERS);

    const FIELDS: Array<[string, number, string[]]> = [
        ['an element of a DIM\'d GROUP: Sums[2].Total', 8, ['r.clw:8:0', 'r.clw:24:10']],
        ['a field of a DIM\'d GROUP in a GROUP: Outer.Inner[1].Total', 12, ['r.clw:12:0', 'r.clw:25:17']],
        ['a space before the dot: Plain .Total', 20, ['r.clw:20:0', 'r.clw:27:9']],
    ];
    for (const [what, declaration, uses] of FIELDS) {
        test(`${what} - References and Rename from the declaration list the use`, async () => {
            const here = await ask('r.clw', declaration, 'Total');
            assert.deepStrictEqual(here.refs, uses, 'Find All References');
            assert.deepStrictEqual(here.rename, uses, 'Rename');
        });
    }

    test('hover on the declaration of a TYPE structure\'s field shows the field, not the class member', async () => {
        assert.deepStrictEqual((await ask('r.clw', 16, 'Total')).hover, ['r.clw:16']);
    });
});
