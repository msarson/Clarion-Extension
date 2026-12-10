/**
 * #974 - a built-in that takes no arguments, written bare, is the built-in only as a whole
 * statement (`YIELD`) or as a call written with its brackets (`TODAY()`).
 *
 * Compiled on Clarion 10 (12567) and Clarion 12 (14204), with the same result on both: a bare
 * `YIELD` statement builds and calls the built-in; `X = Today` and `IF ERRORCODE THEN` fail
 * with "Unknown identifier". As a value (either side of an assignment, a condition, an
 * argument) the name is an ordinary one, so a variable of that name is what the compiler reads.
 *
 * Before #974 a bare no-argument built-in name was taken as the built-in wherever it stood
 * (#784): the symbol search stopped early on `X = Today`, hover showed the TODAY card, and
 * Go to Definition did not find a variable Today declared in another file.
 */
import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic } from 'vscode-languageserver/node';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { validateUndeclaredVariables } from '../providers/diagnostics/UndeclaredVariableDiagnostics';
import { setServerInitialized } from '../serverState';
import { mayBeBuiltinUse } from '../utils/BuiltinUse';
import { documentLines } from '../utils/ContinuedReceiver';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

const reader = (lines: string[]) => documentLines(TextDocument.create('file:///u974.clw', 'clarion', 1, lines.join('\r\n')));

/**
 * mayBeBuiltinUse on the `nth` (0-based) whole occurrence of `word`, in any case, on line
 * `lineNo` of `lines` (the last line when omitted).
 */
function may(lines: string[], word: string, nth = 0, lineNo = lines.length - 1): boolean {
    const re = new RegExp(`\\b${word}\\b`, 'gi');
    const hits = [...lines[lineNo].matchAll(re)];
    assert.ok(hits[nth], `no occurrence ${nth} of ${word} in ${lines[lineNo]}`);
    return mayBeBuiltinUse(reader(lines), lineNo, hits[nth].index! + 1, word);
}

suite('#974 where a bare no-argument built-in is the built-in (BuiltinUse.mayBeBuiltinUse)', () => {
    for (const [what, lines, word, lineNo] of [
        ['`X = Today` (right of an assignment)', ['  X = Today'], 'Today', 0],
        ['`Today = 1` (left of an assignment)', ['  Today = 1'], 'Today', 0],
        ['`IF ERRORCODE THEN` (a condition)', ['  IF ERRORCODE THEN X = 1.'], 'ERRORCODE', 0],
        ['`Take(Today)` (an argument)', ['  Take(Today)'], 'Today', 0],
        ['`RETURN Clock`', ['  RETURN Clock'], 'Clock', 0],
        ['`IF X THEN B = Today.` (a value after THEN)', ['  IF X THEN B = Today.'], 'Today', 0],
        ['`ELSE B = Today` (a value after ELSE)', ['  ELSE B = Today'], 'Today', 0],
        ['`X = Today;` (a value before `;`)', ['  X = Today; YIELD'], 'Today', 0],
        ['`x = today` (lower case)', ['  x = today'], 'today', 0],
        ['a value that carries on (`X = Today |` then `+ 1`)', ['  X = Today |', '      + 1'], 'Today', 0],
        ['a value on a continuation line (`X = |` then `Today`)', ['  X = |', '      Today'], 'Today', 1],
    ] as Array<[string, string[], string, number]>) {
        test(`${what} is a value, not the built-in`, () => {
            assert.strictEqual(may(lines, word, 0, lineNo), false);
        });
    }

    for (const [what, lines, word, nth] of [
        ['a bare `YIELD` statement', ['  YIELD'], 'YIELD', 0],
        ['a bare `yield` statement (lower case)', ['  yield'], 'yield', 0],
        ['`YIELD ! note`', ['  YIELD ! note'], 'YIELD', 0],
        ['`YIELD` after a column-0 label', ['Lbl YIELD'], 'YIELD', 0],
        ['`OF 1 ; YIELD`', ['  OF 1 ; YIELD'], 'YIELD', 0],
        ['`X = 1; YIELD; COMMIT`', ['  X = 1; YIELD; COMMIT'], 'YIELD', 0],
        ['`IF X THEN HALT.`', ['  IF X THEN HALT.'], 'HALT', 0],
        ['`IF X THEN YIELD ELSE HALT.` (YIELD)', ['  IF X THEN YIELD ELSE HALT.'], 'YIELD', 0],
        ['`IF X THEN YIELD ELSE HALT.` (HALT)', ['  IF X THEN YIELD ELSE HALT.'], 'HALT', 0],
        ['`ELSE YIELD`', ['  ELSE YIELD'], 'YIELD', 0],
        ['`X = TODAY()` (a written call)', ['  X = TODAY()'], 'TODAY', 0],
    ] as Array<[string, string[], string, number]>) {
        test(`${what} is the built-in`, () => {
            assert.strictEqual(may(lines, word, nth), true);
        });
    }

    test('a call written across a line break (`X = TODAY |` then `()`) is the built-in', () => {
        const lines = ['  X = TODAY |', '      ()'];
        assert.strictEqual(mayBeBuiltinUse(reader(lines), 0, lines[0].indexOf('TODAY') + 1, 'TODAY'), true);
    });
});

