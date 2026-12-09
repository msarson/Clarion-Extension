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
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { SignatureHelpProvider } from '../providers/SignatureHelpProvider';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';
import { acceptsArgCount, builtinArities, callArgumentCount } from '../utils/BuiltinArity';
import { UserPrototypes } from '../utils/UserPrototypes';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { TokenCache } from '../TokenCache';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { bumpCrossFileEpoch } from '../utils/crossFileEpoch';

const userPrototypesFor = () => new UserPrototypes(new MapProcedureResolver(), new CrossFileResolver(TokenCache.getInstance()));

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

/** #967 review: a member call (`SELF.Open()`, `Obj.Clip(T)`) is the method, never the built-in or the user procedure. */
const MEMBERS: Sources = {
    'main.clw': [
        '  PROGRAM',                                            // 0
        '  MAP',                                                // 1
        "    MODULE('ext.clw')",                                // 2  declared, implemented elsewhere
        'Clip PROCEDURE(STRING pText, LONG pWidth),STRING',     // 3
        'Open PROCEDURE(LONG pA, LONG pB, LONG pC)',            // 4
        '    END',                                              // 5
        "    MODULE('modC.clw')",                               // 6
        'CallerC PROCEDURE()',                                  // 7
        '    END',                                              // 8
        '  END',                                                // 9
        'Win      CLASS,TYPE',                                  // 10
        'Open       PROCEDURE(<LONG pW>),BYTE,PROC',            // 11
        'Clip       PROCEDURE(STRING s),STRING',                // 12
        'Run        PROCEDURE()',                               // 13
        '         END',                                         // 14
        'Obj      Win',                                         // 15
        '  CODE',                                               // 16
        '  CallerC()',                                          // 17
    ],
    'modC.clw': [
        "  MEMBER('main.clw')",                                 // 0
        'Win.Open PROCEDURE(<LONG pW>)',                        // 1
        '  CODE',                                               // 2
        '  RETURN 1',                                           // 3
        'Win.Clip PROCEDURE(STRING s)',                         // 4
        '  CODE',                                               // 5
        '  RETURN s',                                           // 6
        'Win.Run PROCEDURE()',                                  // 7
        'T        STRING(20)',                                  // 8
        '  CODE',                                               // 9
        '  SELF.Open()',                                        // 10
        '  SELF.Open(1)',                                       // 11
        '  T = SELF.Clip(T)',                                   // 12
        'CallerC PROCEDURE',                                    // 13
        'T        STRING(20)',                                  // 14
        '  CODE',                                               // 15
        '  T = Obj.Clip(T)',                                    // 16
        '  Obj.Open(1)',                                        // 17
    ],
};

