import * as assert from 'assert';
import * as path from 'path';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { setServerInitialized } from '../serverState';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { TokenCache } from '../TokenCache';
import { ProcedureUtils } from '../utils/ProcedureUtils';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #952 — a MEMBER module calls a procedure whose three prototypes sit in a MODULE block of the
 * PROGRAM's MAP, one of them with no parameters. An argument nothing declares leaves the choice
 * open, and then every feature answers with the first prototype and its body, as they do from
 * the file's own MAP (#948). The lookup of the parent's MAP read the call's line as a procedure
 * signature: a call line yields no parameter types, which matched the overload that takes none,
 * so Go to Definition and Go to Implementation went to `Zed()` while hover showed the first.
 *
 * The three prototypes are legal Clarion (Language Reference, Rules for Procedure Overloading):
 * they differ in the number of parameters or in a by-reference type.
 */
const PROTOTYPES = [
    'Zed     PROCEDURE(*LONG pValue),LONG',
    'Zed     PROCEDURE(*STRING pText),LONG',
    'Zed     PROCEDURE(),LONG',
];
const BODIES = [
    'Zed     PROCEDURE(*LONG theValue)',
    '  CODE',
    '  RETURN 1',
    'Zed     PROCEDURE(*STRING theText)',
    '  CODE',
    '  RETURN 2',
    'Zed     PROCEDURE()',
    '  CODE',
    '  RETURN 3',
];
const CALLS = [
    'M      LONG',
    'T      STRING(20)',
    '  CODE',
    '  M = Zed(Mystery)',
    '  M = Zed(M)',
    '  M = Zed(T)',
    '  M = Zed()',
    '  Zed(Mystery)',
    // The keyword a declaration has, written in a comment or a string of a call line.
    '  M = Zed(Mystery)  ! the procedure',
    "  Zed(Mystery); Message('procedure')",
    "  M = Zed(Mystery) ; T = 'function'",
];

/** The prototypes in the PROGRAM's MAP, in the MODULE block of the module that calls them. */
const PARENT: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('user.clw')",
        ...PROTOTYPES,
        'User    PROCEDURE',
        '    END',
        '  END',
        '  CODE',
        '  User()',
    ],
    'user.clw': [
        "  MEMBER('prog.clw')",
        'User    PROCEDURE',
        ...CALLS,
        ...BODIES,
    ],
};

/**
 * The prototypes in the module-level MAP of another MEMBER module of the PROGRAM, in a MODULE
 * block naming the module that calls them: the PROGRAM's MAP does not declare them, and the
 * lookup finds them through the file graph.
 */
const SIBLING: Sources = {
    'main.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('sib.clw')",
        'Sib     PROCEDURE',
        '    END',
        '  END',
        '  CODE',
        '  Sib()',
    ],
    'sib.clw': [
        "  MEMBER('main.clw')",
        '  MAP',
        "    MODULE('worker.clw')",
        ...PROTOTYPES,
        'Work    PROCEDURE',
        '    END',
        '  END',
        'Sib     PROCEDURE',
        '  CODE',
        '  Work()',
    ],
    'worker.clw': [
        "  MEMBER('main.clw')",
        'Work    PROCEDURE',
        ...CALLS,
        ...BODIES,
    ],
};

type Target = { uri?: string; targetUri?: string; range?: { start: { line: number } }; targetSelectionRange?: { start: { line: number } } };
const show = (found: unknown): string => {
    const list = (Array.isArray(found) ? found : found ? [found] : []) as Target[];
    return list.map(l => `${path.basename(decodeURIComponent(l.uri ?? l.targetUri ?? '')).toLowerCase()}:` +
        `${(l.range ?? l.targetSelectionRange)!.start.line + 1}`).join(', ');
};

