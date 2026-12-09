/**
 * CrossFileResolver - Handles cross-file lookups and resolution
 * Centralizes logic for finding declarations/implementations in parent files
 * Eliminates ~180-500 lines of duplication across providers
 */

import { Location } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token, TokenType } from '../ClarionTokenizer';
import { SolutionManager } from '../solution/solutionManager';
import { DocumentStructure } from '../DocumentStructure';
import { ProcedureSignatureUtils } from './ProcedureSignatureUtils';
import { ProcedureUtils } from './ProcedureUtils';
import { TokenCache } from '../TokenCache';
import { procedureNameRange } from './ProcedureNameRange'; // #689
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { pathToCanonicalUri } from './UriUtils';
import LoggerManager from '../logger';
import * as fs from 'fs';
import * as path from 'path';
import { clarionSourceCandidates, moduleTargetMatchesFile } from './ClarionSourceNaming';
import { ScopeAnalyzer } from './ScopeAnalyzer';
import { readSourceText } from './SourceText'; // #879
import { logicalLine } from './ClassMemberScan'; // #853

const logger = LoggerManager.getLogger("CrossFileResolver");
logger.setLevel("error");

export interface MapDeclarationResult {
    token: Token;
    file: string;
    line: number;
    location: Location;
    /** #948 — how many prototypes of the name the parent's whole MAP holds, where the lookup counted them: one means not overloaded. */
    prototypes?: number;
}

export interface GlobalVariableResult {
    token: Token;
    file: string;
    line: number;
    location: Location;
}

export class CrossFileResolver {
    /** #593 — the include-aware MAP merge, the same one hover uses. */
    private readonly scopeAnalyzer: ScopeAnalyzer;
    private solutionManager: SolutionManager | null;
    private tokenCache: TokenCache;

    constructor(tokenCache: TokenCache) {
        this.solutionManager = SolutionManager.getInstance();
        this.tokenCache = tokenCache;
        this.scopeAnalyzer = new ScopeAnalyzer(tokenCache, this.solutionManager);
    }

    /**
     * #117 B1 — behavior-neutral cross-file CONTENT loader shared by the diagnostics
     * providers. Prefers live TokenCache text (open files with unsaved edits) over
     * disk, falls back to `fs.readFileSync`, and fails open (returns `undefined`) on
     * any error. This dedupes ONLY the cache-first/disk-fallback content load — each
     * caller keeps its own downstream (StructureDiagnostics: `new ClarionTokenizer().
     * tokenize()` sync; MapDeclarationDiagnostics V2a: `TextDocument` + cached
     * `tokenCache.getTokens()` async; V2b: `.split('\n')` line read). A `Token[]`
     * helper could NOT be behavior-neutral across those three downstreams.
     *
     * Static (over a passed `tokenCache`) so callers needn't hold a CrossFileResolver
     * instance. CrossFileResolver's own equivalent idiom (the `getDocumentText(uri) ??
     * fs.readFileSync` reads in resolveMapDeclaration / global-variable lookups) can
     * migrate onto this later — separate follow-up, not #117 B1.
     */
    public static loadExternalFileContent(
        tokenCache: TokenCache,
        uri: string | undefined,
        fsPath: string,
        getLiveText?: (fsPath: string) => string | null | undefined
    ): string | undefined {
        try {
            // #197 live-doc-first tier: prefer the live editor buffer for OPEN files
            // (keyed by FSPATH so it reuses the server's getOpenDocumentContent(absPath)
            // resolver and is robust to URI-encoding drift). Falls through to the
            // TokenCache text, then disk. `??` so an empty live buffer ('') is returned
            // as-is rather than masking it with stale disk. Open+dirty files clear the
            // cache (onDidChangeContent) → without this tier the loader read stale disk.
            return getLiveText?.(fsPath)
                ?? (uri ? tokenCache.getDocumentText(uri) : undefined)
                ?? TokenCache.getInstance().diskText(fsPath); // #937: the text the closed-file cache holds, else the file
        } catch {
            return undefined;
        }
    }