for (const withSolution of [false, true]) {
    const label = withSolution ? 'with a solution' : 'without a solution';

    suite(`#967 a member call named like a built-in is the method, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(MEMBERS, withSolution ? { App: Object.keys(MEMBERS) } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const pos = (line: number, word: string) => {
            const text = MEMBERS['modC.clw'][line];
            const col = text.indexOf(`.${word}`) + 1;
            assert.ok(col > 0, `no .${word} on line ${line}`);
            return { line, character: col + 1 };
        };
        const show = (l: { file: string; line: number }) => `${path.basename(l.file).toLowerCase()}:${l.line}`;

        for (const [what, line, word, decl, body] of [
            ['SELF.Open()', 10, 'Open', 'main.clw:11', 'modc.clw:1'],
            ['SELF.Open(1)', 11, 'Open', 'main.clw:11', 'modc.clw:1'],
            ['SELF.Clip(T)', 12, 'Clip', 'main.clw:12', 'modc.clw:4'],
            ['Obj.Clip(T)', 16, 'Clip', 'main.clw:12', 'modc.clw:4'],
            ['Obj.Open(1)', 17, 'Open', 'main.clw:11', 'modc.clw:1'],
        ] as Array<[string, number, string, string, string]>) {
            test(`hover on ${what} is the method's card`, async () => {
                const h = await new HoverProvider().provideHover(fx.open('modC.clw'), pos(line, word));
                const text = hoverText(h);
                assert.ok(!/Built-in/.test(text), text);
                const locations = h ? hoverLocations(h).map(show) : [];
                assert.ok(locations.includes(decl) || locations.includes(body), `${JSON.stringify(locations)}\n${text}`);
            });
            test(`Go to Definition on ${what} opens the method's declaration`, async () => {
                const got = definitionLocations(await new DefinitionProvider().provideDefinition(fx.open('modC.clw'), pos(line, word))).map(show);
                assert.deepStrictEqual(got, [decl]);
            });
            test(`Go to Implementation on ${what} opens the method's body`, async () => {
                const got = definitionLocations(await new ImplementationProvider().provideImplementation(fx.open('modC.clw'), pos(line, word))).map(show);
                assert.deepStrictEqual(got, [body]);
            });
        }

        test('signature help on Obj.Clip( lists neither the user procedure nor the built-in', async () => {
            const text = MEMBERS['modC.clw'][16];
            const help = await new SignatureHelpProvider().provideSignatureHelp(fx.open('modC.clw'), { line: 16, character: text.indexOf('Clip(') + 5 });
            const labels = (help?.signatures ?? []).map(s => s.label);
            assert.ok(!labels.some(l => /pText|STRING string/i.test(l)), JSON.stringify(labels));
        });

        test('outgoing calls of CallerC name the methods, not the user procedures', async () => {
            const ch = new CallHierarchyProvider();
            const [item] = (await ch.prepare(fx.open('modC.clw'), { line: 13, character: 2 })) ?? [];
            assert.ok(item, 'CallerC is an item');
            const out = (await ch.outgoingCalls(item))
                .map(o => `${path.basename(decodeURIComponent(o.to.uri)).toLowerCase()}:${o.to.range.start.line} from ${o.fromRanges.map(r => r.start.line).sort().join(',')}`)
                .sort();
            assert.ok(!out.some(o => /^main\.clw:[34] /.test(o)), JSON.stringify(out));
        });
    });
}

/** #967 review: what the argument count rests on. */
suite('#967 argument counts and the program prototypes they are compared with', () => {
    test('a variadic built-in takes any number past its fixed arguments (CHOOSE with 6)', () => {
        assert.ok(builtinArities('CHOOSE').some(a => acceptsArgCount(a, 6)), JSON.stringify(builtinArities('CHOOSE')));
    });
    test('an omitted argument still counts (`F(a,,c)` has 3)', () => {
        assert.strictEqual(callArgumentCount('F', '  X = F(a,,c)', 6), 3);
    });
    test("a comma inside a string is not a separator (`F('a,b', c)` has 2)", () => {
        assert.strictEqual(callArgumentCount('F', "  X = F('a,b', c)", 6), 2);
    });

    for (const withSolution of [false, true]) {
        const label = withSolution ? 'with a solution' : 'without a solution';
        test(`prototypesFor finds a prototype in the MEMBER parent's MAP, ${label}`, async () => {
            const fx = await createReferencesFixture(MODULES, withSolution ? { App: Object.keys(MODULES) } : undefined);
            try {
                const protos = await userPrototypesFor().prototypesFor('Clip', fx.open('modB.clw'));
                assert.ok(protos.some(p => /pText/.test(p)), JSON.stringify(protos));
            } finally { await fx.dispose(); }
        });
    }

    test('prototypesFor finds a prototype through a MAP INCLUDE', async () => {
        const sources: Sources = {
            'protos.inc': ["  MODULE('modI.clw')", 'Clip PROCEDURE(STRING pText, LONG pWidth),STRING', '  END'],
            'modI.clw': [
                '  MEMBER()',
                '  MAP',
                "    INCLUDE('protos.inc')",
                '  END',
                'Clip PROCEDURE(STRING pText, LONG pWidth)',
                '  CODE',
                "  RETURN 'x'",
            ],
        };
        const fx = await createReferencesFixture(sources);
        try {
            const protos = await userPrototypesFor().prototypesFor('Clip', fx.open('modI.clw'));
            assert.ok(protos.some(p => /pText/.test(p)), JSON.stringify(protos));
        } finally { await fx.dispose(); }
    });

    test('a member call is never the built-in by its argument count (`Obj.Clip(T)`, `PRE:Clip(T)`)', async () => {
        const fx = await createReferencesFixture(MODULES);
        try {
            const doc = fx.open('modB.clw');
            const up = userPrototypesFor();
            assert.strictEqual(await up.builtinByArgumentCount('Clip', '  T = CLIP(T)', 6, doc), true, 'the control case');
            assert.strictEqual(await up.builtinByArgumentCount('Clip', '  T = Obj.Clip(T)', 10, doc), false);
            assert.strictEqual(await up.builtinByArgumentCount('Clip', '  T = PRE:Clip(T)', 10, doc), false);
        } finally { await fx.dispose(); }
    });
});

