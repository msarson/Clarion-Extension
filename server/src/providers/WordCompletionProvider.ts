import { CompletionItem, CompletionItemKind } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Position } from 'vscode-languageserver';
import * as path from 'path';
import { TokenCache } from '../TokenCache';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer, StructureDeclarationInfo } from '../utils/StructureDeclarationIndexer';
import { Token, TokenType } from '../tokenizer/TokenTypes';
import { TokenHelper } from '../utils/TokenHelper';
import { ScopeResolver } from '../scope/ScopeResolver';
import { BuiltinFunctionService } from '../utils/BuiltinFunctionService';
import { DataTypeService } from '../utils/DataTypeService';
import { ControlService } from '../utils/ControlService';
import { AttributeService } from '../utils/AttributeService';
import { DirectiveService } from '../utils/DirectiveService';
import { resolveViaProjectRedirection } from '../utils/RedirectionResolution';
import LoggerManager from '../logger';
import { resolveMemberHeader } from '../utils/MemberHeaderResolver';
import { DeclaredValueParser } from '../tokenizer/DeclaredValueParser';

const logger = LoggerManager.getLogger("WordCompletionProvider");
// Completion timing breakdown — emitted only for a slow request, so it stays readable in a user's log.
const perfLogger = LoggerManager.getLogger("WordCompletionProvider.Perf", 'perf');
const SLOW_COMPLETION_MS = 150;

/** #565 — one recorded PROGRAM global symbol, with everything add() receives. */
interface ProgramGlobalSymbol {
    label: string;
    kind: CompletionItemKind;
    detail?: string;
    documentation?: string;
    typeText?: string;
}

/** One data-section INCLUDE of the PROGRAM, with the token array its globals were read from. */
interface ProgramIncludeTokens {
    path: string;
    tokens: Token[];
}

/** #565 — the recorded PROGRAM globals, and the INCLUDEs whose tokens they depend on. */
interface ProgramGlobals {
    symbols: ProgramGlobalSymbol[];
    includes: ProgramIncludeTokens[];
}
logger.setLevel("error");

/**
 * Minimum typed characters before project-wide EQUATEs and types join the candidate list.
 * The document's own declarations are never gated this way.
 */
const PROJECT_INDEX_MIN_PREFIX = 2;

/** Upper bound on project-wide EQUATEs added to a single completion response. */
const PROJECT_EQUATE_LIMIT = 300;

/** Upper bound on project-wide types; separate, so a run of EQUATEs cannot crowd them out. */
const PROJECT_TYPE_LIMIT = 300;

/**
 * Completion ordering tiers (#555). Lower sorts first.
 *
 * The provider previously set no `sortText` at all, so the client sorted every
 * candidate alphabetically against every other one and a project-wide EQUATE
 * could outrank a local variable on a shared prefix by pure alphabetical luck.
 *
 * Every candidate gets a tier, including the static catalogs. Leaving any of
 * them unstamped would not preserve their position: the client compares an
 * unstamped item's `label` against a stamped item's `sortText`, and since
 * digits precede letters, every unstamped candidate would sink below every
 * stamped one.
 */
const SORT_TIER = {
    /** Locals, parameters, and this document's own EQUATEs. */
    LOCAL: 10,
    /** Module and PROGRAM data reached from a MEMBER file. */
    PROGRAM_DATA: 20,
    /** MAP procedures and file-level GlobalProcedures. */
    PROCEDURE: 30,
    /** Project-wide declaration index entries — see collectProjectEquates and collectProjectTypes. */
    PROJECT_INDEX: 40,
    /** Keywords, built-ins, data types, controls, attributes, directives. */
    CATALOG: 50,
} as const;

type SortTier = typeof SORT_TIER[keyof typeof SORT_TIER];

/**
 * `sortText` for one candidate: zero-padded tier, then the label. Padded so a
 * tier past 9 cannot sort between 1 and 2, and lowercased because Clarion is
 * case-insensitive — `MyConst` and `myconst` must not swap places.
 *
 * Two digits: the tiers above are spaced by ten, so there is room for nine more
 * between any two existing ones and the ceiling is 99.
 */
function tierSortText(tier: SortTier, label: string): string {
    return `${tier.toString().padStart(2, '0')}_${label.toLowerCase()}`;
}

/**
 * Provides general word/identifier completion for Clarion.
 *
 * Called when the user types a partial identifier (no dot trigger).
 * Surfaces in-scope symbols at the cursor position:
 *   - Callable procedures: local MAP, module-level MAP, PROGRAM-file MAP, file GlobalProcedures
 *   - Variables/Labels: procedure-local data section, routine sees parent procedure data section,
 *     MethodImplementation sees enclosing GlobalProcedure data section, global labels
 *   - Parameters: parsed from the PROCEDURE(...) signature
 *   - Constants/equates
 *
 * MAP INCLUDE file procedures are resolved via ScopeAnalyzer.getMapTokensWithIncludes.
 */
export class WordCompletionProvider {
    private tokenCache: TokenCache;
    private scopeAnalyzer: ScopeAnalyzer;
    private builtinService = BuiltinFunctionService.getInstance();
    private dataTypeService = DataTypeService.getInstance();
    private controlService = ControlService.getInstance();
    private attributeService = AttributeService.getInstance();
    private directiveService = DirectiveService.getInstance();

    constructor(tokenCache: TokenCache, scopeAnalyzer: ScopeAnalyzer) {
        this.tokenCache = tokenCache;
        this.scopeAnalyzer = scopeAnalyzer;
    }

