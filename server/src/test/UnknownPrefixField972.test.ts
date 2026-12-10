/**
 * #972 - a `PRE:Name` naming no field of that prefix's structure.
 *
 *     Rec      GROUP,PRE(REC)
 *     Qty        LONG
 *              END
 *       CODE
 *       REC:Nope = 1
 *
 * The compiler refuses `REC:Nope` ("Unknown identifier", Clarion 10 and 12). Go to Definition went
 * to the `Rec` GROUP's line, and Find All References and Rename listed the use itself: the
 * prefixed-field lookup answered with the structure when no field matched. Inside a procedure
 * the word could also fall through to a local named `Nope` once the prefix was stripped.
 *
 * Expected: nothing, as for any other undeclared word - from PROGRAM code, from a procedure with
 * a local `Nope`, for a structure in an INCLUDE and for a FILE's RECORD.
 *
 * Controls: a field that exists (`REC:Qty`), a field a typed QUEUE or GROUP takes from its type
 * (`TQ:Amt`, `GP:Fld`, valid on Clarion 10 and 12), a global whose label holds a colon
 * (`Glo:Var`), a procedure whose name holds one (`Own:C`, #922) and the plain local `Nope`.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { SolutionManager } from '../solution/solutionManager';
import { TokenCache } from '../TokenCache';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const FILES: Record<string, string[]> = {
    'defs.inc': [
        'Stk      GROUP,PRE(STK)',                              // 0
        'Level      LONG',                                      // 1
        '         END',                                         // 2
    ],
    'prog.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        'Work       PROCEDURE()',                               // 2
        'Own:C      PROCEDURE()',                               // 3
        '  END',                                                // 4
        "  INCLUDE('defs.inc'),ONCE",                           // 5
        'Rec      GROUP,PRE(REC)',                              // 6
        'Qty        LONG',                                      // 7
        '         END',                                         // 8
        'TotQ     QUEUE,TYPE',                                  // 9
        'Amt        LONG',                                      // 10
        '         END',                                         // 11
        'Tq       QUEUE(TotQ),PRE(TQ)',                         // 12
        '         END',                                         // 13
        'GrpT     GROUP,TYPE',                                  // 14
        'Fld        LONG',                                      // 15
        '         END',                                         // 16
        'Gp       GROUP(GrpT),PRE(GP)',                         // 17
        '         END',                                         // 18
        'Glo:Var  LONG',                                        // 19
        "Cust     FILE,DRIVER('TOPSPEED'),PRE(CUS),CREATE",     // 20
        'Record     RECORD',                                    // 21
        'Name         STRING(20)',                              // 22
        '           END',                                       // 23
        '         END',                                         // 24
        '  CODE',                                               // 25
        '  REC:Nope = 1',                                       // 26
        '  STK:Nope = 2',                                       // 27
        '  CUS:Nope = 3',                                       // 28
        '  REC:Qty = 4',                                        // 29
        '  TQ:Amt = 5',                                         // 30
        '  GP:Fld = 6',                                         // 31
        '  Glo:Var = 7',                                        // 32
        '  Own:C()',                                            // 33
        'Work     PROCEDURE()',                                 // 34
        'Nope       LONG',                                      // 35
        '  CODE',                                               // 36
        '  REC:Nope = 1',                                       // 37
        '  STK:Nope = 2',                                       // 38
        '  CUS:Nope = 3',                                       // 39
        '  Nope = 4',                                           // 40
        '  REC:Qty = 5',                                        // 41
        'Own:C    PROCEDURE()',                                 // 42
        '  CODE',                                               // 43
    ],
};

const fileOf = (uri: string) => decodeURIComponent(uri).replace(/\\/g, '/').split('/').pop()!.toLowerCase();
const place = (uri: string, line: number, character: number) => `${fileOf(uri)}:${line}:${character}`;

suite('#972 - a PRE:Name naming no field of the structure', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(FILES);
        doc = fx.open('prog.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    /** The cursor one character into the first `text` on `line` of prog.clw. */
    const at = (line: number, text: string) => {
        const i = FILES['prog.clw'][line].indexOf(text);
        assert.ok(i >= 0, `no "${text}" on prog.clw:${line}`);
        return { line, character: i + 1 };
    };

    async function definition(line: number, text: string): Promise<string[]> {
        const def = definitionLocations(await new DefinitionProvider().provideDefinition(doc, at(line, text)));
        return def.map(l => `${fileOf(l.file)}:${l.line}`).sort();
    }

    async function refs(line: number, text: string): Promise<string[]> {
        const locations = await new ReferencesProvider().provideReferences(doc, at(line, text), { includeDeclaration: true });
        return (locations ?? []).map(l => place(l.uri, l.range.start.line, l.range.start.character)).sort();
    }

    async function renamed(line: number, text: string): Promise<string[]> {
        const edit = await new RenameProvider().provideRename(doc, at(line, text), 'Renamed');
        const out: string[] = [];
        for (const change of (edit?.documentChanges ?? []) as any[]) {
            for (const e of change.edits) out.push(place(change.textDocument.uri, e.range.start.line, e.range.start.character));
        }
        for (const [uri, edits] of Object.entries(edit?.changes ?? {})) {
            for (const e of edits) out.push(place(uri, e.range.start.line, e.range.start.character));
        }
        return out.sort();
    }

    const UNKNOWN: Array<[string, number, string]> = [
        ['REC:Nope in PROGRAM code', 26, 'REC:Nope'],
        ['STK:Nope in PROGRAM code, the GROUP in an INCLUDE', 27, 'STK:Nope'],
        ["CUS:Nope in PROGRAM code, a FILE's RECORD", 28, 'CUS:Nope'],
        ['REC:Nope in a procedure with a local Nope', 37, 'REC:Nope'],
        ['STK:Nope in a procedure with a local Nope, the GROUP in an INCLUDE', 38, 'STK:Nope'],
        ["CUS:Nope in a procedure with a local Nope, a FILE's RECORD", 39, 'CUS:Nope'],
    ];

    suite('Go to Definition, Find All References and Rename answer nothing', () => {
        for (const [what, line, text] of UNKNOWN) {
            for (const [where, cursor] of [['the name', 'Nope'], ['the prefix', text.split(':')[0]]]) {
                test(`${what}, cursor on ${where}: Go to Definition`, async () =>
                    assert.deepStrictEqual(await definition(line, cursor), []));
                test(`${what}, cursor on ${where}: hover`, async () =>
                    assert.strictEqual(await new HoverProvider().provideHover(doc, at(line, cursor)), null));
                test(`${what}, cursor on ${where}: Find All References`, async () =>
                    assert.deepStrictEqual(await refs(line, cursor), []));
                test(`${what}, cursor on ${where}: Rename`, async () =>
                    assert.deepStrictEqual(await renamed(line, cursor), []));
            }
        }
    });

    suite('controls', () => {
        test('REC:Qty, a field that exists, from PROGRAM code', async () => {
            assert.deepStrictEqual(await definition(29, 'Qty'), ['prog.clw:7']);
            assert.deepStrictEqual(await refs(29, 'Qty'), ['prog.clw:29:6', 'prog.clw:41:6', 'prog.clw:7:0']);
        });
        test('REC:Qty from the procedure with a local Nope', async () =>
            assert.deepStrictEqual(await definition(41, 'Qty'), ['prog.clw:7']));
        test('TQ:Amt, a field the typed QUEUE takes from its type, still answers', async () =>
            assert.notDeepStrictEqual(await definition(30, 'Amt'), []));
        test('GP:Fld, a field the typed GROUP takes from its type, still answers', async () =>
            assert.notDeepStrictEqual(await definition(31, 'Fld'), []));
        test('Glo:Var, a global whose label holds a colon', async () =>
            assert.deepStrictEqual(await definition(32, 'Var'), ['prog.clw:19']));
        test('Own:C, a procedure whose name holds a colon', async () =>
            assert.notDeepStrictEqual(await definition(33, 'Own'), []));
        test('Nope, the plain local, from its procedure', async () =>
            assert.deepStrictEqual(await definition(40, 'Nope'), ['prog.clw:35']));
    });
});

