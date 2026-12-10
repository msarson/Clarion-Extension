/**
 * #980 — a label spelled like a window control, an attribute, a property or another word the
 * tokenizer knows, used as the receiver of a member access.
 *
 *     Box        CLASS
 *     Dims         GROUP
 *     Wide           LONG
 *                  END
 *     Go           PROCEDURE
 *                END
 *       CODE
 *       Box.Dims.Wide = 1
 *       Box.Go()
 *
 * The receiver was read as the control keyword and the member access split after it
 * (`Box` + `Dims.Wide`, `Box` + `Go`), so Find All References, Rename and the incoming calls
 * missed the uses through it. Every word below compiles and runs in this shape on Clarion 10
 * and 12. The receiver must tokenize as any other name does, and each keyword keeps its own
 * meaning where it is one.
 */
import * as assert from 'assert';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { Token, TokenType } from '../tokenizer/TokenTypes';
import { setServerInitialized } from '../serverState';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { askReferencesAndRename, createReferencesFixture, Sources } from './support/referencesFixture';

/** A plain name: the control every keyword-named receiver must tokenize like. */
const PLAIN = 'Holder';
/**
 * One or more words of each pattern that claimed them: control, attribute, property, keyword.
 * Embed and Endsection compile here too, but a column-0 label spelled like them is not read as
 * a label at all, which is #1000; they join this list when that is fixed.
 */
const WORDS = [
    'Box', 'List', 'Button', 'Region', 'Text',
    'Name', 'Type', 'Pre', 'Use', 'Module', 'External',
    'Width', 'Color', 'Value',
    'Key', 'Proc',
];

const tokenize = (lines: string[]): Token[] => new ClarionTokenizer(lines.join('\r\n')).tokenize();
const show = (t: Token) => `${TokenType[t.type]}:${t.value}@${t.start}`;
const onLine = (tokens: Token[], line: number) => tokens.filter(t => t.line === line);

/** A class named `w`, and the ways code reaches through it. */
function program(w: string): string[] {
    return [
        '  PROGRAM',                                 // 0
        '  MAP',                                     // 1
        'Foo        PROCEDURE(LONG a, LONG b=0)',    // 2
        '  END',                                     // 3
        `${w}       CLASS`,                          // 4
        'Dims         GROUP',                        // 5
        'Wide           LONG',                       // 6
        '             END',                          // 7
        'Go           PROCEDURE(LONG n=0)',          // 8
        '           END',                            // 9
        'y          LONG',                           // 10
        `z          LIKE(${w}.Dims.Wide)`,           // 11
        '  CODE',                                    // 12
        `  ${w}.Dims.Wide = 1`,                      // 13
        `  y = ${w}.Dims.Wide`,                      // 14
        `  y = ${w}.Dims.Wide + ${w}.Dims.Wide`,     // 15
        `  Foo(${w}.Dims.Wide)`,                     // 16
        `  Foo(1, ${w}.Dims.Wide)`,                  // 17
        `  ${w}.Go()`,                               // 18
        `  ${w}.Go(1)`,                              // 19
        `  ${w}.Go`,                                 // 20
        `  IF ${w}.Dims.Wide THEN ${w}.Go().`,       // 21
        `  ${w}   .Go()`,                            // 22
        `  ${w.toLowerCase()}.go()`,                 // 23
        `${w}.Go     PROCEDURE(LONG n=0)`,           // 24
        '  CODE',                                    // 25
        '  SELF.Dims.Wide = n',                      // 26
    ];
}
const CODE_LINES = [11, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24];

/** The line's tokens with the receiver's name written as <R>, so two names compare. */
function normalized(tokens: Token[], line: number, w: string): string {
    const name = new RegExp(`\\b${w}\\b`, 'gi');
    return onLine(tokens, line).map(t => `${TokenType[t.type]}:${t.value.replace(name, '<R>')}`).join(' ');
}

