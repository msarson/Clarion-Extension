import { TextDocument } from 'vscode-languageserver-textdocument';
import { Position } from 'vscode-languageserver';
import { TokenCache } from '../TokenCache';
import { SolutionManager } from '../solution/solutionManager';
import { Token, TokenType } from '../tokenizer/TokenTypes';
import { TokenHelper } from './TokenHelper';
import { ScopeKind } from '../scope/ScopeTypes';
import { RedirectionFileParserServer } from '../solution/redirectionFileParserServer';
import { pathToCanonicalUri } from './UriUtils';
import { getCrossFileEpoch } from './crossFileEpoch';
import LoggerManager from '../logger';
import * as path from 'path';
import { resolvePrefixedName, prefixedNameStartsLine } from './PrefixChain';
import { isPrototypeName, MAP_STRUCTURE_KEYWORD } from './MapPrototypeRules';
import { isAttributeKeyword } from './AttributeKeywords';
import * as fs from 'fs';
import { readSourceText } from './SourceText'; // #879

const logger = LoggerManager.getLogger("ScopeAnalyzer");
logger.setLevel("error"); // Production: Only log errors

export type ScopeLevel = 'global' | 'module' | 'procedure' | 'routine';
export type ScopeType = 'global' | 'module-local' | 'procedure-local' | 'routine-local';

export interface ScopeInfo {
    type: ScopeLevel;
    containingProcedure?: Token;
    containingRoutine?: Token;
    memberModuleName?: string;
    isProgramFile: boolean;
    currentFile: string;
}

/**
 * Centralized scope analysis for Clarion language
 * Determines what scope a token/symbol is in and what it can access
 */
export class ScopeAnalyzer {
    private redirectionParser: RedirectionFileParserServer;
    // Cache for INCLUDE file tokens with modification time tracking
    private includeFileCache: Map<string, { tokens: Token[], mtime: number }> = new Map();
    // hover-floor — result cache for getMapTokensWithIncludes. Building it runs a
    // per-include statSync + redirection-resolution loop over (on a generated
    // module) dozens of callout INCs, and it is called TWICE per proc-call hover
    // (findMapDeclaration + findProcedureImplementation) and re-ran the whole disk
    // loop every hover — ~180ms each on a taxed VM disk (the ~700ms floor). Keyed
    // by host uri+version+MAP line; the cross-file epoch (#340 watcher / #355 drift)
    // clears it on any workspace change, the contract every other cross-file memo uses.
    private mapIncludesCache: Map<string, { tokens: Token[]; epoch: number }> = new Map();

    constructor(
        private tokenCache: TokenCache,
        private solutionManager: SolutionManager | null
    ) {
        this.redirectionParser = new RedirectionFileParserServer();
    }

    /**
     * Get scope information for a token at a specific location
     * @param document The document containing the token
     * @param position Position in the document
     * @returns Scope information or null if not determinable
     */
    getTokenScope(document: TextDocument, position: Position): ScopeInfo | null {
        const tokens = this.tokenCache.getTokens(document);
        if (!tokens || tokens.length === 0) {
            return null;
        }

        const isProgramFile = this.isProgramFile(tokens);
        const memberModuleName = this.getMemberModuleName(tokens);

        // Issue #233 Stage 2: derive the containing scope from the canonical ScopeResolver
        // (innermost, Rule-1 aware) instead of the former independent FIRST-match range scans.
        // For a routine-body line this yields the routine plus its enclosing procedure, matching
        // the previous ScopeInfo shape; for overlapping/nested ranges it is strictly more correct.
        const node = this.tokenCache.getStructure(document).getScopeResolver().resolveScopeAt(position.line);
        let containingProcedure: Token | undefined;
        let containingRoutine: Token | undefined;
        if (node.kind === ScopeKind.Routine) {
            containingRoutine = node.token ?? undefined;
            containingProcedure = node.parent?.token ?? undefined;
        } else if (node.kind === ScopeKind.Procedure || node.kind === ScopeKind.Method) {
            containingProcedure = node.token ?? undefined;
        }

        // Determine scope level
        let scopeLevel: ScopeLevel;
        if (containingRoutine) {
            scopeLevel = 'routine';
        } else if (containingProcedure) {
            scopeLevel = 'procedure';
        } else if (memberModuleName) {
            scopeLevel = 'module';
        } else {
            scopeLevel = 'global';
        }

        return {
            type: scopeLevel,
            containingProcedure,
            containingRoutine,
            memberModuleName,
            isProgramFile,
            currentFile: document.uri
        };
    }

