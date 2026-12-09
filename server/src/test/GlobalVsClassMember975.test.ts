/**
 * #975 - a global declared after a same-named class member.
 *
 *     Thing    CLASS,TYPE
 *     Total      LONG
 *              END
 *     Total    LONG
 *
 * A member of a CLASS or an INTERFACE is reached only through its object (`Obj.Total`,
 * `SELF.Total`). A bare name never names one: with no global `Total`, a bare `Total` is
 * `Unknown identifier` on Clarion 10 (10.0.12567) and on the Clarion 12 beta (12.0.14204), in
 * PROGRAM code and in a method of the member's own class, and `LIKE(Total)` is `Illegal parameter
 * for LIKE`. So with the global declared, a bare `Total` and `LIKE(Total)` are the global. The
 * fixture below builds on both compilers.
 *
 * The global and each class member are separate symbols: hover, Go to Definition, Find All
 * References and Rename answer for the one the cursor names, and never mix the two.
 */
import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic } from 'vscode-languageserver/node';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { validateUndeclaredVariables, validateUndeclaredVariablesAsync } from '../providers/diagnostics/UndeclaredVariableDiagnostics';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

const SOURCES: Sources = {
    'p.clw': [
        '  PROGRAM',                       // 0
        "  INCLUDE('kit.inc'),ONCE",       // 1
        '  MAP',                           // 2
        '    Proc()',                      // 3
        '  END',                           // 4
        'Thing    CLASS,TYPE',             // 5
        'Total      LONG',                 // 6  a member of a CLASS,TYPE
        'Init       PROCEDURE',            // 7
        '         END',                    // 8
        'Obj      Thing',                  // 9
        'Solo     CLASS',                  // 10
        'Total      LONG',                 // 11 a member of a CLASS that is an object
        'Init       PROCEDURE',            // 12
        '         END',                    // 13
        'IFace    INTERFACE',              // 14
        'Count      PROCEDURE(),LONG',     // 15 a method of an INTERFACE
        '         END',                    // 16
        'KitObj   Kit',                    // 17
        'Total    LONG',                   // 18 the global
        'Count    LONG',                   // 19 a global named as the interface's method
        'Size     LONG',                   // 20 a global named as a member of a class in kit.inc
        'Sums     GROUP',                  // 21
        'Total      LIKE(Total)',          // 22 typed from the global
        '         END',                    // 23
        '  CODE',                          // 24
        '  Obj.Total = 1',                 // 25
        '  Solo.Total = 2',                // 26
        '  Total = 3',                     // 27
        '  Count = 4',                     // 28
        '  KitObj.Size = 5',               // 29
        '  Size = 6',                      // 30
        '  Proc()',                        // 31
        'Thing.Init PROCEDURE',            // 32
        '  CODE',                          // 33
        '  SELF.Total = 7',                // 34
        '  Total = 8',                     // 35 the global, in a method of Thing
        'Solo.Init PROCEDURE',             // 36
        '  CODE',                          // 37
        '  SELF.Total = 9',                // 38
        '  Total = 10',                    // 39 the global, in a method of Solo
        'Proc     PROCEDURE',              // 40
        '  CODE',                          // 41
        '  Total = 11',                    // 42
        '  Obj.Total = 12',                // 43
    ],
    'kit.inc': [
        'Kit      CLASS,TYPE',             // 0
        'Size       LONG',                 // 1
        '         END',                    // 2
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

suite('#975 - a global declared after a same-named class member', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, { App: ['p.clw'] });
        doc = fx.open('p.clw');
    });
    suiteTeardown(async () => {
        try {
            await fx.dispose();
        } finally {
            setServerInitialized(false);
        }
    });

    /** The answers with the cursor one character into the last `word` on `line` of p.clw, memoised. */
    const ask = (line: number, word: string): Promise<Answers> => {
        const key = `${line}|${word}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const at = SOURCES['p.clw'][line].lastIndexOf(word);
                assert.ok(at >= 0, `no "${word}" on line ${line}`);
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

    interface Symbol { what: string; declaration: number; uses: string[]; from: Array<[string, number]> }

    const SYMBOLS: Symbol[] = [
        {
            what: 'the global Total', declaration: 18,
            uses: ['p.clw:18:0', 'p.clw:22:16', 'p.clw:27:2', 'p.clw:35:2', 'p.clw:39:2', 'p.clw:42:2'],
            from: [
                ['the LIKE(Total) argument', 22],
                ['Total = 3 in PROGRAM code', 27],
                ['Total = 8 in a method of the CLASS,TYPE', 35],
                ['Total = 10 in a method of the plain CLASS', 39],
                ['Total = 11 in a procedure', 42],
            ],
        },
        {
            what: 'the member of the CLASS,TYPE', declaration: 6,
            uses: ['p.clw:6:0', 'p.clw:25:6', 'p.clw:34:7', 'p.clw:43:6'],
            from: [['Obj.Total in PROGRAM code', 25], ['SELF.Total', 34], ['Obj.Total in a procedure', 43]],
        },
        {
            what: 'the member of the plain CLASS', declaration: 11,
            uses: ['p.clw:11:0', 'p.clw:26:7', 'p.clw:38:7'],
            from: [['Solo.Total', 26], ['SELF.Total', 38]],
        },
        {
            what: 'the global Count, named as an INTERFACE method', declaration: 19,
            uses: ['p.clw:19:0', 'p.clw:28:2'],
            from: [['Count = 4', 28]],
        },
        {
            what: 'the global Size, named as a member of a class in an include file', declaration: 20,
            uses: ['p.clw:20:0', 'p.clw:30:2'],
            from: [['Size = 6', 30]],
        },
    ];

    for (const s of SYMBOLS) {
        const declared = [`p.clw:${s.declaration}`];
        const word = s.what.includes('Count') ? 'Count' : s.what.includes('Size') ? 'Size' : 'Total';

        suite(`${s.what}, from its declaration (line ${s.declaration})`, () => {
            test('Go to Definition goes nowhere', async () => {
                assert.deepStrictEqual((await ask(s.declaration, word)).f12, []);
            });
            test('hover shows its own declaration', async () => {
                assert.deepStrictEqual((await ask(s.declaration, word)).hover, declared);
            });
            test('Find All References lists its uses and nothing else', async () => {
                assert.deepStrictEqual((await ask(s.declaration, word)).refs, s.uses);
            });
            test('Rename rewrites its uses and nothing else', async () => {
                assert.deepStrictEqual((await ask(s.declaration, word)).rename, s.uses);
            });
        });

        for (const [form, line] of s.from) {
            suite(`${s.what}, through ${form} (line ${line})`, () => {
                test('Go to Definition goes to its declaration', async () => {
                    assert.deepStrictEqual((await ask(line, word)).f12, declared);
                });
                test('hover shows its declaration', async () => {
                    assert.deepStrictEqual((await ask(line, word)).hover, declared);
                });
                test('Find All References lists its uses and nothing else', async () => {
                    assert.deepStrictEqual((await ask(line, word)).refs, s.uses);
                });
                test('Rename rewrites its uses and nothing else', async () => {
                    assert.deepStrictEqual((await ask(line, word)).rename, s.uses);
                });
            });
        }
    }

    suite('a member named as a global keeps to its own object', () => {
        test('the INTERFACE method is not the global Count', async () => {
            const here = await ask(15, 'Count');
            assert.ok(!(here.hover ?? []).includes('p.clw:19'), `hover: ${(here.hover ?? []).join(' ')}`);
            assert.ok(!here.f12.includes('p.clw:19'), `Go to Definition: ${here.f12.join(' ')}`);
            assert.ok(!here.refs.includes('p.clw:28:2'), `Find All References: ${here.refs.join(' ')}`);
        });
        test('KitObj.Size is the member in the include file, not the global Size', async () => {
            const here = await ask(29, 'Size');
            assert.deepStrictEqual(here.f12, ['kit.inc:1'], 'Go to Definition');
            assert.deepStrictEqual(here.hover, ['kit.inc:1'], 'hover');
            assert.ok(!here.refs.includes('p.clw:30:2'), `Find All References: ${here.refs.join(' ')}`);
        });
        test('the hover on the member\'s declaration is the member\'s card, not a variable\'s', async () => {
            const here = await ask(6, 'Total');
            assert.ok(here.card.includes('Thing'), `hover card: ${here.card}`);
            assert.ok(!/global variable/i.test(here.card), `hover card: ${here.card}`);
        });
    });
});

/**
 * A bare name of a class member, with no global of that name, is `Unknown identifier` on Clarion 10
 * and the Clarion 12 beta: in PROGRAM code and in a method of the member's own class. Its uses
 * through the object or SELF are not.
 */
suite('#975 - a bare name of a class member, with no global, is undeclared', () => {
    const CODE = [
        '  PROGRAM',                       // 0
        '  MAP',                           // 1
        '  END',                           // 2
        'Thing    CLASS',                  // 3
        'Total      LONG',                 // 4
        'Init       PROCEDURE',            // 5
        '         END',                    // 6
        '  CODE',                          // 7
        '  Thing.Total = 1',               // 8
        '  Total = 2',                     // 9  undeclared
        '  Thing.Init()',                  // 10
        'Thing.Init PROCEDURE',            // 11
        '  CODE',                          // 12
        '  SELF.Total = 3',                // 13
        '  Total = 4',                     // 14 undeclared, in a method of its own class
    ];
    const flagged = (d: Diagnostic[]) => d.filter(x => /^'?Total\b/i.test(String(x.message))).map(x => x.range.start.line).sort((a, b) => a - b);

    setup(() => setServerInitialized(true));
    teardown(() => setServerInitialized(false));

    test('the synchronous pass flags the bare uses and not Thing.Total or SELF.Total', () => {
        const text = CODE.join('\n');
        const doc = TextDocument.create('file:///u975.clw', 'clarion', 1, text);
        assert.deepStrictEqual(flagged(validateUndeclaredVariables(new ClarionTokenizer(text).tokenize(), doc)), [9, 14]);
    });

    test('the pass with the symbol finder flags the bare uses and not Thing.Total or SELF.Total', async () => {
        const text = CODE.join('\n');
        const doc = TextDocument.create('file:///u975b.clw', 'clarion', 1, text);
        const tokens = TokenCache.getInstance().getTokens(doc);
        try {
            const diags = await validateUndeclaredVariablesAsync(tokens, doc, new SymbolFinderService(TokenCache.getInstance(), new ScopeAnalyzer(TokenCache.getInstance(), SolutionManager.getInstance())));
            assert.deepStrictEqual(flagged(diags), [9, 14]);
        } finally {
            TokenCache.getInstance().clearTokens(doc.uri);
        }
    });
});
