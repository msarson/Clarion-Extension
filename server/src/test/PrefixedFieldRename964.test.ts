/**
 * #964 - Rename on a prefixed field written with its prefix (`REC:Qty`).
 *
 * The rename rewrites the field's name only: `REC:Qty` becomes `REC:NewQty` at a use and `Qty`
 * becomes `NewQty` at the declaration. So the range offered when the rename starts must be the
 * field's name only. Offered the whole `REC:Qty`, a user who kept the prefix typed `REC:NewQty`
 * and got `REC:REC:NewQty`. The same holds for a QUEUE's and a FILE record's prefixed fields.
 *
 * A field's label cannot carry its prefix, so a new name with a colon is refused for a prefixed
 * field. A procedure whose own label holds a colon (#922) is not a prefixed field: its whole
 * name is offered, and it can be renamed to another colon name.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const SOURCE = [
    '  PROGRAM',                                           // 0
    '  MAP',                                               // 1
    'Own:C PROCEDURE()',                                   // 2
    '  END',                                               // 3
    'Rec      GROUP,PRE(REC)',                             // 4
    'Qty        LONG',                                     // 5
    '         END',                                        // 6
    'Que      QUEUE,PRE(QUE)',                             // 7
    'Cnt        LONG',                                     // 8
    '         END',                                        // 9
    "Pers     FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE",    // 10
    'Record     RECORD',                                   // 11
    'Code         LONG',                                   // 12
    '           END',                                      // 13
    '         END',                                        // 14
    '  CODE',                                              // 15
    '  REC:Qty = 1',                                       // 16
    '  Rec.Qty = 2',                                       // 17
    '  QUE:Cnt = 3',                                       // 18
    '  PER:Code = 4',                                      // 19
    '  Own:C()',                                           // 20
    '',                                                    // 21
    'Own:C PROCEDURE()',                                   // 22
    '  CODE',                                              // 23
];

type Edit = { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string };

suite('#964 - Rename on a prefixed field offers and rewrites the field name only', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'prog.clw': SOURCE });
        doc = fx.open('prog.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    /** The cursor one character into the first `text` on `line`; a `text` ending in `(` or a space puts it on the character before that. */
    const at = (line: number, text: string) => {
        const i = SOURCE[line].indexOf(text);
        assert.ok(i >= 0, `no "${text}" on line ${line}`);
        return { line, character: /[( ]$/.test(text) ? i + text.length - 2 : i + 1 };
    };

    /** The text of the range prepareRename offers. */
    async function offered(line: number, text: string): Promise<string> {
        const range = await new RenameProvider().prepareRename(doc, at(line, text));
        assert.ok(range, 'a range is offered');
        assert.strictEqual(range!.start.line, line, 'the range is on the cursor line');
        assert.strictEqual(range!.end.line, line, 'the range is on the cursor line');
        return SOURCE[line].slice(range!.start.character, range!.end.character);
    }

    /** Every line the rename changes, as `line: text` after the edits are applied. */
    async function renamed(line: number, text: string, newName: string): Promise<string[]> {
        const edit = await new RenameProvider().provideRename(doc, at(line, text), newName);
        const edits = [
            ...Object.values(edit?.changes ?? {}).flat(),
            ...((edit?.documentChanges ?? []) as any[]).flatMap(c => c.edits ?? []),
        ] as Edit[];
        const out = [...SOURCE];
        edits.sort((a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character);
        for (const e of edits) {
            const l = out[e.range.start.line];
            out[e.range.start.line] = l.slice(0, e.range.start.character) + e.newText + l.slice(e.range.end.character);
        }
        return out.map((l, i) => (l !== SOURCE[i] ? `${i}: ${l.trim()}` : '')).filter(Boolean);
    }

    const QTY = ['5: NewQty        LONG', '16: REC:NewQty = 1', '17: Rec.NewQty = 2'];

    suite('the range offered is the field name', () => {
        test('from the declaration', async () => assert.strictEqual(await offered(5, 'Qty'), 'Qty'));
        test('from a REC:Qty use, cursor on the field', async () => assert.strictEqual(await offered(16, 'Qty'), 'Qty'));
        test('from a REC:Qty use, cursor on the prefix', async () => assert.strictEqual(await offered(16, 'REC'), 'Qty'));
        test('from a Rec.Qty use', async () => assert.strictEqual(await offered(17, 'Qty'), 'Qty'));
        test('from a QUE:Cnt use (QUEUE)', async () => assert.strictEqual(await offered(18, 'Cnt'), 'Cnt'));
        test('from a PER:Code use (FILE record)', async () => assert.strictEqual(await offered(19, 'Code'), 'Code'));
    });

    suite('Rename to a plain name keeps the prefix at each prefixed use', () => {
        test('from the declaration', async () => assert.deepStrictEqual(await renamed(5, 'Qty', 'NewQty'), QTY));
        test('from a REC:Qty use, cursor on the field', async () => assert.deepStrictEqual(await renamed(16, 'Qty', 'NewQty'), QTY));
        test('from a REC:Qty use, cursor on the prefix', async () => assert.deepStrictEqual(await renamed(16, 'REC', 'NewQty'), QTY));
        test('from a QUE:Cnt use', async () =>
            assert.deepStrictEqual(await renamed(18, 'Cnt', 'NewCnt'), ['8: NewCnt        LONG', '18: QUE:NewCnt = 3']));
        test('from a PER:Code use', async () =>
            assert.deepStrictEqual(await renamed(19, 'Code', 'NewCode'), ['12: NewCode         LONG', '19: PER:NewCode = 4']));
    });

    suite('a new name holding a colon is refused for a prefixed field', () => {
        for (const [line, text] of [[16, 'Qty'], [5, 'Qty'], [18, 'Cnt']] as Array<[number, string]>) {
            test(`from line ${line} (${text})`, async () => {
                await assert.rejects(
                    new RenameProvider().provideRename(doc, at(line, text), `REC:New${text}`),
                    (e: Error) => /cannot include its prefix/i.test(e.message),
                );
            });
        }
    });

    suite('a procedure whose label holds a colon (#922) keeps its whole name', () => {
        test('the range offered is the whole Own:C, from a call and from the body', async () => {
            assert.strictEqual(await offered(20, 'C('), 'Own:C');
            assert.strictEqual(await offered(22, 'C '), 'Own:C');
        });
        test('Rename to another colon name rewrites the prototype, the call and the body', async () => {
            assert.deepStrictEqual(await renamed(20, 'C(', 'Own:D'), ['2: Own:D PROCEDURE()', '20: Own:D()', '22: Own:D PROCEDURE()']);
        });
    });
});