    /**
     * Determine what scope a symbol was declared in
     * @param symbol The token representing the symbol
     * @param document The document containing the symbol
     * @returns The scope type of the symbol
     */
    getSymbolScope(symbol: Token, document: TextDocument): ScopeType {
        logger.info(`🔍 getSymbolScope called for symbol: "${symbol.value}" at line ${symbol.line}`);
        
        const scopeInfo = this.getTokenScope(document, { line: symbol.line, character: symbol.start });
        
        if (!scopeInfo) {
            logger.info(`⚠️ No scope info found for symbol "${symbol.value}", returning 'global'`);
            return 'global';
        }

        logger.info(`📍 Basic scope info: type=${scopeInfo.type}, isProgramFile=${scopeInfo.isProgramFile}, memberModuleName=${scopeInfo.memberModuleName}`);

        // Check if symbol might be declared in a MAP INCLUDE file
        // This is important for procedures declared in MAP INCLUDE files
        const tokens = this.tokenCache.getTokens(document);
        if (tokens) {
            logger.info(`🗺️ Checking MAP scope level for "${symbol.value}"...`);
            const mapScope = this.getMapScopeLevel(symbol, tokens, document);
            if (mapScope !== null) {
                logger.info(`✅ Found in MAP with scope: ${mapScope}`);
                return mapScope;
            }
            logger.info(`❌ Symbol "${symbol.value}" not found in any MAP (including INCLUDEs)`);
        }

        // Map ScopeLevel to ScopeType
        const scopeType = (() => {
            switch (scopeInfo.type) {
                case 'routine':
                    return 'routine-local';
                case 'procedure':
                    return 'procedure-local';
                case 'module':
                    return 'module-local';
                case 'global':
                default:
                    return 'global';
            }
        })();
        
        logger.info(`📊 Final scope type for "${symbol.value}": ${scopeType}`);
        return scopeType;
    }

    /**
     * Determine the scope level of a MAP containing a symbol
     * Checks both direct MAP declarations and symbols from MAP INCLUDE files
     * @param symbol The symbol token (could be from document or from an INCLUDE)
     * @param tokens All tokens from the document
     * @param document The document
     * @returns The scope type based on MAP location, or null if not in a MAP
     */
    private getMapScopeLevel(symbol: Token, tokens: Token[], document: TextDocument): ScopeType | null {
        logger.info(`🗺️ getMapScopeLevel: Searching for "${symbol.value}" in MAP blocks...`);
        
        // Find all MAP blocks in the document
        const mapStructures = TokenHelper.findMapStructures(tokens);

        logger.info(`📋 Found ${mapStructures.length} MAP blocks in document`);

        for (let i = 0; i < mapStructures.length; i++) {
            const mapToken = mapStructures[i];
            logger.info(`🔍 Checking MAP #${i + 1} at line ${mapToken.line}...`);
            
            const mapTokens = this.getMapTokensWithIncludes(mapToken, document, tokens);
            logger.info(`   Found ${mapTokens.length} total tokens in MAP (including INCLUDEs)`);
            
            // Check if our symbol is in this MAP's tokens (including INCLUDEs)
            // Match by value and type (procedure declarations)
            const matchingTokens = TokenHelper.findTokens(mapTokens, { value: symbol.value })
                .filter(t => t.subType === TokenType.MapProcedure || t.type === TokenType.Function);
            
            if (matchingTokens.length > 0) {
                logger.info(`✅ Found ${matchingTokens.length} matching token(s) for "${symbol.value}" in MAP #${i + 1}`);
                
                // Determine scope based on where the MAP is declared
                const mapScopeInfo = this.getTokenScope(document, { 
                    line: mapToken.line, 
                    character: mapToken.start 
                });
                
                if (!mapScopeInfo) {
                    logger.info(`⚠️ Could not determine MAP scope info, defaulting to global`);
                    return 'global';
                }
                
                logger.info(`📍 MAP scope info: type=${mapScopeInfo.type}, containingProcedure=${!!mapScopeInfo.containingProcedure}, memberModuleName=${mapScopeInfo.memberModuleName}, isProgramFile=${mapScopeInfo.isProgramFile}`);
                
                // MAP inside procedure -> procedure-local
                if (mapScopeInfo.containingProcedure) {
                    logger.info(`✅ MAP is inside PROCEDURE -> procedure-local`);
                    return 'procedure-local';
                }
                
                // MAP in MEMBER file -> module-local
                if (mapScopeInfo.memberModuleName) {
                    logger.info(`✅ MAP is in MEMBER file -> module-local`);
                    return 'module-local';
                }
                
                // MAP in PROGRAM file -> global
                if (mapScopeInfo.isProgramFile) {
                    logger.info(`✅ MAP is in PROGRAM file -> global`);
                    return 'global';
                }
                
                logger.info(`⚠️ Could not determine specific scope, defaulting to global`);
                return 'global';
            }
        }
        
        logger.info(`❌ Symbol "${symbol.value}" not found in any MAP (including INCLUDEs)`);
        // Symbol not found in any MAP (including INCLUDEs)
        return null;
    }

