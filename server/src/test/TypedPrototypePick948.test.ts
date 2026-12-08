import * as assert from 'assert';
import * as path from 'path';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ArgumentTypeResolver } from '../utils/ArgumentTypeResolver';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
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
        '  N = Near(Mystery)',
        ...bodies('Near'),
        ...bodies('Bare'),
    ],
    // Prototypes in a MODULE block of a file the MAP includes.
    'protos.inc': [
        "    MODULE('shared.clw')",
        ...pair('Shared'),
        '    END',
    ],
    // Prototypes in an included file, in no MODULE block: procedures of the including module.
    'bare.inc': pair('Bare'),
    'boxed.clw': ["  MEMBER('prog.clw')", ...bodies('Boxed')],
    'shared.clw': ["  MEMBER('prog.clw')", ...bodies('Shared')],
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
    ],
};
const PROJECTS = { App: ['prog.clw', 'boxed.clw', 'shared.clw', 'tally.clw', 'user.clw'] };

/** `file:line` (the line as the editor numbers it) of the first line of `file` starting with `start`. */
const lineOf = (file: string, start: string): string => {
    const line = SOURCES[file].findIndex(text => text.startsWith(start));
    assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
    return `${file}:${line + 1}`;
};
const callAt = (file: string, call: string) => {
    const line = SOURCES[file].findIndex(text => text.includes(`= ${call}`));
    assert.ok(line >= 0, `${call} in ${file}`);
    return { line, character: SOURCES[file][line].indexOf(call) + 1 };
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

        test('a name with one prototype: no feature lists its overloads, the lookup having met one prototype', async () => {
            // The listing is where the declaring file's tokens are scanned and its prototype
            // lines read; a declaring file not in hand is fetched only on the way to it.
            for (const [file, call] of [['prog.clw', 'Lone(S)'], ['user.clw', 'Lone(T)']]) {
                await new HoverProvider().provideHover(fx.open(file), callAt(file, call));
                await new DefinitionProvider().provideDefinition(fx.open(file), callAt(file, call));
                await new ImplementationProvider().provideImplementation(fx.open(file), callAt(file, call));
                assert.strictEqual(listings, 0, `${call} from ${file}`);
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
