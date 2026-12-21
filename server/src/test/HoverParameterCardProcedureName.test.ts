import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Hover } from 'vscode-languageserver/node';
import { HoverProvider } from '../providers/HoverProvider';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';

/**
 * A parameter's card names the procedure that declares it, then links its PROCEDURE line (#617).
 * It printed the scope token's value, which is the PROCEDURE keyword itself, so every parameter
 * card read "PROCEDURE, file:line".
 *
 * The owner and the link are on lines of their own, as on the routine card: the link alone on a
 * "📍 [file:line](uri)" line. With the owner on the same line ("Compute, [file:line](uri)") a
 * client that lifts a card's location lines out of the card (and offers Find References beside
 * them) did not see the parameter card's link.
 */

const LINES = [
    '  PROGRAM',
    '  MAP',
    'Compute   PROCEDURE(LONG pCount, STRING pName)',
    '  END',
    'Counter CLASS',
    'Add       PROCEDURE(LONG pStep)',
    '        END',
    '  CODE',
    '',
    'Compute PROCEDURE(LONG pCount, STRING pName)',
    'Total   LONG',
    '  CODE',
    '  Total = pCount',
    '',
    'Counter.Add PROCEDURE(LONG pStep)',
    '  CODE',
    '  SELF.Value += pStep',
    '  DO Again',
    '',
    'Again   ROUTINE',
    '  SELF.Value -= pStep',
];

let counter = 0;

/** The card with the cursor on `word` on the line equal to `lineText` after trimming. */
async function hoverOn(lineText: string, word: string): Promise<string> {
    const line = LINES.findIndex(l => l.trim() === lineText);
    assert.ok(line >= 0, `no line ${lineText}`);
    const at = LINES[line].indexOf(word);
    assert.ok(at >= 0, `${word} not on ${LINES[line]}`);
    const doc = TextDocument.create(`file:///C:/temp/paramcard-${++counter}.clw`, 'clarion', 1, LINES.join('\r\n'));
    TokenCache.getInstance().clearAllTokens();
    const h: Hover | null = await new HoverProvider().provideHover(doc, { line, character: at + 1 });
    return (h?.contents as { value?: string } | undefined)?.value ?? '';
}

/**
 * The card's first line and its last two non-empty lines (the owner, then the location), with the
 * fixture's numbered file name and its uri shortened so the expected values can be written out.
 */
function shape(card: string): string[] {
    const lines = card.split('\n').filter(l => l.trim());
    return [lines[0], ...lines.slice(-2)].map(l => l
        .replace(/paramcard-\d+\.clw/g, 'F.clw')
        .replace(/\(file:\/\/\/[^)#]*#/g, '(uri#'));
}

suite('Hover — a parameter card names its procedure', () => {
    suiteSetup(() => setServerInitialized(true));

    test('a parameter in a procedure body names the procedure, the link on a line of its own', async () => {
        assert.deepStrictEqual(shape(await hoverOn('Total = pCount', 'pCount')), [
            '**Parameter:** `pCount`',
            '🔧 Parameter of `Compute`',
            '📍 [F.clw:10](uri#L10)',
        ]);
    });

    test('a parameter on its own PROCEDURE line: the same card', async () => {
        assert.deepStrictEqual(shape(await hoverOn('Compute PROCEDURE(LONG pCount, STRING pName)', 'pName')), [
            '**Parameter:** `pName`',
            '🔧 Parameter of `Compute`',
            '📍 [F.clw:10](uri#L10)',
        ]);
    });

    test('a parameter on a CLASS method prototype: the owner is the bare method label', async () => {
        // Why the owner line carries no "procedure"/"method" noun: here the scope label is `Add`.
        assert.deepStrictEqual(shape(await hoverOn('Add       PROCEDURE(LONG pStep)', 'pStep')), [
            '**Parameter:** `pStep`',
            '🔧 Parameter of `Add`',
            '📍 [F.clw:6](uri#L6)',
        ]);
    });

    test('a parameter in a method body names the method', async () => {
        assert.deepStrictEqual(shape(await hoverOn('SELF.Value += pStep', 'pStep')), [
            '**Parameter:** `pStep`',
            '🔧 Parameter of `Counter.Add`',
            '📍 [F.clw:15](uri#L15)',
        ]);
    });

    test('a parameter in a ROUTINE of a method names the method', async () => {
        assert.deepStrictEqual(shape(await hoverOn('SELF.Value -= pStep', 'pStep')), [
            '**Parameter:** `pStep`',
            '🔧 Parameter of `Counter.Add`',
            '📍 [F.clw:15](uri#L15)',
        ]);
    });
});
