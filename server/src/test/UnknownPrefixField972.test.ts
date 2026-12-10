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
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations } from './support/hoverDefinitionAgreement';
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
