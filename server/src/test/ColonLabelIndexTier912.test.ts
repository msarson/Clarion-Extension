import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { TokenHelper } from '../utils/TokenHelper';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';
import { setServerInitialized } from '../serverState';

/**
 * #912 — the procedure-index tier of the symbol lookup (Go to Definition, Find All References,
 * rename) declined every name that holds a colon, so a procedure named `Fn:Co` was never
 * answered from the index, body or MAP prototype, while `Plain` was. Set up as
 * DefinitionProcIndexFastPath362: the calling module does not include the declaring file, so
 * only the index can reach it.
 */
suite('SymbolFinderService: the procedure index answers for a name with a colon (#912)', () => {
    let tmpDir: string;
    let savedLibsrc: string[] = [];
    let service: SymbolFinderService;
    const tokenCache = TokenCache.getInstance();
    const indexer = StructureDeclarationIndexer.getInstance();
    const URI = 'test://colontier912.clw';

    const LIB = [
        "  MODULE('lib.clw')",                        // 0
        'Pre:Proto PROCEDURE(LONG id)',               // 1  prototype
        '  END',                                      // 2
        'Fn:Co PROCEDURE()',                          // 3  body
        '  CODE',                                     // 4
        'Loc:Var PROCEDURE()',                        // 5  spelled like the caller's local
        '  CODE',                                     // 6
        'Mod:Var PROCEDURE()',                        // 7  spelled like the caller's module data
        '  CODE',                                     // 8
    ].join('\n');
    const CALLER = [
        "  MEMBER('host.clw')",                       // 0
        '  MAP',                                      // 1
        '  END',                                      // 2
        'Mod:Var LONG',                               // 3
        'Caller PROCEDURE',                           // 4
        'Loc:Var LONG',                               // 5
        '  CODE',                                     // 6
        '  Fn:Co()',                                  // 7
        '  Pre:Proto(1)',                             // 8
        '  Loc:Var = 1',                              // 9
        '  Mod:Var = 1',                              // 10
    ].join('\n');

    setup(() => {
        setServerInitialized(true);
        service = new SymbolFinderService(tokenCache, new ScopeAnalyzer(tokenCache, SolutionManager.getInstance()));
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'colon-tier-912-'));
        fs.writeFileSync(path.join(tmpDir, 'lib.inc'), LIB);
        savedLibsrc = serverSettings.libsrcPaths;
        serverSettings.libsrcPaths = [tmpDir];
        indexer.clearCache();
    });

    teardown(async () => {
        await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        serverSettings.libsrcPaths = savedLibsrc;
        indexer.clearCache();
        tokenCache.clearTokens(URI);
        setServerInitialized(false);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    async function find(word: string, line: number) {
        await indexer.buildIndex(tmpDir);
        const doc = TextDocument.create(URI, 'clarion', 1, CALLER);
        const scope = TokenHelper.getInnermostScopeAtLine(tokenCache.getTokens(doc), line) ?? undefined;
        const found = await service.findSymbol(word, doc, { line, character: 4 }, scope);
        return found ? `${path.basename(found.location.uri).toLowerCase()}:${found.location.line} ${found.type}` : null;
    }

    test('a call to a colon-labelled procedure resolves to its body in a file the module does not include', async () => {
        assert.strictEqual(await find('Fn:Co', 7), 'lib.inc:3 PROCEDURE');
    });

    test('a call to a colon-labelled MODULE prototype resolves to the prototype', async () => {
        assert.strictEqual(await find('Pre:Proto', 8), 'lib.inc:1 PROCEDURE');
    });

    // Guards: green before the change, and they must stay green.

    test('guard: a local variable spelled like an indexed procedure is still the answer', async () => {
        assert.strictEqual(await find('Loc:Var', 9), 'colontier912.clw:5 LONG');
    });

    test('guard: module data spelled like an indexed procedure is still the answer', async () => {
        assert.strictEqual(await find('Mod:Var', 10), 'colontier912.clw:3 LONG');
    });
});
