/**
 * #940 - a member written on a continuation line, after the dot.
 *
 *     SELF |
 *       .Total = 1
 *
 * is `SELF.Total = 1`. The receiver may be SELF, PARENT, a variable, a GROUP or a chain, the
 * member a field or a call, alone or inside an argument list; the `|` may be followed by a
 * comment, and a line holding only `|` may stand between the two. Each of those was built on
 * Clarion 10 (10.0.12567), and the plain forms on the Clarion 12 beta (12.0.14204) too.
 *
 * The other way round, `SELF. |` with the name on the next line, is refused by both compilers
 * (a dot followed by white space ends a structure), so it has no fixture here and no support.
 *
 * An empty line, or one of spaces, between the two ends the statement: `SELF |`, such a line,
 * then `.Total = 1` is refused by both compilers as well (built on the same two versions), while
 * a line holding only `|` in between builds. The last suite pins that such a member is no
 * member access.
 *
 * Every shape below stands next to its one-line twin. With the cursor on the member, hover,
 * Go to Definition, Go to Implementation, Find All References and Rename must answer what
 * they answer on the twin; from the declaration, the reference search must list both, and
 * Rename must rewrite the name on the continuation line and nothing else of it.
 */
import * as assert from 'assert';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { planSparseLines } from '../tokenizer/SparseLines';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { isContinuedMemberDot } from '../utils/ContinuedReceiver';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createReferencesFixture, ReferencesFixture } from './support/referencesFixture';

const SOURCE = [
    '  PROGRAM',                              // 0
    '  MAP',                                  // 1
    '  END',                                  // 2
    'IWork    INTERFACE',                     // 3
    'Start      PROCEDURE()',                 // 4
    '         END',                           // 5
    'Thing    CLASS,TYPE,IMPLEMENTS(IWork)',  // 6
    'Total      LONG',                        // 7
    'Inner      GROUP',                       // 8
    'Amount       LONG',                      // 9
    '           END',                         // 10
    'Work       PROCEDURE(),VIRTUAL',         // 11
    'Apply      PROCEDURE(LONG pValue)',      // 12
    '         END',                           // 13
    'Sub      CLASS(Thing),TYPE',             // 14
    'Work       PROCEDURE(),DERIVED',         // 15
    '         END',                           // 16
    'Obj      Thing',                         // 17
    'Ref      &IWork',                        // 18
    '  CODE',                                 // 19
    '  Obj.Total = 1',                        // 20
    '  Obj |',                                // 21
    '    .Total = 2',                         // 22
    '  Obj.Apply(3)',                         // 23
    '  Obj |',                                // 24
    '    .Apply(4)',                          // 25
    '  Ref.Start()',                          // 26
    '  Ref |',                                // 27
    '    .Start()',                           // 28
    '',                                       // 29
    'Thing.IWork.Start PROCEDURE()',          // 30
    '  CODE',                                 // 31
    '',                                       // 32
    'Thing.Apply PROCEDURE(LONG pValue)',     // 33
    '  CODE',                                 // 34
    '',                                       // 35
    'Sub.Work PROCEDURE()',                   // 36
    '  CODE',                                 // 37
    '  PARENT.Work()',                        // 38
    '  PARENT |',                             // 39
    '    .Work()',                            // 40
    '',                                       // 41
    'Thing.Work PROCEDURE()',                 // 42
    'Grp      GROUP',                         // 43
    'Size       LONG',                        // 44
    '         END',                           // 45
    '  CODE',                                 // 46
    '  SELF.Total = 1',                       // 47
    '  SELF |',                               // 48
    '    .Total = 2',                         // 49
    '  SELF | ! a note',                      // 50
    '.Total = 3',                             // 51  the member line may start in column 1
    '  SELF |',                               // 52
    '    |',                                  // 53  a line holding only the continuation
    '    .Total = 4',                         // 54
    '  SELF.Apply(SELF |',                    // 55
    '    .Total)',                            // 56  inside an argument list
    '  SELF.Apply(5)',                        // 57
    '  SELF |',                               // 58
    '    .Apply(6)',                          // 59
    '  SELF.Inner.Amount = 1',                // 60
    '  SELF.Inner |',                         // 61
    '    .Amount = 2',                        // 62
    '  SELF |',                               // 63
    '    .Inner |',                           // 64
    '    .Amount = 3',                        // 65
    '  Grp.Size = 5',                         // 66
    '  Grp |',                                // 67
    '    .Size = 6',                          // 68
    '  x# = 1 + |',                           // 69
    '    SELF.Total',                         // 70  a continuation line with no dot at its start
    '  x# = 1 + |',                           // 71
    '    .5',                                 // 72  a number: the dot opens no member access
];

