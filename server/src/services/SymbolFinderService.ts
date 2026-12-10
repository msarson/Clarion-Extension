/**
 * SymbolFinderService - Unified symbol finding for HoverProvider and DefinitionProvider
 * 
 * Phase 2 of the refactoring (2026-01-08):
 * - Eliminates ~95% code duplication between providers
 * - Single source of truth for symbol finding logic
 * - Returns Token + metadata, not formatted output
 * - Both providers consume this service and format results
 * 
 * Architecture:
 *   SymbolFinderService (find symbols) 
 *     → HoverProvider (format as Hover)
 *     → DefinitionProvider (format as Location)
 */

import { compiledIncludeTest } from '../utils/ConditionalIncludes'; // #807
import { tokensOnLine, findInLineRange } from '../utils/TokenLineIndex';
import { isClassMemberLabel, topLevelLabels } from '../utils/TokenIndexes';
import { globalScopeIndex } from '../utils/GlobalScopeIndex';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token, TokenType } from '../ClarionTokenizer';
import { ClarionDocumentSymbolProvider, ClarionDocumentSymbol, symbolLabel } from '../providers/ClarionDocumentSymbolProvider';
import { SymbolKind } from 'vscode-languageserver-types';
import { TokenCache } from '../TokenCache';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { TokenHelper } from '../utils/TokenHelper';
import { ProcedureUtils } from '../utils/ProcedureUtils';
import { ProcedureSignatureUtils } from '../utils/ProcedureSignatureUtils'; // #825
import { ScopeResolver } from '../scope/ScopeResolver';
import { SolutionManager } from '../solution/solutionManager';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { StructureDeclarationIndexer, scanSourceForDeclarations, StructureDeclarationInfo } from '../utils/StructureDeclarationIndexer';
import { cooperativeCheckpoint, makeTimeSlicer } from '../utils/cooperativeScan';
import { ReferenceCountIndex } from './ReferenceCountIndex';
import { pathToCanonicalUri } from '../utils/UriUtils';
import { resolveViaProjectRedirection as resolveViaProjectRedirection328 } from '../utils/RedirectionResolution';
import { CompilerFlagService } from '../utils/CompilerFlagService'; // #420
import LoggerManager from '../logger';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { loadIncludeIndex, saveIncludeIndex, includeIndexFresh } from './IncludeIndexDiskCache';
import { findLabelQualifiedMember } from '../utils/LabelQualifiedMember';
import { resolveMemberHeaderToken } from '../utils/MemberHeaderResolver';
import { readSourceText, readSourceTextAsync } from '../utils/SourceText'; // #879
import { mayBeBuiltinUse } from '../utils/BuiltinUse'; // #963
import { documentLines } from '../utils/ContinuedReceiver';

const logger = LoggerManager.getLogger("SymbolFinderService");

/** #972: a structure has the PRE asked for and declares no field of that name. */
const NO_SUCH_FIELD = Symbol('no such field');

/**
 * #972: whether a PRE'd structure has fields its own lines do not declare - it, or a structure
 * inside it, is a typed `QUEUE(T)` / `GROUP(T)`, or a field inside it is a `LIKE(T)`. Their
 * fields carry the prefix too, flat (`TQ:Amt` for `Tq QUEUE(TotQ),PRE(TQ)`; `LG:A` for a
 * `Inner LIKE(GrpT)` field of `Lg GROUP,PRE(LG)`, even nested a level down; Clarion 10 and 12).
 * Which names the taken type brings in is not worked out here, so such a structure keeps the
 * answer it had before #972, the structure's line, for a name its own lines do not declare:
 * that is the field of the type when the name is valid, and #1019 is to answer it. A LIKE
 * written on a continuation line (`Inner |` then `LIKE(GrpT)`) is not seen: that shape wants a
 * compile check before it is handled.
 */
function takesFieldsFromAType(structure: Token, tokens: Token[]): boolean {
    const last = structure.finishesAt ?? structure.line;
    for (let i = Math.max(0, tokens.indexOf(structure)); i < tokens.length; i++) {
        const t = tokens[i];
        if (t.line < structure.line) continue;
        if (t.line > last) break;
        if (t.type === TokenType.Structure && /^(QUEUE|GROUP)$/i.test(t.value)) {
            const next = tokens[i + 1];
            if (next && next.line === t.line && next.value === '(') return true;
        }
        // A field's LIKE is the token after its label: `dataType` is not filled in for labels
        // inside a structure.
        if (t.line > structure.line && t.type === TokenType.Label) {
            const next = tokens[i + 1];
            if (next && next.line === t.line && next.value.toUpperCase() === 'LIKE') return true;
        }
    }
    return false;
}
const perfLogger = LoggerManager.getLogger("SymbolFinderService.Perf", "perf");

// ─── #344: include-chain global-name index ──────────────────────────────
// One walk per host file instead of one walk per unresolved name (#334's
// original shape cost 74s on a real 43-project solution's undeclared-variable
// pass). TTL-bounded; evicted wholesale by the #340 watched-files handler.
interface ChainDeclInfo { uri: string; line: number; character: number; }
// #295: `contributing` records every chain file read during the build + its mtime,
// so a warm start can validate and reuse the persisted `names` map (below) instead
// of re-tokenizing the whole include universe.
interface ChainIndexEntry { builtAt: number; hostText: string; names: Map<string, ChainDeclInfo>; contributing: Map<string, number>; }
const includeChainIndexCache = new Map<string, ChainIndexEntry>();
interface SiblingIndexEntry { builtAt: number; fingerprint: string; names: Map<string, string[]>; }
const siblingLabelIndexCache = new Map<string, SiblingIndexEntry>();
// #345: the cold build tokenizes the ABC/libsrc universe (17-32s measured on
// WorkingLib) — a 30s TTL EXPIRED MID-PASS and rebuilt inside one validation
// run. The #340 watcher eviction is the primary invalidation (workspace file
// changes); the TTL only backstops edits the watcher can't see (libsrc edited
// outside the workspace), so it can be generous.
const CHAIN_INDEX_TTL_MS = 600_000;
let chainIndexBuildCount = 0;
// #295: separate positive signal for "served from the persisted disk cache"
// (a cold rebuild was avoided). Covers both the #344 chain and #345 sibling index.
let includeIndexDiskReuseCount = 0;

/** Test observability — number of chain-index builds since process start. */
export function getChainIndexBuildCount(): number {
    return chainIndexBuildCount;
}

/** Test observability (#295) — number of include indexes served from the disk cache. */
export function getIncludeIndexDiskReuseCount(): number {
    return includeIndexDiskReuseCount;
}

/** #340/#344 — external file changes can invalidate any chain; evict wholesale. */
export function evictIncludeChainIndexes(): void {
    includeChainIndexCache.clear();
    siblingLabelIndexCache.clear(); // #345 phase 3
}

// #345 — per-tier cost attribution for callers that run many findSymbol walks
// (undeclaredVar augment). Read+reset around a batch to see where time went.
export interface SymbolFinderPerfStats {
    globalCalls: number; globalMs: number;
    siblingCalls: number; siblingMs: number;
}
const sfPerfStats: SymbolFinderPerfStats = { globalCalls: 0, globalMs: 0, siblingCalls: 0, siblingMs: 0 };
export function resetSymbolFinderPerfStats(): void {
    sfPerfStats.globalCalls = 0; sfPerfStats.globalMs = 0;
    sfPerfStats.siblingCalls = 0; sfPerfStats.siblingMs = 0;
}
export function readSymbolFinderPerfStats(): SymbolFinderPerfStats {
    return { ...sfPerfStats };
}
logger.setLevel("error");

/**
 * Information about a found symbol
 */
export interface SymbolInfo {
    /** The token representing the symbol */
    token: Token;
    
    /** Data type (e.g., "LONG", "STRING(40)", "MyClass") */
    type: string;
    
    /** Scope where symbol was found */
    scope: {
        token: Token;
        type: 'parameter' | 'local' | 'module' | 'global' | 'routine' | 'field';
    };
    
    /** Location information */
    location: {
        uri: string;
        line: number;
        character: number;
    };
    
    /** Full declaration if available (e.g., "Counter LONG,AUTO") */
    declaration?: string;

    /** Original search word (before any prefix stripping) */
    originalWord: string;

    /** Search word used to find this symbol (may be stripped) */
    searchWord: string;

    /**
     * Set when this symbol is a field directly inside a GROUP/QUEUE/FILE/RECORD/
     * VIEW/REPORT (see TokenHelper.getEnclosingDataStructure) — lets the hover
     * formatter note "field of GROUP `Filter`" instead of showing a bare local
     * variable card indistinguishable from a genuinely standalone variable.
     */
    parentStructure?: { label: string; type: string };
}

/**
 * A located type declaration returned by the StructureDeclarationIndexer.
 * Intentionally small — callers format their own output from this.
 */
export interface IndexedTypeInfo {
    name: string;
    filePath: string;
    /** 0-based line number */
    line: number;
    structureType: string;
    parentName?: string;
    isType: boolean;
    lineContent: string;
}

/**
 * Options for symbol search
 */
export interface SymbolSearchOptions {
    /** Try full word before stripping prefix (Phase 1 fix) */
    searchFullWordFirst?: boolean;
    
    /** Include cross-file search (MEMBER files, global search) */
    crossFile?: boolean;
    
    /** Stop at first match or collect all matches */
    stopAtFirst?: boolean;
}

/**
 * FILE-member declarations whose KEYWORD is the declaration's type, the way a
 * scalar's type word is (#476). `CusKey KEY(CUS:ID)` declares a KEY; there is
 * no separate type token to read.
 *
 * Kept as VALUES rather than token types deliberately: KEY tokenizes as `Keyword` and
 * INDEX as `Function` (its trailing open paren), so a type-based test would cover one
 * and silently miss the other. MEMO and BLOB need no entry — they already arrive
 * as `Type` and `Variable` respectively and the existing branches return them.
 */
const FILE_MEMBER_DECLARATION_KEYWORDS = new Set(['KEY', 'INDEX']);

/**
 * Unified service for finding symbols in Clarion code
 */
export class SymbolFinderService {
    private symbolProvider: ClarionDocumentSymbolProvider;
    /** #615: hover's prefix resolver, for the INCLUDE-chain step of findPrefixedField (created on first use). */
    private chainLocator?: import('./MemberLocatorService').MemberLocatorService;
    
    constructor(
        private tokenCache: TokenCache,
        private scopeAnalyzer: ScopeAnalyzer
    ) {
        this.symbolProvider = new ClarionDocumentSymbolProvider();
    }

    /**
     * Extract display type string from the token after a variable label.
     * Handles QUEUE(TypeName), GROUP(TypeName), CLASS(TypeName) as well as plain types.
     */
    public static extractTypeInfo(labelToken: Token, tokens: Token[]): string {
        // 🚀 PERF: build line tokens once — avoids O(n) indexOf + multiple O(n) filter passes
        const lineTokens = tokensOnLine(tokens, labelToken.line); // #711 — was a walk of every token
        const idx = lineTokens.indexOf(labelToken);
        if (idx + 1 >= lineTokens.length) return 'UNKNOWN';
        const next = lineTokens[idx + 1];

        // #476: a FILE's KEY / INDEX declaration — `CusKey KEY(CUS:ID)` — where the
        // keyword itself IS the type, exactly as MEMO and BLOB already are. Neither
        // reached a branch that returned it, so both rendered as `UNKNOWN`.
        //
        // Checked ahead of the type dispatch, and on value rather than token type,
        // because the two arrive differently: KEY tokenizes as `Keyword`, while INDEX
        // tokenizes as `Function` on account of its trailing '('. Keying off the token
        // type would fix one and leave the other — which is how KEY came to be reported
        // while INDEX went unnoticed. `next` is the token AFTER the label, so this can
        // only match a declaration, never a variable that happens to be named KEY.
        if (FILE_MEMBER_DECLARATION_KEYWORDS.has(next.value.toUpperCase())) {
            return next.value.toUpperCase();
        }

        if (next.type === TokenType.Type) return next.value;
        if (next.type === TokenType.Variable || next.type === TokenType.Label) return next.value;
        if (next.type === TokenType.ReferenceVariable) {
            // &TypeName — strip leading '&'
            return next.value.startsWith('&') ? next.value.substring(1) : next.value;
        }
        if (next.type === TokenType.Structure) {
            // Look for type arg ONLY in the immediate first (...) after the structure keyword.
            // e.g. CLASS(WindowManager) → "CLASS(WindowManager)", CLASS() → "CLASS"
            // Without this guard, Class(), Link('x',SomeName) would incorrectly yield CLASS(SomeName).
            const afterNext = lineTokens.filter(t => t.start > next.start);
            let depth = 0;
            let seenOpen = false;
            let typeArg: string | undefined;
            // #486: a type argument is the group that IMMEDIATELY follows the keyword —
            // CLASS(WindowManager), QUEUE(ParentType). `LineQ QUEUE,PRE(LQ)` has no such
            // group; scanning on to the first '(' anywhere on the line took PRE's argument
            // and rendered the hover title as `QUEUE(LQ)`.
            const immediatelyFollows = afterNext[0]?.value === '(';
            const scan = immediatelyFollows ? afterNext : [];
            for (let i = 0; i < scan.length; i++) {
                const t = scan[i];
                if (t.value === '(') {
                    depth++;
                    seenOpen = true;
                } else if (t.value === ')') {
                    depth--;
                    if (seenOpen && depth === 0) break; // closed the first group — stop
                } else if (depth === 1) {
                    // A colon-qualified type argument — GROUP(CFG:SomeType) — reaches this
                    // scan in two shapes, because the tokenizer's PREFIX:Field pattern caps
                    // the prefix at 8 characters: one StructurePrefix token at or below that
                    // length, and Variable ':' Variable above it. Accepting only
                    // Label/Variable dropped the argument outright in the first shape and
                    // truncated it to the bare prefix in the second.
                    if (t.type === TokenType.StructurePrefix) {
                        typeArg = t.value;
                        break;
                    }
                    if (t.type === TokenType.Label || t.type === TokenType.Variable) {
                        typeArg = t.value;
                        while (scan[i + 1]?.value === ':' &&
                            (scan[i + 2]?.type === TokenType.Label || scan[i + 2]?.type === TokenType.Variable)) {
                            typeArg += `:${scan[i + 2].value}`;
                            i += 2;
                        }
                        break;
                    }
                }
            }
            return typeArg ? `${next.value.toUpperCase()}(${typeArg})` : next.value.toUpperCase();
        }
        if (next.type === TokenType.TypeReference) {
            // LIKE(TypeName) → "LIKE(TypeName)"
            const afterNext = lineTokens.filter(t => t.start > next.start);
            const typeArg = afterNext.find(t =>
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value !== '(' && t.value !== ')'
            );
            return typeArg ? `LIKE(${typeArg.value})` : 'LIKE';
        }
        if (next.type === TokenType.Procedure || next.type === TokenType.Keyword) {
            // PROCEDURE, ROUTINE, FUNCTION — return the keyword as the type
            const upper = next.value.toUpperCase();
            if (upper === 'PROCEDURE' || upper === 'ROUTINE' || upper === 'FUNCTION') return upper;
        }
        if (next.type === TokenType.Function) {
            // EQUATE(value) — matched as Function due to trailing '('
            if (next.value.toUpperCase() === 'EQUATE') return 'EQUATE';
        }
        return 'UNKNOWN';
    }
    
