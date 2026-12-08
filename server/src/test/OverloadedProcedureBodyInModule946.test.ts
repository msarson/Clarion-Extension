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
    App: ['prog.clw', 'plain.clw', 'helper.clw', 'tally.clw'],
    Shelf: ['shelf.clw', 'shelved.clw'],
};

/** `file:line` (the line as the editor numbers it) of the first line of `file` starting with `start`. */
const lineOf = (file: string, start: string): string => {
    const line = SOURCES[file].findIndex(text => text.startsWith(start));
    assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
    return `${file}:${line + 1}`;
};
const callAt = (call: string) => {
    const line = SOURCES['prog.clw'].findIndex(text => text.includes(`= ${call}`));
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
            prototype: (value.split('\n').find(l => /PROCEDURE\(/.test(l)) ?? '').trim(),
            body: links.length > 1 ? links[links.length - 1] : '(no body link)',
        };
    };
    const implementation = async (call: string): Promise<string> => {
        const found = await new ImplementationProvider().provideImplementation(fx.open('prog.clw'), callAt(call));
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
