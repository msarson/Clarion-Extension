import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Location, TextDocumentEdit, TextEdit, WorkspaceEdit } from 'vscode-languageserver-protocol';
import { TokenCache } from '../TokenCache';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';

/**
 * #930 — Find All References lists an occurrence inside an unconditional OMIT block.
 * Rename has always edited such an occurrence, so the list a user sees before a rename
 * is the set of places the rename changes.
 */

const URI = 'file:///t930.clw';

const FIXTURE = [
    '  PROGRAM',                // 0
    '  MAP',                    // 1
    'Tally  PROCEDURE()',       // 2 — prototype
    '  END',                    // 3
    'Total      LONG',          // 4 — declaration
    '  CODE',                   // 5
    '  Tally()',                // 6 — live call
    '  Total = 1',              // 7 — live use
    "  OMIT('***')",            // 8
    '  Tally()',                // 9 — call on an omitted line
    '  Total = 2',              // 10 — use on an omitted line
    '  ***',                    // 11
    '  RETURN',                 // 12
    '',                         // 13
    'Tally  PROCEDURE()',       // 14 — body
    '  CODE',                   // 15
    '  RETURN',                 // 16
].join('\n');

const spot = (line: number, character: number) => `${line}:${character}`;

function listed(refs: Location[] | null): string[] {
    return (refs ?? []).filter(r => r.uri === URI)
        .map(r => spot(r.range.start.line, r.range.start.character)).sort();
}

function edited(edit: WorkspaceEdit | null): string[] {
    const edits: TextEdit[] = [];
    for (const change of edit?.documentChanges ?? []) {
        if (TextDocumentEdit.is(change) && change.textDocument.uri === URI) edits.push(...(change.edits as TextEdit[]));
    }
    edits.push(...(edit?.changes?.[URI] ?? []));
    return edits.map(e => spot(e.range.start.line, e.range.start.character)).sort();
}

suite('Find All References lists occurrences on omitted lines (#930)', () => {

    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create(URI, 'clarion', 1, FIXTURE);
        TokenCache.getInstance().getTokens(doc);
    });
    teardown(() => TokenCache.getInstance().clearAllTokens());

    test('a procedure call inside an unconditional OMIT block is listed', async () => {
        const refs = await new ReferencesProvider().provideReferences(
            doc, { line: 6, character: 3 }, { includeDeclaration: true });

        const spots = listed(refs);
        assert.ok(spots.includes(spot(6, 2)), `control: the live call is listed; got [${spots.join(', ')}]`);
        assert.ok(spots.includes(spot(9, 2)), `the call on the omitted line is listed; got [${spots.join(', ')}]`);
    });

    test('the list for a procedure equals the places Rename edits', async () => {
        const position = { line: 6, character: 3 };
        const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
        const edit = await new RenameProvider().provideRename(doc, position, 'Count');

        const renamed = edited(edit);
        assert.ok(renamed.includes(spot(9, 2)), `control: Rename edits the call on the omitted line; got [${renamed.join(', ')}]`);
        assert.deepStrictEqual(listed(refs), renamed);
    });

    test('the list for a variable equals the places Rename edits', async () => {
        const position = { line: 4, character: 1 };
        const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
        const edit = await new RenameProvider().provideRename(doc, position, 'Sum');

        const renamed = edited(edit);
        assert.ok(renamed.includes(spot(10, 2)), `control: Rename edits the use on the omitted line; got [${renamed.join(', ')}]`);
        assert.deepStrictEqual(listed(refs), renamed);
    });
});