/**
 * A label that is literally `PRE:Name` beside a PRE'd structure with no field Name: the use is
 * that label. Compiled and run on Clarion 10 and 12: `X = REC:Nope` gives the EQUATE's 3 (or
 * the variable's value), and `X = COLOR:Red` beside `Cg GROUP,PRE(COLOR)` gives the built-in
 * equate's 255.
 */
const LABELLED: Record<string, string[]> = {
    'equates.clw': [
        'COLOR:Red        EQUATE(0FFh)',                        // 0
    ],
    'eq.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        'Work       PROCEDURE()',                               // 2
        '  END',                                                // 3
        'Rec      GROUP,PRE(REC)',                              // 4
        'Qty        LONG',                                      // 5
        '         END',                                         // 6
        'REC:Nope EQUATE(3)',                                   // 7
        'Cg       GROUP,PRE(COLOR)',                            // 8
        'Fc         LONG',                                      // 9
        '         END',                                         // 10
        'X        LONG',                                        // 11
        '  CODE',                                               // 12
        '  X = REC:Nope',                                       // 13
        '  X = COLOR:Red',                                      // 14
        'Work     PROCEDURE()',                                 // 15
        'Nope       LONG',                                      // 16
        '  CODE',                                               // 17
        '  X = REC:Nope',                                       // 18
        '  X = COLOR:Red',                                      // 19
    ],
    'var.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        'Work       PROCEDURE()',                               // 2
        '  END',                                                // 3
        'Rec      GROUP,PRE(REC)',                              // 4
        'Qty        LONG',                                      // 5
        '         END',                                         // 6
        'REC:Nope LONG',                                        // 7
        '  CODE',                                               // 8
        '  REC:Nope = 7',                                       // 9
        'Work     PROCEDURE()',                                 // 10
        'Nope       LONG',                                      // 11
        '  CODE',                                               // 12
        '  REC:Nope = 8',                                       // 13
    ],
    'lib.inc': [
        "    MODULE('libmod.clw')",                             // 0
        'REC:Lib      PROCEDURE()',                             // 1
        '    END',                                              // 2
    ],
    'libmod.clw': [
        '  MEMBER()',                                           // 0
        '  MAP',                                                // 1
        '  END',                                                // 2
        'REC:Lib  PROCEDURE()',                                 // 3
        '  CODE',                                               // 4
    ],
    'proc.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        'Work       PROCEDURE()',                               // 2
        'REC:Run    PROCEDURE()',                               // 3
        "    INCLUDE('lib.inc'),ONCE",                          // 4
        '  END',                                                // 5
        'Rec      GROUP,PRE(REC)',                              // 6
        'Qty        LONG',                                      // 7
        '         END',                                         // 8
        '  CODE',                                               // 9
        '  REC:Run()',                                          // 10
        '  REC:Lib()',                                          // 11
        'Work     PROCEDURE()',                                 // 12
        'Run        LONG',                                      // 13
        '  CODE',                                               // 14
        '  REC:Run()',                                          // 15
        '  REC:Lib()',                                          // 16
        'REC:Run  PROCEDURE()',                                 // 17
        '  CODE',                                               // 18
    ],
};

