/**
 * #996 — an implementation header for a method named like a structure keyword.
 *
 *     Bag          CLASS,TYPE
 *     Queue          PROCEDURE(LONG n)
 *                  END
 *     Bag.Queue    PROCEDURE(LONG n)
 *
 * The header tokenized as `Bag`, then `ueue`, and the procedure was labelled `Bag.ueue`: no
 * pattern accepts the keyword after the dot, and outside a CODE section the tokenizer stepped
 * over one character and matched the rest of the word. Methods named Queue, Group, Record, File,
 * Class, Window, Report, Map, View and Interface compile and run on Clarion 10 and 12.
 *
 * The other places these names appear were already right and are guarded here, with the
 * keywords' own uses and a structure closed by a lone period.
 */
import * as assert from 'assert';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { Token, TokenType } from '../tokenizer/TokenTypes';
import { ClarionDocumentSymbolProvider, ClarionDocumentSymbol } from '../providers/ClarionDocumentSymbolProvider';
import { setServerInitialized } from '../serverState';

const WORDS = ['Queue', 'Group', 'Record', 'File', 'Class', 'Window', 'Report', 'Map', 'View', 'Interface'];

/** One class with a method named `name`, its body and one ordinary method, in a MEMBER module. */
function classModule(name: string, header: string): string[] {
    return [
        "  MEMBER('app.clw')",                  // 0
        'Bag          CLASS,TYPE',               // 1
        `${name}          PROCEDURE(LONG n)`,     // 2
        'Show           PROCEDURE(LONG n)',      // 3
        '             END',                      // 4
        header,                                  // 5
        '  CODE',                                // 6
        'Bag.Show     PROCEDURE(LONG n)',        // 7
        '  CODE',                                // 8
    ];
}

const tokenize = (lines: string[]): Token[] => new ClarionTokenizer(lines.join('\r\n')).tokenize();
const onLine = (tokens: Token[], line: number) => tokens.filter(t => t.line === line);
const show = (t: Token) => `${TokenType[t.type]}:${t.value}@${t.start}`;
/** The PROCEDURE or FUNCTION token of the line, by its label and subtype. */
function header(tokens: Token[], line: number): string {
    const p = onLine(tokens, line).find(t => t.type === TokenType.Procedure || /^(PROCEDURE|FUNCTION)$/i.test(t.value));
    return p ? `${p.label} ${p.subType !== undefined ? TokenType[p.subType] : '-'}` : `no procedure: ${onLine(tokens, line).map(show).join(' ')}`;
}
/** The token that starts at `column` of the line. */
function at(tokens: Token[], line: number, column: number): string {
    const t = onLine(tokens, line).find(x => x.start === column);
    return t ? t.value : `none at ${column}: ${onLine(tokens, line).map(show).join(' ')}`;
}

function flatten(symbols: ClarionDocumentSymbol[], out: ClarionDocumentSymbol[] = []): ClarionDocumentSymbol[] {
    for (const s of symbols) { out.push(s); if (s.children) flatten(s.children as ClarionDocumentSymbol[], out); }
    return out;
}

