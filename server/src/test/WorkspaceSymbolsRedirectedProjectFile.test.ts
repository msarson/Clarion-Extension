import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TokenCache } from '../TokenCache';
import { WorkspaceSymbolProvider } from '../providers/WorkspaceSymbolProvider';
import { SolutionManager } from '../solution/solutionManager';
import { setServerInitialized } from '../serverState';
import { ClarionDocumentSymbol, ClarionDocumentSymbolProvider, symbolLabel } from '../providers/ClarionDocumentSymbolProvider';
import { documentSymbolsOfClosedFile } from '../utils/ClosedFileSymbols';

/**
 * Workspace symbol search (Ctrl+T) reads each project source file at the project's folder
 * joined with the file's name in the project. A project file that is somewhere else, found
 * through the redirection file as the compiler and the Solution view find it, was skipped:
 * its symbols were listed only once something else had read the file.
 */
suite('Workspace symbols list a project file that the redirection file places elsewhere', () => {
    const holder = SolutionManager as unknown as { instance: unknown };
    let root: string;
    let savedSm: unknown;
    let lookups: string[];

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-symbols-'));
        fs.mkdirSync(path.join(root, 'proj'));
        fs.mkdirSync(path.join(root, 'elsewhere'));
        fs.writeFileSync(path.join(root, 'proj', 'near.clw'), ["  MEMBER('prog.clw')", '  MAP', '  END', 'NearProc PROCEDURE()', '  CODE'].join('\r\n'));
        fs.writeFileSync(path.join(root, 'elsewhere', 'far.clw'), ["  MEMBER('prog.clw')", '  MAP', '  END', 'FarProc PROCEDURE()', '  CODE'].join('\r\n'));
        lookups = [];
        savedSm = holder.instance;
        holder.instance = {
            solution: { projects: [{ name: 'App', path: path.join(root, 'proj'), sourceFiles: [{ relativePath: 'near.clw' }, { relativePath: 'far.clw' }, { relativePath: 'gone.clw' }] }] },
            findFileWithExtension: async (fileName: string) => {
                lookups.push(fileName);
                return fileName.toLowerCase() === 'far.clw' ? { path: path.join(root, 'elsewhere', 'far.clw'), source: 'redirection' } : { path: '', source: '' };
            },
        };
    });
    teardown(() => {
        holder.instance = savedSm;
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    const search = async (query: string) => (await new WorkspaceSymbolProvider().provideWorkspaceSymbols(query))
        .map(s => `${s.name} in ${path.relative(root, decodeURIComponent(s.location.uri.replace(/^file:\/\/\//i, ''))).replace(/\\/g, '/').toLowerCase()}`);

    test('a symbol of a file found through the redirection file is listed, at the place the file is', async () => {
        const found = await search('FarProc');
        assert.strictEqual(found.length, 1, JSON.stringify(found));
        assert.ok(/^FarProc\b.* in elsewhere\/far\.clw$/.test(found[0]), found[0]);
    });

    test('a file at its project folder is read there, with no lookup; a file found nowhere is skipped', async () => {
        const found = await search('NearProc');
        assert.strictEqual(found.length, 1, JSON.stringify(found));
        assert.ok(/^NearProc\b.* in proj\/near\.clw$/.test(found[0]), found[0]);
        assert.deepStrictEqual(lookups.map(l => l.toLowerCase()).sort(), ['far.clw', 'gone.clw']);
    });

    test('after the Solution view has expanded the redirected file: nothing registered, and its symbols still listed', async () => {
        // #941: expanding a file in the tree asks its symbols by uri. That read registered the
        // file in the open-document map, which is how Ctrl+T came to list it at all.
        const far = path.join(root, 'elsewhere', 'far.clw');
        const tree = outline(documentSymbolsOfClosedFile(`file:///${far.replace(/\\/g, '/')}`, far, new ClarionDocumentSymbolProvider(), TokenCache.getInstance()));
        assert.ok(tree.includes('FarProc'), JSON.stringify(tree));
        assert.deepStrictEqual(TokenCache.getInstance().getAllCachedUris(), []);
        const found = await search('FarProc');
        assert.strictEqual(found.length, 1, JSON.stringify(found));
        assert.ok(/^FarProc\b.* in elsewhere\/far\.clw$/.test(found[0]), found[0]);
        assert.deepStrictEqual(TokenCache.getInstance().getAllCachedUris(), []);
    });
});

/** The labels of an outline, depth first. */
const outline = (symbols: ClarionDocumentSymbol[]): string[] =>
    symbols.flatMap(s => [symbolLabel(s) ?? s.name, ...outline((s.children ?? []) as ClarionDocumentSymbol[])]);