    /**
     * Returns completion candidates for the word prefix at the cursor position.
     * @param document The active document
     * @param position Cursor position (post-character)
     * @param partial Word fragment already typed (empty = show all)
     */
    async provide(document: TextDocument, position: Position, partial: string): Promise<CompletionItem[]> {
        try {
            const startedAt = Date.now();
            const step: Record<string, number> = {};
            let mark = startedAt;
            const lap = (name: string) => { const now = Date.now(); step[name] = now - mark; mark = now; };
            const tokens = this.tokenCache.getTokens(document);
            if (!tokens || tokens.length === 0) return [];
            lap('tokens_ms');

            const scope = this.scopeAnalyzer.getTokenScope(document, position);
            lap('scope_ms');

            // Build a set of lines that have a PROCEDURE or ROUTINE keyword on them.
            // Label tokens on these lines are the procedure/routine *names*, not variables.
            // A ROUTINE keyword token is classified `type: Keyword` and carries its
            // routine-ness in `subType` (DocumentStructure.handleRoutineToken) — the
            // `type` comparison this used to make was never once true.
            const procDeclLines = new Set<number>();
            for (const t of tokens) {
                if (TokenHelper.isProcedureOrFunction(t) || t.subType === TokenType.Routine) {
                    procDeclLines.add(t.line);
                }
            }

            // Accumulated candidates: key = uppercase label, value = CompletionItem.
            // One item per label; for overloaded procedures/methods the detail field
            // accumulates all signatures so users see every variant at completion
            // time (#125 — Mark's "present all" framing; no args typed yet so no
            // arg-classification possible).
            const seen = new Map<string, CompletionItem>();

            const isOverloadable = (k?: CompletionItemKind): boolean =>
                k === CompletionItemKind.Function || k === CompletionItemKind.Method;

            const add = (
                label: string,
                kind: CompletionItemKind,
                detail?: string,
                documentation?: string,
                typeText?: string,
                tier: SortTier = SORT_TIER.CATALOG
            ) => {
                const key = label.toUpperCase();
                if (!seen.has(key)) {
                    // #555: the tier that claims a label first also fixes its rank.
                    // That is the same first-writer-wins rule the rest of this
                    // closure already follows, and the collectors run in priority
                    // order, so a local declaration keeps its place over a
                    // project-wide one of the same name.
                    const item: CompletionItem = { label, kind, sortText: tierSortText(tier, label) };
                    if (detail) item.detail = detail;
                    if (documentation) item.documentation = documentation;
                    // #508: the declared type sits right after the label in the list (LONG, STRING(30), KEY(ORD:ID))
                    if (typeText) item.labelDetails = { detail: ` ${typeText}` };
                    seen.set(key, item);
                    return;
                }
                const existing = seen.get(key)!;
                if (detail && existing.detail && isOverloadable(kind) && isOverloadable(existing.kind)
                    && !existing.detail.split('\n').includes(detail)) {
                    existing.detail = `${existing.detail}\n${detail}`;
                } else if (detail && !existing.detail) {
                    existing.detail = detail;
                }
                if (documentation && !existing.documentation) existing.documentation = documentation;
            };

            /** #555 — `add` bound to one tier, for handing to a collector. */
            const addIn = (tier: SortTier) =>
                (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) =>
                    add(label, kind, detail, documentation, typeText, tier);

            // ----------------------------------------------------------------
            // A. Callable procedures
            // ----------------------------------------------------------------
            await this.collectProcedures(tokens, document, scope?.containingProcedure, scope?.containingRoutine, addIn(SORT_TIER.PROCEDURE));
            lap('procedures_ms');

            // ----------------------------------------------------------------
            // A2. Routines of the enclosing procedure (#592)
            // ----------------------------------------------------------------
            for (const routine of this.getRoutinesInScope(document, position.line)) {
                add(routine.label, CompletionItemKind.Method, routine.detail, routine.documentation, undefined, SORT_TIER.LOCAL);
            }
            lap('routines_ms');

            // ----------------------------------------------------------------
            // B. Equates — must run before variables so user EQUATEs land as
            //    CompletionItemKind.Constant rather than the bare Variable
            //    entry that collectVariables would otherwise produce.
            // ----------------------------------------------------------------
            await this.collectEquates(document, partial, addIn(SORT_TIER.LOCAL), addIn(SORT_TIER.PROJECT_INDEX));
            lap('equates_ms');

            // ----------------------------------------------------------------
            // C. Variables / Labels
            // ----------------------------------------------------------------
            this.collectVariables(tokens, scope, position, procDeclLines, addIn(SORT_TIER.LOCAL));
            lap('variables_ms');
            this.collectModuleIncludeGlobals(tokens, document, addIn(SORT_TIER.PROGRAM_DATA));
            lap('module_includes_ms');
            this.collectProgramGlobalDataSymbols(tokens, document, addIn(SORT_TIER.PROGRAM_DATA));
            lap('program_globals_ms');

            // ----------------------------------------------------------------
            // D. Parameters from PROCEDURE(...) signature
            // ----------------------------------------------------------------
            if (scope?.containingProcedure) {
                this.collectParameters(document, scope.containingProcedure, addIn(SORT_TIER.LOCAL));
            }
            // If inside a routine, also collect parent procedure parameters
            if (scope?.containingRoutine && scope.containingProcedure) {
                this.collectParameters(document, scope.containingProcedure, addIn(SORT_TIER.LOCAL));
            }

            // ----------------------------------------------------------------
            // D2. Types declared elsewhere in the project. After every nearer collector:
            // the first to claim a label fixes its kind and rank.
            // ----------------------------------------------------------------
            await this.collectProjectTypes(document, partial, seen, addIn(SORT_TIER.PROJECT_INDEX));
            lap('project_types_ms');

            // ----------------------------------------------------------------
            // E. Container structures (WINDOW, APPLICATION, REPORT) + controls
            // — collected before keywords so richer JSON entries take priority
            // ----------------------------------------------------------------
            this.collectControls(seen);

            // ----------------------------------------------------------------
            // E2. Attributes — context-aware: filter by control/structure type
            // ----------------------------------------------------------------
            this.collectAttributes(document, position, seen);

            // ----------------------------------------------------------------
            // E3. Compiler directives (INCLUDE, MEMBER, OMIT, etc.) — collected
            // before keywords so directive descriptions take priority
            // ----------------------------------------------------------------
            this.collectDirectives(seen);

            // ----------------------------------------------------------------
            // F. Language keywords (skipped if already in seen from JSON)
            // ----------------------------------------------------------------
            this.collectKeywords(seen);

            // ----------------------------------------------------------------
            // G. Built-in functions (from clarion-builtins.json)
            // ----------------------------------------------------------------
            this.collectBuiltins(seen);

            // ----------------------------------------------------------------
            // H. Data types (from clarion-datatypes.json)
            // ----------------------------------------------------------------
            this.collectDataTypes(seen);

            // #555: the catalogs above (controls, attributes, directives,
            // keywords, built-ins, data types) write straight into `seen`,
            // bypassing add(), so they carry no tier yet. Stamp the catalog
            // tier on whatever is still unstamped — an item left without a
            // `sortText` would be ranked by its label against everyone else's
            // `sortText`, which puts it below every tiered candidate.
            for (const item of seen.values()) {
                if (!item.sortText) {
                    item.sortText = tierSortText(SORT_TIER.CATALOG, String(item.label));
                }
            }
            lap('catalogs_ms');
            const total = Date.now() - startedAt;
            if (total >= SLOW_COMPLETION_MS) {
                perfLogger.perf("WordCompletion slow", {
                    ms: total, ...step, candidates: seen.size, partial,
                    uri: document.uri.split('/').pop() ?? '',
                });
            }

            // ----------------------------------------------------------------
            // Filter by prefix
            // ----------------------------------------------------------------
            if (!partial) return Array.from(seen.values());
            if (partial.includes(':')) {
                const colonIdx = partial.lastIndexOf(':');
                const typedQualifier = partial.substring(0, colonIdx);
                const fullQualifier = typedQualifier + ':';
                const typedSuffix = partial.substring(colonIdx + 1);
                const typedSuffixUpper = typedSuffix.toUpperCase();

                // Qualifier mode: only return symbols that actually belong to the
                // typed qualifier (e.g. TGLO:*). This prevents unrelated symbols
                // from appearing when a specific prefix is requested.
                // Method is here for the generated `Module::RoutineName` routine labels
                // (#592): a colon in the partial routes every candidate through this
                // branch, so a kind filter of Variable|Constant alone dropped those
                // routines the moment the user typed the qualifier. Nothing else leaks
                // in — a candidate still has to start with the typed qualifier, and a
                // CLASS method's label is a bare name.
                const qualifierMatches = Array.from(seen.values())
                    .filter(item =>
                        (item.kind === CompletionItemKind.Variable ||
                         item.kind === CompletionItemKind.Constant ||
                         item.kind === CompletionItemKind.Struct ||
                         item.kind === CompletionItemKind.Class ||
                         item.kind === CompletionItemKind.Interface ||
                         item.kind === CompletionItemKind.Method)
                    )
                    .filter(item => {
                        const label = String(item.label);
                        if (!label.toUpperCase().startsWith(fullQualifier.toUpperCase())) return false;
                        const qualifierTail = label.substring(fullQualifier.length);
                        return qualifierTail.toUpperCase().startsWith(typedSuffixUpper);
                    });

                // If both split and canonical nested forms are present for the same
                // trailing segment (e.g. TGLO:TGLO + TGLO:GLO:TGLO), prefer the
                // canonical nested form and drop the split artifact.
                const nestedTailLastSegments = new Set(
                    qualifierMatches
                        .map(item => String(item.label).substring(fullQualifier.length))
                        .filter(tail => tail.includes(':'))
                        .map(tail => tail.substring(tail.lastIndexOf(':') + 1).toUpperCase())
                );

                // #507: the list shows the field name (what follows the typed qualifier)
                // and carries the qualified name as detail. VS Code's word at the cursor
                // stops at the colon, so a bare label is a plain prefix match for the typed
                // letters; the qualified name stays visible in the detail column.
                return qualifierMatches
                    .filter(item => {
                        const tail = String(item.label).substring(fullQualifier.length);
                        if (tail.includes(':')) return true;
                        return !nestedTailLastSegments.has(tail.toUpperCase());
                    })
                    .map(item => {
                        const qualified = String(item.label);
                        const qualifierTail = qualified.substring(fullQualifier.length);
                        const remainder = qualifierTail.substring(typedSuffix.length);
                        return {
                            ...item,
                            label: qualifierTail,
                            detail: qualified,
                            labelDetails: { ...(item.labelDetails ?? {}), description: qualified },
                            insertText: remainder,
                        };
                    });
            }

            const up = partial.toUpperCase();
            const filtered = Array.from(seen.values()).filter(c => (c.label as string).toUpperCase().startsWith(up));
            return filtered;

        } catch (err) {
            logger.error(`WordCompletionProvider error: ${err instanceof Error ? err.message : String(err)}`);
            return [];
        }
    }