suite('Tokenizer: a method named like a structure keyword keeps its name in the header (#996)', () => {
    setup(() => setServerInitialized(true));

    for (const w of WORDS) {
        const variants: Array<[string, string, string]> = [
            ['PROCEDURE', `Bag.${w}    PROCEDURE(LONG n)`, `Bag.${w}`],
            ['FUNCTION', `Bag.${w}    FUNCTION(LONG n),LONG`, `Bag.${w}`],
            ['a trailing comment', `Bag.${w}    PROCEDURE(LONG n) ! the ${w} method`, `Bag.${w}`],
            ['lowercase', `bag.${w.toLowerCase()}    procedure(LONG n)`, `bag.${w.toLowerCase()}`],
        ];
        for (const [what, text, label] of variants) {
            test(`${w}, ${what}: the header is labelled ${label} and its name starts at column 4`, () => {
                const tokens = tokenize(classModule(w, text));
                assert.strictEqual(header(tokens, 5), `${label} MethodImplementation`);
                assert.strictEqual(at(tokens, 5, 4), label.split('.')[1]);
            });
        }

        test(`${w}: the outline names the implementation Bag.${w}`, () => {
            const tokens = tokenize(classModule(w, `Bag.${w}    PROCEDURE(LONG n)`));
            const names = flatten(new ClarionDocumentSymbolProvider().provideDocumentSymbols(tokens, 'test://bag.clw'))
                .filter(s => s.range.start.line === 5 || s.range.start.line === 7).map(s => s.name);
            assert.deepStrictEqual(names, [`Bag.${w} ( LONG n )`, 'Bag.Show ( LONG n )']);
        });
    }

    // Guards: shapes that were right before #996 and must stay so.

    const GUARD = [
        "  MEMBER('app.clw')",                  // 0
        'Bag          CLASS,TYPE',               // 1
        'Queue          PROCEDURE(LONG n)',      // 2
        'Module         PROCEDURE',              // 3
        '             END',                      // 4
        'Grp          GROUP',                    // 5
        'Queue          LONG',                   // 6
        '             END',                      // 7
        'Bag.Iface.Queue PROCEDURE',             // 8
        '  CODE',                                // 9
        'Queue.Show   PROCEDURE',                // 10
        '  CODE',                                // 11
        'Bag.Module   PROCEDURE',                // 12
        '  CODE',                                // 13
        'Bag.Show     PROCEDURE',                // 14
        'y              LONG',                   // 15
        '  CODE',                                // 16
        '  SELF.Queue(1)',                       // 17
        '  y = Grp.Queue',                       // 18
        '  Grp.Record = y',                      // 19
    ];

    test('a 3-part header, a class named Queue and a method named Module keep their labels', () => {
        const tokens = tokenize(GUARD);
        assert.strictEqual(header(tokens, 8), 'Bag.Iface.Queue MethodImplementation');
        assert.strictEqual(header(tokens, 10), 'Queue.Show MethodImplementation');
        assert.strictEqual(header(tokens, 12), 'Bag.Module MethodImplementation');
    });

    test('a prototype and a GROUP member named Queue at column 0 are labels', () => {
        const tokens = tokenize(GUARD);
        assert.strictEqual(show(onLine(tokens, 2)[0]), 'Label:Queue@0');
        assert.strictEqual(show(onLine(tokens, 6)[0]), 'Label:Queue@0');
        assert.strictEqual(show(onLine(tokens, 5)[1]), 'Structure:GROUP@13');
    });

    test('a call and dotted data references to Queue and Record are one member-access token', () => {
        const tokens = tokenize(GUARD);
        assert.strictEqual(show(onLine(tokens, 17)[0]), 'StructureField:SELF.Queue@2');
        assert.strictEqual(onLine(tokens, 18).map(show).join(' '), 'Variable:y@2 Operator:=@4 StructureField:Grp.Queue@6');
        assert.strictEqual(show(onLine(tokens, 19)[0]), 'StructureField:Grp.Record@2');
    });

    test('a field named Record reached through its GROUP in a data section keeps its whole name', () => {
        const lines = [
            '  PROGRAM',                         // 0
            '  MAP',                             // 1
            '  END',                             // 2
            'Grp          GROUP',                // 3
            'Record         LONG',               // 4
            '             END',                  // 5
            'x            LIKE(Grp.Record)',     // 6
            '  CODE',                            // 7
        ];
        const tokens = tokenize(lines);
        const column = lines[6].indexOf('Record');
        const covering = onLine(tokens, 6).find(t => t.start <= column && column < t.start + t.value.length);
        assert.ok(covering && /(^|\.)Record$/.test(covering.value),
            `the token over Record: ${onLine(tokens, 6).map(show).join(' ')}`);
        assert.ok(!onLine(tokens, 6).some(t => t.start === column + 1), 'nothing starts one letter into the name');
    });

    test('structures closed by a lone period stay structures, and so does what follows them', () => {
        const lines = [
            '  PROGRAM',                         // 0
            '  MAP',                             // 1
            '  END',                             // 2
            'Grp          GROUP',                // 3
            'n              LONG',               // 4
            '             .',                    // 5
            'Q            QUEUE',                // 6
            'f              LONG',               // 7
            '             .',                    // 8
            'R            REAL',                 // 9
            '  CODE',                            // 10
            '  IF n THEN n = 1.',                // 11
            '  LOOP 2 TIMES',                    // 12
            '    n = 1.5',                       // 13
            '  .',                               // 14
            '  CASE n',                          // 15
            '  OF 1',                            // 16
            '  .',                               // 17
        ];
        const tokens = tokenize(lines);
        const structure = (line: number) => onLine(tokens, line).find(t => t.type === TokenType.Structure);
        for (const [line, value, closes] of [[3, 'GROUP', 5], [6, 'QUEUE', 8], [11, 'IF', 11], [12, 'LOOP', 14], [15, 'CASE', 17]] as Array<[number, string, number]>) {
            const s = structure(line);
            assert.ok(s, `a structure on line ${line}: ${onLine(tokens, line).map(show).join(' ')}`);
            assert.strictEqual(s!.value.toUpperCase(), value);
            assert.strictEqual(s!.finishesAt, closes, `${value} on line ${line} closes on line ${closes}`);
        }
        assert.strictEqual(show(onLine(tokens, 9)[0]), 'Label:R@0');
        assert.ok(onLine(tokens, 13).some(t => t.type === TokenType.Number && t.value === '1.5'), 'the decimal stays one number');
    });
});
