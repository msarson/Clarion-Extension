/**
 * #960 - a procedure named like an attribute (FIRST, NAME, TYPE, USE, PRE, STATIC, OWNER ...).
 *
 *     host.clw   PROGRAM / MAP: MODULE('mod1.clw') <Name> PROCEDURE() ... / data that uses the
 *                same words as attributes / CODE: <Name>(), <Name>, Other()
 *     mod1.clw   MEMBER: the body of <Name>
 *     mod2.clw   MEMBER: the body of Other, which calls <Name>()
 *
 * The compiler accepts every one of these names for a procedure and the calls (Clarion 10 and
 * 12). The tokenizer reads a word on its attribute list as an attribute wherever it stands, so
 * the call in CODE arrived as an Attribute token. Find All References and Rename refused the
 * word outright, from the call, the prototype and the body alike; call hierarchy did not see
 * the call as a call, so it answered the enclosing procedure, no callers and no callee. Hover
 * on a call of a procedure named Type showed the TYPE attribute's card while F12 opened the
 * procedure.
 *
 * The same words where they really are attributes (`,PRE(REC)`, `,NAME('Other')`, `,USE(?a)`,
 * `,TYPE`, `,STATIC`, `,OWNER('x')`, `,FIRST`, and on a `|` continuation line) list nothing and
 * are no call. Their hover and F12 must not name the procedure: with one declared, an attribute
 * followed by `(` hovered as that procedure (the mirror of the Type call). A call of a genuine
 * built-in (CLIP) with nothing declared answers as before; Alpha is the control.
 */
import * as assert from 'assert';
import { Location } from 'vscode-languageserver/node';
import { setServerInitialized } from '../serverState';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { validateUnresolvedProcedureCalls } from '../providers/diagnostics/UnresolvedProcedureCallDiagnostics';
import { validatePrivateProcedureCalls } from '../providers/diagnostics/PrivateProcedureDiagnostics';
import { TokenCache } from '../TokenCache';
import { askReferencesAndRename, createReferencesFixture, ReferencesFixture, showLocation, Sources } from './support/referencesFixture';

const NAMES = ['First', 'Name', 'Type', 'Use', 'Pre', 'Static', 'Owner'];
const CONTROL = 'Alpha';

const HOST = (n: string) => [
    '  PROGRAM',                                        // 0
    '  MAP',                                            // 1
    "    MODULE('mod1.clw')",                           // 2
    `${n}      PROCEDURE()`,                            // 3
    '    END',                                          // 4
    "    MODULE('mod2.clw')",                           // 5
    "Other     PROCEDURE(),NAME('Other')",              // 6
    '    END',                                          // 7
    '  END',                                            // 8
    'Rec   GROUP,PRE(REC),STATIC',                      // 9
    'A       LONG',                                     // 10
    '      END',                                        // 11
    'Qt    QUEUE,TYPE',                                 // 12
    'B       LONG',                                     // 13
    '      END',                                        // 14
    "F     FILE,DRIVER('TOPSPEED'),OWNER('x'),PRE(F)",  // 15
    'Record  RECORD',                                   // 16
    'C         LONG',                                   // 17
    '        END',                                      // 18
    '      END',                                        // 19
    "Win   WINDOW('x'),AT(0,0,100,100)",                // 20
    '        MENUBAR',                                  // 21
    "          ITEM('a'),USE(?a),FIRST",                // 22
    "          ITEM('b'),USE(?b), |",                   // 23
    "            FIRST,NAME('b')",                      // 24
    '        END',                                      // 25
    '      END',                                        // 26
    '  CODE',                                           // 27
    `  ${n}`,                                           // 28
    `  ${n}()`,                                         // 29
    '  Other()',                                        // 30
];
const BARE = 28, CALL = 29, PROGRAM_CODE = 27;

const sourcesFor = (n: string): Sources => ({
    'host.clw': HOST(n),
    'mod1.clw': ["  MEMBER('host.clw')", `${n}      PROCEDURE()`, '  CODE'],
    'mod2.clw': ["  MEMBER('host.clw')", 'Other     PROCEDURE()', '  CODE', `  ${n}()`],
});
const FILES = ['host.clw', 'mod1.clw', 'mod2.clw'];
const WANT = ['host.clw:28', 'host.clw:29', 'host.clw:3', 'mod1.clw:1', 'mod2.clw:3'];

/** The words of the fixture that stand where an attribute stands: [line, word]. */
const ATTRIBUTE_USES: Array<[number, string]> = [
    [6, 'NAME'], [9, 'PRE'], [9, 'STATIC'], [12, 'TYPE'], [15, 'OWNER'], [22, 'USE'], [22, 'FIRST'], [24, 'FIRST'], [24, 'NAME'],
];

const item = (i: { name: string; uri: string; range: { start: { line: number } } } | undefined | null) =>
    i ? `${i.name}@${showLocation(i.uri, i.range.start.line)}` : null;
