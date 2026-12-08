import * as assert from 'assert';
import * as path from 'path';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ArgumentTypeResolver } from '../utils/ArgumentTypeResolver';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { TokenCache } from '../TokenCache';
import { declaringFiles } from '../utils/MapPrototypePick';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #948 — a procedure has two prototypes that differ in the type of a by-reference parameter,
 * and the call passes a variable. Which prototype the call picks is decided by the declared
 * type of that variable. Hover read it; Go to Definition and Go to Implementation read only
 * the kind of each argument and took the first prototype; and from a MEMBER module, with the
 * prototypes in the PROGRAM's MAP, hover took the first as well. One pick answers for all
 * three, wherever the prototypes are declared.
 *
 * The pairs are legal Clarion (Language Reference, Rules for Procedure Overloading): value
 * parameters all count as one type, so a pair differs in a by-reference type or in the
 * number of parameters. The *LONG prototype is always the first, so "the first prototype"
 * is never the right answer for a STRING variable.
 */
const pair = (name: string) => [
    `${name} PROCEDURE(*LONG pValue),LONG`,
    `${name} PROCEDURE(*STRING pText),LONG`,
];
const bodies = (name: string) => [
    `${name} PROCEDURE(*LONG theValue)`,
    '  CODE',
    '  RETURN 1',
    `${name} PROCEDURE(*STRING theText)`,
    '  CODE',
    '  RETURN 2',
];
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        ...pair('Near'),
        "    MODULE('boxed.clw')",
        ...pair('Boxed'),
        '    END',
        "    MODULE('tally.clw')",
        'Tally PROCEDURE(LONG pValue),LONG',
        'Tally PROCEDURE(STRING pText, LONG pWidth),LONG',
        'Lone PROCEDURE(*STRING pText),LONG',
        '    END',
        "    MODULE('user.clw')",
        'User PROCEDURE',
        '    END',
        "    INCLUDE('protos.inc')",
        "    INCLUDE('bare.inc')",
        "    INCLUDE('mixed.inc')",
        '  END',
        'N      LONG',
        'S      STRING(20)',
        '  CODE',
        '  N = Near(N)',
        '  N = Near(S)',
        '  N = Boxed(N)',
        '  N = Boxed(S)',
        '  N = Shared(N)',
        '  N = Shared(S)',
        '  N = Bare(N)',
        '  N = Bare(S)',
        '  N = Lone(S)',
        '  N = Solo(S)',
        '  N = Mixed(S)',
        '  N = Near(Mystery)',
        ...bodies('Near'),
        ...bodies('Bare'),
        ...bodies('Mixed').slice(3),
    ],
    // Prototypes in a MODULE block of a file the MAP includes.
    'protos.inc': [
        "    MODULE('shared.clw')",
        ...pair('Shared'),
        'Solo PROCEDURE(*STRING pText),LONG',
        '    END',
    ],
    // Prototypes in an included file, in no MODULE block: procedures of the including module.
    'bare.inc': pair('Bare'),
    // One prototype in a MODULE block and its overload outside it, in one included file.
    'mixed.inc': [
        "    MODULE('mixed.clw')",
        pair('Mixed')[0],
        '    END',
        pair('Mixed')[1],
    ],
    'mixed.clw': ["  MEMBER('prog.clw')", ...bodies('Mixed').slice(0, 3)],
    'boxed.clw': ["  MEMBER('prog.clw')", ...bodies('Boxed')],
    'shared.clw': ["  MEMBER('prog.clw')", ...bodies('Shared'), 'Solo PROCEDURE(*STRING theText)', '  CODE', '  RETURN 3'],
    'tally.clw': [
        "  MEMBER('prog.clw')",
        'Tally PROCEDURE(LONG theValue)',
        '  CODE',
        '  RETURN 1',
        'Tally PROCEDURE(STRING theText, LONG theWidth)',
        '  CODE',
        '  RETURN 2',
        'Lone PROCEDURE(*STRING theText)',
        '  CODE',
        '  RETURN 3',
    ],
    // A MEMBER module: every prototype it calls is in the PROGRAM's MAP.
    'user.clw': [
        "  MEMBER('prog.clw')",
        'User PROCEDURE',
        'M      LONG',
        'T      STRING(20)',
        '  CODE',
        '  M = Boxed(M)',
        '  M = Boxed(T)',
        '  M = Boxed(S)',
        '  M = Shared(T)',
        '  M = Tally(1)',
        "  M = Tally('a', 2)",
        '  M = Lone(T)',
        '  M = Solo(T)',
        '  M = Mixed(M)',
        '  M = Mixed(T)',
    ],
};
const PROJECTS = { App: ['prog.clw', 'boxed.clw', 'shared.clw', 'tally.clw', 'mixed.clw', 'user.clw'] };

