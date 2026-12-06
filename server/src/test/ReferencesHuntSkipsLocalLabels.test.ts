/**
 * Find All References on a word with no visible declaration does not adopt another
 * procedure's local as its declaration.
 *
 * `TARGET{PROP:Pixels}` names the built-in property target; nothing declares it. The
 * procedure hunt's last resort took the first column-0 label spelled like it in any project
 * file, a ROUTINE's DATA local in another module, and searched every file for the bare word:
 * the built-in, the local and every other `target` were listed as one symbol. A label after
 * the file's data section (first procedure body, PROGRAM CODE or ROUTINE) belongs to a
 * procedure or routine, so the hunt now skips it.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Location } from 'vscode-languageserver-protocol';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { setServerInitialized } from '../serverState';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

const PROG = [
    '  PROGRAM',                                   // 0
    '  MAP',                                       // 1
    "    MODULE('mod1.clw')",                      // 2
    'Fit         PROCEDURE',                       // 3
    '    END',                                     // 4
    "    MODULE('mod2.clw')",                      // 5
    'Resize      PROCEDURE',                       // 6
    '    END',                                     // 7
    '  END',                                       // 8
    '  CODE',                                      // 9
    '  Resize()',                                  // 10
];

const MOD1 = [
    "  MEMBER('prog.clw')",                        // 0
    'Fit         PROCEDURE',                       // 1
    '  CODE',                                      // 2
    '  DO Calc',                                   // 3
    'Calc        ROUTINE',                         // 4
    ' DATA',                                       // 5
    'Target      LONG',                            // 6  a routine local
    ' CODE',                                       // 7
    '  Target = 1',                                // 8
];

const MOD2 = [
    "  MEMBER('prog.clw')",                        // 0
    'Resize      PROCEDURE',                       // 1
    'Height      LONG',                            // 2
    '  CODE',                                      // 3
    '  SETTARGET(,1)',                             // 4
    '  TARGET{PROP:Pixels} = TRUE',                // 5  the built-in
    '  Height = TARGET{PROP:Height}',              // 6  the built-in
    '  SETTARGET()',                               // 7
];

suite('Find All References: the procedure hunt skips other procedures\' locals', () => {
    let fx: DiskSolution;
    let mod2: TextDocument;

    suiteSetup(() => {
        setServerInitialized(true);
        fx = createDiskSolution({ 'prog.clw': PROG, 'mod1.clw': MOD1, 'mod2.clw': MOD2 });
        fx.open('prog.clw');
        fx.open('mod1.clw');
        mod2 = fx.open('mod2.clw');
    });
    suiteTeardown(() => fx.dispose());

    async function refs(line: number, character: number): Promise<string[]> {
        const r: Location[] | null = await new ReferencesProvider().provideReferences(mod2, { line, character }, { includeDeclaration: true });
        return [...new Set((r ?? []).map(l => `${l.uri.substring(l.uri.lastIndexOf('/') + 1)}:${l.range.start.line}`))].sort();
    }

    test('TARGET does not adopt a routine local of another module', async function () {
        this.timeout(10000);
        assert.deepStrictEqual(await refs(5, 3), []);
    });
});

// Where a file's data section ends, asked of the hunt's label lookup directly.
suite('The procedure hunt\'s label lookup stops at the end of the data section', () => {
    function labelLine(word: string, lines: string[]): number | null {
        const tokens = new ClarionTokenizer(lines.join('\r\n')).tokenize();
        return (new ReferencesProvider() as unknown as {
            findLabelDeclarationLine(w: string, t: unknown[]): number | null;
        }).findLabelDeclarationLine(word.toLowerCase(), tokens);
    }

    const PROGRAM = [
        '  PROGRAM',                               // 0
        '  MAP',                                   // 1
        'Fit         PROCEDURE',                   // 2  a MAP prototype, not a body
        '  END',                                   // 3
        'Holder      CLASS,TYPE',                  // 4
        'Run           PROCEDURE',                 // 5  a method declaration, not a body
        '            END',                         // 6
        'QType       QUEUE,TYPE',                  // 7  global data after both
        'Item          LONG',                      // 8
        '            END',                         // 9
        '  CODE',                                  // 10
        'Again',                                   // 11 a statement label
        '  DO Init',                               // 12
        'Init        ROUTINE',                     // 13
        ' DATA',                                   // 14
        'Local       LONG',                        // 15 a routine local
        ' CODE',                                   // 16
        'Fit         PROCEDURE',                   // 17
        'Inner       LONG',                        // 18 a procedure local
        '  CODE',                                  // 19
    ];

    test('global data after MAP prototypes and CLASS method declarations is found', () => {
        assert.strictEqual(labelLine('QType', PROGRAM), 7);
    });

    test('a statement label and a ROUTINE local in the main code are not', () => {
        assert.strictEqual(labelLine('Again', PROGRAM), null);
        assert.strictEqual(labelLine('Local', PROGRAM), null);
    });

    test('a procedure\'s local is not', () => {
        assert.strictEqual(labelLine('Inner', PROGRAM), null);
    });

    test('a file of declarations only is searched to its end', () => {
        assert.strictEqual(labelLine('Last', ['Some        GROUP,TYPE', 'A             LONG', '            END', 'Last        LONG']), 3);
    });

    test('a procedure type, or a procedure field of a QUEUE, does not end the data section', () => {
        const lines = [
            '  PROGRAM',                           // 0
            '  MAP',                               // 1
            '  END',                               // 2
            'ProcT       PROCEDURE(LONG),TYPE',    // 3  a procedure type is data
            'CbQ         QUEUE',                   // 4
            'Cb            PROCEDURE(LONG)',       // 5  a procedure field
            '            END',                     // 6
            'After       LONG',                    // 7
            '  CODE',                              // 8
        ];
        assert.strictEqual(labelLine('CbQ', lines), 4);
        assert.strictEqual(labelLine('After', lines), 7);
        // An INCLUDEd file of declarations, the usual home of procedure types (lower-case TYPE too).
        assert.strictEqual(labelLine('Last', ['ProcU       PROCEDURE(STRING s),LONG,type', 'Last        LONG']), 1);
    });

    test('an INCLUDEd file holding only a ROUTINE has no data section', () => {
        assert.strictEqual(labelLine('Count', ['Calc        ROUTINE', ' DATA', 'Count       LONG', ' CODE', '  Count = 1']), null);
    });
});