suite('#972 - a label written PRE:Name beside a PRE\'d structure without that field', () => {
    let fx: ReferencesFixture;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(LABELLED, { app: ['eq.clw', 'var.clw', 'proc.clw', 'libmod.clw'] });
        // equates.clw, as a Clarion install's: implicitly global in every program.
        const equates = fx.open('equates.clw');
        const sm = SolutionManager.getInstance() as unknown as { getEquatesPath: () => string; getEquatesTokens: () => unknown };
        sm.getEquatesPath = () => decodeURIComponent(equates.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        sm.getEquatesTokens = () => TokenCache.getInstance().getTokens(equates);
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const at = (file: string, line: number, text: string) => {
        const i = LABELLED[file][line].indexOf(text);
        assert.ok(i >= 0, `no "${text}" on ${file}:${line}`);
        return { line, character: i + 1 };
    };
    async function definition(file: string, line: number, text: string): Promise<string[]> {
        const def = definitionLocations(await new DefinitionProvider().provideDefinition(fx.open(file), at(file, line, text)));
        return def.map(l => `${fileOf(l.file)}:${l.line}`).sort();
    }
    async function hovered(file: string, line: number, text: string): Promise<string[]> {
        const hover = await new HoverProvider().provideHover(fx.open(file), at(file, line, text));
        return hover ? hoverLocations(hover).map(l => `${fileOf(l.file)}:${l.line}`).sort() : [];
    }
    async function refs(file: string, line: number, text: string): Promise<string[]> {
        const locations = await new ReferencesProvider().provideReferences(fx.open(file), at(file, line, text), { includeDeclaration: true });
        return (locations ?? []).map(l => place(l.uri, l.range.start.line, l.range.start.character)).sort();
    }
    async function renamed(file: string, line: number, text: string): Promise<string[]> {
        const edit = await new RenameProvider().provideRename(fx.open(file), at(file, line, text), 'Renamed');
        const out: string[] = [];
        for (const change of (edit?.documentChanges ?? []) as any[]) {
            for (const e of change.edits) out.push(place(change.textDocument.uri, e.range.start.line, e.range.start.character));
        }
        for (const [uri, edits] of Object.entries(edit?.changes ?? {})) {
            for (const e of edits) out.push(place(uri, e.range.start.line, e.range.start.character));
        }
        return out.sort();
    }

    // [what, file, use line, declaration, every place the label is written]
    const CASES: Array<[string, string, number, string, string[]]> = [
        ['REC:Nope EQUATE, from PROGRAM code', 'eq.clw', 13, 'eq.clw:7', ['eq.clw:13:6', 'eq.clw:18:6', 'eq.clw:7:0']],
        ['REC:Nope EQUATE, from a procedure with a local Nope', 'eq.clw', 18, 'eq.clw:7', ['eq.clw:13:6', 'eq.clw:18:6', 'eq.clw:7:0']],
        ['REC:Nope LONG, from PROGRAM code', 'var.clw', 9, 'var.clw:7', ['var.clw:13:2', 'var.clw:7:0', 'var.clw:9:2']],
        ['REC:Nope LONG, from a procedure with a local Nope', 'var.clw', 13, 'var.clw:7', ['var.clw:13:2', 'var.clw:7:0', 'var.clw:9:2']],
    ];
    for (const [what, file, line, decl, places] of CASES) {
        for (const [where, cursor] of [['the name', 'Nope'], ['the prefix', 'REC']]) {
            test(`${what}, cursor on ${where}: Go to Definition`, async () =>
                assert.deepStrictEqual(await definition(file, line, cursor), [decl]));
            test(`${what}, cursor on ${where}: hover`, async () =>
                assert.deepStrictEqual(await hovered(file, line, cursor), [decl]));
            test(`${what}, cursor on ${where}: Find All References`, async () =>
                assert.deepStrictEqual(await refs(file, line, cursor), places));
            test(`${what}, cursor on ${where}: Rename`, async () =>
                assert.deepStrictEqual(await renamed(file, line, cursor), places));
        }
    }

    for (const [where, line] of [['PROGRAM code', 14], ['a procedure', 19]] as Array<[string, number]>) {
        test(`the built-in COLOR:Red beside Cg GROUP,PRE(COLOR), from ${where}: Go to Definition reaches equates.clw`, async () =>
            assert.deepStrictEqual(await definition('eq.clw', line, 'Red'), ['equates.clw:0']));
        test(`the built-in COLOR:Red beside Cg GROUP,PRE(COLOR), from ${where}: hover reaches equates.clw`, async () =>
            assert.deepStrictEqual(await hovered('eq.clw', line, 'Red'), ['equates.clw:0']));
    }

    // A procedure named REC:Run (prototyped in the MAP) or REC:Lib (a MODULE prototype in an
    // INCLUDEd file), called beside Rec GROUP,PRE(REC): F12 reaches the procedure - its
    // prototype or its body - and never the GROUP; References lists every call.
    const PROCS: Array<[string, number, string[], string[]]> = [
        ['REC:Run, prototyped in the MAP, from PROGRAM code', 10, ['proc.clw:17', 'proc.clw:3'], ['proc.clw:10:2', 'proc.clw:15:2']],
        ['REC:Run, prototyped in the MAP, from a procedure with a local Run', 15, ['proc.clw:17', 'proc.clw:3'], ['proc.clw:10:2', 'proc.clw:15:2']],
        ['REC:Lib, a MODULE prototype in an INCLUDE, from PROGRAM code', 11, ['lib.inc:1', 'libmod.clw:3'], ['proc.clw:11:2', 'proc.clw:16:2']],
        ['REC:Lib, a MODULE prototype in an INCLUDE, from a procedure', 16, ['lib.inc:1', 'libmod.clw:3'], ['proc.clw:11:2', 'proc.clw:16:2']],
    ];
    for (const [what, line, targets, calls] of PROCS) {
        const word = LABELLED['proc.clw'][line].trim().replace('()', '').split(':')[1];
        test(`${what}: Go to Definition reaches the procedure`, async () => {
            const found = await definition('proc.clw', line, word);
            assert.ok(found.length > 0 && found.every(f => targets.includes(f)), JSON.stringify(found));
        });
        test(`${what}: Find All References lists every call`, async () => {
            const found = await refs('proc.clw', line, word);
            for (const call of calls) assert.ok(found.includes(call), `${call} missing from ${JSON.stringify(found)}`);
        });
    }
});

/**
 * A PRE'd GROUP holding a LIKE(T) field: the outer prefix reaches T's fields flat (`LG:A`, Clarion
 * 10 and 12), so a name the GROUP's own lines do not declare may still be valid, and #972 keeps
 * the answer it had before. That answer is wrong for `LG:A` - the GROUP's line where it should
 * be T's field, and no hover card - and is #1019; these tests pin it so #972 makes it no worse.
 * Valid shapes only: an unknown name beside a LIKE field is not pinned.
 */
const WITH_LIKE: Record<string, string[]> = {
    'withlike.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        '  END',                                                // 2
        'GrpT     GROUP,TYPE',                                  // 3
        'A          LONG',                                      // 4
        '         END',                                         // 5
        'Lg       GROUP,PRE(LG)',                               // 6  LIKE
        'Qty        LONG',                                      // 7
        'Inner      LIKE(GrpT)',                                // 8
        '         END',                                         // 9
        'Lw       GROUP,PRE(LW)',                               // 10 like, lower case
        'Inner      like(GrpT)',                                // 11
        '         END',                                         // 12
        'Ln       GROUP,PRE(LN)',                               // 13 LIKE in a nested GROUP
        'Sub        GROUP',                                     // 14
        'Inner        LIKE(GrpT)',                              // 15
        '           END',                                       // 16
        '         END',                                         // 17
        'Ll       GROUP,PRE(LL)',                               // 18 a field labelled Like
        'Like       LONG',                                      // 19
        '         END',                                         // 20
        '  CODE',                                               // 21
        '  LG:A = 1',                                           // 22
        '  LG:Inner.A = 2',                                     // 23
        '  LW:A = 3',                                           // 24
        '  LN:A = 4',                                           // 25
        '  LL:Like = 5',                                        // 26
    ],
};

