import * as assert from 'assert';
import * as path from 'path';
import { HoverProvider } from '../providers/HoverProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #946 — a procedure with two prototypes has two bodies in the module its MODULE names. The
 * search for the body in that module took the first body with the name, whichever prototype
 * it had been asked about, so the card for one overload linked the body of the other. The
 * body is the one whose parameter list is the prototype's.
 *
 * The pairs are legal Clarion (Language Reference, Rules for Procedure Overloading): value
 * parameters all count as one type, so a pair differs in a by-reference type or in the
 * number of parameters.
 */
const byReference = (name: string) => [
    `${name} PROCEDURE(*LONG pValue),LONG`,
    `${name} PROCEDURE(*STRING pText),LONG`,
];
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('plain.clw')",
        ...byReference('Plain'),
        '    END',
        "    MODULE('tally.clw')",
        'Tally PROCEDURE(LONG pValue),LONG',
        'Tally PROCEDURE(STRING pText, LONG pWidth),LONG',
        'Lone PROCEDURE(*LONG pValue),LONG',
        '    END',
        "    MODULE('shelf.dll')",
        ...byReference('Shelved'),
        '    END',
        "    MODULE('fmt.clw')",
        'Fmt PROCEDURE(*LONG pValue, <STRING pPicture>),LONG',
        'Fmt PROCEDURE(*STRING pText, LONG pWidth=10),LONG',
        '    END',
        "    MODULE('loose.clw')",
        ...byReference('Loose'),
        '    END',
        "    MODULE('brief.clw')",
        '      Brief(*LONG),LONG',
        '      Brief(*STRING),LONG',
        '      Terse(LONG),LONG',
        '      Terse(STRING, LONG),LONG',
        '    END',
        "    MODULE('wrap.clw')",
        'Wrap PROCEDURE(*LONG pValue, |',
        '       LONG pMore),LONG',
        'Wrap PROCEDURE(*STRING pText, |',
        '       LONG pMore),LONG',
        '    END',
        "    MODULE('noted.clw')",
        'Noted PROCEDURE(*LONG pValue, | ! the number',
        '       LONG pMore),LONG',
        'Noted PROCEDURE(*STRING pText, | ! the text',
        '       LONG pMore),LONG',
        '    END',
        "    MODULE('fold.clw')",
        'Fold PROCEDURE(*LONG pValue, LONG pMore),LONG',
        'Fold PROCEDURE(*STRING pText, LONG pMore),LONG',
        '    END',
        "    INCLUDE('protos.inc')",
        '  END',
        'N      LONG',
        'S      STRING(20)',
        '  CODE',
        '  N = Plain(N)',
        '  N = Plain(S)',
        '  N = Helper(N)',
        '  N = Helper(S)',
        '  N = Shelved(N)',
        '  N = Shelved(S)',
        '  N = Tally(1)',
        "  N = Tally('a', 2)",
        '  N = Lone(N)',
        '  N = Fmt(N)',
        '  N = Fmt(S)',
        '  N = Loose(N)',
        '  N = Loose(S)',
        '  N = Brief(N)',
        '  N = Brief(S)',
        '  N = Terse(1)',
        "  N = Terse('a', 2)",
        '  N = Terse(1, 2, 3)',
        '  N = Wrap(N, 1)',
        '  N = Wrap(S, 1)',
        '  N = Noted(N, 1)',
        '  N = Noted(S, 1)',
        '  N = Fold(N, 1)',
        '  N = Fold(S, 1)',
        '  Brief(S)',
        "  Terse('b', 3)",
    ],
    'protos.inc': [
        "    MODULE('helper.clw')",
        ...byReference('Helper'),
        '    END',
    ],
    // A module with no MAP of its own, its bodies in the other order than the prototypes.
    'plain.clw': [
        "  MEMBER('prog.clw')",
        'Plain PROCEDURE(*STRING pText)',
        '  CODE',
        '  RETURN 2',
        'Plain PROCEDURE(*LONG pValue)',
        '  CODE',
        '  RETURN 1',
    ],
    'helper.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Helper PROCEDURE(*LONG pValue)',
        '  CODE',
        '  RETURN 1',
        'Helper PROCEDURE(*STRING pText)',
        '  CODE',
        '  RETURN 2',
    ],
    'tally.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Tally PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN 1',
        'Tally PROCEDURE(STRING pText, LONG pWidth)',
        '  CODE',
        '  RETURN 2',
        // Its parameter list is not its prototype's: it is still the only body of the name.
        'Lone PROCEDURE(*STRING pOther)',
        '  CODE',
        '  RETURN 3',
    ],
    'fmt.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Fmt PROCEDURE(*LONG pValue, <STRING pPicture>)',
        '  CODE',
        '  RETURN 1',
        'Fmt PROCEDURE(*STRING pText, LONG pWidth=10)',
        '  CODE',
        '  RETURN 2',
    ],
    // Bodies in another case and spacing than their prototypes, their parameters under other names.
    'loose.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Loose   procedure( *long theNumber )',
        '  CODE',
        '  RETURN 1',
        'Loose   procedure( *string  theWords )',
        '  CODE',
        '  RETURN 2',
    ],
    'brief.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Brief PROCEDURE(*LONG pValue)',
        '  CODE',
        '  RETURN 1',
        'Brief PROCEDURE(*STRING pText)',
        '  CODE',
        '  RETURN 2',
        'Terse PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN 1',
        'Terse PROCEDURE(STRING pText, LONG pWidth)',
        '  CODE',
        '  RETURN 2',
    ],
    'wrap.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Wrap PROCEDURE(*LONG pValue, LONG pMore)',
        '  CODE',
        '  RETURN 1',
        'Wrap PROCEDURE(*STRING pText, LONG pMore)',
        '  CODE',
        '  RETURN 2',
    ],
    // Bodies continued on a second line, a comment after the continuation character.
    'noted.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Noted PROCEDURE(*LONG pValue, | ! the number',
        '       LONG pMore)',
        '  CODE',
        '  RETURN 1',
        'Noted PROCEDURE(*STRING pText, | ! the text',
        '       LONG pMore)',
        '  CODE',
        '  RETURN 2',
    ],
    // Bodies whose parameter lists are continued on a second line.
    'fold.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Fold PROCEDURE(*LONG pValue, |',
        '       LONG pMore)',
        '  CODE',
        '  RETURN 1',
        'Fold PROCEDURE(*STRING pText, |',
        '       LONG pMore)',
        '  CODE',
        '  RETURN 2',
    ],
    // The main source of a library: its MAP says which module holds the bodies.
    'shelf.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('shelved.clw')",
        ...byReference('Shelved'),
        '    END',
        '  END',
        '  CODE',
    ],
    'shelved.clw': [
        "  MEMBER('shelf.clw')",
        '  MAP',
        '  END',
        'Shelved PROCEDURE(*LONG pValue)',
        '  CODE',
        '  RETURN 1',
        'Shelved PROCEDURE(*STRING pText)',
        '  CODE',
        '  RETURN 2',
    ],
};
const PROJECTS = {
    App: ['prog.clw', 'plain.clw', 'helper.clw', 'tally.clw', 'fmt.clw', 'loose.clw', 'brief.clw', 'wrap.clw', 'fold.clw', 'noted.clw'],
    Shelf: ['shelf.clw', 'shelved.clw'],
};

