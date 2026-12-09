/**
 * #609 phase 1 - hover and Go to Definition must agree about the same word.
 *
 * The two resolve a word through separate pipelines, and a fix to one has repeatedly not
 * reached the other (#607 fixed a scan both used; #131/#182 had to be ported by hand to
 * "stay symmetric"). This pins, for one position of each common kind, that the location
 * the hover links to is where F12 goes. A case added here that disagrees is a bug in one
 * of the two pipelines, not in the test.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { setServerInitialized } from '../serverState';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';
import {
    classifyAgreement, hoverLocations, definitionLocations, classifyImplementation, normaliseFile
} from './support/hoverDefinitionAgreement';

const LINES = [
    '  PROGRAM',                                        // 0
    '  MAP',                                            // 1
    'DoThing   PROCEDURE(LONG pValue)',                 // 2
    'Fn:Colon  PROCEDURE(LONG pValue)',                 // 3
    'Pick      PROCEDURE(*LONG pValue)',                // 4
    'Pick      PROCEDURE(*STRING pText)',               // 5
    '  END',                                            // 6
    'MaxItems  EQUATE(10)',                             // 7
    'GlobCount LONG',                                   // 8
    'GlobText  STRING(20)',                             // 9
    'Grp       GROUP,PRE(GRP)',                         // 10
    'Name        STRING(20)',                           // 11
    '          END',                                    // 12
    'Base      CLASS,TYPE',                             // 13
    'Size        LONG',                                 // 14
    'Work        PROCEDURE(LONG n)',                    // 15
    '          END',                                    // 16
    'Thing     CLASS(Base),TYPE',                       // 17
    'Label       STRING(10)',                           // 18
    'Work        PROCEDURE(LONG n),DERIVED',            // 19
    'Show        PROCEDURE',                            // 20
    '          END',                                    // 21
    'Obj       Thing',                                  // 22
    'Ref       &Thing',                                 // 23
    '  CODE',                                           // 24
    '  GlobCount = MaxItems',                           // 25
    '  Grp.Name = \'x\'',                               // 26
    '  GRP:Name = \'y\'',                               // 27
    '  DoThing(GlobCount)',                             // 28
    '  Obj.Show()',                                     // 29
    '  Obj.Label = \'z\'',                              // 30
    '  Ref &= Obj',                                     // 31
    '  Pick(GlobCount)',                                // 32
    '  Pick(GlobText)',                                 // 33
    '',                                                 // 34
    'DoThing   PROCEDURE(LONG pValue)',                 // 35
    'Local       LONG',                                 // 36
    '  CODE',                                           // 37
    '  Local = pValue',                                 // 38
    '  DO Tidy',                                        // 39
    'Tidy      ROUTINE',                                // 40
    '  Local = 0',                                      // 41
    '',                                                 // 42
    'Thing.Show PROCEDURE',                             // 43
    '  CODE',                                           // 44
    '  SELF.Label = \'a\'',                             // 45
    '  SELF.Work(1)',                                   // 46
    '  SELF.Size = 2',                                  // 47
    '  PARENT.Work(3)',                                 // 48
    '  x# = SELF',                                      // 49
    '',                                                 // 50
    'Thing.Work PROCEDURE(LONG n)',                     // 51
    '  CODE',                                           // 52
    '  PARENT.Work(n)',                                 // 53
    '',                                                 // 54
    'Base.Work  PROCEDURE(LONG n)',                     // 55
    '  CODE',                                           // 56
    '  Fn:Colon(n)',                                    // 57
    '',                                                 // 58
    'Fn:Colon  PROCEDURE(LONG pValue)',                 // 59
    '  CODE',                                           // 60
    '  Solo(1)',                                        // 61
    '  So:Lo(1)',                                       // 62
    '',                                                 // 63
    'Solo      PROCEDURE(LONG pValue)',                 // 64  a body nothing prototypes
    '  CODE',                                           // 65
    'So:Lo     PROCEDURE(LONG pValue)',                 // 66
    '  CODE',                                           // 67
    '  Tail:',                                          // 68  a bare call to a name ending in a colon
    '',                                                 // 69
    'Tail:     PROCEDURE()',                            // 70
    '  CODE',                                           // 71
    '',                                                 // 72
    'Pick      PROCEDURE(*LONG pValue)',                // 73
    '  CODE',                                           // 74
    'Pick      PROCEDURE(*STRING pText)',               // 75
    'Rec       GROUP,PRE(REC)',                         // 76
    'Item        &Thing',                               // 77
    'Inner       GROUP',                                // 78
    'Hits          LONG',                               // 79
    '            END',                                  // 80
    '          END',                                    // 81
    '  CODE',                                           // 82
    '  REC:Item &= Obj',                                // 83
    '  REC:Item.Label = \'b\'',                         // 84
    '  REC:Inner.Hits = 1',                             // 85
];
const SOURCE = LINES.join('\r\n');

/** [description, line, word, occurrence on the line (0 = first)] */
const CASES: Array<[string, number, string, number?]> = [
    ['global variable',                     25, 'GlobCount'],
    ['equate',                              25, 'MaxItems'],
    ['GROUP field via dot',                 26, 'Name'],
    ['GROUP field via prefix',              27, 'GRP:Name'],
    ['MAP procedure call',                  28, 'DoThing'],
    ['typed variable',                      29, 'Obj'],
    ['typed variable method',               29, 'Show'],
    ['typed variable property',             30, 'Label'],
    ['reference variable',                  31, 'Ref'],
    ['procedure local',                     38, 'Local'],
    ['procedure parameter',                 38, 'pValue'],
    ['routine',                             39, 'Tidy'],
    ['local from inside a routine',         41, 'Local'],
    ['SELF property',                       45, 'Label'],
    ['SELF method',                         46, 'Work'],
    ['SELF inherited property',             47, 'Size'],
    ['PARENT method',                       48, 'Work'],
    ['bare SELF',                           49, 'SELF'],
    ['class type name',                     22, 'Thing'],
    ['MAP procedure call, colon in the name (#922)', 57, 'Fn:Colon'],
    ['procedure with a body and no prototype (#929)', 61, 'Solo'],
    ['procedure with a body and no prototype, colon in the name (#929)', 62, 'So:Lo'],
    ['bare statement call to a name ending in a colon (#929)', 68, 'Tail:'],
    ['overloaded MAP procedure, a LONG variable picks the *LONG prototype (#948)', 32, 'Pick'],
    ['overloaded MAP procedure, a STRING variable picks the *STRING prototype (#948)', 33, 'Pick'],
    ['member of a reference field of a prefixed GROUP, reached by the prefix (#955)', 84, 'Label'],
    ['field of a GROUP nested in a prefixed GROUP, reached by the prefix (#955)', 85, 'Hits'],
];

