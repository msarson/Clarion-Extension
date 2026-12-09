import { Range, SymbolInformation, SymbolKind } from 'vscode-languageserver-types';
import * as path from 'path';
import * as fs from 'fs';
import { TokenCache } from '../TokenCache';
import { SolutionManager } from '../solution/solutionManager';
import { ClarionDocumentSymbolProvider, ClarionDocumentSymbol, symbolLabel } from './ClarionDocumentSymbolProvider';
import { CancellationToken } from 'vscode-languageserver';
import { cooperativeCheckpoint } from '../utils/cooperativeScan';
import { pathToCanonicalUri } from '../utils/UriUtils';
import { dependenciesUnchanged } from '../utils/ConditionalIncludes';
import { serverInitialized } from '../serverState';
import LoggerManager from '../logger';
import { readSourceText } from '../utils/SourceText'; // #879

const logger = LoggerManager.getLogger("WorkspaceSymbolProvider");
logger.setLevel("error");

/** Outline grouping nodes, and the parts of a VIEW: nothing Ctrl+T should list. */
const GROUPING_NODE = /^(?:MAP$|MODULE\b|PROJECT\b|JOIN\b)/i;

/** One symbol as Ctrl+T lists it, whatever the query. */
interface ListedSymbol {
    label: string;
    labelLower: string;
    kind: SymbolKind;
    range: Range;
    container?: string;
}

/** The date kept for a project file that was gone when it was read: it is read again once it is there. */
const MISSING = -1;

/**
 * #941 — what is kept of a project file the editor does not have open: its symbols and the dates
 * they were read at. A file that could not be read is kept too, with no symbols, so it is not read
 * again until its date moves (`mtimeMs` MISSING: until it is there again).
 */
interface ReadProjectFile {
    canonicalUri: string;
    filePath: string;
    symbols: ListedSymbol[];
    mtimeMs: number;
    conditionalDeps?: Map<string, number>;
}

/** #959 — where a project file was found, or null when it was found nowhere; `name` is its file name, lower case. */
interface FoundPath {
    name: string;
    path: string | null;
}

/**
 * #941 — the store behind the search of project files that are not open, one per token cache.
 * `files` holds a flattened symbol list per file, by canonical key; the file's tokens are not
 * kept, and the file is read outside the closed-file cache, which a search of every project
 * file would otherwise turn over. `foundPaths` (#959) is where each project file was found for
 * the solution load in `solution`.
 *
 * A file goes when the token cache clears it (a watched-file change, an edit, a close) or when
 * its date, or the date of a file its COMPILE/OMIT decisions were read from, has moved; the
 * dates of every file held are looked at no more than once in TokenCache.closedFileFreshMs.
 * A token-cache clear of one file also forgets where every project file of that name was found:
 * a watched-file event clears the file it names, so a file created or deleted is looked up
 * again. Everything goes when the token cache clears everything (an encoding change) or the
 * solution is loaded again.
 */
interface ProjectFileStore {
    solution: unknown;
    foundPaths: Map<string, FoundPath>;
    files: Map<string, ReadProjectFile>;
    datesCheckedAt: number;
}
const storesByCache = new WeakMap<TokenCache, ProjectFileStore>();

/**
 * A copy of `text` that holds nothing else alive. A label sliced from a file's text can be kept
 * by V8 as a view into that text, which would then stay in memory as long as the label does.
 */
function detached(text: string): string;
function detached(text: string | undefined): string | undefined;
function detached(text: string | undefined): string | undefined {
    return text === undefined ? undefined : (' ' + text).slice(1);
}

/**
 * Provides Workspace Symbol Search (Ctrl+T) — returns SymbolInformation[] for
 * all procedure/class/structure symbols across all cached and project source files.
 *
 * Resolution order:
 *   1. All URIs currently in TokenCache (open/recently-seen files), as the editor holds them
 *   2. All project source files from SolutionManager not answered by 1, from the store above
 *      (#941): read once, and again only when changed
 */
export class WorkspaceSymbolProvider {
    private tokenCache: TokenCache;
    private symbolProvider: ClarionDocumentSymbolProvider;

    constructor() {
        this.tokenCache = TokenCache.getInstance();
        this.symbolProvider = new ClarionDocumentSymbolProvider();
    }