/**
 * A PROGRAM with two MAPs, one prototype of the name in each, and a MEMBER module that calls
 * it. Two MAP structures at global level with an overload split between them are legal:
 * compiler-verified on Clarion 10 and 12.
 */
const TWO_MAPS: Sources = {
    'main.clw': [
        '  PROGRAM',
        '  MAP',
        pair('Twin')[0],
        "    MODULE('caller.clw')",
        'Caller PROCEDURE',
        '    END',
        '  END',
        '  MAP',
        pair('Twin')[1],
        '  END',
        'N      LONG',
        'S      STRING(20)',
        '  CODE',
        '  N = Twin(N)',
        '  N = Twin(S)',
        ...bodies('Twin'),
    ],
    'caller.clw': [
        "  MEMBER('main.clw')",
        'Caller PROCEDURE',
        'M      LONG',
        'T      STRING(20)',
        '  CODE',
        '  M = Twin(M)',
        '  M = Twin(T)',
    ],
};
const TWO_MAPS_PROJECTS = { App: ['main.clw', 'caller.clw'] };

/** `file:line` (the line as the editor numbers it) of the first line of `file` starting with `start`. */
const textOf = (file: string): string[] => SOURCES[file] ?? TWO_MAPS[file];
const lineOf = (file: string, start: string): string => {
    const line = textOf(file).findIndex(text => text.startsWith(start));
    assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
    return `${file}:${line + 1}`;
};
const callAt = (file: string, call: string) => {
    const line = textOf(file).findIndex(text => text.includes(`= ${call}`));
    assert.ok(line >= 0, `${call} in ${file}`);
    return { line, character: textOf(file)[line].indexOf(call) + 1 };
};
type Target = { uri?: string; targetUri?: string; range?: { start: { line: number } }; targetSelectionRange?: { start: { line: number } } };
const show = (found: unknown): string => {
    const list = (Array.isArray(found) ? found : found ? [found] : []) as Target[];
    return list.map(l => `${path.basename(decodeURIComponent(l.uri ?? l.targetUri ?? '')).toLowerCase()}:` +
        `${(l.range ?? l.targetSelectionRange)!.start.line + 1}`).join(', ');
};

