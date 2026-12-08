import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { validateMissingMapDeclarations } from '../providers/diagnostics/MapDeclarationDiagnostics';
import { setServerInitialized } from '../serverState';
import { SolutionManager } from '../solution/solutionManager';

/**
 * #941 — the missing-MAP-declaration check reads a file INCLUDEd inside the module's MAP for
 * the prototypes it declares. It made a plain document for that file and asked its tokens,
 * which left a file the editor does not have open in the open-document map (the one
 * getAllCachedUris lists: never checked against the file's date, never bounded). The check is
 * to answer what it answers and register nothing.
 */
function writeCrlf(filePath: string, lines: string[]): void {
    fs.writeFileSync(filePath, lines.join('\r\n'), { encoding: 'latin1' });
}

suite('#941 — the MAP include read by the missing-declaration check stays closed', () => {
    let tmpDir: string;
    let document: TextDocument;
    const cache = TokenCache.getInstance();

    setup(() => {
        setServerInitialized(true);
        cache.clearAllTokens();
        (SolutionManager as any).instance = null;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clw941a_'));
        writeCrlf(path.join(tmpDir, 'decls.inc'), [
            "  MODULE('mymember.clw')",
            'Foo PROCEDURE',
            '  END',
        ]);
        const lines = [
            "  MEMBER('noprog')",
            '  MAP',
            "    INCLUDE('decls.inc')",
            '  END',
            'Foo PROCEDURE',
            '  CODE',
            '  RETURN',
            'Bar PROCEDURE',
            '  CODE',
            '  RETURN',
        ];
        writeCrlf(path.join(tmpDir, 'mymember.clw'), lines);
        const uri = 'file:///' + path.join(tmpDir, 'mymember.clw').replace(/\\/g, '/');
        document = TextDocument.create(uri, 'clarion', 1, lines.join('\r\n'));
    });

    teardown(() => {
        cache.clearAllTokens();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    const warned = async (): Promise<string[]> => {
        const diagnostics = await validateMissingMapDeclarations(cache.getTokens(document), document);
        return diagnostics.filter(d => d.code === 'missing-map-declaration').map(d => String(d.message)).sort();
    };

    test('the procedure the include declares is not warned, the other is', async () => {
        assert.deepStrictEqual(await warned(), ["Procedure 'Bar' has no matching declaration in the MAP."]);
    });

    test('only the module the editor has open is in the open-document map afterwards', async () => {
        cache.getTokens(document);
        const before = cache.getAllCachedUris().slice().sort();
        await warned();
        assert.deepStrictEqual(cache.getAllCachedUris().slice().sort(), before);
        assert.deepStrictEqual(before, [document.uri]);
    });

    test('an include open in the editor with an unsaved edit is read as the editor holds it', async () => {
        const incPath = path.join(tmpDir, 'decls.inc');
        const live = ["  MODULE('mymember.clw')", 'Foo PROCEDURE', 'Bar PROCEDURE', '  END'].join('\r\n');
        const diagnostics = await validateMissingMapDeclarations(cache.getTokens(document), document,
            absPath => absPath.toLowerCase() === incPath.toLowerCase() ? live : null);
        assert.deepStrictEqual(diagnostics.filter(d => d.code === 'missing-map-declaration'), []);
    });
});