/**
 * Known disagreements, each with its issue and the verdict it gives today. The test pins that
 * verdict, so a fix that makes the case agree fails here with a reminder to drop the entry.
 */
const KNOWN: Record<string, { issue: number; verdict: string }> = {
};

suite('Hover and F12 agree on the same word (#609)', () => {
    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/test609/Agree.clw', 'clarion', 1, SOURCE);
    });

    for (const [name, line, word, nth] of CASES) {
        test(name, async () => {
            let col = -1;
            for (let i = 0; i <= (nth ?? 0); i++) col = LINES[line].indexOf(word, col + 1);
            assert.ok(col >= 0, `fixture: "${word}" not on line ${line}`);
            const position = { line, character: col + 1 };
            const hover = await new HoverProvider().provideHover(doc, position);
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            const verdict = classifyAgreement(hover, def);
            const show = (l: { file: string; line: number }[]) => l.map(x => `${x.file.split('/').pop()}:${x.line}`).join(', ') || '-';
            const detail = `${name} (${word} @${line}): ${verdict}; hover -> ${show(hoverLocations(hover))}; F12 -> ${show(definitionLocations(def))}`;
            const known = KNOWN[name];
            if (known) {
                assert.notStrictEqual(verdict, 'agree', `${detail} - #${known.issue} now agrees: remove it from KNOWN`);
                assert.strictEqual(verdict, known.verdict, `${detail} - known #${known.issue} changed shape`);
            } else {
                assert.strictEqual(verdict, 'agree', detail);
            }
        });
    }
});

