import * as assert from 'assert';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { TokenType } from '../tokenizer/TokenTypes';
import { planSparseLines } from '../tokenizer/SparseLines';

/**
 * #954 — a blank line, or one of spaces or tabs, after a `|` continuation ends the statement:
 * compiled on Clarion 10 and 12, the line after it starts a new statement. A line holding only
 * the continuation in between carries the statement on. The tokenizer skipped blank lines
 * before deciding, so the continuation state (#771's MODULE rule, #821's open parentheses)
 * crossed them; the sparse read's plan (#936) did the same.
 */
suite('A blank line after a continuation ends the statement (#954)', () => {
    const BETWEEN: { name: string; line: string }[] = [
        { name: 'an empty line', line: '' },
        { name: 'a line of spaces', line: '      ' },
        { name: 'a line of tabs', line: '\t\t' },
    ];

    function moduleType(code: string): TokenType {
        const tokens = new ClarionTokenizer(code).tokenize().filter(t => t.value.trim().toUpperCase() === 'MODULE');
        assert.strictEqual(tokens.length, 1);
        return tokens[0].type;
    }

    function classThenModule(between: string | null): string {
        return [
            "ProgressDlg   CLASS(),TYPE, |",
            ...(between === null ? [] : [between]),
            "              MODULE('Progress.clw'),LINK('Progress.obj',1)",
            "Construct       PROCEDURE()",
            "              END",
            ""].join('\n');
    }

    function queueIsStructure(code: string): boolean {
        return new ClarionTokenizer(code).tokenize()
            .some(t => t.type === TokenType.Structure && t.value.trim().toUpperCase() === 'QUEUE');
    }

    function prototypeWithQueue(between: string | null): string {
        return [
            "  PROGRAM",
            "  MAP",
            "    MODULE('')",
            "HTTPQueryInfo   PROCEDURE(LONG hRequest, |",
            ...(between === null ? [] : [between]),
            "                          LONG queue, |",
            "                          LONG buffer),SIGNED,PASCAL",
            "    END",
            "  END",
            "  CODE",
            ""].join('\n');
    }

    for (const b of BETWEEN) {
        test(`#771: after ${b.name}, MODULE starts a new statement`, () => {
            assert.strictEqual(moduleType(classThenModule(b.line)), TokenType.Structure);
        });

        test(`#821: after ${b.name}, no parenthesis is carried into the new statement`, () => {
            assert.strictEqual(queueIsStructure(prototypeWithQueue(b.line)), true);
        });

        test(`#936: after ${b.name}, the sparse plan starts a new statement`, () => {
            const lines = ["  CODE", "  X = 1 + |", b.line, "  Target = 2", ""];
            assert.deepStrictEqual(planSparseLines(lines, 'Target').nameStatements, [3, 3]);
        });
    }

    test('#771: a line holding only the continuation carries the statement on', () => {
        assert.strictEqual(moduleType(classThenModule("              |")), TokenType.Attribute);
    });

    test('#821: a line holding only the continuation carries the open parenthesis on', () => {
        assert.strictEqual(queueIsStructure(prototypeWithQueue("                          |")), false);
    });

    test('#936: a line holding only the continuation keeps the sparse statement whole', () => {
        const lines = ["  CODE", "  X = 1 + |", "      |", "  Target = 2", ""];
        assert.deepStrictEqual(planSparseLines(lines, 'Target').nameStatements, [1, 3]);
    });

    test('#771 with CRLF line endings: a blank line ends the statement, a bar-only line does not', () => {
        assert.strictEqual(moduleType(classThenModule('').replace(/\n/g, '\r\n')), TokenType.Structure);
        assert.strictEqual(moduleType(classThenModule('      ').replace(/\n/g, '\r\n')), TokenType.Structure);
        assert.strictEqual(moduleType(classThenModule("              |").replace(/\n/g, '\r\n')), TokenType.Attribute);
    });

    suite('a continuation and a blank line inside an OMIT block', () => {
        // The tokenizer reads the lines of an OMIT block as it reads any others; the terminator
        // line gives no token.
        function omitted(between: string): string {
            return [
                "  PROGRAM",                         // 0
                "  MAP",                             // 1
                "  END",                             // 2
                "ProgressDlg   CLASS(),TYPE",        // 3
                "              END",                 // 4
                "  OMIT('***')",                     // 5
                "Other   CLASS(),TYPE, |",           // 6
                between,                             // 7
                "              MODULE('Other.clw')", // 8
                "              END",                 // 9
                "  ***",                             // 10
                "  CODE",                            // 11
                "  x# = 1",                          // 12
                ""].join('\r\n');
        }
        const shape = (code: string, keep: (line: number) => boolean) => new ClarionTokenizer(code).tokenize()
            .filter(t => keep(t.line)).map(t => `${t.line}:${t.start}:${t.type}:${t.value}`);

        test('in the block, MODULE after the blank line starts a new statement', () => {
            const module = new ClarionTokenizer(omitted('')).tokenize().filter(t => t.value.toUpperCase() === 'MODULE');
            assert.deepStrictEqual(module.map(t => [t.line, t.type]), [[8, TokenType.Structure]]);
        });

        test('the terminator line gives no token', () => {
            assert.deepStrictEqual(shape(omitted(''), l => l === 10), []);
        });

        test('nothing outside the block moves: the same tokens as with a comment line, which already ended it', () => {
            const outside = (l: number) => l < 5 || l > 10;
            assert.deepStrictEqual(shape(omitted(''), outside), shape(omitted('! a note'), outside));
            assert.deepStrictEqual(shape(omitted(''), outside), shape(omitted('              |'), outside));
        });
    });

    test('control: a direct continuation is unchanged', () => {
        assert.strictEqual(moduleType(classThenModule(null)), TokenType.Attribute);
        assert.strictEqual(queueIsStructure(prototypeWithQueue(null)), false);
        const lines = ["  CODE", "  X = 1 + |", "  Target = 2", ""];
        assert.deepStrictEqual(planSparseLines(lines, 'Target').nameStatements, [1, 2]);
    });
});