function featuresOver(sources: Sources, caller: string, fixture: () => ReferencesFixture) {
    /** `file:line`, as the editor numbers it, of the first line of `file` starting with `start`. */
    const lineOf = (file: string, start: string): string => {
        // A line that is `start` itself first: `Zed PROCEDURE()` is also how its prototype starts.
        const exact = sources[file].findIndex(text => text === start);
        const line = exact >= 0 ? exact : sources[file].findIndex(text => text.startsWith(start));
        assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
        return `${file}:${line + 1}`;
    };
    /** On the name of the call written exactly as `call`, a line of its own. */
    const callAt = (call: string) => {
        const line = sources[caller].findIndex(text => text.trim() === call);
        assert.ok(line >= 0, `${call} in ${caller}`);
        return { line, character: sources[caller][line].indexOf('Zed') + 1 };
    };
    const card = async (call: string): Promise<{ prototype: string; body: string }> => {
        const hover = await new HoverProvider().provideHover(fixture().open(caller), callAt(call));
        const value = (hover as { contents?: { value?: string } } | null)?.contents?.value ?? '';
        const links = [...value.matchAll(/\[([^\]]+:\d+)\]\(/g)].map(m => m[1]);
        return {
            prototype: (/```clarion\n([^\n]*)/.exec(value)?.[1] ?? '').trim(),
            body: links.length > 1 ? links[links.length - 1] : '(no body link)',
        };
    };
    const definition = async (call: string) =>
        show(await new DefinitionProvider().provideDefinition(fixture().open(caller), callAt(call)));
    const implementation = async (call: string) =>
        show(await new ImplementationProvider().provideImplementation(fixture().open(caller), callAt(call)));
    return { lineOf, card, definition, implementation };
}

// what, the call, the prototype it opens (its start), the body (its start)
const CASES: Array<[string, string, string, string]> = [
    ['an argument nothing declares leaves the choice open: the first', 'M = Zed(Mystery)', 'Zed     PROCEDURE(*LONG p', 'Zed     PROCEDURE(*LONG the'],
    ['a LONG variable picks the *LONG prototype', 'M = Zed(M)', 'Zed     PROCEDURE(*LONG p', 'Zed     PROCEDURE(*LONG the'],
    ['a STRING variable picks the *STRING prototype', 'M = Zed(T)', 'Zed     PROCEDURE(*STRING p', 'Zed     PROCEDURE(*STRING the'],
    ['no arguments pick the prototype with no parameters', 'M = Zed()', 'Zed     PROCEDURE(),LONG', 'Zed     PROCEDURE()'],
    ['a statement call with an argument nothing declares: the first', 'Zed(Mystery)', 'Zed     PROCEDURE(*LONG p', 'Zed     PROCEDURE(*LONG the'],
    ['PROCEDURE in the call line\'s comment: the first', 'M = Zed(Mystery)  ! the procedure', 'Zed     PROCEDURE(*LONG p', 'Zed     PROCEDURE(*LONG the'],
    ['PROCEDURE in a string on the call line: the first', "Zed(Mystery); Message('procedure')", 'Zed     PROCEDURE(*LONG p', 'Zed     PROCEDURE(*LONG the'],
    ['FUNCTION in a string on the call line: the first', "M = Zed(Mystery) ; T = 'function'", 'Zed     PROCEDURE(*LONG p', 'Zed     PROCEDURE(*LONG the'],
];

suite('From a MEMBER module, an open overload choice gives the first prototype (#952)', () => {
    suite('the prototypes in a MODULE block of the PROGRAM\'s MAP', () => {
        let fx: ReferencesFixture;
        setup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(PARENT, { App: ['prog.clw', 'user.clw'] });
        });
        teardown(async () => {
            await fx.dispose();
        });
        const { lineOf, card, definition, implementation } = featuresOver(PARENT, 'user.clw', () => fx);

        for (const [what, call, protoStart, bodyStart] of CASES) {
            suite(`${what}: ${call}`, () => {
                test('the card shows that prototype and links its body', async () => {
                    const prototype = PARENT['prog.clw'].find(text => text.startsWith(protoStart))!.trim();
                    assert.deepStrictEqual(await card(call), { prototype, body: lineOf('user.clw', bodyStart) });
                });
                test('Go to Definition opens that prototype', async () => {
                    assert.strictEqual(await definition(call), lineOf('prog.clw', protoStart));
                });
                test('Go to Implementation opens its body', async () => {
                    assert.strictEqual(await implementation(call), lineOf('user.clw', bodyStart));
                });
            });
        }
    });

    suite('the prototypes in another MEMBER module\'s MAP, found through the file graph', () => {
        let fx: ReferencesFixture;
        setup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(SIBLING, { App: ['main.clw', 'sib.clw', 'worker.clw'] });
        });
        teardown(async () => {
            await fx.dispose();
        });
        const { lineOf, definition, implementation } = featuresOver(SIBLING, 'worker.clw', () => fx);

        for (const [what, call, protoStart, bodyStart] of CASES) {
            suite(`${what}: ${call}`, () => {
                test('Go to Definition opens that prototype', async () => {
                    assert.strictEqual(await definition(call), lineOf('sib.clw', protoStart));
                });
                test('Go to Implementation opens its body', async () => {
                    assert.strictEqual(await implementation(call), lineOf('worker.clw', bodyStart));
                });
            });
        }
    });
});

/**
 * The parent's MAP asked directly, with each kind of text its callers pass: an implementation's
 * header is compared with the prototypes, however it is spelled; a call line, whatever its
 * comment or strings hold, is not, and gets the first prototype.
 */
suite('The MEMBER lookup of the parent\'s MAP compares an implementation\'s header only (#952)', () => {
    let fx: ReferencesFixture;
    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(PARENT, { App: ['prog.clw', 'user.clw'] });
    });
    teardown(async () => {
        await fx.dispose();
    });

    const lookup = async (signature: string): Promise<string> => {
        const doc = fx.open('user.clw');
        const found = await new CrossFileResolver(TokenCache.getInstance())
            .findMapDeclarationInMemberFile('Zed', 'prog.clw', doc, signature, undefined);
        return found ? `prog.clw:${found.line + 1}` : '(none)';
    };
    const protoLine = (start: string) => `prog.clw:${PARENT['prog.clw'].findIndex(text => text.startsWith(start)) + 1}`;
    const FIRST = protoLine('Zed     PROCEDURE(*LONG p');
    const STRING_ONE = protoLine('Zed     PROCEDURE(*STRING p');

    const HEADERS: Array<[string, string]> = [
        ['as written', 'Zed     PROCEDURE(*STRING theText)'],
        ['in lower case', 'zed procedure(*string theText)'],
        ['with FUNCTION', 'Zed FUNCTION(*STRING theText)'],
        ['with a comment', 'Zed PROCEDURE(*STRING theText) ! the string one'],
        ['with its label on the line above', '        PROCEDURE(*STRING theText)'],
    ];
    for (const [what, header] of HEADERS) {
        test(`an implementation's header ${what} picks its own prototype`, async () => {
            assert.strictEqual(await lookup(header), STRING_ONE);
        });
    }
    test('the header of the implementation with no parameters picks that prototype', async () => {
        assert.strictEqual(await lookup('Zed     PROCEDURE()'), protoLine('Zed     PROCEDURE(),LONG'));
    });

    const CALL_LINES = [
        '  M = Zed(Mystery)',
        '  M = Zed(Mystery)  ! the procedure',
        "  Zed(Mystery); Message('procedure')",
        "  M = Zed(Mystery) ; T = 'function'",
        "  M = Zed(Mystery) ; T = 'a procedure'  ! the FUNCTION",
    ];
    for (const line of CALL_LINES) {
        test(`a call line is not compared: ${line.trim()}`, async () => {
            assert.strictEqual(await lookup(line), FIRST);
        });
    }
});
/**
 * The same call lines against the file's own MAP: the lookup there asks the same question of
 * the call's line, whether it is a procedure header.
 */
