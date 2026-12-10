import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CallHierarchyItem, Diagnostic, Location } from 'vscode-languageserver/node';
import { ClarionTokenizer, Token } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { isCall, validateUnresolvedProcedureCalls } from '../providers/diagnostics/UnresolvedProcedureCallDiagnostics';
import { validateUndeclaredVariables, validateUndeclaredVariablesAsync } from '../providers/diagnostics/UndeclaredVariableDiagnostics';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { ProcedureCallDetector } from '../providers/utils/ProcedureCallDetector';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';

/**
 * #983, #984, #990 - every feature reads a line's statements the same way, as the compiler does.
 *
 * Each shape below compiles and runs on Clarion 10.0.12567 and 12.0.14204 (see the issues'
 * comments). A bare call (a procedure with no parameters, no brackets) is a whole statement: it
 * starts at the start of a line that does not continue the one above, after a column-0 label,
 * after `;`, or after THEN or ELSE; it ends at the end of the line, a comment, `;`, a terminating
 * period (with or without a space before it), or ELSE. ELSIF and OF need a `;` first. A `|`
 * continues the statement onto the next line, so the first word there starts none; a call may
 * have its argument list after the break (`Foo |` then `(1)`).
 */

const CALLS: Array<[string, string[], string]> = [
    ['after THEN, ELSE after it', ['  IF X THEN Foo ELSE Shut(1).'], 'Foo'],
    ['after ELSE, ended by the period', ['  IF X THEN X = 1 ELSE Foo.'], 'Foo'],
    ['after THEN, ended by the period', ['  IF X THEN Foo.'], 'Foo'],
    ['after `OF 1;` in a one-line CASE', ['  CASE X; OF 1; Foo; OF 2; X = 1.'], 'Foo'],
    ['after `OF 2;`, ended by the period', ['  CASE X; OF 1; X = 1; OF 2; Foo.'], 'Foo'],
    ['ended by a period after a space', ['  IF X', '    Foo .'], 'Foo'],
    ['after a column-0 label', ['Lbl  Foo'], 'Foo'],
    ['after a column-0 label, a comment after it', ['Lbl  Foo  ! note'], 'Foo'],
];

/** The line and column of the word `word` in the last line of `code` that holds it. */
function positionOf(code: string[], word: string, firstLine: number): { line: number; character: number } {
    for (let i = code.length - 1; i >= 0; i--) {
        const m = new RegExp(`(?<![A-Za-z0-9_])${word}(?![A-Za-z0-9_])`).exec(code[i]);
        if (m) return { line: firstLine + i, character: m.index };
    }
    throw new Error(`no ${word} in ${JSON.stringify(code)}`);
}

suite('#983/#990 the unresolved-procedure check reads every bare call statement', () => {
    const procedure = (code: string[]) => [
        'Work PROCEDURE()',
        'X        LONG',
        'Loc      LONG',
        '  CODE',
        ...code,
        '  RETURN',
    ].join('\n');
    async function flagged(code: string[]): Promise<string[]> {
        const text = procedure(code);
        const doc = TextDocument.create('file:///t983u.clw', 'clarion', 1, text);
        const tokens = new ClarionTokenizer(text).tokenize();
        const d = await validateUnresolvedProcedureCalls(tokens, doc, name => /^(Shut)$/i.test(name), true, async () => 'unresolved');
        return d.map(x => String(x.message).replace(/^Procedure '/, '').replace(/'.*$/, '')).sort();
    }

    for (const [what, code] of CALLS) {
        test(`a bare call ${what} is flagged`, async () => {
            assert.deepStrictEqual(await flagged(code), ['Foo']);
        });
    }

    test('a call with its argument list after a `|` (`Foo |` then `(1)`) is flagged', async () => {
        assert.deepStrictEqual(await flagged(['  Foo |', '    (1)']), ['Foo']);
    });

    test('both bare calls of a one-line CASE are flagged', async () => {
        assert.deepStrictEqual(await flagged(['  CASE X; OF 1; Foo; OF 2; Bar.']), ['Bar', 'Foo']);
    });

    test('the first word of a continuation line is no call (#990)', async () => {
        assert.deepStrictEqual(await flagged(['  IF X THEN Loc = Loc + |', '    Total.']), []);
    });

    test('a continuation line in a plain block is no call either (#990)', async () => {
        assert.deepStrictEqual(await flagged(['  IF X', '    Loc = Loc + |', '      Total.']), []);
    });

    test('control: a value is no call', async () => {
        assert.deepStrictEqual(await flagged(['  X = Foo']), []);
    });
});