    public async provideWorkspaceSymbols(query: string, token?: CancellationToken): Promise<SymbolInformation[]> {
        const results: SymbolInformation[] = [];
        const queryLower = query.toLowerCase();
        const seenKeys = new Set<string>();
        // #187 — Ctrl+T scans every (uncached) solution file with a full tokenize.
        // Yield the event loop periodically and bail on cancellation (a superseded
        // query) so it doesn't block hover/F12 or run to completion needlessly.
        let scanned = 0;

        // 1. Search all cached documents (open files, recently tokenized)
        for (const uri of this.tokenCache.getAllCachedUris()) {
            if (await cooperativeCheckpoint(scanned++, token)) return results;
            seenKeys.add(TokenCache.canonicalKey(uri));
            const tokens = this.tokenCache.getTokensByUri(uri);
            if (!tokens) continue;
            const listed: ListedSymbol[] = [];
            this.flattenSymbols(this.symbolProvider.provideDocumentSymbols(tokens, uri), listed);
            this.addMatches(listed, uri, queryLower, results);
        }

        // 2. Search project source files not already in cache
        const solutionManager = SolutionManager.getInstance();
        const solution = solutionManager?.solution;
        if (solution) {
            const store = this.storeFor(solution);
            if (await this.dropChangedFiles(store, token)) return results;
            for (const project of solution.projects) {
                for (const sourceFile of project.sourceFiles) {
                    if (await cooperativeCheckpoint(scanned++, token)) return results;
                    const foundPath = await this.foundPath(store, solution, solutionManager, project.path, sourceFile);
                    if (!foundPath) continue;
                    const uri = pathToCanonicalUri(foundPath); // #251: client-facing Locations + cache key matching VS Code's form
                    const key = TokenCache.canonicalKey(uri);
                    if (seenKeys.has(key)) continue;
                    seenKeys.add(key);
                    const file = store.files.get(key) ?? this.readProjectFile(store, solution, key, uri, foundPath);
                    this.addMatches(file.symbols, file.canonicalUri, queryLower, results);
                }
            }
        }

        return results;
    }

    /** The store of this token cache, emptied when the solution has been loaded again since it was last used. */
    private storeFor(solution: unknown): ProjectFileStore {
        let store = storesByCache.get(this.tokenCache);
        if (!store) {
            const created: ProjectFileStore = { solution, foundPaths: new Map(), files: new Map(), datesCheckedAt: 0 };
            this.tokenCache.onTokensCleared(clearedKey => {
                if (clearedKey === undefined) {
                    created.files.clear();
                    created.foundPaths.clear();
                    return;
                }
                created.files.delete(clearedKey);
                const name = clearedKey.split(/[\\/]/).pop();
                for (const [memoKey, found] of created.foundPaths) {
                    if (found.name === name) created.foundPaths.delete(memoKey);
                }
            });
            storesByCache.set(this.tokenCache, created);
            store = created;
        }
        // Compared by identity: each load of the solution makes a new object.
        if (store.solution !== solution) {
            store.solution = solution;
            store.files.clear();
            store.foundPaths.clear();
        }
        return store;
    }

    /**
     * Drops the files whose dates have moved, looking at them no more than once in
     * TokenCache.closedFileFreshMs, and yielding between files as the search does. Returns true
     * when the query was cancelled; the dates then count as not looked at.
     */
    private async dropChangedFiles(store: ProjectFileStore, token?: CancellationToken): Promise<boolean> {
        const now = Date.now();
        const since = now - store.datesCheckedAt;
        if (since >= 0 && since < TokenCache.closedFileFreshMs) return false;
        let looked = 0;
        for (const [key, file] of [...store.files]) {
            if (await cooperativeCheckpoint(looked++, token)) return true;
            // Read again, or dropped by a clear, while this check yielded.
            if (store.files.get(key) !== file) continue;
            if (!WorkspaceSymbolProvider.unchanged(file)) store.files.delete(key);
        }
        store.datesCheckedAt = now;
        return false;
    }

    /** Whether `file` still has the dates it was read at, and so do the files its COMPILE/OMIT decisions were read from. */
    private static unchanged(file: ReadProjectFile): boolean {
        let mtimeMs: number;
        try {
            mtimeMs = fs.statSync(file.filePath).mtimeMs;
        } catch {
            return file.mtimeMs === MISSING;
        }
        return mtimeMs === file.mtimeMs && dependenciesUnchanged(file.conditionalDeps);
    }

    /**
     * #959 — where a project file is: in its project's folder, or else where the redirection
     * file places it, found as the Solution view finds it. Null when it is found nowhere. Asked
     * once per solution load: the answer, found or not, is kept in the store, once the server is
     * initialized and while the solution it was asked for is still the one loaded.
     */
    private async foundPath(
        store: ProjectFileStore,
        solution: unknown,
        solutionManager: SolutionManager,
        projectPath: string,
        sourceFile: { relativePath: string; name?: string },
    ): Promise<string | null> {
        const memoKey = `${projectPath}|${sourceFile.relativePath}`.toLowerCase();
        const known = store.foundPaths.get(memoKey);
        if (known !== undefined) return known.path;
        const inProjectFolder = path.join(projectPath, sourceFile.relativePath);
        let found: string | null = null;
        try {
            if (fs.existsSync(inProjectFolder)) {
                found = inProjectFolder;
            } else {
                const fileName = sourceFile.name || path.basename(sourceFile.relativePath);
                // #329: the file's own path is the owner anchor, as for the Solution view's ask.
                const result = await solutionManager.findFileWithExtension(fileName, inProjectFolder);
                found = result.path && fs.existsSync(result.path) ? result.path : null;
            }
        } catch {
            found = null;
        }
        // Before the server is initialized the lookup may not be able to answer yet; and a query
        // that was waiting when the solution was loaded again must not answer for the new load.
        if (serverInitialized && store.solution === solution) {
            store.foundPaths.set(memoKey, { name: path.basename(sourceFile.relativePath).toLowerCase(), path: found });
        }
        return found;
    }

