/**
 * One reader for the attributes of a member or prototype declaration (readMemberAttributes),
 * behind completion's access filter (detectMemberAccess), the hover header
 * (HoverFormatter.parseMethodModifiers) and the MAP PRIVATE check
 * (ProcedureSignatureUtils.isPrivatePrototype).
 *
 * The three used to read the attribute list each their own way: the hover header and the MAP
 * check split on every comma, strings included, so `NAME('a,private,b')` read as PRIVATE there,
 * and the hover header took a `NAME('Start')` attribute for a method's return type.
 */
import * as assert from 'assert';
import { HoverFormatter } from '../providers/hover/HoverFormatter';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { TokenCache } from '../TokenCache';
import { readMemberAttributes, detectMemberAccess } from '../utils/ClassMemberScan';
import { ProcedureSignatureUtils } from '../utils/ProcedureSignatureUtils';

suite('Member attribute reader shared by completion, hover and the MAP PRIVATE check', () => {

    suite('readMemberAttributes', () => {
        test('the parts after the type, as written, string contents blanked', () => {
            assert.deepStrictEqual(readMemberAttributes('Run        PROCEDURE(LONG x, STRING s),Long,Virtual'), ['Long', 'Virtual']);
            assert.deepStrictEqual(readMemberAttributes('PROCEDURE(),LONG,DERIVED'), ['LONG', 'DERIVED']);
            assert.deepStrictEqual(readMemberAttributes("Count      LONG,NAME('a,b'),PRIVATE ! note, PROTECTED"), ['NAME(     )', 'PRIVATE']);
            assert.deepStrictEqual(readMemberAttributes('Count      LONG'), []);
        });

        test('a trailing line break does not keep the comment in', () => {
            assert.deepStrictEqual(readMemberAttributes('Proc       PROCEDURE() ! was ,PRIVATE\r'), []);
        });
    });

    suite('hover header', () => {
        const formatter = new HoverFormatter(new ScopeAnalyzer(TokenCache.getInstance(), undefined as never));
        function header(name: string, type: string): string {
            const hover = formatter.formatClassMember(name, { type, className: 'SomeClass', line: 0, file: 'test://fixture/none.inc' });
            return (hover.contents as { value: string }).value.split('\n')[0];
        }

        test('a comma inside a NAME() string is no attribute', () => {
            assert.ok(!header('Listed', "STRING(20),NAME('a,private,b')").includes('Private'));
            assert.ok(!header('Hidden', "LONG,NAME('hidden|private')").includes('Private'));
            assert.ok(header('Secret', "LONG,NAME('a,b'),PRIVATE").includes('Private'));
        });

        test('a parameter named Private is no attribute', () => {
            assert.strictEqual(header('SetMode', 'PROCEDURE(BYTE Private)'), '**SetMode** — Class Method · SomeClass');
        });

        test('an attribute with arguments or an attribute keyword is no return type', () => {
            assert.ok(!header('Start', "PROCEDURE(),NAME('Start')").includes('returns'));
            assert.ok(header('Start', "PROCEDURE(),NAME('Start'),LONG").endsWith('returns `LONG`'));
            assert.ok(!header('Native', 'PROCEDURE(),C,RAW').includes('returns'));
            assert.ok(header('Native', 'PROCEDURE(*CSTRING s),LONG,PASCAL,DLL').endsWith('returns `LONG`'));
        });

        test('a parenthesis inside a string does not end the parameter list', () => {
            assert.strictEqual(header('Find', "PROCEDURE(STRING s='a)b'),LONG,PRIVATE"), '**Find** — Private Class Method · SomeClass  returns `LONG`');
        });

        test('a signature that starts with its label', () => {
            assert.ok(header('Run', 'Run        PROCEDURE,LONG').endsWith('returns `LONG`'));
        });

        test('the header agrees with completion, and both read the expected access', () => {
            const expected: [string, string][] = [
                ['PROCEDURE(),PRIVATE', 'private'],
                ['PROCEDURE(LONG Protected=0),VIRTUAL', 'public'],
                ["LONG,NAME('x|protected')", 'public'],
                ["STRING(5),NAME('a!b'),PRIVATE", 'private'],
                ['PROCEDURE(),LONG,PROTECTED,VIRTUAL', 'protected'],
                ["PROCEDURE(STRING s='a)b,PRIVATE'),LONG", 'public'],
                ['LONG ! PRIVATE', 'public'],
            ];
            for (const [type, access] of expected) {
                const h = header('M', type);
                const shown = h.includes('Private') ? 'private' : h.includes('Protected') ? 'protected' : 'public';
                assert.deepStrictEqual({ type, hover: shown, completion: detectMemberAccess(type) }, { type, hover: access, completion: access });
            }
        });
    });

    suite('MAP PRIVATE prototype', () => {
        const isPrivate = (lines: string[]) => ProcedureSignatureUtils.isPrivatePrototype(lines, 0);

        test('PRIVATE in the attribute list, also on a continuation line', () => {
            assert.strictEqual(isPrivate(['Proc       PROCEDURE(LONG x),LONG,PRIVATE']), true);
            assert.strictEqual(isPrivate(['Proc(LONG x),PRIVATE']), true);
            assert.strictEqual(isPrivate(['Proc       PROCEDURE(LONG x, |', '                     LONG y),PRIVATE']), true);
        });

        test('a string, a comment or a parameter named Private is no attribute', () => {
            assert.strictEqual(isPrivate(["Proc       PROCEDURE(),NAME('a,private,b')"]), false);
            assert.strictEqual(isPrivate(['Proc       PROCEDURE() ! was ,PRIVATE\r']), false);
            assert.strictEqual(isPrivate(['Proc       PROCEDURE(BYTE Private)']), false);
        });

        test('a line past the end of the file is not private and does not throw', () => {
            assert.strictEqual(ProcedureSignatureUtils.isPrivatePrototype(['Proc PROCEDURE(),PRIVATE'], 5), false);
        });
    });
});
