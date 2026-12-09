/**
 * #967 (2) - a call names the built-in or the program's own procedure of that name by its
 * argument count.
 *
 * Compiled and run on Clarion 10.0.12567 and the Clarion 12 beta 12.0.14204, with the same
 * result: beside a user `Clip(STRING,LONG)`, `CLIP(T)` runs the built-in and `CLIP(T, 2)` the
 * user's; beside a user `Today(LONG)`, `TODAY()` is the built-in and `TODAY(1)` the user's. A user
 * prototype that could take the built-in's argument count does not compile at all
 * ("Indistinguishable new prototype" on C10, "your prototype has the same Name(prototype) as a
 * built-in function" on C12), so the count alone decides. SIZE is a compiler intrinsic, not a
 * library function: a user `Size(LONG)` redefines it ("Redefining system intrinsic: SIZE") and
 * `SIZE(G)` runs the user's.
 */
import * as assert from 'assert';
import * as path from 'path';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { SignatureHelpProvider } from '../providers/SignatureHelpProvider';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

const MODULES: Sources = {
    'main.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        "    MODULE('modA.clw')",                               // 2
        'Clip PROCEDURE(STRING pText, LONG pWidth),STRING',     // 3
        'Today PROCEDURE(LONG pDays),LONG',                     // 4
        'Size PROCEDURE(LONG pWhat),LONG',                      // 5
        '    END',                                              // 6
        "    MODULE('modB.clw')",                               // 7
        'CallerB PROCEDURE()',                                  // 8
        '    END',                                              // 9
        '  END',                                                // 10
        '  CODE',                                               // 11
        '  CallerB()',                                          // 12
    ],
    'modA.clw': [
        "  MEMBER('main.clw')",                                 // 0
        'Clip PROCEDURE(STRING pText, LONG pWidth)',            // 1
        '  CODE',                                               // 2
        "  RETURN 'x'",                                         // 3
        'Today PROCEDURE(LONG pDays)',                          // 4
        '  CODE',                                               // 5
        '  RETURN pDays',                                       // 6
        'Size PROCEDURE(LONG pWhat)',                           // 7
        '  CODE',                                               // 8
        '  RETURN pWhat',                                       // 9
    ],
    'modB.clw': [
        "  MEMBER('main.clw')",                                 // 0
        'CallerB PROCEDURE',                                    // 1
        'T        STRING(20)',                                  // 2
        'X        LONG',                                        // 3
        'G        GROUP',                                       // 4
        'a          LONG',                                      // 5
        '         END',                                         // 6
        '  CODE',                                               // 7
        '  T = CLIP(T)',                                        // 8  the built-in
        '  T = CLIP(T, 2)',                                     // 9  the user's
        '  X = TODAY()',                                        // 10 the built-in
        '  X = TODAY(1)',                                       // 11 the user's
        '  X = SIZE(G)',                                        // 12 the user's: SIZE is an intrinsic
    ],
};

const at = (file: string, line: number, word: string) => {
    const col = MODULES[file][line].indexOf(word);
    assert.ok(col >= 0, `no ${word} on line ${line}`);
    return { line, character: col + 1 };
};
const hoverText = (hover: any) => (hover ? String(hover.contents?.value ?? hover.contents) : '');
/** A `file:line` naming the user procedure's prototype (main.clw) or body (modA.clw). */
const userFile = (at: string) => /^(main|moda)\.clw:\d+$/i.test(at);