    /**
     * Find a parameter in a procedure signature
     * 
     * Example: In "MyProc PROCEDURE(LONG pId, STRING pName)", find "pId" or "pName"
     */
    findParameter(
        word: string, 
        document: TextDocument, 
        scopeToken: Token
    ): SymbolInfo | null {
        logger.info(`Finding parameter: "${word}" in scope: ${scopeToken.value}`);

        // #757 — a ROUTINE has no parameters of its own; it sees its procedure's, so the
        // procedure is the scope (and the one the card names, #755).
        if (scopeToken.subType === TokenType.Routine) {
            const procedure = this.procedureOfRoutine(document, scopeToken);
            if (!procedure) return null;
            scopeToken = procedure;
        }

        // #711 — line by line, not a split of the whole document on every hover.
        // #825 — the header's `|` continuation lines declare parameters too.
        const lineCount = document.lineCount;
        const getLine = (n: number): string | undefined => n >= lineCount ? undefined : document.getText({
            start: { line: n, character: 0 },
            end: { line: n + 1, character: 0 },
        }).replace(/\n$/, '');
        const found = ProcedureSignatureUtils.findHeaderParameter(getLine, scopeToken.line, word);
        if (found) {
            logger.info(`✅ Found parameter: ${found.name} of type ${found.type}`);
            // A synthetic token for the parameter, at its name (#825: maybe on a continuation line)
            const paramToken: Token = {
                type: TokenType.Variable,
                value: found.name,
                line: found.line,
                start: found.character,
                maxLabelLength: 0
            };
            return {
                token: paramToken,
                type: found.type,
                scope: {
                    token: scopeToken,
                    type: 'parameter'
                },
                location: {
                    uri: document.uri,
                    line: found.line,
                    character: found.character
                },
                declaration: found.declaration,
                originalWord: word,
                searchWord: word
            };
        }

        logger.info(`❌ Parameter "${word}" not found`);
        return null;
    }

    /** #757 — the procedure or method implementation a ROUTINE belongs to: the last one before it. */
    private procedureOfRoutine(document: TextDocument, routine: Token): Token | undefined {
        let procedure: Token | undefined;
        for (const t of this.tokenCache.getTokens(document)) {
            if (t.line >= routine.line) break;
            if (TokenHelper.isProcedureOrFunction(t)
                && (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation)) {
                procedure = t;
            }
        }
        return procedure;
    }
    
    /**
     * Find a local variable within a procedure/method
     * 
     * Uses ClarionDocumentSymbolProvider to leverage the already-parsed symbol tree.
     * This is more efficient than re-parsing tokens and handles nesting correctly.
     */
    /**
     * #711 — the document's symbol tree, built once per token array. It was rebuilt on every hover
     * that looked up a local (about 100 ms a hover on a 60k-line module, buffer unchanged). The
     * tree depends only on the tokens, and the token cache returns the same array until the
     * document changes; a WeakMap lets an edit's discarded array take its tree with it.
     */
    private readonly symbolTrees = new WeakMap<Token[], { uri: string; symbols: ReturnType<ClarionDocumentSymbolProvider['provideDocumentSymbols']> }>();
    private symbolTree(tokens: Token[], document: TextDocument): ReturnType<ClarionDocumentSymbolProvider['provideDocumentSymbols']> {
        const cached = this.symbolTrees.get(tokens);
        if (cached && cached.uri === document.uri) return cached.symbols;
        const symbols = this.symbolProvider.provideDocumentSymbols(tokens, document.uri, document);
        this.symbolTrees.set(tokens, { uri: document.uri, symbols });
        return symbols;
    }

