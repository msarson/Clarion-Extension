/**
 * #963 review - the helpers that decide where a word named like a built-in may be the built-in
 * (utils/BuiltinUse.ts), and the MEMBER-parent check hover asks before giving a built-in's card.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { wordStartAt, mayBeBuiltinUse, isBuiltinCallAt } from '../utils/BuiltinUse';
import { documentLines } from '../utils/ContinuedReceiver';

suite('#963 BuiltinUse - wordStartAt', () => {
    test('a word repeated on one line: the occurrence under the cursor', () => {
        const line = '  Grp.Size = SIZE(Grp)';
        assert.strictEqual(wordStartAt(line, 7, 'Size'), 6, 'on the field');
        assert.strictEqual(wordStartAt(line, 14, 'Size'), 13, 'on the call');
    });

    test('a prefix colon before the word is a boundary; one after it is not', () => {
        assert.strictEqual(wordStartAt('  BOX:Size = 3', 7, 'Size'), 6);
        assert.strictEqual(wordStartAt('  Size:Count = 3', 3, 'Size'), -1, '`Size:Count` is another name');
    });

    test('the cursor at the end of the word is still on it; one past is not', () => {
        assert.strictEqual(wordStartAt('  x = CLIP(x)', 10, 'CLIP'), 6, 'just after the last letter');
        assert.strictEqual(wordStartAt('  x = CLIP (x)', 11, 'CLIP'), -1, 'past the word');
    });

    test('a longer word holding it is not the word', () => {
        assert.strictEqual(wordStartAt('  Clipper = 1', 3, 'Clip'), -1);
    });
});

suite('#963 BuiltinUse - where the built-in may be meant', () => {
    const doc = (lines: string[]) => documentLines(TextDocument.create('file:///u963.clw', 'clarion', 1, lines.join('\r\n')));
    const may = (lines: string[], word: string) => {
        const n = lines.length - 1;
        return mayBeBuiltinUse(doc(lines), n, lines[n].lastIndexOf(word) + 1, word);
    };
    const call = (lines: string[], word: string) => {
        const n = lines.length - 1;
        return isBuiltinCallAt(doc(lines), n, lines[n].lastIndexOf(word) + 1, word);
    };

    test('a call is the built-in; a label at column 0 is not', () => {
        assert.strictEqual(may(['  x = CLIP(x)'], 'CLIP'), true);
        assert.strictEqual(call(['  x = CLIP(x)'], 'CLIP'), true);
        assert.strictEqual(may(['Clip     LONG'], 'Clip'), false);
    });

    test("a procedure's own label keeps the reading it had before #963 (#924)", () => {
        assert.strictEqual(may(['Disable PROCEDURE(LONG pWhat)'], 'Disable'), true, 'a prototype or body');
        assert.strictEqual(may(['Clip FUNCTION(STRING s),STRING'], 'Clip'), true);
        assert.strictEqual(call(['Disable PROCEDURE(LONG pWhat)'], 'Disable'), false, 'never a call of the built-in');
    });

    test('a procedure label is recognised in any case, after a tab or several spaces, and with attributes after it', () => {
        assert.strictEqual(may(['Size procedure'], 'Size'), true, 'lower case');
        assert.strictEqual(may(['Size\tPROCEDURE'], 'Size'), true, 'a tab');
        assert.strictEqual(may(['Size      PROCEDURE'], 'Size'), true, 'several spaces');
        assert.strictEqual(may(['Size PROCEDURE,PRIVATE'], 'Size'), true, 'an attribute after the keyword');
    });

    test('a ROUTINE label is a declaration, not the built-in (false)', () => {
        assert.strictEqual(may(['Size ROUTINE'], 'Size'), false);
    });

    test('a method prototype inside a CLASS keeps the procedure-label reading (true)', () => {
        assert.strictEqual(may(['MyClass CLASS', 'Size PROCEDURE'], 'Size'), true);
    });

    test('a word that opens a continuation line at column 0 is not a label', () => {
        assert.strictEqual(may(['  x = |', 'CLIP(x)'], 'CLIP'), true);
        assert.strictEqual(call(['  x = |', 'CLIP(x)'], 'CLIP'), true);
        assert.strictEqual(may(['  x = 1 ! not continued |x', 'Clip     LONG'], 'Clip'), false, 'a `|` inside a comment continues nothing');
    });

    test('a field after a dot that opens a continuation line (`Grp |` / `.Size`) is data', () => {
        assert.strictEqual(may(['  Grp |', '    .Size = 2'], 'Size'), false);
        assert.strictEqual(call(['  Grp |', '    .Size(2)'], 'Size'), false, 'a member is never the built-in');
    });

    test('a member call is a method: kept for the early exit, never the built-in', () => {
        assert.strictEqual(may(['  SELF.Clear()'], 'Clear'), true);
        assert.strictEqual(call(['  SELF.Clear()'], 'Clear'), false);
        assert.strictEqual(may(['  Win.Display'], 'Display'), true, 'a bare method statement');
        assert.strictEqual(may(['  Grp.Display = 1'], 'Display'), false, 'a field in an assignment');
        assert.strictEqual(may(['  Grp.Size = 1'], 'Size'), false);
    });

    test('a bare member is a method statement only when it is the whole statement', () => {
        assert.strictEqual(may(['  Win.Display ! note'], 'Display'), true);
        assert.strictEqual(may(['Lbl Win.Display'], 'Display'), true, 'after a label at column 0');
        assert.strictEqual(may(['  x = 1; Win.Display'], 'Display'), true, 'after a `;` ending the statement before');
        assert.strictEqual(may(['  x = Grp.Today'], 'Today'), false);
        assert.strictEqual(may(['  RETURN Rec.Clock'], 'Clock'), false);
        assert.strictEqual(may(['  IF Grp.Today THEN'], 'Today'), false);
        assert.strictEqual(may(['  x = Rec.Grp.Today'], 'Today'), false, 'a longer chain');
    });

    test('a prefixed name is data, the property and event equates included', () => {
        assert.strictEqual(may(['  BOX:Size = 3'], 'Size'), false);
        assert.strictEqual(may(['  ?Ok{PROP:Hide} = 1'], 'Hide'), false);
        assert.strictEqual(may(['  IF EVENT() = EVENT:Accepted THEN.'], 'Accepted'), false);
        assert.strictEqual(may(['  HIDE(?Ok)'], 'HIDE'), true);
    });
});
