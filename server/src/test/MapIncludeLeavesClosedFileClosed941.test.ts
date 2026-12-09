import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { validateMissingMapDeclarations } from '../providers/diagnostics/MapDeclarationDiagnostics';
import { setServerInitialized } from '../serverState';
import { SolutionManager } from '../solution/solutionManager';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { __resetRvdMemosForTest } from '../providers/diagnostics/ReturnValueDiagnostics';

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

/**
 * The discarded-return check reads the same MAP include for the prototype of a call (#944 has it
 * teach the file graph a document it does not know). A module the graph has never seen, with no
 * solution, is to get its warning on the first pass and leave the include out of the
 * open-document map.
 */
suite('#941 — the MAP include read by the discarded-return check stays closed', () => {
    let tmpDir: string;
    let document: TextDocument;
    const cache = TokenCache.getInstance();

    setup(() => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
        cache.clearAllTokens();
        FileRelationshipGraph.getInstance().reset();
        (SolutionManager as any).instance = null;
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clw941e_'));
        writeCrlf(path.join(tmpDir, 'decls.inc'), [
            "  MODULE('mymember.clw')",
            'Foo PROCEDURE(),LONG',
            '  END',
        ]);
        const lines = [
            "  MEMBER('noprog')",
            '  MAP',
            "    INCLUDE('decls.inc')",
            '  END',
            'Foo PROCEDURE()',
            '  CODE',
            '  RETURN 1',
            'Bar PROCEDURE',
            '  CODE',
            '  Foo()',
        ];
        writeCrlf(path.join(tmpDir, 'mymember.clw'), lines);
        const uri = 'file:///' + path.join(tmpDir, 'mymember.clw').replace(/\\/g, '/');
        document = TextDocument.create(uri, 'clarion', 1, lines.join('\r\n'));
    });

    teardown(() => {
        cache.clearAllTokens();
        FileRelationshipGraph.getInstance().reset();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('the first pass warns the discarded call, and only the module is in the open-document map', async () => {
        const tokens = cache.getTokens(document);
        const before = cache.getAllCachedUris().slice().sort();
        const diagnostics = await DiagnosticProvider.validateDiscardedReturnValues(tokens, document, new MemberLocatorService());
        const warned = diagnostics
            .map(d => /^Return value of '([^']+)' is discarded/.exec(String(d.message)))
            .filter((m): m is RegExpExecArray => m !== null)
            .map(m => m[1]);
        assert.deepStrictEqual(
            { warned, uris: cache.getAllCachedUris().slice().sort() },
            { warned: ['Foo'], uris: before });
        assert.deepStrictEqual(before, [document.uri]);
    });
});
