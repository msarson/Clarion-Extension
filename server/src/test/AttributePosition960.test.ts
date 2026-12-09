/**
 * #960 - the position rule behind a procedure named like an attribute, over tokens.
 *
 * isInAttributePosition: the word stands where an attribute stands, right after a comma of
 * its statement and outside any parentheses or square brackets. isAttributeNamedCall: an
 * Attribute token outside that position, followed by `(` or alone as a statement.
 * tokenIndexAt: the token under a character, the one containing it before one ending there.
 *
 * And the F12 neighbours the attribute-position guard must leave alone: the filename of
 * `,MODULE('x')`, a label inside `,DIM(Count)`, the structure named by `LIKE(...)`.
 */
import * as assert from 'assert';
import { ClarionTokenizer, Token } from '../ClarionTokenizer';
import { setServerInitialized } from '../serverState';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { isAttributeNamedCall, isInAttributePosition, tokenIndexAt } from '../utils/AttributePosition';
import { createReferencesFixture, showLocation, Sources } from './support/referencesFixture';

const tokenize = (lines: string[]) => new ClarionTokenizer(lines.join('\r\n')).tokenize();

/** The index of the `nth` token spelled `word` (any case) on `line`. */
function at(tokens: Token[], line: number, word: string, nth = 0): number {
    const hits = tokens.map((t, i) => [t, i] as const).filter(([t]) => t.line === line && t.value.toUpperCase() === word.toUpperCase());
    assert.ok(hits[nth], `no ${word} #${nth} on line ${line}: ${tokens.filter(t => t.line === line).map(t => t.value).join(' ')}`);
    return hits[nth][1];
}

const CODE = (...statements: string[]) => ['  PROGRAM', '  MAP', 'Name PROCEDURE(),LONG', '  END', 'Foo LONG,DIM(3,3)', 'x LONG', '  CODE', ...statements];
const FIRST_STATEMENT = 7;

suite('#960 isInAttributePosition and isAttributeNamedCall', () => {

    test('a call as an argument after a comma is a call, not an attribute', () => {
        const tokens = tokenize(CODE('  x = Bar(1, Name())'));
        const i = at(tokens, FIRST_STATEMENT, 'Name');
        assert.strictEqual(isInAttributePosition(tokens, i), false);
        assert.strictEqual(isAttributeNamedCall(tokens, i), true);
    });

    test('a call inside square brackets after a comma is a call, not an attribute', () => {
        const tokens = tokenize(CODE('  x = Foo[2, Name()]'));
        const i = at(tokens, FIRST_STATEMENT, 'Name');
        assert.strictEqual(isInAttributePosition(tokens, i), false, 'inside [ ]');
        assert.strictEqual(isAttributeNamedCall(tokens, i), true);
    });

    test('an attribute on a continuation line whose `|` is followed by a comment', () => {
        const tokens = tokenize(['  MAP', "Bar PROCEDURE(),LONG, |  ! the name", "     NAME('Bar')", '  END']);
        const i = at(tokens, 2, 'NAME');
        assert.strictEqual(isInAttributePosition(tokens, i), true);
        assert.strictEqual(isAttributeNamedCall(tokens, i), false);
    });

    test('an attribute after a string that holds a comma', () => {
        const tokens = tokenize(["X STRING(20),NAME('a,b'),STATIC"]);
        for (const word of ['NAME', 'STATIC']) {
            const i = at(tokens, 0, word);
            assert.strictEqual(isInAttributePosition(tokens, i), true, word);
            assert.strictEqual(isAttributeNamedCall(tokens, i), false, word);
        }
    });

    test("a word inside an attribute's own parentheses is neither attribute nor call", () => {
        const tokens = tokenize(["Win WINDOW('x'),AT(0,0,10,10)", "  BUTTON('a'),USE(Name)", '  END']);
        const i = at(tokens, 1, 'Name');
        assert.strictEqual(isInAttributePosition(tokens, i), false);
        assert.strictEqual(isAttributeNamedCall(tokens, i), false);
    });

    test('PROP:Use in a property expression is no call', () => {
        const tokens = tokenize(CODE('  ?x{PROP:Use} = 1'));
        const calls = tokens.map((_, i) => i).filter(i => tokens[i].line === FIRST_STATEMENT && isAttributeNamedCall(tokens, i));
        assert.deepStrictEqual(calls.map(i => tokens[i].value), []);
    });

    test('inside an OMIT block the same rule holds', () => {
        const tokens = tokenize(CODE("  OMIT('**')", '  Name()', "Y LONG,STATIC", '  **'));
        assert.strictEqual(isInAttributePosition(tokens, at(tokens, FIRST_STATEMENT + 2, 'STATIC')), true);
        assert.strictEqual(isInAttributePosition(tokens, at(tokens, FIRST_STATEMENT + 1, 'Name')), false);
    });

    test('a bare statement is a call; one after `;` or on a continuation is not', () => {
        const tokens = tokenize(CODE('  Name', '  x = 1; Name', '  x = 1 + |', '    Name'));
        assert.strictEqual(isAttributeNamedCall(tokens, at(tokens, FIRST_STATEMENT, 'Name')), true, 'alone');
        assert.strictEqual(isAttributeNamedCall(tokens, at(tokens, FIRST_STATEMENT + 1, 'Name')), false, 'after ;');
        assert.strictEqual(isAttributeNamedCall(tokens, at(tokens, FIRST_STATEMENT + 3, 'Name')), false, 'continued');
    });
});