for (const withSolution of [false, true]) {
    const label = withSolution ? 'with a solution' : 'without a solution';

    suite(`#967 the argument count picks the built-in or the user procedure, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(MODULES, withSolution ? { App: Object.keys(MODULES) } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const hoverAt = async (line: number, word: string) => {
            const h = await new HoverProvider().provideHover(fx.open('modB.clw'), at('modB.clw', line, word));
            return { text: hoverText(h), locations: h ? hoverLocations(h).map(l => `${path.basename(l.file).toLowerCase()}:${l.line}`) : [] };
        };
        const f12 = async (line: number, word: string) =>
            definitionLocations(await new DefinitionProvider().provideDefinition(fx.open('modB.clw'), at('modB.clw', line, word)))
                .map(l => `${path.basename(l.file).toLowerCase()}:${l.line}`);
        const ctrlF12 = async (line: number, word: string) =>
            definitionLocations(await new ImplementationProvider().provideImplementation(fx.open('modB.clw'), at('modB.clw', line, word)))
                .map(l => `${path.basename(l.file).toLowerCase()}:${l.line}`);

        for (const [what, line, word] of [
            ['CLIP(T) beside a user Clip(STRING,LONG)', 8, 'CLIP'],
            ['TODAY() beside a user Today(LONG)', 10, 'TODAY'],
        ] as Array<[string, number, string]>) {
            test(`hover on ${what} is the built-in's card`, async () => {
                const h = await hoverAt(line, word);
                assert.ok(/Built-in/.test(h.text), h.text);
                assert.deepStrictEqual(h.locations.filter(userFile), [], h.text);
            });
            test(`Go to Definition on ${what} does not open the user procedure`, async () => {
                assert.deepStrictEqual((await f12(line, word)).filter(userFile), []);
            });
            test(`Go to Implementation on ${what} does not open the user procedure's body`, async () => {
                assert.deepStrictEqual((await ctrlF12(line, word)).filter(userFile), []);
            });
        }

        for (const [what, line, word, expected] of [
            ['CLIP(T, 2)', 9, 'CLIP', ['main.clw:3', 'moda.clw:1']],
            ['TODAY(1)', 11, 'TODAY', ['main.clw:4', 'moda.clw:4']],
            ['SIZE(G) beside a user Size(LONG), which redefines the intrinsic', 12, 'SIZE', ['main.clw:5', 'moda.clw:7']],
        ] as Array<[string, number, string, string[]]>) {
            test(`hover on ${what} is the user procedure's card`, async () => {
                const h = await hoverAt(line, word);
                assert.deepStrictEqual(h.locations, expected, h.text);
                assert.ok(!/Built-in/.test(h.text), h.text);
            });
            test(`Go to Definition on ${what} opens the user procedure`, async () => {
                const got = await f12(line, word);
                assert.ok(got.length > 0 && got.every(userFile), JSON.stringify(got));
            });
            test(`Go to Implementation on ${what} opens the user procedure's body`, async () => {
                assert.deepStrictEqual(await ctrlF12(line, word), [expected[1]]);
            });
        }

        test('signature help on CLIP( lists the user prototype first, then the built-in', async () => {
            const text = MODULES['modB.clw'][8];
            const help = await new SignatureHelpProvider().provideSignatureHelp(fx.open('modB.clw'), { line: 8, character: text.indexOf('CLIP(') + 6 });
            const labels = (help?.signatures ?? []).map(s => s.label);
            const user = labels.findIndex(l => /pText/.test(l));
            const builtin = labels.findIndex(l => /^CLIP\(/i.test(l) && !/pText/.test(l));
            assert.ok(user >= 0 && builtin > user, JSON.stringify(labels));
        });

        test('outgoing calls of CallerB name the user Clip and Today only from their own calls', async () => {
            const ch = new CallHierarchyProvider();
            const [item] = (await ch.prepare(fx.open('modB.clw'), { line: 1, character: 2 })) ?? [];
            assert.ok(item, 'CallerB is an item');
            const out = (await ch.outgoingCalls(item))
                .map(o => `${o.to.name}@${path.basename(decodeURIComponent(o.to.uri)).toLowerCase()}:${o.to.range.start.line} from ${o.fromRanges.map(r => r.start.line).sort().join(',')}`)
                .sort();
            assert.deepStrictEqual(out, ['Clip@moda.clw:1 from 9', 'Size@moda.clw:7 from 12', 'Today@moda.clw:4 from 11']);
        });
    });
}
