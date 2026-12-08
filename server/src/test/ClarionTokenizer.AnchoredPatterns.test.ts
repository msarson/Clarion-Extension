import * as assert from 'assert';
import { PatternMatcher } from '../tokenizer/PatternMatcher';
import { tokenPatterns, STRUCTURE_PATTERNS, orderedTokenTypes } from '../tokenizer/TokenPatterns';
import { TokenType } from '../tokenizer/TokenTypes';
import { getAttributeKeywords, getDataTypeKeywords } from '../utils/AttributeKeywords';

/**
 * #932 — the tokenizer tries each pattern on the rest of the line and accepts a
 * match only when it starts at index 0. A pattern that is free to match later
 * in the text searches the whole remainder before it fails, and that search is
 * thrown away. The tables the tokenizer loop executes are therefore anchored
 * copies of the pattern definitions: same flags, same groups, and for every
 * text the same answer the definition gives when its leftmost match is at 0.
 *
 * The definitions themselves stay as written: the attribute and data type
 * keyword lists are read out of their source text.
 */

/** The tables the tokenizer loop executes, as [name, pattern] pairs. */
function executedPatterns(): Array<[string, RegExp]> {
    const out: Array<[string, RegExp]> = [];
    for (const [type, pattern] of PatternMatcher.getCompiledPatterns()) {
        out.push([TokenType[type], pattern]);
    }
    for (const [name, pattern] of Object.entries(executedStructurePatterns())) {
        out.push([`Structure ${name}`, pattern]);
    }
    return out;
}

function executedStructurePatterns(): Record<string, RegExp> {
    const get = (PatternMatcher as unknown as { getStructurePatterns?: () => Record<string, RegExp> }).getStructurePatterns;
    // Without a table of its own the loop can only be running the definitions.
    return get ? get.call(PatternMatcher) : STRUCTURE_PATTERNS;
}

/** The definition an executed pattern was built from. */
function definitions(): Map<string, RegExp> {
    const out = new Map<string, RegExp>();
    for (const [type, pattern] of Object.entries(tokenPatterns)) {
        out.set(TokenType[Number(type)], pattern as RegExp);
    }
    for (const [name, pattern] of Object.entries(STRUCTURE_PATTERNS)) {
        out.set(`Structure ${name}`, pattern);
    }
    return out;
}

// Invented lines covering every pattern: each is tried from every position, as the tokenizer does.
const LINES = [
    "  PROGRAM",
    "  MEMBER('main.clw')",
    "  INCLUDE('shapes.inc'),ONCE",
    "  MAP",
    "    MODULE('helpers.clw')",
    "Area   PROCEDURE(*LONG pWidth, <STRING pUnit>, *? pAny),REAL,PROC",
    "    END",
    "  END",
    "Shapes   FILE,DRIVER('TOPSPEED'),PRE(Shp),CREATE,NAME('shapes.tps')",
    "ByName     KEY(Shp:Name),NOCASE,DUP",
    "Record     RECORD",
    "Name         STRING(40)",
    "Sides        DECIMAL(7,2)",
    "Notes        MEMO(2000)",
    "           END",
    "         END",
    "ShapeQ   QUEUE,PRE(SQ)",
    "Label      CSTRING(21)",
    "Ref        &ShapeClass",
    "         END",
    "ShapeClass CLASS,TYPE,MODULE('shapes.clw'),LINK('shapes.clw')",
    "Count        LONG,PRIVATE",
    "Draw         PROCEDURE(LONG pColor = COLOR:Red),VIRTUAL",
    "           END",
    "IShape   INTERFACE",
    "Colors   ITEMIZE(1),PRE(Clr)",
    "Grp      GROUP,OVER(Name)",
    "AppFrame APPLICATION('Shapes'),AT(,,400,240),SYSTEM,MAX,RESIZE",
    "           MENUBAR,USE(?Menubar)",
    "             MENU('&File'),USE(?FileMenu)",
    "               ITEM('E&xit'),USE(?Exit),STD(STD:Close)",
    "           TOOLBAR,AT(0,0,400,16)",
    "Window   WINDOW('Edit shape'),AT(,,260,140),CENTER,GRAY,MDI",
    "           SHEET,AT(4,4,250,110),USE(?Sheet),JOIN",
    "             TAB('General'),USE(?Tab:1)",
    "               PROMPT('Name:'),AT(8,20),USE(?Shp:Name:Prompt),TRN",
    "               ENTRY(@s40),AT(60,20,120,10),USE(Shp:Name),REQ",
    "               STRING(@n-10.2),AT(60,36),USE(Shp:Sides)",
    "               OPTION('Kind'),AT(8,52,100,40),USE(Kind),BOXED",
    "               LIST,AT(8,80,200,30),USE(?List),FROM(QUEUE),FORMAT('48R(2)|M~Size~@n7.2@')",
    "               OLE,AT(8,96,40,20),USE(?Ole)",
    "           BUTTON('OK'),AT(200,120),USE(?OK),DEFAULT,ICON(ICON:Asterisk)",
    "Report   REPORT,AT(1000,1000,6000,9000),THOUS,PRE(RPT)",
    "           HEADER,AT(0,0,6000,400)",
    "Detail     DETAIL,AT(,,6000,250)",
    "           FOOTER",
    "           FORM",
    "           BREAK(Shp:Name)",
    "ShapeView VIEW(Shapes)",
    "           JOIN(Edg:ByShape, Shp:Id),INNER",
    "  SECTION('Declarations')",
    "  OMIT('***', _Never_)",
    "  COMPILE('***', _Always_)",
    "  PRAGMA('link(shapes.lib)')",
    "Area   PROCEDURE(*LONG pWidth, <STRING pUnit>, *? pAny)",
    "Total    REAL",
    "  CODE",
    "  DATA",
    "Fill   ROUTINE",
    "  IF pWidth > 0 AND Shp:Sides <> 0 THEN Total = pWidth * 1.5.",
    "  IF a THEN IF b THEN c = 1..",
    "  IF a THEN b = 0FFh.; IF c THEN d = 777o + 1010b.",
    "  LOOP i# = 1 TO RECORDS(ShapeQ) BY 2",
    "    GET(ShapeQ, i#)",
    "    SQ:Label = 'It''s ' & CLIP(SQ:Label) & |",
    "               ' done'",
    "    Obj   .Draw(COLOR:Red)",
    "    SELF.Count += 1; ThisWindow.Update()",
    "    Total$ = Msg\" & '!'",
    "  WHILE Total < 1000h",
    "  UNTIL Total >= 10",
    "  CASE EVENT()",
    "  OF EVENT:Accepted OROF EVENT:Selected",
    "  ELSIF NOT (x)",
    "  ELSE",
    "  EXECUTE Choice",
    "  BEGIN",
    "  ACCEPT",
    "    ?List{PROP:Text} = FORMAT(TODAY(), @D6.) & ' ' & FORMAT(CLOCK(), @T4)",
    "    DISPLAY(@P###-####P, @K##K, @E12.4, @N$12.2B)",
    "    nts:case = Obj.End; Pre:End = Queue:Browse:1.ViewPosition",
    "    Ptr &= NEW ShapeClass; DO Fill; RETURN Level:Benign",
    "    x = SIZE(Shp:Record) ~= y ! trailing remark",
    "    LIKE(Shp:Name) : string",
    "    SET (Shapes); EXIT; CYCLE; BREAK",
    "end",
];

