/**
 * #929 - a bare statement call to a procedure whose name ends in a colon.
 *
 * A label may end in a colon, so `Name:` alone on a line in code can be a call to a procedure
 * named `Name:`. Compiled on Clarion 10.0.12567: with `Name: PROCEDURE()` prototyped, the
 * statements `  Name:`, `  Name:()`, `  Rpt::` and `  Name: ; Other()` build and run the
 * procedure; with nothing declared, `  NoSuch:` is `Unknown procedure label`.
 *
 * One program and one MEMBER module call, as bare statements, a plain procedure and one whose
 * name ends in a colon, in each arrangement a prototype and a body can take (as in
 * ColonProcedureNavigation922.test.ts). The colon name must answer what the plain name beside
 * it answers in Go to Definition, hover, Go to Implementation and Find All References.
 *
 * Guards: a statement label, a routine label and a field equate that end in a colon, and data
 * with a prefix, answer what they answered before.
 */
import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

/** [arrangement, plain name, name ending in a colon]. */
const PAIRS: Array<[string, string, string]> = [
    ['prototype in the program\'s own MAP', 'OwnP', 'Own:'],
    ['prototype in the program\'s own MAP, two colons', 'TwoP', 'Two::'],
    ['prototype in a MODULE block of the MAP', 'ModP', 'Mod:'],
    ['MODULE prototype in a library include nobody includes', 'LibP', 'Lib:'],
    ['body nothing prototypes, in an include on the search path', 'BodyP', 'Body:'],
];
const CALLS = PAIRS.flatMap(([, plain, colon]) => [plain, colon]);

const FILES: Record<string, string[]> = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        'OwnP PROCEDURE()',
        'Own: PROCEDURE()',
        'TwoP PROCEDURE()',
        'Two:: PROCEDURE()',
        "    MODULE('mod.clw')",
        'ModP PROCEDURE()',
        'Mod: PROCEDURE()',
        '    END',
        "    MODULE('caller.clw')",
        'Caller PROCEDURE()',
        '    END',
        '  END',
        'Glo:Var   LONG',
        '  CODE',
        ...CALLS.map(c => `  ${c}`),
        '',
        'OwnP PROCEDURE()',
        '  CODE',
        'Own: PROCEDURE()',
        '  CODE',
        'TwoP PROCEDURE()',
        '  CODE',
        'Two:: PROCEDURE()',
        '  CODE',
    ],
    'mod.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'ModP PROCEDURE()', '  CODE', 'Mod: PROCEDURE()', '  CODE'],
    'lib.inc': ["  MODULE('libmod.clw')", 'LibP PROCEDURE()', 'Lib: PROCEDURE()', '  END'],
    'libmod.clw': ['  MEMBER()', '  MAP', '  END', 'LibP PROCEDURE()', '  CODE', 'Lib: PROCEDURE()', '  CODE'],
    'bodies.inc': ['BodyP PROCEDURE()', '  CODE', 'Body: PROCEDURE()', '  CODE'],
    'caller.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Caller PROCEDURE()',
        'Window    WINDOW(\'Test\'),AT(,,100,100)',
        '            BUTTON(\'Ok\'),AT(1,1),USE(?Ok:)',
        '          END',
        '  CODE',
        ...CALLS.map(c => `  ${c}`),
        '  Own:()',
        '  Own:   ! a note',
        '  Glo:Var = 1',
        '  DISPLAY(?Ok:)',
        '  GOTO Skip:',
        'Skip:',
        '  DO Tidy:',
        '  No:',
        'Tidy: ROUTINE',
        '  EXIT',
    ],
};

/** `file:line` of the nth line (0-based) of a file that reads exactly `text`. */
function at(file: string, text: string, nth = 0): string {
    let seen = 0;
    for (let i = 0; i < FILES[file].length; i++) {
        if (FILES[file][i] === text && seen++ === nth) return `${file}:${i}`;
    }
    throw new Error(`no line "${text}" (#${nth}) in ${file}`);
}

