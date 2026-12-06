import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { UnreachableCodeProvider } from '../providers/UnreachableCodeProvider';

/**
 * #874: the unreachable-code walk read the body of an OMIT block as live code, so an omitted
 * RETURN greyed the live lines after it and an omitted ELSE hid the dead code after a RETURN.
 *
 * A block that does not compile is skipped: unconditional OMIT, and an OMIT/COMPILE whose
 * condition is decided from an EQUATE (the #270 reading). A conditional block that cannot be
 * decided may or may not compile, so a RETURN in it greys nothing: the code after it runs in a
 * build where the block is left out.
 */
suite('UnreachableCodeProvider: OMIT and COMPILE blocks (#874)', () => {

    let docVersion = 0;
    const flagged = (lines: string[]) =>
        UnreachableCodeProvider.provideUnreachableRanges(
            TextDocument.create('file:///omit874.clw', 'clarion', ++docVersion, lines.join('\r\n')))
            .map(r => r.start.line)
            .sort((a, b) => a - b);

    test('an omitted RETURN greys nothing after the block', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            '  x# = 1',
            "  OMIT('***')",
            '  RETURN',
            '  !***',
            '  x# = 2',
            '  x# = 3',
        ]), []);
    });

    test('an omitted ELSE does not open a branch: the code after the RETURN is dead', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            '  CASE x#',
            '  OF 1',
            '    RETURN',
            "  OMIT('***')",
            '  ELSE',
            '  !***',
            '    x# = 5',
            '  OF 2',
            '    x# = 6',
            '  END',
        ]), [8]);
    });

    test('an IF with its own RETURN inside an OMIT body greys nothing', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            "  OMIT('***')",
            '  IF x# = 1',
            '    RETURN',
            '    x# = 9',
            '  END',
            '  !***',
            '  x# = 2',
        ]), []);
    });

    test('a COMPILE whose EQUATE is 0 is skipped', () => {
        assert.deepStrictEqual(flagged([
            'Sw   EQUATE(0)',
            'Proc PROCEDURE',
            '  CODE',
            "  COMPILE('***',Sw)",
            '  RETURN',
            '  !***',
            '  x# = 2',
        ]), []);
    });

    test('an OMIT whose EQUATE is 1 is skipped', () => {
        assert.deepStrictEqual(flagged([
            'Sw   EQUATE(1)',
            'Proc PROCEDURE',
            '  CODE',
            "  OMIT('***',Sw)",
            '  RETURN',
            '  !***',
            '  x# = 2',
        ]), []);
    });

    test('sentinel: a COMPILE whose EQUATE is 1 is code, and its RETURN greys what follows', () => {
        assert.deepStrictEqual(flagged([
            'Sw   EQUATE(1)',
            'Proc PROCEDURE',
            '  CODE',
            "  COMPILE('***',Sw)",
            '  RETURN',
            '  !***',
            '  x# = 2',
        ]), [6]);
    });

    test('a RETURN in a COMPILE that cannot be decided greys nothing after the block', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            "  COMPILE('***',_NotDefinedAnywhere_)",
            '  RETURN',
            '  !***',
            '  x# = 2',
        ]), []);
    });

    const caseWithElseIn = (directive: string, equate?: string) => [
        equate ?? '! no switch',
        'Proc PROCEDURE',
        '  CODE',
        '  CASE x#',
        '  OF 1',
        '    RETURN',
        `  ${directive}`,
        '  ELSE',
        '  !***',
        '    x# = 5',
        '  END',
    ];

    test('an ELSE in a COMPILE whose EQUATE is 0 opens no branch', () => {
        assert.deepStrictEqual(flagged(caseWithElseIn("COMPILE('***',Sw)", 'Sw   EQUATE(0)')), [9]);
    });

    test('an ELSE in a COMPILE whose EQUATE is 1 opens a branch', () => {
        assert.deepStrictEqual(flagged(caseWithElseIn("COMPILE('***',Sw)", 'Sw   EQUATE(1)')), []);
    });

    test('an ELSE in a COMPILE that cannot be decided opens a branch (it may compile)', () => {
        assert.deepStrictEqual(flagged(caseWithElseIn("COMPILE('***',_NotDefinedAnywhere_)")), []);
    });

    test('an OMIT inside a COMPILE that cannot be decided: neither RETURN greys anything', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            "  COMPILE('***',_NotDefinedAnywhere_)",
            '  RETURN',
            "  OMIT('+++')",
            '  RETURN',
            '  !+++',
            '  !***',
            '  x# = 2',
        ]), []);
    });

    test('a RETURN on the directive line of a block that cannot be decided greys nothing', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            "  COMPILE('***',_NotDefinedAnywhere_); RETURN !***",
            '  x# = 2',
        ]), []);
    });

    test('sentinel: a RETURN outside any block still greys the code after it', () => {
        assert.deepStrictEqual(flagged([
            'Proc PROCEDURE',
            '  CODE',
            "  OMIT('***')",
            '  x# = 1',
            '  !***',
            '  RETURN',
            '  x# = 2',
        ]), [6]);
    });
});