const OWN: Sources = {
    'own.clw': [
        '  PROGRAM',
        '  MAP',
        ...PROTOTYPES,
        '  END',
        ...CALLS,
        ...BODIES,
    ],
};

suite('In the file\'s own MAP, a keyword in a call line\'s comment or string leaves the choice open (#952)', () => {
    let fx: ReferencesFixture;
    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(OWN, { App: ['own.clw'] });
    });
    teardown(async () => {
        await fx.dispose();
    });
    const { lineOf, card, definition, implementation } = featuresOver(OWN, 'own.clw', () => fx);

    for (const [what, call, protoStart, bodyStart] of CASES) {
        suite(`${what}: ${call}`, () => {
            test('the card shows that prototype and links its body', async () => {
                const prototype = OWN['own.clw'].find(text => text.startsWith(protoStart))!.trim();
                assert.deepStrictEqual(await card(call), { prototype, body: lineOf('own.clw', bodyStart) });
            });
            test('Go to Definition opens that prototype', async () => {
                assert.strictEqual(await definition(call), lineOf('own.clw', protoStart));
            });
            test('Go to Implementation opens its body', async () => {
                assert.strictEqual(await implementation(call), lineOf('own.clw', bodyStart));
            });
        });
    }
});
suite('ProcedureUtils.isProcedureHeader (#952)', () => {
    const HEADERS = [
        'Zed     PROCEDURE(*LONG pValue),LONG',
        'zed procedure(*long a)',
        'Zed FUNCTION(LONG a)',
        'Zed PROCEDURE(LONG a, |',
        'Zed PROCEDURE',
        'Zed PROCEDURE ! the one with no parameters',
        "Zed PROCEDURE(STRING s, STRING t), NAME('Zed!')",
        'ThisWindow.Ask PROCEDURE',
        'Conn.IConnection.CloseSocket PROCEDURE(LONG x)',
        'Fn:Co FUNCTION()',
        '        PROCEDURE(*STRING theText)',
        '  FUNCTION',
    ];
    for (const text of HEADERS) {
        test(`a header: ${text.trim()}`, () => assert.strictEqual(ProcedureUtils.isProcedureHeader(text), true));
    }
    const NOT_HEADERS = [
        '',
        '  M = Zed(Mystery)',
        '  Zed(Mystery)',
        '  M = Zed(Mystery)  ! the procedure',
        "  Zed(Mystery); Message('procedure')",
        "  M = Zed(Mystery) ; T = 'function'",
        "  M = Zed('it''s a procedure')",
        '  M = ProcedureCount(1)',
        '! PROCEDURE in a comment line',
    ];
    for (const text of NOT_HEADERS) {
        test(`not a header: ${text.trim() || '(empty)'}`, () => assert.strictEqual(ProcedureUtils.isProcedureHeader(text), false));
    }
});