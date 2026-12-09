/**
 * #374 — findSymbol bails before the expensive cross-file tiers when the word
 * is a Clarion built-in (LONGPATH, CLIP, …) that no cheaper tier resolved.
 *
 * F12 on `LONGPATH()` measured 24.5s cold: the miss exhausted every tier,
 * forcing the include-chain + sibling-family index builds to prove that a
 * declaration which cannot exist… doesn't. Same precedent as #345 ("'OPEN'
 * alone triggered the full include-chain cold build") and the #362 proc-index
 * tier: the gate sits AFTER the cheap in-document tiers and the proc index, so
 * a same-named local still shadows and a user MAP procedure named like a
 * built-in still resolves.
 *
 * Pins:
 *   1. Built-in miss (scoped): expensive tiers are NOT entered; result null.
 *   2. Built-in miss (no-scope): same.
 *   3. Sentinel — a non-built-in unknown word still runs the expensive tiers
 *      (the gate must not over-block).
 *   4. Shadowing — a local variable named like a built-in still resolves.
 */

import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { setServerInitialized } from '../serverState';

function makeDoc(lines: string[]): TextDocument {
    return TextDocument.create('file:///f%3A/test374/host374.clw', 'clarion', 1, lines.join('\n'));
}

/** Patch the two expensive cross-file tiers on THIS instance: count + return null. */
function gateInstrument(finder: SymbolFinderService) {
    const counts = { global: 0, sibling: 0 };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyFinder = finder as any;
    anyFinder.findGlobalVariable = async () => { counts.global++; return null; };
    anyFinder.findModuleVariableInSiblingMembers = async () => { counts.sibling++; return null; };
    anyFinder.findProcedureViaIndex = async () => null; // proc-index miss (LONGPATH is not a proc)
    return counts;
}

