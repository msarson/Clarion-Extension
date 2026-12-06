import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { MethodOverloadResolver } from '../utils/MethodOverloadResolver';

/**
 * #906: the interface method lookup in an INCLUDE file must stop at the interface's own
 * end, which may be `END` followed by a comment or a `.` terminator. Before the fix only
 * a bare `END` line stopped it, so the scan ran on into the next interface and offered
 * that interface's prototypes as overloads.
 *
 * Each lookup passes the parameter count of the NEXT interface's prototype, so a scan
 * that runs past the end picks that prototype as the exact-count match.
 */
suite('Interface method lookup stops at the interface end (#906)', () => {
    const iface = [
        'IFoo        INTERFACE',
        'Run           PROCEDURE(LONG a)',
        '            END                    ! end of IFoo',
        '',
        'IBar        INTERFACE',
        'Run           PROCEDURE(STRING s)',
        '            .',
        '',
        'IBaz        INTERFACE',
        'Run           PROCEDURE(STRING s, LONG n)',
        '            END',
    ];

    for (const eol of ['\n', '\r\n']) {
        const label = eol === '\n' ? 'LF' : 'CRLF';
        let dir: string;
        let doc: TextDocument;

        setup(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iface906-'));
            fs.writeFileSync(path.join(dir, 'ifaces.inc'), iface.join(eol) + eol);
            const implText = ["  MEMBER()", "  INCLUDE('ifaces.inc'),ONCE", ''].join(eol);
            fs.writeFileSync(path.join(dir, 'impl.clw'), implText);
            const uri = 'file:///' + path.join(dir, 'impl.clw').replace(/\\/g, '/');
            doc = TextDocument.create(uri, 'clarion', 1, implText);
        });

        teardown(() => {
            fs.rmSync(dir, { recursive: true, force: true });
        });

        test(`${label}: END with a comment ends IFoo`, () => {
            const r = new MethodOverloadResolver().findInterfaceMethodDeclaration('IFoo', 'Run', doc, [], 2);
            assert.ok(r, 'IFoo.Run found');
            assert.strictEqual(r!.line, 1, `got ${r!.signature}`);
        });

        test(`${label}: a '.' ends IBar`, () => {
            const r = new MethodOverloadResolver().findInterfaceMethodDeclaration('IBar', 'Run', doc, [], 2);
            assert.ok(r, 'IBar.Run found');
            assert.strictEqual(r!.line, 5, `got ${r!.signature}`);
        });

        test(`${label}: IBaz still finds its own prototype`, () => {
            const r = new MethodOverloadResolver().findInterfaceMethodDeclaration('IBaz', 'Run', doc, [], 2);
            assert.ok(r, 'IBaz.Run found');
            assert.strictEqual(r!.line, 9, `got ${r!.signature}`);
        });
    }
});
