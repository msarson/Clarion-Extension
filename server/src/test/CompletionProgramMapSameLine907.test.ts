import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { WordCompletionProvider } from '../providers/WordCompletionProvider';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { FileRelationshipGraph } from '../FileRelationshipGraph';

/**
 * #907: completion in a MEMBER module collects the module's own MAP and then the PROGRAM's MAP.
 * ScopeAnalyzer.getMapTokensWithIncludes memoizes its merge by the host document and the MAP's
 * start line, and the PROGRAM's MAP was passed the module as its host. So when both MAPs start on
 * the same line (MEMBER/PROGRAM on line 0, MAP on line 1, the usual shape) the PROGRAM's MAP was
 * served the module's merge and its procedures went missing.
 */

type SmHolder = { instance: unknown };

suite('#907 completion offers the PROGRAM\'s MAP procedures when both MAPs start on the same line', () => {
    let dir = '';
    let savedSm: unknown;
    const p = (rel: string) => path.join(dir, rel);

    setup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc907-'));
        savedSm = (SolutionManager as unknown as SmHolder).instance;
        (SolutionManager as unknown as SmHolder).instance = null;
        FileRelationshipGraph.getInstance().reset();
    });

    teardown(() => {
        (SolutionManager as unknown as SmHolder).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    const labels = async (programMapLine: number, prefix = 'Pro'): Promise<string[]> => {
        const program = ['  PROGRAM'];
        while (program.length < programMapLine) program.push('');
        program.push('  MAP', "    MODULE('other.clw')", '      ProgProcOne PROCEDURE()', '    END', '  END', '  CODE', '');
        fs.writeFileSync(p('app.clw'), program.join('\r\n'));

        const moduleText = [
            "  MEMBER('app.clw')",          // 0
            '  MAP',                        // 1
            '    LocalOne PROCEDURE()',     // 2
            '  END',                        // 3
            'Work PROCEDURE()',             // 4
            '  CODE',                       // 5
            '  ' + prefix,                  // 6
            '',
        ].join('\r\n');
        fs.writeFileSync(p('own.clw'), moduleText);
        const doc = TextDocument.create('file:///' + p('own.clw').replace(/\\/g, '/'), 'clarion', 1, moduleText);
        const cache = TokenCache.getInstance();
        cache.getTokens(doc);
        const provider = new WordCompletionProvider(cache, new ScopeAnalyzer(cache, SolutionManager.getInstance()));
        return (await provider.provide(doc, { line: 6, character: 2 + prefix.length }, prefix)).map(i => String(i.label).toLowerCase());
    };

    test('control: the PROGRAM\'s MAP on another line', async () => {
        const got = await labels(2);
        assert.ok(got.includes('progprocone'), `PROGRAM procedure missing: ${got.join(', ')}`);
    });

    test('the PROGRAM\'s MAP on the module MAP\'s line', async () => {
        const got = await labels(1);
        assert.ok(got.includes('progprocone'), `PROGRAM procedure missing: ${got.join(', ')}`);
    });

    test('the module\'s own MAP procedures are still offered', async () => {
        const got = await labels(1, 'Loc');
        assert.ok(got.includes('localone'), `module MAP procedure missing: ${got.join(', ')}`);
    });
});
