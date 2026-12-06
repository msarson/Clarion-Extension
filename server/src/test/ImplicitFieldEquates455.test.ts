/**
 * #455 - a control whose USE() names a variable gets a field equate derived from it:
 * `USE(Order)` makes `?Order` a valid reference with no `?` anywhere in the declaration.
 * Hover, Go to Definition and Find All References resolved only an equate written out as
 * `USE(?Name)`, so `?Order` answered nothing in all three.
 *
 * The derivation rules are the Language Reference's ("Field Equate Labels", "USE"):
 *   - a plain or prefixed label keeps its spelling: USE(LOC:Qty) -> ?LOC:Qty
 *   - an array element appends its element numbers: USE(Totals[2]) -> ?Totals_2
 *   - a field of a complex structure swaps periods for colons: USE(Cust.Name) -> ?Cust:Name
 *   - a third USE() parameter replaces the derived label outright
 *
 * Where the help is loose or wrong the compiler settled it (test-programs/FieldEquateTest,
 * Clarion 10.0.12567 and 12.0.14204, same results):
 *   - two controls declaring one equate in a structure: the help says the equate is discarded
 *     for both, the compiler keeps the later control's and warns `Label duplicated, second
 *     used`. That holds in a WINDOW, an APPLICATION with its TOOLBAR, and a REPORT, and between
 *     a derived equate and one written out as USE(?Name)
 *   - USE(E2) beside USE(E2,,?Other): ?E2 stays with the plain control
 *   - a subscript that is not a constant does not compile (`Indices must be constant`)
 *
 * The declaration of a derived equate is the variable inside the USE(), so that is where
 * F12 lands and what References lists as the declaration.
 */
import * as assert from 'assert';
import { Hover, Location } from 'vscode-languageserver-protocol';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { TokenType } from '../tokenizer/TokenTypes';
import { deriveFieldEquateFromUse } from '../utils/UseFieldEquate';
import { setServerInitialized } from '../serverState';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

const CLW = [
    '  MEMBER()',
    '  MAP',
    '  END',
    'EditOrder PROCEDURE',
    'Order                LONG',
    'LOC:Qty              LONG',
    'Totals               LONG,DIM(3)',
    'Grid                 LONG,DIM(2,2)',
    'Cust                 GROUP',
    'Name                   STRING(20)',
    '                     END',
    'Twice                LONG',
    'Shown                LONG',
    'Step                 LONG',
    "Window WINDOW('Order'),AT(,,200,140)",
    "       CHECK('Rush'),AT(4,4),USE(Order)",
    '       ENTRY(@n4),AT(4,16),USE(LOC:Qty)',
    '       ENTRY(@n9),AT(4,28),USE(Totals[2])',
    '       ENTRY(@n9),AT(4,40),USE(Grid[1,2])',
    '       ENTRY(@s20),AT(4,52),USE(Cust.Name)',
    '       ENTRY(@n4),AT(4,64),USE(Twice)',
    '       STRING(@n4),AT(40,64),USE(Twice)',
    '       ENTRY(@n4),AT(4,76),USE(Shown)',
    '       STRING(@n6),AT(40,76),USE(Shown,,?Shown:Text)',
    '       SPIN(@n4),AT(4,88),USE(Step,100)',
    '       ENTRY(@n9),AT(4,100),USE(Totals[Step])',
    "       BUTTON('OK'),AT(4,120),USE(?OkButton)",
    '     END',
    '  CODE',
    '  OPEN(Window)',
    '  SELECT(?Order)',
    '  SELECT(?LOC:Qty)',
    '  SELECT(?Totals_2)',
    '  SELECT(?Grid_1_2)',
    '  SELECT(?Cust:Name)',
    '  SELECT(?Twice)',
    '  SELECT(?Shown)',
    '  SELECT(?Shown:Text)',
    '  SELECT(?Step)',
    '  SELECT(?Totals_Step)',
    '  DISABLE(?Order)',
    '  DISABLE(?Totals_2)',
    '',
    'OtherProc PROCEDURE',
    'Order                LONG',
    "Window WINDOW('Other'),AT(,,100,50)",
    '       ENTRY(@n4),AT(4,4),USE(Order)',
    '     END',
    '  CODE',
    '  HIDE(?Order)',
];