/** The member token's flag (#940), read without naming the field's type. */
const flagged = (t: Token): boolean => (t as unknown as { afterContinuedDot?: boolean }).afterContinuedDot === true;
const row = (t: Token) => `${t.line}:${t.start} ${TokenType[t.type]} ${t.value}`;

/** Every continuation-line member of SOURCE, as `line:column name`. */
const CONTINUED = [
    '22:5 Total', '25:5 Apply', '28:5 Start', '40:5 Work', '49:5 Total', '51:1 Total', '54:5 Total', '56:5 Total',
    '59:5 Apply', '62:5 Amount', '64:5 Inner', '65:5 Amount', '68:5 Size',
];

suite('#940 - the tokenizer marks a member that follows a dot at the start of a continuation line', () => {
    const tokenize = (plan?: ReturnType<typeof planSparseLines>) =>
        new ClarionTokenizer(SOURCE.join('\r\n'), 2, false, false, plan).tokenize();

    test('each such member is marked, and nothing else is', () => {
        const marked = tokenize().filter(flagged).map(t => `${t.line}:${t.start} ${t.value}`);
        assert.deepStrictEqual(marked, CONTINUED);
    });

    test('the tokens of the two lines are what they were: no token for the dot, none added', () => {
        const tokens = tokenize();
        assert.deepStrictEqual(tokens.filter(t => t.line === 48 || t.line === 49).map(row),
            ['48:2 Variable SELF', '48:7 LineContinuation |', '49:5 Variable Total', '49:11 Operator =', '49:13 Number 2']);
        assert.deepStrictEqual(tokens.filter(t => t.line === 58 || t.line === 59).map(row),
            ['58:2 Variable SELF', '58:7 LineContinuation |', '59:5 Function Apply', '59:10 Delimiter (', '59:11 Number 6', '59:12 Delimiter )']);
    });

    test('a sparse read marks the members on the lines it reads', () => {
        // `Obj` is on the receiver lines of 21-22 and 24-25, and on no line that starts with a dot.
        const plan = planSparseLines(SOURCE, 'Obj');
        assert.strictEqual(plan.unsafe, undefined, 'the plan asks for no full read');
        assert.ok(plan.skipped > 0, 'the plan passes lines over');
        assert.strictEqual(plan.keep[49], 0, 'line 49 is passed over');
        const marked = tokenize(plan).filter(flagged).map(t => `${t.line}:${t.start} ${t.value}`);
        assert.deepStrictEqual(marked, CONTINUED.filter(c => plan.keep[Number(c.split(':')[0])] === 1));
        assert.deepStrictEqual(marked.slice(0, 2), ['22:5 Total', '25:5 Apply']);
    });
});

interface Answers { f12: number[]; hover: number[] | null; impl: number[]; refs: string[]; rename: string[] | string; prepare: string }