/**
 * #967 round 2: a user Clip(STRING,LONG) whose prototype only the MAP include walk reaches (a MAP
 * in a file INCLUDEd outside the parent's MAP, #754), with no procedure index, with an index that
 * knows it (.inc) and with one that does not (.clw, which the index does not scan).
 */
const walkOnly = (ext: string): Sources => ({
    'main.clw': [
        '  PROGRAM',                                            // 0
        `  INCLUDE('decls.${ext}')`,                            // 1
        '  MAP',                                                // 2
        "    MODULE('modW.clw')",                               // 3
        'CallerW PROCEDURE()',                                  // 4
        '    END',                                              // 5
        '  END',                                                // 6
        '  CODE',                                               // 7
        '  CallerW()',                                          // 8
    ],
    [`decls.${ext}`]: [
        '  MAP',                                                // 0
        "    MODULE('modW.clw')",                               // 1
        'Clip PROCEDURE(STRING pText, LONG pWidth),STRING',     // 2
        '    END',                                              // 3
        '  END',                                                // 4
    ],
    'modW.clw': [
        "  MEMBER('main.clw')",                                 // 0
        'Clip PROCEDURE(STRING pText, LONG pWidth)',            // 1
        '  CODE',                                               // 2
        "  RETURN 'x'",                                         // 3
        'CallerW PROCEDURE',                                    // 4
        'T        STRING(20)',                                  // 5
        '  CODE',                                               // 6
        '  T = CLIP(T)',                                        // 7  the built-in
        '  T = CLIP(T, 2)',                                     // 8  the user's
    ],
});

for (const [ext, index] of [['inc', 'none'], ['inc', 'built'], ['clw', 'built']] as Array<[string, 'none' | 'built']>) {
    const what = index === 'none' ? 'no procedure index yet' : ext === 'inc' ? 'an index that knows it' : 'an index that lacks it (.clw)';
    suite(`#967 a prototype only the include walk reaches, ${what}`, () => {
        const sources = walkOnly(ext);
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(sources, { App: Object.keys(sources) });
            if (index === 'none') StructureDeclarationIndexer.getInstance().clearCache();
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const at = (line: number) => ({ line, character: sources['modW.clw'][line].indexOf('CLIP') + 1 });
        const show = (l: { file: string; line: number }) => `${path.basename(l.file).toLowerCase()}:${l.line}`;
        const user = (s: string) => /^(decls\.(inc|clw)|modw\.clw):\d+$/.test(s) && s !== 'modw.clw:7' && s !== 'modw.clw:8';

        test('the walk reaches the prototype', async () => {
            const doc = fx.open('modW.clw');
            const hit = await new MapProcedureResolver().findDeclarationInMapIncludes('Clip', doc, TokenCache.getInstance().getTokens(doc));
            assert.ok(hit, 'no walk hit');
            assert.strictEqual(index === 'none' || ext === 'clw' ? StructureDeclarationIndexer.getInstance().findProcedure('Clip').length : 1, index === 'none' || ext === 'clw' ? 0 : 1);
        });
        test('CLIP(T, 2), the user\'s count, is never the built-in: F12 and Ctrl+F12 open the user procedure', async () => {
            const doc = fx.open('modW.clw');
            const f12 = definitionLocations(await new DefinitionProvider().provideDefinition(doc, at(8))).map(show);
            const impl = definitionLocations(await new ImplementationProvider().provideImplementation(doc, at(8))).map(show);
            assert.ok(f12.length > 0 && f12.every(user), `F12 ${JSON.stringify(f12)}`);
            assert.deepStrictEqual(impl, ['modw.clw:1']);
        });
        test('CLIP(T), the built-in\'s count, opens no user procedure', async () => {
            const doc = fx.open('modW.clw');
            const f12 = definitionLocations(await new DefinitionProvider().provideDefinition(doc, at(7))).map(show);
            const impl = definitionLocations(await new ImplementationProvider().provideImplementation(doc, at(7))).map(show);
            assert.deepStrictEqual([...f12, ...impl].filter(user), []);
        });
    });
}