/** Every indented line of a source file whose statement names the procedure: its calls. */
function uses(name: string): string[] {
    const word = new RegExp(`^\\s+${name}(\\(\\))?(\\s*!.*)?$`);
    const found: string[] = [];
    for (const [file, lines] of Object.entries(FILES)) {
        lines.forEach((text, i) => { if (word.test(text)) found.push(`${file}:${i}`); });
    }
    return found;
}

interface Answers { f12: string[]; hover: string[] | null; impl: string[]; refs: string[] }

suite('A bare statement call to a procedure whose name ends in a colon (#929)', () => {
    let fx: DiskSolution;
    const docs = new Map<string, TextDocument>();
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = createDiskSolution(FILES);
        await StructureDeclarationIndexer.getInstance().buildIndex(fx.root);
        for (const file of ['prog.clw', 'caller.clw']) docs.set(file, fx.open(file));
    });
    suiteTeardown(async () => {
        await (StructureDeclarationIndexer.getInstance() as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        fx.dispose();
        setServerInitialized(false);
    });

    const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
    const shown = (locations: Array<{ file: string; line: number }>) => locations.map(l => `${path.basename(l.file)}:${l.line}`);

    /** The four answers for `word` on a line, the cursor `offset` characters into the word. */
    function ask(file: string, lineText: string, word: string, offset = 1): Promise<Answers> {
        const key = `${file}|${lineText}|${word}|${offset}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const doc = docs.get(file)!;
                const line = FILES[file].indexOf(lineText);
                assert.ok(line >= 0, `no line "${lineText}" in ${file}`);
                const position = { line, character: lineText.indexOf(word) + offset };
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const hover = await new HoverProvider().provideHover(doc, position);
                const impl = await new ImplementationProvider().provideImplementation(doc, position);
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                return {
                    f12: shown(definitionLocations(def)),
                    hover: hover ? shown(hoverLocations(hover)) : null,
                    impl: shown(definitionLocations(impl)),
                    refs: (refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(),
                };
            })();
            memo.set(key, pending);
        }
        return pending;
    }
    const call = (file: string, name: string, offset = 1) => ask(file, `  ${name}`, name, offset);

    /** What every feature must answer for a procedure, by arrangement. */
    function expected(name: string): Answers {
        const proto = `${name} PROCEDURE()`;
        const calls = uses(name);
        const whole = (prototype: string, body: string): Answers => ({
            f12: [prototype], hover: [prototype, body], impl: [body], refs: [...calls, prototype, body].sort(),
        });
        switch (name.slice(0, 3)) {
            case 'Own': case 'Two': return whole(at('prog.clw', proto, 0), at('prog.clw', proto, 1));
            case 'Mod': return whole(at('prog.clw', proto), at('mod.clw', proto));
            case 'Lib': return whole(at('lib.inc', proto), at('libmod.clw', proto));
            default: {
                const body = at('bodies.inc', proto);
                return { f12: [body], hover: [body], impl: [body], refs: [...calls, body].sort() };
            }
        }
    }

    const FEATURES: Array<[keyof Answers, string]> = [
        ['f12', 'Go to Definition'], ['hover', 'hover'], ['impl', 'Go to Implementation'], ['refs', 'Find All References'],
    ];

    for (const [arrangement, plain, colon] of PAIRS) {
        for (const file of ['prog.clw', 'caller.clw']) {
            const from = file === 'prog.clw' ? 'the program' : 'a MEMBER module';
            for (const [feature, label] of FEATURES) {
                test(`guard: ${label}, ${arrangement}, plain name called from ${from}`, async () => {
                    assert.deepStrictEqual((await call(file, plain))[feature], expected(plain)[feature]);
                });
                test(`${label}, ${arrangement}, name ending in a colon called from ${from}`, async () => {
                    assert.deepStrictEqual((await call(file, colon))[feature], expected(colon)[feature]);
                });
            }
        }
    }

    test('the cursor on the colon itself, and after it', async () => {
        for (const [, , colon] of PAIRS) {
            for (const offset of [colon.length - 1, colon.length]) {
                assert.deepStrictEqual(await call('caller.clw', colon, offset), expected(colon), `${colon} at offset ${offset}`);
            }
        }
    });

    test('with parentheses, and with a comment after it', async () => {
        const want = expected('Own:');
        assert.deepStrictEqual(await ask('caller.clw', '  Own:()', 'Own:'), want);
        assert.deepStrictEqual(await ask('caller.clw', '  Own:   ! a note', 'Own:'), want);
    });

    test('from the prototype line and from the body line the list is the same', async () => {
        const want = expected('Own:').refs;
        assert.deepStrictEqual((await ask('prog.clw', 'Own: PROCEDURE()', 'Own:')).refs, want);
    });

    test('Rename from a call edits what Find All References lists, the whole name with its colon', async () => {
        for (const [, plain, colon] of PAIRS) {
            for (const name of [plain, colon]) {
                const doc = docs.get('caller.clw')!;
                const line = FILES['caller.clw'].indexOf(`  ${name}`);
                const position = { line, character: 3 };
                const renamer = new RenameProvider();
                await renamer.prepareRename(doc, position);
                const edit = await renamer.provideRename(doc, position, 'Renamed');
                const edits: string[] = [];
                const take = (uri: string, e: { range: { start: { line: number; character: number }; end: { character: number } } }) => {
                    edits.push(show(uri, e.range.start.line));
                    assert.strictEqual(e.range.end.character - e.range.start.character, name.length, `${name}: the edit covers the name`);
                };
                for (const [uri, list] of Object.entries(edit?.changes ?? {})) for (const e of list) take(uri, e);
                for (const change of (edit?.documentChanges ?? []) as any[]) {
                    for (const e of change.edits ?? []) take(change.textDocument.uri, e);
                }
                assert.deepStrictEqual(edits.sort(), expected(name).refs, name);
            }
        }
    });

    // Guards: what ends in a colon and is not a call keeps its answers.

    test('guard: a statement label that ends in a colon, at its line and at its GOTO', async () => {
        const label = at('caller.clw', 'Skip:');
        const jump = at('caller.clw', '  GOTO Skip:');
        const atLabel = await ask('caller.clw', 'Skip:', 'Skip:', 1);
        const atJump = await ask('caller.clw', '  GOTO Skip:', 'Skip:');
        assert.deepStrictEqual(atJump.f12, [label]);
        assert.deepStrictEqual(atJump.impl, []);
        assert.deepStrictEqual(atLabel.impl, []);
        assert.deepStrictEqual(atJump.refs, [label, jump].sort());
        assert.deepStrictEqual(atLabel.refs, [label, jump].sort());
    });

    test('guard: a routine whose label ends in a colon', async () => {
        const routine = at('caller.clw', 'Tidy: ROUTINE');
        const a = await ask('caller.clw', '  DO Tidy:', 'Tidy:');
        assert.deepStrictEqual(a.f12, [routine]);
        assert.deepStrictEqual(a.refs, [at('caller.clw', '  DO Tidy:'), routine].sort());
    });

    test('guard: a field equate that ends in a colon is not a call', async () => {
        const a = await ask('caller.clw', '  DISPLAY(?Ok:)', 'Ok:');
        assert.deepStrictEqual(a.impl, []);
        assert.ok(!a.f12.some(l => /PROCEDURE/.test(l)), JSON.stringify(a));
    });

    test('guard: a prefixed variable keeps its declaration', async () => {
        const decl = at('prog.clw', 'Glo:Var   LONG');
        const a = await ask('caller.clw', '  Glo:Var = 1', 'Glo:Var');
        assert.deepStrictEqual(a.f12, [decl]);
        assert.deepStrictEqual(a.impl, []);
        assert.deepStrictEqual(a.refs, [decl, at('caller.clw', '  Glo:Var = 1')].sort());
    });

    test('guard: a bare word ending in a colon that nothing declares stays empty', async () => {
        assert.deepStrictEqual(await ask('caller.clw', '  No:', 'No:'), { f12: [], hover: null, impl: [], refs: [] });
    });
});

/**
 * #929 - what follows the colon. `LongPrefix:Field` is a prefixed variable even when a
 * procedure is named `LongPrefix:`; indented, both start with the tokens `LongPrefix` and `:`.
 * And two overloads of a name ending in a colon: each call is listed with its own.
 */
suite('A name ending in a colon is not the prefix of a longer name (#929)', () => {
    const PROG = [
        '  PROGRAM',                                    // 0
        '  MAP',                                        // 1
        'LongPrefix: PROCEDURE()',                      // 2
        'Over: PROCEDURE()',                            // 3
        'Over: PROCEDURE(LONG pValue)',                 // 4
        'Caller PROCEDURE()',                           // 5
        '  END',                                        // 6
        'LongPrefix:Field LONG',                        // 7
        'X         LONG',                               // 8
        '  CODE',                                       // 9
        '  Caller()',                                   // 10
        '',                                             // 11
        'Caller PROCEDURE()',                           // 12
        '  CODE',                                       // 13
        '  LongPrefix:',                                // 14
        '  LongPrefix:()',                              // 15
        '  LongPrefix: ; Caller()',                     // 16
        '  LongPrefix:Field = 1',                       // 17
        '  X = LongPrefix:Field',                       // 18
        '  Over:()',                                    // 19
        '  Over:(X)',                                   // 20
        '',                                             // 21
        'LongPrefix: PROCEDURE()',                      // 22
        '  CODE',                                       // 23
        'Over: PROCEDURE()',                            // 24
        '  CODE',                                       // 25
        'Over: PROCEDURE(LONG pValue)',                 // 26
        '  CODE',                                       // 27
    ];
    let fx: DiskSolution;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = createDiskSolution({ 'prog.clw': PROG });
        await StructureDeclarationIndexer.getInstance().buildIndex(fx.root);
        doc = fx.open('prog.clw');
    });
    suiteTeardown(async () => {
        await (StructureDeclarationIndexer.getInstance() as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        fx.dispose();
        setServerInitialized(false);
    });

    const refsAt = async (line: number, character = 3) =>
        ((await new ReferencesProvider().provideReferences(doc, { line, character }, { includeDeclaration: true })) ?? [])
            .map(l => l.range.start.line).sort((a, b) => a - b);
    const renameAt = async (line: number, character = 3) => {
        const renamer = new RenameProvider();
        await renamer.prepareRename(doc, { line, character });
        const edit = await renamer.provideRename(doc, { line, character }, 'Renamed');
        const lines: number[] = [];
        for (const list of Object.values(edit?.changes ?? {})) for (const e of list) lines.push(e.range.start.line);
        for (const change of (edit?.documentChanges ?? []) as any[]) for (const e of change.edits ?? []) lines.push(e.range.start.line);
        return lines.sort((a, b) => a - b);
    };

    test('the procedure: its calls, with parentheses and before a semicolon, and no prefixed variable', async () => {
        const want = [2, 14, 15, 16, 22];
        for (const line of [14, 15, 16]) assert.deepStrictEqual(await refsAt(line), want, `from line ${line}`);
        assert.deepStrictEqual(await refsAt(2, 1), want, 'from the prototype');
        assert.deepStrictEqual(await renameAt(14), want, 'rename');
    });

    test('guard: the prefixed variable keeps its own list', async () => {
        const want = [7, 17, 18];
        assert.deepStrictEqual(await refsAt(17, 14), want);
        assert.deepStrictEqual(await refsAt(18, 18), want);
        assert.deepStrictEqual(await renameAt(17, 14), want, 'rename');
    });

    test('two overloads of a name ending in a colon: the arguments after the colon are counted', async () => {
        // The overload filter counts a call's arguments from the token it matched, here the
        // colon: `Over:(X)` has one and is left out of the list of the overload that takes none.
        assert.deepStrictEqual(await refsAt(19), [3, 19, 24], 'from the call with no arguments');
        assert.deepStrictEqual(await refsAt(3, 1), [3, 19, 24], 'from its prototype');
    });
});