    /**
     * #941 — reads a project file the editor does not have open into the store: tokenized here,
     * outside the token cache and its closed-file cache, and only its symbols kept. A file that
     * cannot be read is kept with no symbols and the date it was read at.
     */
    private readProjectFile(store: ProjectFileStore, solution: unknown, key: string, canonicalUri: string, filePath: string): ReadProjectFile {
        const file: ReadProjectFile = { canonicalUri, filePath, symbols: [], mtimeMs: MISSING };
        try {
            file.mtimeMs = fs.statSync(filePath).mtimeMs;
            // A project or other XML file is not tokenized, as TokenCache.getTokens does not.
            if (!TokenCache.isUntokenized(filePath)) {
                const text = readSourceText(filePath);
                const read = TokenCache.tokenizeSource(text, canonicalUri);
                file.conditionalDeps = read.conditionalDeps;
                const listed: ListedSymbol[] = [];
                this.flattenSymbols(this.symbolProvider.provideDocumentSymbols(read.tokens, canonicalUri), listed);
                file.symbols = listed.map(sym => {
                    const label = detached(sym.label);
                    return { ...sym, label, labelLower: label.toLowerCase(), container: detached(sym.container) };
                });
            }
        } catch (error) {
            logger.debug(`Unreadable project file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Before the server is initialized the symbol provider answers nothing: not kept. Nor is
        // what a query read for a solution that has since been loaded again.
        if (serverInitialized && store.solution === solution) store.files.set(key, file);
        return file;
    }

    private addMatches(listed: ListedSymbol[], uri: string, queryLower: string, results: SymbolInformation[]): void {
        for (const sym of listed) {
            if (!queryLower || sym.labelLower.includes(queryLower)) {
                results.push(SymbolInformation.create(sym.label, sym.kind, sym.range, uri, sym.container));
            }
        }
    }

    /** Every symbol Ctrl+T can list, depth first, each with the container it is listed with. */
    private flattenSymbols(
        symbols: ClarionDocumentSymbol[],
        out: ListedSymbol[],
        parentLabel?: string
    ): void {
        for (const sym of symbols) {
            const label = this.labelOf(sym);
            if (label !== undefined) {
                // A MAP or MODULE prototype's name is the bare label and its signature is in
                // detail, which is what tells overloads apart. Other details are descriptions
                // ("Global Procedure"), not declaration text.
                const signature = sym.detail?.trimStart().startsWith('(') ? sym.detail : undefined;
                const container = parentLabel ?? this.declarationText(sym, label) ?? signature;
                out.push({ label, labelLower: label.toLowerCase(), kind: sym.kind, range: sym.range, container });
            }
            if (sym.children && sym.children.length > 0) {
                this.flattenSymbols(
                    sym.children as ClarionDocumentSymbol[],
                    out,
                    label ?? parentLabel
                );
            }
        }
    }

    /**
     * #859 — the label a symbol is searched and listed by: the label the symbol provider
     * recorded (#864), since a symbol's own name is the Outline's display text
     * (`GROUP (Label),PRE(X)`, `Label LONG`, `Label ( LONG p )`). A symbol without a label,
     * such as a window control, keeps its text. Returns undefined for a
     * grouping node, which is not listed. (No "Functions" or "Methods" containers are
     * produced any more, so those names are real procedures and are listed.)
     */
    private labelOf(sym: ClarionDocumentSymbol): string | undefined {
        const label = symbolLabel(sym);
        if (label !== undefined) return label;
        return GROUPING_NODE.test(sym.name) ? undefined : sym.name;
    }

    /**
     * The display text without the label: `GROUP,PRE(X)`, `LONG`, `( LONG p )`. Undefined
     * for an empty parameter list, or when the text does not start with the label.
     */
    private declarationText(sym: ClarionDocumentSymbol, label: string): string | undefined {
        const bracketed = ` (${label})`;
        let text: string;
        if (sym.name.includes(bracketed)) {
            text = sym.name.replace(bracketed, '');
        } else if (sym.name.toLowerCase().startsWith(label.toLowerCase())) {
            text = sym.name.slice(label.length).trim();
        } else {
            return undefined;
        }
        return text && !/^\(\s*\)$/.test(text) ? text : undefined;
    }
}