suite('#967 round 2: the MEMBER-parent memo follows the cross-file epoch', () => {
    test('a bumped epoch resolves the MEMBER parent again', async () => {
        const fx = await createReferencesFixture(MODULES);
        try {
            const doc = fx.open('modB.clw');
            const resolver = new CrossFileResolver(TokenCache.getInstance());
            let resolved = 0;
            const original = resolver.resolveFile.bind(resolver);
            resolver.resolveFile = async (...args: Parameters<typeof resolver.resolveFile>) => { resolved++; return original(...args); };
            const up = new UserPrototypes(new MapProcedureResolver(), resolver);
            assert.ok(await up.memberParentDocument(doc), 'the parent is found');
            const first = resolved;
            await up.memberParentDocument(doc);
            assert.strictEqual(resolved, first, 'remembered within an epoch');
            bumpCrossFileEpoch();
            await up.memberParentDocument(doc);
            assert.strictEqual(resolved, first + 1, 'resolved again after the epoch moves');
        } finally { await fx.dispose(); }
    });
});

suite('#967 round 3: the MEMBER-file MAP lookup is remembered per version and cross-file epoch', () => {
    test('a second ask does not repeat the lookup; an epoch bump does', async () => {
        const fx = await createReferencesFixture(MODULES);
        try {
            const doc = fx.open('modB.clw');
            bumpCrossFileEpoch();
            const resolver = new CrossFileResolver(TokenCache.getInstance());
            let lookups = 0;
            const original = resolver.findMapDeclarationInMemberFile.bind(resolver);
            resolver.findMapDeclarationInMemberFile = async (...args: Parameters<typeof resolver.findMapDeclarationInMemberFile>) => { lookups++; return original(...args); };
            const up = new UserPrototypes(new MapProcedureResolver(), resolver);
            // LEN: a built-in the program declares no procedure of, so the lookup runs and misses.
            assert.deepStrictEqual(await up.prototypesFor('Len', doc, false), []);
            assert.strictEqual(lookups, 1, 'looked up once');
            assert.deepStrictEqual(await up.prototypesFor('Len', doc, false), []);
            assert.strictEqual(lookups, 1, 'remembered within an epoch');
            bumpCrossFileEpoch();
            await up.prototypesFor('Len', doc, false);
            assert.strictEqual(lookups, 2, 'looked up again after the epoch moves');
        } finally { await fx.dispose(); }
    });
});

/**
 * #967 round 4: the MEMBER-file MAP lookup's memo answers from the parent (and the file it found
 * the prototype in), which can change in an open, unsaved buffer while the cross-file epoch stays.
 */