suite('One typed prototype pick for hover, Go to Definition and Go to Implementation (#948)', () => {
    let fx: ReferencesFixture;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
    });
    teardown(async () => {
        await fx.dispose();
    });

    /** The prototype the card shows and the body it links, the last link of the card. */
    const card = async (file: string, call: string): Promise<{ prototype: string; body: string }> => {
        const hover = await new HoverProvider().provideHover(fx.open(file), callAt(file, call));
        const value = (hover as { contents?: { value?: string } } | null)?.contents?.value ?? '';
        const links = [...value.matchAll(/\[([^\]]+:\d+)\]\(/g)].map(m => m[1]);
        return {
            prototype: (/```clarion\n([^\n]*)/.exec(value)?.[1] ?? '').trim(),
            body: links.length > 1 ? links[links.length - 1] : '(no body link)',
        };
    };
    const definition = async (file: string, call: string) =>
        show(await new DefinitionProvider().provideDefinition(fx.open(file), callAt(file, call)));
    const implementation = async (file: string, call: string) =>
        show(await new ImplementationProvider().provideImplementation(fx.open(file), callAt(file, call)));

    // what, calling file, call, file of the prototypes, start of the prototype, file of the bodies, start of the body
    type Case = [string, string, string, string, string, string, string];
    const typed = (what: string, from: string, name: string, arg: string, type: 'LONG' | 'STRING', protoFile: string, bodyFile: string): Case =>
        [`${what}: ${name}(${arg}), a ${type}`, from, `${name}(${arg})`, protoFile, `${name} PROCEDURE(*${type} p`, bodyFile, `${name} PROCEDURE(*${type} the`];
    const CASES: Case[] = [
        typed('the file\'s own MAP', 'prog.clw', 'Near', 'N', 'LONG', 'prog.clw', 'prog.clw'),
        typed('the file\'s own MAP', 'prog.clw', 'Near', 'S', 'STRING', 'prog.clw', 'prog.clw'),
        typed('a MODULE block', 'prog.clw', 'Boxed', 'N', 'LONG', 'prog.clw', 'boxed.clw'),
        typed('a MODULE block', 'prog.clw', 'Boxed', 'S', 'STRING', 'prog.clw', 'boxed.clw'),
        typed('a MODULE block in a file the MAP includes', 'prog.clw', 'Shared', 'N', 'LONG', 'protos.inc', 'shared.clw'),
        typed('a MODULE block in a file the MAP includes', 'prog.clw', 'Shared', 'S', 'STRING', 'protos.inc', 'shared.clw'),
        typed('bare prototypes in a file the MAP includes', 'prog.clw', 'Bare', 'N', 'LONG', 'bare.inc', 'prog.clw'),
        typed('bare prototypes in a file the MAP includes', 'prog.clw', 'Bare', 'S', 'STRING', 'bare.inc', 'prog.clw'),
        typed('the PROGRAM\'s MAP, called from a MEMBER module with a local', 'user.clw', 'Boxed', 'M', 'LONG', 'prog.clw', 'boxed.clw'),
        typed('the PROGRAM\'s MAP, called from a MEMBER module with a local', 'user.clw', 'Boxed', 'T', 'STRING', 'prog.clw', 'boxed.clw'),
        typed('the PROGRAM\'s MAP, called from a MEMBER module with a global of the PROGRAM', 'user.clw', 'Boxed', 'S', 'STRING', 'prog.clw', 'boxed.clw'),
        typed('a file the PROGRAM\'s MAP includes, called from a MEMBER module', 'user.clw', 'Shared', 'T', 'STRING', 'protos.inc', 'shared.clw'),
        // A different number of parameters, called with literals: the kinds of the arguments are enough.
        ['the PROGRAM\'s MAP, called from a MEMBER module: the one-argument call', 'user.clw', 'Tally(1)',
            'prog.clw', 'Tally PROCEDURE(LONG p', 'tally.clw', 'Tally PROCEDURE(LONG the'],
        ['the PROGRAM\'s MAP, called from a MEMBER module: the two-argument call', 'user.clw', "Tally('a', 2)",
            'prog.clw', 'Tally PROCEDURE(STRING p', 'tally.clw', 'Tally PROCEDURE(STRING the'],
    ];

    for (const [what, from, call, protoFile, protoStart, bodyFile, bodyStart] of CASES) {
        suite(what, () => {
            const prototypeLine = SOURCES[protoFile].find(text => text.startsWith(protoStart))!;
            test('the card shows the prototype the call picks and links its body', async () => {
                assert.deepStrictEqual(await card(from, call), { prototype: prototypeLine, body: lineOf(bodyFile, bodyStart) });
            });
            test('Go to Definition opens that prototype', async () => {
                assert.strictEqual(await definition(from, call), lineOf(protoFile, protoStart));
            });
            test('Go to Implementation opens its body', async () => {
                assert.strictEqual(await implementation(from, call), lineOf(bodyFile, bodyStart));
            });
        });
    }

    suite('a MODULE-block prototype and a bare one of the same name in one included file', () => {
        // The include walk met each kind of declaration on its own and took a name with one
        // of each for a name with one prototype.
        const prototypeOf = async (call: string) => (await card('user.clw', call)).prototype;
        test('called from a MEMBER module: the card shows the one the call picks', async () => {
            assert.strictEqual(await prototypeOf('Mixed(M)'), 'Mixed PROCEDURE(*LONG pValue),LONG');
            assert.strictEqual(await prototypeOf('Mixed(T)'), 'Mixed PROCEDURE(*STRING pText),LONG');
        });
        test('called from a MEMBER module: Go to Definition opens the one the call picks', async () => {
            assert.strictEqual(await definition('user.clw', 'Mixed(M)'), lineOf('mixed.inc', 'Mixed PROCEDURE(*LONG p'));
            assert.strictEqual(await definition('user.clw', 'Mixed(T)'), lineOf('mixed.inc', 'Mixed PROCEDURE(*STRING p'));
        });
        test('called from a MEMBER module: Go to Implementation opens the MODULE body for the call that picks it', async () => {
            assert.strictEqual(await implementation('user.clw', 'Mixed(M)'), lineOf('mixed.clw', 'Mixed PROCEDURE(*LONG the'));
        });
        test('known limitation: the body of the bare one is not found, so Go to Implementation opens nothing and the card links no body', async () => {
            // See issue #956. The card and Go to Definition are right; the body, which is in the
            // module whose MAP includes the file, is searched for in the MODULE block's file.
            assert.deepStrictEqual(await card('user.clw', 'Mixed(T)'), { prototype: 'Mixed PROCEDURE(*STRING pText),LONG', body: '(no body link)' });
            assert.strictEqual(await definition('user.clw', 'Mixed(T)'), lineOf('mixed.inc', 'Mixed PROCEDURE(*STRING p'));
            assert.strictEqual(await implementation('user.clw', 'Mixed(T)'), '');
        });
        test('called from the PROGRAM: the card and Go to Definition show the one the call picks', async () => {
            assert.strictEqual((await card('prog.clw', 'Mixed(S)')).prototype, 'Mixed PROCEDURE(*STRING pText),LONG');
            assert.strictEqual(await definition('prog.clw', 'Mixed(S)'), lineOf('mixed.inc', 'Mixed PROCEDURE(*STRING p'));
        });
    });

    suite('arguments that leave the choice open: the first prototype, as before', () => {
        test('Go to Definition opens the first prototype', async () => {
            assert.strictEqual(await definition('prog.clw', 'Near(Mystery)'), lineOf('prog.clw', 'Near PROCEDURE(*LONG p'));
        });
        test('Go to Implementation opens the first body', async () => {
            assert.strictEqual(await implementation('prog.clw', 'Near(Mystery)'), lineOf('prog.clw', 'Near PROCEDURE(*LONG the'));
        });
    });

    suite('the arguments are typed only for a name with two prototypes or more', () => {
        let typings: number;
        let listings: number;
        let original: typeof ArgumentTypeResolver.prototype.enrichArgs;
        let originalListing: typeof MapProcedureResolver.prototype.overloadedPrototypes;
        setup(() => {
            typings = 0;
            listings = 0;
            original = ArgumentTypeResolver.prototype.enrichArgs;
            ArgumentTypeResolver.prototype.enrichArgs = function (this: ArgumentTypeResolver, ...args: Parameters<typeof original>) {
                typings++;
                return original.apply(this, args);
            };
            originalListing = MapProcedureResolver.prototype.overloadedPrototypes;
            MapProcedureResolver.prototype.overloadedPrototypes = function (this: MapProcedureResolver, ...args: Parameters<typeof originalListing>) {
                listings++;
                return originalListing.apply(this, args);
            };
        });
        teardown(() => {
            ArgumentTypeResolver.prototype.enrichArgs = original;
            MapProcedureResolver.prototype.overloadedPrototypes = originalListing;
        });

        // The listing is where the declaring file's tokens are scanned and its prototype lines
        // read, and a declaring file not in hand is fetched on the way to it. Lone has one
        // prototype, and prog.clw, which declares it, calls it too: the name is written as a
        // procedure on two lines there, so only the count its lookup made keeps a feature from
        // the listing. From user.clw the declaring file is another one, to be fetched.
        const FEATURES: Array<[string, (file: string, call: string) => Promise<unknown>]> = [
            ['hover', (file, call) => new HoverProvider().provideHover(fx.open(file), callAt(file, call))],
            ['Go to Definition', (file, call) => new DefinitionProvider().provideDefinition(fx.open(file), callAt(file, call))],
            ['Go to Implementation', (file, call) => new ImplementationProvider().provideImplementation(fx.open(file), callAt(file, call))],
        ];
        for (const [file, call] of [['prog.clw', 'Lone(S)'], ['user.clw', 'Lone(T)']]) {
            for (const [feature, ask] of FEATURES) {
                test(`a name with one prototype, ${call} from ${file}: ${feature} lists no overloads`, async () => {
                    await ask(file, call);
                    assert.strictEqual(listings, 0);
                });
            }
        }
        // Go to Definition is the feature that has only the declaring file's name at this point.
        // The common shape of a generated application: the one prototype of a name is in a
        // file the PROGRAM's MAP includes. The lookup counts it there, so nothing more is paid.
        for (const [file, call] of [['prog.clw', 'Solo(S)'], ['user.clw', 'Solo(T)']]) {
            test(`a name with one prototype in a file the MAP includes, ${call} from ${file}: Go to Definition lists nothing and reads no file for the pick`, async () => {
                const read = declaringFiles.read;
                const fetched: string[] = [];
                declaringFiles.read = (uri, site) => {
                    fetched.push(path.basename(decodeURIComponent(uri)).toLowerCase());
                    return read(uri, site);
                };
                try {
                    assert.strictEqual(await definition(file, call), lineOf('protos.inc', 'Solo PROCEDURE'));
                    assert.deepStrictEqual({ listings, fetched }, { listings: 0, fetched: [] });
                } finally {
                    declaringFiles.read = read;
                }
            });
        }
        test('a name with one prototype, called from a MEMBER module: Go to Definition does not fetch the file that declares it', async () => {
            const read = declaringFiles.read;
            const fetched: string[] = [];
            declaringFiles.read = (uri, call) => {
                fetched.push(path.basename(decodeURIComponent(uri)).toLowerCase());
                return read(uri, call);
            };
            try {
                await definition('user.clw', 'Lone(T)');
                assert.deepStrictEqual(fetched, [], 'Lone(T)');
                // The same question of an overloaded name does fetch it: the count is what spares it.
                await definition('user.clw', 'Boxed(T)');
                assert.deepStrictEqual(fetched, ['prog.clw'], 'Boxed(T)');
            } finally {
                declaringFiles.read = read;
            }
        });
        const ask = async (call: string) => {
            const before = typings;
            await new HoverProvider().provideHover(fx.open('prog.clw'), callAt('prog.clw', call));
            const hover = typings - before;
            await new DefinitionProvider().provideDefinition(fx.open('prog.clw'), callAt('prog.clw', call));
            const definition = typings - before - hover;
            await new ImplementationProvider().provideImplementation(fx.open('prog.clw'), callAt('prog.clw', call));
            return { hover, definition, implementation: typings - before - hover - definition };
        };

        test('a name with one prototype: no feature types the arguments', async () => {
            assert.deepStrictEqual(await ask('Lone(S)'), { hover: 0, definition: 0, implementation: 0 });
        });
        test('a name with two prototypes: each feature types them once', async () => {
            assert.deepStrictEqual(await ask('Near(S)'), { hover: 1, definition: 1, implementation: 1 });
        });
    });
});

suite('Two MAPs of one PROGRAM, a prototype of the name in each (#948)', () => {
    let fx: ReferencesFixture;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(TWO_MAPS, TWO_MAPS_PROJECTS);
    });
    teardown(async () => {
        await fx.dispose();
    });

    // The lookup from a MEMBER module counted the prototypes of the first MAP that has the
    // name, and with one there the call's arguments were never read.
    // Each line is found in whichever file of the fixture holds it, so the fixture can change shape.
    const where = (start: string): string => {
        const file = Object.keys(TWO_MAPS).find(name => TWO_MAPS[name].some(text => text.startsWith(start)));
        assert.ok(file, `no line starting "${start}" in the fixture`);
        return lineOf(file, start);
    };
    for (const [file, call, type] of [['caller.clw', 'Twin(M)', 'LONG'], ['caller.clw', 'Twin(T)', 'STRING'], ['main.clw', 'Twin(S)', 'STRING']]) {
        const proto = `Twin PROCEDURE(*${type} p`;
        const body = where(`Twin PROCEDURE(*${type} the`);
        test(`${call} from ${file}: the card shows the prototype the call picks and links its body`, async () => {
            const hover = await new HoverProvider().provideHover(fx.open(file), callAt(file, call));
            const value = (hover as { contents?: { value?: string } } | null)?.contents?.value ?? '';
            const links = [...value.matchAll(/\[([^\]]+:\d+)\]\(/g)].map(m => m[1]);
            assert.strictEqual((/```clarion\n([^\n]*)/.exec(value)?.[1] ?? '').trim(), Object.values(TWO_MAPS).flat().find(text => text.startsWith(proto)));
            assert.strictEqual(links[links.length - 1], body);
        });
        test(`${call} from ${file}: Go to Definition opens that prototype`, async () => {
            assert.strictEqual(show(await new DefinitionProvider().provideDefinition(fx.open(file), callAt(file, call))), where(proto));
        });
        test(`${call} from ${file}: Go to Implementation opens its body`, async () => {
            assert.strictEqual(show(await new ImplementationProvider().provideImplementation(fx.open(file), callAt(file, call))), body);
        });
    }
});

