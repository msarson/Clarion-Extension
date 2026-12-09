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

    test('control: a direct continuation is unchanged', () => {
        assert.strictEqual(moduleType(classThenModule(null)), TokenType.Attribute);
        assert.strictEqual(queueIsStructure(prototypeWithQueue(null)), false);
        const lines = ["  CODE", "  X = 1 + |", "  Target = 2", ""];
        assert.deepStrictEqual(planSparseLines(lines, 'Target').nameStatements, [1, 2]);
    });
});