suite('#960 tokenIndexAt', () => {
    const tokens = tokenize(['Rec GROUP,PRE(REC),FIRST', 'A LONG', '  END', '  CODE', '  A = 1']);

    test('the token containing the character wins over one ending there', () => {
        const first = at(tokens, 0, 'FIRST');
        assert.strictEqual(tokenIndexAt(tokens, 0, tokens[first].start), first);
    });

    test('at the end of the last token of a line, that token', () => {
        const first = at(tokens, 0, 'FIRST');
        assert.strictEqual(tokenIndexAt(tokens, 0, tokens[first].start + 'FIRST'.length), first);
    });

    test('every token is found at each of its characters, on every line', () => {
        tokens.forEach((t, i) => {
            for (let c = t.start; c < t.start + t.value.length; c++) assert.strictEqual(tokenIndexAt(tokens, t.line, c), i, `${t.value}@${t.line}:${c}`);
        });
    });

    test('nothing in blank space, past a line, or on a line with no tokens', () => {
        assert.strictEqual(tokenIndexAt(tokens, 4, 0), -1);
        assert.strictEqual(tokenIndexAt(tokens, 0, 200), -1);
        assert.strictEqual(tokenIndexAt(tokens, 99, 0), -1);
    });

    // The tokenizer emits a colour literal inside an attribute's parentheses twice, and the
    // ColorValue copy comes BEFORE the `(` though it starts after it: a line's tokens are
    // not in start order, so the line scan may not stop at the first token past the character.
    test('the `(` of COLOR(00FF0000h) is found though a token starting after it comes first', () => {
        const colour = tokenize(['W WINDOW,COLOR(00FF0000h)', '  END']);
        const open = colour.findIndex(t => t.line === 0 && t.value === '(');
        assert.strictEqual(tokenIndexAt(colour, 0, colour[open].start), open);
    });
});

suite('#960 F12 next to an attribute still answers', () => {
    const sources: Sources = {
        'host.clw': [
            '  PROGRAM',                         // 0
            '  MAP',                             // 1
            '  END',                             // 2
            'Count  EQUATE(3)',                  // 3
            'Rec    GROUP',                      // 4
            'A        LONG',                     // 5
            '       END',                        // 6
            'Copy   LIKE(Rec)',                  // 7
            'Arr    LONG,DIM(Count)',            // 8
            "Thing  CLASS,MODULE('thing.clw')", // 9
            '       END',                        // 10
            '  CODE',                            // 11
        ],
        'thing.clw': ["  MEMBER('host.clw')"],
    };

    for (const [what, line, word, want] of [
        ["the filename of ,MODULE('x')", 9, 'thing.clw', 'thing.clw:0'],
        ['a label inside ,DIM(Count)', 8, 'Count', 'host.clw:3'],
        ['the structure named by LIKE(...)', 7, 'Rec', 'host.clw:4'],
    ] as Array<[string, number, string, string]>) {
        test(what, async () => {
            setServerInitialized(true);
            const fx = await createReferencesFixture(sources);
            try {
                const character = sources['host.clw'][line].lastIndexOf(word) + 1;
                const d = await new DefinitionProvider().provideDefinition(fx.open('host.clw'), { line, character });
                const got = (d ? (Array.isArray(d) ? d : [d]) : []).map((l: any) => showLocation(l.uri ?? l.targetUri, (l.range ?? l.targetSelectionRange).start.line));
                assert.ok(got.includes(want), `F12 on ${word}: ${JSON.stringify(got)}`);
            } finally { await fx.dispose(); setServerInitialized(false); }
        });
    }
});