/**
 * Which prototypes count as overloads of one another, asked of the listing itself. These
 * files are read for their declarations only.
 */
const LISTED: Sources = {
    // A prototype and the body of the same name in a file with no MAP: one prototype.
    'both.inc': [
        "    MODULE('both.clw')",
        'Both PROCEDURE(*LONG pValue),LONG',
        '    END',
        'Both PROCEDURE(*LONG theValue)',
        '  CODE',
        '  RETURN 1',
    ],
    // One name in the PROGRAM's MAP and in the local MAP of two procedures: three procedures.
    'scopes.clw': [
        '  PROGRAM',
        '  MAP',
        'Scoped PROCEDURE(*LONG pValue),LONG',
        'First PROCEDURE',
        'Second PROCEDURE',
        '  END',
        'N      LONG',
        '  CODE',
        '  N = Scoped(N)',
        'First PROCEDURE',
        '  MAP',
        'Scoped PROCEDURE(*STRING pText),LONG',
        '  END',
        'L      STRING(20)',
        '  CODE',
        '  N = Scoped(L)',
        'Second PROCEDURE',
        '  MAP',
        'Scoped PROCEDURE(*STRING pName),LONG',
        '  END',
        'K      STRING(20)',
        '  CODE',
        '  N = Scoped(K)',
    ],
};