suite('#967 round 4: the MEMBER-file MAP lookup memo follows the files it read', () => {
    const edit = (doc: { uri: string; version: number }, lines: string[]) => {
        const next = TextDocument.create(doc.uri, 'clarion', doc.version + 1, lines.join('\r\n'));
        TokenCache.getInstance().getTokens(next);
        return next;
    };
    const up = () => new UserPrototypes(new MapProcedureResolver(), new CrossFileResolver(TokenCache.getInstance()));

    test('(a) Clip(STRING,LONG) typed into an open file the parent INCLUDEs, unsaved, is seen with no epoch bump', async () => {
        const sources = walkOnly('clw');
        const withoutClip = sources['decls.clw'].filter(l => !/^Clip /.test(l));
        const changed = { ...sources, 'decls.clw': withoutClip };
        const fx = await createReferencesFixture(changed, { App: Object.keys(changed) });
        try {
            const decls = fx.open('decls.clw');
            const doc = fx.open('modW.clw');
            assert.deepStrictEqual(await up().prototypesFor('Clip', doc, false), [], 'nothing declares Clip yet');
            assert.strictEqual(await up().builtinByArgumentCount('Clip', '  T = CLIP(T)', 6, doc), false);
            edit(decls, sources['decls.clw']);
            const protos = await up().prototypesFor('Clip', doc, false);
            assert.ok(protos.some(p => /pText/.test(p)), JSON.stringify(protos));
            assert.strictEqual(await up().builtinByArgumentCount('Clip', '  T = CLIP(T)', 6, doc), true);
        } finally { await fx.dispose(); }
    });

    test('(a2) Clip(STRING,LONG) typed into the open parent\'s MAP, unsaved, is seen with no epoch bump', async () => {
        const sources = walkOnly('clw');
        const withoutInclude = sources['main.clw'].filter(l => !/INCLUDE\('decls/.test(l));
        const changed = { ...sources, 'main.clw': withoutInclude };
        const fx = await createReferencesFixture(changed, { App: ['main.clw', 'modW.clw'] });
        try {
            const parent = fx.open('main.clw');
            const doc = fx.open('modW.clw');
            assert.deepStrictEqual(await up().prototypesFor('Clip', doc, false), [], 'nothing declares Clip yet');
            const lines = [...withoutInclude];
            lines.splice(lines.findIndex(l => /CallerW PROCEDURE/.test(l)), 0, 'Clip PROCEDURE(STRING pText, LONG pWidth),STRING');
            edit(parent, lines);
            const protos = await up().prototypesFor('Clip', doc, false);
            assert.ok(protos.some(p => /pText/.test(p)), JSON.stringify(protos));
            assert.strictEqual(await up().builtinByArgumentCount('Clip', '  T = CLIP(T)', 6, doc), true);
        } finally { await fx.dispose(); }
    });
    test('(b) lines inserted above the prototype, unsaved, still give that prototype', async () => {
        const sources = walkOnly('clw');
        const fx = await createReferencesFixture(sources, { App: Object.keys(sources) });
        try {
            const decls = fx.open('decls.clw');
            const doc = fx.open('modW.clw');
            assert.ok((await up().prototypesFor('Clip', doc, false)).some(p => /pText/.test(p)));
            const lines = [...sources['decls.clw']];
            lines.splice(2, 0, 'Other PROCEDURE(LONG pOther)', 'Another PROCEDURE(LONG pAnother)');
            edit(decls, lines);
            const protos = await up().prototypesFor('Clip', doc, false);
            assert.ok(protos.length > 0 && protos.every(p => /^Clip\b/.test(p)), JSON.stringify(protos));
        } finally { await fx.dispose(); }
    });

    test('(c) a new version of the module asks the lookup again', async () => {
        const fx = await createReferencesFixture(MODULES);
        try {
            const doc = fx.open('modB.clw');
            bumpCrossFileEpoch();
            const resolver = new CrossFileResolver(TokenCache.getInstance());
            let lookups = 0;
            const original = resolver.findMapDeclarationInMemberFile.bind(resolver);
            resolver.findMapDeclarationInMemberFile = async (...args: Parameters<typeof resolver.findMapDeclarationInMemberFile>) => { lookups++; return original(...args); };
            const prototypes = new UserPrototypes(new MapProcedureResolver(), resolver);
            await prototypes.prototypesFor('Len', doc, false);
            await prototypes.prototypesFor('Len', doc, false);
            assert.strictEqual(lookups, 1, 'remembered for one version');
            const next = edit(doc, [...MODULES['modB.clw'], '  X = 2']);
            await prototypes.prototypesFor('Len', next, false);
            assert.strictEqual(lookups, 2, 'asked again for the new version');
        } finally { await fx.dispose(); }
    });
});
