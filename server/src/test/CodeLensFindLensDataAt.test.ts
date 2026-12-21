import * as assert from 'assert';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { DocumentStructure } from '../DocumentStructure';
import { buildCodeLenses, findLensDataAt } from '../providers/ClarionCodeLensProvider';

/**
 * Find All References takes a fast path when the cursor is on a declaration with a CodeLens: it
 * answers from the lens reference cache, and on a miss stores what it found under the lens key.
 * The lookup used to fall back to the nearest lens on the line, so FAR on a parameter of a
 * PROCEDURE line answered with the procedure's cached references, or stored the parameter's
 * references as the procedure's: every later FAR on that line (another parameter, the
 * procedure itself) and the procedure's lens count got the first answer.
 */
const LINES = [
    '  PROGRAM',                                                        // 0
    '  MAP',                                                            // 1
    'Compute   PROCEDURE(LONG pCount, STRING pName)',                   // 2
    '  END',                                                            // 3
    'Counter CLASS(BaseCls)',                                           // 4
    'Add       PROCEDURE(LONG pStep)',                                  // 5
    '        END',                                                      // 6
    '  CODE',                                                           // 7
    '',                                                                 // 8
    'Compute PROCEDURE(LONG pCount, STRING pName, LONG pMode=0)',       // 9
    '  CODE',                                                           // 10
    '  DO Tally',                                                       // 11
    'Tally   ROUTINE',                                                  // 12
    '  pCount += 1',                                                    // 13
    '',                                                                 // 14
    'Counter.Add PROCEDURE(LONG pStep)',                                // 15
    '  CODE',                                                           // 16
];

const tokens = (() => {
    const code = LINES.join('\r\n');
    const t = new ClarionTokenizer(code).tokenize();
    new DocumentStructure(t, LINES).process();
    return t;
})();
const lenses = buildCodeLenses('file:///test.clw', tokens);

/** The lens symbol answered for the cursor inside the first occurrence of `word` on `line`, or null. */
function at(line: number, word: string): string | null {
    const col = LINES[line].indexOf(word);
    assert.ok(col >= 0, `${word} not on line ${line}`);
    return findLensDataAt(lenses, { line, character: col + 1 })?.symbolName ?? null;
}

/** The lens symbol answered for the cursor at `character` on `line`, or null. */
const atColumn = (line: number, character: number) => findLensDataAt(lenses, { line, character })?.symbolName ?? null;

suite('Find All References: the lens fast path is for the declared name only', () => {
    test('the declared names themselves still find their lens', () => {
        assert.deepStrictEqual(
            { procedure: at(9, 'Compute'), method: at(15, 'Add'), routine: at(12, 'Tally'), cls: at(4, 'Counter') },
            { procedure: 'Compute', method: 'Counter.Add', routine: 'Tally', cls: 'Counter' });
    });

    test('the name\'s first column (where a lens click asks) and the column right after it', () => {
        // 'Compute' is columns 0-6 on line 9; 'Add' is columns 8-10 on line 15, after the dot.
        assert.deepStrictEqual(
            { procStart: atColumn(9, 0), procAfter: atColumn(9, 7), methodStart: atColumn(15, 8), methodAfter: atColumn(15, 11), dot: atColumn(15, 7) },
            { procStart: 'Compute', procAfter: 'Compute', methodStart: 'Counter.Add', methodAfter: 'Counter.Add', dot: null });
    });

    test('the parent in CLASS(Parent) is not the class', () => {
        assert.deepStrictEqual({ parent: at(4, 'BaseCls') }, { parent: null });
    });

    test('a parameter on a PROCEDURE line is not the procedure', () => {
        assert.deepStrictEqual(
            { pCount: at(9, 'pCount'), pName: at(9, 'pName'), pMode: at(9, 'pMode'), pStep: at(15, 'pStep') },
            { pCount: null, pName: null, pMode: null, pStep: null });
    });

    test('the PROCEDURE keyword and the class part of Class.Method are not the method', () => {
        assert.deepStrictEqual(
            { keyword: at(9, 'PROCEDURE'), classPart: at(15, 'Counter'), routineKeyword: at(12, 'ROUTINE') },
            { keyword: null, classPart: null, routineKeyword: null });
    });
});