    /**
     * Check if a reference at one location can access a declaration at another
     * @param referenceLocation Where the symbol is being used
     * @param declarationLocation Where the symbol was declared
     * @param referenceDocument Document containing the reference
     * @param declarationDocument Document containing the declaration
     * @returns True if access is allowed
     */
    canAccess(
        referenceLocation: Position,
        declarationLocation: Position,
        referenceDocument: TextDocument,
        declarationDocument: TextDocument
    ): boolean {
        // Get scope info for both locations
        const refScope = this.getTokenScope(referenceDocument, referenceLocation);
        const declScope = this.getTokenScope(declarationDocument, declarationLocation);

        if (!refScope || !declScope) {
            return false;
        }

        // Different files - check cross-file visibility rules
        if (referenceDocument.uri !== declarationDocument.uri) {
            // Rule 1: Global symbols in PROGRAM file are accessible everywhere
            if (declScope.type === 'global' && declScope.isProgramFile) {
                return true;
            }

            // Rule 1b (#339): a global-scope declaration in a HEADER-LESS file
            // (no PROGRAM, no MEMBER — a pure data include like Globals.inc, or
            // equates.clw-style implicit-global files) takes the scope of its
            // inclusion site. Resolvers only reach such declarations through a
            // legal data-scope include chain (#334), so the reachability is
            // already established — and hover surfaces them, so F12/FAR must
            // agree (#319 rule).
            if (declScope.type === 'global' && !declScope.isProgramFile && !declScope.memberModuleName) {
                return true;
            }

            // Rule 2: Module-local symbols are NOT visible cross-file
            if (declScope.type === 'module') {
                return false;
            }
            
            // Rule 3: Procedure-local and routine-local are NEVER visible cross-file
            if (declScope.type === 'procedure' || declScope.type === 'routine') {
                return false;
            }
            
            // Default: deny cross-file access
            return false;
        }

        // Same file — global and module data are always visible within the file/module.
        if (declScope.type === 'global' || declScope.type === 'module') {
            return true;
        }

        // Procedure- and routine-local visibility is decided by the reference's VISIBLE SCOPE
        // CHAIN (Issue #233, Rules 3–5): the set of scopes reachable from the reference,
        // innermost → outermost. This is what makes a Local Derived Method see its declaring
        // procedure's locals (Rule 4) and a ROUTINE see its enclosing procedure's locals (Rule 3),
        // while still denying access to unrelated procedures/routines.
        const refChain = this.tokenCache
            .getStructure(referenceDocument)
            .getScopeResolver()
            .getVisibleScopeChain(referenceLocation.line);

        if (declScope.type === 'procedure') {
            // Visible iff the declaring procedure is one of the reference's visible scopes
            // (same procedure, one of its routines, or a Local Derived Method of it).
            const declProcLine = declScope.containingProcedure?.line;
            return refChain.some(n => n.token != null && n.token.line === declProcLine);
        }

        if (declScope.type === 'routine') {
            // Routine-local data is visible only from the exact same routine.
            const declRoutineLine = declScope.containingRoutine?.line;
            return refChain.some(n => n.kind === ScopeKind.Routine && n.token?.line === declRoutineLine);
        }

        return false;
    }