suite('#940 - a member on a continuation line, through the five navigation features', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'prog.clw': SOURCE });
        doc = fx.open('prog.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const byPlace = (a: string, b: string) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b);

    /** The five answers with the cursor one character into `word` on `line`. */
    function ask(line: number, word: string): Promise<Answers> {
        const key = `${line}|${word}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const at = SOURCE[line].lastIndexOf(word);
                assert.ok(at >= 0, `no "${word}" on line ${line}`);
                const position = { line, character: at + 1 };
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const hover = await new HoverProvider().provideHover(doc, position);
                const impl = await new ImplementationProvider().provideImplementation(doc, position);
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                let rename: Answers['rename'];
                let prepare = '';
                try {
                    const renamer = new RenameProvider();
                    const range = await renamer.prepareRename(doc, position);
                    prepare = range ? `${range.start.line}:${range.start.character}-${range.end.character}` : 'none';
                    const edit = await renamer.provideRename(doc, position, 'Renamed');
                    const edits: string[] = [];
                    const add = (e: { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }) => {
                        assert.strictEqual(e.range.start.line, e.range.end.line, 'an edit stays on one line');
                        assert.strictEqual(e.newText, 'Renamed');
                        edits.push(`${e.range.start.line}:${e.range.start.character}-${e.range.end.character}`);
                    };
                    for (const list of Object.values(edit?.changes ?? {})) list.forEach(add);
                    for (const change of (edit?.documentChanges ?? []) as any[]) (change.edits ?? []).forEach(add);
                    rename = edits.sort(byPlace);
                } catch (e) {
                    rename = `refused: ${(e as Error).message}`;
                }
                return {
                    f12: definitionLocations(def).map(l => l.line),
                    hover: hover ? hoverLocations(hover).map(l => l.line) : null,
                    impl: definitionLocations(impl).map(l => l.line),
                    refs: (refs ?? []).map(l => `${l.range.start.line}:${l.range.start.character}`).sort(byPlace),
                    rename,
                    prepare,
                };
            })();
            memo.set(key, pending);
        }
        return pending;
    }

    /** [what, the one-line twin's line, the continuation member's line, the member, the declaration's line]. */
    const SHAPES: Array<[string, number, number, string, number]> = [
        ['a variable and a field', 20, 22, 'Total', 7],
        ['a variable and a call', 23, 25, 'Apply', 12],
        ['PARENT and a call', 38, 40, 'Work', 11],
        ['SELF and a field', 47, 49, 'Total', 7],
        ['SELF, a comment after the bar, the member in column 1', 47, 51, 'Total', 7],
        ['SELF, a line holding only the bar in between', 47, 54, 'Total', 7],
        ['SELF, inside an argument list', 47, 56, 'Total', 7],
        ['SELF and a call', 57, 59, 'Apply', 12],
        ['a chain ending on the line above', 60, 62, 'Amount', 9],
        ['a chain over three lines', 60, 65, 'Amount', 9],
        ['a GROUP and its field', 66, 68, 'Size', 44],
    ];

    for (const [what, twinLine, line, member, declaration] of SHAPES) {
        suite(`${what}: line ${line}, "${SOURCE[line].trim()}"`, () => {
            test('Go to Definition goes to the declaration', async () => {
                assert.deepStrictEqual((await ask(twinLine, member)).f12, [declaration], 'the one-line twin');
                assert.deepStrictEqual((await ask(line, member)).f12, [declaration]);
            });

            test('hover shows the card of the one-line twin', async () => {
                const twin = await ask(twinLine, member);
                assert.ok(twin.hover, 'the one-line twin has a card');
                assert.deepStrictEqual((await ask(line, member)).hover, twin.hover);
            });

            test('Go to Implementation answers as on the one-line twin', async () => {
                assert.deepStrictEqual((await ask(line, member)).impl, (await ask(twinLine, member)).impl);
            });

            test('Find All References lists what the one-line twin lists, this line included', async () => {
                const twin = await ask(twinLine, member);
                const here = await ask(line, member);
                const place = `${line}:${SOURCE[line].lastIndexOf(member)}`;
                assert.ok(twin.refs.length > 0, 'the one-line twin has references');
                assert.deepStrictEqual(here.refs, twin.refs);
                assert.ok(here.refs.includes(place),`${place} is listed: ${here.refs.join(' ')}`);
            });

            test('Rename rewrites the name alone, here and from the one-line twin', async () => {
                const twin = await ask(twinLine, member);
                const here = await ask(line, member);
                const from = SOURCE[line].lastIndexOf(member);
                const edit = `${line}:${from}-${from + member.length}`;
                assert.strictEqual(here.prepare, edit, 'the range offered for the new name');
                assert.ok(Array.isArray(twin.rename), `the one-line twin renames: ${twin.rename}`);
                assert.deepStrictEqual(here.rename, twin.rename);
                assert.ok((here.rename as string[]).includes(edit), `${edit} is rewritten: ${here.rename}`);
                assert.deepStrictEqual((here.rename as string[]).filter(e => e.startsWith(`${line}:`)), [edit], 'one edit on the member line');
            });
        });
    }

    // Started on a call through an interface reference, Find All References and Rename answer
    // for the declaration alone, on one line as well (#950, item 6). Until that is fixed the
    // continuation line can only be held to its twin; the search from the declaration, below,
    // is what lists it.
    test('a call through an interface reference answers as its one-line twin does (the one-line gap is #950, item 6)', async () => {
        const twin = await ask(26, 'Start');
        const here = await ask(28, 'Start');
        assert.deepStrictEqual(twin.f12, [4], 'Go to Definition, the one-line twin');
        assert.deepStrictEqual(here.f12, [4], 'Go to Definition');
        assert.ok(twin.hover, 'the one-line twin has a card');
        assert.deepStrictEqual(here.hover, twin.hover, 'hover');
        assert.deepStrictEqual(here.impl, twin.impl, 'Go to Implementation');
        assert.deepStrictEqual(here.refs, twin.refs, 'Find All References');
        assert.deepStrictEqual(here.rename, twin.rename, 'Rename');
        assert.strictEqual(here.prepare, '28:5-10', 'the range offered for the new name');
    });

    test('a number after a continuation is no member: `1 + |` and `.5` on the next line', async () => {
        assert.strictEqual(isContinuedMemberDot(n => SOURCE[n], 72, 4), false, 'the dot of .5 opens no member access');
        const digit = await ask(72, '5');
        assert.deepStrictEqual(digit.f12, [], 'Go to Definition');
        assert.strictEqual(digit.hover, null, 'hover');
        assert.deepStrictEqual(digit.impl, [], 'Go to Implementation');
        assert.deepStrictEqual(digit.refs, [], 'Find All References');
        assert.ok(!Array.isArray(digit.rename) || digit.rename.length === 0, `Rename rewrites nothing: ${digit.rename}`);
    });

    test('the receiver in the middle of a chain over three lines goes to its declaration', async () => {
        const inner = await ask(64, 'Inner');
        assert.deepStrictEqual(inner.f12, [8]);
        assert.ok(inner.hover, 'a card');
    });

    test('from its declaration, a field lists every use and Rename rewrites each name', async () => {
        const total = await ask(7, 'Total');
        const uses = ['7:0', '20:6', '22:5', '47:7', '49:5', '51:1', '54:5', '56:5', '70:9'];
        assert.deepStrictEqual(total.refs, uses);
        assert.deepStrictEqual(total.rename, uses.map(u => `${u}-${Number(u.split(':')[1]) + 'Total'.length}`));
    });

    test('from its declaration, a method lists every call and Rename rewrites each name', async () => {
        const apply = await ask(12, 'Apply');
        const uses = ['12:0', '23:6', '25:5', '33:6', '55:7', '57:7', '59:5'];
        assert.deepStrictEqual(apply.refs, uses);
        assert.deepStrictEqual(apply.rename, uses.map(u => `${u}-${Number(u.split(':')[1]) + 'Apply'.length}`));
    });

    test('from its declaration, a method of an interface lists the call on a continuation line and Rename rewrites its name', async () => {
        const start = await ask(4, 'Start');
        const uses = ['4:0', '26:6', '28:5', '30:12'];
        assert.deepStrictEqual(start.refs, uses);
        assert.deepStrictEqual(start.rename, uses.map(u => `${u}-${Number(u.split(':')[1]) + 'Start'.length}`));
    });

    test('from its declaration, a field of a GROUP in the class lists the chains that end on a continuation line', async () => {
        assert.deepStrictEqual((await ask(9, 'Amount')).refs, ['9:0', '60:13', '62:5', '65:5']);
    });

    test('from its declaration, a field of a local GROUP lists the access on a continuation line', async () => {
        assert.deepStrictEqual((await ask(44, 'Size')).refs, ['44:0', '66:6', '68:5']);
    });
});

/**
 * Receivers of other kinds, each beside its one-line twin: a reference variable, a field of a
 * prefixed GROUP written with its prefix, a nested GROUP reached by a dotted name, a procedure
 * parameter. Built as it stands on Clarion 10 (10.0.12567) and the Clarion 12 beta (12.0.14204).
 * A call's result has no members in Clarion (`GetThing().Total` is refused by both, on one line
 * too), so there is no such receiver. Lines 29-31 reach `Size` through `REC:Grp` (#955); `Size`
 * is also a built-in, and its references are asserted last (#963).
 */
const KINDS = [
    '  PROGRAM',                        // 0
    'Thing    CLASS,TYPE',              // 1
    'Total      LONG',                  // 2
    'Work       PROCEDURE()',           // 3
    '         END',                     // 4
    '  MAP',                            // 5
    '    UseIt(Thing pThing)',          // 6
    '  END',                            // 7
    'Obj      Thing',                   // 8
    'ObjRef   &Thing',                  // 9
    'Rec      GROUP,PRE(REC)',          // 10
    'Item       &Thing',                // 11
    'Grp        GROUP',                 // 12
    'Size         LONG',                // 13
    '           END',                   // 14
    '         END',                     // 15
    '  CODE',                           // 16
    '  ObjRef &= Obj',                  // 17
    '  REC:Item &= Obj',                // 18
    '  UseIt(Obj)',                     // 19
    '  Obj.Total = 1',                  // 20
    '  Obj |',                          // 21
    '    .Total = 2',                   // 22
    '  ObjRef.Total = 1',               // 23
    '  ObjRef |',                       // 24
    '    .Total = 2',                   // 25
    '  REC:Item.Total = 1',             // 26
    '  REC:Item |',                     // 27
    '    .Total = 2',                   // 28
    '  REC:Grp.Size = 1',               // 29
    '  REC:Grp |',                      // 30
    '    .Size = 2',                    // 31
    '  Rec.Grp.Size = 1',               // 32
    '  Rec.Grp |',                      // 33
    '    .Size = 2',                    // 34
    '',                                 // 35
    'UseIt PROCEDURE(Thing pThing)',    // 36
    '  CODE',                           // 37
    '  pThing.Total = 1',               // 38
    '  pThing |',                       // 39
    '    .Total = 2',                   // 40
    '',                                 // 41
    'Thing.Work PROCEDURE()',           // 42
    '  CODE',                           // 43
];

suite('#940 - receivers of other kinds before the continuation', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'kinds.clw': KINDS });
        doc = fx.open('kinds.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const at = (line: number, word: string) => ({ line, character: KINDS[line].lastIndexOf(word) + 1 });
    const refsAt = async (line: number, word: string) =>
        ((await new ReferencesProvider().provideReferences(doc, at(line, word), { includeDeclaration: true })) ?? [])
            .map(l => `${l.range.start.line}:${l.range.start.character}`).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const f12At = async (line: number, word: string) =>
        definitionLocations(await new DefinitionProvider().provideDefinition(doc, at(line, word))).map(l => l.line);
    const hoverAt = async (line: number, word: string) => {
        const hover = await new HoverProvider().provideHover(doc, at(line, word));
        return hover ? hoverLocations(hover).map(l => l.line) : null;
    };

    const USES = ['2:0', '20:6', '22:5', '23:9', '25:5', '26:11', '28:5', '38:9', '40:5'];

    test('from its declaration, the field lists the access through each kind of receiver, on one line and on two', async () => {
        assert.deepStrictEqual(await refsAt(2, 'Total'), USES);
    });

    for (const [what, line] of [['a class instance', 22], ['a reference variable', 25], ['a reference in a prefixed GROUP', 28], ['a procedure parameter', 40]] as Array<[string, number]>) {
        test(`${what}: the member on line ${line} goes to its declaration, has a card and lists every use`, async () => {
            assert.deepStrictEqual(await f12At(line, 'Total'), [2], 'Go to Definition');
            assert.deepStrictEqual(await hoverAt(line, 'Total'), [2], 'hover');
            assert.deepStrictEqual(await refsAt(line, 'Total'), USES, 'Find All References');
        });
    }

    test('a nested GROUP reached by a dotted name: its field goes where the one-line twin goes', async () => {
        assert.deepStrictEqual(await f12At(32, 'Size'), [13], 'Go to Definition, the one-line twin');
        assert.deepStrictEqual(await f12At(34, 'Size'), [13], 'Go to Definition');
        assert.deepStrictEqual(await hoverAt(34, 'Size'), await hoverAt(32, 'Size'), 'hover');
    });

    test('a nested GROUP reached by the prefix (#955): its field goes to its declaration, on one line and on two', async () => {
        for (const line of [29, 31]) {
            assert.deepStrictEqual(await f12At(line, 'Size'), [13], `Go to Definition, line ${line}`);
            assert.deepStrictEqual(await hoverAt(line, 'Size'), [13], `hover, line ${line}`);
        }
    });

    test('#963 the field named like a built-in lists every use, from its declaration and from each form', async () => {
        const uses = ['13:0', '29:10', '31:5', '32:10', '34:5'];
        for (const line of [13, 29, 31, 32, 34]) {
            assert.deepStrictEqual(await refsAt(line, 'Size'), uses, `Find All References, line ${line}`);
        }
    });
});

/** Not Clarion: both compilers refuse lines 12-14 and 15-17, and 22-23 and 25-26. Lines 18-20 build. */
const BROKEN = [
    '  PROGRAM',                 // 0
    '  MAP',                     // 1
    '  END',                     // 2
    'Thing    CLASS,TYPE',       // 3
    'Total      LONG',           // 4
    'Work       PROCEDURE()',    // 5
    '         END',              // 6
    '  CODE',                    // 7
    '',                          // 8
    'Thing.Work PROCEDURE()',    // 9
    '  CODE',                    // 10
    '  SELF.Total = 1',          // 11
    '  SELF |',                  // 12
    '',                          // 13  an empty line ends the statement
    '    .Total = 2',            // 14
    '  SELF |',                  // 15
    '      ',                    // 16  and so does a line of spaces
    '    .Total = 3',            // 17
    '  SELF |',                  // 18
    '    |',                     // 19  a line holding only the continuation does not
    '    .Total = 4',            // 20
    '  x# = 1',                  // 21
    '    .Total |',              // 22  a dot that opens a line nothing continues into
    '    .Total = 5',            // 23  so this member has no receiver either
    '  x# = 2',                  // 24
    '    |',                     // 25  a line holding only the continuation, under a finished statement
    '    .Total = 6',            // 26  so nothing is continued into this line
];

suite('#940 - an empty line between the receiver and the member ends the statement', () => {
    let fx: ReferencesFixture;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture({ 'broken.clw': BROKEN });
        doc = fx.open('broken.clw');
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const refsAt = async (line: number) => {
        const position = { line, character: BROKEN[line].lastIndexOf('Total') + 1 };
        const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
        return (refs ?? []).map(l => `${l.range.start.line}:${l.range.start.character}`).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    };

    test('the tokenizer marks the member after a line holding only the bar, and no other', () => {
        const marked = new ClarionTokenizer(BROKEN.join('\r\n')).tokenize().filter(flagged).map(t => `${t.line}:${t.start} ${t.value}`);
        assert.deepStrictEqual(marked, ['20:5 Total']);
    });

    test('from its declaration, the field lists neither member after an empty line', async () => {
        assert.deepStrictEqual(await refsAt(4), ['4:0', '11:7', '20:5']);
    });

    test('a member under a line that opens with a dot and continues nothing has no receiver', () => {
        assert.strictEqual(isContinuedMemberDot(n => BROKEN[n], 22, 4), false, 'line 22');
        assert.strictEqual(isContinuedMemberDot(n => BROKEN[n], 23, 4), false, 'line 23');
    });

    test('a member under a line holding only the bar, itself under a finished statement, has no receiver', () => {
        assert.strictEqual(isContinuedMemberDot(n => BROKEN[n], 26, 4), false);
    });

    test('a sparse read marks no member after an empty line either', () => {
        // `SELF` is on the receiver lines and on no line that starts with a dot.
        const plan = planSparseLines(BROKEN, 'SELF');
        assert.strictEqual(plan.unsafe, undefined, 'the plan asks for no full read');
        const marked = new ClarionTokenizer(BROKEN.join('\r\n'), 2, false, false, plan).tokenize().filter(flagged).map(t => `${t.line}:${t.start} ${t.value}`);
        assert.deepStrictEqual(marked, ['20:5 Total'].filter(m => plan.keep[parseInt(m, 10)] === 1));
    });

    for (const line of [14, 17, 22, 23, 26]) {
        test(`line ${line}: no feature reads the member as SELF's`, async () => {
            const position = { line, character: BROKEN[line].lastIndexOf('Total') + 1 };
            assert.deepStrictEqual(definitionLocations(await new DefinitionProvider().provideDefinition(doc, position)).map(l => l.line), [], 'Go to Definition');
            assert.strictEqual(await new HoverProvider().provideHover(doc, position), null, 'hover');
            assert.deepStrictEqual(definitionLocations(await new ImplementationProvider().provideImplementation(doc, position)).map(l => l.line), [], 'Go to Implementation');
            assert.deepStrictEqual(await refsAt(line), [], 'Find All References');
        });
    }
});