    /**
     * #715 step 3 — the procedure symbol a local lookup at `line` searches, built from that
     * procedure's data sections only: its own declarations (header to CODE) and each of its
     * ROUTINEs' header and DATA section. That is everything the lookup reads (declarations,
     * structures, the window, local classes, each routine's locals), so the symbol equals the
     * whole-document tree's - pinned by ScopedSymbolTree715.test.ts. The whole tree was built
     * after every edit: about 85 ms on a 60k-line module that is one giant procedure.
     *
     * Undefined when the scope cannot be cut out (no procedure token contains the line, or one
     * without a known extent): the caller then uses the whole-document tree.
     */
    private scopedProcedureSymbol(tokens: Token[], document: TextDocument, line: number): ClarionDocumentSymbol | null | undefined {
        const firstIndexAt = (l: number) => {
            let lo = 0, hi = tokens.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (tokens[mid].line < l) lo = mid + 1; else hi = mid; }
            return lo;
        };
        const isProcedure = (t: Token) => t.subType === TokenType.GlobalProcedure || t.subType === TokenType.Procedure || t.subType === TokenType.MethodImplementation;
        let proc: Token | undefined;
        for (let i = Math.min(firstIndexAt(line + 1), tokens.length) - 1; i >= 0; i--) {
            if (isProcedure(tokens[i])) { proc = tokens[i]; break; }
        }
        if (!proc || proc.finishesAt === undefined || proc.finishesAt < line) return undefined;
        // Once per procedure per token array, as #711 built the whole tree once per array: the
        // token cache hands out the same array until the document changes.
        let memo = this.scopedSymbols.get(tokens);
        if (!memo) { memo = new Map(); this.scopedSymbols.set(tokens, memo); }
        const key = `${document.uri}|${proc.line}`;
        if (memo.has(key)) return this.findProcedureContainingLine(memo.get(key)!, line);
        const sections: Array<[number, number]> = [[proc.line, proc.executionMarker?.line ?? proc.finishesAt]];
        const structure = this.tokenCache.getStructure(document);
        for (const r of structure.findRoutines()) {
            if (r.line > proc.line && r.line <= proc.finishesAt) sections.push([r.line, r.executionMarker?.line ?? r.line]);
        }
        sections.sort((a, b) => a[0] - b[0]);
        const subset: Token[] = [];
        for (const [from, to] of sections) {
            for (let i = firstIndexAt(from); i < tokens.length && tokens[i].line <= to; i++) subset.push(tokens[i]);
        }
        const symbols = this.symbolProvider.provideDocumentSymbols(subset, document.uri, document);
        memo.set(key, symbols);
        return this.findProcedureContainingLine(symbols, line);
    }
    private readonly scopedSymbols = new WeakMap<Token[], Map<string, ClarionDocumentSymbol[]>>();

    findLocalVariable(
        word: string,
        tokens: Token[],
        scopeToken: Token,
        document: TextDocument,
        originalWord?: string,
        hoverLine?: number,
        hoverCharacter?: number // #656: with it, the fast path needs the cursor ON the label
    ): SymbolInfo | null {
        logger.info(`Finding local variable: "${word}" in scope: ${scopeToken.value} at line ${scopeToken.line}`);

        const searchText = originalWord || word;

        // Fast path: the cursor is literally ON a declaration token for this name
        // (column 0, Label/Variable, this exact line) — that IS the answer, with
        // no ambiguity left to resolve. Without this, two things go wrong for a
        // field of a PRE()-less GROUP/QUEUE:
        //   1. The name-based symbol-tree search below has no line awareness, so
        //      a DIFFERENT same-named symbol elsewhere (e.g. a top-level `Name`
        //      variable) wins over the GROUP field the cursor is actually on.
        //   2. Even when the token-fallback further down IS reached, the #350
        //      "PRE-less fields are dot-only" rule — correct for a bare
        //      REFERENCE elsewhere in code — wrongly excludes the DECLARATION
        //      token itself; you were never doing a bare-name lookup, you're
        //      already looking straight at it.
        // Real repro: `Filter GROUP` with sibling fields `Name`/`Type`/`Flag` and
        // no PRE() — hovering the GROUP's own `Name` field showed the unrelated
        // top-level `Name` variable's declaration instead, and `Type`/`Flag`
        // (no name collision to mask the miss) got no hover at all.
        if (hoverLine !== undefined) {
            const wordLower = searchText.toLowerCase();
            const declToken = tokensOnLine(tokens, hoverLine).find(t => // #711
                t.start === 0 &&
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value.toLowerCase() === wordLower &&
                // #656: the same name further along the line - `LOC:Flag LIKE(LOC:Flag)` in a
                // generated queue - names another declaration; only the label is this one.
                (hoverCharacter === undefined || hoverCharacter <= t.start + t.value.length));
            // Same exclusion the token-fallback further down applies: a MAP/global
            // procedure or method declaration sharing this line is handled by
            // findProcedureDeclaration with the correct scope/type, not here.
            const isProcDecl = declToken !== undefined && tokensOnLine(tokens, declToken.line).some(t =>
                (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
                (t.subType === TokenType.MapProcedure ||
                 t.subType === TokenType.GlobalProcedure ||
                 t.subType === TokenType.MethodDeclaration));
            if (declToken && !isProcDecl) {
                logger.info(`✅ Found "${searchText}" via direct declaration-line match at line ${declToken.line}`);
                return {
                    token: declToken,
                    type: SymbolFinderService.extractTypeInfo(declToken, tokens),
                    scope: { token: scopeToken, type: 'local' },
                    location: { uri: document.uri, line: declToken.line, character: declToken.start },
                    originalWord: originalWord || word,
                    searchWord: word,
                    // Pass the structure so a CLASS property (never `.parent`-linked, see
                    // getEnclosingDataStructure) still gets its "field of CLASS `X`" note.
                    parentStructure: TokenHelper.getEnclosingDataStructure(declToken, this.tokenCache.getStructure(document))
                };
            }
        }

        // Find the procedure/method symbol containing this scope: built from that procedure's
        // data sections (#715), or from the whole-document tree when it cannot be cut out.
        const scoped = this.scopedProcedureSymbol(tokens, document, scopeToken.line);
        const procedureSymbol = scoped !== undefined
            ? scoped
            : this.findProcedureContainingLine(this.symbolTree(tokens, document), scopeToken.line);
        if (!procedureSymbol) {
            logger.info(`❌ No procedure symbol found for scope at line ${scopeToken.line} — falling back to token scan`);
        }

        // Search for the variable in the symbol tree (if we have a procedure symbol)
        // #265: a bare search word must never bind to a field of a PRE()'d
        // structure — those are only addressable as Pre:Field or Structure.Field
        // (Language Reference, PRE attribute). Qualified searches resolve via
        // findPrefixedField / StructureFieldResolver instead.
        const bareSearch = !searchText.includes(':') && !searchText.includes('.');
        const rawVarSymbol = procedureSymbol ? this.findVariableInSymbol(procedureSymbol, searchText) : null;

        // A WINDOW/APPLICATION/REPORT control keyword that carries a USE (e.g.
        // `TOOLBAR,AT(...),USE(?Toolbar)` or `MENUBAR`) is indexed as a child symbol
        // whose name collides with a real data declaration of the same name — Clarion is
        // case-insensitive, so the control TOOLBAR and a local instance
        // `Toolbar ToolbarClass` share one name. Such a control is a Structure token whose
        // OWN value is the keyword/name (there is no separate label); a genuine data
        // declaration always has a distinct Label/Variable token for the name on its line
        // (`Counter LONG`, `MyQueue QUEUE`). When the matched symbol's line carries only
        // the control Structure token and no data label for this name, discard the match
        // so the declaration scan below binds the real variable — otherwise the control
        // (which has no type) shadows it and hover renders type UNKNOWN.
        // Since #908 findVariableInSymbol matches recorded labels only, and an unlabelled
        // control records none, so this no longer fires for such a control; it stays as a
        // guard should a control ever be matched again.
        let varSymbolIsControl = false;
        if (rawVarSymbol !== null && bareSearch) {
            const nameLower = searchText.toLowerCase();
            const lineNameTokens = tokensOnLine(tokens, rawVarSymbol.range.start.line).filter(t => // #711
                t.value.toLowerCase() === nameLower
            );
            const hasDataLabel = lineNameTokens.some(t =>
                t.type === TokenType.Label || t.type === TokenType.Variable
            );
            // A control keyword tokenizes as Structure (TOOLBAR, MENUBAR, SHEET) or as
            // WindowElement (TEXT, BUTTON, ENTRY, LIST, ...) — HoverRouter's own control
            // checks accept both. Missing WindowElement here bound an undeclared `text` in
            // `Amount LONG(text)` to an unlabelled `TEXT,AT(...),USE(Memo)` control in the
            // same procedure's WINDOW, hovering as "text — USE(Memo), local variable".
            const hasControlStructure = lineNameTokens.some(t =>
                t.type === TokenType.Structure || t.type === TokenType.WindowElement);
            varSymbolIsControl = hasControlStructure && !hasDataLabel;
            if (varSymbolIsControl) {
                logger.info(`⏭️ Symbol "${searchText}" at line ${rawVarSymbol.range.start.line} is a window/report control keyword, not a data declaration — deferring to declaration scan`);
            }
        }
        // #487 — the symbol-tree recursion descends into structure children, so a bare
        // word's FIRST match can be a field of a PRE()'d (or PRE-less) structure that
        // the bare name cannot legally reference (#265 / #350). Returning null there
        // (as the post-match check below used to be the only place to notice) skipped
        // the declaration scan that already excludes such fields — so a procedure with
        // `FoundQ QUEUE,PRE(fq)` holding `loc` AND a plain local `loc` hovered as
        // nothing, while F12 (a different route) found the local. Treat it exactly
        // like the control case: discard the match and let the scan bind the real one.
        let varSymbolIsShadowedField = false;
        if (rawVarSymbol !== null && bareSearch && !varSymbolIsControl) {
            const nameLower = searchText.toLowerCase();
            const matchTok = tokensOnLine(tokens, rawVarSymbol.range.start.line).find(t => // #711
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value.toLowerCase() === nameLower);
            // #975: so is a member of a CLASS or INTERFACE (a local class's `Total` is
            // reached only as `Obj.Total` or `SELF.Total`, never as a bare `Total`).
            if (matchTok && (matchTok.structurePrefix || SymbolFinderService.requiresDotQualification(matchTok) ||
                isClassMemberLabel(tokens, matchTok))) {
                varSymbolIsShadowedField = true;
                logger.info(`⏭️ [#487] Symbol "${searchText}" at line ${rawVarSymbol.range.start.line} is a structure field a bare name cannot reference — deferring to declaration scan`);
            }
        }
        const varSymbol = (varSymbolIsControl || varSymbolIsShadowedField) ? null : rawVarSymbol;

        if (!varSymbol) {
            logger.info(`❌ Variable "${searchText}" not found in symbol tree — falling back to token scan`);

            // Fallback: scan tokens directly for a Label token at the start of a line (column 0)
            // within the procedure's scope. This catches variables whose symbol names don't match
            // (e.g. QUEUE/GROUP/FILE structures where the symbol name is "QUEUE" not "QZipF"),
            // and also when the symbol provider returns no symbols (e.g. local CLASS declarations).
            // Column 0 check ensures we only match declarations, not usage sites.
            const scopeStart = scopeToken.line;
            const scopeEnd = scopeToken.finishesAt ?? Number.MAX_SAFE_INTEGER;
            const wordLower = searchText.toLowerCase();
            const labelToken = findInLineRange(tokens, scopeStart, scopeEnd, t => // #711 — the scope's lines only
                t.start === 0 &&
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value.toLowerCase() === wordLower &&
                !(bareSearch && t.structurePrefix) && // #265: PRE()'d fields need a qualifier
                !SymbolFinderService.requiresDotQualification(t) && // #350: PRE-less structure fields are dot-only
                !(bareSearch && isClassMemberLabel(tokens, t)) // #975: class members need a qualifier
            );
            if (labelToken) {
                // Skip MAP/global procedure declarations — these are handled by
                // findProcedureDeclaration (step 5) with the correct scope and type.
                const isProcDecl = tokensOnLine(tokens, labelToken.line).some(t =>
                    (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
                    (t.subType === TokenType.MapProcedure ||
                     t.subType === TokenType.GlobalProcedure ||
                     t.subType === TokenType.MethodDeclaration)
                );
                if (!isProcDecl) {
                    logger.info(`✅ Found "${searchText}" via token fallback at line ${labelToken.line}`);
                    return {
                        token: labelToken,
                        type: SymbolFinderService.extractTypeInfo(labelToken, tokens),
                        scope: { token: scopeToken, type: 'local' },
                        location: { uri: document.uri, line: labelToken.line, character: labelToken.start },
                        originalWord: originalWord || word,
                        searchWord: word
                    };
                }

            }

            // If the current scope is a ROUTINE, also search the parent procedure's data section.
            // Per Clarion rules, a ROUTINE can access all variables declared in its containing
            // procedure's local data section (the area between PROCEDURE and CODE).
            if (scopeToken.subType === TokenType.Routine) {
                const parentProc = TokenHelper.getParentScopeOfRoutine(tokens, scopeToken);
                if (parentProc) {
                    // Search up to the parent procedure's CODE marker (data section only),
                    // or up to just before this ROUTINE if no explicit CODE marker exists.
                    const dataEnd = parentProc.executionMarker
                        ? parentProc.executionMarker.line - 1
                        : scopeToken.line - 1;
                    const found = tokens.find(t =>
                        t.line > parentProc.line && t.line <= dataEnd &&
                        t.start === 0 &&
                        (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                        t.value.toLowerCase() === wordLower &&
                        !(bareSearch && t.structurePrefix) && // #265: PRE()'d fields need a qualifier
                !SymbolFinderService.requiresDotQualification(t) && // #350: PRE-less structure fields are dot-only
                !(bareSearch && isClassMemberLabel(tokens, t)) // #975: class members need a qualifier
                    );
                    if (found) {
                        const isProcDecl = tokens.some(t =>
                            t.line === found.line &&
                            (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
                            (t.subType === TokenType.MapProcedure ||
                             t.subType === TokenType.GlobalProcedure ||
                             t.subType === TokenType.MethodDeclaration)
                        );
                        if (!isProcDecl) {
                            logger.info(`✅ Found "${searchText}" in parent procedure data section at line ${found.line}`);
                            return {
                                token: found,
                                type: SymbolFinderService.extractTypeInfo(found, tokens),
                                scope: { token: parentProc, type: 'local' },
                                location: { uri: document.uri, line: found.line, character: found.start },
                                originalWord: originalWord || word,
                                searchWord: word
                            };
                        }
                    }
                }
            }

            // If the current scope is a Local Derived Method, it shares ONLY its declaring
            // procedure's scope (Issue #233, Rule 4) — the procedure whose LOCAL data declared
            // this method's CLASS. Resolve that single procedure deterministically instead of
            // scanning every GlobalProcedure (the former broad scan leaked unrelated procedures'
            // locals, so hover disagreed with completion in files with multiple procedures).
            if (scopeToken.subType === TokenType.MethodImplementation) {
                const declaringProc = ScopeResolver.forTokens(tokens).findDeclaringProcedureForMethod(scopeToken); // #711
                if (declaringProc) {
                    logger.info(`Scope is a Local Derived Method — searching declaring procedure at line ${declaringProc.line} for "${searchText}"`);

                    // Check parameters of the declaring procedure first.
                    const paramResult = this.findParameter(word, document, declaringProc);
                    if (paramResult) {
                        logger.info(`✅ Found "${searchText}" as parameter of declaring procedure at line ${declaringProc.line}`);
                        return paramResult;
                    }

                    const gpStart = declaringProc.line;
                    const gpEnd = declaringProc.finishesAt ?? Number.MAX_SAFE_INTEGER;
                    const found = tokens.find(t =>
                        t.line >= gpStart && t.line <= gpEnd &&
                        t.start === 0 &&
                        (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                        t.value.toLowerCase() === wordLower &&
                        !(bareSearch && t.structurePrefix) && // #265: PRE()'d fields need a qualifier
                !SymbolFinderService.requiresDotQualification(t) && // #350: PRE-less structure fields are dot-only
                !(bareSearch && isClassMemberLabel(tokens, t)) // #975: class members need a qualifier
                    );
                    if (found) {
                        // Skip MAP/global procedure declarations — they are not local variables
                        const isProcDecl = tokens.some(t =>
                            t.line === found.line &&
                            (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
                            (t.subType === TokenType.MapProcedure ||
                             t.subType === TokenType.GlobalProcedure ||
                             t.subType === TokenType.MethodDeclaration)
                        );
                        if (!isProcDecl) {
                            logger.info(`✅ Found "${searchText}" in declaring procedure scope at line ${found.line}`);
                            return {
                                token: found,
                                type: SymbolFinderService.extractTypeInfo(found, tokens),
                                scope: { token: declaringProc, type: 'local' },
                                location: { uri: document.uri, line: found.line, character: found.start },
                                originalWord: originalWord || word,
                                searchWord: word
                            };
                        }
                    }
                }
            }

            return null;
        }
        
        // Skip MAP procedure and method declarations — these are handled by findProcedureDeclaration
        // (step 5) with the correct scope/type. Without this guard the symbol tree would return
        // them with type='()' (the signature detail) instead of 'PROCEDURE', causing isLocalProcDecl
        // to be false and FAR to restrict its search to the outer procedure's narrow finishesAt range.
        if (varSymbol._isMapProcedure || varSymbol._isMethodDeclaration) {
            logger.info(`⏭️ "${searchText}" is a MAP/method declaration — deferring to findProcedureDeclaration`);
            return null;
        }

        logger.info(`✅ Found variable: ${varSymbol.name} of type ${varSymbol._clarionType || varSymbol.detail}`);
        
        // The variable's label as the symbol provider recorded it (#864/#908); the symbol's
        // name is display text (`CLASS (Label)`, `Label LONG`).
        const varName = symbolLabel(varSymbol);
        if (!varName) return null;
        
        // Find the actual token for this variable
        const variableToken = tokens.find(t =>
            t.line === varSymbol.range.start.line &&
            t.value.toLowerCase() === varName.toLowerCase()
        );
        
        if (!variableToken) {
            logger.warn(`⚠️ Found symbol but couldn't locate token for ${varName} at line ${varSymbol.range.start.line}`);
            return null;
        }

        // #265: the symbol-tree recursion descends into structure children, so a
        // bare word can land on a PRE()'d structure's field here. Reject it — the
        // module/global tiers are the legal binding for the bare name.
        if (bareSearch && variableToken.structurePrefix) {
            logger.info(`⏭️ "${searchText}" is a field of a PRE(${variableToken.structurePrefix}) structure — bare reference is invalid, deferring to outer scopes`);
            return null;
        }
        // #350: same for fields of PRE-LESS data structures — only
        // Structure.Field can reach them (Field Qualification rule).
        if (SymbolFinderService.requiresDotQualification(variableToken)) {
            logger.info(`⏭️ "${searchText}" is a field of a PRE-less structure — dot qualification required, deferring to outer scopes`);
            return null;
        }
        
        // If the current scope is a ROUTINE but the found variable is in the parent
        // procedure's data section (before the ROUTINE), use the parent procedure as
        // the effective scope so FAR searches the entire procedure range, not just
        // the ROUTINE's range.
        let effectiveScopeToken = scopeToken;
        if (scopeToken.subType === TokenType.Routine && varSymbol.range.start.line < scopeToken.line) {
            const parentProc = TokenHelper.getParentScopeOfRoutine(tokens, scopeToken);
            if (parentProc) {
                effectiveScopeToken = parentProc;
            }
        }

        return {
            token: variableToken,
            type: varSymbol._clarionType || varSymbol.detail
                || SymbolFinderService.extractTypeInfo(variableToken, tokens),
            scope: {
                token: effectiveScopeToken,
                type: 'local'
            },
            location: {
                uri: document.uri,
                line: varSymbol.range.start.line,
                character: varSymbol.range.start.character
            },
            declaration: varSymbol._clarionDeclaration,
            originalWord: originalWord || word,
            searchWord: word
        };
    }

    /**
     * Find a routine-local variable declared in a ROUTINE DATA section.
     *
     * Tier 1 shadows the parent procedure's locals, so this must run before the
     * broader procedure-local search whenever the cursor is inside a ROUTINE.
     */
    findRoutineLocalVariable(
        word: string,
        tokens: Token[],
        routineToken: Token,
        document: TextDocument,
        originalWord?: string
    ): SymbolInfo | null {
        if (routineToken.subType !== TokenType.Routine) {
            return null;
        }

        const searchText = originalWord || word;
        const searchLower = searchText.toLowerCase();
        const bareSearch = !searchText.includes(':') && !searchText.includes('.');
        const routineDataEnd = routineToken.executionMarker?.line ?? routineToken.finishesAt ?? Number.MAX_SAFE_INTEGER;

        const routineVar = tokens.find(t =>
            t.line > routineToken.line &&
            t.line < routineDataEnd &&
            t.start === 0 &&
            (t.type === TokenType.Label || t.type === TokenType.Variable) &&
            t.value.toLowerCase() === searchLower &&
            !(bareSearch && t.structurePrefix) && // #265: PRE()'d fields need a qualifier
            !SymbolFinderService.requiresDotQualification(t) && // #350: PRE-less structure fields are dot-only
            !(bareSearch && isClassMemberLabel(tokens, t)) // #975: class members need a qualifier
        );

        if (!routineVar) {
            return null;
        }

        const isProcDecl = tokens.some(t =>
            t.line === routineVar.line &&
            (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
            (t.subType === TokenType.MapProcedure ||
             t.subType === TokenType.GlobalProcedure ||
             t.subType === TokenType.MethodDeclaration)
        );
        if (isProcDecl) {
            return null;
        }

        const declaration = tokens
            .filter(t => t.line === routineVar.line)
            .map(t => t.value)
            .join(' ');

        return {
            token: routineVar,
            type: SymbolFinderService.extractTypeInfo(routineVar, tokens),
            scope: {
                token: routineToken,
                type: 'local'
            },
            location: {
                uri: document.uri,
                line: routineVar.line,
                character: routineVar.start
            },
            declaration,
            originalWord: originalWord || word,
            searchWord: word
        };
    }
    
    /**
     * Find a module-level variable (declared before first PROCEDURE)
     */
    /**
     * #350 — see TokenHelper.requiresDotQualification (moved there so the
     * definition path's SymbolDefinitionResolver shares the same rule).
     */
    static requiresDotQualification(t: Token): boolean {
        return TokenHelper.requiresDotQualification(t);
    }

    findModuleVariable(
        word: string,
        tokens: Token[],
        document: TextDocument
    ): SymbolInfo | null {
        logger.info(`Finding module variable: "${word}"`);
        
        // Find the first PROCEDURE implementation (not MAP/CLASS declaration).
        // The PROCEDURE keyword carries the subType (GlobalProcedure/MethodImplementation),
        // but the label before it is at start=0 — so we match by subType on the keyword itself,
        // without requiring start===0 (which is only true for the label, not the keyword).
        const firstProcToken = tokens.find(t =>
            (t.subType === TokenType.GlobalProcedure ||
             t.subType === TokenType.MethodImplementation) &&
            ProcedureUtils.isProcedureKeyword(t.value) // #247: PROCEDURE ≡ FUNCTION
        );
        
        const moduleScopeEndLine = firstProcToken ? firstProcToken.line : Number.MAX_SAFE_INTEGER;
        
        // Find variable in module scope (exclude structure fields which have a parent token)
        // #975: and the members of a CLASS or an INTERFACE, which a bare name never names.
        const candidateVars = topLevelLabels(tokens, word).filter(t => // #711 — was a walk of every token
            t.type === TokenType.Label &&
            t.start === 0 &&
            t.parent === undefined &&
            !isClassMemberLabel(tokens, t) &&
            t.line < moduleScopeEndLine &&
            t.value.toLowerCase() === word.toLowerCase()
        );
        
        const moduleVar = candidateVars.find(t => 
            !this.isTokenInsideProcedure(tokens, t, moduleScopeEndLine)
        );
        
        if (!moduleVar) {
            return null;
        }
        
        logger.info(`✅ Found module variable: ${moduleVar.value} at line ${moduleVar.line}`);
        
        const typeInfo = SymbolFinderService.extractTypeInfo(moduleVar, tokens);
        const lineTokens = tokensOnLine(tokens, moduleVar.line);
        const declaration = lineTokens.map(t => t.value).join(' ');
        
        return {
            token: moduleVar,
            type: typeInfo,
            scope: {
                token: moduleVar,
                type: 'module'
            },
            location: {
                uri: document.uri,
                line: moduleVar.line,
                character: moduleVar.start
            },
            declaration: declaration,
            originalWord: word,
            searchWord: word
        };
    }

    /**
     * #363 — pre-warm the cross-file indexes that a hover / F12 / FAR would
     * otherwise build COLD on the first user interaction: the #344 include-chain
     * global index and the #345 sibling family label index. At v1.0.0 the (slow)
     * startup validators happened to build these as a side effect, so the first
     * interaction was warm; the 1.0.1 validator perf work removed that incidental
     * warming (see #363), moving the ~15s cold build onto whatever the user
     * touched first. Building them deliberately on the idle background lane
     * restores the warm-interaction feel without bringing back the slow validators.
     *
     * Best-effort and idempotent: the underlying builders are cache-backed
     * (content + TTL + the #340 watcher / cross-file epoch), so a warm that races a
     * real lookup simply shares the cache. A sentinel name that can never be a real
     * Clarion identifier drives each builder to completion without resolving anything.
     */
    public async warmCrossFileIndexes(document: TextDocument): Promise<void> {
        const SENTINEL = ' __clarion_warm_sentinel__';
        try {
            const tokens = this.tokenCache.getTokens(document);
            // #344 — drive the full global tier so BOTH the host's own include-chain
            // index AND (for a MEMBER file) the parent PROGRAM's chain index get
            // built — a real F12/hover on a global resolves through the parent, so
            // warming only the host's chain would leave the parent's cold.
            await this.findGlobalVariable(SENTINEL, tokens, document);
        } catch { /* warming is best-effort — a failure must never surface */ }
        try {
            // #345 — build this program family's sibling label index.
            await this.findModuleVariableInSiblingMembers(SENTINEL, document, { line: 0, character: 0 });
        } catch { /* warming is best-effort */ }
    }

    /**
     * Find a module-scope variable declared in a sibling MEMBER file of the same PROGRAM.
     *
     * Uses FRG MEMBER edges to enumerate sibling MEMBER files, then scans each file's
     * module scope (between MEMBER and first PROCEDURE) for a matching column-0 label.
     */
    public async findModuleVariableInSiblingMembers(
        word: string,
        document: TextDocument,
        _position: { line: number; character: number }
    ): Promise<SymbolInfo | null> {
        sfPerfStats.siblingCalls++;
        const perfT0 = Date.now();
        try {
            return await this.findModuleVariableInSiblingMembersInner(word, document, _position);
        } finally {
            sfPerfStats.siblingMs += Date.now() - perfT0;
        }
    }

    private async findModuleVariableInSiblingMembersInner(
        word: string,
        document: TextDocument,
        _position: { line: number; character: number }
    ): Promise<SymbolInfo | null> {
        const graph = FileRelationshipGraph.getInstance();
        graph.ensureNoSolutionGraphForDocument(document);

        if (!graph.isBuilt) {
            return null;
        }

        const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        // #893: a module headed by an INCLUDEd MEMBER shim has its program through the shim.
        const programFile = graph.getModuleProgram(currentFilePath);
        if (!programFile) {
            return null;
        }

        const memberFiles = graph.getMemberFiles(programFile);

        // #319 → #345 phase 3: the walk previously probed EVERY member module
        // PER LOOKUP (mayContain + a raw column-0 regex read per file) — the
        // undeclared-variable augment probes misses by definition, so N
        // candidates × M member files of repeated raw reads cost 23s on the
        // real 40-project solution. One column-0 label index per program
        // FAMILY (yielded build, TTL + watcher-evicted) now answers which
        // files can possibly declare the word; only those are tokenized, and
        // findModuleVariable stays the authoritative scope check.
        const familyIndex = await this.getSiblingLabelIndex(programFile, memberFiles);
        const candidateFiles = familyIndex.names.get(word.toLowerCase());
        if (!candidateFiles || candidateFiles.length === 0) {
            return null;
        }

        for (const memberPath of candidateFiles) {
            if (memberPath.toLowerCase() === currentFilePath.toLowerCase()) continue;

            const sibling = this.loadTokensForFile(memberPath);
            if (!sibling) continue;

            const result = this.findModuleVariable(word, sibling.tokens, sibling.document);
            if (result) {
                return result;
            }
        }

        return null;
    }

    /**
     * #345 phase 3 — one raw-text pass over a program family's member modules,
     * indexing every column-0 identifier (a module-scope declaration is a
     * column-0 label by language rule; over-approximation is safe because
     * findModuleVariable re-verifies scope on the shortlisted files).
     */
    private async getSiblingLabelIndex(programFile: string, memberFiles: string[]): Promise<SiblingIndexEntry> {
        const key = programFile.toLowerCase();
        // Identity = the member LIST (the #340/#344 discipline); member CONTENT
        // changes are covered by the TTL and the #340 watcher eviction.
        const fingerprint = [...memberFiles].map(m => m.toLowerCase()).sort().join(';');
        const cached = siblingLabelIndexCache.get(key);
        if (cached && cached.fingerprint === fingerprint &&
            Date.now() - cached.builtAt < CHAIN_INDEX_TTL_MS) {
            return cached;
        }

        // #295: reuse the mtime-validated disk cache before re-reading every member.
        // Identity = the member-list fingerprint (which files belong to the family);
        // member CONTENT changes are caught by the recorded per-member mtimes.
        const disk = loadIncludeIndex<Record<string, string[]>>('siblingindex', key);
        if (disk && await includeIndexFresh(disk, fingerprint)) {
            const reused: SiblingIndexEntry = {
                builtAt: Date.now(), fingerprint, names: new Map(Object.entries(disk.payload)),
            };
            siblingLabelIndexCache.set(key, reused);
            includeIndexDiskReuseCount++;
            logger.info(`📇 [#345/#295] sibling label index for ${path.basename(programFile)} served from disk: ${reused.names.size} name(s)`);
            return reused;
        }

        const entry: SiblingIndexEntry = { builtAt: Date.now(), fingerprint, names: new Map() };
        const contributing = new Map<string, number>();
        const timeSlice = makeTimeSlicer();
        const labelRe = /^([A-Za-z_][A-Za-z0-9_:]*)/;
        const seenFiles = new Set<string>();

        for (const memberFile of memberFiles) {
            const memberPath = memberFile.replace(/\//g, '\\');
            const norm = memberPath.toLowerCase();
            if (seenFiles.has(norm)) continue;
            seenFiles.add(norm);
            await timeSlice();

            // Cache-first (same discipline as loadTokensForFile): the member may
            // be open in the editor or seeded by an in-memory fixture.
            let raw = this.tokenCache.getDocumentTextByUriCaseInsensitive(
                `file:///${memberPath.replace(/\\/g, '/')}`);
            if (raw === null || raw === undefined) {
                try {
                    raw = readSourceText(memberPath);
                } catch {
                    continue;
                }
            }
            // #295: record the member + mtime for the disk cache's drift check.
            try { contributing.set(memberPath, fs.statSync(memberPath).mtimeMs); } catch { /* unreadable → skip */ }
            for (const line of raw.split(/\r?\n/)) {
                const m = labelRe.exec(line);
                if (!m) continue;
                const k = m[1].toLowerCase();
                let arr = entry.names.get(k);
                if (!arr) { arr = []; entry.names.set(k, arr); }
                if (!arr.includes(memberPath)) arr.push(memberPath);
            }
        }

        siblingLabelIndexCache.set(key, entry);
        // Persist only when anchored to real on-disk members (see #344 note above).
        if (contributing.size > 0) {
            saveIncludeIndex<Record<string, string[]>>('siblingindex', key, {
                signature: fingerprint,
                contributing: Object.fromEntries(contributing),
                payload: Object.fromEntries(entry.names),
            });
        }
        logger.info(`📇 [#345] sibling label index for ${path.basename(programFile)}: ${entry.names.size} name(s) across ${seenFiles.size} member(s)`);
        return entry;
    }
    
    /** The module's MEMBER token, following a first-statement INCLUDE shim (MemberHeaderResolver). */
    private async resolveMemberHeaderToken(tokens: Token[], currentDir: string, fromFile?: string): Promise<Token | undefined> {
        return resolveMemberHeaderToken(tokens, fromFile ?? path.join(currentDir, '_'));
    }

    /** See TokenHelper.normalizeMemberFilename — kept as a thin delegate for existing call sites. */
    private normalizeMemberFilename(name: string): string {
        return TokenHelper.normalizeMemberFilename(name);
    }

    /**
     * Find a structure field or sub-structure accessed via PRE:Field notation.
     * e.g. "ACMDataSets:Record" → prefix="ACMDataSets", fieldName="Record"
     * Finds the structure with structurePrefix="ACMDataSets" and returns scope='field'
     * so FAR only matches ACMDataSets:Record tokens (not bare "Record").
     */
    private async findPrefixedField(word: string, tokens: Token[], document: TextDocument): Promise<SymbolInfo | null | typeof NO_SUCH_FIELD> {
        const colonIndex = word.indexOf(':');
        if (colonIndex <= 0) return null;

        const prefixUpper = word.substring(0, colonIndex).toUpperCase();
        const fieldName = word.substring(colonIndex + 1); // preserve original case

        // Search current file
        const result = this.lookUpPrefixedField(prefixUpper, fieldName, tokens, document.uri);
        // Returns NO_SUCH_FIELD too, deliberately (#972): a prefix names one structure in a
        // program, so once this file holds it, the MEMBER parent and the INCLUDE chain below
        // have no other structure with that prefix to look in.
        if (result) return result;

        // If MEMBER file, search the parent PROGRAM file
        const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '').replace(/\//g, '\\'));
        const memberToken = await this.resolveMemberHeaderToken(tokens, path.dirname(currentFilePath), currentFilePath);
        if (memberToken?.referencedFile) {
            try {
                const memberFile = this.normalizeMemberFilename(memberToken.referencedFile);
                let resolvedPath = path.resolve(path.dirname(currentFilePath), memberFile);
                let parentUri = `file:///${resolvedPath.replace(/\\/g, '/')}`;

                // #119 — cache-first parity with findGlobalVariableInParentFile (:816-838):
                // the parent PROGRAM may be open in the editor (unsaved edits) or seeded by
                // an in-memory test fixture; consult the token cache first and read disk only
                // on a miss (matches the FAR family's 671d7cd8 discipline).
                let parentTokens: Token[] | null = this.tokenCache.getTokensByUriCaseInsensitive(parentUri);
                let parentDoc: TextDocument | null = null;
                if (parentTokens) {
                    const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(parentUri);
                    if (cachedText !== null) {
                        parentDoc = this.tokenCache.closedFileDocument(parentUri, cachedText);
                    }
                }
                if (!parentTokens || !parentDoc) {
                    if (!fs.existsSync(resolvedPath)) {
                        // #348: MEMBER targets aren't necessarily same-dir (#300 parity —
                        // generated multi-DLL apps put member modules in genfiles\src while
                        // the app main resolves via the RED). Redirection is the last tier;
                        // without it, prefixed fields of parent-inline FILEs dead-end here.
                        const solutionManager = SolutionManager.getInstance();
                        const viaRedirection = solutionManager
                            ? await solutionManager.findFileWithExtension(memberFile, currentFilePath)
                            : null;
                        if (!viaRedirection?.path || !fs.existsSync(viaRedirection.path)) {
                            return null;
                        }
                        resolvedPath = viaRedirection.path;
                        parentUri = pathToCanonicalUri(resolvedPath);
                        parentTokens = this.tokenCache.getTokensByUriCaseInsensitive(parentUri);
                        if (parentTokens) {
                            const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(parentUri);
                            if (cachedText !== null) {
                                parentDoc = this.tokenCache.closedFileDocument(parentUri, cachedText);
                            }
                        }
                    }
                }
                if (!parentTokens || !parentDoc) {
                    // #937: the text the closed-file cache holds; the file is read only when it has none.
                    parentDoc = this.tokenCache.closedFileDocumentFor(parentUri)
                        ?? this.tokenCache.closedFileDocument(parentUri, await readSourceTextAsync(resolvedPath));
                    parentTokens = this.tokenCache.getTokens(parentDoc);
                }
                const parentResult = this.lookUpPrefixedField(prefixUpper, fieldName, parentTokens, parentDoc.uri);
                if (parentResult) return parentResult;
            } catch (err) {
                logger.error(`Error reading MEMBER parent file for prefixed field: ${err}`);
            }
        }

        // #615: the INCLUDE chain - this file's, then the MEMBER parent's - through the resolver
        // hover already uses, so `MatchOption:NoCase` from an INCLUDEd `ITEMIZE(),PRE(MatchOption)`
        // resolves for F12 too. Before this, F12 fell through to the bare `NoCase` and found nothing.
        // Loaded at call time: MemberLocatorService imports this module.
        const { MemberLocatorService } = await import('./MemberLocatorService');
        this.chainLocator ??= new MemberLocatorService();
        const inChain = await this.chainLocator.findPrefixFieldTokenInChain(word.substring(0, colonIndex), fieldName, document);
        if (inChain) {
            const fromChain = this.lookUpPrefixedField(prefixUpper, fieldName, inChain.tokens, inChain.doc.uri);
            if (fromChain) return fromChain;
        }

        return null;
    }

    /** Public for #656: LikeTypeResolver looks for a PRE field in one given file (no include walk). */
    findPrefixedFieldInTokens(prefixUpper: string, fieldName: string, tokens: Token[], uri: string): SymbolInfo | null {
        const found = this.lookUpPrefixedField(prefixUpper, fieldName, tokens, uri);
        return found === NO_SUCH_FIELD ? null : found;
    }

    /**
     * The PRE field `prefixUpper:fieldName` in these tokens: the field, null when no structure
     * here has that prefix, or NO_SUCH_FIELD when one has and declares no such field (#972:
     * `REC:Nope` is "Unknown identifier", not the structure).
     */
    private lookUpPrefixedField(prefixUpper: string, fieldName: string, tokens: Token[], uri: string): SymbolInfo | null | typeof NO_SUCH_FIELD {
        // #955: `REC:Item.Total` names a member of what the field is, not a field of the
        // structure; answering with the structure below sent Go to Definition to the GROUP.
        if (fieldName.includes('.')) return null;
        const fieldNameUpper = fieldName.toUpperCase();

        // Find structure with matching structurePrefix (e.g. FILE,PRE(ACMDataSets))
        const structureToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.structurePrefix?.toUpperCase() === prefixUpper
        );
        if (!structureToken) return this.findLabelQualifiedFieldInTokens(prefixUpper, fieldName, tokens, uri);

        // Find child token within the structure's range
        const childToken = tokens.find(t => {
            if (t.line <= structureToken.line) return false;
            if (structureToken.finishesAt !== undefined && t.line > structureToken.finishesAt) return false;
            // Label at col 0 with matching value (e.g. a field named "Record")
            if (t.type === TokenType.Label && t.start === 0 && t.value.toUpperCase() === fieldNameUpper) return true;
            // Sub-structure with matching label (e.g. "Record  RECORD" → label="Record")
            if (t.type === TokenType.Structure && t.label?.toUpperCase() === fieldNameUpper) return true;
            return false;
        });

        // #972: no such field. A typed QUEUE(T) / GROUP(T), or a LIKE(T), takes fields its own
        // lines do not declare, so the structure stays the answer there; anywhere else the
        // word names nothing.
        if (!childToken && !takesFieldsFromAType(structureToken, tokens)) return NO_SUCH_FIELD;

        // Determine the field name value to use as searchWord — preserves original casing
        const resolvedName = childToken
            ? (childToken.type === TokenType.Structure ? (childToken.label ?? fieldName) : childToken.value)
            : fieldName;
        const targetToken = childToken ?? structureToken;

        // Synthetic token so token.value = fieldName (FAR uses token.value as searchWord)
        const syntheticToken: Token = {
            type: TokenType.Label,
            value: resolvedName,
            line: targetToken.line,
            start: targetToken.start,
            maxLabelLength: 0
        };

        logger.info(`✅ Found PRE:Field "${prefixUpper}:${fieldName}" — structure "${structureToken.label ?? structureToken.value}" at line ${targetToken.line} in ${uri}`);

        return {
            token: syntheticToken,
            type: 'field',
            scope: {
                token: structureToken, // structurePrefix used by collectFieldPrefixes
                type: 'field'
            },
            location: { uri, line: targetToken.line, character: targetToken.start },
            declaration: `${structureToken.label ?? structureToken.value} PRE(${prefixUpper})`,
            originalWord: `${prefixUpper}:${fieldName}`,
            searchWord: resolvedName
        };
    }

    /**
     * #610: `StructureLabel:Member` - the colon form of Field Qualification, for a qualifier
     * that is no structure's PRE(). Without it the caller fell back to the bare member name
     * and `Customer:Record` went to whichever FILE's RECORD came first.
     */
    private findLabelQualifiedFieldInTokens(labelUpper: string, fieldName: string, tokens: Token[], uri: string): SymbolInfo | null {
        const hit = findLabelQualifiedMember(tokens, labelUpper, fieldName);
        if (!hit) return null;
        const { structure, member } = hit;
        const resolvedName = member.type === TokenType.Structure ? (member.label ?? fieldName) : member.value;
        logger.info(`✅ Found Label:Field "${labelUpper}:${fieldName}" — structure "${structure.label}" at line ${member.line} in ${uri}`);
        return {
            token: { type: TokenType.Label, value: resolvedName, line: member.line, start: member.start, maxLabelLength: 0 },
            type: 'field',
            scope: { token: structure, type: 'field' },
            location: { uri, line: member.line, character: member.start },
            declaration: `${structure.label} ${structure.value}`,
            originalWord: `${structure.label}:${resolvedName}`,
            searchWord: resolvedName
        };
    }

    /**
     * Find a structure field declaration — a col-0 Label whose parent token is a Structure (QUEUE, GROUP, CLASS, FILE).
     * Used when the cursor is on a field declaration line inside a structure definition.
     */
    findStructureField(word: string, tokens: Token[], line: number, document: TextDocument): SymbolInfo | null {
        const fieldToken = tokens.find(t =>
            t.type === TokenType.Label &&
            t.start === 0 &&
            t.line === line &&
            t.parent !== undefined &&
            t.parent.type === TokenType.Structure &&
            t.value.toLowerCase() === word.toLowerCase()
        );

        if (!fieldToken) {
            return null;
        }

        logger.info(`✅ Found structure field: ${fieldToken.value} at line ${fieldToken.line} (parent: ${fieldToken.parent!.value})`);

        const lineTokens = tokens.filter(t => t.line === fieldToken.line);
        const declaration = lineTokens.map(t => t.value).join(' ');

        return {
            token: fieldToken,
            type: 'field',
            scope: {
                token: fieldToken.parent!,
                type: 'field'
            },
            location: {
                uri: document.uri,
                line: fieldToken.line,
                character: fieldToken.start
            },
            declaration,
            originalWord: word,
            searchWord: word
        };
    }

    /**
     * Find a global variable definition
     * 
     * Global variables are declared at the start of a PROGRAM file, before the first CODE section.
     * 
     * Search strategy (follows Clarion's MEMBER architecture):
     * 1. Search current file (before first CODE)
     * 2. If current file has MEMBER('file.clw'), search that parent file
     * 3. Return null if not found
     * 
     * Note: MEMBER files can only reference ONE parent PROGRAM file, so max 2 files searched.
     * 
     * @param word - The variable name to find
     * @param tokens - Tokens of current document
     * @param document - Current document
     * @returns SymbolInfo if found, null otherwise
     */
    async findGlobalVariable(word: string, tokens: Token[], document: TextDocument): Promise<SymbolInfo | null> {
        sfPerfStats.globalCalls++;
        const perfT0 = Date.now();
        try {
            return await this.findGlobalVariableInner(word, tokens, document);
        } finally {
            sfPerfStats.globalMs += Date.now() - perfT0;
        }
    }

    private async findGlobalVariableInner(word: string, tokens: Token[], document: TextDocument): Promise<SymbolInfo | null> {
        logger.info(`🔍 findGlobalVariable: searching for "${word}"`);

        // Step 1: Search current file for global variable (before first CODE/PROCEDURE)
        const currentFileResult = this.findGlobalVariableInCurrentFile(word, tokens, document);
        if (currentFileResult) {
            return currentFileResult;
        }

        // #334: declarations pulled in via `INCLUDE(...)` at module/global scope
        // (Clarion shops routinely declare solution-wide globals in .inc files
        // included from every main module). #344: chain indexed once per host.
        const currentIncludeResult = await this.findGlobalVariableInIncludes(word, tokens, document);
        if (currentIncludeResult) {
            return currentIncludeResult;
        }

        // Step 2: If not found and current file has MEMBER token, search parent file
        const currentFilePathForMember = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '').replace(/\//g, '\\'));
        const memberToken = await this.resolveMemberHeaderToken(tokens, path.dirname(currentFilePathForMember), currentFilePathForMember);

        if (memberToken && memberToken.referencedFile) {
            logger.info(`Found MEMBER reference to: ${memberToken.referencedFile}`);
            const parentResult = await this.findGlobalVariableInParentFile(
                word, this.normalizeMemberFilename(memberToken.referencedFile), document
            );
            if (parentResult) return parentResult;
            // Fall through to equates.clw check
        }
        
        logger.info(`❌ Global variable "${word}" not found in current file or parent`);

        // Step 3: Check equates.clw — implicitly in global scope for all Clarion programs
        const solutionManager = SolutionManager.getInstance();
        if (solutionManager) {
            const equatesTokens = solutionManager.getEquatesTokens();
            const equatesPath = solutionManager.getEquatesPath();
            if (equatesTokens && equatesTokens.length > 0 && equatesPath) {
                const equatesVar = equatesTokens.find(t =>
                    (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                    t.start === 0 &&
                    t.value.toLowerCase() === word.toLowerCase()
                );
                if (equatesVar) {
                    logger.info(`✅ Found "${word}" in equates.clw at line ${equatesVar.line}`);
                    const typeInfo = SymbolFinderService.extractTypeInfo(equatesVar, equatesTokens);
                    const lineTokens = equatesTokens.filter(t => t.line === equatesVar.line);
                    const declaration = lineTokens.map(t => t.value).join(' ');
                    const equatesUri = `file:///${equatesPath.replace(/\\/g, '/')}`;
                    return {
                        token: equatesVar,
                        type: typeInfo,
                        scope: { token: equatesVar, type: 'global' },
                        location: { uri: equatesUri, line: equatesVar.line, character: equatesVar.start },
                        declaration,
                        originalWord: word,
                        searchWord: word
                    };
                }
            }
        }

        return null;
    }
    
    /**
     * Current-file half of the global lookup: a column-0 Label with no parent
     * token (structure fields never qualify — they need their PRE()/dot
     * qualifier) declared before the first CODE, or before the first
     * PROCEDURE when the file has no CODE marker.
     *
     * #265: public so VariableHoverResolver.findGlobalVariableHover shares
     * this exact decision with F12 instead of running its own scan.
     */
    public findGlobalVariableInCurrentFile(word: string, tokens: Token[], document: TextDocument): SymbolInfo | null {
        // Global scope ends at the first CODE, or the first PROCEDURE if there is no CODE.
        // #711 — the labels before it are indexed once per token array: a miss (the usual answer
        // for a word declared in another file) walked every token in the document.
        const globalVar = globalScopeIndex(tokens).plainLabels.get(word.toLowerCase());

        if (!globalVar) {
            return null;
        }

        logger.info(`✅ Found global variable in current file: ${globalVar.value} at line ${globalVar.line}`);

        const typeInfo = SymbolFinderService.extractTypeInfo(globalVar, tokens);
        const lineTokens = tokensOnLine(tokens, globalVar.line);
        const declaration = lineTokens.map(t => t.value).join(' ');

        return {
            token: globalVar,
            type: typeInfo,
            scope: {
                token: globalVar,
                type: 'global'
            },
            location: {
                uri: document.uri,
                line: globalVar.line,
                character: globalVar.start
            },
            declaration: declaration,
            originalWord: word,
            searchWord: word
        };
    }

    /**
     * Helper: Find global variable in MEMBER parent file
     *
     * @param word - Variable name to find
     * @param parentFile - Relative path to parent file (from MEMBER token)
     * @param currentDocument - Current document (to resolve relative path)
     * @returns SymbolInfo if found, null otherwise
     */
    private async findGlobalVariableInParentFile(word: string, parentFile: string, currentDocument: TextDocument): Promise<SymbolInfo | null> {
        const currentFilePath = decodeURIComponent(currentDocument.uri.replace('file:///', ''));
        const currentFileDir = path.dirname(currentFilePath);
        let resolvedPath = path.resolve(currentFileDir, parentFile);
        let parentUri = `file:///${resolvedPath.replace(/\\/g, '/')}`;

        logger.info(`Searching parent file: ${resolvedPath}`);

        // Cache-first lookup — parent may be open in editor (with unsaved
        // edits) or seeded by an in-memory test fixture. Disk read happens
        // only when the cache misses; matches the FAR family's `671d7cd8`
        // discipline.
        let parentTokens: Token[] | null = this.tokenCache.getTokensByUriCaseInsensitive(parentUri);
        let parentDoc: TextDocument | null = null;
        if (parentTokens) {
            const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(parentUri);
            if (cachedText !== null) {
                parentDoc = this.tokenCache.closedFileDocument(parentUri, cachedText);
            }
        }

        try {
            if (!parentTokens || !parentDoc) {
                if (!fs.existsSync(resolvedPath)) {
                    // #300: MEMBER targets aren't necessarily same-dir — generated multi-DLL
                    // apps put member modules in genfiles\src while the app main lives elsewhere
                    // (project root per the RED). Cache first, same-dir next, redirection LAST —
                    // the same shape every other cross-file resolution path uses. Without this
                    // the whole Tier-6 global walk dead-ended and the undeclared-variable
                    // diagnostic flagged parent-file globals that hover resolves. The fresh-read
                    // URI is canonical (#251) — hand-built file:/// shapes keep causing
                    // cache-identity bugs.
                    const solutionManager = SolutionManager.getInstance();
                    // #396: converge on the SAME owner-project redirection resolver hover uses
                    // (resolveViaProjectRedirection → the owning project's .red parser) FIRST, so
                    // the diagnostic and hover can't disagree on the parent's location. In a
                    // generated multi-DLL app the member lives in a DLL project's genfiles\src while
                    // the PROGRAM (holding .app global data) lives in the exe project; hover's .red
                    // lookup finds it but findFileWithExtension's sourceFiles-first search missed —
                    // flagging a global hover resolves. findFileWithExtension stays as the secondary
                    // fallback for shapes the .red parser doesn't cover.
                    const viaProjectRed = resolveViaProjectRedirection328(parentFile, currentFilePath);
                    const viaRedirection = viaProjectRed
                        ? { path: viaProjectRed }
                        : solutionManager
                            ? await solutionManager.findFileWithExtension(parentFile, currentFilePath)
                            : null;
                    if (viaRedirection?.path && fs.existsSync(viaRedirection.path)) {
                        logger.info(`✅ #396/#300: MEMBER parent '${parentFile}' resolved via redirection: ${viaRedirection.path}`);
                        resolvedPath = viaRedirection.path;
                        parentUri = pathToCanonicalUri(resolvedPath);
                        // The redirected target may itself be cached (open in the editor)
                        parentTokens = this.tokenCache.getTokensByUriCaseInsensitive(parentUri);
                        if (parentTokens) {
                            const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(parentUri);
                            if (cachedText !== null) {
                                parentDoc = this.tokenCache.closedFileDocument(parentUri, cachedText);
                            }
                        }
                    } else {
                        logger.warn(`Parent file not found: ${resolvedPath}`);
                        return null;
                    }
                }
            }
            if (!parentTokens || !parentDoc) {
                // #937: the text the closed-file cache holds; the file is read only when it has none.
                parentDoc = this.tokenCache.closedFileDocumentFor(parentUri)
                    ?? this.tokenCache.closedFileDocument(parentUri, await readSourceTextAsync(resolvedPath));
                parentTokens = this.tokenCache.getTokens(parentDoc);
            }

            const firstCodeToken = parentTokens.find(t => 
                t.type === TokenType.Keyword && 
                t.value.toUpperCase() === 'CODE'
            );
            
            // If no CODE found, look for first PROCEDURE as the boundary
            const firstProcedure = parentTokens.find(t =>
                t.subType === TokenType.Procedure ||
                t.subType === TokenType.GlobalProcedure
            );
            
            // Global scope ends at first CODE, or first PROCEDURE if no CODE found
            const globalScopeEndLine = firstCodeToken ? firstCodeToken.line : 
                                      firstProcedure ? firstProcedure.line :
                                      Number.MAX_SAFE_INTEGER;
            
            const globalVar = parentTokens.find(t =>
                t.type === TokenType.Label &&
                t.start === 0 &&
                t.line < globalScopeEndLine &&
                t.value.toLowerCase() === word.toLowerCase()
            );
            
            if (globalVar) {
                logger.info(`✅ Found global variable in MEMBER parent: ${globalVar.value} at line ${globalVar.line}`);
                
                const typeInfo = SymbolFinderService.extractTypeInfo(globalVar, parentTokens);
                const lineTokens = parentTokens.filter(t => t.line === globalVar.line);
                const declaration = lineTokens.map(t => t.value).join(' ');
                
                return {
                    token: globalVar,
                    type: typeInfo,
                    scope: {
                        token: globalVar,
                        type: 'global'
                    },
                    location: {
                        uri: parentDoc.uri,
                        line: globalVar.line,
                        character: globalVar.start
                    },
                    declaration: declaration,
                    originalWord: word,
                    searchWord: word
                };
            }
            
            // #334: not among the parent's own labels — follow the parent's
            // global-scope INCLUDE chain (main modules declare shared globals
            // via `INCLUDE('Globals.inc'),ONCE`-style pulls; #344: indexed once).
            const includeResult = await this.findGlobalVariableInIncludes(word, parentTokens, parentDoc);
            if (includeResult) return includeResult;

            logger.info(`❌ Global variable "${word}" not found in parent file`);
            return null;

        } catch (err) {
            logger.error(`Error reading MEMBER parent file: ${err}`);
            return null;
        }
    }

    /**
     * #334/#344 — resolve a global declared in the host's data-scope INCLUDE
     * chain. #334's original walk exhausted the ENTIRE chain per unresolved
     * name — on a real generated app the parent's chain is the whole
     * ABC/libsrc universe and the undeclared-variable augment feeds it dozens
     * of names (74s measured). The chain is now indexed ONCE per host
     * (name → declaration site), TTL-bounded and evicted wholesale by the
     * #340 watched-files handler; lookups are O(1).
     */
    private async findGlobalVariableInIncludes(
        word: string,
        hostTokens: Token[],
        hostDoc: TextDocument
    ): Promise<SymbolInfo | null> {
        const key = decodeURIComponent(hostDoc.uri.replace(/^file:\/\/\/?/i, '')).toLowerCase();
        // #340 lesson: the path alone is not identity — a host whose CONTENT
        // changed (live edits, or a reused synthetic path in tests) must not
        // serve the old chain. Chain-FILE changes are covered by the TTL and
        // the #340 watcher eviction.
        const hostText = hostDoc.getText();
        let entry = includeChainIndexCache.get(key);
        if (!entry || Date.now() - entry.builtAt > CHAIN_INDEX_TTL_MS || entry.hostText !== hostText) {
            // #295: identity of THIS index = the host's content (which INCLUDEs it
            // pulls, and in what order). Any host edit changes the hash → rebuild.
            const signature = crypto.createHash('md5').update(hostText).digest('hex');
            // Reuse the mtime-validated disk cache before re-tokenizing the chain.
            const disk = loadIncludeIndex<Record<string, ChainDeclInfo>>('chainindex', key);
            if (disk && await includeIndexFresh(disk, signature)) {
                entry = {
                    builtAt: Date.now(),
                    hostText,
                    names: new Map(Object.entries(disk.payload)),
                    contributing: new Map(Object.entries(disk.contributing)),
                };
                includeChainIndexCache.set(key, entry);
                includeIndexDiskReuseCount++;
                logger.info(`📇 [#344/#295] include-chain index for ${path.basename(key)} served from disk: ${entry.names.size} name(s)`);
            } else {
                entry = { builtAt: Date.now(), hostText, names: new Map(), contributing: new Map() };
                await this.buildIncludeChainIndex(hostTokens, hostDoc, new Set<string>(), entry.names, entry.contributing);
                includeChainIndexCache.set(key, entry);
                chainIndexBuildCount++;
                // Only persist a build anchored to real on-disk files — an empty
                // contributing set (synthetic/in-memory fixture, or a host with no
                // resolvable includes) can't be validated on reload, so it must not
                // be reused across sessions.
                if (entry.contributing.size > 0) {
                    saveIncludeIndex<Record<string, ChainDeclInfo>>('chainindex', key, {
                        signature,
                        contributing: Object.fromEntries(entry.contributing),
                        payload: Object.fromEntries(entry.names),
                    });
                }
                logger.info(`📇 [#344] include-chain index for ${path.basename(key)}: ${entry.names.size} global name(s)`);
            }
        }

        const decl = entry.names.get(word.toLowerCase());
        if (!decl) return null;

        const declPath = decodeURIComponent(decl.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
        const loaded = this.loadTokensForFile(declPath);
        if (!loaded) return null;
        const declared = loaded.tokens.find(tok =>
            tok.type === TokenType.Label &&
            tok.line === decl.line &&
            tok.start === decl.character);
        if (!declared) return null;

        // #1015 - a `pre:label` entry (#347) is a field of a PRE'd structure, not a global named
        // with a colon: answer it as findPrefixedField does (scope 'field', the structure, the
        // bare label to search). Answered as a global named `STK:Level`, Find All References
        // missed the `STK:Level` use itself and Rename left it under the old name. A label that
        // holds a colon of its own (`Glo:Var LONG`) carries no structure prefix and stays global.
        // Taken only when it lands on this very label: for a typed QUEUE(T) / GROUP(T), or a
        // structure holding a LIKE(T) field, findPrefixedFieldInTokens answers a field its own
        // lines do not declare with the structure's line (#972); a missing field elsewhere is null.
        const colon = word.indexOf(':');
        if (colon > 0 && declared.structurePrefix?.toLowerCase() === word.substring(0, colon).toLowerCase()) {
            const asField = this.findPrefixedFieldInTokens(
                word.substring(0, colon).toUpperCase(), word.substring(colon + 1), loaded.tokens, loaded.document.uri);
            if (asField && asField.location.line === declared.line && asField.location.character === declared.start) return asField;
        }

        const typeInfo = SymbolFinderService.extractTypeInfo(declared, loaded.tokens);
        const lineTokens = loaded.tokens.filter(tok => tok.line === declared.line);
        return {
            token: declared,
            type: typeInfo,
            scope: { token: declared, type: 'global' },
            location: {
                uri: loaded.document.uri,
                line: declared.line,
                character: declared.start
            },
            declaration: lineTokens.map(tok => tok.value).join(' '),
            originalWord: word,
            searchWord: word
        };
    }

    /**
     * #344 — one recursive walk of the host's data-scope include chain,
     * collecting every qualifying column-0 declaration label (same guards as
     * #334: data-scope includes only — MAP/MODULE prototype pulls excluded —
     * and `X PROCEDURE(...)` labels never count as globals). First
     * declaration wins on name collisions (Clarion include order).
     */
    private async buildIncludeChainIndex(
        hostTokens: Token[],
        hostDoc: TextDocument,
        visited: Set<string>,
        names: Map<string, ChainDeclInfo>,
        contributing: Map<string, number>,
        // #367: ONE slicer shared across the whole recursive walk. A fresh
        // makeTimeSlicer() per recursion frame reset the 25ms budget at every level,
        // so a chain N deep could run 25×N ms of synchronous tokenizing before a
        // single yield fired — the ~1.4s undeclaredVar block. The top-level caller
        // omits it (fresh slicer); recursive calls thread this one through.
        timeSlice: () => Promise<void> = makeTimeSlicer()
    ): Promise<void> {
        const boundary = SymbolFinderService.globalScopeEndLine(hostTokens);
        const hostPath = decodeURIComponent(hostDoc.uri.replace('file:///', ''));
        const hostDir = path.dirname(hostPath);

        for (const t of hostTokens) {
            if (t.type !== TokenType.Directive || t.value.toUpperCase() !== 'INCLUDE') continue;
            if (t.inactiveByCondition) continue; // #807: in a COMPILE/OMIT block that does not compile
            if (t.line >= boundary) continue;
            await timeSlice();

            // Only follow DATA-scope includes — an INCLUDE inside a structure
            // (MAP/MODULE prototype pull, #322 shape) brings in prototypes.
            const insideStructure = hostTokens.some(s =>
                s.type === TokenType.Structure &&
                s.finishesAt !== undefined &&
                s.line <= t.line && s.finishesAt >= t.line);
            if (insideStructure) continue;

            const fileToken = hostTokens.find(s =>
                s.line === t.line && s.start > t.start && s.type === TokenType.String);
            if (!fileToken) continue;
            const includeName = fileToken.value.replace(/^'|'$/g, '').replace(/''/g, "'").trim();
            if (!includeName) continue;

            const visitKey = includeName.toLowerCase();
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);

            let resolvedPath = path.resolve(hostDir, includeName);
            let loaded = this.loadTokensForFile(resolvedPath);
            if (!loaded) {
                const solutionManager = SolutionManager.getInstance();
                const viaRedirection = solutionManager
                    ? await solutionManager.findFileWithExtension(includeName, hostPath)
                    : null;
                if (viaRedirection?.path) {
                    resolvedPath = viaRedirection.path;
                    loaded = this.loadTokensForFile(viaRedirection.path);
                }
            }
            if (!loaded) {
                logger.info(`[#334] INCLUDE target not resolvable: ${includeName} (from ${hostDoc.uri})`);
                continue;
            }
            const included = loaded;
            // #295: record this chain file + its mtime so a warm start can validate
            // the persisted index and skip re-tokenizing it. Best-effort — a file we
            // can't stat simply isn't recorded (its absence fails the freshness check
            // on reload, forcing a safe rebuild).
            try { contributing.set(resolvedPath, fs.statSync(resolvedPath).mtimeMs); } catch { /* unreadable → skip */ }

            const includedBoundary = SymbolFinderService.globalScopeEndLine(included.tokens);
            // One pass for the prototype/impl-label exclusion: lines carrying a
            // PROCEDURE/FUNCTION token after column 0.
            const procedureLines = new Set<number>();
            for (const tok of included.tokens) {
                if (tok.start > 0 &&
                    (tok.value.toUpperCase() === 'PROCEDURE' || tok.value.toUpperCase() === 'FUNCTION')) {
                    procedureLines.add(tok.line);
                }
            }
            for (const tok of included.tokens) {
                if (tok.type !== TokenType.Label || tok.start !== 0) continue;
                if (tok.line >= includedBoundary) continue;
                if (procedureLines.has(tok.line)) continue;
                if (tok.parent === undefined) {
                    const k = tok.value.toLowerCase();
                    if (!names.has(k)) {
                        names.set(k, { uri: included.document.uri, line: tok.line, character: tok.start });
                    }
                    continue;
                }
                // #347: structure member — reachable only as PREFIX:Label, via the
                // nearest ancestor structure carrying a non-empty PRE() (the
                // JCA:StartedDate shape: FILE,PRE(JCA) → Record RECORD,PRE() →
                // field). Bare member names stay un-indexed (#265: PRE()'d fields
                // need their qualifier).
                let anc: Token | undefined = tok.parent;
                while (anc && !anc.structurePrefix) { anc = anc.parent; }
                if (!anc?.structurePrefix) continue;
                const pk = `${anc.structurePrefix.toLowerCase()}:${tok.value.toLowerCase()}`;
                if (!names.has(pk)) {
                    names.set(pk, { uri: included.document.uri, line: tok.line, character: tok.start });
                }
            }

            // Nested includes (e.g. Globals.inc itself INCLUDEs deeper files).
            await this.buildIncludeChainIndex(included.tokens, included.document, visited, names, contributing, timeSlice);
        }
    }

    /**
     * Global scope ends at the first CODE keyword, else the first PROCEDURE,
     * else never (pure declaration files like .inc). Same convention as
     * `findGlobalVariableInCurrentFile` / the MEMBER-parent walk.
     */
    private static globalScopeEndLine(tokens: Token[]): number {
        const firstCodeToken = tokens.find(t =>
            t.type === TokenType.Keyword &&
            t.value.toUpperCase() === 'CODE'
        );
        if (firstCodeToken) return firstCodeToken.line;

        const firstProcedure = tokens.find(t =>
            t.subType === TokenType.Procedure ||
            t.subType === TokenType.GlobalProcedure
        );
        return firstProcedure ? firstProcedure.line : Number.MAX_SAFE_INTEGER;
    }

    private loadTokensForFile(filePath: string): { document: TextDocument; tokens: Token[] } | null {
        const uri = `file:///${filePath.replace(/\\/g, '/')}`;

        let tokens: Token[] | null = this.tokenCache.getTokensByUriCaseInsensitive(uri);
        let doc: TextDocument | null = null;
        if (tokens) {
            const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(uri);
            if (cachedText !== null) {
                doc = this.tokenCache.closedFileDocument(uri, cachedText);
            }
        }

        try {
            if (!tokens || !doc) {
                if (!fs.existsSync(filePath)) {
                    return null;
                }
                // #937: the text the closed-file cache holds; the file is read only when it has none.
                doc = this.tokenCache.closedFileDocumentFor(uri)
                    ?? this.tokenCache.closedFileDocument(uri, readSourceText(filePath));
                tokens = this.tokenCache.getTokens(doc);
            }

            return { document: doc, tokens };
        } catch (err) {
            logger.error(`Error loading sibling MEMBER file ${filePath}: ${err}`);
            return null;
        }
    }
    
    /**
     * Search for a variable/symbol with full word first, then fallback to stripped prefix
     * This implements the Phase 1 fix for labels with colons (e.g., "BRW1::View:Browse")
     * 
     * Search order:
     * 1. Try full word (e.g., "BRW1::View:Browse")
     * 2. If not found and has colon, try stripped (e.g., "Browse")
     * 3. Try parameter, local, module, then global scope
     */
    async findSymbol(
        word: string,
        document: TextDocument,
        position: { line: number; character: number },
        scopeToken?: Token
    ): Promise<SymbolInfo | null> {
        const tokens = this.tokenCache.getTokens(document);
        // #963: the #374 built-in gates below hold only where the built-in may be meant.
        const builtinMeant = () => mayBeBuiltinUse(documentLines(document), position.line, position.character, word);

        logger.info(`🔍 Finding symbol: "${word}" at line ${position.line}`);
        
        // Get scope if not provided
        const currentScope = scopeToken || TokenHelper.getInnermostScopeAtLine(tokens, position.line);
        
        if (!currentScope) {
            logger.info('No scope found, checking module/global only');
            
            // Try module variable
            const moduleResult = this.findModuleVariable(word, tokens, document);
            if (moduleResult) return moduleResult;

            // #362 — proc index before BOTH cross-file variable tiers (no locals
            // exist here to shadow, so it is unconditionally safe). Skips the
            // include-chain global index build and the sibling family build.
            const procNoScope = await this.findProcedureViaIndex(word, document);
            if (procNoScope) {
                logger.info(`✅ Found as indexed procedure (no-scope, skipped cross-file variable tiers): ${word}`);
                return procNoScope;
            }

            // #374 — a built-in (LONGPATH, CLIP, OPEN…) has no source declaration
            // to find: the cross-file tiers below cold-build the include-chain +
            // sibling-family indexes (~20s+ first-ever, measured 24.5s on F12
            // LONGPATH) only to prove a miss. Every cheaper tier has had its turn
            // — module data above, and a user MAP procedure shadowing a built-in
            // name resolves via the proc index — so bail before the expense.
            // Same precedent as #345's candidate filter ("'OPEN' alone triggered
            // the full include-chain cold build").
            // #963: only where the built-in may be meant (a call, or a bare YIELD); a label,
            // `Grp.Size` or `Clip = 1` names a declaration of the program, looked for below.
            if (builtinMeant()) {
                logger.info(`⏭️ [#374] "${word}" is a built-in — skipping cross-file tiers (no-scope)`);
                return null;
            }
            // #420: a predefined compiler flag (DLL_MODE, _DEBUG_, _C80_ …) has no source
            // declaration anywhere — same reasoning, same bail point.
            if (CompilerFlagService.getInstance().isCompilerFlag(word)) {
                logger.info(`⏭️ [#420] "${word}" is a predefined compiler flag — skipping cross-file tiers (no-scope)`);
                return null;
            }

            // #319 (reopen): global BEFORE the sibling walk. Globals like
            // GlobalResponse occur in EVERY member module, so the index prune
            // can't help the walk — and the parent lookup is one file. Clarion
            // visibility agrees: global data IS in scope here; a sibling's
            // module data is not (the walk stays as a last-resort finder).
            const globalResult = await this.findGlobalVariable(word, tokens, document);
            if (globalResult) return globalResult;

            const siblingModuleResult = await this.findModuleVariableInSiblingMembers(word, document, position);
            if (siblingModuleResult) return siblingModuleResult;

            // #615: PRE:Field / Label:Member, as the scoped path tries it after the same tiers. A
            // PROGRAM's own code has no enclosing procedure, so this branch is where it lands -
            // and without the step `MatchOption:NoCase` there resolved nothing.
            if (word.indexOf(':') > 0) {
                const prefixedResult = await this.findPrefixedField(word, tokens, document);
                // #972: NO_SUCH_FIELD (the structure with that prefix has no such field) is no
                // answer; a label written as the whole colon word may still be, below.
                if (prefixedResult && prefixedResult !== NO_SUCH_FIELD) return prefixedResult;
            }

            // Try structure field (col-0 Label with a parent Structure token, e.g. queue/group fields in INC)
            const fieldResult = this.findStructureField(word, tokens, position.line, document);
            if (fieldResult) return fieldResult;

            // #922 — a colon word nothing above resolved: a procedure the index knows by that
            // name (the index holds colon-labelled bodies since #912).
            if (word.includes(':')) {
                return this.findProcedureViaIndex(word, document, true);
            }

            return null;
        }
        
        // Phase 1 fix: Try FULL word first
        logger.info(`Trying full word: "${word}"`);

        if (currentScope.subType === TokenType.Routine) {
            let result = this.findRoutineLocalVariable(word, tokens, currentScope, document);
            if (result) {
                logger.info(`✅ Found as routine-local variable: ${word}`);
                return result;
            }
        }
        
        // 1. Try as parameter
        let result = this.findParameter(word, document, currentScope);
        if (result) {
            logger.info(`✅ Found as parameter: ${word}`);
            return result;
        }
        
        // 2. Try as local variable
        result = this.findLocalVariable(word, tokens, currentScope, document, undefined, position.line);
        if (result) {
            logger.info(`✅ Found as local variable: ${word}`);
            return result;
        }
        
        // 3. Try as module variable
        result = this.findModuleVariable(word, tokens, document);
        if (result) {
            logger.info(`✅ Found as module variable: ${word}`);
            return result;
        }

        // 3b. #362 — a name the procedure index knows is a PROCEDURE (a MAP/MODULE
        // prototype in an INCLUDEd library header, e.g. NetTalk's NetDebugTrace) is
        // neither a global nor a module variable — the two cross-file tiers below
        // BOTH pay to prove that the hard way: findGlobalVariable builds the host's
        // #344 include-chain global index, and the sibling walk builds the whole
        // program family's label index (~15s each on a big program). Since a name
        // in the procedure index cannot also be a variable (same namespace in
        // Clarion), resolve it here — after the cheap in-document tiers so a
        // same-named local still shadows — and skip BOTH expensive tiers.
        result = await this.findProcedureViaIndex(word, document);
        if (result) {
            logger.info(`✅ Found as indexed procedure (skipped cross-file variable tiers): ${word}`);
            return result;
        }

        // 3c. #374 — a built-in (LONGPATH, CLIP, OPEN…) has no source declaration
        // to find: the two cross-file tiers below cold-build the include-chain +
        // sibling-family indexes (~20s+ first-ever, measured 24.5s on F12
        // LONGPATH) only to prove a miss. Every cheaper tier has had its turn —
        // a same-named local/module variable shadows above (tiers 1-3), and a
        // user MAP procedure shadowing a built-in name resolves via the proc
        // index (3b) — so bail before the expense. Same precedent as #345's
        // candidate filter ("'OPEN' alone triggered the full include-chain cold
        // build").
        // #963: as above, only where the built-in may be meant.
        if (builtinMeant()) {
            logger.info(`⏭️ [#374] "${word}" is a built-in — skipping cross-file tiers`);
            return null;
        }
        // #420: a predefined compiler flag (DLL_MODE, _DEBUG_, _C80_ …) has no source
        // declaration anywhere — same reasoning, same bail point.
        if (CompilerFlagService.getInstance().isCompilerFlag(word)) {
            logger.info(`⏭️ [#420] "${word}" is a predefined compiler flag — skipping cross-file tiers`);
            return null;
        }

        // 4. Try as global variable — #319 (reopen): BEFORE the sibling walk.
        // Globals like GlobalResponse occur in EVERY member module (the index
        // prune can't help), and the parent lookup is one file vs a 161-file
        // family tokenization. Clarion visibility agrees: global data IS in
        // scope in a member; a sibling's module data is not.
        result = await this.findGlobalVariable(word, tokens, document);
        if (result) {
            logger.info(`✅ Found as global variable: ${word}`);
            return result;
        }

        result = await this.findModuleVariableInSiblingMembers(word, document, position);
        if (result) {
            logger.info(`✅ Found as sibling MEMBER module variable: ${word}`);
            return result;
        }
        
        // If not found and word has colon, first try to resolve as PRE:Field notation.
        // e.g. "ACMDataSets:Record" → find structure with structurePrefix="ACMDataSets",
        // return scope='field' so FAR only matches ACMDataSets:Record tokens (not bare "Record").
        const colonIdx = word.indexOf(':');
        // #972: the structure with that prefix has no such field. The word is then a label
        // written as the whole colon word (`REC:Nope EQUATE(3)`, a `Fn:Co` procedure: the
        // tiers above and below) or unknown - never the bare name after the prefix, so the
        // stripped retry is skipped: it handed `REC:Nope` to a local named `Nope`.
        let noSuchField = false;
        if (colonIdx > 0) {
            const prefixedResult = await this.findPrefixedField(word, tokens, document);
            if (prefixedResult === NO_SUCH_FIELD) {
                logger.info(`"${word}": the structure with that prefix declares no such field`);
                noSuchField = true;
            } else if (prefixedResult) {
                logger.info(`✅ Found as prefixed field (PRE:Field): ${word}`);
                return prefixedResult;
            }
        }

        // If not found and word has colon, try with stripped prefix
        const colonIndex = word.lastIndexOf(':');
        if (colonIndex > 0 && !noSuchField) {
            const searchWord = word.substring(colonIndex + 1);
            logger.info(`Full word not found, trying stripped: "${searchWord}"`);

            if (currentScope.subType === TokenType.Routine) {
                result = this.findRoutineLocalVariable(searchWord, tokens, currentScope, document, word);
                if (result) {
                    logger.info(`✅ Found as routine-local variable (stripped): ${searchWord}`);
                    return result;
                }
            }
            
            // Try parameter with stripped word
            result = this.findParameter(searchWord, document, currentScope);
            if (result) {
                logger.info(`✅ Found as parameter (stripped): ${searchWord}`);
                result.originalWord = word; // Keep original word
                return result;
            }
            
            // Try local variable with stripped word
            result = this.findLocalVariable(searchWord, tokens, currentScope, document, word, position.line);
            if (result) {
                logger.info(`✅ Found as local variable (stripped): ${searchWord}`);
                return result;
            }
            
            // Try module variable with stripped word
            result = this.findModuleVariable(searchWord, tokens, document);
            if (result) {
                logger.info(`✅ Found as module variable (stripped): ${searchWord}`);
                result.originalWord = word;
                return result;
            }

            // Try global variable with stripped word — #319: global before the
            // sibling walk (same rationale as tier 4).
            result = await this.findGlobalVariable(searchWord, tokens, document);
            if (result) {
                logger.info(`✅ Found as global variable (stripped): ${searchWord}`);
                result.originalWord = word;
                return result;
            }

            result = await this.findModuleVariableInSiblingMembers(searchWord, document, position);
            if (result) {
                logger.info(`✅ Found as sibling MEMBER module variable (stripped): ${searchWord}`);
                result.originalWord = word;
                return result;
            }
        }
        
        // 5. Try as procedure declaration (MAP or global PROCEDURE)
        result = this.findProcedureDeclaration(word, tokens, document);
        if (result) {
            logger.info(`✅ Found as procedure declaration: ${word}`);
            return result;
        }

        // 6. #922 — a colon word nothing above resolved: a procedure the index knows by that
        // name (`Fn:Co`). Last, so it can add an answer and never take one from a variable,
        // a prefixed field or a prototype in this file.
        if (colonIdx > 0) {
            result = await this.findProcedureViaIndex(word, document, true);
            if (result) {
                logger.info(`✅ Found as indexed procedure (colon name, last resort): ${word}`);
                return result;
            }
        }

        logger.info(`❌ Symbol "${word}" not found`);
        return null;
    }

    /**
     * Find a MAP or global procedure declaration by name.
     * 
     * Determines scope based on where the MAP declaration lives:
     * - Inside a GlobalProcedure or MethodImplementation → local MAP → scope='local'
     *   (callable only within that procedure and methods of locally-defined classes;
     *    FAR searches the current file with no line-range restriction)
     * - At module level in a MEMBER file → module MAP → scope='module'
     *   (available only within this MEMBER module; FAR searches current file only)
     * - At module level in a PROGRAM file → global MAP → scope='global'
     *   (available throughout the program; FAR searches all project files)
     */
    findProcedureDeclaration(word: string, tokens: Token[], document: TextDocument): SymbolInfo | null {
        const wordLower = word.toLowerCase();
        // Accept both Procedure-typed and Function-typed tokens — modern Clarion treats
        // PROCEDURE and FUNCTION as the same construct (both can return values); the
        // token-type split is a tokenizer artifact, not a language distinction.
        const procToken = tokens.find(t =>
            (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
            (t.subType === TokenType.MapProcedure || t.subType === TokenType.GlobalProcedure) &&
            t.label?.toLowerCase() === wordLower
        );
        if (!procToken) return null;

        const labelToken = tokensOnLine(tokens, procToken.line).find(t => // #711
            t.start === 0 &&
            t.type === TokenType.Label &&
            t.value.toLowerCase() === wordLower
        );
        if (!labelToken) return null;

        // Find the innermost containing procedure scope (MethodImplementation or GlobalProcedure)
        const containingScope = tokens
            .filter(t =>
                (t.type === TokenType.Procedure || t.type === TokenType.Function) &&
                (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation) &&
                t.line < procToken.line &&
                (t.finishesAt === undefined || t.finishesAt >= procToken.line)
            )
            .sort((a, b) => b.line - a.line)[0]; // innermost = latest start before declaration

        let scopeType: SymbolInfo['scope']['type'];
        let scopeToken: Token;
        if (containingScope) {
            // MAP is inside a procedure → local MAP
            scopeType = 'local';
            scopeToken = containingScope;
        } else {
            // MAP is at module level — global if PROGRAM file, module if MEMBER file
            const isMember = tokens.some(t =>
                t.type === TokenType.ClarionDocument &&
                t.value.toUpperCase() === 'MEMBER'
            );
            scopeType = isMember ? 'module' : 'global';
            scopeToken = labelToken;
        }

        logger.info(`✅ Found procedure declaration "${word}" at line ${labelToken.line} scope=${scopeType}`);
        return {
            token: labelToken,
            type: 'PROCEDURE',
            scope: { token: scopeToken, type: scopeType },
            location: { uri: document.uri, line: labelToken.line, character: labelToken.start },
            originalWord: word,
            searchWord: word
        };
    }

    /**
     * #362 — resolve a cross-file PROCEDURE from the declaration index instead of
     * the tier-6 sibling-member VARIABLE walk. The index (a cheap regex scan) knows
     * where MAP/MODULE prototypes live — e.g. NetTalk's `NetDebugTrace` inside a
     * `module('')` block of NetMap.inc. We load ONLY the declaring file the index
     * points at and confirm the declaration with the SAME module-scoped check the
     * hover walk uses (MapProcedureResolver.findModuleScopedProcDeclLine) — parity
     * by construction. Nothing else is tokenized, and crucially the tier-6 family
     * label index (~15s on a 279-file program) is never built for a procedure that
     * cannot be a module variable.
     *
     * Scope is reported as 'module' so the DefinitionProvider cross-file
     * accessibility gate (which only re-checks 'global' results) passes the
     * navigation through untouched — a library header prototype is always a valid
     * jump target for its call site. A NON-module-scoped index hit (e.g. a bare
     * col-0 global impl) is deliberately NOT resolved here; it returns null and the
     * caller falls through to the unchanged tiers, so this can only speed up, never
     * change an answer.
     */
    private async findProcedureViaIndex(word: string, document: TextDocument, lastResort = false): Promise<SymbolInfo | null> {
        // Procedure names never contain dots (a dotted word is member access) —
        // and the index keys methods by their dotted name, which this tier is not
        // trying to resolve. Skip the index probe for anything qualified.
        // #922 — a word with a colon is most often a prefixed field or a prefixed variable,
        // which the tiers after this one resolve. Answered here, a procedure of the same
        // name would take the word from them, so a colon word is looked up only as the last
        // resort, once every other tier has found nothing (`lastResort`).
        if (word.includes('.') || (word.includes(':') && !lastResort)) return null;

        const allHits = StructureDeclarationIndexer.getInstance().findProcedure(word);
        if (allHits.length === 0) return null;

        // #483 — drop hits this file cannot reach. The index scans .inc/.equ only, so
        // a same-named procedure prototyped in ANOTHER project's callout INC can be the
        // only indexed declaration while this project's own PROGRAM-MAP prototype is
        // not indexed at all. Trusting it sent FAR (and rename) to the other project's
        // family and left out the call site under the cursor. A hit the graph has
        // never seen (`undefined`) is kept — no-solution mode and a still-building
        // graph behave as before. With nothing reachable left, fall through to the
        // walk tiers, which start from this file and its MEMBER parent.
        const curPathForReach = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const frg = FileRelationshipGraph.getInstance();
        // A hit the graph PROVES reachable outranks one it has never seen: a stale copy of the
        // same header in a later .red folder (unknown to the graph) otherwise wins on index order.
        const reach = allHits.map(h => ({ h, r: frg.isDeclarationReachableFrom(h.filePath, curPathForReach) }));
        const proven = reach.filter(x => x.r === true).map(x => x.h);
        const hits = proven.length > 0 ? proven : reach.filter(x => x.r !== false).map(x => x.h);
        if (hits.length === 0) {
            logger.info(`#483: ${allHits.length} index hit(s) for "${word}" are all unreachable from ${path.basename(curPathForReach)} — falling through to the walk`);
            return null;
        }

        // TRUST the index. Its scanner only records MAP/MODULE-context prototypes
        // and column-0 procedure declarations, so a hit IS a real declaration —
        // dropping it through to the ~15s sibling-member VARIABLE walk is never the
        // right answer. We still try a token re-confirm for a PRECISE column and
        // to skip the (rare) case where a hit's file no longer tokenizes as a
        // MODULE prototype, but we resolve on the FIRST hit regardless: a stale
        // column is a cosmetic cursor offset; a 15s freeze is the bug.
        const wordLower = word.toLowerCase();
        // #364 — when the name exists in more than one project (LogText in both
        // ProjData and ProjSetup), prefer the hit in the CURRENT document's
        // project so F12/hover/FAR resolve within the project the cursor is in rather
        // than whichever the index lists first.
        let hit = hits[0];
        if (hits.length > 1) {
            const sm = SolutionManager.getInstance();
            const curPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const curProject = sm?.findProjectForFile(curPath);
            if (curProject) {
                const inProject = hits.find(h => sm!.findProjectForFile(h.filePath) === curProject);
                if (inProject) hit = inProject;
            }
        }
        const loaded = this.loadTokensForFile(hit.filePath);
        let tok: Token | undefined;
        let confirmed = false;
        if (loaded) {
            const moduleScoped = this.findModuleScopedProcToken(loaded.tokens, wordLower);
            if (moduleScoped) { tok = moduleScoped; confirmed = true; }
            else {
                // Lenient: any token with this name on the indexed line (covers a
                // shorthand prototype the module-scoped check missed, e.g. an
                // unpaired MODULE range in an odd header layout).
                tok = loaded.tokens.find(t => t.line === hit.line && t.value.toLowerCase() === wordLower);
            }
        }
        const uri = loaded ? loaded.document.uri : pathToCanonicalUri(hit.filePath);
        const line = tok ? tok.line : hit.line;
        // #364 — the token carrying subType=MapProcedure has an INCONSISTENT .value:
        // the procedure NAME for a keyword-less shorthand prototype (`Name(params)`),
        // but the literal "PROCEDURE" keyword for the `Name PROCEDURE` form (there the
        // name lives on t.label). Downstream consumers require token.value === the
        // procedure name — most importantly FAR, which searches for `symbolInfo.token.value`
        // (a "PROCEDURE"-valued token made FAR search for the keyword, matching only
        // declaration lines → the "2 references" under-count). Always synthesize a
        // token whose value IS the name, positioned at the name's column.
        let character = tok ? tok.start : 0;
        if (loaded && tok && tok.value.toLowerCase() !== wordLower) {
            const nameTok = loaded.tokens.find(t => t.line === tok!.line && t.value.toLowerCase() === wordLower);
            if (nameTok) character = nameTok.start;
        }
        const token = { value: word, type: TokenType.Label, line, start: character } as unknown as Token;

        perfLogger.perf("proc index fast-path", {
            word,
            hits: hits.length,
            file: path.basename(hit.filePath),
            line,
            confirmed: String(confirmed),
            loaded: String(!!loaded),
            resolved: 'true'
        });

        // #483 follow-up — a prototype in a PROGRAM's own MAP is global to that
        // program: FAR's file set for a 'module' PROCEDURE is the declaring file plus
        // its MODULE targets and includers, which for a PROGRAM file (no includers,
        // and no graph in no-solution mode) collapses to the PROGRAM alone and loses
        // every member call site. 'global' is what the walk always reported for it,
        // and what getFilesToSearch's own PROGRAM-file-MAP-entry branch expects.
        const scopeType: 'global' | 'module' =
            StructureDeclarationIndexer.getInstance().isProgramFile(hit.filePath) ? 'global' : 'module';

        return {
            token,
            type: 'PROCEDURE',
            scope: { token, type: scopeType },
            location: { uri, line, character },
            originalWord: word,
            searchWord: word
        };
    }

    /**
     * #362 — the module-scoped declaration test, matching
     * MapProcedureResolver.findModuleScopedProcDeclLine so the F12 index fast-path
     * and the hover walk agree by construction: a MapProcedure/Function token named
     * `nameLower` sitting INSIDE a MODULE block. Returns the token (for its exact
     * line/character), or null.
     */
    findModuleScopedProcToken(tokens: Token[], nameLower: string): Token | null {
        const moduleRanges = tokens
            .filter(t => t.type === TokenType.Structure &&
                t.value.toUpperCase() === 'MODULE' && t.finishesAt !== undefined)
            .map(t => ({ start: t.line, end: t.finishesAt! }));
        if (moduleRanges.length === 0) return null;
        const decl = tokens.find(t =>
            (t.subType === TokenType.MapProcedure || t.type === TokenType.Function) &&
            (t.label?.toLowerCase() === nameLower || t.value.toLowerCase() === nameLower) &&
            moduleRanges.some(r => t.line > r.start && t.line < r.end)
        );
        return decl ?? null;
    }

    /**
     * Look up a named type (CLASS, INTERFACE, QUEUE, GROUP, etc.) in the
     * StructureDeclarationIndexer for the document's owning project.
     *
     * This is the single source of truth for SDI-based type resolution.
     * Callers (DefinitionProvider, HoverProvider) apply their own post-filters
     * (e.g. IncludeVerifier) and format the result for their own output.
     *
     * @returns IndexedTypeInfo for the first matching declaration, or null.
     */
    async findIndexedTypeDeclaration(word: string, document: TextDocument): Promise<IndexedTypeInfo | null> {
        try {
            const fromPath = decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
            const solutionManager = SolutionManager.getInstance();
            const sdi = StructureDeclarationIndexer.getInstance();
            const project = solutionManager?.findProjectForFile(fromPath);

            // #184 — fork on solution membership:
            if (project) {
                // Solution member → its project index (pre-built at solution-ready,
                // O(1) cache hit). No INCLUDE-chain walk needed on the hot path.
                await sdi.getOrBuildIndex(project.path);
                let definitions = sdi.find(word, project.path);
                if (definitions.length === 0) definitions = sdi.find(word);
                return definitions.length ? this.toIndexedTypeInfo(this.preferReachable(definitions, fromPath)) : null;
            }

            // Not a solution member (a loose / red-path file opened directly, e.g.
            // a libsrc .clw). Resolve via the file's OWN INCLUDE chain first — the
            // Clarion compilation model — which is bounded to the actual include
            // set and never rescans all of libsrc (the rescan was blowing the
            // 10s hover/F12 timeout).
            const viaInclude = await this.findTypeViaIncludeChain(word, fromPath, document.getText(), new Set<string>());
            if (viaInclude) return this.toIndexedTypeInfo(viaInclude);

            // Then reuse any already-built index (the solution index already scans
            // libsrcPaths) — still NO dir-keyed rebuild. Only when there are no
            // indexes at all (genuine no-solution mode) do we build one keyed on
            // the file's directory, as a last resort.
            let definitions: StructureDeclarationInfo[];
            if (sdi.hasAnyIndex()) {
                definitions = sdi.find(word);
            } else {
                await sdi.getOrBuildIndex(path.dirname(fromPath));
                definitions = sdi.find(word);
            }
            // An included header listed in the project as `None`, not a source file, lands here
            // too - and its stray duplicates need the same choice as a project member's.
            return definitions.length ? this.toIndexedTypeInfo(this.preferReachable(definitions, fromPath)) : null;
        } catch (e) {
            logger.error(`findIndexedTypeDeclaration error for "${word}": ${e}`);
            return null;
        }
    }

    /**
     * Of several declarations of one name, the one the document can see. The project index holds
     * every include file in the project's directories - the compiler's `.\` search path - so a
     * stray copy that nothing compiles (an old dictionary include left beside the real one) is
     * indexed too, and taking the first hit could name it. A declaration is preferred when #483's
     * reachability check reaches it from the document or from the document's PROGRAM, which for
     * an included file is the PROGRAM of the modules that include it. Only the order changes:
     * when none is known to be reachable, the first declaration answers as before.
     */
    private preferReachable(definitions: StructureDeclarationInfo[], fromPath: string): StructureDeclarationInfo {
        if (definitions.length < 2) return definitions[0];
        const frg = FileRelationshipGraph.getInstance();
        return definitions.find(d => frg.isDeclarationVisibleFrom(d.filePath, fromPath)) ?? definitions[0];
    }

    private toIndexedTypeInfo(def: StructureDeclarationInfo): IndexedTypeInfo {
        return {
            name: def.name,
            filePath: def.filePath,
            line: def.line,
            structureType: def.structureType,
            parentName: def.parentName,
            isType: def.isType,
            lineContent: def.lineContent
        };
    }

    /**
     * #184 — resolve a TYPE/structure declaration by walking the document's
     * INCLUDE chain, scanning only the files actually reachable from it. Fast and
     * solution-independent (no libsrc-wide scan). Returns the first matching
     * structure declaration, or null. `visited` guards against include cycles.
     */
    private async findTypeViaIncludeChain(
        word: string,
        fromPath: string,
        source: string,
        visited: Set<string>
    ): Promise<StructureDeclarationInfo | null> {
        const key = fromPath.toLowerCase();
        if (visited.has(key)) return null;
        visited.add(key);

        // 1. This file's own declarations.
        const wordLower = word.toLowerCase();
        const decls = scanSourceForDeclarations(source, fromPath);
        const match = decls.find(d => d.name.toLowerCase() === wordLower);
        if (match) return match;

        // 2. Recurse into INCLUDE'd files (redirection-resolved, else same-dir).
        const sm = SolutionManager.getInstance();
        const fromDir = path.dirname(fromPath);
        const includeRe = /^\s*INCLUDE\s*\(\s*'([^']+)'/gim;
        const compiled = compiledIncludeTest(fromPath, source); // #807
        let m: RegExpExecArray | null;
        let scanned = 0; // #187 — yield between INCLUDE files so the walk doesn't block hover/F12
        while ((m = includeRe.exec(source)) !== null) {
            if (!compiled.atOffset(m.index)) continue;
            await cooperativeCheckpoint(scanned++);
            const includeFile = m[1];
            // #328: owner-project-first redirection
            let resolved: string | null = sm?.solution
                ? resolveViaProjectRedirection328(includeFile, fromPath)
                : null;
            if (!resolved) {
                const candidate = path.join(fromDir, includeFile);
                if (fs.existsSync(candidate)) resolved = candidate;
            }
            if (!resolved || visited.has(resolved.toLowerCase())) continue;

            let incSource: string;
            try { incSource = readSourceText(resolved); } catch { continue; }
            const nested = await this.findTypeViaIncludeChain(word, resolved, incSource, visited);
            if (nested) return nested;
        }
        return null;
    }

    /**
     * Check if a token is inside a procedure
     */
    private isTokenInsideProcedure(tokens: Token[], token: Token, beforeLine: number): boolean {
        // Find if there's a procedure implementation before this token that hasn't finished yet
        // Only check Procedure, GlobalProcedure, and MethodImplementation
        // MapProcedure tokens are declarations inside MAP blocks, not implementations
        for (const t of tokens) {
            if (t.subType !== TokenType.Procedure &&
                t.subType !== TokenType.GlobalProcedure &&
                t.subType !== TokenType.MethodImplementation) {
                continue;
            }
            
            // Skip procedures that start after our token
            if (t.line >= token.line) continue;
            
            // Skip procedures that are after the beforeLine boundary
            if (t.line >= beforeLine) continue;
            
            // Check if this procedure contains our token
            // A procedure contains a token if:
            // 1. Procedure starts before the token
            // 2. Procedure finishes after the token (or hasn't finished yet)
            if (t.line < token.line) {
                // If finishesAt is defined and >= token line, it contains it
                if (t.finishesAt !== undefined && t.finishesAt >= token.line) {
                    return true;
                }
                // If finishesAt is undefined, assume procedure extends to end of file
                if (t.finishesAt === undefined) {
                    return true;
                }
            }
        }
        
        return false;
    }
    
    /**
     * Find the procedure symbol that contains the given line
     */
    private findProcedureContainingLine(
        symbols: ClarionDocumentSymbol[],
        line: number
    ): ClarionDocumentSymbol | null {
        for (const symbol of symbols) {
            // Check if this is a procedure/method and contains the line
            if ((symbol.kind === 12 || symbol.kind === 6) && // Function or Method
                symbol.range.start.line <= line &&
                symbol.range.end.line >= line) {
                return symbol;
            }
            
            // Recursively search children
            if (symbol.children) {
                const found = this.findProcedureContainingLine(symbol.children, line);
                if (found) {
                    return found;
                }
            }
        }
        
        return null;
    }
    
    /**
     * Find a variable within a symbol (recursively searches children)
     */
    private findVariableInSymbol(
        symbol: ClarionDocumentSymbol,
        searchText: string
    ): ClarionDocumentSymbol | null {
        // Check direct children
        if (symbol.children) {
            for (const child of symbol.children) {
                
                // Match on the recorded label (#864/#908), never the display text. A KEY or
                // INDEX has a label too but is not a variable, so it is not matched here.
                const label = child.kind === SymbolKind.Key || child.kind === SymbolKind.Field
                    ? undefined : symbolLabel(child);
                if (label?.toLowerCase() === searchText.toLowerCase()) {
                    return child;
                }
                
                // Check possible references (for structure fields with prefixes)
                if (child._possibleReferences) {
                    for (const ref of child._possibleReferences) {
                        if (ref.toLowerCase() === searchText.toLowerCase()) {
                            return child;
                        }
                    }
                }
                
                // Recursively search nested children (for nested structures)
                if (child.children) {
                    const found = this.findVariableInSymbol(child, searchText);
                    if (found) {
                        return found;
                    }
                }
            }
        }
        
        return null;
    }
}