suite('A label named like a control, attribute or keyword, as a receiver (#980)', () => {
    setup(() => setServerInitialized(true));

    const plain = tokenize(program(PLAIN));

    for (const w of WORDS) {
        test(`${w}: every member access through it tokenizes as through ${PLAIN}`, () => {
            const tokens = tokenize(program(w));
            const lines = program(w);
            const differ = CODE_LINES
                .map(line => ({ line, got: normalized(tokens, line, w), want: normalized(plain, line, PLAIN) }))
                .filter(d => d.got !== d.want)
                .map(d => `${lines[d.line].trim()}\n      got  ${d.got}\n      want ${d.want}`);
            assert.deepStrictEqual(differ, []);
        });
    }

    // Guards: the words keep their own meaning where they are one.

    test('a WINDOW keeps its controls, a control line ending in a period closes it', () => {
        const lines = [
            '  PROGRAM',                                                       // 0
            '  MAP',                                                           // 1
            '  END',                                                           // 2
            "Win        WINDOW('Demo'),AT(0,0,200,100),SYSTEM",                // 3
            "             BUTTON('OK'),AT(10,10,40,14),USE(?Ok),DEFAULT",     // 4
            '             LIST,AT(10,30,80,40),USE(?List),FROM(Q)',           // 5
            "             ENTRY(@s20),AT(10,80,80,12),USE(y),REQ",            // 6
            '             BOX,AT(100,10,40,40),USE(?Box),COLOR(0FFH).',       // 7
            "Name       STRING(20),NAME('x').",                               // 8
            'Text       STRING(20)',                                           // 9
            '  CODE',                                                          // 10
        ];
        const tokens = tokenize(lines);
        const win = onLine(tokens, 3).find(t => t.type === TokenType.Structure);
        assert.ok(win, `a WINDOW structure: ${onLine(tokens, 3).map(show).join(' ')}`);
        assert.strictEqual(win!.finishesAt, 7, 'the period at the end of the BOX line closes the WINDOW');
        for (const [line, word] of [[4, 'BUTTON'], [5, 'LIST'], [6, 'ENTRY'], [7, 'BOX']] as Array<[number, string]>) {
            const t = onLine(tokens, line).find(x => x.value.toUpperCase() === word);
            assert.strictEqual(t && TokenType[t.type], 'WindowElement', `${word} on line ${line}: ${onLine(tokens, line).map(show).join(' ')}`);
        }
        for (const [line, word] of [[4, 'DEFAULT'], [6, 'REQ'], [3, 'SYSTEM']] as Array<[number, string]>) {
            const t = onLine(tokens, line).find(x => x.value.toUpperCase() === word);
            assert.strictEqual(t && TokenType[t.type], 'Attribute', `${word} on line ${line}: ${onLine(tokens, line).map(show).join(' ')}`);
        }
        const name = onLine(tokens, 8);
        assert.strictEqual(show(name[0]), 'Label:Name@0');
        assert.ok(name.some(t => t.type === TokenType.Attribute && t.value.toUpperCase() === 'NAME'), `NAME('x') stays an attribute: ${name.map(show).join(' ')}`);
        assert.strictEqual(show(name[name.length - 1]), 'EndStatement:.@31');
        assert.strictEqual(show(onLine(tokens, 9)[0]), 'Label:Text@0');
    });

    test('field equates, PROP: properties and a chain ending in a keyword are unchanged', () => {
        const lines = [
            '  PROGRAM',                                 // 0
            '  MAP',                                     // 1
            '  END',                                     // 2
            'y          LONG',                           // 3
            '  CODE',                                    // 4
            "  ?Box{PROP:Text} = 'x'",                   // 5
            '  ?Box{PROP:Width} = 10',                   // 6
            '  y = ?Box',                                // 7
            '  SELF.Box.Width = 1',                      // 8
            '  y = Obj.Text',                            // 9
            '  y = TARGET{PROP:Width}',                  // 10
        ];
        const tokens = tokenize(lines);
        const at = (line: number) => onLine(tokens, line).map(show).join(' ');
        assert.ok(at(5).startsWith('FieldEquateLabel:?Box@2'), at(5));
        assert.ok(at(6).startsWith('FieldEquateLabel:?Box@2'), at(6));
        assert.ok(at(7).endsWith('FieldEquateLabel:?Box@6'), at(7));
        // The tail after the last dot is not a receiver, so it keeps the token it had: Property.
        assert.strictEqual(at(8), 'StructureField:SELF.Box@2 Property:Width@11 Operator:=@17 Number:1@19');
        assert.ok(onLine(tokens, 9).some(t => t.type === TokenType.StructureField && t.value === 'Obj.Text'), at(9));
        assert.ok(!onLine(tokens, 10).some(t => t.type === TokenType.StructureField), at(10));
    });

    test('SELECT(?Box) keeps the field equate', () => {
        const tokens = tokenize(['  PROGRAM', '  MAP', '  END', '  CODE', '  SELECT(?Box)']);
        assert.strictEqual(onLine(tokens, 4).map(show).join(' '), 'Function:SELECT@2 Delimiter:(@8 FieldEquateLabel:?Box@9 Delimiter:)@13');
    });

    test('a one-line IF whose statement is a call through Box ends at its own period', () => {
        const lines = [
            '  PROGRAM',                             // 0
            '  MAP',                                 // 1
            '  END',                                 // 2
            'Box        CLASS',                      // 3
            'Go           PROCEDURE',                // 4
            '           END',                        // 5
            'y          LONG',                       // 6
            '  CODE',                                // 7
            '  IF y THEN Box.Go.',                   // 8
            '  IF y THEN Box.Go().',                 // 9
            '  y = 1',                               // 10
        ];
        const tokens = tokenize(lines);
        for (const line of [8, 9]) {
            const at = onLine(tokens, line).map(show).join(' ');
            const ifs = onLine(tokens, line).find(t => t.type === TokenType.Structure);
            assert.strictEqual(ifs?.finishesAt, line, `the IF closes on its own line: ${at}`);
            assert.ok(onLine(tokens, line).some(t => t.type === TokenType.StructureField && t.value === 'Box.Go'), at);
            assert.strictEqual(TokenType[onLine(tokens, line).slice(-1)[0].type], 'EndStatement', at);
        }
    });

    test('structures closed by periods still open and close around uses through Module', () => {
        const lines = [
            '  PROGRAM',                             // 0
            '  MAP',                                 // 1
            '  END',                                 // 2
            'Module     CLASS',                      // 3
            'Dims         GROUP',                    // 4
            'Wide           LONG',                   // 5
            '             .',                        // 6
            'Go           PROCEDURE',                // 7
            '           .',                          // 8
            'Grp        GROUP',                      // 9
            'n            LONG',                     // 10
            '           .',                          // 11
            'z          LIKE(Module.Dims.Wide)',     // 12
            '  CODE',                                // 13
            '  Module.Dims.Wide = 1',                // 14
            '  LOOP 2 TIMES',                        // 15
            '    n = Module.Dims.Wide',              // 16
            '  .',                                   // 17
            '  Module.Go()',                         // 18
        ];
        const tokens = tokenize(lines);
        const opener = (line: number) => onLine(tokens, line).find(t => t.type === TokenType.Structure);
        for (const [line, value, closes] of [[3, 'CLASS', 8], [4, 'GROUP', 6], [9, 'GROUP', 11], [15, 'LOOP', 17]] as Array<[number, string, number]>) {
            const s = opener(line);
            assert.ok(s, `a structure on line ${line}: ${onLine(tokens, line).map(show).join(' ')}`);
            assert.strictEqual(s!.value.toUpperCase(), value);
            assert.strictEqual(s!.finishesAt, closes, `${value} on line ${line} closes on line ${closes}`);
        }
        for (const line of [12, 14, 16, 18]) {
            assert.ok(onLine(tokens, line).some(t => t.type === TokenType.StructureField && /^Module\./.test(t.value)),
                `Module is a receiver on line ${line}: ${onLine(tokens, line).map(show).join(' ')}`);
            assert.ok(!onLine(tokens, line).some(t => t.type === TokenType.Structure), `no structure opens on line ${line}`);
        }
    });

    // What the split broke: the uses through the receiver, found from the member.

    const sources = (w: string): Sources => ({
        'app.clw': [
            '  PROGRAM',                                 // 0
            '  MAP',                                     // 1
            'Main       PROCEDURE',                      // 2
            '  END',                                     // 3
            `${w}       CLASS`,                          // 4
            'Dims         GROUP',                        // 5
            'Wide           LONG',                       // 6
            '             END',                          // 7
            'Go           PROCEDURE',                    // 8
            '           END',                            // 9
            '  CODE',                                    // 10
            '  Main',                                    // 11
            'Main       PROCEDURE',                      // 12
            '  CODE',                                    // 13
            `  ${w}.Dims.Wide = 1`,                      // 14
            `  ${w}.Go()`,                               // 15
            `${w}.Go     PROCEDURE`,                     // 16
            '  CODE',                                    // 17
        ],
    });

    for (const w of [PLAIN, ...WORDS]) {
        test(`${w}: References, Rename and incoming calls reach the uses through ${w}`, async () => {
            const src = sources(w);
            const fx = await createReferencesFixture(src, { app: ['app.clw'] });
            try {
                assert.deepStrictEqual(await askReferencesAndRename(fx, src, 'app.clw', 'Dims'),
                    { refs: ['app.clw:14', 'app.clw:5'], rename: ['app.clw:14', 'app.clw:5'] }, 'the GROUP member Dims');
                assert.deepStrictEqual(await askReferencesAndRename(fx, src, 'app.clw', 'Wide'),
                    { refs: ['app.clw:14', 'app.clw:6'], rename: ['app.clw:14', 'app.clw:6'] }, 'its field Wide');
                assert.deepStrictEqual(await askReferencesAndRename(fx, src, 'app.clw', 'Go ', 1),
                    { refs: ['app.clw:15', 'app.clw:16', 'app.clw:8'], rename: ['app.clw:15', 'app.clw:16', 'app.clw:8'] }, 'the method Go');
                const provider = new CallHierarchyProvider();
                const items = await provider.prepare(fx.open('app.clw'), { line: 8, character: 1 });
                assert.strictEqual(items?.length, 1, 'one item on the prototype');
                assert.deepStrictEqual((await provider.incomingCalls(items![0])).map(c => c.from.name), ['Main'], 'incoming calls of Go');
            } finally {
                await fx.dispose();
            }
        });
    }
});