    /**
     * #162 B1 — shared cross-file TOKEN loader for diagnostics. Uses the same
     * live-buffer/cache/disk policy as `loadExternalFileContent`, then tokenizes
     * through TokenCache so downstream diagnostics get the same token surface they
     * already consume today.
     */
    public static loadExternalFileTokens(
        tokenCache: TokenCache,
        uri: string | undefined,
        fsPath: string,
        getLiveText?: (fsPath: string) => string | null | undefined
    ): { content: string; tokens: Token[]; uri: string } | undefined {
        // #937: text the editor holds (its buffer, or the open-document map's) is tokenized
        // under the file's uri as before, since that file is open. Text read from disk is
        // of a closed file: its tokens come from the date-checked closed-file cache and the
        // file is not registered. A closed-file document for a buffer would pair the
        // buffer's text with the tokens of the saved file.
        let content: string | null | undefined;
        let fromDisk = false;
        try {
            content = getLiveText?.(fsPath) ?? (uri ? tokenCache.getDocumentText(uri) : undefined);
            if (content === null || content === undefined) {
                content = tokenCache.diskText(fsPath);
                fromDisk = true;
            }
        } catch {
            return undefined;
        }

        const resolvedUri = uri ?? pathToCanonicalUri(fsPath);
        const doc = fromDisk
            ? tokenCache.closedFileDocument(resolvedUri, content)
            : TextDocument.create(resolvedUri, 'clarion', 1, content);
        const tokens = tokenCache.getTokens(doc);
        return { content, tokens, uri: resolvedUri };
    }