suite('The prototypes listed as overloads of one another (#948)', () => {
    let fx: ReferencesFixture;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(LISTED, { App: ['scopes.clw'] });
    });
    teardown(async () => {
        await fx.dispose();
    });

    /** The lines, as the editor numbers them, listed with the declaration that starts `start`. */
    const listedWith = (file: string, name: string, start: string): number[] => {
        const declLine = LISTED[file].findIndex(text => text.startsWith(start));
        assert.ok(declLine >= 0, start);
        const doc = fx.open(file);
        return new MapProcedureResolver().overloadedPrototypes(name, TokenCache.getInstance().getTokens(doc), doc, declLine).map(p => p.line + 1);
    };
    const lineNumber = (file: string, start: string) => LISTED[file].findIndex(text => text.startsWith(start)) + 1;

    test('in a file with no MAP, the body of the name is not one of its prototypes', () => {
        assert.deepStrictEqual(listedWith('both.inc', 'Both', 'Both PROCEDURE(*LONG p'), [lineNumber('both.inc', 'Both PROCEDURE(*LONG p')]);
    });
    for (const start of ['Scoped PROCEDURE(*LONG pValue)', 'Scoped PROCEDURE(*STRING pText)', 'Scoped PROCEDURE(*STRING pName)']) {
        test(`a name in the PROGRAM's MAP and in two procedures' local MAPs: ${start} is listed alone`, () => {
            assert.deepStrictEqual(listedWith('scopes.clw', 'Scoped', start), [lineNumber('scopes.clw', start)]);
        });
    }
    test('a local MAP belongs to its procedure, the PROGRAM\'s MAP to none', () => {
        const maps = TokenCache.getInstance().getTokens(fx.open('scopes.clw'))
            .filter(t => t.value.toUpperCase() === 'MAP' && t.finishesAt !== undefined);
        assert.deepStrictEqual(maps.map(t => t.parent?.label ?? null), [null, 'First', 'Second']);
    });
});