suite('#974 the undeclared-variable check reads the same boundaries', () => {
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
        const doc = TextDocument.create('file:///u974d.clw', 'clarion', 1, text);
        return validateUndeclaredVariables(new ClarionTokenizer(text).tokenize(), doc)
            .map((d: Diagnostic) => String(d.message).match(/'([^']+)'/)?.[1] ?? '').sort();
    };

    for (const [what, code] of [
        ['`IF X THEN HALT.`', ['  IF X THEN HALT.']],
        ['`IF X THEN YIELD ELSE HALT.`', ['  IF X THEN YIELD ELSE HALT.']],
        ['`YIELD` after a column-0 label', ['Lbl YIELD']],
        ['`yield` in lower case', ['  yield']],
        ['a call written across a line break (`X = TODAY |` then `()`)', ['  X = TODAY |', '      ()']],
    ] as Array<[string, string[]]>) {
        test(`${what} is not flagged`, () => {
            assert.deepStrictEqual(flagged(code), []);
        });
    }

    // A value is checked as any undeclared name is: the same code with the ordinary name
    // Amount2 in its place is the control. (The check does not look at every position: a value
    // after THEN or ELSE, or on a continuation line, is not checked for any name. The control
    // keeps these tests about the built-in reading, not about that.)
    for (const [what, code, name] of [
        ['`X = Today;`', ['  X = Today; YIELD'], 'Today'],
        ['`x = today` in lower case', ['  x = today'], 'today'],
        ['a value that carries on (`X = Today |` then `+ 1`)', ['  X = Today |', '      + 1'], 'Today'],
        ['`IF X THEN B = Today.`', ['  IF X THEN B = Today.'], 'Today'],
        ['`ELSE B = Today`', ['  IF X', '    B = 1', '  ELSE B = Today', '  END'], 'Today'],
        ['a value on a continuation line (`X = |` then `Today`)', ['  X = |', '      Today'], 'Today'],
    ] as Array<[string, string[], string]>) {
        test(`${what} is checked as an ordinary name is`, () => {
            const control = flagged(code.map(l => l.replace(new RegExp(`\\b${name}\\b`), 'Amount2')));
            assert.deepStrictEqual(flagged(code), control.map(n => (n === 'Amount2' ? name : n)));
        });
    }

    test('control: the value positions the check does look at flag the built-in name', () => {
        assert.deepStrictEqual(flagged(['  X = Today; YIELD']), ['Today']);
        assert.deepStrictEqual(flagged(['  X = Today |', '      + 1']), ['Today']);
    });
});