suite('#983 Go to Definition and hover read every bare call statement (ProcedureCallDetector)', () => {
    const isProcedure = (code: string[], word: string) => {
        const lines = ['Work PROCEDURE()', 'X        LONG', 'Loc      LONG', '  CODE', ...code, '  RETURN'];
        const doc = TextDocument.create('file:///t983d.clw', 'clarion', 1, lines.join('\r\n'));
        const at = positionOf(code, word, 4);
        const range = { start: at, end: { line: at.line, character: at.character + word.length } };
        return ProcedureCallDetector.isProcedureCallOrReference(doc, at, range).isProcedure;
    };

    for (const [what, code, word] of CALLS) {
        test(`a bare call ${what} is a call`, () => {
            assert.strictEqual(isProcedure(code, word), true);
        });
    }

    test('a bare call ended by the period (`Foo.`) is a call', () => {
        assert.strictEqual(isProcedure(['  IF X', '    Foo.'], 'Foo'), true);
    });

    test('a call with its argument list after a `|` (`Foo |` then `(1)`) is a call', () => {
        assert.strictEqual(isProcedure(['  Foo |', '    (1)'], 'Foo'), true);
    });

    test('the first word of a continuation line is no call (#990)', () => {
        assert.strictEqual(isProcedure(['  IF X THEN Loc = Loc + |', '    Total.'], 'Total'), false);
    });

    test('control: a value is no call', () => {
        assert.strictEqual(isProcedure(['  X = Foo'], 'Foo'), false);
    });
});

suite('#983 Find All References reads every bare call statement (usedAsProcedure)', () => {
    const provider = new ReferencesProvider() as any;
    const mayBe = (ReferencesProvider as any).mayBeUsedAsProcedure as (tokens: Token[], loc: Location) => boolean;
    const read = (code: string[], word: string) => {
        const lines = ['  PROGRAM', '  MAP', '  END', 'Foo LONG', 'X   LONG', 'Loc LONG', '  CODE', ...code, '  X = 2'];
        const doc = TextDocument.create('file:///c:/t983r/refs.clw', 'clarion', 1, lines.join('\r\n'));
        const tokens = new ClarionTokenizer(doc.getText()).tokenize();
        const at = positionOf(code, word, 7);
        const loc = Location.create(doc.uri, { start: at, end: { line: at.line, character: at.character + word.length } });
        return { used: provider.usedAsProcedure(doc, loc) as boolean, mayBe: mayBe(tokens, loc) };
    };

    for (const [what, code, word] of CALLS) {
        test(`a bare call ${what} is a call, to the token pre-check too`, () => {
            assert.deepStrictEqual(read(code, word), { used: true, mayBe: true });
        });
    }

    test('a call with its argument list after a `|` (`Foo |` then `(1)`) is a call', () => {
        assert.deepStrictEqual(read(['  Foo |', '    (1)'], 'Foo'), { used: true, mayBe: true });
    });

    test('a name continued into an assignment (`Foo |` then `= 5`) is no call', () => {
        assert.strictEqual(read(['  Foo |', '    = 5'], 'Foo').used, false);
    });

    test('the first word of a continuation line is no call', () => {
        assert.strictEqual(read(['  IF X THEN Loc = Loc + |', '    Foo.'], 'Foo').used, false);
    });
});

