/**
 * #963 - a field, variable or procedure named like a built-in function.
 *
 * The compiler's reading decides (Clarion 10.0.12567 and the Clarion 12 beta 12.0.14204 build
 * both fixtures as they stand): a call `N(...)` with no procedure N declared is the built-in,
 * even with a variable or field N in scope (`S = CLIP(S)` beside `Clip LONG`, `SIZE(Grp)`
 * beside a field Size). Any other use of a declared N is that declaration: `Grp.Size`,
 * `Clip = 1`, and a call of a procedure the program declares as Clip or Next.
 *
 * Before #963 the built-in won wherever the name was looked up: a GROUP field named Size had
 * no references, hover on a variable named Clip showed the CLIP card, Go to Definition on a
 * genuine SIZE(...) call opened the field, and a user Clip called from another MEMBER showed
 * the built-in's hover, signature and parameter hints and was missing from its caller's
 * outgoing calls.
 */
import * as assert from 'assert';
import * as path from 'path';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { SignatureHelpProvider } from '../providers/SignatureHelpProvider';
import { ClarionInlayHintsProvider } from '../providers/ClarionInlayHintsProvider';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

const HOST = [
    '  PROGRAM',                 // 0
    '  MAP',                     // 1
    'Work PROCEDURE()',          // 2
    '  END',                     // 3
    'Grp      GROUP',            // 4
    'Size       LONG',           // 5
    'Amount     LONG',           // 6
    '         END',              // 7
    'Rec      GROUP,PRE(REC)',   // 8
    'Size       LONG',           // 9
    '         END',              // 10
    'Clip     LONG',             // 11
    'S        STRING(20)',       // 12
    'Q        QUEUE',            // 13
    'F          LONG',           // 14
    '         END',              // 15
    '  CODE',                    // 16
    '  Grp.Size = 1',            // 17
    '  Grp.Amount = 1',          // 18
    '  REC:Size = 1',            // 19
    '  Clip = 1',                // 20
    '  S = CLIP(S)',             // 21
    '  Grp.Size = SIZE(Grp)',    // 22
    '  Work()',                  // 23
    'Work PROCEDURE()',          // 24
    'Loc      GROUP',            // 25
    'Size       LONG',           // 26
    '         END',              // 27
    'Records  LONG',             // 28
    '  CODE',                    // 29
    '  Grp.Size = 2',            // 30
    '  Grp.Amount = 2',          // 31
    '  Loc.Size = SIZE(Grp)',    // 32
    '  Clip = 2',                // 33
    '  Records = RECORDS(Q)',    // 34
    '  S = CLIP(S)',             // 35
    '  REC:Size = 2',            // 36
];

/** A user Clip and Next, declared in the PROGRAM's MAP, written in modA, called from modB. Alpha is the control. */
const MODULES: Sources = {
    'main.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        "    MODULE('modA.clw')",                               // 2
        'Clip PROCEDURE(STRING pText, LONG pWidth),STRING',     // 3
        'Next PROCEDURE()',                                     // 4
        'Alpha PROCEDURE(STRING pText, LONG pWidth),STRING',    // 5
        '    END',                                              // 6
        "    MODULE('modB.clw')",                               // 7
        'CallerB PROCEDURE()',                                  // 8
        '    END',                                              // 9
        '  END',                                                // 10
        'S        STRING(20)',                                  // 11
        '  CODE',                                               // 12
        "  S = Clip('a', 2)",                                   // 13
        "  S = Alpha('a', 2)",                                  // 14
        '  CallerB()',                                          // 15
    ],
    'modA.clw': [
        "  MEMBER('main.clw')",                                 // 0
        'Clip PROCEDURE(STRING pText, LONG pWidth)',            // 1
        '  CODE',                                               // 2
        "  RETURN 'x'",                                         // 3
        'Next PROCEDURE',                                       // 4
        '  CODE',                                               // 5
        'Alpha PROCEDURE(STRING pText, LONG pWidth)',           // 6
        '  CODE',                                               // 7
        "  RETURN 'x'",                                         // 8
    ],
    'modB.clw': [
        "  MEMBER('main.clw')",                                 // 0
        'CallerB PROCEDURE',                                    // 1
        'T        STRING(20)',                                  // 2
        '  CODE',                                               // 3
        "  T = Clip('a', 2)",                                   // 4
        '  Next()',                                             // 5
        '  Next',                                               // 6
        "  T = Alpha('a', 2)",                                  // 7
        '  T = UPPER(T)',                                       // 8
    ],
};

