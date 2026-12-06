import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Range } from 'vscode-languageserver/node';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import {
    IntroduceEquateCodeActionProvider, EquateScope, extractMemberProgramName
} from '../providers/IntroduceEquateCodeActionProvider';

/**
 * #281 — Introduce EQUATE: detect the literal under the cursor and compute the candidate data
 * sections it could be declared in. The scope list is the load-bearing part — a routine with DATA,
 * the enclosing procedure, and the file-level section (module vs global per file type).
 */

function createDocument(content: string, uri: string): TextDocument {
    return TextDocument.create(uri, 'clarion', 1, content);
}

function invoke(content: string, uri: string, line: number, character: number) {
    const doc = createDocument(content, uri);
    TokenCache.getInstance().getTokens(doc);
    const actions = new IntroduceEquateCodeActionProvider()
        .provideCodeActions(doc, Range.create(line, character, line, character));
    return actions;
}

/** Pull the command arguments the action carries to the client. */
function args(actions: ReturnType<IntroduceEquateCodeActionProvider['provideCodeActions']>) {
    assert.strictEqual(actions.length, 1, 'expected one Introduce EQUATE action');
    const a = actions[0].command!.arguments!;
    return {
        literal: a[1] as { line: number; startChar: number; endChar: number; endLine?: number },
        value: a[2] as string,
        scopes: a[3] as EquateScope[]
    };
}

suite('#281 IntroduceEquateCodeActionProvider', () => {
    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
    });

    test('numeric literal in a PROGRAM procedure → offers procedure + global scopes', () => {
        const src = [
            '  PROGRAM',        // 0
            '  MAP',            // 1
            '  END',            // 2
            '  CODE',           // 3  (program CODE — global data goes before here)
            'MyProc PROCEDURE', // 4
            '  CODE',           // 5
            '  Count = 42'      // 6
        ].join('\n');
        const { value, scopes, literal } = args(invoke(src, 'file:///eq-prog.clw', 6, 11));
        assert.strictEqual(value, '42');
        assert.strictEqual(literal.line, 6);
        assert.deepStrictEqual(scopes.map(s => s.label), ['This procedure (local data)', 'Global']);
        // local data inserts before the procedure's CODE (line 5); global before the program CODE (line 3).
        assert.strictEqual(scopes[0].insertLine, 5);
        assert.strictEqual(scopes[1].insertLine, 3);
    });

    test('Global lands after the MAP, not inside it, when the MAP has prototypes (real-file shape)', () => {
        const src = [
            '  PROGRAM',        // 0
            '  MAP',            // 1
            'Foo   PROCEDURE',  // 2  (prototype INSIDE the MAP — must not be the anchor)
            '  END',            // 3
            'GlobalX  LONG',    // 4  (global data)
            '  CODE',           // 5  (program CODE — global data ends here)
            '  Foo',            // 6
            'Foo PROCEDURE',    // 7  (implementation)
            '  CODE',           // 8
            '  Y = 10'          // 9
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq-map.clw', 9, 8));
        const global = scopes.find(s => s.label === 'Global')!;
        assert.ok(global, 'a Global scope is offered');
        assert.strictEqual(global.insertLine, 5, 'inserts before the program CODE (after the MAP), not inside the MAP');
    });

    test('string literal in a MEMBER procedure → file scope labelled "This module"', () => {
        const src = [
            "  MEMBER('prog')", // 0
            'MyProc PROCEDURE', // 1
            '  CODE',           // 2
            "  Name = 'Main'"   // 3
        ].join('\n');
        const { value, scopes } = args(invoke(src, 'file:///eq-member.clw', 3, 11));
        assert.strictEqual(value, "'Main'");
        assert.deepStrictEqual(scopes.map(s => s.label), ['This procedure (local data)', 'This module']);
    });

    test('literal inside a routine WITH a DATA section → offers routine, procedure and module scopes', () => {
        const src = [
            "  MEMBER('prog')", // 0
            'MyProc PROCEDURE', // 1
            '  CODE',           // 2
            '  DO Setup',       // 3
            'Setup ROUTINE',    // 4
            '  DATA',           // 5
            'X   LONG',         // 6
            '  CODE',           // 7
            '  X = 42'          // 8
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq-routine.clw', 8, 7));
        assert.deepStrictEqual(scopes.map(s => s.label), [
            'This routine (routine data)',
            'This procedure (local data)',
            'This module'
        ]);
    });

    test('no action when the cursor is not on a literal', () => {
        const src = [
            "  MEMBER('prog')",
            'MyProc PROCEDURE',
            '  CODE',
            '  Count = 42'
        ].join('\n');
        // char 4 is inside the identifier "Count", not the literal.
        assert.strictEqual(invoke(src, 'file:///eq-noop.clw', 3, 4).length, 0);
    });

    test('a bare / empty MEMBER offers no global scope (only module + local)', () => {
        for (const member of ['  MEMBER', '  MEMBER()', "  MEMBER('')"]) {
            const src = [member, 'MyProc PROCEDURE', '  CODE', '  Count = 42'].join('\n');
            const { scopes } = args(invoke(src, `file:///eq-empty-${member.trim()}.clw`, 3, 11));
            assert.deepStrictEqual(
                scopes.map(s => s.label),
                ['This procedure (local data)', 'This module'],
                `no Global for "${member.trim()}"`
            );
        }
    });

    test("a named MEMBER whose program file can't be resolved degrades to module + local", () => {
        const src = ["  MEMBER('NoSuchProgram')", 'MyProc PROCEDURE', '  CODE', '  Count = 42'].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq-missing.clw', 3, 11));
        assert.deepStrictEqual(scopes.map(s => s.label), ['This procedure (local data)', 'This module']);
    });
});