/**
 * The declaration in a file that is not open (an INCLUDEd .inc), and a field of a GROUP nested in
 * a FILE's RECORD, which takes the FILE's prefix (#966).
 */
const INCLUDED: Record<string, string[]> = {
    'defs.inc': [
        'Stk      GROUP,PRE(STK)',                             // 0
        'Level      LONG',                                     // 1
        '         END',                                        // 2
    ],
    'main.clw': [
        '  PROGRAM',                                           // 0
        '  MAP',                                               // 1
        '  END',                                               // 2
        "  INCLUDE('defs.inc'),ONCE",                          // 3
        "Cust     FILE,DRIVER('TOPSPEED'),PRE(CUS),CREATE",    // 4
        'Record     RECORD',                                   // 5
        'Addr         GROUP',                                  // 6
        'Street         STRING(20)',                           // 7
        '             END',                                    // 8
        '           END',                                      // 9
        '         END',                                        // 10
        '  CODE',                                              // 11
        '  STK:Level = 1',                                     // 12
        "  CUS:Street = 'a'",                                  // 13
    ],
};

suite('#964 - a prefixed field declared in an INCLUDE, and one nested in a FILE record', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(INCLUDED);
        doc = fx.open('main.clw'); // defs.inc is never opened: its tokens come from the closed-file cache
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const MAIN = INCLUDED['main.clw'];
    const at = (line: number, text: string) => ({ line, character: MAIN[line].indexOf(text) + 1 });

    async function offered(line: number, text: string): Promise<string> {
        const range = await new RenameProvider().prepareRename(doc, at(line, text));
        assert.ok(range, 'a range is offered');
        return MAIN[line].slice(range!.start.character, range!.end.character);
    }

    /** Every edit, as `file:line: text` after the edits are applied to that file. */
    async function renamed(line: number, text: string, newName: string): Promise<string[]> {
        const edit = await new RenameProvider().provideRename(doc, at(line, text), newName);
        const changes = ((edit?.documentChanges ?? []) as any[]).map(c => ({ uri: c.textDocument.uri as string, edits: c.edits as Edit[] }));
        for (const [uri, edits] of Object.entries(edit?.changes ?? {})) changes.push({ uri, edits: edits as Edit[] });
        const out: string[] = [];
        for (const { uri, edits } of changes) {
            const file = decodeURIComponent(uri).replace(/\\/g, '/').split('/').pop()!.toLowerCase();
            const lines = [...INCLUDED[file]];
            for (const e of [...edits].sort((a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character)) {
                const l = lines[e.range.start.line];
                lines[e.range.start.line] = l.slice(0, e.range.start.character) + e.newText + l.slice(e.range.end.character);
            }
            lines.forEach((l, i) => { if (l !== INCLUDED[file][i]) out.push(`${file}:${i}: ${l.trim()}`); });
        }
        return out.sort();
    }

    test('STK:Level, declared in the INCLUDE: the range offered is Level', async () =>
        assert.strictEqual(await offered(12, 'Level'), 'Level'));
    test('STK:Level: a new name holding a colon is refused', async () =>
        assert.rejects(new RenameProvider().provideRename(doc, at(12, 'Level'), 'STK:NewLevel'),
            (e: Error) => /cannot include its prefix/i.test(e.message)));

    test('CUS:Street, in a GROUP in the FILE record: the range offered is Street', async () =>
        assert.strictEqual(await offered(13, 'Street'), 'Street'));
    test('CUS:Street: Rename to NewStreet rewrites the declaration and the use', async () =>
        assert.deepStrictEqual(await renamed(13, 'Street', 'NewStreet'), ["main.clw:13: CUS:NewStreet = 'a'", 'main.clw:7: NewStreet         STRING(20)']));
});
