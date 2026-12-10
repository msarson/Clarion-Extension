/**
 * #1015 - a field of a PRE'd structure declared in an INCLUDEd file, used as `PRE:Field`.
 *
 *     defs.inc:  Stk      GROUP,PRE(STK)
 *                Level      LONG
 *                         END
 *     main.clw:  INCLUDE('defs.inc'),ONCE ... STK:Level = 1 ... Stk.Level = 2
 *
 * From `STK:Level` (cursor on the field or on the prefix), Find All References listed the
 * declaration and `Stk.Level` but not the `STK:Level` use itself, so Rename left it under the old
 * name and the program no longer built. The include-chain index answered the word as a global
 * named `STK:Level` before the prefixed-field lookup ran. The shape builds on Clarion 10 and 12;
 * a bare `Level` is refused by both ("Unknown identifier").
 *
 * Controls: the same from `Stk.Level` and from the declaration; a PRE'd GROUP in the same file;
 * a plain INCLUDEd global; Go to Definition and hover from `STK:Level`.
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

const FILES: Record<string, string[]> = {
    'defs.inc': [
        'Stk      GROUP,PRE(STK)',       // 0
        'Level      LONG',               // 1
        '         END',                  // 2
    ],
    'plain.inc': [
        'Gv       LONG',                 // 0
    ],
    'main.clw': [
        '  PROGRAM',                     // 0
        '  MAP',                         // 1
        '  END',                         // 2
        "  INCLUDE('defs.inc'),ONCE",    // 3
        "  INCLUDE('plain.inc'),ONCE",   // 4
        'Loc      GROUP,PRE(LOC)',       // 5
        'Qty        LONG',               // 6
        '         END',                  // 7
        '  CODE',                        // 8
        '  STK:Level = 1',               // 9
        '  Stk.Level = 2',               // 10
        '  LOC:Qty = 3',                 // 11
        '  Gv = 4',                      // 12
        '  stk:LEVEL = 5',               // 13  the same field in other letter case
    ],
};

const fileOf = (uri: string) => decodeURIComponent(uri).replace(/\\/g, '/').split('/').pop()!.toLowerCase();
const place = (uri: string, line: number, character: number) => `${fileOf(uri)}:${line}:${character}`;

suite('#1015 - a prefixed use of a field declared in an INCLUDE', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(FILES);
        doc = fx.open('main.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    /** The cursor one character into the first `text` on `line` of `file`. */
    const at = (file: string, line: number, text: string) => {
        const i = FILES[file][line].indexOf(text);
        assert.ok(i >= 0, `no "${text}" on ${file}:${line}`);
        return { line, character: i + 1 };
    };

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

    // The declaration, the prefixed uses (the field after `STK:`, in either case) and the dotted use.
    const LEVEL = ['defs.inc:1:0', 'main.clw:10:6', 'main.clw:13:6', 'main.clw:9:6'];

    suite('Find All References lists the declaration and every use', () => {
        test('from STK:Level, cursor on the field', async () => assert.deepStrictEqual(await refs('main.clw', 9, 'Level'), LEVEL));
        test('from STK:Level, cursor on the prefix', async () => assert.deepStrictEqual(await refs('main.clw', 9, 'STK'), LEVEL));
        test('from stk:LEVEL, the same field in other letter case', async () => assert.deepStrictEqual(await refs('main.clw', 13, 'LEVEL'), LEVEL));
        test('from Stk.Level', async () => assert.deepStrictEqual(await refs('main.clw', 10, 'Level'), LEVEL));
        test('from the declaration', async () => assert.deepStrictEqual(await refs('defs.inc', 1, 'Level'), LEVEL));
    });

    suite('Rename rewrites the declaration and every use', () => {
        test('from STK:Level, cursor on the field', async () => assert.deepStrictEqual(await renamed('main.clw', 9, 'Level'), LEVEL));
        test('from STK:Level, cursor on the prefix', async () => assert.deepStrictEqual(await renamed('main.clw', 9, 'STK'), LEVEL));
        test('from stk:LEVEL, the same field in other letter case', async () => assert.deepStrictEqual(await renamed('main.clw', 13, 'LEVEL'), LEVEL));
        test('from Stk.Level', async () => assert.deepStrictEqual(await renamed('main.clw', 10, 'Level'), LEVEL));
    });

    suite('Go to Definition and hover from STK:Level reach the declaration in the INCLUDE', () => {
        for (const text of ['Level', 'STK']) {
            test(`cursor on ${text}`, async () => {
                const position = at('main.clw', 9, text);
                const def = definitionLocations(await new DefinitionProvider().provideDefinition(doc, position));
                assert.deepStrictEqual(def.map(l => `${fileOf(l.file)}:${l.line}`), ['defs.inc:1']);
                const hover = await new HoverProvider().provideHover(doc, position);
                assert.ok(hover, 'a hover');
                assert.deepStrictEqual(hoverLocations(hover!).map(l => `${fileOf(l.file)}:${l.line}`), ['defs.inc:1']);
                // The card itself is the one the base gave: the field's name and type, the GROUP
                // it belongs to, and its declaration line.
                const md = String((hover as any).contents?.value ?? hover!.contents);
                assert.ok(md.startsWith('**Level** — `LONG`'), md);
                assert.ok(md.includes('🔷 `Stk` field'), md);
                assert.ok(md.includes('```clarion\nLevel      LONG\n```'), md);
            });
        }
    });

    suite('controls', () => {
        test('a PRE\'d GROUP in the same file: LOC:Qty lists the declaration and the use', async () =>
            assert.deepStrictEqual(await refs('main.clw', 11, 'Qty'), ['main.clw:11:6', 'main.clw:6:0']));
        test('a plain INCLUDEd global: Gv lists the declaration and the use', async () =>
            assert.deepStrictEqual(await refs('main.clw', 12, 'Gv'), ['main.clw:12:2', 'plain.inc:0:0']));
    });
});

