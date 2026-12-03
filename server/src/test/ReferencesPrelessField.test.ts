/**
 * Find All References on a field of a PRE-less structure lists only that field.
 *
 * A field of a structure without PRE is reached only as `Struct.Field` (Language Reference,
 * Field Qualification; #350). A bare word spelled like it is some other symbol. The search
 * listed every bare `target` in the files it read: parameter names in prototypes, a local
 * of a procedure, and the TARGET built-in. #845 made the same cut for a PRE()'d structure.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Location } from 'vscode-languageserver-protocol';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { setServerInitialized } from '../serverState';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

const CLW = [
    '  PROGRAM',                                         // 0
    '  MAP',                                             // 1
    'AddTotal     PROCEDURE(*? Target,BYTE Kind)',       // 2  a parameter name
    'Report1      PROCEDURE',                            // 3
    '  END',                                             // 4
    'TotQ         QUEUE,TYPE',                           // 5
    'Source         ANY',                                // 6
    'Target         ANY',                                // 7  the field searched for
    '             END',                                  // 8
    'Totals       GROUP',                                // 9
    'Target         LONG',                               // 10 another PRE-less structure's field
    '             END',                                  // 11
    'Tq           TotQ',                                 // 12
    '  CODE',                                            // 13
    '  Tq.Target = 1',                                   // 14 the field
    '  Totals.Target = 2',                               // 15 the other field
    "  TARGET{PROP:Text} = 'x'",                         // 16 the built-in
    'AddTotal     PROCEDURE(*? Target,BYTE Kind)',       // 17 a parameter name
    '  CODE',                                            // 18
    '  Target = Kind',                                   // 19 the parameter
    'Report1      PROCEDURE',                            // 20
    'Target         LONG',                               // 21 a local
    '  CODE',                                            // 22
    '  Target += 1',                                     // 23 the local
    '  Tq.Target = Target',                              // 24 the field, then the local
];

suite('Find All References on a PRE-less structure field skips bare words', () => {
    let fx: DiskSolution;
    let clw: TextDocument;

    suiteSetup(() => {
        setServerInitialized(true);
        fx = createDiskSolution({ 'preless.clw': CLW });
        clw = fx.open('preless.clw');
    });
    suiteTeardown(() => fx.dispose());

    async function refs(line: number, character: number): Promise<string[]> {
        const r: Location[] | null = await new ReferencesProvider().provideReferences(clw, { line, character }, { includeDeclaration: true });
        return [...new Set((r ?? []).map(l => `${l.range.start.line}:${l.range.start.character}`))].sort();
    }

    const at = (line: number, word: string, from = 0): string => `${line}:${CLW[line].indexOf(word, from)}`;

    test('from the TYPE queue field\'s declaration', async function () {
        this.timeout(10000);
        assert.deepStrictEqual(await refs(7, 2), [at(14, 'Target'), at(24, 'Target'), at(7, 'Target')].sort());
    });

    test('from Tq.Target', async function () {
        this.timeout(10000);
        assert.deepStrictEqual(await refs(14, CLW[14].indexOf('Target') + 1),
            [at(14, 'Target'), at(24, 'Target'), at(7, 'Target')].sort());
    });

    test('the other group\'s field keeps to itself', async function () {
        this.timeout(10000);
        assert.deepStrictEqual(await refs(10, 2), [at(10, 'Target'), at(15, 'Target')].sort());
    });
});

// A TYPE field reached through typed variables with their own PRE (one prefix the tokenizer keeps
// whole, one longer than eight characters that it splits), a procedure-local PRE-less GROUP, and a
// chain in a module that is not open (its text is read from disk).
const PROG = [
    '  PROGRAM',                                   // 0
    '  MAP',                                       // 1
    'Report1      PROCEDURE',                      // 2
    '  END',                                       // 3
    'TotQ         QUEUE,TYPE',                     // 4
    'Target         LONG',                         // 5  the TYPE field
    '             END',                            // 6
    'Tq           QUEUE(TotQ),PRE(TOTALSQUE)',     // 7
    '             END',                            // 8
    'Sq           QUEUE(TotQ),PRE(SQ)',            // 9
    '             END',                            // 10
    '  CODE',                                      // 11
    '  TOTALSQUE:Target = 1',                      // 12 the TYPE field, long prefix
    '  SQ:Target = 2',                             // 13 the TYPE field, short prefix
    'Report1      PROCEDURE',                      // 14
    'Target       LONG',                           // 15 a local
    'Totals       GROUP',                          // 16
    'Target         LONG',                         // 17 the local GROUP's field
    '             END',                            // 18
    '  CODE',                                      // 19
    '  Target = 1',                                // 20 the local
    '  Totals.Target = 2',                         // 21 the local GROUP's field
];

const MOD = [
    "  MEMBER('prog.clw')",                        // 0
    '  MAP',                                       // 1
    '  END',                                       // 2
    'Use1         PROCEDURE',                      // 3
    'Target       LONG',                           // 4  a local
    'Hold         GROUP',                          // 5
    'Q              &TotQ',                        // 6
    '             END',                            // 7
    '  CODE',                                      // 8
    '  Target = Hold.Q.Target',                    // 9  the local, then the TYPE field
];

suite('Find All References on a PRE-less field: prefixes, local groups, closed modules', () => {
    let fx: DiskSolution;
    let prog: TextDocument;

    suiteSetup(() => {
        setServerInitialized(true);
        fx = createDiskSolution({ 'prog.clw': PROG, 'mod.clw': MOD });
        prog = fx.open('prog.clw');   // mod.clw stays closed
    });
    suiteTeardown(() => fx.dispose());

    async function refs(line: number, character: number): Promise<string[]> {
        const r: Location[] | null = await new ReferencesProvider().provideReferences(prog, { line, character }, { includeDeclaration: true });
        return [...new Set((r ?? []).map(l =>
            `${l.uri.substring(l.uri.lastIndexOf('/') + 1)}:${l.range.start.line}:${l.range.start.character}`))].sort();
    }

    test('the TYPE field: through both typed variables\' prefixes and a chain in a closed module', async function () {
        this.timeout(10000);
        assert.deepStrictEqual(await refs(5, 2), [
            'mod.clw:9:18',
            'prog.clw:12:12',
            'prog.clw:13:5',
            'prog.clw:5:0',
        ]);
    });

    test('a procedure-local PRE-less GROUP field: not the local spelled like it', async function () {
        this.timeout(10000);
        assert.deepStrictEqual(await refs(17, 2), ['prog.clw:17:0', 'prog.clw:21:9']);
    });
});