suite('#990 call hierarchy: outgoing calls read every bare call statement', () => {
    const SRC = [
        '  PROGRAM',                              // 0
        '  MAP',                                  // 1
        'Helper      PROCEDURE()',                // 2
        'Helper2     PROCEDURE()',                // 3
        'Shut        PROCEDURE(LONG)',            // 4
        '  END',                                  // 5
        'ObjType     CLASS,TYPE',                 // 6
        'Reset         PROCEDURE()',              // 7
        '          END',                          // 8
        'Obj         ObjType',                    // 9
        'X           LONG',                       // 10
        '  CODE',                                 // 11
        '  RETURN',                               // 12
        'Main        PROCEDURE()',                // 13
        '  CODE',                                 // 14
        '  IF X THEN Helper ELSE Shut(1).',       // 15
        '  CASE X; OF 1; Helper; OF 2; Helper2.', // 16
        'Lbl  Helper',                            // 17
        'Lbl2 Obj.Reset',                         // 18
        '  RETURN',                               // 19
        'Helper      PROCEDURE()',                // 20
        '  CODE',                                 // 21
        'Helper2     PROCEDURE()',                // 22
        '  CODE',                                 // 23
        'Shut        PROCEDURE(LONG n)',          // 24
        '  CODE',                                 // 25
        'ObjType.Reset PROCEDURE()',              // 26
        '  CODE',                                 // 27
    ].join('\n');

    let doc: TextDocument;
    let provider: CallHierarchyProvider;
    suiteSetup(() => {
        setServerInitialized(true);
        doc = TextDocument.create('file:///c:/callhier983/main.clw', 'clarion', 1, SRC);
        TokenCache.getInstance().getTokens(doc);
        provider = new CallHierarchyProvider();
    });

    test('outgoing calls of Main list each call site', async () => {
        const main = (await provider.prepare(doc, { line: 13, character: 1 }))![0] as CallHierarchyItem;
        const calls = await provider.outgoingCalls(main);
        const sites = calls.map(c => `${c.to.name}: ${c.fromRanges.map(r => `${r.start.line}:${r.start.character}`).sort().join(' ')}`).sort();
        assert.deepStrictEqual(sites, [
            'Helper2: 16:30',
            'Helper: 15:12 16:16 17:5',
            'ObjType.Reset: 18:9',
            'Shut: 15:24',
        ]);
    });
});

suite('#984 the undeclared-variable check reads every statement of a line', () => {
    const procedure = (code: string[]) => [
        'Work PROCEDURE()',
        'X        LONG',
        'B        LONG',
        '  CODE',
        ...code,
        '  RETURN',
    ].join('\n');
    const flagged = (code: string[]) => {
        const text = procedure(code);
        const doc = TextDocument.create('file:///u984.clw', 'clarion', 1, text);
        return validateUndeclaredVariables(new ClarionTokenizer(text).tokenize(), doc)
            .map((d: Diagnostic) => `${String(d.message).match(/'([^']+)'/)?.[1] ?? ''}@${d.range.start.line}:${d.range.start.character}`).sort();
    };

    for (const [what, code, at] of [
        ['after THEN on the IF line', ['  IF X THEN B = Amount2.'], '4:16'],
        ['after ELSE on the same line', ['  IF X THEN B = 1 ELSE B = Amount2.'], '4:27'],
        ['after ELSE on a line of its own', ['  IF X', '    B = 1', '  ELSE B = Amount2', '  END'], '6:11'],
        ['on a continuation line', ['  B = |', '    Amount2'], '5:4'],
        ['on a continuation line after THEN', ['  IF X THEN B = |', '    Amount2.'], '5:4'],
        ['after a `;`', ['  X = 1; B = Amount2'], '4:13'],
    ] as Array<[string, string[], string]>) {
        test(`a value ${what} is flagged`, () => {
            assert.deepStrictEqual(flagged(code), [`Amount2@${at}`]);
        });
    }

    test('an assignment target after THEN is flagged', () => {
        assert.deepStrictEqual(flagged(['  IF X THEN Amount2 = 1.']), ['Amount2@4:12']);
    });

    test('a bare call closed by its period (`Tidy.`) is not looked up as a variable; a value closed by one is', async () => {
        const text = procedure(['  IF X THEN Tidy.', '  IF X', '    Tidy2.', '  END', '  IF X THEN B = Amount2.']);
        const doc = TextDocument.create('file:///u984s.clw', 'clarion', 1, text);
        const queried: string[] = [];
        const finder = { findSymbol: async (word: string) => { queried.push(word.toUpperCase()); return null; } } as unknown as SymbolFinderService;
        setServerInitialized(true);
        await validateUndeclaredVariablesAsync(new ClarionTokenizer(text).tokenize(), doc, finder);
        assert.deepStrictEqual(queried.filter(w => /^(TIDY|TIDY2|AMOUNT2)$/.test(w)).sort(), ['AMOUNT2']);
    });

    test('control: declared names on the same shapes are not flagged', () => {
        assert.deepStrictEqual(flagged([
            '  IF X THEN B = X.',
            '  IF X THEN B = 1 ELSE B = X.',
            '  B = |',
            '    X',
            '  X = 1; B = X',
        ]), []);
    });
});