    /**
     * Resolves a filename to an absolute path using RedirectionParser
     * Tries solution-wide redirection first, then falls back to relative path
     * @param filename Unresolved filename (from MEMBER, MODULE, INCLUDE, etc.)
     * @param currentDocumentUri URI of the current document (for relative path fallback)
     * @returns Resolved absolute path or null
     */
    public async resolveFile(filename: string, currentDocumentUri: string): Promise<string | null> {
        logger.info(`Resolving file: ${filename}`);

        // #447 — `MEMBER('TestUString')` without an extension is the idiomatic form;
        // the compiler infers `.clw`. Neither route below could resolve it: the
        // redirection masks are extension-based, so `*.clw` cannot match a bare
        // name, and the relative probe looks for a literal extension-less file. The
        // whole of findMapDeclarationInMemberFile then bailed at its first step and
        // every procedure in the module was reported as undeclared — while F12,
        // which has other strategies, navigated to the very declaration the warning
        // denied. Same defect as #395 fixed in IncludeVerifier, in a second site.
        //
        // Candidates are tried in order, the name AS GIVEN first, so nothing that
        // resolves today changes. Both callers of this method resolve a MEMBER
        // parent, which is why `.clw` is the right inference here.
        //
        // #449 — moved onto the shared rule once the same defect turned up in the
        // relationship graph and the MAP self-declaration check.
        const candidates = clarionSourceCandidates(filename);

        // Try solution-wide redirection first - owner project first (#328).
        // Local reorder (not the shared util) to honour the injected manager.
        if (this.solutionManager && this.solutionManager.solution) {
            const fromFsPath = decodeURIComponent(currentDocumentUri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const list = [...this.solutionManager.solution.projects];
            const owner = this.solutionManager.findProjectForFile?.(fromFsPath);
            const orderedProjects = owner ? [owner, ...list.filter(pr => pr !== owner)] : list;
            for (const project of orderedProjects) {
                const redirectionParser = project.getRedirectionParser();
                for (const candidate of candidates) {
                    const resolved = redirectionParser.findFile(candidate);
                    if (resolved && resolved.path && fs.existsSync(resolved.path)) {
                        logger.info(`✅ Resolved via redirection: ${resolved.path}`);
                        return resolved.path;
                    }
                }
            }
        }

        // Fallback to relative path
        const currentDir = path.dirname(
            decodeURIComponent(currentDocumentUri.replace('file:///', '')).replace(/\//g, '\\')
        );
        for (const candidate of candidates) {
            const relativePath = path.join(currentDir, candidate);
            if (fs.existsSync(relativePath)) {
                const resolvedPath = path.resolve(relativePath);
                logger.info(`✅ Resolved via relative path: ${resolvedPath}`);
                return resolvedPath;
            }
        }

        logger.info(`❌ Could not resolve file: ${filename}`);
        return null;
    }

    /**
     * Finds MAP declaration in MEMBER parent file
     * Searches parent file for MAP block with MODULE pointing back to current file
     * @param procName Procedure name to find
     * @param memberFile Parent file from MEMBER('filename')
     * @param currentDocument Current document (implementation file)
     * @param signature Optional signature for overload matching
     * @param containingProcedure Optional — when set, only search MAP blocks inside this procedure (local MAP scope)
     * @returns MAP declaration result or null
     */
    public async findMapDeclarationInMemberFile(
        procName: string,
        memberFile: string,
        currentDocument: TextDocument,
        signature?: string,
        containingProcedure?: string
    ): Promise<MapDeclarationResult | null> {
        try {
            logger.info(`Finding MAP declaration for ${procName} in MEMBER file ${memberFile}`);

            // Resolve MEMBER file path
            const resolvedPath = await this.resolveFile(memberFile, currentDocument.uri);
            if (!resolvedPath) {
                return null;
            }

            // Get current filename for reverse lookup
            const currentFileName = path.basename(currentDocument.uri);
            logger.info(`Searching for MAP MODULE('${currentFileName}') in ${resolvedPath}`);

            // Read parent file — prefer live TokenCache content over stale disk
            const resolvedUri = pathToCanonicalUri(resolvedPath);
            const normalizedResolved = resolvedPath.toLowerCase().replace(/\\/g, '/');
            const liveUri = this.tokenCache.getAllCachedUris().find(uri => {
                const uriPath = decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).toLowerCase().replace(/\\/g, '/');
                return uriPath === normalizedResolved;
            });
            // #937: a closed-file document. The editor's entry answers for a file that is open;
            // for a closed one the text is the closed-file cache's, read when the file changes.
            const parentDoc = this.tokenCache.closedFileDocumentFor(liveUri ?? resolvedUri)
                ?? this.tokenCache.closedFileDocument(liveUri ?? resolvedUri, readSourceText(resolvedPath));
            const content = parentDoc.getText();
            const parentTokens = await this.tokenCache.getTokens(parentDoc);

            // Use cached DocumentStructure to find MAP blocks
            const documentStructure = this.tokenCache.getStructure(parentDoc);
            const mapBlocks = documentStructure.getMapBlocks();

            if (mapBlocks.length === 0) {
                logger.info(`No MAP blocks found in ${memberFile}`);
                return null;
            }

            // Search each MAP for MODULE pointing to current file
            for (const mapBlock of mapBlocks) {
                const mapStart = mapBlock.line;
                const mapEnd = mapBlock.finishesAt;

                if (mapEnd === undefined) continue;

                // When containingProcedure is specified, use FRG to check if this MAP
                // belongs to the expected procedure (local MAP scope).
                if (containingProcedure) {
                    const graph = FileRelationshipGraph.getInstance();
                    const currentFilePath = decodeURIComponent(currentDocument.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\').toLowerCase();
                    const moduleEdges = graph.getModuleDeclarants(currentFilePath);
                    const fromFile = normalizedResolved;
                    const matchingEdge = moduleEdges.find(e =>
                        e.fromFile === fromFile &&
                        e.containingProcedure?.toUpperCase() === containingProcedure.toUpperCase()
                    );
                    if (!matchingEdge) {
                        logger.info(`⏭️ Skipping MAP at line ${mapStart} — not inside procedure '${containingProcedure}'`);
                        continue;
                    }
                    // Verify this MAP block contains the MODULE edge's line (if known)
                    if (matchingEdge.fromLine !== undefined &&
                        (matchingEdge.fromLine < mapStart || matchingEdge.fromLine > mapEnd)) {
                        logger.info(`⏭️ Skipping MAP at line ${mapStart} — MODULE edge line ${matchingEdge.fromLine} outside this MAP`);
                        continue;
                    }
                }

                // Find MODULE blocks in this MAP
                const moduleBlocks = parentTokens.filter(t =>
                    t.type === TokenType.Structure &&
                    t.value.toUpperCase() === 'MODULE' &&
                    t.line > mapStart &&
                    t.line < mapEnd
                );

                for (const moduleBlock of moduleBlocks) {
                    // Find MODULE token with referencedFile on same line
                    const moduleToken = parentTokens.find(t =>
                        t.line === moduleBlock.line &&
                        t.value.toUpperCase() === 'MODULE' &&
                        t.referencedFile
                    );

                    // Check if this MODULE points to our current file.
                    // #450 — `MODULE('member')` names member.clw; the comparison has to
                    // infer the extension or the parent's MAP never matches this file.
                    if (moduleToken?.referencedFile &&
                        moduleTargetMatchesFile(moduleToken.referencedFile, currentFileName)) {
                        logger.info(`✅ Found MODULE('${moduleToken.referencedFile}') pointing to current file`);

                        // Find procedure declaration in this MODULE block
                        const moduleStart = moduleBlock.line;
                        const moduleEnd = moduleBlock.finishesAt;

                        if (moduleEnd === undefined) continue;

                        // Look for MapProcedure tokens matching procName
                        const procedureDecls = parentTokens.filter(t =>
                            t.line > moduleStart &&
                            t.line < moduleEnd &&
                            (t.subType === TokenType.MapProcedure || t.subType === TokenType.Function) &&
                            (t.label?.toLowerCase() === procName.toLowerCase() ||
                                t.value.toLowerCase() === procName.toLowerCase())
                        );

                        if (procedureDecls.length === 0) {
                            logger.info(`Procedure ${procName} not found in this MODULE block`);
                            continue;
                        }

                        // If only one, return it
                        if (procedureDecls.length === 1) {
                            const decl = procedureDecls[0];
                            logger.info(`✅ Found MAP declaration at line ${decl.line}`);
                            const location = Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(decl, content.split(/\r?\n/)[decl.line])) /* #689 */;
                            return {
                                token: decl,
                                file: resolvedPath,
                                line: decl.line,
                                location
                            };
                        }

                        // Multiple declarations - use overload resolution, by an implementation's
                        // header only (ProcedureUtils.isProcedureHeader). #952: a call line (Go to Definition and Go to
                        // Implementation pass one) yields no parameter types, which matched the
                        // overload that takes none; the first is the answer for a call, and the
                        // callers' typed pick (#948) chooses among the overloads from there.
                        if (signature && ProcedureUtils.isProcedureHeader(signature)) {
                            logger.info(`Found ${procedureDecls.length} overloaded declarations, using signature matching`);
                            const lines = content.split('\n');
                            const implParams = ProcedureSignatureUtils.extractImplementationParameterTypes(signature, true);

                            for (const decl of procedureDecls) {
                                const declSignature = logicalLine(lines, decl.line).trim(); // #853: a continued overload whole
                                const declParams = ProcedureSignatureUtils.extractParameterTypes(declSignature);

                                if (ProcedureSignatureUtils.parametersMatch(implParams, declParams)) {
                                    logger.info(`✅ Found matching overload at line ${decl.line}`);
                                    const location = Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(decl, content.split(/\r?\n/)[decl.line])) /* #689 */;
                                    return {
                                        token: decl,
                                        file: resolvedPath,
                                        line: decl.line,
                                        location
                                    };
                                }
                            }
                        }

                        // Fallback to first declaration
                        const decl = procedureDecls[0];
                        logger.info(`Returning first declaration at line ${decl.line}`);
                        const location = Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(decl, content.split(/\r?\n/)[decl.line])) /* #689 */;
                        return {
                            token: decl,
                            file: resolvedPath,
                            line: decl.line,
                            location
                        };
                    }
                }
            }

            logger.info(`❌ No MAP MODULE('${currentFileName}') found in ${memberFile}`);
            logger.info(`🔄 Fallback: Searching parent file MAP directly for ${procName}`);
            
            // Fallback: Search parent file MAP directly (not just MODULE references)
            //
            // #593 cause 3 — this used to filter `parentTokens` by the MAP's line range, i.e. the
            // parent's OWN tokens, so a prototype the parent's MAP pulls in with
            // INCLUDE(file,'SECTION') was never among the candidates. Hover found such a
            // declaration and F12 did not, purely because hover goes through the include-aware
            // MapProcedureResolver and this path did not. getMapTokensWithIncludes is that merge,
            // and it is the same call hover makes — including its memoized result, so this costs a
            // cache hit rather than another disk walk.
            const parentMapBlocks = documentStructure.getMapBlocks();
            for (const mapBlock of parentMapBlocks) {
                const mergedMapTokens = this.scopeAnalyzer.getMapTokensWithIncludes(mapBlock, parentDoc, parentTokens);
                const mapTokens = mergedMapTokens.filter(t =>
                    (t.subType === TokenType.MapProcedure || t.subType === TokenType.Function) &&
                    (t.label?.toLowerCase() === procName.toLowerCase() ||
                        t.value.toLowerCase() === procName.toLowerCase())
                );

                if (mapTokens.length > 0) {
                    const token = mapTokens[0];
                    // #948 — every line of this MAP, its included files too, that may declare
                    // the name: a bare prototype in an included file is not among mapTokens.
                    const declaringLines = new Set(mergedMapTokens
                        .filter(t => t.label?.toLowerCase() === procName.toLowerCase() ||
                            (t.type === TokenType.Function && t.value.toLowerCase() === procName.toLowerCase()))
                        .map(t => `${t.sourceFile ?? ''}|${t.line}`));
                    // A token carried in by an INCLUDE belongs to the INCLUDED file, and its line
                    // number is that file's. Reporting it against the parent would send F12 to
                    // whatever happens to sit at that line in the parent — a plausible-looking
                    // wrong answer, which is worse than the miss this replaces.
                    const declaringPath = token.sourceFile ?? resolvedPath;
                    logger.info(`✅ Found ${procName} in parent MAP at ${declaringPath}:${token.line}`);
                    // #689: the canonical URI (#251) and the name's own range.
                    let lineText: string | undefined;
                    try { lineText = this.tokenCache.diskText(declaringPath).split(/\r?\n/)[token.line]; } catch { /* range from the token alone */ }
                    const location = Location.create(pathToCanonicalUri(declaringPath), procedureNameRange(token, lineText));
                    return {
                        token,
                        file: declaringPath,
                        line: token.line,
                        location,
                        // The count is this MAP's alone: with another MAP in the parent it may
                        // be short of the name's prototypes, and none is given.
                        prototypes: parentMapBlocks.length === 1 ? Math.max(mapTokens.length, declaringLines.size) : undefined
                    };
                }
            }
            
            logger.info(`❌ Procedure ${procName} not found in parent MAP either`);

            // FRG fallback: another file (e.g. a sibling MEMBER file) may declare the MODULE
            // pointing to us. This handles local MAPs at file-level inside a MEMBER file —
            // the MODULE is NOT in the PROGRAM's global MAP, it's in the sibling MEMBER file.
            const graph2 = FileRelationshipGraph.getInstance();
            if (graph2.isBuilt) {
                const currentFileLower = decodeURIComponent(currentDocument.uri.replace(/^file:\/\/\//i, ''))
                    .replace(/\\/g, '/').toLowerCase();
                const declarants = graph2.getModuleDeclarants(currentFileLower);
                for (const edge of declarants) {
                    if (edge.fromFile === normalizedResolved) continue; // already searched above
                    logger.info(`🔄 FRG fallback: searching ${edge.fromFile} for ${procName}`);
                    const result = await this.searchDeclarantFileForMapDeclaration(
                        edge.fromFile, currentFileName, procName, signature, edge.containingProcedure
                    );
                    if (result) {
                        logger.info(`✅ Found via FRG fallback in ${edge.fromFile}`);
                        return result;
                    }
                }
            }
            return null;

        } catch (error) {
            logger.error(`Error searching MEMBER file: ${error}`);
            return null;
        }
    }

    /**
     * Finds a global variable in the MEMBER parent file
     * Searches parent file for global variable (label at column 0, before first CODE)
     * @param variableName Variable name to find
     * @param memberFile Parent file from MEMBER('filename')
     * @param currentDocument Current document
     * @returns Global variable result or null
     */
    public async findGlobalVariableInMemberFile(
        variableName: string,
        memberFile: string,
        currentDocument: TextDocument
    ): Promise<GlobalVariableResult | null> {
        try {
            logger.info(`Finding global variable ${variableName} in MEMBER file ${memberFile}`);

            // Resolve MEMBER file path
            const resolvedPath = await this.resolveFile(memberFile, currentDocument.uri);
            if (!resolvedPath) {
                return null;
            }

            // Read parent file — prefer live TokenCache content over stale disk
            const resolvedUri2 = pathToCanonicalUri(resolvedPath);
            const normalizedResolved2 = resolvedPath.toLowerCase().replace(/\\/g, '/');
            const liveUri2 = this.tokenCache.getAllCachedUris().find(uri => {
                const uriPath = decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).toLowerCase().replace(/\\/g, '/');
                return uriPath === normalizedResolved2;
            });
            const parentDoc = this.tokenCache.closedFileDocumentFor(liveUri2 ?? resolvedUri2) // #937
                ?? this.tokenCache.closedFileDocument(liveUri2 ?? resolvedUri2, readSourceText(resolvedPath));
            const parentTokens = await this.tokenCache.getTokens(parentDoc);

            // Use cached DocumentStructure to find global variables
            const documentStructure = this.tokenCache.getStructure(parentDoc);
            const firstCodeMarker = documentStructure.getFirstCodeMarker();
            const globalScopeEndLine = firstCodeMarker ? firstCodeMarker.line : Number.MAX_SAFE_INTEGER;

            // Search for global variable
            const globalVar = parentTokens.find(t =>
                t.type === TokenType.Label &&
                t.start === 0 &&
                t.line < globalScopeEndLine &&
                t.value.toLowerCase() === variableName.toLowerCase()
            );

            if (globalVar) {
                logger.info(`✅ Found global variable ${variableName} at line ${globalVar.line}`);
                const location = Location.create(pathToCanonicalUri(resolvedPath), { // #689: canonical URI (#251)
                    start: { line: globalVar.line, character: globalVar.start },
                    end: { line: globalVar.line, character: globalVar.start + globalVar.value.length }
                });
                return {
                    token: globalVar,
                    file: resolvedPath,
                    line: globalVar.line,
                    location
                };
            }

            logger.info(`❌ Global variable ${variableName} not found in ${memberFile}`);
            return null;

        } catch (error) {
            logger.error(`Error searching for global variable in MEMBER file: ${error}`);
            return null;
        }
    }

