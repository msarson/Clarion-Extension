/**
 * #967 (1) - a name spelled like a built-in, used as a value and declared nowhere.
 *
 * Compiled on Clarion 10.0.12567 and the Clarion 12 beta 12.0.14204, with the same result:
 * `Size = 1`, `Clip = 1`, `X = Size`, `X = Today`, `X = ERRORCODE` and `IF ERRORCODE THEN`
 * all fail with "Unknown identifier". A built-in is only ever reached by a call written with
 * its brackets (`CLIP(T)`, `SIZE(G)`, `TODAY()`), or, for one that takes no arguments and
 * returns nothing, as a whole statement (`YIELD`). The undeclared-variable check skipped
 * every built-in name, and never saw `Size` at all (it tokenizes as a Property word).
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic } from 'vscode-languageserver/node';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { validateUndeclaredVariables, validateUndeclaredVariablesAsync } from '../providers/diagnostics/UndeclaredVariableDiagnostics';
import { serverSettings } from '../serverSettings';
import { buildMultiFileFixture, teardownMultiFileFixture } from './helpers/MultiFileFARFixture';

const procedure = (data: string[], code: string[]) => [
    'Work PROCEDURE()',
    'X        LONG',
    'T        STRING(20)',
    ...data,
    '  CODE',
    ...code,
    '  RETURN',
].join('\n');

function run(code: string): Diagnostic[] {
    const doc = TextDocument.create('file:///u967.clw', 'clarion', 1, code);
    return validateUndeclaredVariables(new ClarionTokenizer(code).tokenize(), doc);
}

const flagged = (diags: Diagnostic[]) => diags.map(d => String(d.message).match(/'([^']+)'/)?.[1] ?? '').sort();

suite('#967 a name spelled like a built-in, used as a value and declared nowhere, is undeclared', () => {
    for (const [what, line, name] of [
        ['`Size = 1`', '  Size = 1', 'Size'],
        ['`Clip = 1`', '  Clip = 1', 'Clip'],
        ['`X = Size`', '  X = Size', 'Size'],
        ['`X = Today`', '  X = Today', 'Today'],
        ['`X = ERRORCODE`', '  X = ERRORCODE', 'ERRORCODE'],
        ['`IF ERRORCODE THEN`', '  IF ERRORCODE THEN X = 1.', 'ERRORCODE'],
        ['`IF Today > X`', '  IF Today > X THEN X = 1.', 'Today'],
        ['`Width = 10` (another Property word)', '  Width = 10', 'Width'],
    ] as Array<[string, string, string]>) {
        test(`${what} is flagged`, () => {
            assert.deepStrictEqual(flagged(run(procedure([], [line]))), [name]);
        });
    }
});

suite('#967 guards: a built-in call, a whole-statement built-in and a declared name are not flagged', () => {
    for (const [what, data, line] of [
        ['`T = CLIP(T)`', [], '  T = CLIP(T)'],
        ['`X = SIZE(G)`', ['G        GROUP', 'a          LONG', '         END'], '  X = SIZE(G)'],
        ['`X = TODAY()`', [], '  X = TODAY()'],
        ['`IF ERRORCODE() THEN`', [], '  IF ERRORCODE() THEN X = 1.'],
        ['a bare `YIELD` statement', [], '  YIELD'],
        ['a declared `Size LONG` assigned', ['Size     LONG'], '  Size = 1'],
        ['a declared `Clip LONG` read', ['Clip     LONG'], '  X = Clip'],
        ['a GROUP field `Grp.Size`', ['Grp      GROUP', 'Size       LONG', '         END'], '  Grp.Size = 1'],
        ['SELF and NULL', [], '  IF SELF &= NULL THEN X = 1.'],
    ] as Array<[string, string[], string]>) {
        test(`${what} is not flagged`, () => {
            assert.deepStrictEqual(flagged(run(procedure(data, [line]))), []);
        });
    }

    test('a built-in call continued after its name (`T = CLIP |` then `(T)`) is not flagged', () => {
        assert.deepStrictEqual(flagged(run(procedure([], ['  T = CLIP |', '      (T)']))), []);
    });

    test('a name before a mid-line `|` (the OR operator, `X = Size | Y`) is still flagged', () => {
        assert.deepStrictEqual(flagged(run(procedure(['Y        LONG'], ['  X = Size | Y']))), ['Size']);
    });

    test('a built-in call continued after its name with a comment (`T = CLIP | ! note`) is not flagged', () => {
        assert.deepStrictEqual(flagged(run(procedure([], ['  T = CLIP | ! note', '      (T)']))), []);
    });

    test('a whole-statement built-in after `;` (`OF 1 ; YIELD`) is not flagged', () => {
        assert.deepStrictEqual(flagged(run(procedure([], ['  CASE X', '  OF 1 ; YIELD', '  END']))), []);
    });

    test('a parameter named like a built-in (`LONG Clip`) is declared', () => {
        const code = ['Work PROCEDURE(LONG Clip)', 'X        LONG', '  CODE', '  X = Clip', '  Clip = 2', '  RETURN'].join('\n');
        assert.deepStrictEqual(flagged(run(code)), []);
    });

    test('an equate named like a built-in (`Today EQUATE(5)`) is declared', () => {
        assert.deepStrictEqual(flagged(run(procedure(['Today    EQUATE(5)'], ['  X = Today']))), []);
    });

    test('a ROUTINE named like a built-in (`DO Clip`) is not flagged', () => {
        const code = ['Work PROCEDURE()', '  CODE', '  DO Clip', '  RETURN', 'Clip ROUTINE', '  EXIT'].join('\n');
        assert.deepStrictEqual(flagged(run(code)), []);
    });

    test('a procedure label named like a built-in (`Today PROCEDURE`) is not flagged', () => {
        const code = ['Today PROCEDURE()', 'X        LONG', '  CODE', '  X = 1', '  RETURN'].join('\n');
        assert.deepStrictEqual(flagged(run(code)), []);
    });

    test('an implicit variable named like a built-in (`Clip# = 1`) is not flagged', () => {
        assert.deepStrictEqual(flagged(run(procedure([], ['  Clip# = 1', '  X = Clip#']))), []);
    });

    test('a parameter named like a Property word (`LONG Width`) is declared', () => {
        const code = ['Work PROCEDURE(LONG Width, STRING Text)', '  CODE', '  Width = 1', '  Text = Width', '  RETURN'].join('\n');
        assert.deepStrictEqual(flagged(run(code)), []);
    });
});

suite('#967 a name spelled like a built-in, declared in another file, is not flagged', () => {
    let saved = false;
    setup(() => { saved = serverSettings.undeclaredVariablesEnabled; serverSettings.undeclaredVariablesEnabled = true; });
    teardown(() => { serverSettings.undeclaredVariablesEnabled = saved; teardownMultiFileFixture(); });

    test('`Clip = 1` and `X = Size` in a MEMBER, with Clip and Size globals of the PROGRAM', async () => {
        const fixture = buildMultiFileFixture({
            files: {
                'Main967.clw': ['  PROGRAM', '  MAP', '  END', 'Clip     LONG', 'Size     LONG', '  CODE', '  RETURN'].join('\n'),
                'Mod967.clw': ["  MEMBER('Main967.clw')", '  MAP', '  END', 'Work PROCEDURE', 'X        LONG', '  CODE', '  Clip = 1', '  X = Size', '  X = Nowhere', '  RETURN'].join('\n'),
            },
            frg: { programFile: 'Main967.clw', memberFiles: ['Mod967.clw'] },
        });
        const doc = fixture.documents['Mod967.clw'];
        const tokenCache = TokenCache.getInstance();
        const finder = new SymbolFinderService(tokenCache, new ScopeAnalyzer(tokenCache, undefined as never));
        const diags = await validateUndeclaredVariablesAsync(new ClarionTokenizer(doc.getText()).tokenize(), doc, finder);
        assert.deepStrictEqual(flagged(diags), ['Nowhere'], 'only the sentinel is undeclared');
    });
});