suite('#455 the label a USE(variable) derives', () => {
    const derive = (args: string) => deriveFieldEquateFromUse(args)?.name ?? null;

    test('the Language Reference examples', () => {
        assert.strictEqual(derive('Pre:Field'), '?Pre:Field');
        assert.strictEqual(derive('Pre:Array[1]'), '?Pre:Array_1');
        assert.strictEqual(derive('File.MyField'), '?File:MyField');
        assert.strictEqual(derive('Phones.Rec.Name'), '?Phones:Rec:Name');
        assert.strictEqual(derive('E3,100'), '?E3');
    });

    test('an array inside a structure, and spacing', () => {
        assert.strictEqual(derive('Cust.Lines[3].Qty'), '?Cust:Lines_3:Qty');
        assert.strictEqual(derive(' Grid[ 1 , 2 ] , 100 '), '?Grid_1_2');
    });

    test('the variable\'s extent, for the declaration range', () => {
        assert.deepStrictEqual(deriveFieldEquateFromUse(' Grid[ 1 , 2 ] , 100 '), { name: '?Grid_1_2', start: 1, end: 14 });
    });

    test('nothing is derived from an equate, a third parameter, or what is not a variable', () => {
        assert.strictEqual(derive('?OkButton'), null);
        assert.strictEqual(derive('?'), null);
        assert.strictEqual(derive(''), null);
        assert.strictEqual(derive('E2,,?Number2:E2'), null);
        assert.strictEqual(derive('E2,7,?Number2:E2'), null);
        assert.strictEqual(derive('Totals[i]'), null);
        assert.strictEqual(derive('Totals[1'), null);
        assert.strictEqual(derive('A + B'), null);
    });

    test('an empty third parameter is no override', () => {
        assert.strictEqual(derive('E2,,'), '?E2');
    });
});

/** Shapes that turn on where a control sits, read straight from the structure. */
suite('#455 derived field equates by structure', () => {
    const SOURCE = [
        '  MEMBER()',
        'Frame PROCEDURE',
        'Zoom                 LONG',
        'Find                 STRING(20)',
        'Both                 LONG',
        'Mark                 LONG',
        'Late                 LONG',
        "App  APPLICATION('Frame'),AT(,,400,300)",                 // 7
        '       TOOLBAR,AT(0,0,400,20),USE(?Toolbar)',             // 8
        '         SPIN(@n3),AT(4,4),USE(Zoom)',                    // 9
        '         ENTRY(@s20),AT(40,4),USE(Both)',                 // 10
        '       END',                                              // 11
        '       ENTRY(@s20),AT(4,30),USE(Find)',                   // 12
        '       ENTRY(@n4),AT(4,44),USE(Both)',                    // 13
        "       CHECK('Mark'),AT(4,58),USE(Mark)",                 // 14
        "       BUTTON('Mark'),AT(60,58),USE(?Mark)",              // 15
        "       BUTTON('Late'),AT(60,72),USE(?Late)",              // 16
        '       ENTRY(@n4),AT(4,72),USE(Late)',                    // 17
        "       BUTTON('One'),AT(4,86),USE(?Dup)",                 // 18
        "       BUTTON('Two'),AT(60,86),USE(?Dup)",                // 19
        '     END',                                                // 20
        'Listing REPORT,AT(1000,1000,6500,9000),THOUS',            // 21
        'Detail    DETAIL,AT(0,0,6500,500),USE(?Detail)',          // 22
        '            STRING(@s20),AT(100,100),USE(Find)',          // 23
        '            STRING(@s20),AT(100,300),USE(Find)',          // 24
        '          END',
        '        END',
        '  CODE',
        '  OPEN(App)',
    ];
    const names = (keyword: string): string[] => {
        const doc = TextDocument.create('file:///c:/fixtures/derived-by-structure.clw', 'clarion', 1, SOURCE.join('\n'));
        const cache = TokenCache.getInstance();
        cache.getTokens(doc);
        const structure = cache.getStructure(doc);
        const container = cache.getTokens(doc).find(t => t.type === TokenType.Structure && t.value.toUpperCase() === keyword)!;
        const out = structure.getControlsInStructure(container)
            .map(c => `${c.value}${structure.isDerivedFieldEquate(c) ? ' (derived)' : ''}@${c.line}`)
            .sort();
        cache.clearTokens(doc.uri);
        return out;
    };

    // The help says a repeated USE variable discards the equate for every control. The compiler
    // (10.0.12567 and 12.0.14204, test-programs/FieldEquateTest) keeps it instead and warns
    // `Label duplicated, second used`, whether the two are derived, written out, or one of each.
    test('the later of two declarations of one equate holds it, derived or written', () => {
        assert.deepStrictEqual(names('APPLICATION'), [
            '?Both (derived)@13',   // the TOOLBAR's USE(Both) on line 10 comes first and loses
            '?Dup@19',              // two written ?Dup
            '?Find (derived)@12',
            '?Late (derived)@17',   // USE(?Late) written first, then USE(Late)
            '?Mark@15',             // USE(Mark) first, then USE(?Mark) written
            '?Toolbar@8',
            '?Zoom (derived)@9',
        ]);
    });

    test('a TOOLBAR holds only the equates its own controls keep', () => {
        // Its USE(Both) lost ?Both to the APPLICATION's later control; its own ?Toolbar is on
        // the header line, which belongs to the APPLICATION.
        assert.deepStrictEqual(names('TOOLBAR'), ['?Zoom (derived)@9']);
    });

    test('a REPORT follows the same rule', () => {
        assert.deepStrictEqual(names('REPORT'), ['?Detail@22', '?Find (derived)@24']);
    });
});

