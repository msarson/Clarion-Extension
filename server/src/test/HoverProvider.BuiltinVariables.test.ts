import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Position } from 'vscode-languageserver-protocol';
import { HoverProvider } from '../providers/HoverProvider';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';

/**
 * The runtime's three built-in variables, TARGET, PRINTER and SYSTEM, are the targets of
 * property expressions (`PRINTER{PROPPRINT:Device}`, `TARGET{PROP:Text}`, `SYSTEM{PROP:Icon}`).
 * Nothing declares them, so hover had nothing to show. They get a card of their own.
 *
 * None of them is a reserved word: a program may declare `System LONG` and write
 * `System{PROP:Text}`. A declaration always wins, so the card is the last resort. SYSTEM is
 * also the WINDOW/APPLICATION attribute (system menu), which keeps its attribute card.
 */

let counter = 0;

function hoverText(hover: any): string {
    if (!hover) return '';
    return typeof hover.contents === 'string'
        ? hover.contents
        : 'value' in hover.contents ? hover.contents.value : '';
}

async function hoverAt(lines: string[], line: number, needle: string): Promise<string> {
    const doc = TextDocument.create(`file:///C:/temp/builtinvar-${++counter}.clw`, 'clarion', 1, lines.join('\r\n'));
    TokenCache.getInstance().getTokens(doc);
    const col = lines[line].indexOf(needle);
    assert.ok(col >= 0, `fixture: '${needle}' not on line ${line}`);
    return hoverText(await new HoverProvider().provideHover(doc, Position.create(line, col + 1)));
}

function assertBuiltinCard(text: string, name: string) {
    const head = text.split('\n')[0];
    assert.ok(head === `**${name}**`, `expected the ${name} card, got: ${head || '(no hover)'}`);
    assert.ok(/_Built-in variable_/.test(text), `expected a built-in variable card for ${name}, got: ${text}`);
}

function assertNotBuiltinCard(text: string, name: string) {
    assert.ok(text.length > 0, `expected a card for ${name}, got no hover`);
    assert.ok(!/_Built-in variable_/.test(text), `built-in card for a declared ${name}: ${text.split('\n')[0]}`);
}

suite('Hover: built-in variables TARGET, PRINTER and SYSTEM', () => {

    const undeclared = [
        '  PROGRAM',
        '  MAP',
        '  END',
        "Win WINDOW('x'),AT(0,0,100,100),SYSTEM",
        '    END',
        '  CODE',
        '  PRINTER{PROPPRINT:Copies} = 1',
        'Proc PROCEDURE()',
        'DevName STRING(256)',
        "Local WINDOW('y'),AT(0,0,100,100),SYSTEM,GRAY",
        '    END',
        '  CODE',
        '  DevName = PRINTER{PROPPRINT:Device}',
        '  DevName = TARGET{PROP:Text}',
        '  DevName = SYSTEM{PROP:Target}',
        '  DevName = printer{PROPPRINT:Device}',
    ];

    test('PRINTER in a procedure', async () => {
        assertBuiltinCard(await hoverAt(undeclared, 12, 'PRINTER'), 'PRINTER');
    });

    test('TARGET in a procedure', async () => {
        assertBuiltinCard(await hoverAt(undeclared, 13, 'TARGET'), 'TARGET');
    });

    test('SYSTEM in code is the built-in variable, not the system-menu attribute', async () => {
        assertBuiltinCard(await hoverAt(undeclared, 14, 'SYSTEM'), 'SYSTEM');
    });

    test('lower-case spelling gets the same card', async () => {
        assertBuiltinCard(await hoverAt(undeclared, 15, 'printer'), 'PRINTER');
    });

    test("PRINTER in the PROGRAM's own CODE section", async () => {
        assertBuiltinCard(await hoverAt(undeclared, 6, 'PRINTER'), 'PRINTER');
    });

    test('SYSTEM on a WINDOW keeps its attribute card (global and local WINDOW)', async () => {
        for (const line of [3, 9]) {
            const text = await hoverAt(undeclared, line, 'SYSTEM');
            assert.ok(!/_Built-in variable_/.test(text), `built-in card on the WINDOW attribute (line ${line}): ${text.split('\n')[0]}`);
            assert.ok(/SYSTEM/.test(text) && /Attribute/i.test(text), `expected the SYSTEM attribute card (line ${line}), got: ${text.split('\n')[0] || '(no hover)'}`);
        }
    });

    const attributes = [
        '  PROGRAM',
        '  MAP',
        '  END',
        "Main APPLICATION('App'),AT(0,0,200,200),SYSTEM,MAX",
        '     END',
        "Win WINDOW('x'),AT(0,0,100,100), |",
        '        SYSTEM,GRAY',
        '    END',
        '  CODE',
    ];

    test('SYSTEM on an APPLICATION and on a | continuation line keeps its attribute card', async () => {
        for (const line of [3, 6]) {
            const text = await hoverAt(attributes, line, 'SYSTEM');
            assert.ok(!/_Built-in variable_/.test(text), `built-in card on the attribute (line ${line}): ${text.split('\n')[0]}`);
            assert.ok(/SYSTEM/.test(text) && /Attribute/i.test(text), `expected the SYSTEM attribute card (line ${line}), got: ${text.split('\n')[0] || '(no hover)'}`);
        }
    });

    const declared = [
        '  PROGRAM',
        '  MAP',
        '  END',
        'Printer LONG',
        '  CODE',
        "  Printer{PROP:Text} = 'g'",
        'Proc PROCEDURE()',
        'Target LONG',
        'System LONG',
        '  CODE',
        "  Target{PROP:Text} = 'a'",
        "  System{PROP:Text} = 'b'",
        "  Printer{PROP:Text} = 'c'",
    ];

    test('a declared local Target or System shows its own card', async () => {
        assertNotBuiltinCard(await hoverAt(declared, 10, 'Target'), 'Target');
        assertNotBuiltinCard(await hoverAt(declared, 11, 'System'), 'System');
    });

    test('a declared global Printer shows its own card, in a procedure and in the PROGRAM CODE', async () => {
        assertNotBuiltinCard(await hoverAt(declared, 12, 'Printer'), 'Printer');
        assertNotBuiltinCard(await hoverAt(declared, 5, 'Printer'), 'Printer');
    });
});