suite('SymbolFinderService #374 — built-in gate before the cross-file tiers', () => {

    suiteSetup(() => setServerInitialized(true));
    teardown(() => TokenCache.getInstance().clearAllTokens());

    function newFinder(): SymbolFinderService {
        const tokenCache = TokenCache.getInstance();
        return new SymbolFinderService(tokenCache, new ScopeAnalyzer(tokenCache, undefined as never));
    }

    test('built-in miss inside a procedure scope: cross-file tiers never entered', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            'x        CSTRING(261)',
            '  CODE',
            '  x = LONGPATH()',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);

        const result = await finder.findSymbol('LONGPATH', doc, { line: 6, character: 8 });
        assert.strictEqual(result, null, 'a built-in has no findable source declaration');
        assert.strictEqual(counts.global + counts.sibling, 0,
            `built-in miss must not enter the expensive cross-file tiers ` +
            `(global=${counts.global}, sibling=${counts.sibling})`);
    });

    test('built-in miss with no enclosing scope: cross-file tiers never entered', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);

        const result = await finder.findSymbol('CLIP', doc, { line: 1, character: 4 });
        assert.strictEqual(result, null);
        assert.strictEqual(counts.global + counts.sibling, 0,
            `no-scope built-in miss must not enter the cross-file tiers ` +
            `(global=${counts.global}, sibling=${counts.sibling})`);
    });

    test('sentinel: a non-built-in unknown word still runs the expensive tiers', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            '  CODE',
            '  NotARealName374()',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);

        const result = await finder.findSymbol('NotARealName374', doc, { line: 5, character: 4 });
        assert.strictEqual(result, null, 'genuinely unknown word resolves nowhere');
        assert.ok(counts.global + counts.sibling > 0,
            'a NON-built-in miss must still get the full cross-file walk — the gate must not over-block');
    });

    test('shadowing: a local variable named like a built-in still resolves locally', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            'LongPath LONG',
            '  CODE',
            '  LongPath = 1',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);

        const result = await finder.findSymbol('LongPath', doc, { line: 6, character: 4 });
        assert.ok(result, 'the local declaration must shadow the built-in name');
        assert.strictEqual(result!.location.line, 4, 'resolves to the local declaration line');
        assert.strictEqual(counts.global + counts.sibling, 0, 'local hit — expensive tiers untouched');
    });

    // #963 — the gate holds where the word may be the built-in: a call `N(` or a bare word the
    // built-in answers without arguments (YIELD). Anywhere else the built-in cannot be meant
    // (`Clip = 1`, `Grp.Size`, the declaration's own label), so the declaration is looked for.
    test('#963: a genuine built-in call beside nothing declared still skips the cross-file tiers', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            'x        STRING(20)',
            '  CODE',
            '  x = CLIP(x)',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);
        assert.strictEqual(await finder.findSymbol('CLIP', doc, { line: 6, character: 7 }), null);
        assert.strictEqual(counts.global + counts.sibling, 0, `global=${counts.global}, sibling=${counts.sibling}`);
    });

    test('#963: a bare built-in that needs no arguments (YIELD) still skips the cross-file tiers', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            '  CODE',
            '  YIELD',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);
        assert.strictEqual(await finder.findSymbol('YIELD', doc, { line: 5, character: 3 }), null);
        assert.strictEqual(counts.global + counts.sibling, 0, `global=${counts.global}, sibling=${counts.sibling}`);
    });

    test('#963: a bare use of a name whose built-in needs arguments (`Clip = 1`) looks for its declaration', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            '  CODE',
            '  Clip = 1',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);
        await finder.findSymbol('Clip', doc, { line: 5, character: 3 });
        assert.ok(counts.global + counts.sibling > 0, 'a variable Clip declared in the parent must be looked for');
    });

    test('#963: a field reached through its GROUP (`Grp.Size`) looks for its declaration', async () => {
        const doc = makeDoc([
            "  MEMBER('prog374.clw')",
            '  MAP',
            '  END',
            'MyProc PROCEDURE()',
            '  CODE',
            '  Grp.Size = 1',
        ]);
        const finder = newFinder();
        const counts = gateInstrument(finder);
        await finder.findSymbol('Size', doc, { line: 5, character: 7 });
        assert.ok(counts.global + counts.sibling > 0, 'a field Size of a GROUP in the parent must be looked for');
    });

    test('#963: on the declaration of a GROUP field named Size, the field is found', async () => {
        const doc = makeDoc([
            '  PROGRAM',
            '  MAP',
            '  END',
            'Grp      GROUP',
            'Size       LONG',
            '         END',
            '  CODE',
        ]);
        const finder = newFinder();
        gateInstrument(finder);
        const result = await finder.findSymbol('Size', doc, { line: 4, character: 1 });
        assert.ok(result, 'the field is its own declaration');
        assert.strictEqual(result!.location.line, 4);
    });

    /** The cross-file tiers entered by findSymbol(word) with the cursor on the last `word` of the last line. */
    async function tiersEntered(body: string[], word: string, cursorWord = word): Promise<number> {
        const lines = ["  MEMBER('prog374.clw')", '  MAP', '  END', 'MyProc PROCEDURE()', '  CODE', ...body];
        const last = lines.length - 1;
        const finder = newFinder();
        const counts = gateInstrument(finder);
        await finder.findSymbol(word, makeDoc(lines), { line: last, character: lines[last].lastIndexOf(cursorWord) + 1 });
        return counts.global + counts.sibling;
    }

    // #963 review — a member call of a built-in's name is a method, never data: the dot tiers
    // answer it, and the symbol lookup keeps the #374 early exit for it, as before #963.
    for (const [shape, line, word] of [
        ['SELF.Clear()', '  SELF.Clear()', 'Clear'],
        ['File.Next()', '  Fil.Next()', 'Next'],
        ['Q.Free()', '  Q.Free()', 'Free'],
        ['a bare method statement Win.Display', '  Win.Display', 'Display'],
        ['a member call with a comment after it', '  Win.Display  ! show it', 'Display'],
    ] as Array<[string, string, string]>) {
        test(`#963 review: the member call ${shape} skips the cross-file tiers`, async () => {
            assert.strictEqual(await tiersEntered([line], word), 0);
        });
    }

    test('#963 review: a field named like a bare-callable built-in (`Grp.Display = 1`) is data and looks for its declaration', async () => {
        assert.ok(await tiersEntered(['  Grp.Display = 1'], 'Display') > 0);
    });

    // A member is a method statement only when it is the whole statement: a GROUP field named
    // like a built-in that needs no arguments, read at the end of a line, is data.
    for (const [line, word] of [
        ['  x = Grp.Today', 'Today'],
        ['  RETURN Rec.Clock', 'Clock'],
        ['  IF Grp.Today THEN', 'Today'],
    ] as Array<[string, string]>) {
        test(`#963 re-review: \`${line.trim()}\` reads a field and looks for its declaration`, async () => {
            assert.ok(await tiersEntered([line], word) > 0);
        });
    }

    test('#963 re-review: a labelled method statement (`Lbl Win.Display`) keeps the early exit', async () => {
        assert.strictEqual(await tiersEntered(['Lbl Win.Display'], 'Display'), 0);
    });

    test('#963 review: a built-in call that opens a continuation line at column 0 still skips the tiers', async () => {
        assert.strictEqual(await tiersEntered(['  x = |', 'CLIP(x)'], 'CLIP'), 0);
    });

    test('#963 review: a call on a continuation line indented as usual still skips the tiers', async () => {
        assert.strictEqual(await tiersEntered(['  x = |', '      CLIP(x)'], 'CLIP'), 0);
    });

    test('#963 review: a field on a continuation line after its GROUP (`Grp |` / `.Size = 2`) looks for its declaration', async () => {
        assert.ok(await tiersEntered(['  Grp |', '    .Size = 2'], 'Size') > 0);
    });

    test('#963 review: HIDE(?Ok) skips the tiers', async () => {
        assert.strictEqual(await tiersEntered(['  HIDE(?Ok)'], 'HIDE'), 0);
    });

    // The editor passes a property or event equate whole: `PROP:Hide` and `EVENT:Accepted` are
    // not built-ins, whatever HIDE and ACCEPTED are, so they walk as `PROP:Text` and `EVENT:Timer` do.
    for (const [line, word, twinLine, twin] of [
        ['  ?Ok{PROP:Hide} = 1', 'PROP:Hide', '  ?Ok{PROP:Text} = 1', 'PROP:Text'],
        ['  IF EVENT() = EVENT:Accepted THEN.', 'EVENT:Accepted', '  IF EVENT() = EVENT:Timer THEN.', 'EVENT:Timer'],
    ] as Array<[string, string, string, string]>) {
        test(`#963 review: ${word} walks as ${twin} does`, async () => {
            assert.strictEqual(await tiersEntered([line], word), await tiersEntered([twinLine], twin));
        });
    }
});