const byPosition = (a: string, b: string) => {
    const [al, ac] = a.split(':').slice(-2).map(Number);
    const [bl, bc] = b.split(':').slice(-2).map(Number);
    return al - bl || ac - bc;
};

/** Cursor inside `word` on `line`: its first occurrence, or its last when `last`. */
const at = (lines: string[], line: number, word: string, last = false) => {
    const col = last ? lines[line].lastIndexOf(word) : lines[line].indexOf(word);
    assert.ok(col >= 0, `no ${word} on line ${line}`);
    return { line, character: col + 1 };
};
const hoverText = (hover: any) => (hover ? String(hover.contents?.value ?? hover.contents) : '');

for (const withSolution of [false, true]) {
    const label = withSolution ? 'with a solution' : 'without a solution';

    suite(`#963 a field or variable named like a built-in, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture({ 'h963.clw': HOST }, withSolution ? { App: ['h963.clw'] } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const refs = async (line: number, word: string, last = false) =>
            ((await new ReferencesProvider().provideReferences(fx.open('h963.clw'), at(HOST, line, word, last), { includeDeclaration: true })) ?? [])
                .map(l => `${l.range.start.line}:${l.range.start.character}`).sort(byPosition);
        const f12 = async (line: number, word: string, last = false) =>
            definitionLocations(await new DefinitionProvider().provideDefinition(fx.open('h963.clw'), at(HOST, line, word, last))).map(l => l.line);
        const hover = (line: number, word: string, last = false) =>
            new HoverProvider().provideHover(fx.open('h963.clw'), at(HOST, line, word, last));
        const hoverLines = async (line: number, word: string, last = false) => {
            const h = await hover(line, word, last);
            return h ? hoverLocations(h).map(l => l.line) : null;
        };

        const GRP_SIZE = ['5:0', '17:6', '22:6', '30:6'];
        for (const [where, line, last] of [['its declaration', 5, false], ['a use in PROGRAM code', 17, false], ['a use in a procedure', 30, false], ['a use beside SIZE(Grp)', 22, false]] as Array<[string, number, boolean]>) {
            test(`the GROUP field Size lists every Grp.Size, and no SIZE(...) call, from ${where}`, async () => {
                assert.deepStrictEqual(await refs(line, 'Size', last), GRP_SIZE);
            });
        }

        test('control: the GROUP field Amount lists every Grp.Amount', async () => {
            assert.deepStrictEqual(await refs(6, 'Amount'), ['6:0', '18:6', '31:6']);
        });

        test("the local GROUP's field Size lists Loc.Size and not the SIZE(Grp) beside it", async () => {
            assert.deepStrictEqual(await refs(26, 'Size'), ['26:0', '32:6']);
        });

        test('a use of a variable named Clip has its own card, in PROGRAM code and in a procedure', async () => {
            assert.deepStrictEqual(await hoverLines(20, 'Clip'), [11], 'PROGRAM code');
            assert.deepStrictEqual(await hoverLines(33, 'Clip'), [11], 'procedure');
        });

        test('a use of a local variable named Records has its own card', async () => {
            assert.deepStrictEqual(await hoverLines(34, 'Records'), [28]);
        });

        test('Go to Definition and references on the variables still answer as before', async () => {
            assert.deepStrictEqual(await f12(20, 'Clip'), [11]);
            assert.deepStrictEqual(await f12(34, 'Records'), [28]);
            assert.deepStrictEqual(await refs(11, 'Clip'), ['11:0', '20:2', '33:2']);
            assert.deepStrictEqual(await refs(28, 'Records'), ['28:0', '34:2']);
        });

        for (const [what, line, word] of [['SIZE(Grp) beside the field Grp.Size', 22, 'SIZE'], ['SIZE(Grp) beside the local field Loc.Size', 32, 'SIZE'],
            ['CLIP(S) beside the global variable Clip', 21, 'CLIP'], ['CLIP(S) in a procedure', 35, 'CLIP'], ['RECORDS(Q) beside the local variable Records', 34, 'RECORDS']] as Array<[string, number, string]>) {
            test(`the built-in call ${what}: no definition, no references, the built-in's card`, async () => {
                assert.deepStrictEqual(await f12(line, word, true), [], 'Go to Definition');
                assert.deepStrictEqual(await refs(line, word, true), [], 'Find All References');
                assert.ok(/Built-in Function/.test(hoverText(await hover(line, word, true))), 'hover');
            });
        }
    });

    suite(`#963 a procedure named like a built-in, called from another MEMBER, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(MODULES, withSolution ? { App: Object.keys(MODULES) } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const hoverAt = async (file: string, line: number, word: string, last = false) => {
            const h = await new HoverProvider().provideHover(fx.open(file), at(MODULES[file], line, word, last));
            return { text: hoverText(h), locations: h ? hoverLocations(h).map(l => `${path.basename(l.file)}:${l.line}`) : [] };
        };

        for (const [what, line, word, expected] of [
            ["Clip('a', 2)", 4, 'Clip', ['main.clw:3', 'moda.clw:1']],
            ['Next()', 5, 'Next', ['main.clw:4', 'moda.clw:4']],
            ['the bare statement Next', 6, 'Next', ['main.clw:4', 'moda.clw:4']],
            ["control: Alpha('a', 2)", 7, 'Alpha', ['main.clw:5', 'moda.clw:6']],
        ] as Array<[string, number, string, string[]]>) {
            test(`hover on ${what} is the procedure's card`, async () => {
                const h = await hoverAt('modB.clw', line, word);
                assert.deepStrictEqual(h.locations, expected, h.text);
                assert.ok(!/Built-in/.test(h.text), h.text);
            });
        }

        test("the built-in call UPPER(T) beside them keeps the built-in's card", async () => {
            assert.ok(/Built-in Function/.test((await hoverAt('modB.clw', 8, 'UPPER')).text));
        });

        const signature = async (file: string, line: number, word: string) => {
            const lineText = MODULES[file][line];
            const help = await new SignatureHelpProvider().provideSignatureHelp(fx.open(file), { line, character: lineText.indexOf(word) + word.length + 2 });
            return (help?.signatures ?? []).map(s => s.label);
        };

        test('signature help on a call of the user Clip in the declaring file lists its own prototype first, then the built-in (#967)', async () => {
            const labels = await signature('main.clw', 13, 'Clip');
            assert.ok(/pText/.test(labels[0] ?? '') && labels.slice(1).every(l => /^CLIP\(STRING string\)/.test(l)), JSON.stringify(labels));
        });

        if (withSolution) {
            test('signature help on a call of the user Clip from another MEMBER lists its own prototype first, then the built-in (#967)', async () => {
                const labels = await signature('modB.clw', 4, 'Clip');
                assert.ok(/pText/.test(labels[0] ?? '') && labels.slice(1).every(l => /^CLIP\(STRING string\)/.test(l)), JSON.stringify(labels));
            });
        }

        test("signature help on the built-in call UPPER(T) is the built-in's", async () => {
            const labels = await signature('modB.clw', 8, 'UPPER');
            assert.ok(labels.length > 0 && labels.every(l => /^UPPER\(/.test(l)), JSON.stringify(labels));
        });

        const hints = (file: string) => {
            const doc = fx.open(file);
            return new ClarionInlayHintsProvider().provideInlayHints(doc, { start: { line: 0, character: 0 }, end: { line: 99, character: 0 } }, TokenCache.getInstance().getTokens(doc))
                .map(h => `${h.position.line}:${typeof h.label === 'string' ? h.label : h.label.map(p => p.value).join('')}`);
        };

        test("no parameter hint of the built-in on a call of the user Clip; the built-in's own call keeps its hint", () => {
            const got = hints('modB.clw');
            assert.ok(!got.some(h => h.startsWith('4:')), JSON.stringify(got));
            assert.ok(got.some(h => h.startsWith('8:')), JSON.stringify(got));
        });

        test('outgoing calls of CallerB include the user Clip and Next, and not the built-in UPPER', async () => {
            const ch = new CallHierarchyProvider();
            const [item] = (await ch.prepare(fx.open('modB.clw'), { line: 1, character: 2 })) ?? [];
            assert.ok(item, 'CallerB is an item');
            const out = (await ch.outgoingCalls(item)).map(o => `${o.to.name}@${path.basename(decodeURIComponent(o.to.uri)).toLowerCase()}:${o.to.range.start.line}`).sort();
            assert.deepStrictEqual(out, ['Alpha@moda.clw:6', 'Clip@moda.clw:1', 'Next@moda.clw:4']);
        });
    });
}