suite('#281 extractMemberProgramName', () => {
    setup(() => { setServerInitialized(true); TokenCache.getInstance().clearAllTokens(); });

    function nameOf(memberLine: string): string | null {
        const doc = createDocument(`${memberLine}\nMyProc PROCEDURE\n  CODE`, 'file:///member-name.clw');
        return extractMemberProgramName(TokenCache.getInstance().getTokens(doc));
    }

    test("MEMBER('MyApp') → 'MyApp'", () => assert.strictEqual(nameOf("  MEMBER('MyApp')"), 'MyApp'));
    test('bare MEMBER → null', () => assert.strictEqual(nameOf('  MEMBER'), null));
    test('MEMBER() → null', () => assert.strictEqual(nameOf('  MEMBER()'), null));
    test("MEMBER('') → null", () => assert.strictEqual(nameOf("  MEMBER('')"), null));
});

suite('#281 cross-file Global from a MEMBER', () => {
    let tmpDir: string;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clarion-eq-'));
    });

    teardown(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    // Both the bare-name form MEMBER('MyApp') and the full-filename form MEMBER('MyApp.clw')
    // (AppGen-generated code emits the latter) must resolve to MyApp.clw — not MyApp.clw.clw.
    for (const memberArg of ['MyApp', 'MyApp.clw']) {
        test(`MEMBER('${memberArg}') offers a cross-file Global scope targeting the resolved PROGRAM file`, () => {
            // Program file sits next to the member (sibling-directory resolution, no solution needed).
            // Its MAP carries a prototype before CODE — the cross-file global must land after the MAP.
            fs.writeFileSync(
                path.join(tmpDir, 'MyApp.clw'),
                ['  PROGRAM', '  MAP', 'Foo   PROCEDURE', '  END', 'GlobalX  LONG', '  CODE'].join('\n')
            );
            const memberPath = path.join(tmpDir, 'sub.clw');
            const memberUri = 'file:///' + memberPath.replace(/\\/g, '/');

            const src = [`  MEMBER('${memberArg}')`, 'MyProc PROCEDURE', '  CODE', '  Count = 42'].join('\n');
            const { scopes } = args(invoke(src, memberUri, 3, 11));

            assert.deepStrictEqual(scopes.map(s => s.label), [
                'This procedure (local data)',
                'This module',
                'Global (in MyApp.clw)'
            ]);
            const global = scopes.find(s => s.label.startsWith('Global'))!;
            assert.ok(global.uri && global.uri.toLowerCase().includes('myapp.clw'), 'global scope targets MyApp.clw');
            assert.strictEqual(global.insertLine, 5, 'global data inserts before the PROGRAM CODE (after the MAP)');
        });
    }
});