suite('ClarionTokenizer — the executed token patterns are anchored (#932)', () => {

    test('every executed pattern is the anchored form of its definition, flags unchanged', () => {
        const defs = definitions();
        const executed = executedPatterns();
        const expected = orderedTokenTypes.filter(t => tokenPatterns[t]).map(t => TokenType[t])
            .concat(Object.keys(STRUCTURE_PATTERNS).map(n => `Structure ${n}`));
        assert.deepStrictEqual(executed.map(([name]) => name).sort(), expected.sort(),
            'the executed tables hold every ordered definition and nothing else');
        for (const [name, pattern] of executed) {
            const def = defs.get(name);
            assert.ok(def, `${name}: no definition`);
            assert.strictEqual(pattern.source, `^(?:${def.source})`, `${name}: not anchored`);
            assert.strictEqual(pattern.flags, def.flags, `${name}: flags changed`);
        }
    });

    test('no executed pattern carries state or lets ^ match inside the text', () => {
        for (const [name, pattern] of executedPatterns()) {
            assert.ok(!/[gym]/.test(pattern.flags), `${name}: flags "${pattern.flags}"`);
        }
    });

    test('an executed pattern never matches later in the text', () => {
        for (const [name, pattern] of executedPatterns()) {
            for (const line of LINES) {
                for (let position = 0; position < line.length; position++) {
                    const match = pattern.exec(line.slice(position));
                    if (match && match.index !== 0) {
                        assert.fail(`${name} matched at index ${match.index} of "${line.slice(position)}"`);
                    }
                }
            }
        }
    });

    test('at every position an executed pattern gives the answer its definition gives at index 0', () => {
        const defs = definitions();
        const matchedAtZero = new Set<string>();
        const matchedLater = new Set<string>();
        for (const [name, pattern] of executedPatterns()) {
            const def = defs.get(name)!;
            for (const line of LINES) {
                for (let position = 0; position < line.length; position++) {
                    const text = line.slice(position);
                    const wanted = def.exec(text);
                    const got = pattern.exec(text);
                    if (wanted && wanted.index === 0) {
                        matchedAtZero.add(name);
                        assert.ok(got, `${name}: lost its match on "${text}"`);
                        assert.deepStrictEqual(Array.from(got), Array.from(wanted), `${name}: match or groups differ on "${text}"`);
                    } else {
                        if (wanted) matchedLater.add(name);
                        assert.strictEqual(got, null, `${name}: matched "${text}" where its definition does not start at 0`);
                    }
                }
            }
        }
        // The lines must exercise the patterns, or the comparison above says nothing.
        const names = executedPatterns().map(([name]) => name);
        assert.deepStrictEqual(names.filter(n => !matchedAtZero.has(n)), [], 'patterns the lines never match');
        // These three are written with a leading ^ and cannot match later in any text.
        const alreadyAnchored = ['Label', 'Structure MODULE', 'Structure TOOLBAR'];
        assert.deepStrictEqual(names.filter(n => !matchedLater.has(n)).sort(), alreadyAnchored,
            'patterns the lines never match later in the text');
    });

    test('the definitions keep their own source: the keyword lists are read from it', () => {
        assert.ok(!tokenPatterns[TokenType.Attribute]!.source.startsWith('^'));
        assert.ok(getAttributeKeywords().includes('ALONE'));
        assert.ok(getAttributeKeywords().includes('REF'));
        assert.ok(getDataTypeKeywords().includes('BYTE'));
        assert.ok(getDataTypeKeywords().includes('UNSIGNED'));
    });
});