/**
 * The usual way a program shadows these names is a global in the MEMBER parent or in an
 * INCLUDE file: the lookup step just before the card. Real temp files, no solution.
 *
 *   bvmain.clw     PROGRAM; global `Printer`; INCLUDE('bvglobals.inc') in global data
 *   bvglobals.inc  `System LONG`
 *   bvmember.clw   MEMBER('bvmain.clw') module using Printer, System and TARGET
 */
suite('Hover: built-in variables against globals declared in other files', () => {
    let tmpDir: string;

    function writeFixture(name: string, lines: string[]): void {
        fs.writeFileSync(path.join(tmpDir, name), lines.join('\r\n'));
    }

    function openDoc(name: string): TextDocument {
        const p = path.join(tmpDir, name);
        return TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, fs.readFileSync(p, 'utf8'));
    }

    async function hoverIn(name: string, line: number, needle: string): Promise<string> {
        const doc = openDoc(name);
        const col = doc.getText().split('\r\n')[line].indexOf(needle);
        assert.ok(col >= 0, `fixture: '${needle}' not on line ${line} of ${name}`);
        return hoverText(await new HoverProvider().provideHover(doc, Position.create(line, col + 1)));
    }

    suiteSetup(() => {
        setServerInitialized(true);
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hoverbv_'));
        writeFixture('bvmain.clw', [
            '  PROGRAM',
            "  INCLUDE('bvglobals.inc'),ONCE",
            '  MAP',
            '  END',
            'Printer STRING(20)',
            '  CODE',
        ]);
        writeFixture('bvglobals.inc', [
            'System LONG',
        ]);
        writeFixture('bvmember.clw', [
            "  MEMBER('bvmain.clw')",
            'Proc PROCEDURE()',
            'Title STRING(80)',
            '  CODE',
            "  Printer{PROP:Text} = 'a'",
            "  System{PROP:Text} = 'b'",
            '  Title = TARGET{PROP:Text}',
        ]);
    });

    suiteTeardown(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    teardown(() => TokenCache.getInstance().clearAllTokens());

    test('a global Printer in the MEMBER parent shows its own card', async () => {
        assertNotBuiltinCard(await hoverIn('bvmember.clw', 4, 'Printer'), 'Printer');
    });

    test('a global System in an INCLUDEd file shows its own card', async () => {
        assertNotBuiltinCard(await hoverIn('bvmember.clw', 5, 'System'), 'System');
    });

    test('an undeclared TARGET in the same module still gets the built-in card', async () => {
        assertBuiltinCard(await hoverIn('bvmember.clw', 6, 'TARGET'), 'TARGET');
    });

    test('a member spelled like a built-in keeps the member card (pin: hover reads it as one dotted word)', async () => {
        const lines = [
            '  PROGRAM',
            '  MAP',
            '  END',
            'Q        QUEUE',
            'Target     LONG',
            '         END',
            'X        LONG',
            '  CODE',
            '  X = Q.Target',
            '  X = Unknown.System{PROP:Text}',
        ];
        const field = await hoverAt(lines, 8, 'Target');
        assert.ok(!/_Built-in variable_/.test(field), `built-in card on Q.Target: ${field.split('\n')[0]}`);
        assert.ok(/Target/.test(field), `expected the Q.Target field card, got: ${field.split('\n')[0] || '(no hover)'}`);
        const member = await hoverAt(lines, 9, 'System');
        assert.ok(!/_Built-in variable_/.test(member), `built-in card on Unknown.System: ${member.split('\n')[0]}`);
    });
});