/** `file:line` (the line as the editor numbers it) of the first line of `file` starting with `start`. */
const lineOf = (file: string, start: string): string => {
    const line = SOURCES[file].findIndex(text => text.startsWith(start));
    assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
    return `${file}:${line + 1}`;
};
/** The call in an assignment, or with `statement` the call that is a line of its own. */
const callAt = (call: string, statement = false) => {
    const line = SOURCES['prog.clw'].findIndex(text => statement ? text.trim() === call : text.includes(`= ${call}`));
    assert.ok(line >= 0, call);
    return { line, character: SOURCES['prog.clw'][line].indexOf(call) + 1 };
};

suite('The body of an overloaded procedure, found in the module its MODULE names (#946)', () => {
    let fx: ReferencesFixture;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
    });
    teardown(async () => {
        await fx.dispose();
    });

    /** The prototype the card shows and the body it links, the last link of the card. */
    const card = async (call: string): Promise<{ prototype: string; body: string }> => {
        const hover = await new HoverProvider().provideHover(fx.open('prog.clw'), callAt(call));
        const value = (hover as { contents?: { value?: string } } | null)?.contents?.value ?? '';
        const links = [...value.matchAll(/\[([^\]]+:\d+)\]\(/g)].map(m => m[1]);
        return {
            prototype: (/```clarion\n([^\n]*)/.exec(value)?.[1] ?? '').trim(),
            body: links.length > 1 ? links[links.length - 1] : '(no body link)',
        };
    };
    const implementation = async (call: string, statement = false): Promise<string> => {
        const found = await new ImplementationProvider().provideImplementation(fx.open('prog.clw'), callAt(call, statement));
        const list = (Array.isArray(found) ? found : found ? [found] : []) as Array<{ uri: string; range: { start: { line: number } } }>;
        return list.map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line + 1}`).join(', ');
    };

    suite('the card links the body of the prototype it shows', () => {
        const cases: Array<[string, string, string, string, string]> = [
            // what, call, prototype shown, file of the bodies, start of the body's line
            ['a module with a MAP of its own, prototypes in an INCLUDEd file: the *LONG call', 'Helper(N)', 'Helper PROCEDURE(*LONG pValue),LONG', 'helper.clw', 'Helper PROCEDURE(*LONG'],
            ['a module with a MAP of its own, prototypes in an INCLUDEd file: the *STRING call', 'Helper(S)', 'Helper PROCEDURE(*STRING pText),LONG', 'helper.clw', 'Helper PROCEDURE(*STRING'],
            ['a module with no MAP, prototypes in the MAP of the calling file: the *LONG call, its body the second', 'Plain(N)', 'Plain PROCEDURE(*LONG pValue),LONG', 'plain.clw', 'Plain PROCEDURE(*LONG'],
            ['a module with no MAP, prototypes in the MAP of the calling file: the *STRING call, its body the first', 'Plain(S)', 'Plain PROCEDURE(*STRING pText),LONG', 'plain.clw', 'Plain PROCEDURE(*STRING'],
            ['a library, its main source naming the module: the *LONG call', 'Shelved(N)', 'Shelved PROCEDURE(*LONG pValue),LONG', 'shelved.clw', 'Shelved PROCEDURE(*LONG'],
            ['a library, its main source naming the module: the *STRING call', 'Shelved(S)', 'Shelved PROCEDURE(*STRING pText),LONG', 'shelved.clw', 'Shelved PROCEDURE(*STRING'],
            ['a different number of parameters: the one-argument call', 'Tally(1)', 'Tally PROCEDURE(LONG pValue),LONG', 'tally.clw', 'Tally PROCEDURE(LONG'],
            ['a different number of parameters: the two-argument call', "Tally('a', 2)", 'Tally PROCEDURE(STRING pText, LONG pWidth),LONG', 'tally.clw', 'Tally PROCEDURE(STRING'],
            ['an omittable parameter on one prototype and a default on the other: the *LONG call', 'Fmt(N)', 'Fmt PROCEDURE(*LONG pValue, <STRING pPicture>),LONG', 'fmt.clw', 'Fmt PROCEDURE(*LONG'],
            ['an omittable parameter on one prototype and a default on the other: the *STRING call', 'Fmt(S)', 'Fmt PROCEDURE(*STRING pText, LONG pWidth=10),LONG', 'fmt.clw', 'Fmt PROCEDURE(*STRING'],
            ['bodies in another case and spacing, their parameters under other names: the *LONG call', 'Loose(N)', 'Loose PROCEDURE(*LONG pValue),LONG', 'loose.clw', 'Loose   procedure( *long'],
            ['bodies in another case and spacing, their parameters under other names: the *STRING call', 'Loose(S)', 'Loose PROCEDURE(*STRING pText),LONG', 'loose.clw', 'Loose   procedure( *string'],
        ];
        for (const [what, call, prototype, file, bodyStart] of cases) {
            test(what, async () => {
                assert.deepStrictEqual(await card(call), { prototype, body: lineOf(file, bodyStart) });
            });
        }
    });

    suite('Go to Implementation opens the body of the prototype the call picks', () => {
        test('a different number of parameters: the one-argument call', async () => {
            assert.strictEqual(await implementation('Tally(1)'), lineOf('tally.clw', 'Tally PROCEDURE(LONG'));
        });
        test('a different number of parameters: the two-argument call', async () => {
            assert.strictEqual(await implementation("Tally('a', 2)"), lineOf('tally.clw', 'Tally PROCEDURE(STRING'));
        });
    });

    // A prototype written `Name(types)`, with no PROCEDURE or FUNCTION, reads like a call, and
    // a call written as a statement reads like such a prototype.
    suite('prototypes written without PROCEDURE', () => {
        test('a different number of parameters: the card links the body the call\'s arguments pick', async () => {
            assert.deepStrictEqual(await card("Terse('a', 2)"),
                { prototype: 'Terse(STRING, LONG),LONG', body: lineOf('brief.clw', 'Terse PROCEDURE(STRING') });
        });
        test('a different number of parameters: Go to Implementation is given the call line, and opens that body', async () => {
            assert.strictEqual(await implementation("Terse('a', 2)"), lineOf('brief.clw', 'Terse PROCEDURE(STRING'));
            assert.strictEqual(await implementation('Terse(1)'), lineOf('brief.clw', 'Terse PROCEDURE(LONG'));
        });
        test('by-reference types: the card for the *STRING call links the second body', async () => {
            assert.deepStrictEqual(await card('Brief(S)'),
                { prototype: 'Brief(*STRING),LONG', body: lineOf('brief.clw', 'Brief PROCEDURE(*STRING') });
        });
        test('by-reference types: the card for the *LONG call links the first body', async () => {
            assert.deepStrictEqual(await card('Brief(N)'),
                { prototype: 'Brief(*LONG),LONG', body: lineOf('brief.clw', 'Brief PROCEDURE(*LONG') });
        });
        test('a call written as a statement is still read as a call: its arguments pick the body', async () => {
            assert.strictEqual(await implementation("Terse('b', 3)", true), lineOf('brief.clw', 'Terse PROCEDURE(STRING'));
        });
        test('a call written as a statement, its argument a variable: not taken for a prototype, the body its type picks', async () => {
            // The call line `Brief(S)` must not be read as a prototype with a parameter of type
            // S. The declared type of S picks the *STRING prototype, and so its body (#948).
            assert.strictEqual(await implementation('Brief(S)', true), lineOf('brief.clw', 'Brief PROCEDURE(*STRING'));
        });
        test('a call line that matches no body: the first body', async () => {
            assert.strictEqual(await implementation('Terse(1, 2, 3)'), lineOf('brief.clw', 'Terse PROCEDURE(LONG'));
            assert.strictEqual((await card('Terse(1, 2, 3)')).body, lineOf('brief.clw', 'Terse PROCEDURE(LONG'));
        });
    });

    suite('a prototype continued with | on a second line is read whole (#948)', () => {
        test('the card for the *STRING call shows the second prototype and links the second body', async () => {
            assert.deepStrictEqual(await card('Wrap(S, 1)'),
                { prototype: 'Wrap PROCEDURE(*STRING pText, |', body: lineOf('wrap.clw', 'Wrap PROCEDURE(*STRING') });
        });
        test('the card for the *LONG call shows the first prototype and links the first body', async () => {
            assert.deepStrictEqual(await card('Wrap(N, 1)'),
                { prototype: 'Wrap PROCEDURE(*LONG pValue, |', body: lineOf('wrap.clw', 'Wrap PROCEDURE(*LONG') });
        });
        test('Go to Implementation opens the body of the prototype the call picks', async () => {
            assert.strictEqual(await implementation('Wrap(S, 1)'), lineOf('wrap.clw', 'Wrap PROCEDURE(*STRING'));
            assert.strictEqual(await implementation('Wrap(N, 1)'), lineOf('wrap.clw', 'Wrap PROCEDURE(*LONG'));
        });
        test('bodies continued on a second line: the card links the body of the prototype it shows', async () => {
            assert.deepStrictEqual(await card('Fold(S, 1)'),
                { prototype: 'Fold PROCEDURE(*STRING pText, LONG pMore),LONG', body: lineOf('fold.clw', 'Fold PROCEDURE(*STRING') });
            assert.deepStrictEqual(await card('Fold(N, 1)'),
                { prototype: 'Fold PROCEDURE(*LONG pValue, LONG pMore),LONG', body: lineOf('fold.clw', 'Fold PROCEDURE(*LONG') });
        });
        test('a comment after the continuation character: the prototype and the body are still read whole', async () => {
            assert.deepStrictEqual(await card('Noted(S, 1)'),
                { prototype: 'Noted PROCEDURE(*STRING pText, | ! the text', body: lineOf('noted.clw', 'Noted PROCEDURE(*STRING') });
            assert.strictEqual(await implementation('Noted(S, 1)'), lineOf('noted.clw', 'Noted PROCEDURE(*STRING'));
            assert.strictEqual(await implementation('Noted(N, 1)'), lineOf('noted.clw', 'Noted PROCEDURE(*LONG'));
        });
        test('bodies continued on a second line: Go to Implementation opens the body the call picks', async () => {
            assert.strictEqual(await implementation('Fold(S, 1)'), lineOf('fold.clw', 'Fold PROCEDURE(*STRING'));
        });
    });

    suite('the only body of the name is the answer, whatever its parameter list', () => {
        test('the card links it', async () => {
            assert.deepStrictEqual(await card('Lone(N)'),
                { prototype: 'Lone PROCEDURE(*LONG pValue),LONG', body: lineOf('tally.clw', 'Lone PROCEDURE(') });
        });
        test('Go to Implementation opens it', async () => {
            assert.strictEqual(await implementation('Lone(N)'), lineOf('tally.clw', 'Lone PROCEDURE('));
        });
    });
});