suite('#983 guards: shapes the shared statement reading must not move', () => {
    // Each is valid Clarion and none of the words is a call: a separator or keyword inside a
    // string is text, a comment after `|` still continues the line, a keyword statement after
    // THEN is no bare call, and a property assignment after THEN is no value use of its parts.
    const GUARDS: Array<[string, string[], string]> = [
        ['after a `;` inside a string', ["  S = 'y; ' & Foo"], 'Foo'],
        ['after THEN inside a string', ["  S = 'x THEN ' & Foo"], 'Foo'],
        ['after ELSE inside a string', ["  S = 'z ELSE ' & Foo"], 'Foo'],
        ['after a `|` inside a string', ["  S = 'w |' & Foo"], 'Foo'],
        ['first on a line continued by a `|` with a comment after it', ['  X = 1 + |  ! note', '    Foo'], 'Foo'],
        ['RETURN after THEN', ['  IF X THEN RETURN.'], 'RETURN'],
        ['the routine of DO after THEN', ['  IF X THEN DO R.'], 'R'],
        ['a control property assigned after THEN', ["  IF X THEN ?Ctrl{PROP:Text} = 'x'."], '?Ctrl'],
    ];
    const lines = (code: string[]) => [
        'Work PROCEDURE()',                                  // 0
        'X        LONG',                                     // 1
        'Foo      LONG',                                     // 2
        'S        STRING(20)',                               // 3
        "Win      WINDOW('t'),AT(,,100,100)",                // 4
        "           BUTTON('Go'),AT(1,1,20,10),USE(?Ctrl)",  // 5
        '         END',                                      // 6
        '  CODE',                                            // 7
        '  OPEN(Win)',                                       // 8
        ...code,                                             // 9..
        '  RETURN',
        'R ROUTINE',
        '  X = 1',
    ];

    for (const [what, code, word] of GUARDS) {
        test(`${word} ${what} is no call (isCall, the detector)`, () => {
            const src = lines(code);
            const text = src.join('\r\n');
            const at = positionOf(code, word.replace('?', '\\?'), 9);
            const toks = new ClarionTokenizer(text).tokenize();
            const i = toks.findIndex(t => t.line === at.line && t.start === at.character);
            const viaIsCall = i >= 0 && isCall(toks, i, n => src[n]);
            const doc = TextDocument.create('file:///t983g.clw', 'clarion', 1, text);
            const viaDetector = ProcedureCallDetector.isProcedureCallOrReference(doc, at,
                { start: at, end: { line: at.line, character: at.character + word.length } }).isProcedure;
            // The detector reads shapes, not keywords: its callers take a keyword first, and it
            // answers for `THEN RETURN.` as it always has for `RETURN` alone on its line.
            const keyword = /^RETURN$/.test(word);
            const lone = keyword && ProcedureCallDetector.isProcedureCallOrReference(
                TextDocument.create('file:///t983g1.clw', 'clarion', 1, lines([`  ${word}`]).join('\r\n')),
                { line: 9, character: 2 }, { start: { line: 9, character: 2 }, end: { line: 9, character: 2 + word.length } }).isProcedure;
            assert.deepStrictEqual({ viaIsCall, viaDetector }, { viaIsCall: false, viaDetector: keyword ? lone : false });
        });
    }

    test('the undeclared check flags none of them', () => {
        const text = lines(GUARDS.flatMap(([, code]) => code)).join('\r\n');
        const doc = TextDocument.create('file:///t983g.clw', 'clarion', 1, text);
        const d = validateUndeclaredVariables(new ClarionTokenizer(text).tokenize(), doc);
        assert.deepStrictEqual(d.map((x: Diagnostic) => `${x.message}@${x.range.start.line}`), []);
    });

    test('the undeclared check flags no column-0 data declaration, in a procedure or a ROUTINE', () => {
        const text = ['Work PROCEDURE()', 'Fm       OtherClass', '  CODE', '  DO Tidy', 'Tidy ROUTINE', '  DATA',
            'Thing    SomeClass', '  CODE', '  X# = 1'].join('\r\n');
        const doc = TextDocument.create('file:///t983g2.clw', 'clarion', 1, text);
        const d = validateUndeclaredVariables(new ClarionTokenizer(text).tokenize(), doc);
        assert.deepStrictEqual(d.map((x: Diagnostic) => `${x.message}@${x.range.start.line}`), []);
    });
});

