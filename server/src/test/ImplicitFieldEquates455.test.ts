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
 *   - a subscript that is not a constant does not compile (`Indices must be constant`);
 *     subscript 0 does, and declares ?Name_0
 *   - a USE() whose parentheses span lines declares its equate like any other
 *
 * The declaration of a derived equate is the variable inside the USE(), so that is where
 * F12 lands and what References lists as the declaration.
 */
import * as assert from 'assert';
import { Hover, Location, TextEdit } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { TokenCache } from '../TokenCache';
import { TokenType } from '../tokenizer/TokenTypes';
import { deriveFieldEquateFromUse } from '../utils/UseFieldEquate';
import { setServerInitialized } from '../serverState';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

function hoverText(h: Hover | null | undefined): string {
    if (!h) return '';
    const c = h.contents;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : p.value)).join('\n');
    return (c as { value?: string }).value ?? '';
}

/** The three features over one fixture file, addressed by text markers instead of line numbers. */
function featuresOf(lines: string[], doc: () => TextDocument) {
    /** Index of the one line containing `marker`. */
    const lineOf = (marker: string): number => {
        const hits = lines.map((l, i) => (l.includes(marker) ? i : -1)).filter(i => i >= 0);
        assert.strictEqual(hits.length, 1, `fixture marker ${JSON.stringify(marker)} must match exactly one line, matched ${hits.length}`);
        return hits[0];
    };
    /** `line:start-end` of `text` on the line holding `marker`. */
    const span = (marker: string, text: string): string => {
        const line = lineOf(marker);
        const at = lines[line].indexOf(text);
        assert.ok(at >= 0, `line ${line} must contain ${text}`);
        return `${line}:${at}-${at + text.length}`;
    };
    const cursor = (marker: string, feq: string) => {
        const line = lineOf(marker);
        return { line, character: lines[line].indexOf(feq) + 2 };
    };
    const show = (l: Location) => `${l.range.start.line}:${l.range.start.character}-${l.range.end.character}`;

    const hover = async (marker: string, feq: string): Promise<string> =>
        hoverText(await new HoverProvider().provideHover(doc(), cursor(marker, feq)));
    const definition = async (marker: string, feq: string): Promise<string[]> => {
        const d = await new DefinitionProvider().provideDefinition(doc(), cursor(marker, feq));
        return (!d ? [] : (Array.isArray(d) ? d as Location[] : [d as Location])).map(show);
    };
    const references = async (marker: string, feq: string, includeDeclaration = true): Promise<string[]> =>
        ((await new ReferencesProvider().provideReferences(doc(), cursor(marker, feq), { includeDeclaration })) ?? []).map(show).sort();

    /**
     * `feq`, read on the line holding `from`, through all three features: hover links the
     * declaring control's line and names its type, F12 lands on `decl`, References lists `refs`.
     * `decl` and each of `refs` are [line marker, text].
     */
    const assertTarget = async (o: { feq: string; from: string; control: string; decl: [string, string]; refs: Array<[string, string]> }) => {
        const text = await hover(o.from, o.feq);
        assert.ok(text.toLowerCase().includes(o.feq.toLowerCase()), `hover must name ${o.feq}; got:\n${text}`);
        assert.ok(text.includes(o.control), `hover must give the control type ${o.control}; got:\n${text}`);
        assert.ok(text.includes(`:${lineOf(o.decl[0]) + 1}]`), `hover must link the declaration on line ${lineOf(o.decl[0]) + 1}; got:\n${text}`);
        assert.deepStrictEqual(await definition(o.from, o.feq), [span(...o.decl)], `F12 on ${o.feq}`);
        assert.deepStrictEqual(await references(o.from, o.feq), o.refs.map(r => span(...r)).sort(), `references on ${o.feq}`);
    };

    /** A derived equate: declared by `variable` on the line holding `use`, read on each of `uses`. */
    const assertDerived = async (o: { use: string; feq: string; variable: string; control: string; uses: string[] }) => {
        const name = o.feq.slice(1);
        const useRefs = o.uses.map((u): [string, string] => [u, name]);
        await assertTarget({ feq: o.feq, from: o.uses[0], control: o.control, decl: [o.use, o.variable], refs: [[o.use, o.variable], ...useRefs] });
        assert.deepStrictEqual(await references(o.uses[0], o.feq, false), useRefs.map(r => span(...r)).sort(),
            `references without the declaration must leave the USE variable out`);
    };

    return { lineOf, span, cursor, hover, definition, references, assertTarget, assertDerived };
}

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

    test('subscript 0 declares an equate like any other constant', () => {
        // Compiler-settled: USE(Totals[0]) builds and `?Totals_0` is known, as is a subscript
        // past the array's dimension. Only a subscript that is not a constant is rejected.
        assert.strictEqual(derive('Totals[0]'), '?Totals_0');
        assert.strictEqual(derive('Totals[9]'), '?Totals_9');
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
    'Tally                LONG',
    'Wide                 LONG',
    'Deep                 LONG',
    "Window WINDOW('Order'),AT(,,200,200)",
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
    '       ENTRY(@n9),AT(4,112),USE(Totals[0])',
    '       ENTRY(@n4),AT(4,124),USE(TALLY)',
    '       SPIN(@n4),AT(4,136),USE(Wide, |',
    '             200)',
    '       ENTRY(@n4),AT(4,148),USE( |',
    '             Deep)',
    "       BUTTON('One'),AT(4,160),USE(?Btn)",
    "       BUTTON('Two'),AT(60,160),USE(?Btn)",
    "       BUTTON('OK'),AT(4,180),USE(?OkButton)",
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
    '  SELECT(?Totals_0)',
    '  SELECT(?tally)',
    '  SELECT(?Wide)',
    '  SELECT(?Deep)',
    '  SELECT(?Btn)',
    '  SELECT(?OkButton)',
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

suite('#455 field equates derived from USE(variable)', () => {
    let fx: DiskSolution;
    const f = featuresOf(CLW, () => fx.open('orders.clw'));

    suiteSetup(() => { setServerInitialized(true); fx = createDiskSolution({ 'orders.clw': CLW }); });
    suiteTeardown(() => fx.dispose());

    test('a plain variable: USE(Order) declares ?Order', async () => {
        await f.assertDerived({ use: "CHECK('Rush')", feq: '?Order', variable: 'Order', control: 'CHECK', uses: ['SELECT(?Order)', 'DISABLE(?Order)'] });
    });

    test('a prefixed variable keeps its spelling: USE(LOC:Qty) declares ?LOC:Qty', async () => {
        await f.assertDerived({ use: 'USE(LOC:Qty)', feq: '?LOC:Qty', variable: 'LOC:Qty', control: 'ENTRY', uses: ['SELECT(?LOC:Qty)'] });
    });

    test('an array element: USE(Totals[2]) declares ?Totals_2', async () => {
        await f.assertDerived({ use: 'USE(Totals[2])', feq: '?Totals_2', variable: 'Totals[2]', control: 'ENTRY', uses: ['SELECT(?Totals_2)', 'DISABLE(?Totals_2)'] });
    });

    test('subscript 0: USE(Totals[0]) declares ?Totals_0', async () => {
        await f.assertDerived({ use: 'USE(Totals[0])', feq: '?Totals_0', variable: 'Totals[0]', control: 'ENTRY', uses: ['SELECT(?Totals_0)'] });
    });

    test('an element of a two-dimensional array: USE(Grid[1,2]) declares ?Grid_1_2', async () => {
        await f.assertDerived({ use: 'USE(Grid[1,2])', feq: '?Grid_1_2', variable: 'Grid[1,2]', control: 'ENTRY', uses: ['SELECT(?Grid_1_2)'] });
    });

    test('a field of a group: USE(Cust.Name) declares ?Cust:Name', async () => {
        await f.assertDerived({ use: 'USE(Cust.Name)', feq: '?Cust:Name', variable: 'Cust.Name', control: 'ENTRY', uses: ['SELECT(?Cust:Name)'] });
    });

    test('a field number in the second parameter does not change the derived label', async () => {
        await f.assertDerived({ use: 'USE(Step,100)', feq: '?Step', variable: 'Step', control: 'SPIN', uses: ['SELECT(?Step)'] });
    });

    test('a reference spelled in another case is the same equate: ?tally against USE(TALLY)', async () => {
        await f.assertDerived({ use: 'USE(TALLY)', feq: '?tally', variable: 'TALLY', control: 'ENTRY', uses: ['SELECT(?tally)'] });
    });

    test('a USE() continued onto the next line after its variable', async () => {
        await f.assertDerived({ use: 'USE(Wide, |', feq: '?Wide', variable: 'Wide', control: 'SPIN', uses: ['SELECT(?Wide)'] });
    });

    test('a USE() whose variable is on the continuation line: the declaration is there', async () => {
        await f.assertDerived({ use: '             Deep)', feq: '?Deep', variable: 'Deep', control: 'ENTRY', uses: ['SELECT(?Deep)'] });
    });

    test('the same variable in another procedure\'s window is a different control', async () => {
        await f.assertDerived({ use: 'ENTRY(@n4),AT(4,4),USE(Order)', feq: '?Order', variable: 'Order', control: 'ENTRY', uses: ['HIDE(?Order)'] });
    });

    test('the third USE() parameter replaces the derived label', async () => {
        // ?Shown:Text is the STRING; ?Shown stays with the ENTRY, whose USE has no equate parameter.
        await f.assertTarget({
            feq: '?Shown:Text', from: 'SELECT(?Shown:Text)', control: 'STRING',
            decl: ['STRING(@n6)', '?Shown:Text'],
            refs: [['STRING(@n6)', 'Shown:Text'], ['SELECT(?Shown:Text)', 'Shown:Text']],
        });
        await f.assertDerived({ use: 'ENTRY(@n4),AT(4,76),USE(Shown)', feq: '?Shown', variable: 'Shown', control: 'ENTRY', uses: ['SELECT(?Shown)'] });
    });

    test('two controls with the same USE variable: the equate is the second control\'s', async () => {
        // Compiler-settled (test-programs/FieldEquateTest): `Label duplicated, second used: ?TWICE`.
        // The help says the equate is discarded for both; the compiler does not do that.
        await f.assertDerived({ use: 'STRING(@n4),AT(40,64),USE(Twice)', feq: '?Twice', variable: 'Twice', control: 'STRING', uses: ['SELECT(?Twice)'] });
    });

    test('USE(?Btn) written twice: the equate is the second control\'s', async () => {
        // Compiler-settled, the same warning. Both written `?Btn` spell the name, so References
        // lists both: the first is where the name is declared and lost.
        await f.assertTarget({
            feq: '?Btn', from: 'SELECT(?Btn)', control: 'BUTTON',
            decl: ["BUTTON('Two')", '?Btn'],
            refs: [["BUTTON('One')", 'Btn'], ["BUTTON('Two')", 'Btn'], ['SELECT(?Btn)', 'Btn']],
        });
    });

    test('an array element with a variable subscript derives nothing', async () => {
        // Compiler-settled: USE(Totals[Step]) does not compile at all (`Indices must be constant`).
        assert.strictEqual(await f.hover('SELECT(?Totals_Step)', '?Totals_Step'), '');
        assert.deepStrictEqual(await f.definition('SELECT(?Totals_Step)', '?Totals_Step'), []);
        assert.deepStrictEqual(await f.references('SELECT(?Totals_Step)', '?Totals_Step'), []);
    });

    test('the window lists its derived equates beside the written ones, for ? completion', () => {
        const structure = TokenCache.getInstance().getStructure(fx.open('orders.clw'));
        const proc = structure.getScopeResolver().resolveScopeAt(f.lineOf('OPEN(Window)')).token!;
        const names = structure.getContainerStructuresInProcedure(proc)
            .flatMap(w => structure.getControlsInStructure(w))
            .map(c => c.value)
            .sort();
        assert.deepStrictEqual(names, ['?Btn', '?Cust:Name', '?Deep', '?Grid_1_2', '?LOC:Qty', '?OkButton', '?Order', '?Shown',
            '?Shown:Text', '?Step', '?TALLY', '?Totals_0', '?Totals_2', '?Twice', '?Wide']);
    });

    // Renaming a derived equate would rewrite the variable inside the USE(), since that is the
    // only place its name is spelled. Both entry points refuse, and say why.
    const refusal = async (run: () => Promise<unknown>): Promise<string> => {
        try {
            const result = await run();
            assert.ok(!result, 'nothing may be returned for a derived equate');
            return '';
        } catch (e) {
            return String((e as Error).message ?? e);
        }
    };

    test('renaming a derived equate is refused: its name is the variable\'s', async () => {
        const said = await refusal(() => new RenameProvider().provideRename(fx.open('orders.clw'), f.cursor('SELECT(?Order)', '?Order'), 'Rush'));
        assert.ok(/USE\(Order\)/.test(said), `the refusal must name the USE(); got: ${said}`);
    });

    test('the rename pre-flight refuses a derived equate too, before the input box opens', async () => {
        const said = await refusal(() => new RenameProvider().prepareRename(fx.open('orders.clw'), f.cursor('SELECT(?Order)', '?Order')));
        assert.ok(/USE\(Order\)/.test(said), `the refusal must name the USE(); got: ${said}`);
    });

    test('an equate written out as USE(?Name) still renames', async () => {
        const doc = fx.open('orders.clw');
        const at = f.cursor('SELECT(?OkButton)', '?OkButton');
        assert.ok(await new RenameProvider().prepareRename(doc, at), 'the pre-flight must accept a written equate');

        const edit = await new RenameProvider().provideRename(doc, at, 'GoButton');
        const edits = (edit?.documentChanges ?? []).flatMap(c => 'edits' in c ? c.edits as TextEdit[] : []);
        const lines = CLW.slice();
        for (const e of [...edits].sort((a, b) => b.range.start.character - a.range.start.character)) {
            const l = lines[e.range.start.line];
            lines[e.range.start.line] = l.slice(0, e.range.start.character) + e.newText + l.slice(e.range.end.character);
        }
        assert.strictEqual(lines[f.lineOf("BUTTON('OK')")], "       BUTTON('OK'),AT(4,180),USE(?GoButton)");
        assert.strictEqual(lines[f.lineOf('SELECT(?OkButton)')], '  SELECT(?GoButton)');
    });
});

/**
 * Two declarations of one equate in a structure. The help says both are discarded; the compiler
 * (10.0.12567 and 12.0.14204, test-programs/FieldEquateTest) keeps the later one and warns
 * `Label duplicated, second used`, whether the two are derived, written out, or one of each,
 * in an APPLICATION with its TOOLBAR and in a REPORT as in a WINDOW.
 */
const FRAME = [
    '  MEMBER()',
    '  MAP',
    '  END',
    'Frame PROCEDURE',
    'Zoom                 LONG',
    'Find                 STRING(20)',
    'Both                 LONG',
    'Mark                 LONG',
    'Late                 LONG',
    "App  APPLICATION('Frame'),AT(,,400,300)",
    '       TOOLBAR,AT(0,0,400,20),USE(?Toolbar)',
    '         SPIN(@n3),AT(4,4),USE(Zoom)',
    '         ENTRY(@s20),AT(40,4),USE(Both)',
    '       END',
    '       ENTRY(@s20),AT(4,30),USE(Find)',
    '       SPIN(@n4),AT(4,44),USE(Both)',
    "       CHECK('Mark'),AT(4,58),USE(Mark)",
    "       BUTTON('Flag'),AT(60,58),USE(?Mark)",
    "       BUTTON('Soon'),AT(60,72),USE(?Late)",
    '       ENTRY(@n4),AT(4,72),USE(Late)',
    "       BUTTON('One'),AT(4,86),USE(?Dup)",
    "       CHECK('Two'),AT(60,86),USE(?Dup)",
    '     END',
    '  CODE',
    '  OPEN(App)',
    '  SELECT(?Both)',
    '  SELECT(?Mark)',
    '  SELECT(?Late)',
    '  SELECT(?Dup)',
    '',
    'Lister PROCEDURE',
    'Find                 STRING(20)',
    'Listing REPORT,AT(1000,1000,6500,9000),THOUS',
    'Detail    DETAIL,AT(0,0,6500,500),USE(?Detail)',
    '            STRING(@s20),AT(100,100),USE(Find)',
    '            TEXT,AT(100,300,2000,400),USE(Find)',
    '          END',
    '        END',
    '  CODE',
    '  OPEN(Listing)',
    '  HIDE(?Find)',
];

suite('#455 the later of two declarations of one equate holds it', () => {
    let fx: DiskSolution;
    const f = featuresOf(FRAME, () => fx.open('frame.clw'));

    suiteSetup(() => { setServerInitialized(true); fx = createDiskSolution({ 'frame.clw': FRAME }); });
    suiteTeardown(() => fx.dispose());

    test('a variable used in the TOOLBAR and again in the APPLICATION\'s body', async () => {
        await f.assertDerived({ use: 'SPIN(@n4),AT(4,44),USE(Both)', feq: '?Both', variable: 'Both', control: 'SPIN', uses: ['SELECT(?Both)'] });
    });

    test('USE(Mark), then USE(?Mark) written out: the written one', async () => {
        await f.assertTarget({
            feq: '?Mark', from: 'SELECT(?Mark)', control: 'BUTTON',
            decl: ["BUTTON('Flag')", '?Mark'],
            refs: [["BUTTON('Flag')", 'Mark'], ['SELECT(?Mark)', 'Mark']],
        });
    });

    test('USE(?Late) written out, then USE(Late): the derived one', async () => {
        // The written `?Late` spells the name, so References lists it with the declaration.
        await f.assertTarget({
            feq: '?Late', from: 'SELECT(?Late)', control: 'ENTRY',
            decl: ['ENTRY(@n4),AT(4,72),USE(Late)', 'Late'],
            refs: [['ENTRY(@n4),AT(4,72),USE(Late)', 'Late'], ["BUTTON('Soon')", 'Late'], ['SELECT(?Late)', 'Late']],
        });
    });

    test('USE(?Dup) written twice in the APPLICATION', async () => {
        await f.assertTarget({
            feq: '?Dup', from: 'SELECT(?Dup)', control: 'CHECK',
            decl: ["CHECK('Two')", '?Dup'],
            refs: [["BUTTON('One')", 'Dup'], ["CHECK('Two')", 'Dup'], ['SELECT(?Dup)', 'Dup']],
        });
    });

    test('a variable printed by two controls of a REPORT', async () => {
        await f.assertDerived({ use: 'TEXT,AT(100,300,2000,400),USE(Find)', feq: '?Find', variable: 'Find', control: 'TEXT', uses: ['HIDE(?Find)'] });
    });

    /** `?Name@line` of every equate the first structure of `keyword` holds, derived ones marked. */
    const held = (keyword: string): string[] => {
        const doc = fx.open('frame.clw');
        const cache = TokenCache.getInstance();
        const structure = cache.getStructure(doc);
        const container = cache.getTokens(doc).find(t => t.type === TokenType.Structure && t.value.toUpperCase() === keyword)!;
        return structure.getControlsInStructure(container)
            .map(c => `${c.value}${structure.isDerivedFieldEquate(c) ? ' (derived)' : ''}@${c.line}`)
            .sort();
    };
    const on = (marker: string) => f.lineOf(marker);

    test('each structure holds one control per name', () => {
        assert.deepStrictEqual(held('APPLICATION'), [
            `?Both (derived)@${on('SPIN(@n4),AT(4,44),USE(Both)')}`,
            `?Dup@${on("CHECK('Two')")}`,
            `?Find (derived)@${on('ENTRY(@s20),AT(4,30),USE(Find)')}`,
            `?Late (derived)@${on('ENTRY(@n4),AT(4,72),USE(Late)')}`,
            `?Mark@${on("BUTTON('Flag')")}`,
            `?Toolbar@${on('TOOLBAR,AT')}`,
            `?Zoom (derived)@${on('USE(Zoom)')}`,
        ]);
        assert.deepStrictEqual(held('REPORT'), [`?Detail@${on('DETAIL,AT')}`, `?Find (derived)@${on('TEXT,AT(100,300,2000,400),USE(Find)')}`]);
    });

    test('a TOOLBAR holds only the equates its own controls keep', () => {
        // Its USE(Both) lost ?Both to the APPLICATION's later control; its own ?Toolbar is on
        // the header line, which belongs to the APPLICATION.
        assert.deepStrictEqual(held('TOOLBAR'), [`?Zoom (derived)@${on('USE(Zoom)')}`]);
    });
});

/**
 * Where the reader of a USE( that runs past its line gives up. A USE( that never closes, or
 * whose variable is cut by the `|`, derives nothing, and takes no name or parenthesis from a
 * line that is not its own: the controls before and after keep their equates, on their own lines.
 */
suite('#455 where the reader of a split USE( stops', () => {
    let fx: DiskSolution | undefined;
    teardown(() => { fx?.dispose(); fx = undefined; });
    suiteSetup(() => setServerInitialized(true));

    const HEAD = [
        '  MEMBER()',
        '  MAP',
        '  END',
        'Orders PROCEDURE',
        'Order                LONG',
        'Wide                 LONG',
        'Deep                 LONG',
        'Cust                 GROUP',
        'Name                   STRING(20)',
        '                     END',
        "Window WINDOW('Orders'),AT(,,200,200)",
        '       ENTRY(@n4),AT(4,4),USE(Order)',
    ];
    const TAIL = [
        '       ENTRY(@n4),AT(4,60),USE(Deep)',
        '     END',
        '  CODE',
        '  OPEN(Window)',
    ];

    /** `?Name (derived)@line` of every equate the window of HEAD + `middle` + `tail` holds. */
    const held = (middle: string[], tail: string[] = TAIL): string[] => {
        fx = createDiskSolution({ 'split.clw': [...HEAD, ...middle, ...tail] });
        const doc = fx.open('split.clw');
        const cache = TokenCache.getInstance();
        const structure = cache.getStructure(doc);
        const container = cache.getTokens(doc).find(t => t.type === TokenType.Structure && t.value.toUpperCase() === 'WINDOW')!;
        return structure.getControlsInStructure(container)
            .map(c => `${c.value}${structure.isDerivedFieldEquate(c) ? ' (derived)' : ''}@${c.line}`)
            .sort();
    };
    const ORDER = `?Order (derived)@${HEAD.length - 1}`;
    /** The later control's own equate, `after` lines below HEAD. */
    const deep = (after: number) => `?Deep (derived)@${HEAD.length + after}`;

    test('the file ends on the continued line', () => {
        // A window with no END holds no equates at all, the earlier USE(Order) included, so
        // this pins only that the reader runs off the end of the file without an answer.
        assert.deepStrictEqual(held(['       SPIN(@n4),AT(4,20),USE(Wide, |'], []), []);
    });

    test('the continuation is followed by a line that neither closes nor continues', () => {
        assert.deepStrictEqual(held([
            '       SPIN(@n4),AT(4,20),USE(Wide, |',
            '             100',
        ]), [deep(2), ORDER]);
    });

    // Not a stopping case: a comment after the `|` is ordinary Clarion, and the compiler
    // declares the equate (test-programs/FieldEquateTest). The comment stays out of the name.
    test('a comment after the | does not stop it: the USE( closes on the next line', () => {
        assert.deepStrictEqual(held([
            '       SPIN(@n4),AT(4,20),USE(Wide, | ! the width',
            '             100)',
        ]), [deep(2), ORDER, `?Wide (derived)@${HEAD.length}`]);
    });

    test('the variable itself is split across the lines', () => {
        assert.deepStrictEqual(held([
            '       ENTRY(@s20),AT(4,20),USE(Cust.|',
            '             Name)',
        ]), [deep(2), ORDER]);
    });
});
