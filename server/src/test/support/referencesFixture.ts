/**
 * Sources on disk for a Find All References or Rename test, with a solution or without, and
 * the two requests answered as sorted `file:line` lists.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../../TokenCache';
import { serverSettings } from '../../serverSettings';
import { FileRelationshipGraph } from '../../FileRelationshipGraph';
import { ReferenceCountIndex } from '../../services/ReferenceCountIndex';
import { evictIncludeChainIndexes } from '../../services/SymbolFinderService';
import { ReferencesProvider } from '../../providers/ReferencesProvider';
import { RenameProvider } from '../../providers/RenameProvider';
import { ClarionProjectServer } from '../../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../../solution/clarionSourceFileServer';
import { SolutionManager } from '../../solution/solutionManager';
import { StructureDeclarationIndexer } from '../../utils/StructureDeclarationIndexer';

export type Sources = Record<string, string[]>;
const holder = SolutionManager as unknown as { instance: SolutionManager | null };

export const showLocation = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;

export interface ReferencesFixture {
    open(file: string): TextDocument;
    dispose(): Promise<void>;
}

/**
 * Writes the sources to a temporary folder. With `projects`, a solution whose projects own
 * exactly the files listed for them, and a built file graph; without, no solution.
 */
export async function createReferencesFixture(sources: Sources, projects?: Record<string, string[]>): Promise<ReferencesFixture> {
    // The long spelling of the folder: os.tmpdir() can be an 8.3 path (C:\Users\RUNNER~1\... on a
    // Windows CI runner), and the server names files by their on-disk spelling (#655), so the open
    // documents and the server's locations would name the same file two ways.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'refs-fixture-')));
    for (const [rel, lines] of Object.entries(sources)) fs.writeFileSync(path.join(root, rel), lines.join('\r\n'));
    const savedSm = holder.instance;
    const savedLibsrc = serverSettings.libsrcPaths;
    const indexer = StructureDeclarationIndexer.getInstance();
    TokenCache.getInstance().clearAllTokens();
    evictIncludeChainIndexes();
    FileRelationshipGraph.getInstance().reset();
    ReferenceCountIndex.getInstance().reset();
    indexer.clearCache();
    serverSettings.libsrcPaths = [root];
    holder.instance = null;

    if (projects) {
        const servers = Object.entries(projects).map(([name, files]) => {
            const server = new ClarionProjectServer(name, 'app', root, `{${name}}`);
            for (const rel of files) server.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, server));
            return server;
        });
        const owned = Object.values(projects).flat().map(rel => path.join(root, rel));
        const ownerOf = (filePath: string) => {
            const wanted = path.normalize(filePath).toLowerCase();
            return servers.find(p => p.sourceFiles.some(sf => path.join(root, sf.relativePath).toLowerCase() === wanted));
        };
        holder.instance = {
            solution: { projects: servers },
            findProjectForFile: ownerOf,
            getProjectPathForFile: (filePath: string) => ownerOf(filePath)?.path ?? path.dirname(filePath),
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        } as unknown as SolutionManager;
        await FileRelationshipGraph.getInstance().buildInBackground(owned);
        await ReferenceCountIndex.getInstance().buildInBackground(owned);
    }
    await indexer.buildIndex(root);

    return {
        open(file: string) {
            const doc = TextDocument.create(`file:///${path.join(root, file).replace(/\\/g, '/')}`, 'clarion', 1, sources[file].join('\r\n'));
            TokenCache.getInstance().getTokens(doc);
            return doc;
        },
        async dispose() {
            await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
            holder.instance = savedSm;
            serverSettings.libsrcPaths = savedLibsrc;
            FileRelationshipGraph.getInstance().reset();
            ReferenceCountIndex.getInstance().reset();
            indexer.clearCache();
            evictIncludeChainIndexes();
            TokenCache.getInstance().clearAllTokens();
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
        },
    };
}

/**
 * References and rename edits, as sorted `file:line`, asked on the last character of `start`
 * at the first line of the file that starts with it, or at `character` of that line when
 * given. Rename reads 'refused' when it throws.
 */
export async function askReferencesAndRename(fx: ReferencesFixture, sources: Sources, file: string, start: string, character?: number): Promise<{ refs: string[]; rename: string[] | string }> {
    const line = sources[file].findIndex(text => text.startsWith(start));
    assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
    const position = { line, character: character ?? start.length - 1 };
    const doc = fx.open(file);
    const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
    let rename: string[] | string;
    try {
        const renamer = new RenameProvider();
        await renamer.prepareRename(doc, position);
        const edit = await renamer.provideRename(doc, position, 'Renamed');
        const edits: string[] = [];
        for (const [uri, list] of Object.entries(edit?.changes ?? {})) for (const e of list) edits.push(showLocation(uri, e.range.start.line));
        for (const change of (edit?.documentChanges ?? []) as any[]) {
            for (const e of change.edits ?? []) edits.push(showLocation(change.textDocument.uri, e.range.start.line));
        }
        rename = edits.sort();
    } catch {
        rename = 'refused';
    }
    return { refs: (refs ?? []).map(l => showLocation(l.uri, l.range.start.line)).sort(), rename };
}