/** Variables named like no-argument built-ins, declared in the PROGRAM, used from a MEMBER. */
const SOURCES: Sources = {
    'main.clw': [
        '  PROGRAM',                         // 0
        '  MAP',                             // 1
        "    MODULE('mod.clw')",             // 2
        'Work PROCEDURE()',                  // 3
        'Take PROCEDURE(LONG pValue)',       // 4
        '    END',                           // 5
        '  END',                             // 6
        'Today    LONG',                     // 7
        'ErrorCode LONG',                    // 8
        '  CODE',                            // 9
        '  Work()',                          // 10
    ],
    'mod.clw': [
        "  MEMBER('main.clw')",              // 0
        'Counter  CLASS',                    // 1
        'Run        PROCEDURE()',            // 2
        '         END',                      // 3
        'Work PROCEDURE()',                  // 4
        'X        LONG',                     // 5
        'Clock    LONG',                     // 6
        '  CODE',                            // 7
        '  X = Today',                       // 8
        '  IF ErrorCode THEN X = 1.',        // 9
        '  Take(Today)',                     // 10
        '  Today = 1',                       // 11
        '  X = Clock',                       // 12
        '  YIELD',                           // 13
        '  X = TODAY()',                     // 14
        '  IF X THEN X = Today.',            // 15
        '  DO Fill',                         // 16
        '  RETURN',                          // 17
        'Fill ROUTINE',                      // 18
        '  X = Today',                       // 19
        'Take PROCEDURE(LONG pValue)',       // 20
        '  CODE',                            // 21
        'Counter.Run PROCEDURE()',           // 22
        'Y        LONG',                     // 23
        '  CODE',                            // 24
        '  Y = today',                       // 25
        '  yield',                           // 26
    ],
};

const at = (file: string, line: number, word: string) => {
    const col = SOURCES[file][line].search(new RegExp(`\\b${word}\\b`));
    assert.ok(col >= 0, `no ${word} on ${file}:${line}`);
    return { line, character: col + 1 };
};
const where = (l: { file: string; line: number }) => `${path.basename(l.file).toLowerCase()}:${l.line}`;
const hoverText = (hover: any) => (hover ? String(hover.contents?.value ?? hover.contents) : '');