    // -------------------------------------------------------------------------
    // A. Procedures
    // -------------------------------------------------------------------------

    private async collectProcedures(
        tokens: Token[],
        document: TextDocument,
        containingProc: Token | undefined,
        containingRoutine: Token | undefined,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string) => void
    ): Promise<void> {
        this.collectProceduresFromTokens(tokens, document, containingProc, add);

        // Use FileRelationshipGraph to find the PROGRAM file for this MEMBER file.
        // All procedures declared in ANY MODULE in the program's MAP are globally
        // accessible — the module/DLL name is irrelevant for completion purposes.
        const graph = FileRelationshipGraph.getInstance();
        graph.ensureNoSolutionGraphForDocument(document);
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        // #893: the same module → PROGRAM lookup the globals use, so a module that takes its
        // MEMBER from an INCLUDEd shim finds its PROGRAM here too. Its token walk also follows a
        // shim INCLUDEd by a shim (up to MAX_SHIM_HOPS); the graph lookups elsewhere go one hop.
        const programPath = this.resolveProgramViaMember(tokens, currentPath, graph);

        if (programPath) {
            const result = this.getTokensForFile(programPath);
            if (result && result.tokens.length > 0) {
                this.collectProceduresFromTokens(result.tokens, result.doc, undefined, add);
            }
        }
    }

    /**
     * The tokens of another file, and a document for its line text: what the editor holds
     * when the file is open there, and otherwise the closed-file cache's, which is bounded,
     * checks the file's date and registers nothing in the open-document map (#941). The
     * token array is the same one from ask to ask while the file is unchanged and its entry
     * is held, which is what the lists remembered per token array below rely on.
     */
    private getTokensForFile(filePath: string): { tokens: Token[], doc: TextDocument } | null {
        try {
            const doc = this.tokenCache.closedFileDocumentFor('file:///' + filePath.replace(/\\/g, '/'));
            return doc ? { tokens: this.tokenCache.getTokens(doc), doc } : null;
        } catch {
            return null;
        }
    }

    private collectProceduresFromTokens(
        tokens: Token[],
        sourceDoc: TextDocument,
        containingProc: Token | undefined,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string) => void
    ): void {
        // Find all MAP tokens
        const mapTokens = tokens.filter(t =>
            t.type === TokenType.Structure && t.value.toUpperCase() === 'MAP'
        );

        for (const mapToken of mapTokens) {
            const isLocalMap = mapToken.parent !== undefined &&
                TokenHelper.isProcedureOrFunction(mapToken.parent) &&
                (mapToken.parent.subType === TokenType.GlobalProcedure ||
                 mapToken.parent.subType === TokenType.MethodImplementation);

            if (isLocalMap) {
                // Only include local MAP procedures if cursor is inside the owning procedure
                if (!containingProc || mapToken.parent!.line !== containingProc.line) continue;
            }

            // Collect MapProcedure tokens from this MAP (including INCLUDE'd MAPs). The host is the
            // MAP's own file: the merge is memoized by host and MAP line, and INCLUDEs resolve
            // against the host, so the PROGRAM's MAP must not be passed the module (#907).
            const mapContent = this.scopeAnalyzer.getMapTokensWithIncludes(mapToken, sourceDoc, tokens);
            for (const t of mapContent) {
                if (t.subType === TokenType.MapProcedure && t.label) {
                    const info = this.extractProcedureInfo(t, sourceDoc);
                    add(t.label, CompletionItemKind.Function, info.detail, info.documentation);
                }
            }
        }

        // GlobalProcedure labels in the same file
        for (const t of tokens) {
            if (t.subType === TokenType.GlobalProcedure && t.label) {
                const info = this.extractProcedureInfo(t, sourceDoc);
                add(t.label, CompletionItemKind.Function, info.detail, info.documentation);
            }
        }

        // Class member methods (MethodDeclaration subType) — surfaces class methods
        // for completion alongside MAP procedures + globals. Detail field accumulates
        // overload signatures via the `add` lambda's overload-aware merge (#125).
        for (const t of tokens) {
            if (t.subType === TokenType.MethodDeclaration && t.label) {
                const info = this.extractProcedureInfo(t, sourceDoc);
                add(t.label, CompletionItemKind.Method, info.detail, info.documentation);
            }
        }
    }

    // -------------------------------------------------------------------------
    // A2. Routines
    // -------------------------------------------------------------------------

    /**
     * ROUTINE labels callable from `line`, innermost scope first (#592).
     *
     * Routines were the one callable kind completion never offered, although
     * hover, F12, Ctrl+F12 and CodeLens have all resolved them since #264. The
     * scope chain here is `getRoutineHostingScopes` — the same chain
     * `findScopedRoutineToken` walks — so what completion offers and what F12 on
     * the inserted name finds agree by construction, including the local derived
     * method case (Rule 4) where a method also reaches its declaring procedure's
     * routines.
     *
     * A routine label legally repeats across procedures, so only the hosting
     * chain's own routines are candidates. Where an inner scope repeats an outer
     * scope's name the inner one wins and the outer is dropped rather than
     * merged: that is what `DO` would actually reach, and two routines are never
     * overloads of each other the way two procedures can be.
     *
     * Public because `DO` completion returns these alone — see
     * CompletionProvider.handleDoRoutineCompletion.
     */
    public getRoutinesInScope(
        document: TextDocument,
        line: number
    ): { label: string; detail: string; documentation: string }[] {
        const structure = this.tokenCache.getStructure(document);
        const scopes = TokenHelper.getRoutineHostingScopes(structure, line);
        if (scopes.length === 0) return [];

        // Owner line -> depth in the chain, so each routine costs ONE parent lookup
        // rather than one per scope. Two scopes in a chain cannot share a line.
        const depthByOwnerLine = new Map<number, number>();
        scopes.forEach((scope, depth) => depthByOwnerLine.set(scope.line, depth));

        const byDepth: Token[][] = scopes.map(() => []);
        for (const routine of structure.findRoutines()) {
            if (!routine.label) continue;
            const owner = TokenHelper.getParentScopeOfRoutine(structure, routine);
            const depth = owner === undefined ? undefined : depthByOwnerLine.get(owner.line);
            if (depth === undefined) continue;
            byDepth[depth].push(routine);
        }

        const claimed = new Set<string>();
        const result: { label: string; detail: string; documentation: string }[] = [];
        for (let depth = 0; depth < byDepth.length; depth++) {
            const ownerName = scopes[depth].label ?? scopes[depth].value;
            for (const routine of byDepth[depth]) {
                const key = routine.label!.toUpperCase();
                if (claimed.has(key)) continue;
                claimed.add(key);
                result.push({
                    label: routine.label!,
                    detail: 'ROUTINE',
                    documentation: `Routine in ${ownerName}`,
                });
            }
        }
        return result;
    }

    // -------------------------------------------------------------------------
    // B. Variables / Labels
    // -------------------------------------------------------------------------

    private collectVariables(
        tokens: Token[],
        scope: ReturnType<ScopeAnalyzer['getTokenScope']>,
        position: Position,
        procDeclLines: Set<number>,
        add: (label: string, kind: CompletionItemKind, detail?: string) => void
    ): void {
        const isLabel = (t: Token) =>
            (t.type === TokenType.Label || t.type === TokenType.Variable) &&
            t.start === 0 &&
            !t.isStructureField &&
            (!t.parent || t.parent.type !== TokenType.Structure) &&
            !procDeclLines.has(t.line);

        const inferredProcedure = this.findEnclosingToken(tokens, position.line, t => TokenHelper.isProcedureOrFunction(t));
        const inferredRoutine = this.findEnclosingToken(tokens, position.line, t => t.subType === TokenType.Routine);

        const containingProc = scope?.containingProcedure ?? inferredProcedure;
        const containingRoutine = scope?.containingRoutine ?? inferredRoutine;

        // Issue #233 (Rule 4): resolve a Local Derived Method's declaring procedure
        // deterministically (the procedure whose LOCAL data declared its class) rather than
        // guessing the owner by token range.
        const resolver = ScopeResolver.forTokens(tokens); // #711

        if (containingRoutine) {
            // Routine-local data section
            const routineEnd = containingRoutine.executionMarker?.line ?? containingRoutine.finishesAt ?? Number.MAX_SAFE_INTEGER;
            for (const t of tokens) {
                if (isLabel(t) && t.line > containingRoutine.line && t.line < routineEnd) {
                    add(t.value, CompletionItemKind.Variable, t.type === TokenType.Variable ? 'variable' : undefined);
                }
            }
            this.collectPrefixedFieldsInRange(tokens, containingRoutine.line, routineEnd, add);

            // Routines also see parent procedure locals (Clarion scope rule)
            if (containingProc) {
                this.collectProcLocals(tokens, containingProc, procDeclLines, add);
                this.collectProcPrefixedFields(tokens, containingProc, add);

                // Routine inside a MethodImplementation also sees the enclosing
                // GlobalProcedure data section.
                if (containingProc.subType === TokenType.MethodImplementation) {
                    const ownerGlobal = resolver.findDeclaringProcedureForMethod(containingProc);
                    if (ownerGlobal) {
                        this.collectProcLocals(tokens, ownerGlobal, procDeclLines, add);
                        this.collectProcPrefixedFields(tokens, ownerGlobal, add);
                    }
                }
            }
            // And file-level globals/equates
            this.collectGlobalLabels(tokens, procDeclLines, isLabel, add);
            this.collectGlobalPrefixedFields(tokens, add);
            return;
        }

        if (containingProc) {
            // Determine if cursor is inside a local MethodImplementation
            const isInMethodImpl = containingProc.subType === TokenType.MethodImplementation;

            this.collectProcLocals(tokens, containingProc, procDeclLines, add);
            this.collectProcPrefixedFields(tokens, containingProc, add);

            // MethodImplementation shares the enclosing GlobalProcedure's locals
            if (isInMethodImpl) {
                const ownerGlobal = resolver.findDeclaringProcedureForMethod(containingProc);
                if (ownerGlobal) {
                    this.collectProcLocals(tokens, ownerGlobal, procDeclLines, add);
                    this.collectProcPrefixedFields(tokens, ownerGlobal, add);
                }
            }

            // Also collect file-level labels (global equates, constants declared before first proc)
            this.collectGlobalLabels(tokens, procDeclLines, isLabel, add);
            this.collectGlobalPrefixedFields(tokens, add);
            return;
        }

        // Global scope: collect Label tokens before the first procedure
        this.collectGlobalLabels(tokens, procDeclLines, isLabel, add);
        this.collectGlobalPrefixedFields(tokens, add);
    }

    /** Fallback scope inference from token ranges when ScopeAnalyzer has partial context. */
    private findEnclosingToken(
        tokens: Token[],
        line: number,
        predicate: (t: Token) => boolean
    ): Token | undefined {
        let best: Token | undefined;
        for (const t of tokens) {
            if (!predicate(t)) continue;
            const end = t.finishesAt ?? Number.MAX_SAFE_INTEGER;
            if (line < t.line || line > end) continue;
            if (!best || t.line > best.line) best = t;
        }
        return best;
    }

    /** Collect Label tokens before the first procedure (file-level equates, constants, globals). */
    private collectGlobalLabels(
        tokens: Token[],
        procDeclLines: Set<number>,
        isLabel: (t: Token) => boolean,
        add: (label: string, kind: CompletionItemKind, detail?: string) => void
    ): void {
        const firstProcLine = tokens.find(t =>
            TokenHelper.isProcedureOrFunction(t) &&
            (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation)
        )?.line ?? Number.MAX_SAFE_INTEGER;

        for (const t of tokens) {
            if (isLabel(t) && t.line < firstProcLine) {
                add(t.value, CompletionItemKind.Variable);
            }
        }
    }

    /** Collect PRE-qualified structure fields in global scope as Prefix:Field labels. */
    private collectGlobalPrefixedFields(
        tokens: Token[],
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => void
    ): void {
        const firstProcLine = tokens.find(t =>
            TokenHelper.isProcedureOrFunction(t) &&
            (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation)
        )?.line ?? Number.MAX_SAFE_INTEGER;
        this.collectCanonicalPrefixedFields(tokens, line => line < firstProcLine, add);
    }

    /** Collect PRE-qualified structure fields in a given (start, end) line range. */
    private collectPrefixedFieldsInRange(
        tokens: Token[],
        startExclusive: number,
        endExclusive: number,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => void
    ): void {
        this.collectCanonicalPrefixedFields(tokens, line => line > startExclusive && line < endExclusive, add);
    }

    /** Collect one canonical PRE-qualified field label per declaration line. */
    private collectCanonicalPrefixedFields(
        tokens: Token[],
        includeLine: (line: number) => boolean,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => void
    ): void {
        const byLine = new Map<number, { prefix: string }>();
        for (const t of tokens) {
            if (!t.isStructureField || !t.structurePrefix) continue;
            if (!includeLine(t.line)) continue;
            if (!byLine.has(t.line)) byLine.set(t.line, { prefix: t.structurePrefix });
        }

        // #565 — gather every wanted line's tokens in ONE pass. Filtering the whole token array
        // per field line was quadratic: a PROGRAM carrying the dictionary's FILE declarations
        // (thousands of PRE fields over ~68k tokens) cost 1.5-3 s per completion request.
        const tokensByLine = new Map<number, Token[]>();
        for (const line of byLine.keys()) tokensByLine.set(line, []);
        for (const t of tokens) tokensByLine.get(t.line)?.push(t);

        const identifier = /^[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)*$/i;
        for (const [line, lineEntry] of byLine.entries()) {
            const lineTokens = (tokensByLine.get(line) ?? []).sort((a, b) => a.start - b.start);
            const prefix = lineEntry.prefix;

            // #499: the structure's own header line (`Orders FILE,...,PRE(ORD)`) declares
            // no field — the PRE() argument is flagged as a field token, but it is not one.
            if (lineTokens.some(t =>
                t.type === TokenType.Structure &&
                t.structurePrefix?.toUpperCase() === prefix.toUpperCase()
            )) continue;

            // A declaration names its field only through the column-0 label: plain (`ID`)
            // or colon-carrying (`GLO:SessionId`, completed as TGLO:GLO:SessionId). Any
            // other identifier on the line — a KEY's `ORD:ID` argument, an attribute such
            // as OPT — is not a field, however the token flags read (#499).
            const labelToken = lineTokens.find(t => t.start === 0 && t.type !== TokenType.Comment);
            if (!labelToken || !identifier.test(labelToken.value)) continue;
            add(`${prefix}:${labelToken.value}`, CompletionItemKind.Variable, 'prefixed field', undefined,
                WordCompletionProvider.declaredTypeFromTokens(lineTokens, labelToken));
        }
    }

    /**
     * #508: the declared type as written on the line — the tokens after the label up to
     * the first comma at paren depth 0. `STRING(30),NAME('nm')` -> `STRING(30)`;
     * `KEY(ORD:ID),NOCASE,OPT` -> `KEY(ORD:ID)`; `DECIMAL(9,2)` keeps its inner comma;
     * `Ref &StringTheory` -> `&StringTheory`. Same rule as the hover card (#488).
     */
    private static declaredTypeFromTokens(lineTokens: Token[], labelToken: Token): string | undefined {
        const idx = lineTokens.indexOf(labelToken);
        if (idx < 0) return undefined;
        let depth = 0;
        let text = '';
        let prevEnd = -1;
        for (const t of lineTokens.slice(idx + 1)) {
            if (t.type === TokenType.Comment || t.type === TokenType.LineContinuation) break;
            if (t.value === ',' && depth === 0) break;
            if (prevEnd >= 0 && t.start > prevEnd) text += ' ';
            text += t.value;
            prevEnd = t.start + t.value.length;
            for (const ch of t.value) {
                if (ch === '(') depth++;
                else if (ch === ')') depth--;
            }
        }
        return text || undefined;
    }

    /** Add PROGRAM-file global labels + PRE-qualified fields for MEMBER-file completion parity. */
    private collectProgramGlobalDataSymbols(
        tokens: Token[],
        document: TextDocument,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => void
    ): void {
        const graph = FileRelationshipGraph.getInstance();
        graph.ensureNoSolutionGraphForDocument(document);
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const programPath = this.resolveProgramPath(tokens, currentPath, graph);

        if (!programPath) return;

        const result = this.getTokensForFile(programPath);
        if (!result || result.tokens.length === 0) return;

        const programTokens = result.tokens;
        // #565 — the PROGRAM's global labels and prefixed fields depend only on its tokens, and
        // the token array is replaced when the file changes: replay a recorded list instead of
        // walking a large PROGRAM again on every keystroke. The list now also carries the
        // globals of the PROGRAM's data-section INCLUDEs, so it is only reusable while each of
        // those files still has the token array it was recorded from.
        const cachedGlobals = WordCompletionProvider.programGlobalsByTokens.get(programTokens);
        // #941: asked of the same place the tokens came from. The open-document map does not
        // hold a closed INCLUDE, so asking it would find the list stale on every request.
        if (cachedGlobals && cachedGlobals.includes.every(inc =>
            this.getTokensForFile(inc.path)?.tokens === inc.tokens)) {
            for (const g of cachedGlobals.symbols) add(g.label, g.kind, g.detail, g.documentation, g.typeText);
            return;
        }
        const recorded: ProgramGlobalSymbol[] = [];
        const record = (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => {
            recorded.push({ label, kind, detail, documentation, typeText });
            add(label, kind, detail, documentation, typeText);
        };

        this.collectFileDataGlobals(programTokens, false, record);

        // A global declared in a header the PROGRAM INCLUDEs in its data section is as visible
        // to a MEMBER module as one declared in the PROGRAM itself, but that header is never
        // inlined into the PROGRAM's token stream (only MAP-nested INCLUDEs are). Follow those
        // INCLUDEs ONE level deep. Their EQUATEs are left out: a system header such as
        // EQUATES.CLW holds thousands, and project-wide EQUATEs already have their own
        // prefix-gated, capped tier (collectProjectEquates).
        const includes: ProgramIncludeTokens[] = [];
        for (const fileName of this.findDataSectionIncludes(programTokens)) {
            const incPath = resolveViaProjectRedirection(fileName, programPath)
                ?? path.join(path.dirname(programPath), fileName);
            const inc = this.getTokensForFile(incPath);
            if (!inc || inc.tokens.length === 0) continue;
            includes.push({ path: incPath, tokens: inc.tokens });
            this.collectFileDataGlobals(inc.tokens, true, record);
        }
        WordCompletionProvider.programGlobalsByTokens.set(programTokens, { symbols: recorded, includes });
    }

    /**
     * Globals of the headers this document INCLUDEs in its own data section — a MEMBER module's
     * `INCLUDE('MyClass.inc')` before its first procedure makes the header's types and globals
     * visible to that module, but the header is never inlined into the module's token stream.
     * Same rule as the PROGRAM's INCLUDEs in collectProgramGlobalDataSymbols: one level deep,
     * EQUATEs left to collectProjectEquates.
     */
    private collectModuleIncludeGlobals(
        tokens: Token[],
        document: TextDocument,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => void
    ): void {
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        for (const fileName of this.findDataSectionIncludes(tokens)) {
            const incPath = resolveViaProjectRedirection(fileName, currentPath)
                ?? path.join(path.dirname(currentPath), fileName);
            const inc = this.getTokensForFile(incPath);
            if (!inc || inc.tokens.length === 0) continue;

            // The header's globals depend only on its tokens, which are replaced when it changes.
            let symbols = WordCompletionProvider.includeGlobalsByTokens.get(inc.tokens);
            if (!symbols) {
                const recorded: ProgramGlobalSymbol[] = [];
                this.collectFileDataGlobals(inc.tokens, true, (label, kind, detail, documentation, typeText) =>
                    recorded.push({ label, kind, detail, documentation, typeText }));
                WordCompletionProvider.includeGlobalsByTokens.set(inc.tokens, recorded);
                symbols = recorded;
            }
            for (const g of symbols) add(g.label, g.kind, g.detail, g.documentation, g.typeText);
        }
    }

    /** Globals of one data-section INCLUDE per token array (replaced when the file changes). */
    private static readonly includeGlobalsByTokens = new WeakMap<Token[], ProgramGlobalSymbol[]>();

    /** Column-0 global labels and PRE-qualified fields of one file's data section. */
    private collectFileDataGlobals(
        tokens: Token[],
        skipEquates: boolean,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string, typeText?: string) => void
    ): void {
        const procDeclLines = new Set<number>();
        const equateLines = new Set<number>();
        // A CLASS/INTERFACE body's member labels are never parent-linked, so they would read as
        // globals here; they are reached through the instance (SELF.x, obj.x), not by bare name.
        const classBodies: { start: number; end: number }[] = [];
        for (const t of tokens) {
            if (TokenHelper.isProcedureOrFunction(t) || t.subType === TokenType.Routine) {
                procDeclLines.add(t.line);
            }
            if (skipEquates && t.value.toUpperCase() === 'EQUATE') equateLines.add(t.line);
            if (t.type === TokenType.Structure && t.finishesAt !== undefined
                && (t.value.toUpperCase() === 'CLASS' || t.value.toUpperCase() === 'INTERFACE')) {
                classBodies.push({ start: t.line, end: t.finishesAt });
            }
        }

        const isLabel = (t: Token) =>
            (t.type === TokenType.Label || t.type === TokenType.Variable) &&
            t.start === 0 &&
            !t.isStructureField &&
            (!t.parent || t.parent.type !== TokenType.Structure) &&
            !procDeclLines.has(t.line) &&
            !equateLines.has(t.line) &&
            !classBodies.some(b => t.line > b.start && t.line <= b.end);

        this.collectGlobalLabels(tokens, procDeclLines, isLabel, add);
        this.collectGlobalPrefixedFields(tokens, add);
    }

    /**
     * File names of the INCLUDEs in a file's global data section: before the first procedure,
     * and not inside a MAP (MAP INCLUDEs are procedure prototypes, collected by
     * collectProcedures through ScopeAnalyzer.getMapTokensWithIncludes).
     */
    private findDataSectionIncludes(tokens: Token[]): string[] {
        const firstProcLine = tokens.find(t =>
            TokenHelper.isProcedureOrFunction(t) &&
            (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation)
        )?.line ?? Number.MAX_SAFE_INTEGER;
        const mapRanges = tokens
            .filter(t => t.type === TokenType.Structure && t.value.toUpperCase() === 'MAP')
            .map(t => ({ start: t.line, end: t.finishesAt ?? t.line }));

        const names: string[] = [];
        const seen = new Set<string>();
        for (const t of tokens) {
            if (t.line >= firstProcLine || !t.referencedFile) continue;
            if (t.value.toUpperCase() !== 'INCLUDE') continue;
            if (mapRanges.some(r => t.line >= r.start && t.line <= r.end)) continue;
            const key = t.referencedFile.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            names.push(t.referencedFile);
        }
        return names;
    }

    /**
     * The PROGRAM a MEMBER module belongs to, following a MEMBER-via-INCLUDE shim
     * (`INCLUDE('member.clw')` as the first statement, the shim holding the MEMBER).
     *
     * The graph records the MEMBER edge on the shim, not on the modules that include it, and
     * the module's own tokens carry no MEMBER, so without following the shim a shim-headed
     * module found no PROGRAM at all and got none of its globals. Same rule as the hover and
     * definition paths (SymbolFinderService / MemberLocatorService.resolveMemberHeaderToken):
     * only the first statement is consulted, redirection first, bounded hops.
     *
     * A file with no MEMBER at all - an included class header or TYPE file - belongs to the
     * PROGRAM of the modules that include it (FileRelationshipGraph.resolveProgramViaIncluders).
     */
    private resolveProgramPath(tokens: Token[], filePath: string, graph: FileRelationshipGraph): string | undefined {
        return this.resolveProgramViaMember(tokens, filePath, graph)
            ?? graph.resolveProgramViaIncluders(filePath);
    }

    private resolveProgramViaMember(tokens: Token[], filePath: string, graph: FileRelationshipGraph): string | undefined {
        // The graph records the MEMBER edge on the file that holds the MEMBER line: the
        // module itself, or its shim (MemberHeaderResolver). getModuleProgram follows one shim
        // hop through the graph (#893), which also finds a shim the graph reached through the
        // search paths; the token walk below covers an unbuilt graph and chained shims.
        let hostFile = filePath;
        let raw = graph.isBuilt ? graph.getModuleProgram(filePath) : undefined;
        if (!raw) {
            const header = resolveMemberHeader(tokens, filePath);
            if (!header) return undefined;
            hostFile = header.hostFile;
            raw = (graph.isBuilt ? graph.getProgramFile(hostFile) : undefined) ?? header.token.referencedFile!;
        }
        if (path.isAbsolute(raw)) return raw;
        const name = TokenHelper.normalizeMemberFilename(raw);
        return resolveViaProjectRedirection(name, hostFile) ?? path.join(path.dirname(hostFile), name);
    }

    /** #565 — PROGRAM global symbols per token array (replaced when the file changes). */
    private static readonly programGlobalsByTokens = new WeakMap<Token[], ProgramGlobals>();


    /** Collect Label tokens in a procedure's data section (between PROCEDURE line and CODE). */
    private collectProcLocals(
        tokens: Token[],
        proc: Token,
        procDeclLines: Set<number>,
        add: (label: string, kind: CompletionItemKind, detail?: string) => void
    ): void {
        const codeMarkerLine = proc.executionMarker?.line ?? proc.finishesAt ?? Number.MAX_SAFE_INTEGER;

        for (const t of tokens) {
            if (
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.start === 0 &&
                !t.isStructureField &&
                (!t.parent || t.parent.type !== TokenType.Structure) &&
                !procDeclLines.has(t.line) &&
                t.line > proc.line &&
                t.line < codeMarkerLine
            ) {
                add(t.value, CompletionItemKind.Variable);
            }
        }
    }

    /** Collect PRE-qualified fields from a procedure's data section (between PROCEDURE and CODE). */
    private collectProcPrefixedFields(
        tokens: Token[],
        proc: Token,
        add: (label: string, kind: CompletionItemKind, detail?: string) => void
    ): void {
        const codeMarkerLine = proc.executionMarker?.line ?? proc.finishesAt ?? Number.MAX_SAFE_INTEGER;
        this.collectPrefixedFieldsInRange(tokens, proc.line, codeMarkerLine, add);
    }

    // -------------------------------------------------------------------------
    // C. Parameters
    // -------------------------------------------------------------------------

    private collectParameters(
        document: TextDocument,
        proc: Token,
        add: (label: string, kind: CompletionItemKind, detail?: string) => void
    ): void {
        // Logical-line view from DocumentStructure (Gap P) — handles multi-line
        // procedure signatures joined by `|` continuation, strips inline `!`-
        // comments, and gives us a single string suitable for regex parsing
        // without re-implementing the join in this provider.
        const logical = this.tokenCache.getStructure(document).getLogicalLine(proc.line);
        const procLineText = logical?.joinedText ?? document.getText({
            start: { line: proc.line, character: 0 },
            end: { line: proc.line, character: 2000 }
        });

        const parenOpen = procLineText.indexOf('(');
        const parenClose = procLineText.indexOf(')', parenOpen);
        if (parenOpen === -1 || parenClose === -1) return;

        const paramString = procLineText.slice(parenOpen + 1, parenClose);
        if (!paramString.trim()) return;

        for (const param of paramString.split(',')) {
            const stripped = param.trim().replace(/^<(.*)>$/, '$1').trim();
            // Match: [*&]? TYPE NAME [= default]
            const m = stripped.match(/([*&]?\s*\w+)\s+([A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)?)(?:\s*=.*)?$/i);
            if (m) {
                const paramName = m[2];
                const paramType = m[1].trim();
                add(paramName, CompletionItemKind.Variable, `parameter: ${paramType}`);
            }
        }
    }

    // -------------------------------------------------------------------------
    // E2. Attributes
    // -------------------------------------------------------------------------

    private collectAttributes(document: TextDocument, position: Position, seen: Map<string, CompletionItem>): void {
        const docStructure = this.tokenCache.getStructure(document);
        const ctx = docStructure.getControlContextAt(position.line, position.character);

        let attrs;
        if (ctx.controlType) {
            // Inside a control declaration — combine control-specific and generic CONTROL attrs
            const specific = this.attributeService.getAttributesForContext(ctx.controlType);
            const generic = this.attributeService.getAttributesForContext('CONTROL');
            const combined = new Map<string, (typeof specific)[0]>();
            for (const a of [...specific, ...generic]) combined.set(a.name.toUpperCase(), a);
            attrs = Array.from(combined.values());
        } else if (ctx.structureType) {
            attrs = this.attributeService.getAttributesForContext(ctx.structureType);
        } else {
            attrs = this.attributeService.getAllAttributes();
        }

        for (const attr of attrs) {
            const key = attr.name.toUpperCase();
            if (!seen.has(key)) {
                seen.set(key, {
                    label: attr.name,
                    kind: CompletionItemKind.Property,
                    detail: this.attributeService.getAttributeSignature(attr.name),
                    documentation: attr.description,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // E3. Compiler directives
    // -------------------------------------------------------------------------

    private collectDirectives(seen: Map<string, CompletionItem>): void {
        for (const d of this.directiveService.getAllByPrefix('')) {
            const key = d.name.toUpperCase();
            if (!seen.has(key)) {
                seen.set(key, {
                    label: d.name,
                    kind: CompletionItemKind.Keyword,
                    detail: d.syntax,
                    documentation: d.description,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // F. Built-in functions
    // -------------------------------------------------------------------------

    private collectBuiltins(seen: Map<string, CompletionItem>): void {
        for (const name of this.builtinService.getAllBuiltinNames()) {
            const key = name.toUpperCase();
            if (!seen.has(key)) {
                seen.set(key, {
                    label: name,
                    kind: CompletionItemKind.Function,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // G. Data types
    // -------------------------------------------------------------------------

    private collectDataTypes(seen: Map<string, CompletionItem>): void {
        for (const dt of this.dataTypeService.getAllDataTypes()) {
            const key = dt.name.toUpperCase();
            if (!seen.has(key)) {
                seen.set(key, {
                    label: dt.name,
                    kind: CompletionItemKind.TypeParameter,
                    detail: dt.description,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // H. Window / report controls
    // -------------------------------------------------------------------------

    private collectControls(seen: Map<string, CompletionItem>): void {
        for (const ctrl of [
            ...this.controlService.getAllContainerStructures(),
            ...this.controlService.getAllWindowControls(),
            ...this.controlService.getAllReportControls(),
        ]) {
            const key = ctrl.name.toUpperCase();
            if (!seen.has(key)) {
                seen.set(key, {
                    label: ctrl.name,
                    kind: CompletionItemKind.Keyword,
                    detail: ctrl.description,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // E. Language keywords
    // -------------------------------------------------------------------------

    /**
     * Block-structure keywords that always require a matching END.
     * These get a snippet that places END on the next line so the user
     * doesn't have to type it — but nothing else is presumed.
     */
    private static readonly BLOCK_STRUCTURES = new Set([
        'ACCEPT', 'APPLICATION', 'BEGIN', 'CASE', 'CLASS', 'DETAIL',
        'EXECUTE', 'FILE', 'FOOTER', 'FORM', 'GROUP', 'HEADER',
        'IF', 'INTERFACE', 'ITEMIZE', 'JOIN', 'LOOP', 'MAP',
        'MENU', 'MENUBAR', 'MODULE', 'OLE', 'OPTION', 'QUEUE',
        'RECORD', 'REPORT', 'SECTION', 'SHEET', 'TAB', 'TOOLBAR',
        'VIEW', 'WINDOW',
    ]);

    /**
     * Single-line keywords — no auto-insertion beyond the word itself. A keyword typed in full
     * must be on offer as itself, or a longer word (END: ENDPAGE, TO: TOOLBAR) sits first and
     * Enter replaces what was typed (#747). Not here: TRY, CATCH, FINALLY and THROW (Clarion#
     * only), FUNCTION (legacy).
     */
    private static readonly PLAIN_KEYWORDS = [
        'BREAK', 'CYCLE', 'EXIT', 'RETURN', 'GOTO',
        'CODE', 'DATA', 'END',
        'PROGRAM', 'PROCEDURE', 'ROUTINE',
        'ELSE', 'ELSIF', 'OF', 'OROF', 'THEN', 'TIMES',
        'TO', 'BY', 'UNTIL', 'WHILE',
        'AND', 'NOT', 'OR', 'XOR',
        'NEW', 'PARENT', 'SELF',
    ];

    private collectKeywords(seen: Map<string, CompletionItem>): void {
        for (const kw of WordCompletionProvider.BLOCK_STRUCTURES) {
            if (!seen.has(kw)) {
                seen.set(kw, {
                    label: kw,
                    kind: CompletionItemKind.Keyword,
                });
            }
        }
        for (const kw of WordCompletionProvider.PLAIN_KEYWORDS) {
            if (!seen.has(kw)) {
                seen.set(kw, {
                    label: kw,
                    kind: CompletionItemKind.Keyword,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // D. Constants / equates
    // -------------------------------------------------------------------------

    /**
     * Surface user-defined EQUATE labels (`MyConst EQUATE(42)`) as Constant
     * completions. These tokens are tokenized as TokenType.Label, not
     * TokenType.Constant — the latter is the lexer's literal-value class
     * (numeric/string literals) and is intentionally not used here.
     *
     * Two tiers, in priority order: this document's own EQUATEs, then the
     * project-wide declaration index (see collectProjectEquates). #555 gives
     * the two tiers separate `add` callbacks so they can carry separate
     * `sortText` ranks — a cross-file constant should stay in the list without
     * competing with local-scope items for the top of it.
     */
    private async collectEquates(
        document: TextDocument,
        partial: string,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string) => void,
        addProjectWide: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string) => void
    ): Promise<void> {
        // Single source of truth: DocumentStructure.getEquates() (Gap B).
        // Each returned token already carries `dataValue` (Gap D) and, when the
        // EQUATE is declared inside an ITEMIZE,PRE(...) block, `prefixedEquateName`
        // — which is the form code actually references (`Clr:Red`).
        const structure = this.tokenCache.getStructure(document);
        for (const t of structure.getEquates()) {
            const label = t.prefixedEquateName ?? t.value;
            const detail = t.dataValue !== undefined
                ? `EQUATE(${t.dataValue})`
                : 'EQUATE';
            add(label, CompletionItemKind.Constant, detail);
        }

        await this.collectProjectEquates(document, partial, addProjectWide);
    }

    /**
     * EQUATEs declared elsewhere in the project, from StructureDeclarationIndexer.
     *
     * getEquates() above only sees the document being edited, and a data-section
     * `INCLUDE('Constants.inc')` is never inlined into that document's token
     * stream — only MAP-nested INCLUDEs are, via getMapTokensWithIncludes. So an
     * EQUATE the compiler resolves through a plain INCLUDE (directly, or through
     * the PROGRAM file for a MEMBER module) had no tier that could see it, and
     * never appeared as a completion. This is the same role the index already
     * plays as hover's third tier: ".inc files not in the INCLUDE chain".
     *
     * Gated on a typed prefix: the index spans every RED search path plus libsrc,
     * so on an empty prefix this would be thousands of constants nobody asked
     * for, piled onto a candidate list that is already large. Once a couple of
     * characters are typed the matching set is small and directly relevant —
     * which is exactly the position the user is in when typing a constant's
     * leading characters.
     */
    private async collectProjectEquates(
        document: TextDocument,
        partial: string,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string) => void
    ): Promise<void> {
        let emitted = 0;
        for (const decls of await this.projectDeclarationsMatching(document, partial)) {
            const equate = decls.find(d =>
                d.structureType === 'EQUATE' || d.structureType === 'ITEMIZE_EQUATE'
            );
            if (!equate) continue;
            add(
                equate.name,
                CompletionItemKind.Constant,
                WordCompletionProvider.equateDetailFromLine(equate.lineContent),
                `Declared in ${path.basename(equate.filePath)}`
            );
            if (++emitted >= PROJECT_EQUATE_LIMIT) break;
        }
    }

    /**
     * Types declared elsewhere in the project, from the same index and behind the same gate.
     *
     * The module's and the PROGRAM's INCLUDEs are read one level deep, so a `GROUP,TYPE` in a
     * header that an included header INCLUDEs could be hovered and compiled, and was never
     * offered. Only what can be named as a type is taken: a `,TYPE` structure or an INTERFACE,
     * not a plain GROUP or QUEUE. A label already in `seen` is a nearer declaration and is left
     * alone; `add` would still give it this type's detail and file.
     */
    private async collectProjectTypes(
        document: TextDocument,
        partial: string,
        seen: ReadonlyMap<string, CompletionItem>,
        add: (label: string, kind: CompletionItemKind, detail?: string, documentation?: string) => void
    ): Promise<void> {
        let emitted = 0;
        for (const decls of await this.projectDeclarationsMatching(document, partial)) {
            const types = decls.filter(d => d.isType || d.structureType === 'INTERFACE');
            if (types.length === 0 || seen.has(types[0].name.toUpperCase())) continue;
            // Versioned headers (`lib1.inc`, `lib2.inc`) can declare the same type, and which one
            // compiles depends on the project's defines: name them all rather than guess.
            const files = new Map(types.map(d => {
                const file = path.basename(d.filePath);
                return [file.toLowerCase(), file] as const;
            }));
            const { name, structureType, isType } = types[0];
            add(
                name,
                structureType === 'CLASS' ? CompletionItemKind.Class
                    : structureType === 'INTERFACE' ? CompletionItemKind.Interface
                    : CompletionItemKind.Struct,
                isType ? `${structureType},TYPE` : structureType,
                `Declared in ${Array.from(files.values()).join(', ')}`
            );
            if (++emitted >= PROJECT_TYPE_LIMIT) break;
        }
    }

    /** The project index's declarations whose name starts with `partial`, grouped by name. */
    private async projectDeclarationsMatching(
        document: TextDocument,
        partial: string
    ): Promise<StructureDeclarationInfo[][]> {
        if (partial.length < PROJECT_INDEX_MIN_PREFIX) return [];

        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const project = SolutionManager.getInstance()?.findProjectForFile(docPath);
        if (!project?.path) return [];

        const sdi = StructureDeclarationIndexer.getInstance();
        // Never make a keystroke wait on a cold scan. Consult the index only once
        // it is already built — the diagnostics pass builds it shortly after the
        // solution loads, and it is disk-cached across sessions, so in practice
        // this is a Map read rather than a scan.
        if (!sdi.isIndexed(project.path)) return [];
        const index = await sdi.getOrBuildIndex(project.path);

        // byName keys are lowercased names; ITEMIZE_EQUATE entries are already
        // PRE-expanded (`clr:red`), which is the form the caller types and the
        // form the qualifier branch of the prefix filter expects.
        const needle = partial.toLowerCase();
        const matching: StructureDeclarationInfo[][] = [];
        for (const [key, decls] of index.byName) {
            if (key.startsWith(needle)) matching.push(decls);
        }
        return matching;
    }

    /** `MAX_ROWS EQUATE(100)` -> `EQUATE(100)`; a valueless EQUATE -> `EQUATE`. */
    private static equateDetailFromLine(lineContent: string | undefined): string {
        const m = /\bEQUATE\s*\(([^)]*)\)/i.exec(lineContent ?? '');
        return m ? `EQUATE(${m[1].trim()})` : 'EQUATE';
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    /**
     * Extract the prototype signature and optional inline comment from the token's source line.
     * e.g. `CalculatePercentage    FUNCTION(REAL,REAL),REAL,DLL  ! Calculate Percentage`
     *   → { detail: 'FUNCTION(REAL,REAL),REAL,DLL', documentation: 'Calculate Percentage' }
     */
    private extractProcedureInfo(t: Token, sourceDoc: TextDocument): { detail: string; documentation?: string } {
        try {
            const lineText = sourceDoc.getText({
                start: { line: t.line, character: 0 },
                end: { line: t.line, character: 4000 }
            });
            const keyword = t.value.toUpperCase();  // 'PROCEDURE' or 'FUNCTION'
            const kwIdx = lineText.toUpperCase().indexOf(keyword);
            if (kwIdx === -1) return { detail: keyword };

            const fromKw = lineText.slice(kwIdx);
            const code = DeclaredValueParser.stripTrailingComment(fromKw); // a `!` in a string starts no comment
            const signature = code.trimEnd();
            const comment = code.length < fromKw.length ? fromKw.slice(code.length + 1).trim() : undefined;
            return { detail: signature || keyword, documentation: comment || undefined };
        } catch {
            return { detail: t.value };
        }
    }
}
