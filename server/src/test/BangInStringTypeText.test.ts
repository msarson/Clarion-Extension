/**
 * A `!` inside a string starts no comment, also where a member's type text is read and where a
 * class body is scanned for nested structures.
 *
 * The member scans cut a declaration at its first `!`, strings included, so for
 * `Bang STRING(5),NAME('a!b'),PRIVATE`:
 *
 *  - the type text became `STRING(5),NAME('a`, and hover, which reads the access level from
 *    the type text, showed no "Private" while completion read it correctly;
 *  - a structure field's type in a chain (`Obj.Inner.Field`) was cut the same way.
 *
 * The body scans cut each line the same way before testing it for a nested GROUP / QUEUE /
 * RECORD and its terminator, so a one-line `Inner GROUP(T),NAME('x!y') END` lost its END: the
 * scan counted a structure that never closed, skipped every member after it, and read the
 * class's own END as the nested one's, running on into the next structure. The structure
 * declaration index did the same with the period form, `Inner GROUP(T),NAME('x!y').`: the
 * class stayed open, and the structures and procedures after it were not indexed as globals.
 *
 * The outline (a string initial value, the declaration, a method's attributes) and word
 * completion's prototype detail were cut the same way.
 *
 * The compiler accepts the `!` in the string and still applies the attribute after it.
 */
import * as assert from 'assert';
import { Position } from 'vscode-languageserver-protocol';
import { HoverProvider } from '../providers/HoverProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { ChainedPropertyResolver } from '../utils/ChainedPropertyResolver';
import { MethodOverloadResolver } from '../utils/MethodOverloadResolver';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { scanClassBodyForAllMembers, scanClassBodyForMember, OverloadCandidate } from '../utils/ClassMemberScan';
import { ClarionPatterns } from '../utils/ClarionPatterns';
import { scanSourceForDeclarations, scanSourceForProcedures } from '../utils/StructureDeclarationIndexer';
import { ClarionDocumentSymbolProvider } from '../providers/ClarionDocumentSymbolProvider';
import { WordCompletionProvider } from '../providers/WordCompletionProvider';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

const BANG_TYPE = "STRING(5),NAME('a!b'),PRIVATE";

const INC = [
    'PointType   GROUP,TYPE',                                   // 0
    'X             LONG',                                       // 1
    'Y             LONG',                                       // 2
    '            END',                                          // 3
    "Holder      CLASS,TYPE,MODULE('holder.clw')",              // 4
    "Bang          STRING(5),NAME('a!b'),PRIVATE",              // 5
    "Inner         GROUP(PointType),NAME('x!y') END",           // 6
    'After         LONG',                                       // 7
    'Run           PROCEDURE(LONG pCount)',                     // 8
    'Detail        GROUP',                                      // 9
    "Note            STRING(20),NAME('n!m'),PRIVATE ! remark",  // 10
    '              END',                                        // 11
    '            END',                                          // 12
    'Other       CLASS,TYPE',                                   // 13
    'Stray         LONG',                                       // 14
    '            END',                                          // 15
];

