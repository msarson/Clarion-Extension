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
import {
    classifyAgreement, hoverLocations, definitionLocations, classifyImplementation, normaliseFile
} from './support/hoverDefinitionAgreement';

const LINES = [
    '  PROGRAM',                                        // 0
    '  MAP',                                            // 1
    'DoThing   PROCEDURE(LONG pValue)',                 // 2
    'Fn:Colon  PROCEDURE(LONG pValue)',                 // 3
    '  END',                                            // 4
    'MaxItems  EQUATE(10)',                             // 5
    'GlobCount LONG',                                   // 6
    'Grp       GROUP,PRE(GRP)',                         // 7
    'Name        STRING(20)',                           // 8
    '          END',                                    // 9
    'Base      CLASS,TYPE',                             // 10
    'Size        LONG',                                 // 11
    'Work        PROCEDURE(LONG n)',                    // 12
    '          END',                                    // 13
    'Thing     CLASS(Base),TYPE',                       // 14
    'Label       STRING(10)',                           // 15
    'Work        PROCEDURE(LONG n),DERIVED',            // 16
    'Show        PROCEDURE',                            // 17
    '          END',                                    // 18
    'Obj       Thing',                                  // 19
    'Ref       &Thing',                                 // 20
    '  CODE',                                           // 21
    '  GlobCount = MaxItems',                           // 22
    '  Grp.Name = \'x\'',                               // 23
    '  GRP:Name = \'y\'',                               // 24
    '  DoThing(GlobCount)',                             // 25
    '  Obj.Show()',                                     // 26
    '  Obj.Label = \'z\'',                              // 27
    '  Ref &= Obj',                                     // 28
    '',                                                 // 29
    'DoThing   PROCEDURE(LONG pValue)',                 // 30
    'Local       LONG',                                 // 31
    '  CODE',                                           // 32
    '  Local = pValue',                                 // 33
    '  DO Tidy',                                        // 34
    'Tidy      ROUTINE',                                // 35
    '  Local = 0',                                      // 36
    '',                                                 // 37
    'Thing.Show PROCEDURE',                             // 38
    '  CODE',                                           // 39
    '  SELF.Label = \'a\'',                             // 40
    '  SELF.Work(1)',                                   // 41
    '  SELF.Size = 2',                                  // 42
    '  PARENT.Work(3)',                                 // 43
    '  x# = SELF',                                      // 44
    '',                                                 // 45
    'Thing.Work PROCEDURE(LONG n)',                     // 46
    '  CODE',                                           // 47
    '  PARENT.Work(n)',                                 // 48
    '',                                                 // 49
    'Base.Work  PROCEDURE(LONG n)',                     // 50
    '  CODE',                                           // 51
    '  Fn:Colon(n)',                                    // 52
    '',                                                 // 53
    'Fn:Colon  PROCEDURE(LONG pValue)',                 // 54
    '  CODE',                                           // 55
    '  Solo(1)',                                        // 56
    '  So:Lo(1)',                                       // 57
    '',                                                 // 58
    'Solo      PROCEDURE(LONG pValue)',                 // 59  a body nothing prototypes
    '  CODE',                                           // 60
    'So:Lo     PROCEDURE(LONG pValue)',                 // 61
    '  CODE',                                           // 62
    '  Tail:',                                          // 63  a bare call to a name ending in a colon
    '',                                                 // 64
    'Tail:     PROCEDURE()',                            // 65
    '  CODE',                                           // 66
];
const SOURCE = LINES.join('\r\n');

/** [description, line, word, occurrence on the line (0 = first)] */
const CASES: Array<[string, number, string, number?]> = [
    ['global variable',                     22, 'GlobCount'],
    ['equate',                              22, 'MaxItems'],
    ['GROUP field via dot',                 23, 'Name'],
    ['GROUP field via prefix',              24, 'GRP:Name'],
    ['MAP procedure call',                  25, 'DoThing'],
    ['typed variable',                      26, 'Obj'],
    ['typed variable method',               26, 'Show'],
    ['typed variable property',             27, 'Label'],
    ['reference variable',                  28, 'Ref'],
    ['procedure local',                     33, 'Local'],
    ['procedure parameter',                 33, 'pValue'],
    ['routine',                             34, 'Tidy'],
    ['local from inside a routine',         36, 'Local'],
    ['SELF property',                       40, 'Label'],
    ['SELF method',                         41, 'Work'],
    ['SELF inherited property',             42, 'Size'],
    ['PARENT method',                       43, 'Work'],
    ['bare SELF',                           44, 'SELF'],
    ['class type name',                     19, 'Thing'],
    ['MAP procedure call, colon in the name (#922)', 52, 'Fn:Colon'],
    ['procedure with a body and no prototype (#929)', 56, 'Solo'],
    ['procedure with a body and no prototype, colon in the name (#929)', 57, 'So:Lo'],
    ['bare statement call to a name ending in a colon (#929)', 63, 'Tail:'],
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