const hoverText = (h: any): string => {
    const c = h?.contents;
    return typeof c === 'string' ? c : c?.value ?? '';
};
const lines = (d: Location | Location[] | null | undefined | any) =>
    (d ? (Array.isArray(d) ? d : [d]) : []).map((l: any) => showLocation(l.uri ?? l.targetUri, (l.range ?? l.targetSelectionRange).start.line));

for (const solution of [true, false]) {
    const mode = solution ? 'with a solution loaded' : 'with no solution';

    for (const n of [...NAMES, CONTROL]) {
        suite(`#960 a procedure named ${n}, ${mode}`, () => {
            const sources = sourcesFor(n);
            let fx: ReferencesFixture;
            suiteSetup(async () => { setServerInitialized(true); fx = await createReferencesFixture(sources, solution ? { P: FILES } : undefined); });
            suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

            // [where, file, a prefix whose FIRST line is the one meant, character]
            const from: Array<[string, string, string, number]> = [
                ['the bare call', 'host.clw', `  ${n}`, 3],
                ['the call', 'host.clw', `  ${n}(`, 3],
                ['the prototype', 'host.clw', n, 1],
                ['the body', 'mod1.clw', n, 1],
                ['the call in the other MEMBER', 'mod2.clw', `  ${n}`, 3],
            ];
            for (const [where, file, start, character] of from) {
                test(`Find All References and Rename from ${where}`, async () => {
                    const got = await askReferencesAndRename(fx, sources, file, start, character);
                    assert.deepStrictEqual(got.refs, WANT, 'Find All References');
                    assert.deepStrictEqual(got.rename, WANT, 'Rename');
                });
            }

            test('call hierarchy: a call prepares the procedure, its callers are the PROGRAM and Other', async () => {
                const ch = new CallHierarchyProvider();
                const prepared = (await ch.prepare(fx.open('host.clw'), { line: CALL, character: 3 }))?.[0];
                assert.strictEqual(item(prepared), `${n}@mod1.clw:1`, 'prepare at the call');
                const fromBody = (await ch.prepare(fx.open('mod1.clw'), { line: 1, character: 1 }))?.[0];
                assert.strictEqual(item(fromBody), `${n}@mod1.clw:1`, 'prepare at the body');
                const incoming = (await ch.incomingCalls(fromBody!)).map(c => item(c.from)).sort();
                assert.deepStrictEqual(incoming, ['Other@mod2.clw:1', 'PROGRAM@host.clw:27']);
            });

            test('call hierarchy: the PROGRAM and Other call it', async () => {
                const ch = new CallHierarchyProvider();
                const program = (await ch.prepare(fx.open('host.clw'), { line: PROGRAM_CODE, character: 2 }))?.[0];
                assert.deepStrictEqual((await ch.outgoingCalls(program!)).map(c => item(c.to)).sort(), [`${n}@mod1.clw:1`, 'Other@mod2.clw:1'].sort());
                const other = (await ch.prepare(fx.open('mod2.clw'), { line: 1, character: 1 }))?.[0];
                assert.deepStrictEqual((await ch.outgoingCalls(other!)).map(c => item(c.to)), [`${n}@mod1.clw:1`]);
            });

            test('hover and F12 at the call name the procedure and agree', async () => {
                const doc = fx.open('host.clw');
                for (const line of [CALL, BARE]) {
                    const text = hoverText(await new HoverProvider().provideHover(doc, { line, character: 3 }));
                    assert.ok(text.startsWith(`**${n}** 🌍 Global Procedure`), `hover at line ${line}: ${text.slice(0, 80)}`);
                    assert.deepStrictEqual(lines(await new DefinitionProvider().provideDefinition(doc, { line, character: 3 })), ['host.clw:3'], `F12 at line ${line}`);
                }
            });

            test('guard: the words in attribute position stay attributes', async () => {
                const doc = fx.open('host.clw');
                const ch = new CallHierarchyProvider();
                for (const [line, word] of ATTRIBUTE_USES) {
                    const character = sources['host.clw'][line].toUpperCase().lastIndexOf(`${word}`) + 1;
                    const refs = await new ReferencesProvider().provideReferences(doc, { line, character }, { includeDeclaration: true });
                    assert.deepStrictEqual(refs ?? [], [], `references at ${word}, line ${line}`);
                    const prepared = (await ch.prepare(doc, { line, character }))?.[0];
                    assert.strictEqual(item(prepared), 'PROGRAM@host.clw:27', `call hierarchy at ${word}, line ${line}: the PROGRAM, not a callee`);
                    const text = hoverText(await new HoverProvider().provideHover(doc, { line, character }));
                    assert.ok(!text.includes('Global Procedure'), `hover at ${word}, line ${line}: ${text.slice(0, 80)}`);
                    const f12 = lines(await new DefinitionProvider().provideDefinition(doc, { line, character }));
                    assert.ok(!f12.includes('host.clw:3') && !f12.includes('mod1.clw:1'), `F12 at ${word}, line ${line}: ${f12}`);
                }
            });
        });
    }

    suite(`#960 guard: a call of a genuine built-in, ${mode}`, () => {
        const sources: Sources = {
            'host.clw': ['  PROGRAM', '  MAP', '  END', 'S  STRING(20)', 'X  STRING(20)', '  CODE', '  X = CLIP(S)'],
        };
        let fx: ReferencesFixture;
        suiteSetup(async () => { setServerInitialized(true); fx = await createReferencesFixture(sources, solution ? { P: ['host.clw'] } : undefined); });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        test('CLIP answers as before: nothing listed, no definition, the built-in card, no callee', async () => {
            const doc = fx.open('host.clw');
            const at = { line: 6, character: 7 };
            assert.deepStrictEqual(await new ReferencesProvider().provideReferences(doc, at, { includeDeclaration: true }) ?? [], []);
            assert.deepStrictEqual(lines(await new DefinitionProvider().provideDefinition(doc, at)), []);
            assert.ok(hoverText(await new HoverProvider().provideHover(doc, at)).startsWith('**Built-in Function: CLIP**'));
            assert.strictEqual(item((await new CallHierarchyProvider().prepare(doc, at))?.[0]), 'PROGRAM@host.clw:5');
        });
    });
}

