/**
 * #1000 — a column-0 label spelled EMBED or ENDSECTION.
 *
 *     Embed      CLASS
 *     Go           PROCEDURE
 *                END
 *       CODE
 *       Embed.Go()
 *     Embed.Go   PROCEDURE
 *       CODE
 *
 * The tokenizer listed EMBED and ENDSECTION with the compiler directives, so a column-0 name
 * spelled like them was not read as a label: `Embed CLASS` declared nothing, `Embed.Go
 * PROCEDURE` came out as one label, and the uses through it split. Neither is a Win32 compiler directive: EMBED is a template #PROMPT entry
 * type and #ENDSECTION a template and project-system word. Compiled on Clarion 10 and 12, both
 * build as a label and as a receiver, and `EMBED('x')` / `ENDSECTION` in code read as calls to
 * an unknown procedure, skipping nothing. The real directives keep their meaning.
 */
import * as assert from 'assert';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { Token, TokenType } from '../tokenizer/TokenTypes';
import { setServerInitialized } from '../serverState';

const tokenize = (lines: string[]): Token[] => new ClarionTokenizer(lines.join('\r\n')).tokenize();
const show = (t: Token) => `${TokenType[t.type]}:${t.value}@${t.start}`;
const onLine = (tokens: Token[], line: number) => tokens.filter(t => t.line === line);
const at = (tokens: Token[], line: number) => onLine(tokens, line).map(show).join(' ');

const WORDS = ['Embed', 'EMBED', 'embed', 'Endsection', 'ENDSECTION'];

suite('A column-0 label spelled EMBED or ENDSECTION (#1000)', () => {
    setup(() => setServerInitialized(true));

    for (const w of WORDS) {
        test(`${w} CLASS declares a class whose method is implemented as ${w}.Go`, () => {
            const lines = [
                '  PROGRAM',                         // 0
                '  MAP',                             // 1
                '  END',                             // 2
                `${w}      CLASS`,                   // 3
                'Go           PROCEDURE',            // 4
                '           END',                    // 5
                '  CODE',                            // 6
                `  ${w}.Go()`,                       // 7
                `${w}.Go   PROCEDURE`,               // 8
                '  CODE',                            // 9
            ];
            const tokens = tokenize(lines);
            const decl = onLine(tokens, 3);
            assert.strictEqual(show(decl[0]), `Label:${w}@0`, at(tokens, 3));
            const cls = decl.find(t => t.type === TokenType.Structure);
            assert.strictEqual(cls?.value.toUpperCase(), 'CLASS', at(tokens, 3));
            assert.strictEqual(cls?.finishesAt, 5, `the CLASS closes at its END: ${at(tokens, 3)}`);

            const call = onLine(tokens, 7);
            assert.ok(call.some(t => t.type === TokenType.StructureField && t.value === `${w}.Go`),
                `${w}.Go is a member access: ${at(tokens, 7)}`);
            assert.ok(!call.some(t => t.type === TokenType.Directive), `no directive on the call: ${at(tokens, 7)}`);

            // As through any other name: the class's label, then the method's name.
            const impl = onLine(tokens, 8);
            assert.deepStrictEqual(impl.slice(0, 2).map(show), [`Label:${w}@0`, `Variable:Go@${w.length + 1}`], at(tokens, 8));
            assert.ok(!impl.some(t => t.type === TokenType.Directive), at(tokens, 8));
        });
    }

    test('an indented EMBED or ENDSECTION is a name, not a directive', () => {
        const tokens = tokenize([
            '  PROGRAM',            // 0
            '  MAP',                // 1
            '  END',                // 2
            '  CODE',               // 3
            "  EMBED('x')",         // 4
            '  ENDSECTION',         // 5
            '  y = Embed.Dims',     // 6
        ]);
        for (const line of [4, 5, 6]) {
            assert.ok(!onLine(tokens, line).some(t => t.type === TokenType.Directive), at(tokens, line));
        }
    });

    // Guards: the real directives, and the words that are never labels, keep their meaning at column 0.

    test('COMPILE, OMIT, SECTION, INCLUDE and PRAGMA at column 0 stay directives', () => {
        const lines = [
            "COMPILE('***',_X_)",       // 0
            "OMIT('***',_X_)",          // 1
            "SECTION('One')",           // 2
            "INCLUDE('a.inc')",         // 3
            "PRAGMA('link(a.lib)')",    // 4
            "  COMPILE('***',_X_)",     // 5
            "  OMIT('***',_X_)",        // 6
            "  SECTION('Two')",         // 7
            "  INCLUDE('a.inc')",       // 8
            "  PRAGMA('link(a.lib)')",  // 9
        ];
        const tokens = tokenize(lines);
        lines.forEach((text, line) => {
            const first = onLine(tokens, line)[0];
            assert.strictEqual(first && TokenType[first.type], 'Directive', `${text.trim()}: ${at(tokens, line)}`);
            assert.ok(!onLine(tokens, line).some(t => t.type === TokenType.Label), `${text.trim()}: ${at(tokens, line)}`);
        });
    });

    test('END, CODE and DATA at column 0 are not labels', () => {
        const tokens = tokenize([
            '  PROGRAM',        // 0
            'Grp  GROUP',       // 1
            'n      LONG',      // 2
            'END',              // 3
            'CODE',             // 4
            'DATA',             // 5
        ]);
        for (const line of [3, 4, 5]) {
            assert.ok(!onLine(tokens, line).some(t => t.type === TokenType.Label), at(tokens, line));
        }
    });
});