    /**
     * Searches a file (identified by its FRG-normalised path) for a MAP/MODULE declaration.
     * Used as a fallback when the primary MEMBER file doesn't contain the expected MODULE.
     *
     * @param frgFilePath   Lowercase forward-slash absolute path (FRG storage format)
     * @param currentFileName  Basename of the current file to match against MODULE('…')
     * @param procName      Procedure name to find
     * @param signature     Optional signature for overload resolution
     * @param containingProcedure  When set, only search MAPs whose parent token label matches
     */
    private async searchDeclarantFileForMapDeclaration(
        frgFilePath: string,
        currentFileName: string,
        procName: string,
        signature?: string,
        containingProcedure?: string
    ): Promise<MapDeclarationResult | null> {
        try {
            const osDiskPath = frgFilePath.replace(/\//g, path.sep);
            const resolvedUri = pathToCanonicalUri(osDiskPath);

            // Prefer live TokenCache content
            const liveUri = this.tokenCache.getAllCachedUris().find(uri => {
                const uriPath = decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).toLowerCase().replace(/\\/g, '/');
                return uriPath === frgFilePath;
            });

            if (!liveUri && !fs.existsSync(osDiskPath)) return null;

            const docUri = liveUri ?? resolvedUri;
            const doc = this.tokenCache.closedFileDocumentFor(docUri) // #937
                ?? this.tokenCache.closedFileDocument(docUri, readSourceText(osDiskPath));
            const content = doc.getText();
            const tokens = await this.tokenCache.getTokens(doc);
            const structure = this.tokenCache.getStructure(doc);
            const mapBlocks = structure.getMapBlocks();

            for (const mapBlock of mapBlocks) {
                const mapStart = mapBlock.line;
                const mapEnd = mapBlock.finishesAt;
                if (mapEnd === undefined) continue;

                // When containingProcedure is set, filter to MAPs inside that procedure
                if (containingProcedure) {
                    const parentLabel = mapBlock.parent?.label;
                    if (!parentLabel || parentLabel.toUpperCase() !== containingProcedure.toUpperCase()) {
                        continue;
                    }
                }

                // Find MODULE blocks in this MAP
                const moduleBlocks = tokens.filter(t =>
                    t.type === TokenType.Structure &&
                    t.value.toUpperCase() === 'MODULE' &&
                    t.line > mapStart &&
                    t.line < mapEnd
                );

                for (const moduleBlock of moduleBlocks) {
                    const moduleToken = tokens.find(t =>
                        t.line === moduleBlock.line &&
                        t.value.toUpperCase() === 'MODULE' &&
                        t.referencedFile
                    );
                    if (!moduleToken?.referencedFile) continue;
                    // #450 — same inference as the sibling check above.
                    if (!moduleTargetMatchesFile(moduleToken.referencedFile, currentFileName)) continue;

                    const moduleStart = moduleBlock.line;
                    const moduleEnd = moduleBlock.finishesAt;
                    if (moduleEnd === undefined) continue;

                    const procedureDecls = tokens.filter(t =>
                        t.line > moduleStart &&
                        t.line < moduleEnd &&
                        (t.subType === TokenType.MapProcedure || t.subType === TokenType.Function) &&
                        (t.label?.toLowerCase() === procName.toLowerCase() ||
                            t.value.toLowerCase() === procName.toLowerCase())
                    );

                    if (procedureDecls.length === 0) continue;

                    let decl = procedureDecls[0];
                    // #952 — as above: a procedure header, never a call line.
                    if (signature && procedureDecls.length > 1 && ProcedureUtils.isProcedureHeader(signature)) {
                        const lines = content.split('\n');
                        const implParams = ProcedureSignatureUtils.extractImplementationParameterTypes(signature, true);
                        for (const d of procedureDecls) {
                            const declParams = ProcedureSignatureUtils.extractParameterTypes(logicalLine(lines, d.line).trim()); // #853
                            if (ProcedureSignatureUtils.parametersMatch(implParams, declParams)) {
                                decl = d;
                                break;
                            }
                        }
                    }

                    const location = Location.create(pathToCanonicalUri(osDiskPath), procedureNameRange(decl, content.split(/\r?\n/)[decl.line])) /* #251, #689 */;
                    return { token: decl, file: osDiskPath, line: decl.line, location };
                }
            }

            return null;
        } catch (error) {
            logger.error(`Error in searchDeclarantFileForMapDeclaration: ${error}`);
            return null;
        }
    }
}