/**
 * #636 - Go to Implementation must be consistent with Go to Definition on the same word: to the
 * body when F12 names a procedure, method or routine, and nowhere else otherwise. Same fixture
 * and positions as above; the rule is classifyImplementation's.
 *
 * `declaration` (Ctrl+F12 returns F12's own target for a dotted data member) is the provider's
 * deliberate fallback, accepted here; the fixture has a body for every callable, so `no-body`
 * is a failure.
 */
const IMPLEMENTATION_OK = ['agree', 'declaration'];

/** Known inconsistencies, pinned by the verdict they give today, as KNOWN above. */
const KNOWN_IMPLEMENTATION: Record<string, { issue: number; verdict: string }> = {
};

suite('Go to Implementation agrees with F12 on the same word (#636)', () => {
    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/test609/Agree.clw', 'clarion', 1, SOURCE);
    });

    for (const [name, line, word, nth] of CASES) {
        test(name, async () => {
            let col = -1;
            for (let i = 0; i <= (nth ?? 0); i++) col = LINES[line].indexOf(word, col + 1);
            const position = { line, character: col + 1 };
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            const impl = await new ImplementationProvider().provideImplementation(doc, position);
            const verdict = classifyImplementation(word, def, impl,
                file => file === normaliseFile(doc.uri) ? LINES : undefined);
            const show = (l: { line: number }[]) => l.map(x => x.line).join(', ') || '-';
            const detail = `${name} (${word} @${line}): ${verdict}; F12 -> ${show(definitionLocations(def))}; ` +
                `Ctrl+F12 -> ${show(definitionLocations(impl))}`;
            const known = KNOWN_IMPLEMENTATION[name];
            if (known) {
                assert.ok(!IMPLEMENTATION_OK.includes(verdict), `${detail} - #${known.issue} now agrees: remove it from KNOWN_IMPLEMENTATION`);
                assert.strictEqual(verdict, known.verdict, `${detail} - known #${known.issue} changed shape`);
            } else {
                assert.ok(IMPLEMENTATION_OK.includes(verdict), detail);
            }
        });
    }
});

/**
 * #952 - the same two checks for a call in a MEMBER module to a procedure the PROGRAM's MAP
 * declares, which the one-file fixture above cannot hold. The lookup of the parent's MAP is a
 * pipeline of its own, F12's and Ctrl+F12's, while hover reaches the parent through the MAP
 * include walk.
 */
const MEMBER_SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('user.clw')",
        'Zed     PROCEDURE(*LONG pValue),LONG',
        'Zed     PROCEDURE(*STRING pText),LONG',
        'Zed     PROCEDURE(),LONG',
        'User    PROCEDURE',
        '    END',
        '  END',
        '  CODE',
        '  User()',
    ],
    'user.clw': [
        "  MEMBER('prog.clw')",
        'User    PROCEDURE',
        'M      LONG',
        '  CODE',
        '  M = Zed(Mystery)',
        'Zed     PROCEDURE(*LONG theValue)',
        '  CODE',
        'Zed     PROCEDURE(*STRING theText)',
        '  CODE',
        'Zed     PROCEDURE()',
        '  CODE',
    ],
};

/**
 * #966 - a field of a FILE's RECORD and of a GROUP inside it, named every way the language allows,
 * beside a class member of the same name. Hover and F12 read a FILE's members through different
 * code (the chain resolver had no members for a FILE, and the label search took the class member).
 */
const FILE_LINES = [
    '  PROGRAM',                                           // 0
    '  MAP',                                               // 1
    '  END',                                               // 2
    'Thing    CLASS,TYPE',                                 // 3
    'Street     STRING(20)',                               // 4
    '         END',                                        // 5
    'Obj      Thing',                                      // 6
    "Pers     FILE,DRIVER('TOPSPEED'),PRE(PER),CREATE",    // 7
    'Record     RECORD',                                   // 8
    'Code         LONG',                                   // 9
    'Addr         GROUP',                                  // 10
    'Street         STRING(20)',                           // 11
    '             END',                                    // 12
    '           END',                                      // 13
    '         END',                                        // 14
    '  CODE',                                              // 15
    "  Obj.Street = 'a'",                                  // 16
    "  Pers.Addr.Street = 'b'",                            // 17
    "  Pers.Record.Addr.Street = 'c'",                     // 18
    "  PER:Record.Addr.Street = 'd'",                      // 19
    "  PER:Addr.Street = 'e'",                             // 20
    "  PER:Street = 'f'",                                  // 21
    '  Pers.Record.Code = 1',                              // 22
    '  Pers.Code = 2',                                     // 23
    '  PER:Code = 3',                                      // 24
    '  PER:Record.Code = 4',                               // 25
];