function hoverText(h: Hover | null | undefined): string {
    if (!h) return '';
    const c = h.contents;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : p.value)).join('\n');
    return (c as { value?: string }).value ?? '';
}

/** Index of the one line containing `marker`. */
function lineOf(marker: string): number {
    const hits = CLW.map((l, i) => (l.includes(marker) ? i : -1)).filter(i => i >= 0);
    assert.strictEqual(hits.length, 1, `fixture marker ${JSON.stringify(marker)} must match exactly one line, matched ${hits.length}`);
    return hits[0];
}

/** `line:start-end` of `text` on the line holding `marker`. */
function span(marker: string, text: string): string {
    const line = lineOf(marker);
    const at = CLW[line].indexOf(text);
    assert.ok(at >= 0, `line ${line} must contain ${text}`);
    return `${line}:${at}-${at + text.length}`;
}

suite('#455 field equates derived from USE(variable)', () => {
    let fx: DiskSolution;

    suiteSetup(() => { setServerInitialized(true); fx = createDiskSolution({ 'orders.clw': CLW }); });
    suiteTeardown(() => fx.dispose());

    const cursor = (marker: string, feq: string) => {
        const line = lineOf(marker);
        return { line, character: CLW[line].indexOf(feq) + 2 };
    };

    async function hover(marker: string, feq: string): Promise<string> {
        return hoverText(await new HoverProvider().provideHover(fx.open('orders.clw'), cursor(marker, feq)));
    }

    async function definition(marker: string, feq: string): Promise<string[]> {
        const d = await new DefinitionProvider().provideDefinition(fx.open('orders.clw'), cursor(marker, feq));
        const list: Location[] = !d ? [] : (Array.isArray(d) ? d as Location[] : [d as Location]);
        return list.map(l => `${l.range.start.line}:${l.range.start.character}-${l.range.end.character}`);
    }

    async function references(marker: string, feq: string, includeDeclaration = true): Promise<string[]> {
        const locations = await new ReferencesProvider().provideReferences(fx.open('orders.clw'), cursor(marker, feq), { includeDeclaration });
        return (locations ?? []).map(l => `${l.range.start.line}:${l.range.start.character}-${l.range.end.character}`).sort();
    }

    /** One derived equate through all three features: they must name the same control. */
    async function assertResolves(opts: { use: string; feq: string; variable: string; control: string; uses: string[] }) {
        const declLine = lineOf(opts.use);
        const firstUse = opts.uses[0];

        const text = await hover(firstUse, opts.feq);
        assert.ok(text.includes(opts.feq), `hover must name ${opts.feq}; got:\n${text}`);
        assert.ok(text.includes(opts.control), `hover must give the control type ${opts.control}; got:\n${text}`);
        assert.ok(text.includes(`:${declLine + 1}]`), `hover must link the declaration on line ${declLine + 1}; got:\n${text}`);

        assert.deepStrictEqual(await definition(firstUse, opts.feq), [span(opts.use, opts.variable)],
            `F12 on ${opts.feq} must land on the variable in ${opts.use}`);

        const name = opts.feq.slice(1);
        const useSpans = opts.uses.map(u => span(u, name));
        assert.deepStrictEqual(await references(firstUse, opts.feq), [span(opts.use, opts.variable), ...useSpans].sort(),
            `references on ${opts.feq} must list the USE variable and every use`);
        assert.deepStrictEqual(await references(firstUse, opts.feq, false), useSpans.sort(),
            `references without the declaration must leave the USE variable out`);
    }

    test('a plain variable: USE(Order) declares ?Order', async () => {
        await assertResolves({ use: "CHECK('Rush')", feq: '?Order', variable: 'Order', control: 'CHECK', uses: ['SELECT(?Order)', 'DISABLE(?Order)'] });
    });

    test('a prefixed variable keeps its spelling: USE(LOC:Qty) declares ?LOC:Qty', async () => {
        await assertResolves({ use: 'USE(LOC:Qty)', feq: '?LOC:Qty', variable: 'LOC:Qty', control: 'ENTRY', uses: ['SELECT(?LOC:Qty)'] });
    });

    test('an array element: USE(Totals[2]) declares ?Totals_2', async () => {
        await assertResolves({ use: 'USE(Totals[2])', feq: '?Totals_2', variable: 'Totals[2]', control: 'ENTRY', uses: ['SELECT(?Totals_2)', 'DISABLE(?Totals_2)'] });
    });

    test('an element of a two-dimensional array: USE(Grid[1,2]) declares ?Grid_1_2', async () => {
        await assertResolves({ use: 'USE(Grid[1,2])', feq: '?Grid_1_2', variable: 'Grid[1,2]', control: 'ENTRY', uses: ['SELECT(?Grid_1_2)'] });
    });

    test('a field of a group: USE(Cust.Name) declares ?Cust:Name', async () => {
        await assertResolves({ use: 'USE(Cust.Name)', feq: '?Cust:Name', variable: 'Cust.Name', control: 'ENTRY', uses: ['SELECT(?Cust:Name)'] });
    });

    test('a field number in the second parameter does not change the derived label', async () => {
        await assertResolves({ use: 'USE(Step,100)', feq: '?Step', variable: 'Step', control: 'SPIN', uses: ['SELECT(?Step)'] });
    });

    test('the same variable in another procedure\'s window is a different control', async () => {
        const text = await hover('HIDE(?Order)', '?Order');
        assert.ok(text.includes(`:${lineOf('ENTRY(@n4),AT(4,4),USE(Order)') + 1}]`), `must link OtherProc's own control; got:\n${text}`);
        assert.deepStrictEqual(await definition('HIDE(?Order)', '?Order'), [span('ENTRY(@n4),AT(4,4),USE(Order)', 'Order')]);
        assert.deepStrictEqual(await references('HIDE(?Order)', '?Order'),
            [span('ENTRY(@n4),AT(4,4),USE(Order)', 'Order'), span('HIDE(?Order)', 'Order')].sort());
    });

    test('the third USE() parameter replaces the derived label', async () => {
        // ?Shown:Text is the STRING; ?Shown stays with the ENTRY, whose USE has no equate parameter.
        const text = await hover('SELECT(?Shown:Text)', '?Shown:Text');
        assert.ok(text.includes('?Shown:Text') && text.includes('STRING'), `hover must name the STRING; got:\n${text}`);
        assert.deepStrictEqual(await definition('SELECT(?Shown:Text)', '?Shown:Text'), [span('STRING(@n6)', '?Shown:Text')]);
        assert.deepStrictEqual(await references('SELECT(?Shown:Text)', '?Shown:Text'),
            [span('STRING(@n6)', 'Shown:Text'), span('SELECT(?Shown:Text)', 'Shown:Text')].sort());

        await assertResolves({ use: 'ENTRY(@n4),AT(4,76),USE(Shown)', feq: '?Shown', variable: 'Shown', control: 'ENTRY', uses: ['SELECT(?Shown)'] });
    });

    test('two controls with the same USE variable: the equate is the second control\'s', async () => {
        // Compiler-settled (test-programs/FieldEquateTest): `Label duplicated, second used: ?TWICE`.
        // The help says the equate is discarded for both; the compiler does not do that.
        await assertResolves({ use: 'STRING(@n4),AT(40,64),USE(Twice)', feq: '?Twice', variable: 'Twice', control: 'STRING', uses: ['SELECT(?Twice)'] });
    });

    test('an array element with a variable subscript derives nothing', async () => {
        // Compiler-settled: USE(Totals[Step]) does not compile at all (`Indices must be constant`).
        assert.strictEqual(await hover('SELECT(?Totals_Step)', '?Totals_Step'), '');
        assert.deepStrictEqual(await definition('SELECT(?Totals_Step)', '?Totals_Step'), []);
        assert.deepStrictEqual(await references('SELECT(?Totals_Step)', '?Totals_Step'), []);
    });

    test('the window lists its derived equates beside the written ones, for ? completion', () => {
        const doc = fx.open('orders.clw');
        const structure = TokenCache.getInstance().getStructure(doc);
        const proc = structure.getScopeResolver().resolveScopeAt(lineOf('OPEN(Window)')).token!;
        const names = structure.getContainerStructuresInProcedure(proc)
            .flatMap(w => structure.getControlsInStructure(w))
            .map(c => c.value)
            .sort();
        assert.deepStrictEqual(names, ['?Cust:Name', '?Grid_1_2', '?LOC:Qty', '?OkButton', '?Order', '?Shown', '?Shown:Text', '?Step', '?Totals_2', '?Twice']);
    });

    test('renaming a derived equate is refused: its name is the variable\'s', async () => {
        const doc = fx.open('orders.clw');
        let edit: unknown = null;
        let refused = '';
        try {
            edit = await new RenameProvider().provideRename(doc, cursor('SELECT(?Order)', '?Order'), 'Rush');
        } catch (e) {
            refused = String((e as Error).message ?? e);
        }
        assert.ok(!edit, 'no edit may be produced: rewriting USE(Order) would rebind the control');
        assert.ok(/USE/.test(refused), `the refusal must say why; got: ${refused}`);
    });
});