/**
 * Other prefixed shapes in an INCLUDE: a FILE's RECORD field, a QUEUE field, a FILE whose RECORD
 * carries an empty PRE() (#347's dictionary shape: the field takes the FILE's prefix) and an
 * ITEMIZE equate (#615's ABC shape).
 */
const SHAPES: Record<string, string[]> = {
    'shapes.inc': [
        "Cust     FILE,DRIVER('TOPSPEED'),PRE(CUS),CREATE",     // 0
        'Record     RECORD',                                    // 1
        'Name         STRING(20)',                              // 2
        '           END',                                       // 3
        '         END',                                         // 4
        'Que      QUEUE,PRE(QUE)',                              // 5
        'Cnt        LONG',                                      // 6
        '         END',                                         // 7
        "JCMaster FILE,DRIVER('TOPSPEED'),PRE(JCA),CREATE",     // 8
        'Record     RECORD,PRE()',                              // 9
        'Started      LONG',                                    // 10
        '           END',                                       // 11
        '         END',                                         // 12
        '  ITEMIZE(),PRE(MatchOption)',                         // 13
        'NoCase    EQUATE',                                     // 14
        '  END',                                                // 15
    ],
    'shapes.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        '  END',                                                // 2
        "  INCLUDE('shapes.inc'),ONCE",                         // 3
        '  CODE',                                               // 4
        "  CUS:Name = 'a'",                                     // 5
        '  QUE:Cnt = 1',                                        // 6
        '  JCA:Started = 1',                                    // 7
        '  X# = MatchOption:NoCase',                            // 8
    ],
};

suite('#1015 - other prefixed shapes declared in an INCLUDE', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SHAPES);
        doc = fx.open('shapes.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const CASES: Array<[string, number, string, number]> = [
        ["a FILE's RECORD field (CUS:Name)", 5, 'Name', 2],
        ['a QUEUE field (QUE:Cnt)', 6, 'Cnt', 6],
        ['a field of a RECORD,PRE() in a FILE,PRE(JCA) (JCA:Started)', 7, 'Started', 10],
        ['an ITEMIZE equate (MatchOption:NoCase)', 8, 'NoCase', 14],
    ];
    for (const [what, line, word, declLine] of CASES) {
        const position = () => ({ line, character: SHAPES['shapes.clw'][line].indexOf(word) + 1 });
        const use = `shapes.clw:${line}:${SHAPES['shapes.clw'][line].indexOf(word)}`;
        test(`${what}: Find All References lists the declaration and the use`, async () => {
            const locations = await new ReferencesProvider().provideReferences(doc, position(), { includeDeclaration: true });
            assert.deepStrictEqual((locations ?? []).map(l => place(l.uri, l.range.start.line, l.range.start.character)).sort(),
                [`shapes.inc:${declLine}:0`, use].sort());
        });
        test(`${what}: Go to Definition reaches the declaration`, async () => {
            const def = definitionLocations(await new DefinitionProvider().provideDefinition(doc, position()));
            assert.deepStrictEqual(def.map(l => `${fileOf(l.file)}:${l.line}`), [`shapes.inc:${declLine}`]);
        });
    }
});