/**
 * #709 — a literal in a scope's DATA (above its CODE) got its EQUATE inserted just before CODE,
 * below the use; an EQUATE must be declared before it is used in data, so the build failed
 * ("Unknown identifier"). It now goes before the declaration that contains the literal — the
 * outermost structure spanning it (a whole WINDOW), or the first line of a `|`-continued one.
 */
suite('#709 Introduce EQUATE places the EQUATE above a use in data', () => {
    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
    });

    const scope = (scopes: EquateScope[], label: string) => scopes.find(s => s.label.startsWith(label))!;

    test('bug-pin: a FORMAT string inside a WINDOW in procedure data → before the WINDOW', () => {
        const src = [
            '  PROGRAM',                                                   // 0
            '  MAP',                                                       // 1
            'MainWindow PROCEDURE',                                        // 2
            '  END',                                                       // 3
            '  CODE',                                                      // 4
            'MainWindow PROCEDURE',                                        // 5
            'Total      LONG',                                             // 6
            "Window WINDOW('Invoicing'),AT(,,660,344),SYSTEM",             // 7
            '       LIST,AT(8,8,640,200),USE(?List),FROM(Q), |',           // 8
            "             FORMAT('56R(2)|M~Invoice~C(0)@n_9@')",           // 9
            '     END',                                                    // 10
            '  CODE',                                                      // 11
            '  OPEN(Window)',                                              // 12
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq709-window.clw', 9, 22));
        assert.strictEqual(scope(scopes, 'This procedure').insertLine, 7, 'before the WINDOW, not before CODE (11)');
    });

    test('bug-pin: a literal on a continuation line of a simple declaration → before its first line', () => {
        const src = [
            '  PROGRAM',                        // 0
            '  MAP',                            // 1
            'P PROCEDURE',                      // 2
            '  END',                            // 3
            '  CODE',                           // 4
            'P PROCEDURE',                      // 5
            'Msg   STRING(40), |',              // 6
            "      NAME('MessageText')",        // 7
            '  CODE',                           // 8
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq709-cont.clw', 7, 14));
        assert.strictEqual(scope(scopes, 'This procedure').insertLine, 6);
    });

    // #905: each line was read with its own line ending, so the comment strip (`/!.*$/`) never
    // matched and a `|` followed by a comment did not read as a continuation.
    for (const [eol, name] of [['\n', 'LF'], ['\r\n', 'CRLF']] as const) {
        test(`bug-pin #905: a | continuation followed by a comment (${name}) → before its first line`, () => {
            const src = [
                '  PROGRAM',                            // 0
                '  MAP',                                // 1
                'P PROCEDURE',                          // 2
                '  END',                                // 3
                '  CODE',                               // 4
                'P PROCEDURE',                          // 5
                "Msg   STRING(40), |   ! it's external", // 6
                "      NAME('MessageText')",            // 7
                '  CODE',                               // 8
            ].join(eol);
            const { scopes } = args(invoke(src, `file:///eq905-cont-${name}.clw`, 7, 14));
            assert.strictEqual(scope(scopes, 'This procedure').insertLine, 6);
        });

        // The cut must skip a `!` inside a string, or `STRING('a!b'), |` loses its `|`.
        test(`#905: a | continuation after a string holding a ! (${name}) → before its first line`, () => {
            const src = [
                '  PROGRAM',                            // 0
                '  MAP',                                // 1
                'P PROCEDURE',                          // 2
                '  END',                                // 3
                '  CODE',                               // 4
                'P PROCEDURE',                          // 5
                "Msg   STRING('a!b'), |",               // 6
                "      NAME('MessageText')",            // 7
                '  CODE',                               // 8
            ].join(eol);
            const { scopes } = args(invoke(src, `file:///eq905-bang-${name}.clw`, 7, 14));
            assert.strictEqual(scope(scopes, 'This procedure').insertLine, 6);
        });
    }

    test('bug-pin: a literal in a PROGRAM\'s global data → Global goes before that declaration', () => {
        const src = [
            '  PROGRAM',                        // 0
            '  MAP',                            // 1
            '  END',                            // 2
            "Title  STRING('Invoicing')",       // 3
            '  CODE',                           // 4
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq709-global.clw', 3, 18));
        assert.strictEqual(scope(scopes, 'Global').insertLine, 3);
    });

    test('bug-pin: a literal in a MEMBER file\'s module data → This module goes before that declaration', () => {
        const src = [
            '  MEMBER()',                       // 0
            '  MAP',                            // 1
            '  END',                            // 2
            "Prefix  STRING('INV-')",           // 3
            'P PROCEDURE',                      // 4
            '  CODE',                           // 5
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq709-module.clw', 3, 19));
        assert.strictEqual(scope(scopes, 'This module').insertLine, 3);
    });

    test('control: a literal in CODE still goes just before CODE', () => {
        const src = [
            '  PROGRAM', '  MAP', 'P PROCEDURE', '  END', '  CODE',
            'P PROCEDURE',                      // 5
            'Count LONG',                       // 6
            '  CODE',                           // 7
            '  Count = 42',                     // 8
        ].join('\n');
        const { scopes } = args(invoke(src, 'file:///eq709-code.clw', 8, 11));
        assert.strictEqual(scope(scopes, 'This procedure').insertLine, 7);
    });
});

/**
 * #710 — a string built from literals joined with `&` across `|` lines lost all but the literal
 * under the cursor. The EQUATE now takes the whole chain verbatim and the whole chain is replaced
 * (compiler-verified: an EQUATE of concatenated string constants builds, `|` lines included). The
 * chain is only string literals and `&`, so it stops at anything else.
 */
suite('#710 Introduce EQUATE takes the whole concatenated string', () => {
    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
    });

    const SRC = [
        '  PROGRAM',                             // 0
        '  MAP',                                 // 1
        '  END',                                 // 2
        'S  STRING(80)',                         // 3
        '  CODE',                                // 4
        "  S = 'some string' & |",               // 5
        "      'Some more string' & |",          // 6
        "      'even more string'",              // 7
    ].join('\n');
    const CHAIN = "'some string' & |\n      'Some more string' & |\n      'even more string'";

    test('bug-pin: on the middle literal, the EQUATE value is the whole chain and the range covers it', () => {
        const { value, literal } = args(invoke(SRC, 'file:///eq710-mid.clw', 6, 10));
        assert.strictEqual(value, CHAIN);
        assert.deepStrictEqual(literal, { line: 5, startChar: 6, endLine: 7, endChar: 24 });
    });

    test('bug-pin: on the first or the last literal, the same whole chain', () => {
        assert.strictEqual(args(invoke(SRC, 'file:///eq710-first.clw', 5, 9)).value, CHAIN);
        assert.strictEqual(args(invoke(SRC, 'file:///eq710-last.clw', 7, 10)).value, CHAIN);
    });

    test('a chain on one line', () => {
        const src = ['  PROGRAM', '  MAP', '  END', 'S  STRING(40)', '  CODE', "  S = 'a' & 'b' & 'c'"].join('\n');
        const { value, literal } = args(invoke(src, 'file:///eq710-oneline.clw', 5, 13));
        assert.strictEqual(value, "'a' & 'b' & 'c'");
        assert.deepStrictEqual(literal, { line: 5, startChar: 6, endLine: 5, endChar: 21 });
    });

    test('the chain stops at anything that is not a literal: the meaning is unchanged', () => {
        const src = ['  PROGRAM', '  MAP', '  END', 'S  STRING(40)', 'V  STRING(10)', '  CODE', "  S = 'a' & V & 'b'"].join('\n');
        const { value, literal } = args(invoke(src, 'file:///eq710-var.clw', 6, 8));
        assert.strictEqual(value, "'a'");
        assert.deepStrictEqual(literal, { line: 6, startChar: 6, endLine: 6, endChar: 9 });
    });

    test('a lone literal is unchanged', () => {
        const src = ['  PROGRAM', '  MAP', '  END', 'S  STRING(40)', '  CODE', "  S = 'only'"].join('\n');
        const { value, literal } = args(invoke(src, 'file:///eq710-lone.clw', 5, 9));
        assert.strictEqual(value, "'only'");
        assert.deepStrictEqual(literal, { line: 5, startChar: 6, endLine: 5, endChar: 12 });
    });
});