/** [description, line, word] - the cursor on the last `word` of the line */
const FILE_CASES: Array<[string, number, string]> = [
    ['class member beside a same-named FILE field (#966)', 16, 'Street'],
    ['field of a GROUP in a FILE record, through the FILE label (#966)', 17, 'Street'],
    ['field of a GROUP in a FILE record, through the FILE and RECORD labels (#966)', 18, 'Street'],
    ['field of a GROUP in a FILE record, through the prefix and the RECORD label (#966)', 19, 'Street'],
    ['field of a GROUP in a FILE record, through the prefix (#966)', 20, 'Street'],
    ['field of a GROUP in a FILE record, by the prefix alone (#966)', 21, 'Street'],
    ['field of a FILE record, through the FILE and RECORD labels (#966)', 22, 'Code'],
    ['field of a FILE record, through the FILE label (#966)', 23, 'Code'],
    ['field of a FILE record, by the prefix (#966)', 24, 'Code'],
    ['field of a FILE record, through the prefix and the RECORD label (#966)', 25, 'Code'],
];

suite('Hover, F12 and Ctrl+F12 agree on the fields of a FILE (#966)', () => {
    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/test609/AgreeFile.clw', 'clarion', 1, FILE_LINES.join('\r\n'));
    });

    for (const [name, line, word] of FILE_CASES) {
        const position = { line, character: FILE_LINES[line].lastIndexOf(word) + 1 };
        test(`hover and F12: ${name}`, async () => {
            const hover = await new HoverProvider().provideHover(doc, position);
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            const show = (l: { file: string; line: number }[]) => l.map(x => `${x.file.split('/').pop()}:${x.line}`).join(', ') || '-';
            assert.strictEqual(classifyAgreement(hover, def), 'agree',
                `${name}: hover -> ${show(hoverLocations(hover))}; F12 -> ${show(definitionLocations(def))}`);
        });
        test(`F12 and Ctrl+F12: ${name}`, async () => {
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            const impl = await new ImplementationProvider().provideImplementation(doc, position);
            const verdict = classifyImplementation(word, def, impl, file => file === normaliseFile(doc.uri) ? FILE_LINES : undefined);
            assert.ok(IMPLEMENTATION_OK.includes(verdict), `${name}: ${verdict}`);
        });
    }
});

/** [description, file, line, word] */
const MEMBER_CASES: Array<[string, string, number, string]> = [
    ['overloaded MAP procedure called from a MEMBER module, arguments leave the choice open (#952)', 'user.clw', 4, 'Zed'],
];

suite('Hover, F12 and Ctrl+F12 agree from a MEMBER module (#952)', () => {
    let fx: ReferencesFixture;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(MEMBER_SOURCES, { App: ['prog.clw', 'user.clw'] });
    });
    teardown(async () => {
        await fx.dispose();
    });

    for (const [name, file, line, word] of MEMBER_CASES) {
        const position = { line, character: MEMBER_SOURCES[file][line].indexOf(word) + 1 };
        test(`hover and F12: ${name}`, async () => {
            const doc = fx.open(file);
            const hover = await new HoverProvider().provideHover(doc, position);
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            const show = (l: { file: string; line: number }[]) => l.map(x => `${x.file.split('/').pop()}:${x.line}`).join(', ') || '-';
            assert.strictEqual(classifyAgreement(hover, def), 'agree',
                `${name}: hover -> ${show(hoverLocations(hover))}; F12 -> ${show(definitionLocations(def))}`);
        });
        test(`F12 and Ctrl+F12: ${name}`, async () => {
            const doc = fx.open(file);
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            const impl = await new ImplementationProvider().provideImplementation(doc, position);
            const linesOf = (f: string) => Object.keys(MEMBER_SOURCES).find(k => f.endsWith(`/${k}`));
            const verdict = classifyImplementation(word, def, impl, f => {
                const key = linesOf(f);
                return key ? MEMBER_SOURCES[key] : undefined;
            });
            assert.ok(IMPLEMENTATION_OK.includes(verdict), `${name}: ${verdict}`);
        });
    }
});