suite('A ! inside a string is no comment in member type text', () => {

    suite('file scans', () => {
        const text = INC.join('\r\n');
        const count = (line: string) => ClarionPatterns.countParameters(line);
        const pick = (c: OverloadCandidate[]) => c[0] ?? null;
        const find = (member: string) => scanClassBodyForMember('types.inc', 'Holder', member, undefined, 'CLASS', count, pick, text);

        test('the type text keeps the string and the attribute after it', () => {
            assert.strictEqual(find('Bang')?.type, BANG_TYPE);
        });

        test('a one-line nested GROUP with a ! in a string still closes', () => {
            assert.strictEqual(find('After')?.line, 7);
            assert.strictEqual(find('Run')?.line, 8);
            assert.strictEqual(find('Stray'), null);
        });

        test('the period form of the one-line GROUP closes too', () => {
            const period = text.replace("NAME('x!y') END", "NAME('x!y').");
            assert.notStrictEqual(period, text);
            const findIn = (member: string) => scanClassBodyForMember('types.inc', 'Holder', member, undefined, 'CLASS', count, pick, period);
            assert.strictEqual(findIn('Run')?.line, 8);
            assert.strictEqual(findIn('Stray'), null);
            assert.deepStrictEqual(scanClassBodyForAllMembers('types.inc', 'Holder', 'CLASS', period).map(m => m.name), ['Bang', 'After', 'Run']);
        });

        test('a label with only a comment after it has no type', () => {
            const commented = ['Holder      CLASS,TYPE', 'Note          ! to be added', '            END'].join('\r\n');
            const info = scanClassBodyForMember('types.inc', 'Holder', 'Note', undefined, 'CLASS', count, pick, commented);
            assert.strictEqual(info?.type, 'Unknown');
        });

        // This scan lists no nested structure's own label (Inner, Detail), before and after.
        test('the enumeration lists the members after the one-line GROUP, with the full type text', () => {
            const members = scanClassBodyForAllMembers('types.inc', 'Holder', 'CLASS', text);
            assert.deepStrictEqual(members.map(m => m.name), ['Bang', 'After', 'Run']);
            assert.strictEqual(members[0].type, BANG_TYPE);
        });
    });

    suite('the structure declaration index', () => {
        // The period form of the one-line GROUP: its `.` closes it.
        const SOURCE = [
            "Holder      CLASS,TYPE,MODULE('holder.clw')",          // 0
            "Inner         GROUP(PointType),NAME('x!y').",          // 1
            'Run           PROCEDURE(LONG pCount)',                 // 2
            '            END',                                      // 3
            "Settings    GROUP,NAME('s!t')",                        // 4
            'Size          LONG',                                   // 5
            '            END',                                      // 6
            'Helper      PROCEDURE(LONG pValue)',                   // 7
        ].join('\r\n');

        test('a structure after the class is still a global declaration', () => {
            const names = scanSourceForDeclarations(SOURCE, 'decls.inc').map(d => d.name);
            assert.deepStrictEqual(names, ['Holder', 'Settings']);
        });

        test('a procedure after the class is still a global procedure', () => {
            const names = scanSourceForProcedures(SOURCE, 'decls.inc').map(p => p.name);
            assert.deepStrictEqual(names, ['Helper']);
        });
    });

    suite('outline and word completion', () => {
        const PROG = [
            '  PROGRAM',                                                        // 0
            '  MAP',                                                            // 1
            "Shout         PROCEDURE(STRING pText),NAME('sh!out') ! says it",   // 2
            '  END',                                                            // 3
            "Holder      CLASS,TYPE",                                           // 4
            "Bang          STRING(5),NAME('a!b'),PRIVATE",                      // 5
            "Run           PROCEDURE(LONG pCount),NAME('r!s'),PRIVATE ! runs",  // 6
            '            END',                                                  // 7
            "Init        STRING('a!b'),NAME('i!j') ! initial value",            // 8
            '  CODE',                                                           // 9
            '  Sho',                                                            // 10
        ];
        const doc = TextDocument.create('file:///bang-outline.clw', 'clarion', 1, PROG.join('\r\n'));

        type OutlineSymbol = { name: string; detail?: string; children?: OutlineSymbol[]; _clarionType?: string; _clarionDeclaration?: string };
        function outline(): OutlineSymbol[] {
            setServerInitialized(true);
            const tokens = TokenCache.getInstance().getTokens(doc);
            const all: OutlineSymbol[] = [];
            const walk = (list: OutlineSymbol[]) => { for (const s of list) { all.push(s); walk(s.children ?? []); } };
            walk(new ClarionDocumentSymbolProvider().provideDocumentSymbols(tokens, doc.uri, doc) as never);
            return all;
        }
        const named = (all: OutlineSymbol[], label: string) => all.find(s => s.name.split(' ')[0] === label);

        test('the outline keeps a string initial value and the declaration whole', () => {
            const all = outline();
            const init = named(all, 'Init');
            assert.deepStrictEqual(
                { name: init?.name, type: init?._clarionType, bangDeclaration: named(all, 'Bang')?._clarionDeclaration },
                { name: "Init STRING('a!b')", type: "STRING('a!b')", bangDeclaration: "STRING(5),NAME('a!b'),PRIVATE" });
        });

        test('the outline shows a method\'s attributes after a string, not its comment', () => {
            const detail = named(outline(), 'Run')?.detail ?? '';
            assert.ok(detail.includes("'r!s'") && detail.includes('PRIVATE') && !detail.includes('runs'), detail);
        });

        test('word completion shows a prototype\'s full signature and its comment', async () => {
            const cache = TokenCache.getInstance();
            cache.getTokens(doc);
            const provider = new WordCompletionProvider(cache, new ScopeAnalyzer(cache, SolutionManager.getInstance()));
            const items = await provider.provide(doc, { line: 10, character: 5 }, 'Sho');
            const shout = items.find(i => String(i.label).startsWith('Shout'));
            const doc_ = shout?.documentation;
            assert.deepStrictEqual(
                { detail: shout?.detail, documentation: typeof doc_ === 'string' ? doc_ : doc_?.value },
                { detail: "PROCEDURE(STRING pText),NAME('sh!out')", documentation: 'says it' });
        });
    });

    suite('in a solution', () => {
        const PROG = [
            '  PROGRAM',                                            // 0
            "  INCLUDE('types.inc'),ONCE",                          // 1
            '  MAP',                                                // 2
            '  END',                                                // 3
            '  CODE',                                               // 4
        ];
        const IMPL = [
            "  MEMBER('prog.clw')",                                 // 0
            "  INCLUDE('types.inc'),ONCE",                          // 1
            '  MAP',                                                // 2
            '  END',                                                // 3
            'Holder.Run PROCEDURE(LONG pCount)',                    // 4
            '  CODE',                                               // 5
            '  SELF.Bang = 1',                                      // 6
            '  SELF.Detail.Note = 2',                               // 7
        ];

        let fx: DiskSolution;

        suiteSetup(() => {
            setServerInitialized(true);
            fx = createDiskSolution({ 'types.inc': INC, 'prog.clw': PROG, 'holder.clw': IMPL });
        });
        suiteTeardown(() => fx.dispose());

        test('the member locator reads the full type text', async function () {
            this.timeout(10000);
            const doc = fx.open('types.inc');
            TokenCache.getInstance().getTokens(doc);
            const info = await new MemberLocatorService().findMemberInClass('Holder', 'Bang', doc);
            assert.strictEqual(info?.type, BANG_TYPE);
        });

        test('the member enumeration reads the full type text', async function () {
            this.timeout(10000);
            const doc = fx.open('holder.clw');
            TokenCache.getInstance().getTokens(doc);
            const members = await new MemberLocatorService().enumerateMembersInClass('Holder', doc, 'Holder');
            assert.strictEqual(members.find(m => m.name === 'Bang')?.type, BANG_TYPE);
        });

        test('hover shows the member as private', async function () {
            this.timeout(10000);
            const doc = fx.open('holder.clw');
            TokenCache.getInstance().getTokens(doc);
            const hover = await new HoverProvider().provideHover(doc, Position.create(6, IMPL[6].indexOf('Bang') + 1));
            const text = (hover?.contents as { value?: string } | undefined)?.value ?? '';
            assert.ok(text.split('\n')[0].includes('Private'), text.split('\n')[0]);
        });

        test('a field of a nested structure keeps its full type text in a chain', async function () {
            this.timeout(10000);
            const doc = fx.open('holder.clw');
            TokenCache.getInstance().getTokens(doc);
            const info = await new ChainedPropertyResolver().resolve('SELF.Detail', 'Note', doc, Position.create(7, 15));
            assert.strictEqual(info?.type, "STRING(20),NAME('n!m'),PRIVATE");
        });

        test('the include scan finds a method declared after the one-line GROUP', () => {
            const doc = fx.open('holder.clw');
            const tokens = TokenCache.getInstance().getTokens(doc);
            const decl = new MethodOverloadResolver().findMethodDeclaration('Holder', 'Run', doc, tokens, 1);
            assert.strictEqual(decl?.line, 8);
        });
    });
});