    /**
     * Get all files that can see a symbol based on its scope
     * @param symbol The symbol token
     * @param declaringFile Path to file where symbol is declared
     * @returns Array of file paths that can access this symbol
     */
    async getVisibleFiles(symbol: Token, declaringFile: string): Promise<string[]> {
        // Try to get document for the declaring file to determine scope
        const document = await this.getDocumentFromUri(declaringFile);
        if (!document) {
            // Can't determine scope without document - return declaring file only
            return [declaringFile];
        }
        
        // Determine symbol scope
        const symbolScope = this.getSymbolScope(symbol, document);
        
        // Case 1: Global symbol in PROGRAM file
        if (symbolScope === 'global') {
            const scopeInfo = this.getTokenScope(document, { 
                line: symbol.line, 
                character: symbol.start 
            });
            
            if (scopeInfo?.isProgramFile) {
                // Global in PROGRAM - visible in ALL files
                if (this.solutionManager) {
                    return this.getAllProjectFiles();
                } else {
                    // No solution loaded - just declaring file
                    return [declaringFile];
                }
            }
        }
        
        // Case 2: Module-local, procedure-local, routine-local
        // These are ONLY visible in declaring file
        return [declaringFile];
    }

    /**
     * Get document from URI - attempts to use SolutionManager
     * @param uri Document URI
     * @returns TextDocument or null if not found
     */
    private async getDocumentFromUri(uri: string): Promise<TextDocument | null> {
        // Check if SolutionManager has the document
        if (this.solutionManager) {
            for (const project of this.solutionManager.solution.projects) {
                // Convert URI to file path for lookup
                const filePath = uri.replace('file:///', '').replace(/\//g, '\\');
                const doc = project.getTextDocumentByPath?.(filePath);
                if (doc) {
                    return doc;
                }
            }
        }
        
        // Without SolutionManager, we can't get documents for unopened files
        return null;
    }

    /**
     * Get all project source files from SolutionManager
     * @returns Array of file URIs
     */
    private getAllProjectFiles(): string[] {
        if (!this.solutionManager) {
            return [];
        }
        
        const allFiles: string[] = [];
        
        for (const project of this.solutionManager.solution.projects) {
            for (const sourceFile of project.sourceFiles) {
                // sourceFile.relativePath is relative to project.path
                // Need to construct full URI
                const fullPath = `${project.path}\\${sourceFile.relativePath}`;
                // Convert to canonical URI (5b42b29b — keeps cache keys aligned)
                const uri = pathToCanonicalUri(fullPath);
                allFiles.push(uri);
            }
        }
        
        return allFiles;
    }

    private isProgramFile(tokens: Token[]): boolean {
        // #711 — asked on every hover; for a MEMBER module the answer is a walk of every token.
        const hit = ScopeAnalyzer.programFileMemo.get(tokens);
        if (hit && hit.length === tokens.length) return hit.isProgram;
        // PROGRAM at column 0 is tokenized as Label, not ClarionDocument
        const isProgram = tokens.some(token => 
            (token.type === TokenType.Label || token.type === TokenType.ClarionDocument) && 
            token.value.toUpperCase() === 'PROGRAM'
        );
        ScopeAnalyzer.programFileMemo.set(tokens, { length: tokens.length, isProgram });
        return isProgram;
    }
    private static programFileMemo = new WeakMap<Token[], { length: number; isProgram: boolean }>();

    private getMemberModuleName(tokens: Token[]): string | undefined {
        // MEMBER at column 0 is tokenized as Label, not ClarionDocument
        // and is tokenized as separate tokens: MEMBER ( 'ModuleName' )
        const memberIndex = tokens.findIndex(token =>
            (token.type === TokenType.Label || token.type === TokenType.ClarionDocument) &&
            token.value.toUpperCase() === 'MEMBER'
        );

        if (memberIndex >= 0 && memberIndex + 2 < tokens.length) {
            // Check if next token is ( and token after that is the string
            const parenToken = tokens[memberIndex + 1];
            const stringToken = tokens[memberIndex + 2];
            
            if (parenToken && parenToken.value === '(' && 
                stringToken && stringToken.type === TokenType.String) {
                // String token value includes the single quotes, remove them
                // Clarion only uses single quotes for strings
                return stringToken.value.replace(/^'|'$/g, '');
            }
        }

        return undefined;
    }

    // findContainingProcedure / findContainingRoutine removed in #233 Stage 2 — getTokenScope
    // now derives the containing scope from ScopeResolver.resolveScopeAt (see above).

    /**
     * Get tokens from a MAP block, including tokens from INCLUDEd files
     * PUBLIC method - can be used by other resolvers
     * @param mapToken The MAP structure token
     * @param document The document containing the MAP
     * @param tokens All tokens from the document
     * @returns Array of tokens including those from INCLUDEd files
     */
    public getMapTokensWithIncludes(mapToken: Token, document: TextDocument, tokens: Token[]): Token[] {
        const mapStartLine = mapToken.line;
        const mapEndLine = mapToken.finishesAt;
        
        logger.info(`   📦 getMapTokensWithIncludes: MAP from line ${mapStartLine} to ${mapEndLine}`);
        
        if (mapEndLine === undefined) {
            logger.info(`   ⚠️ MAP has no end line, returning empty array`);
            return [];
        }

        // hover-floor — serve the memoized merge when the host is unchanged and no
        // cross-file edit has bumped the epoch, so the expensive per-include statSync
        // loop runs once instead of twice-per-hover, every hover. Content is part of
        // the identity (the #340/#344 lesson: a reused uri+version with different text
        // — test fixtures, unsaved flows — must never serve the old merge).
        const epoch = getCrossFileEpoch();
        const hostText = document.getText();
        let hostHash = 5381;
        for (let i = 0; i < hostText.length; i += 64) hostHash = ((hostHash * 33) ^ hostText.charCodeAt(i)) >>> 0;
        const cacheKey = `${document.uri.toLowerCase()}|${document.version}|${hostText.length}|${hostHash}|${mapStartLine}`;
        const cachedMerge = this.mapIncludesCache.get(cacheKey);
        if (cachedMerge && cachedMerge.epoch === epoch) {
            return cachedMerge.tokens;
        }
        if (this.mapIncludesCache.size > 200) this.mapIncludesCache.clear();

        // Get tokens directly in the MAP block
        const mapTokens = TokenHelper.findTokens(tokens, {
            afterLine: mapStartLine,
            beforeLine: mapEndLine
        });

        logger.info(`   📄 Direct MAP tokens: ${mapTokens.length}`);

        // Find INCLUDE statements within MAP block
        const includeStatements = this.findIncludesInMap(mapTokens, document);
        logger.info(`   📁 Found ${includeStatements.length} INCLUDE statement(s) in MAP`);

        // Resolve and load tokens from each included file
        for (const includeInfo of includeStatements) {
            logger.info(`   🔍 Processing INCLUDE: "${includeInfo.filename}" at line ${includeInfo.line}`);
            const result = this.getTokensFromIncludedFileWithPath(includeInfo.filename, document.uri);
            if (result && result.tokens) {
                logger.info(`   ✅ Loaded ${result.tokens.length} tokens from "${includeInfo.filename}"`);
                // #593 — classify the include's prototypes HERE, because nothing else can.
                // DocumentStructure.processShorthandProcedures returns immediately when a file has
                // no MAP of its own, and an .inc holding prototypes under SECTION('PROTOTYPES') has
                // none — the includer supplies it. So these tokens arrived with no subType, and
                // every consumer that asks "is this a MAP declaration?" tests subType and saw
                // nothing. An include pulled into a MAP is MAP content by definition, so this is
                // where it becomes true.
                classifyIncludedPrototypes(result.tokens, includeInfo.section);
                // Tag each token with source file information
                result.tokens.forEach(token => {
                    token.sourceFile = result.resolvedPath;
                    token.sourceContext = {
                        isFromInclude: true,
                        includeFile: result.resolvedPath,
                        parentFile: document.uri
                    };
                });
                // Add included tokens to the map tokens
                // Note: We keep the original line numbers from the included file
                // but mark them as coming from an include for scope purposes
                mapTokens.push(...result.tokens);
            } else {
                logger.info(`   ❌ Could not load tokens from "${includeInfo.filename}"`);
            }
        }

        logger.info(`   📊 Total MAP tokens (with INCLUDEs): ${mapTokens.length}`);
        this.mapIncludesCache.set(cacheKey, { tokens: mapTokens, epoch });
        return mapTokens;
    }

    /**
     * Find INCLUDE statements within a MAP block
     * @param mapTokens Tokens inside the MAP block
     * @param document The source document
     * @returns Array of include file information
     */
    private findIncludesInMap(mapTokens: Token[], document: TextDocument): Array<{ filename: string, line: number, section?: string }> {
        const includes: Array<{ filename: string, line: number, section?: string }> = [];
        
        for (let i = 0; i < mapTokens.length; i++) {
            const token = mapTokens[i];
            
            // Look for INCLUDE keyword (may be TokenType.Directive or TokenType.Function)
            if (token.value.toUpperCase() === 'INCLUDE' && !token.inactiveByCondition) { // #807
                // Next tokens should be: ( 'filename' )
                if (i + 2 < mapTokens.length) {
                    const parenToken = mapTokens[i + 1];
                    const filenameToken = mapTokens[i + 2];
                    
                    if (parenToken.value === '(' && filenameToken.type === TokenType.String) {
                        // Remove quotes from filename
                        const filename = filenameToken.value.replace(/^'|'$/g, '');
                        // #593: the optional SECTION argument — INCLUDE('protos.inc','PROTOTYPES').
                        // It was read and discarded, which is why classification below could only
                        // ever be all-or-nothing. The compiler enforces it: calling a prototype
                        // declared under a DIFFERENT section fails with "Unknown procedure label"
                        // (proved by compiling test-programs/PrefixedPrototypeTest), so admitting
                        // every prototype in the file would contradict the language.
                        let section: string | undefined;
                        if (mapTokens[i + 3]?.value === ',' && mapTokens[i + 4]?.type === TokenType.String) {
                            section = mapTokens[i + 4].value.replace(/^'|'$/g, '');
                        }
                        includes.push({ filename, line: token.line, section });
                    }
                }
            }
        }
        
        return includes;
    }

    /**
     * Get tokens from an included file (returns tokens and resolved path)
     * @param filename The include filename (e.g., 'MAIN_PY1.INC')
     * @param sourceFileUri URI of the file containing the INCLUDE
     * @returns Object with tokens and resolved path, or null if not found
     */
    private getTokensFromIncludedFileWithPath(filename: string, sourceFileUri: string): { tokens: Token[], resolvedPath: string } | null {
        logger.info(`      🔎 Resolving INCLUDE file: "${filename}"`);
        
        // Convert URI to file path for redirection parser
        // IMPORTANT: Decode URI encoding (%3A -> :, %20 -> space, etc.)
        const decodedUri = decodeURIComponent(sourceFileUri);
        const sourceFilePath = decodedUri.replace('file:///', '').replace(/\//g, '\\');
        const sourceDir = path.dirname(sourceFilePath);
        
        logger.info(`      📂 Source file: ${sourceFilePath}`);
        logger.info(`      📂 Source dir: ${sourceDir}`);
        
        // Get fresh solution manager instance at runtime (not constructor time)
        // This ensures we have the latest loaded solution
        const solutionManager = this.solutionManager || SolutionManager.getInstance();
        
        // Initialize redirection parser with project path if available
        if (solutionManager && solutionManager.solution) {
            // Try each project's redirection parser — owner project first (#328).
            // Local reorder (not the shared util) to honour this class's injected
            // solutionManager instance.
            const orderedProjects = (() => {
                const list = [...solutionManager.solution.projects];
                const owner = solutionManager.findProjectForFile?.(sourceFilePath);
                return owner ? [owner, ...list.filter(pr => pr !== owner)] : list;
            })();
            for (const project of orderedProjects) {
                logger.info(`      🏗️ Trying project: ${project.name}`);
                const redirectionParser = project.getRedirectionParser();
                const resolved = redirectionParser.findFile(filename);
                if (resolved && resolved.path) {
                    logger.info(`      ✅ Resolved via project redirection: ${resolved.path}`);
                    const tokens = this.loadTokensFromFile(resolved.path);
                    return tokens ? { tokens, resolvedPath: resolved.path } : null;
                }
            }
            logger.info(`      ⚠️ Could not resolve via any project's redirection parser`);
        } else {
            logger.info(`      ⚠️ No solution manager/projects available`);
        }
        
        // Try relative to source file directory as fallback
        const fallbackPath = path.join(sourceDir, filename);
        logger.info(`      🔄 Trying fallback path: ${fallbackPath}`);
        
        if (fs.existsSync(fallbackPath)) {
            logger.info(`      ✅ Found file at fallback path`);
            const tokens = this.loadTokensFromFile(fallbackPath);
            return tokens ? { tokens, resolvedPath: fallbackPath } : null;
        }
        
        logger.info(`      ❌ File not found at fallback path either`);
        return null;
    }

    /**
     * Get tokens from an included file (legacy method for compatibility)
     * @param filename The include filename (e.g., 'MAIN_PY1.INC')
     * @param sourceFileUri URI of the file containing the INCLUDE
     * @returns Tokens from the included file, or null if not found
     */
    private getTokensFromIncludedFile(filename: string, sourceFileUri: string): Token[] | null {
        logger.info(`      🔎 Resolving INCLUDE file: "${filename}"`);
        
        // Convert URI to file path for redirection parser
        // IMPORTANT: Decode URI encoding (%3A -> :, %20 -> space, etc.)
        const decodedUri = decodeURIComponent(sourceFileUri);
        const sourceFilePath = decodedUri.replace('file:///', '').replace(/\//g, '\\');
        const sourceDir = path.dirname(sourceFilePath);
        
        logger.info(`      📂 Source file: ${sourceFilePath}`);
        logger.info(`      📂 Source dir: ${sourceDir}`);
        
        // Get fresh solution manager instance at runtime (not constructor time)
        // This ensures we have the latest loaded solution
        const solutionManager = this.solutionManager || SolutionManager.getInstance();
        
        // Initialize redirection parser with project path if available
        if (solutionManager && solutionManager.solution) {
            // Try each project's redirection parser — owner project first (#328).
            // Local reorder (not the shared util) to honour this class's injected
            // solutionManager instance.
            const orderedProjects = (() => {
                const list = [...solutionManager.solution.projects];
                const owner = solutionManager.findProjectForFile?.(sourceFilePath);
                return owner ? [owner, ...list.filter(pr => pr !== owner)] : list;
            })();
            for (const project of orderedProjects) {
                logger.info(`      🏗️ Trying project: ${project.name}`);
                const redirectionParser = project.getRedirectionParser();
                const resolved = redirectionParser.findFile(filename);
                if (resolved && resolved.path) {
                    logger.info(`      ✅ Resolved via project redirection: ${resolved.path}`);
                    return this.loadTokensFromFile(resolved.path);
                }
            }
            logger.info(`      ⚠️ Could not resolve via any project's redirection parser`);
        } else {
            logger.info(`      ⚠️ No solution manager/projects available`);
        }
        
        // Try relative to source file directory as fallback
        const fallbackPath = path.join(sourceDir, filename);
        logger.info(`      🔄 Trying fallback path: ${fallbackPath}`);
        
        if (fs.existsSync(fallbackPath)) {
            logger.info(`      ✅ Found file at fallback path`);
            return this.loadTokensFromFile(fallbackPath);
        }
        
        logger.info(`      ❌ File not found at fallback path either`);
        return null;
    }

    /**
     * Load and tokenize a file
     * @param filePath Full path to the file
     * @returns Tokens from the file, or null if unable to load
     */
    private loadTokensFromFile(filePath: string): Token[] | null {
        logger.info(`         💾 Loading tokens from file: ${filePath}`);
        
        try {
            if (!fs.existsSync(filePath)) {
                logger.info(`         ❌ File does not exist`);
                return null;
            }
            
            // Check file modification time for cache invalidation
            const stats = fs.statSync(filePath);
            const mtime = stats.mtimeMs;
            
            // Check if we have a valid cached version
            const cached = this.includeFileCache.get(filePath);
            if (cached && cached.mtime === mtime) {
                logger.info(`         ✅ Using cached tokens: ${cached.tokens.length} tokens`);
                return cached.tokens;
            }
            
            // Read file content
            const content = readSourceText(filePath);
            logger.info(`         📖 Read ${content.length} characters from file`);
            
            // Create a TextDocument for tokenization
            const fileUri = pathToCanonicalUri(filePath);
            const document = TextDocument.create(fileUri, 'clarion', 1, content);
            
            // Get tokens from cache (which will tokenize if not already cached)
            const tokens = this.tokenCache.getTokens(document);
            
            if (tokens) {
                logger.info(`         ✅ Tokenized file: ${tokens.length} tokens`);
                
                // #262: tokens from getTokens() are ALREADY processed — the tokenize
                // pipeline runs DocumentStructure.process(), which sets referencedFile
                // on MODULE/INCLUDE/LINK tokens. A previous no-op `new DocumentStructure`
                // construction here (never used, never process()ed) claimed to do this.

                // Cache the tokens with modification time
                this.includeFileCache.set(filePath, { tokens, mtime });
                
                // Log first few tokens for debugging
                const firstFew = tokens.slice(0, 5);
                firstFew.forEach((t, i) => {
                    logger.info(`            Token ${i}: type=${t.type}, subType=${t.subType}, value="${t.value}", line=${t.line}${t.referencedFile ? `, referencedFile="${t.referencedFile}"` : ''}`);
                });
            } else {
                logger.info(`         ❌ Tokenization returned null`);
            }
            
            return tokens || null;
        } catch (error) {
            logger.info(`         ❌ Error loading file: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    }
}

/**
 * #593 — mark the keyword-less prototypes of an INCLUDEd file as MAP declarations.
 *
 * The file has no MAP of its own, so `DocumentStructure.processShorthandProcedures` never ran over
 * it and every token arrived with no `subType`. An include pulled into a MAP *is* MAP content, so
 * this is the honest place to say so — it is not a patch over a missing edge, it is the edge.
 *
 * Scoped to `section` when the INCLUDE named one. That guard is the compiler's rule, not caution:
 * calling a prototype declared under a different section fails to compile with "Unknown procedure
 * label" (pinned by test-programs/PrefixedPrototypeTest), so admitting the whole file would make us
 * resolve names the compiler rejects. When the named section is absent, nothing is classified.
 *
 * The NAME comes from `resolvePrefixedName`, the same helper the in-file classifier (#597) and the
 * references provider (#600) use. A prefixed name arrives as one token or several depending on its
 * colon count and prefix length, and re-deriving that here is precisely how this family of bugs
 * keeps being reintroduced.
 */
export function classifyIncludedPrototypes(tokens: Token[], section?: string): void {
    const range = includedSectionLines(tokens, section);
    if (!range) return;   // the include names a section this file does not have
    const { lo, hi } = range;

    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.line <= lo || token.line >= hi) continue;
        if (token.type === TokenType.Comment || token.type === TokenType.String) continue;

        // Only the file's top level. A CLASS or GROUP in the same section declares members, not
        // prototypes.
        if (token.type === TokenType.Structure) { depth++; continue; }
        if (token.type === TokenType.EndStatement) { depth = Math.max(0, depth - 1); continue; }
        if (depth !== 0) continue;

        if (token.subType !== undefined || token.parent) continue;

        const prefixed = resolvePrefixedName(tokens, i);
        if (!isPrototypeName(prefixed.name) || MAP_STRUCTURE_KEYWORD.test(prefixed.name)) continue;
        if (isAttributeKeyword(prefixed.name)) continue;
        // The name must START its line, prefix chain included — the same load-bearing guard the
        // in-file classifier uses, and what separates a prototype from a parameter or an attribute.
        if (!prefixedNameStartsLine(tokens, i)) continue;

        // A prototype is the name, then a parameter list, an attribute tail, or nothing at all.
        const next = tokens[i + 1];
        if (next && next.line === token.line && next.value !== '(' && next.value !== ',') continue;

        token.subType = TokenType.MapProcedure;
        token.label = prefixed.name;
    }
}

/**
 * The lines of an INCLUDEd file that `INCLUDE('file','section')` brings in, as the open interval
 * (lo, hi): the whole file with no section, the lines after the SECTION line of that name up to
 * the next SECTION line, and null when the file has no section of that name (#593).
 */
export function includedSectionLines(tokens: Token[], section?: string): { lo: number; hi: number } | null {
    let lo = -1;
    let hi = Number.POSITIVE_INFINITY;

    if (section) {
        const want = section.toUpperCase();
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.type !== TokenType.Directive || t.value.toUpperCase() !== 'SECTION') continue;
            // The section name is the string literal on the SECTION line, however the parens
            // tokenize around it.
            const nameToken = tokens.slice(i + 1, i + 4).find(x => x.type === TokenType.String && x.line === t.line);
            if (!nameToken) continue;
            const name = nameToken.value.replace(/^['"]|['"]$/g, '').toUpperCase();
            if (lo === -1) {
                if (name === want) lo = t.line;
            } else if (t.line > lo) {
                hi = t.line;
                break;
            }
        }
        if (lo === -1) return null;
    }
    return { lo, hi };
}