suite('#972 - a PRE\'d GROUP holding a LIKE(T) field', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(WITH_LIKE);
        doc = fx.open('withlike.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    /** The cursor one character into the last occurrence of `text` on `line`. */
    const position = (line: number, text: string) => ({ line, character: WITH_LIKE['withlike.clw'][line].lastIndexOf(text) + 1 });
    const definition = async (line: number, text: string) =>
        definitionLocations(await new DefinitionProvider().provideDefinition(doc, position(line, text))).map(l => `${fileOf(l.file)}:${l.line}`);
    const hovered = async (line: number, text: string) => {
        const hover = await new HoverProvider().provideHover(doc, position(line, text));
        return hover ? hoverLocations(hover).map(l => `${fileOf(l.file)}:${l.line}`) : [];
    };

    // [what, line, cursor text, Go to Definition, hover]
    const CASES: Array<[string, number, string, string[], string[]]> = [
        ['LG:A, a field LIKE(GrpT) brings in (#1019: should be GrpT\'s A)', 22, 'A', ['withlike.clw:6'], []],
        ['LG:Inner.A, through the LIKE field by name', 23, 'A', ['withlike.clw:4'], ['withlike.clw:4']],
        ['LG:Inner.A, the LIKE field itself', 23, 'Inner', ['withlike.clw:8'], ['withlike.clw:8']],
        ['LW:A, a like in lower case (#1019)', 24, 'A', ['withlike.clw:10'], []],
        ['LN:A, a LIKE in a nested GROUP (#1019)', 25, 'A', ['withlike.clw:13'], []],
        ['LL:Like, a field labelled Like', 26, 'Like', ['withlike.clw:19'], ['withlike.clw:19']],
    ];
    for (const [what, line, text, f12, hover] of CASES) {
        test(`${what}: Go to Definition`, async () => assert.deepStrictEqual(await definition(line, text), f12));
        test(`${what}: hover`, async () => assert.deepStrictEqual(await hovered(line, text), hover));
    }
});

