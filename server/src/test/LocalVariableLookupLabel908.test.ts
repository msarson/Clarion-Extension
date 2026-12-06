import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { TokenHelper } from '../utils/TokenHelper';
import { ClarionDocumentSymbolProvider, ClarionDocumentSymbol } from '../providers/ClarionDocumentSymbolProvider';
import { setServerInitialized } from '../serverState';

/**
 * #908: SymbolFinderService.findLocalVariable, the local-variable lookup behind hover and F12,
 * finds a local through the procedure's document symbols. It matched a symbol by its display
 * name, by `_clarionVarName`, or by a `GROUP|QUEUE|CLASS (Label)` pattern on the display name,
 * and took the found symbol's name the same way. It now reads the label the symbol provider
 * recorded (#864), so the Outline's display text can change without moving any lookup.
 *
 * Each case runs twice: against the real symbols, and against symbols whose display names are
 * rewritten. Both must give the same answer. All of them passed before the change too:
 * `_clarionVarName` carried every match, so the display-text parsing never decided one, and the
 * change removes it rather than fixing a result. The real-symbol runs pin those results; the
 * rewritten runs are what prove the lookup no longer reads display text.
 *
 * One difference is not visible in a result: an unlabelled control whose text is its keyword
 * (`TOOLBAR`, `TEXT`) no longer matches a same-named local by display name. The old code matched
 * it and then discarded it, so the second fixture puts the controls before the locals.
 */

const LINES = [
    '  PROGRAM',                                            // 0
    '  MAP',                                                // 1
    '  END',                                                // 2
    '  CODE',                                               // 3
    'Work PROCEDURE()',                                     // 4
    '  MAP',                                                // 5
    'LocalProc PROCEDURE(LONG p)',                          // 6
    '  END',                                                // 7
    'Counter    LONG',                                      // 8
    'MyGrp      GROUP',                                     // 9
    'GA           LONG',                                    // 10
    '           END',                                       // 11
    'PreGrp     GROUP,PRE(PG)',                             // 12
    'PB           LONG',                                    // 13
    '           END',                                       // 14
    'MyQ        QUEUE',                                     // 15
    'QA           LONG',                                    // 16
    '           END',                                       // 17
    'Obj        CLASS',                                     // 18
    'DoIt         PROCEDURE()',                             // 19
    '           END',                                       // 20
    "LocFile    FILE,DRIVER('TOPSPEED'),PRE(LF)",           // 21
    'ByNum        KEY(LF:Num)',                             // 22
    'Rec          RECORD',                                  // 23
    'Num            LONG',                                  // 24
    '             END',                                     // 25
    '           END',                                       // 26
    'Text       LONG',                                      // 27
    "Win        WINDOW('w'),AT(0,0,100,100)",               // 28
    '             TEXT,AT(1,1,50,10),USE(?Memo)',           // 29
    '           END',                                       // 30
    '  CODE',                                               // 31
    '  Counter = 1',                                        // 32
    '  DO MyRoutine',                                       // 33
    'MyRoutine  ROUTINE',                                   // 34
    '  Counter = 2',                                        // 35
];
const CODE_LINE = 32;

/** word, then the qualified form the user wrote if any, then the expected declaration line (null = not a local). */
const CASES: [string, string | undefined, number | null][] = [
    ['Counter', undefined, 8],
    ['MyGrp', undefined, 9],
    ['GA', undefined, null], // a field of a GROUP without PRE: only MyGrp.GA reaches it (#350)
    ['PreGrp', undefined, 12],
    ['PB', 'PG:PB', 13],
    ['PB', 'PreGrp.PB', 13],
    ['MyQ', undefined, 15],
    ['Obj', undefined, 18],
    ['LocFile', undefined, 21],
    ['ByNum', undefined, null], // a KEY is not a variable; its label is recorded since #864, which must not make it one
    ['Num', 'LF:Num', 24],
    ['Text', undefined, 27],
    ['Win', undefined, 28],
    ['MyRoutine', undefined, 34],
    ['LocalProc', undefined, null],
    ['DoIt', undefined, null],
];

/** Unlabelled controls named by their keyword, declared before the same-named locals. */
const CONTROLS_FIRST = [
    '  PROGRAM',                                            // 0
    '  MAP',                                                // 1
    '  END',                                                // 2
    '  CODE',                                               // 3
    'Work PROCEDURE()',                                     // 4
    "Win        WINDOW('w'),AT(0,0,100,100)",               // 5
    '             TOOLBAR,AT(0,0,100,20),USE(?Tb)',         // 6
    '             END',                                     // 7
    '             TEXT,AT(1,30,50,10),USE(?Memo)',          // 8
    '           END',                                       // 9
    'Toolbar    LONG',                                      // 10
    'Text       LONG',                                      // 11
    '  CODE',                                               // 12
    '  Toolbar = Text',                                     // 13
];
const CONTROLS_FIRST_CASES: [string, string | undefined, number | null][] = [
    ['Toolbar', undefined, 10],
    ['Text', undefined, 11],
];

const FIXTURES: { name: string; lines: string[]; codeLine: number; cases: [string, string | undefined, number | null][] }[] = [
    { name: 'locals', lines: LINES, codeLine: CODE_LINE, cases: CASES },
    { name: 'controls first', lines: CONTROLS_FIRST, codeLine: 13, cases: CONTROLS_FIRST_CASES },
];

suite('#908 local-variable lookup reads the recorded label, not the display text', () => {
    let original: ClarionDocumentSymbolProvider['provideDocumentSymbols'];
    let n = 0;

    suiteSetup(() => {
        setServerInitialized(true);
        original = ClarionDocumentSymbolProvider.prototype.provideDocumentSymbols;
    });

    teardown(() => {
        ClarionDocumentSymbolProvider.prototype.provideDocumentSymbols = original;
        TokenCache.getInstance().clearAllTokens();
    });

    const lookup = (lines: string[], codeLine: number, word: string, qualified: string | undefined): number | null => {
        // A fresh document each time: the service memoizes symbol trees by token array.
        const doc = TextDocument.create(`file:///c:/test908/local${n++}.clw`, 'clarion', 1, lines.join('\r\n'));
        const cache = TokenCache.getInstance();
        const tokens = cache.getTokens(doc);
        const scope = TokenHelper.getInnermostScopeAtLine(tokens, codeLine);
        assert.ok(scope, 'no scope at the CODE line');
        const service = new SymbolFinderService(cache, new ScopeAnalyzer(cache, SolutionManager.getInstance()));
        const result = service.findLocalVariable(word, tokens, scope, doc, qualified);
        return result ? result.location.line : null;
    };

    const decorateNames = () => {
        ClarionDocumentSymbolProvider.prototype.provideDocumentSymbols = function (this: ClarionDocumentSymbolProvider, ...args) {
            const symbols = original.apply(this, args);
            const walk = (list: ClarionDocumentSymbol[] | undefined) => {
                for (const s of list ?? []) {
                    s.name = `«${s.name}»`;
                    walk(s.children);
                }
            };
            walk(symbols);
            return symbols;
        };
    };

    for (const fixture of FIXTURES) {
        for (const [word, qualified, line] of fixture.cases) {
            const what = `${fixture.name}: ${qualified ?? word} -> ${line ?? 'not a local'}`;
            test(what, () => {
                assert.strictEqual(lookup(fixture.lines, fixture.codeLine, word, qualified), line);
            });
            test(`${what}, display names rewritten`, () => {
                decorateNames();
                assert.strictEqual(lookup(fixture.lines, fixture.codeLine, word, qualified), line);
            });
        }
    }
});