suite('#983 a column-0 data declaration is no call', () => {
    // A label at column 0 starts a statement only in CODE: in a data section (a procedure's, or a
    // ROUTINE's DATA) `Thing  SomeClass` declares Thing, it calls nothing.
    const SRC = [
        'Work PROCEDURE()',     // 0
        'Fm       OtherClass',  // 1  procedure data
        '  CODE',               // 2
        '  DO Tidy',            // 3
        '  DO Other',           // 4
        '  RETURN',             // 5
        'Tidy ROUTINE',         // 6
        '  DATA',               // 7
        'Thing    SomeClass',   // 8  routine data
        '  CODE',               // 9
        'Lbl  Foo',             // 10 a call: the routine's code
        'Other ROUTINE',        // 11
        'Lbl2  Foo',            // 12 a call: a routine without DATA is all code
    ];
    const text = SRC.join('\r\n');
    const tokens = () => new ClarionTokenizer(text).tokenize();
    const callAt = (line: number, word: string): boolean => {
        const toks = tokens();
        const i = toks.findIndex(t => t.line === line && t.value === word);
        assert.ok(i >= 0, `no ${word} token on line ${line}`);
        return isCall(toks, i, n => SRC[n]);
    };
    const detectorAt = (line: number, word: string): boolean => {
        const doc = TextDocument.create('file:///t983data.clw', 'clarion', 1, text);
        const character = SRC[line].indexOf(word);
        const at = { line, character };
        return ProcedureCallDetector.isProcedureCallOrReference(doc, at,
            { start: at, end: { line, character: character + word.length } }).isProcedure;
    };

    for (const [what, line, word] of [
        ["in a procedure's data", 1, 'OtherClass'],
        ["in a ROUTINE's DATA", 8, 'SomeClass'],
    ] as Array<[string, number, string]>) {
        test(`the type of a declaration ${what} is no call (unresolved and PRIVATE checks, call hierarchy)`, () => {
            assert.strictEqual(callAt(line, word), false);
        });
        test(`the type of a declaration ${what} is no call (hover, Go to Definition)`, () => {
            assert.strictEqual(detectorAt(line, word), false);
        });
    }

    test('control: a bare call after a label in the code of a ROUTINE, with or without DATA, is a call', () => {
        assert.deepStrictEqual([callAt(10, 'Foo'), callAt(12, 'Foo'), detectorAt(10, 'Foo'), detectorAt(12, 'Foo')],
            [true, true, true, true]);
    });

    test('the unresolved check flags the calls and neither declaration', async () => {
        const doc = TextDocument.create('file:///t983data.clw', 'clarion', 1, text);
        const d = await validateUnresolvedProcedureCalls(tokens(), doc, () => false, true, async () => 'unresolved');
        assert.deepStrictEqual(d.map(x => `${x.range.start.line}:${x.range.start.character}`).sort(), ['10:5', '12:6']);
    });
});