/**
 * A PRIVATE procedure named like an attribute, called from another module: Clarion 12 refuses
 * `First()` in modB with "Invalid use of PRIVATE procedure", and builds the call in its own
 * module. HiddenProc is the control.
 */
suite('#960 the PRIVATE-call check on a procedure named like an attribute', () => {
    for (const n of ['First', 'Name', 'Type', 'HiddenProc']) {
        const sources: Sources = {
            'main.clw': ['  PROGRAM', '  MAP', "    MODULE('modA.clw')", `${n} PROCEDURE(),PRIVATE,NAME('${n}')`, 'CallerA PROCEDURE()', '    END',
                "    MODULE('modB.clw')", 'CallerB PROCEDURE()', '    END', '  END', '  CODE', '  CallerA()', '  CallerB()'],
            'modA.clw': ["  MEMBER('main.clw')", `${n} PROCEDURE`, '  CODE', 'CallerA PROCEDURE', '  CODE', `  ${n}()`],
            'modB.clw': ["  MEMBER('main.clw')", 'CallerB PROCEDURE', '  CODE', `  ${n}()`, `  ${n}`],
        };
        test(`${n}: the calls from another module are reported, the one in its own module is not`, async () => {
            setServerInitialized(true);
            const fx = await createReferencesFixture(sources);
            try {
                const lines = async (file: string) => {
                    const doc = fx.open(file);
                    return (await validatePrivateProcedureCalls(TokenCache.getInstance().getTokens(doc), doc)).map(d => `${d.range.start.line}:${d.range.start.character}`);
                };
                assert.deepStrictEqual(await lines('modB.clw'), ['3:2', '4:2'], 'modB');
                assert.deepStrictEqual(await lines('modA.clw'), [], 'modA');
                // The declaring file: its `,PRIVATE,NAME('x')` line holds no call.
                assert.deepStrictEqual(await lines('main.clw'), [], 'main');
            } finally { await fx.dispose(); setServerInitialized(false); }
        });
    }
});

suite('#960 the unresolved-call check on a procedure named like an attribute', () => {
    const run = async (code: string) => {
        const doc = TextDocument.create('file:///t960.clw', 'clarion', 1, code);
        const tokens = new ClarionTokenizer(code).tokenize();
        return (await validateUnresolvedProcedureCalls(tokens, doc, () => false, true, async () => 'unresolved')).map(d => String(d.message));
    };

    for (const n of NAMES) {
        test(`a call of ${n} declared in the MAP is not flagged`, async () => {
            assert.deepStrictEqual(await run(['  PROGRAM', '  MAP', `${n} PROCEDURE()`, '  END', '  CODE', `  ${n}()`, `  ${n}`, `${n} PROCEDURE()`, '  CODE'].join('\r\n')), []);
        });
    }

    // The check is opt-in. A call of First that nothing declares names no procedure, as a call of
    // Alpha does not; both warn alike. Before #960 the Attribute token was not seen as a call.
    for (const n of ['First', 'Use', 'Alpha']) {
        test(`an undeclared call of ${n} is flagged as Alpha's is; the window's USE, ICON and MSG are not`, async () => {
            const code = ['  PROGRAM', '  MAP', '  END', "Win WINDOW('x'),AT(0,0,10,10)", "  BUTTON('a'),USE(?a), |", "    ICON('b'),MSG('c')", '  END', '  CODE', `  ${n}()`, `  ${n}`];
            assert.deepStrictEqual(await run(code.join('\r\n')), [
                `Procedure '${n}' is not declared in this solution.`,
                `Procedure '${n}' is not declared in this solution.`,
            ]);
        });
    }

    test('the attributes of a declaration are never flagged', async () => {
        assert.deepStrictEqual(await run(HOST('Alpha').slice(0, 28).concat(['  Other()']).join('\r\n')), []);
    });
});
