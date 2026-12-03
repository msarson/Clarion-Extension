import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic } from 'vscode-languageserver/node';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { validateUndeclaredVariables } from '../providers/diagnostics/UndeclaredVariableDiagnostics';

/**
 * The built-in property targets PRINTER, TARGET and SYSTEM are runtime-provided
 * variables: `PRINTER{PROPPRINT:Device}`, `TARGET{PROP:Text}`, `SYSTEM{PROP:Icon}`.
 * They are never declared, so the undeclared-variable diagnostic must not flag
 * them ("'PRINTER' is not declared in this file.") — they belong with SELF,
 * PARENT, ERRORCODE … in BUILT_IN_IDENTIFIERS.
 *
 * Each case also carries a genuinely undeclared name on the same line, so a fix
 * that silenced the whole line would fail the sentinel.
 */

function runDiagnostic(code: string): Diagnostic[] {
    const doc = TextDocument.create('file:///test.clw', 'clarion', 1, code);
    const tokens = new ClarionTokenizer(code).tokenize();
    return validateUndeclaredVariables(tokens, doc);
}

function messagesFor(diags: Diagnostic[], name: string): string[] {
    return diags.map(d => String(d.message)).filter(m => m.includes(`'${name}'`));
}

function expectNoFire(diags: Diagnostic[], name: string): void {
    const hits = messagesFor(diags, name);
    assert.strictEqual(hits.length, 0, `'${name}' must NOT be flagged as undeclared (got: ${hits.join(', ')})`);
}

function expectFires(diags: Diagnostic[], name: string): void {
    assert.ok(messagesFor(diags, name).length >= 1,
        `'${name}' MUST still be flagged as undeclared (sentinel); got 0 matching diagnostics`);
}

suite('UndeclaredVariableDiagnostics — built-in property targets (PRINTER / TARGET / SYSTEM)', () => {

    test('PRINTER{PROPPRINT:Device} on an assignment RHS is not flagged', () => {
        const diags = runDiagnostic([
            "TestProc PROCEDURE()",
            "DeviceName STRING(256)",
            "  CODE",
            "  DeviceName = PRINTER{PROPPRINT:Device} & undeclaredTail",
            "  RETURN",
        ].join('\n'));
        expectNoFire(diags, 'PRINTER');
        expectNoFire(diags, 'DeviceName');
        expectFires(diags, 'undeclaredTail');
    });

    test('TARGET{PROP:Text} on an assignment RHS is not flagged', () => {
        const diags = runDiagnostic([
            "TestProc PROCEDURE()",
            "WinTitle STRING(80)",
            "  CODE",
            "  WinTitle = TARGET{PROP:Text} & undeclaredTail",
            "  RETURN",
        ].join('\n'));
        expectNoFire(diags, 'TARGET');
        expectFires(diags, 'undeclaredTail');
    });

    // SYSTEM also spells a WINDOW attribute and tokenizes as TokenType.Attribute today, so
    // the walker never sees it; this pins that it stays unflagged should that change.
    test('SYSTEM{PROP:...} in an IF condition is not flagged', () => {
        const diags = runDiagnostic([
            "TestProc PROCEDURE()",
            "  CODE",
            "  IF SYSTEM{PROP:Threading} AND undeclaredCond",
            "  END",
            "  RETURN",
        ].join('\n'));
        expectNoFire(diags, 'SYSTEM');
        expectFires(diags, 'undeclaredCond');
    });

    test('lower-case spelling is not flagged either (Clarion is case-insensitive)', () => {
        const diags = runDiagnostic([
            "TestProc PROCEDURE()",
            "DeviceName STRING(256)",
            "  CODE",
            "  DeviceName = printer{PROPPRINT:Device}",
            "  RETURN",
        ].join('\n'));
        expectNoFire(diags, 'printer');
    });
});