for (const withSolution of [false, true]) {
    const label = withSolution ? 'with a solution' : 'without a solution';

    suite(`#974 a variable named like a no-argument built-in, declared in another file or this one, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(SOURCES, withSolution ? { App: Object.keys(SOURCES) } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const hover = async (line: number, word: string) => {
            const h = await new HoverProvider().provideHover(fx.open('mod.clw'), at('mod.clw', line, word));
            return { text: hoverText(h), locations: h ? hoverLocations(h).map(where) : [] };
        };
        const f12 = async (line: number, word: string) =>
            definitionLocations(await new DefinitionProvider().provideDefinition(fx.open('mod.clw'), at('mod.clw', line, word))).map(where);

        for (const [what, line, word, decl] of [
            ['`X = Today`', 8, 'Today', 'main.clw:7'],
            ['`IF ErrorCode THEN`', 9, 'ErrorCode', 'main.clw:8'],
            ['the argument of `Take(Today)`', 10, 'Today', 'main.clw:7'],
            ['`Today = 1`', 11, 'Today', 'main.clw:7'],
            ['`IF X THEN X = Today.`', 15, 'Today', 'main.clw:7'],
            ['`X = Today` in a ROUTINE', 19, 'Today', 'main.clw:7'],
            ['`Y = today` in a method, lower case', 25, 'today', 'main.clw:7'],
            ['`X = Clock`, a local of this file', 12, 'Clock', 'mod.clw:6'],
        ] as Array<[string, number, string, string]>) {
            test(`${what}: hover is the variable's card and Go to Definition reaches it`, async () => {
                const h = await hover(line, word);
                assert.ok(!/Built-in/.test(h.text), `a built-in card:\n${h.text}`);
                assert.deepStrictEqual(h.locations, [decl], h.text);
                assert.deepStrictEqual(await f12(line, word), [decl], 'Go to Definition');
            });
        }

        test('Find All References on a use lists every value use, and not the TODAY() call', async () => {
            const refs = ((await new ReferencesProvider().provideReferences(fx.open('mod.clw'), at('mod.clw', 8, 'Today'), { includeDeclaration: true })) ?? [])
                .map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`).sort();
            assert.deepStrictEqual(refs, ['main.clw:7', 'mod.clw:10', 'mod.clw:11', 'mod.clw:15', 'mod.clw:19', 'mod.clw:25', 'mod.clw:8']);
        });

        test('an edit that turns the value into a call and back is read afresh each time', async () => {
            const first = fx.open('mod.clw');
            const edited = (version: number, text: string) => {
                const lines = [...SOURCES['mod.clw']];
                lines[8] = text;
                const doc = TextDocument.create(first.uri, 'clarion', version, lines.join('\r\n'));
                TokenCache.getInstance().getTokens(doc);
                return doc;
            };
            const ask = async (doc: TextDocument, word: string) => {
                const pos = { line: 8, character: doc.getText().split(/\r?\n/)[8].indexOf(word) + 1 };
                const h = await new HoverProvider().provideHover(doc, pos);
                return { text: hoverText(h), f12: definitionLocations(await new DefinitionProvider().provideDefinition(doc, pos)).map(where) };
            };
            const v1 = await ask(first, 'Today');
            assert.deepStrictEqual(v1.f12, ['main.clw:7'], 'before the edit');
            const v2 = await ask(edited(2, '  X = TODAY()'), 'TODAY');
            assert.ok(/Built-in Function/.test(v2.text), `after the edit to a call:\n${v2.text}`);
            assert.deepStrictEqual(v2.f12, [], 'after the edit to a call');
            const v3 = await ask(edited(3, '  X = Today'), 'Today');
            assert.ok(!/Built-in/.test(v3.text), `after the edit back:\n${v3.text}`);
            assert.deepStrictEqual(v3.f12, ['main.clw:7'], 'after the edit back');
            fx.open('mod.clw');
        });

        test('keeper: a bare `YIELD` statement, upper and lower case, is the built-in statement', async () => {
            for (const [line, word] of [[13, 'YIELD'], [26, 'yield']] as Array<[number, string]>) {
                assert.ok(/Built-in statement/.test((await hover(line, word)).text), `${word} on ${line}`);
                assert.deepStrictEqual(await f12(line, word), [], `${word} on ${line}: nothing to open`);
            }
        });

        test('keeper: `X = TODAY()` beside the variable Today is the built-in call', async () => {
            assert.ok(/Built-in Function/.test((await hover(14, 'TODAY')).text));
            assert.deepStrictEqual(await f12(14, 'TODAY'), []);
        });
    });
}

/**
 * #974 review - Go to Definition's #374 skip of the MEMBER parent-chain walk held for every
 * built-in name, wherever it stood; it now holds only where the built-in may be meant. A name
 * whose built-in takes arguments (CLIP), used as data in a MEMBER (`Clip = 1`), reaches a
 * global the parent declares, here through an INCLUDE of the parent's. The symbol search
 * reaches this declaration before that walk does, so these tests guard the answer, not the
 * skip itself: no fixture was found that only the walk reaches.
 */
const PARENT_CHAIN: Sources = {
    'main974.clw': [
        '  PROGRAM',                         // 0
        "  INCLUDE('glo974.inc')",           // 1
        '  MAP',                             // 2
        "    MODULE('mod974.clw')",          // 3
        'Work PROCEDURE()',                  // 4
        '    END',                           // 5
        '  END',                             // 6
        '  CODE',                            // 7
        '  Work()',                          // 8
    ],
    'glo974.inc': [
        'Clip     LONG',                     // 0
        'Amount   LONG',                     // 1
    ],
    'mod974.clw': [
        "  MEMBER('main974.clw')",           // 0
        'Work PROCEDURE()',                  // 1
        'T        STRING(20)',               // 2
        '  CODE',                            // 3
        '  Clip = 1',                        // 4
        '  T = CLIP(T)',                     // 5
        '  Amount = 2',                      // 6
    ],
};

for (const withSolution of [false, true]) {
    const label = withSolution ? 'with a solution' : 'without a solution';

    suite(`#974 Go to Definition on data named like a built-in that takes arguments, in a MEMBER, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(PARENT_CHAIN, withSolution ? { App: ['main974.clw', 'mod974.clw'] } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const f12 = async (line: number, word: string) => {
            const character = PARENT_CHAIN['mod974.clw'][line].search(new RegExp(`\\b${word}\\b`)) + 1;
            return definitionLocations(await new DefinitionProvider().provideDefinition(fx.open('mod974.clw'), { line, character })).map(where);
        };

        test("`Clip = 1` reaches the global Clip in the parent's INCLUDE", async () => {
            assert.deepStrictEqual(await f12(4, 'Clip'), ['glo974.inc:0']);
        });

        test('control: `Amount = 2`, a name no built-in has, reaches its global the same way', async () => {
            assert.deepStrictEqual(await f12(6, 'Amount'), ['glo974.inc:1']);
        });

        test('keeper: the call `CLIP(T)` beside it is the built-in, nothing to open', async () => {
            assert.deepStrictEqual(await f12(5, 'CLIP'), []);
        });
    });
}
