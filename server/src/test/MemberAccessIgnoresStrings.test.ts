/**
 * A member's access level comes from PRIVATE / PROTECTED in its attribute list, the
 * comma-separated parts after the type, and nowhere else on the line.
 *
 * detectMemberAccess searched the first line of the declaration, minus a trailing comment, for
 * the words PRIVATE and PROTECTED anywhere. So:
 *
 *  - a field such as `Hidden LONG,NAME('hidden|private')` (a serializer option in the external
 *    name, e.g. jFiles' "do not export" flag) read as a PRIVATE member: dot completion from
 *    outside the structure hid it, while hover and Go to Definition on the same access worked;
 *  - a member or a parameter named Private (`SetMode PROCEDURE(BYTE Private)`) read as PRIVATE;
 *  - the comment strip cut the line at a `!` inside a string, missing an attribute after it;
 *  - PRIVATE on a `|` continuation line was never seen.
 *
 * Compiler facts behind the expectations (Clarion 11.1): PRIVATE on a member of a CLASS, also on
 * a field of a GROUP declared inside the CLASS, gives "Invalid use of PRIVATE data" when used by
 * name from another module; on a field of a QUEUE type it is ignored with the warning "Mis-use of
 * the PRIVATE attribute, ignored".
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CompletionProvider } from '../providers/CompletionProvider';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { detectMemberAccess, scanClassBodyForAllMembers } from '../utils/ClassMemberScan';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

suite('Member access is read from the attribute list', () => {

    suite('detectMemberAccess', () => {
        test('a NAME() string containing private or protected is no attribute', () => {
            assert.strictEqual(detectMemberAccess("Hidden     LONG,NAME('hidden|private')"), 'public');
            assert.strictEqual(detectMemberAccess("Kept       LONG,NAME('kept|protected')"), 'public');
            assert.strictEqual(detectMemberAccess("Quoted     STRING(10),NAME('it''s|private')"), 'public');
            assert.strictEqual(detectMemberAccess("Listed     STRING(20),NAME('n,private,x')"), 'public');
            assert.strictEqual(detectMemberAccess("Hidden     LONG,NAME('hidden|private') ! not exported"), 'public');
        });

        test('the attribute after a string is still read', () => {
            assert.strictEqual(detectMemberAccess("Secret     LONG,NAME('secret'),PRIVATE"), 'private');
            assert.strictEqual(detectMemberAccess("Guarded    LONG,NAME('guarded'),PROTECTED"), 'protected');
            assert.strictEqual(detectMemberAccess("Quote      STRING(1),NAME(''''),PRIVATE"), 'private');
        });

        test('a ! inside a string does not hide the attribute after it', () => {
            assert.strictEqual(detectMemberAccess("Bang       STRING(5),NAME('a!b'),PRIVATE"), 'private');
        });

        test('a comment still names no access level', () => {
            assert.strictEqual(detectMemberAccess("Plain      LONG ! keep this PRIVATE"), 'public');
            assert.strictEqual(detectMemberAccess("Plain      LONG,NAME('a!b') ! PRIVATE note"), 'public');
        });

        test('a label, a type argument or a parameter named Private is no attribute', () => {
            assert.strictEqual(detectMemberAccess('Private    LONG'), 'public');
            assert.strictEqual(detectMemberAccess('Protected  BYTE'), 'public');
            assert.strictEqual(detectMemberAccess('Copy       LIKE(Private)'), 'public');
            assert.strictEqual(detectMemberAccess('SetMode    PROCEDURE(BYTE Private)'), 'public');
            assert.strictEqual(detectMemberAccess('Init       PROCEDURE(LONG Protected=0),VIRTUAL'), 'public');
            assert.strictEqual(detectMemberAccess('SetMode    PROCEDURE(BYTE Private),PRIVATE'), 'private');
        });

        test('the existing attribute forms are unchanged', () => {
            assert.strictEqual(detectMemberAccess('Run        PROCEDURE(),PROTECTED'), 'protected');
            assert.strictEqual(detectMemberAccess('Run        PROCEDURE,PRIVATE'), 'private');
            assert.strictEqual(detectMemberAccess('Run        PROCEDURE(LONG x),LONG,VIRTUAL,PRIVATE'), 'private');
            assert.strictEqual(detectMemberAccess('  Count      LONG,PRIVATE'), 'private');
            assert.strictEqual(detectMemberAccess('Count      LONG'), 'public');
        });
    });

    suite('a declaration continued with |', () => {
        const CLASS_TEXT = [
            'Holder      CLASS,TYPE',
            "Secret        LONG,NAME('secret'), |",
            '              PRIVATE',
            'Load          PROCEDURE(LONG pFirst, |',
            '                        LONG pSecond),PROTECTED',
            'Open          LONG',
            '            END',
        ].join('\r\n');

        test('the file scan reads the attribute from the continuation line', () => {
            const members = scanClassBodyForAllMembers('holder.inc', 'Holder', 'CLASS', CLASS_TEXT);
            const access = Object.fromEntries(members.map(m => [m.name.toUpperCase(), m.access]));
            assert.deepStrictEqual(access, { SECRET: 'private', LOAD: 'protected', OPEN: 'public' });
        });
    });

    suite('dot completion', () => {
        const INC = [
            'ItemQType   QUEUE,TYPE',                                   // 0
            "Code          LONG,NAME('code')",                          // 1
            "Hidden        LONG,NAME('hidden|private')",                // 2
            "Note          STRING(20),NAME('note|boolean|private')",    // 3
            "Label         STRING(20),NAME('label')",                   // 4
            '            END',                                          // 5
            'Holder      CLASS,TYPE',                                   // 6
            'Items         &ItemQType',                                 // 7
            'Load          PROCEDURE()',                                // 8
            'SetMode       PROCEDURE(BYTE Private)',                    // 9
            "Secret        LONG,NAME('secret'), |",                     // 10
            '              PRIVATE',                                    // 11
            '            END',                                          // 12
        ];
        const CLW = [
            '  PROGRAM',                                                // 0
            '  MAP',                                                    // 1
            '  END',                                                    // 2
            "  INCLUDE('types.inc'),ONCE",                              // 3
            'H           Holder',                                       // 4
            '  CODE',                                                   // 5
            '  H.',                                                     // 6
            'Holder.Load PROCEDURE()',                                  // 7
            '  CODE',                                                   // 8
            '  SELF.Items.',                                            // 9
            'Holder.SetMode PROCEDURE(BYTE Private)',                   // 10
            '  CODE',                                                   // 11
        ];

        let fx: DiskSolution;
        let doc: TextDocument;

        suiteSetup(() => {
            setServerInitialized(true);
            fx = createDiskSolution({ 'types.inc': INC, 'prog.clw': CLW });
            doc = fx.open('prog.clw');
            TokenCache.getInstance().getTokens(doc);
        });
        suiteTeardown(() => fx.dispose());

        async function namesAt(line: number): Promise<string[]> {
            const items = await new CompletionProvider().onCompletion({
                textDocument: { uri: doc.uri },
                position: { line, character: CLW[line].length },
                context: { triggerKind: 2, triggerCharacter: '.' },
            } as never, doc);
            return [...new Set(items.map(i => String(i.label).split(/[\s(]/)[0].toUpperCase()))].sort();
        }

        test('a QUEUE type offers the fields whose NAME() carries |private', async function () {
            this.timeout(10000);
            assert.deepStrictEqual(await namesAt(9), ['CODE', 'HIDDEN', 'LABEL', 'NOTE']);
        });

        test('outside the class: a parameter named Private hides nothing, a continued PRIVATE does', async function () {
            this.timeout(10000);
            assert.deepStrictEqual(await namesAt(6), ['ITEMS', 'LOAD', 'SETMODE']);
        });
    });
});
