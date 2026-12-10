import { compiledIncludeTest } from '../utils/ConditionalIncludes'; // #807
import { Location, Range, Position } from 'vscode-languageserver-protocol';
import { CancellationToken } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import * as fs from 'fs';
import * as path from 'path';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { DocumentStructure } from '../DocumentStructure';
import { TokenCache } from '../TokenCache';
import { SolutionManager } from '../solution/solutionManager';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SymbolFinderService, SymbolInfo } from '../services/SymbolFinderService';
import { ScopeTypeIndexService } from '../services/ScopeTypeIndexService';
import { ExpExportIndex } from '../services/ExpExportIndex';

/** #330 tier 2 — structural project surface for the DLL-export expansion. */
interface DllProjectLike {
    name: string;
    path: string;
    sourceFiles?: Array<{ name?: string; relativePath?: string }>;
    projectReferences?: Array<{ name?: string }>;
    getRedirectionParser?: () => { findFile: (name: string) => { path: string } | null } | undefined;
}
import { TokenHelper } from '../utils/TokenHelper';
import { ChainedPropertyResolver, ChainedMemberInfo } from '../utils/ChainedPropertyResolver';
import { documentLines, LineReader, textBeforeDot as receiverTextBeforeDot } from '../utils/ContinuedReceiver';
import { classBodyNesting, countCallArgumentsAt, countParametersInCall, countParametersInDeclaration, isVirtualPrototype, logicalLine, logicalLineOf, withContinuations } from '../utils/ClassMemberScan';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { DottedAccessResolver } from '../services/DottedAccessResolver';
import { resolveEnclosingClassName } from '../utils/EnclosingClassResolver';
import { extractClassName } from '../utils/ClassNameUtils';
import { ClarionPatterns } from '../utils/ClarionPatterns';
import { MethodOverloadResolver } from '../utils/MethodOverloadResolver';
import { ProcedureUtils } from '../utils/ProcedureUtils';
import { CallSiteArgumentClassifier, ClassifierContext } from '../utils/CallSiteArgumentClassifier';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings'; // #559
import { isAttributeKeyword } from '../utils/AttributeKeywords';
import {
    isAttributeUseAt, isInAttributePosition, isTypeStructure, LABEL_QUALIFIED_STRUCTURES, ownPrefixedFieldName,
    ownStructureFieldLabel, receiverBeforeDot, tokenIndexAt,
} from '../utils/AttributePosition';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { getLocalMapScope, LocalMapScope } from '../utils/LocalMapScopeHelper';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { isBuiltinCallAt, mayBeBuiltinUse } from '../utils/BuiltinUse'; // #963
import { isBareStatementAt, isCallAcrossBreakAt } from '../utils/StatementPosition'; // #983
import { Arity, acceptsArgCount, prototypeArity } from '../utils/BuiltinArity'; // #967
import { resolveFileInNoSolutionMode } from '../solution/findFileNoSolution';
import { buildIncDirsToScan } from './incDirsScope';
import { cooperativeCheckpoint } from '../utils/cooperativeScan';
import { CLARION_STRUCTURAL_WORDS, ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { resolvePrefixedName } from '../utils/PrefixChain';
import { controlsOf, resolveFieldEquate } from '../utils/FieldEquateResolver';
import { isBareExecutionMarker } from '../utils/ExecutionMarker';
import { tokensOnLine } from '../utils/TokenLineIndex';
import { isClassMemberLabel } from '../utils/TokenIndexes'; // #975
import { onDiskSpelling, pathToCanonicalUri, toCanonicalUri, toFsPath } from '../utils/UriUtils';
import LoggerManager from '../logger';
import { resolveMemberHeaderTokenForUri } from '../utils/MemberHeaderResolver';
import { readSourceText } from '../utils/SourceText'; // #879

const logger = LoggerManager.getLogger("ReferencesProvider");
logger.setLevel("error");
// #315 — FAR pipeline trace. Every provideReferences invocation emits ONE
// "FAR trace" perf line (route taken, scope decisions, FRG answers, candidate
// counts, prune stats, per-phase ms) so slow/wrong-scope reports from real
// solutions are diagnosable from the user's log instead of fixture guesswork.
const perfLogger = LoggerManager.getLogger("ReferencesProvider.Perf", "perf");

// #557 — an INCLUDE directive and its file name, matched over file text.
const INCLUDE_LINE_RE = /\bINCLUDE\s*\(\s*'([^']+)'/gi;

// #550 — `Label CLASS(Parent)` on its own line (a Clarion label starts in column 1). The
// class-family walk matches this over file TEXT instead of tokenizing each candidate.
const CLASS_DERIVATION_RE = /^([A-Za-z_][A-Za-z0-9_:]*)\s+CLASS\s*\(\s*([A-Za-z_][A-Za-z0-9_:]*)\s*\)/gim;

/**
 * Canonical dedup key for a reference location (#196 follow-up).
 *
 * The same physical file reaches FAR under two URI spellings — `file:///f%3A/…`
 * (encoded drive colon, VS Code's canonical active-doc form) and `file:///f:/…`
 * (un-encoded, from the manual `file:///${path}` construction used by the
 * sourceFiles/disk-walk collectors). Keyed by the raw string they look distinct,
 * so the same reference survives twice — which is the duplicate RenameProvider had
 * to clean up downstream in #196. DECODE (so `%3A` → `:`) and lowercase (Windows
 * paths are case-insensitive) before keying so both spellings collapse here, at the
 * source, for every consumer. decodeURIComponent can throw on a malformed escape;
 * fall back to the lowercased raw uri in that case.
 */
export function canonicalLocationKey(uri: string, line: number, character?: number): string {
    let normUri: string;
    try {
        normUri = decodeURIComponent(uri).toLowerCase();
    } catch {
        normUri = uri.toLowerCase();
    }
    // #253: include the column when provided — keying on uri:line alone collapsed two
    // genuinely distinct references on one physical line (and rename then edited only
    // one occurrence per line, silently breaking the compile).
    return character !== undefined ? `${normUri}:${line}:${character}` : `${normUri}:${line}`;
}

function fsPathToUri(filePath: string): string {
    return `file:///${filePath.replace(/\\/g, '/')}`;
}

/**
 * #315 — lowercased base type of a receiver/field declaration, with inline
 * class instances resolved to their own label. `ThisGPF Class(GPFReporterClass)`
 * (the CapeSoft GPF Reporter shape) declares an anonymous class whose name IS
 * the label — methods are implemented as `Label.Method` — so matching the raw
 * base 'class' against a class family silently dropped every call site whose
 * receiver's declaration was resolvable.
 */
function inlineInstanceAwareTypeBase(rawType: string | undefined, receiverNameLower: string): string | undefined {
    if (rawType === undefined) return undefined;
    const base = rawType.toLowerCase().split('(')[0].trim();
    return base === 'class' ? receiverNameLower : base;
}

type OverloadFilter = {
    minArgs: number;
    maxArgs: number;
    declarationLine: number;
    declarationFileNorm: string;
    /** Cursor's declaration signature (line text). Plain-symbol path uses this
     *  with `MethodOverloadResolver.signaturesMatch` for type-aware decl-on-decl
     *  filtering (fe254d6f). Optional — dot-access path doesn't populate it; its
     *  filter remains arity-only via minArgs/maxArgs. */
    declSignature?: string;
    /** #268 — ALL same-name sibling declaration signatures from the declaration
     *  file (the full overload set), so call sites can be classified against
     *  them. Populated only when there is more than one overload. */
    candidates?: Array<{ signature: string; declarationLine: number }>;
    /** #992 — the anchor's prototype is VIRTUAL or DERIVED: a subclass's same-signature
     *  prototype overrides it, and is one of its references. */
    anchorVirtual?: boolean;
};

/**
 * A `SELF.Field.Member` / `PARENT.Field.Member` hit found with no receiver prefix to compare
 * against (the search started from `SELF.Member` or from the member's declaration). Which class
 * `SELF.Field` is can only be told by resolving it, so findMemberReferencesInFile hands these
 * back and the scan keeps those whose receiver is of the target class family
 * (keepChainHitsOfClassFamily).
 */
/** `strict`: a receiver that does not resolve drops the hit rather than keeping it (#955). */
type PendingChainHit = { location: Location; receiver: string; line: number; strict?: boolean };

/**
 * Provides "Find All References" for Clarion symbols.
 *
 * Two resolution paths:
 *   1. Plain symbol (no dot) — scope-aware variable search (parameter/local/module/global)
 *   2. Member access (has dot, e.g. SELF.Order or mgr.Order) — class member search:
 *      - SELF.Member / SELF.A.B  → resolve via ClassMemberResolver / ChainedPropertyResolver
 *      - localVar.Member         → resolve variable type, then look up member (Tier 2 inference)
 */
export class ReferencesProvider {
    private tokenCache: TokenCache;
    private scopeAnalyzer: ScopeAnalyzer;
    private symbolFinder: SymbolFinderService;
    private overloadResolver: MethodOverloadResolver;
    private scopeTypeIndex: ScopeTypeIndexService;
    /** #637 — the member lookup hover, F12 and Ctrl+F12 use for SELF / PARENT. */
    private memberLocator = new MemberLocatorService();
    /** #654 — the declaration a member access names, shared with hover, F12 and Ctrl+F12. */
    private dottedAccess = new DottedAccessResolver(this.memberLocator, new MethodOverloadResolver());
    /** #924 — the MAP lookup Go to Definition uses at a procedure call. */
    private mapResolver = new MapProcedureResolver();
    /**
     * #994 — every parent of each class label a family was built from, for the PARENT rule
     * (findMemberReferencesInFile's isInTargetClass).
     */
    private familyParents = new WeakMap<Set<string>, Map<string, Set<string>>>();

    constructor() {
        this.tokenCache = TokenCache.getInstance();
        const solutionManager = SolutionManager.getInstance();
        this.scopeAnalyzer = new ScopeAnalyzer(this.tokenCache, solutionManager);
        this.symbolFinder = new SymbolFinderService(this.tokenCache, this.scopeAnalyzer);
        this.overloadResolver = new MethodOverloadResolver();
        this.scopeTypeIndex = new ScopeTypeIndexService(this.tokenCache);
    }

    /**
     * #186 — number of files to scan between event-loop yields. The reference
     * search runs on the single LSP event loop, so a long scan (esp. when driven
     * by the reference-count CodeLens resolving per method) would otherwise block
     * interactive requests (hover/F12) until it finishes.
     */
    // #297 (audit S4 partial): 25 files between yields produced multi-second sync stalls on
    // Mark's VM (lag sampler recorded a single 6.2s block) — large generated modules make
    // individual file scans expensive, and interactive requests time out behind one stretch.
    private static readonly FILES_PER_YIELD = 5;

    /**
     * #186 — yields the event loop every {@link FILES_PER_YIELD} files so a long
     * reference scan interleaves with (rather than blocks) interactive requests.
     * Call with a monotonically increasing per-loop counter.
     */
    private async yieldIfNeeded(scannedCount: number, token?: CancellationToken): Promise<boolean> {
        return cooperativeCheckpoint(scannedCount, token, ReferencesProvider.FILES_PER_YIELD);
    }

    /**
     * Find all references to the symbol at the given position.
     *
     * #930 — an occurrence inside an OMIT block is listed like any other: one source
     * routinely builds several configurations, so a line compiled out of this one is
     * live in another. The list is the set of places Rename edits, apart from the
     * rename-only rules (`opts.crossProjectDll`, generated code). A search that finds
     * nothing answers null.
     */
    public async provideReferences(
        document: TextDocument,
        position: { line: number; character: number },
        context: { includeDeclaration: boolean },
        token?: CancellationToken,
        opts?: { crossProjectDll?: boolean }
    ): Promise<Location[] | null> {
        const traceStart = Date.now();
        this.farTrace = {
            uri: path.basename(decodeURIComponent(document.uri)),
            line: position.line,
            character: position.character,
        };
        let resultCount = -1; // -1 = null result
        try {
            // #557 — "who includes this file?" answers with INCLUDE lines wherever they sit:
            // one inside an OMIT block is still an include statement. Straight out, deduped.
            const includeRefs = this.provideIncludeReferences(document, position);
            if (includeRefs) {
                this.trace({ route: 'include', word: path.basename(decodeURIComponent(document.uri)) });
                const deduped = this.restoreOnDiskSpelling(this.dedupeByNormalizedLocation(includeRefs));
                resultCount = deduped.length;
                return deduped;
            }
            const rawLocations = await this.provideReferencesUnfiltered(document, position, context, token, opts?.crossProjectDll !== false);
            // #322: dedup by NORMALIZED path — the cursor document's URI casing can
            // differ from the file-walk casing (Module.clw:196 AND
            // module.clw:196 in the same result set). Same discipline as the
            // #196/#252 rename-edit dedup: the key is the decoded lowercased path.
            const locations = rawLocations && this.withoutAttributeUses(document, position,
                this.restoreOnDiskSpelling(this.dedupeByNormalizedLocation(rawLocations)));
            const result = locations && locations.length > 0 ? locations : null;
            resultCount = result?.length ?? -1;
            return result;
        } finally {
            perfLogger.perf("FAR trace", {
                ...this.farTrace,
                total_ms: Date.now() - traceStart,
                results: resultCount,
                cancelled: String(token?.isCancellationRequested ?? false),
            });
            this.farTrace = null;
        }
    }

    /**
     * #322 — collapse locations that name the same physical spot through
     * case- or encoding-variant URIs. First occurrence wins (keeps the cursor
     * document's own casing for its hits, which sort first in scan order).
     */
    private dedupeByNormalizedLocation(locations: Location[]): Location[] {
        const seen = new Set<string>();
        const out: Location[] = [];
        for (const loc of locations) {
            const key = `${decodeURIComponent(loc.uri).toLowerCase()}:${loc.range.start.line}:${loc.range.start.character}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(loc);
        }
        return out;
    }

    /**
     * #655 — a file reached through the file graph arrives under its lower-cased map key
     * (`abeip.clw` for ABEIP.CLW). Such a location is renamed to the file's spelling on disk;
     * one whose path has any capital came from a real spelling and is left as it is, the
     * cursor document's own URI included.
     */
    private restoreOnDiskSpelling(locations: Location[]): Location[] {
        const fixed = new Map<string, string>();
        return locations.map(loc => {
            let uri = fixed.get(loc.uri);
            if (uri === undefined) {
                uri = loc.uri;
                const fsPath = decodeURIComponent(loc.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
                if (/[a-z]/.test(fsPath) && fsPath === fsPath.toLowerCase()) {
                    const spelled = onDiskSpelling(fsPath);
                    if (spelled !== fsPath) {
                        uri = /^file:\/\/\/[A-Za-z]%3A/i.test(loc.uri) ? pathToCanonicalUri(spelled) : fsPathToUri(spelled);
                    }
                }
                fixed.set(loc.uri, uri);
            }
            return uri === loc.uri ? loc : { ...loc, uri };
        });
    }

    /** #315 — per-invocation FAR trace fields, merged by pipeline stages. */
    private farTrace: Record<string, unknown> | null = null;

    private trace(fields: Record<string, unknown>): void {
        if (this.farTrace) Object.assign(this.farTrace, fields);
    }

    /** The text of a file that is not open, read from disk; null when it cannot be read. */
    private readFileTextForUri(uri: string): string | null {
        try {
            const filePath = decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            return readSourceText(filePath);
        } catch {
            return null;
        }
    }

    /**
     * #960: the references of a procedure named like an attribute (First, Name, Type ...)
     * leave out the places where the word stands as an attribute (`,FIRST`, `,NAME('x')`):
     * the text search finds the word there too. Any other word passes untouched.
     */
    private withoutAttributeUses(document: TextDocument, position: { line: number; character: number }, locations: Location[]): Location[] {
        const range = TokenHelper.getWordRangeAtPosition(document, position);
        if (!range || !isAttributeKeyword(document.getText(range))) return locations;
        const tokensOf = new Map<string, Token[]>();
        return locations.filter(loc => {
            let tokens = tokensOf.get(loc.uri);
            if (!tokens) {
                tokens = loc.uri === document.uri ? this.tokenCache.getTokens(document) : this.getTokensForUri(loc.uri);
                tokensOf.set(loc.uri, tokens);
            }
            return !isAttributeUseAt(tokens, loc.range.start.line, loc.range.start.character);
        });
    }

    /**
     * #960: true when the token under the cursor, though its word is an attribute keyword,
     * names a symbol: a label, a call or a plain name, or an Attribute token standing outside
     * attribute position (a call of a procedure named First arrives as one).
     */
    private namesSymbolDespiteAttributeWord(tokens: Token[], position: { line: number; character: number }): boolean {
        const i = tokenIndexAt(tokens, position.line, position.character);
        if (i < 0) return false;
        const t = tokens[i];
        if (t.type === TokenType.Label || t.type === TokenType.Function || t.type === TokenType.Variable) return true;
        return t.type === TokenType.Attribute && !isInAttributePosition(tokens, i);
    }

    private async provideReferencesUnfiltered(
        document: TextDocument,
        position: { line: number; character: number },
        context: { includeDeclaration: boolean },
        token?: CancellationToken,
        // #330 tier 2: rename opts out — consumer MAP re-declarations are
        // GENERATED code; the durable edit belongs in the .app (see #325).
        crossProjectDll: boolean = true
    ): Promise<Location[] | null> {
        // A `?Name` field equate names a control, resolved by the rule hover and F12 use (#614).
        // Terminal: the word ladder below drops the `?` (and bails on the sigil itself), then
        // searches for the bare name, which no symbol carries.
        const feqToken = TokenHelper.getFieldEquateTokenAt(this.tokenCache.getTokens(document), position.line, position.character);
        if (feqToken) {
            this.trace({ route: 'fieldEquate', word: feqToken.value });
            return this.provideFieldEquateReferences(document, feqToken, context.includeDeclaration);
        }

        const wordRange = TokenHelper.getWordRangeAtPosition(document, position);
        if (!wordRange) return null;

        let word = document.getText(wordRange);
        if (!word || word.length === 0) return null;

        // Don't search references for words inside comments or after line-continuation markers
        const tokens = this.tokenCache.getTokens(document);
        if (TokenHelper.isPositionInComment(tokens, position.line, position.character)) {
            return null;
        }

        // #966 — the declaration of a field of a PRE'd structure is searched as `PRE:Field`, the
        // name the field is reached by. Its bare label is no name of it, and a search for the bare
        // word found a same-named label elsewhere (a class member) as the declaration.
        word = ownPrefixedFieldName(tokens, position.line, position.character, word) ?? word;

        // Attribute keywords (ONCE, PRIVATE, VIRTUAL, DERIVED, etc.) are not symbols - where they
        // stand as one. #960: a procedure may share the word (First, Name, Type ...); its label,
        // its prototype and its calls are searched like any other name.
        if (isAttributeKeyword(word) && !this.namesSymbolDespiteAttributeWord(tokens, position)) {
            logger.info(`⏭️ [FAR] Skipping attribute keyword "${word}" — not a referenceable symbol`);
            return null;
        }

        // When cursor lands on any segment of a chained expression (e.g. "Order" in
        // SELF.Order.MainKey, or "Thumb" in SELF.Sort.Thumb), getWordRangeAtPosition
        // may return a partial chain missing the SELF/PARENT anchor.
        // Detect this by checking whether the character immediately before the word
        // is a dot, then walk back to find the SELF/PARENT anchor and reconstruct
        // the full chain (e.g. "Sort.Thumb" → "SELF.Sort.Thumb").
        if (wordRange.start.character > 0) {
            const charBefore = document.getText({
                start: { line: position.line, character: wordRange.start.character - 1 },
                end: { line: position.line, character: wordRange.start.character }
            });
            if (charBefore === '.') {
                // #940: for a member that opens a continuation line, what the line above ends with.
                const textBeforeDot = receiverTextBeforeDot(documentLines(document), position.line, wordRange.start.character - 1);
                // Match SELF/PARENT anchor with optional intermediate segments
                const anchorMatch = textBeforeDot.match(/\b(SELF|PARENT)(?:\.[A-Za-z0-9_:]+)*$/i);
                if (anchorMatch) {
                    word = anchorMatch[0] + '.' + word;
                    logger.info(`🔗 Reconstructed chained word: "${word}" from middle-segment cursor`);
                } else {
                    // Typed variable access: e.g. INIMgr.Init — the whole chain before the dot, as
                    // the resolvers read a receiver. #846: taking only the nearest plain identifier
                    // cut a colon-named root (`Glo:Obj.Grp.Field` became `Obj.Grp.Field`) and
                    // named another variable, or none.
                    const chain = ChainedPropertyResolver.extractChain(textBeforeDot);
                    if (/^[A-Za-z_][\w:]*(?:\.[A-Za-z_][\w:]*)*$/.test(chain)) {
                        word = chain + '.' + word;
                        logger.info(`🔗 Reconstructed typed-variable word: "${word}" from the chain before the dot`);
                    }
                }
            }
        }

        logger.test(`🔍 [FAR] Finding references for "${word}" at ${position.line}:${position.character} in ${path.basename(decodeURIComponent(document.uri))}`);

        // Get full line text — used for pattern-based routing before symbol resolution
        const fullLine = document.getText({
            start: { line: position.line, character: 0 },
            end: { line: position.line, character: Number.MAX_VALUE }
        }).trimEnd();

        // ── Route A: 3-part method implementation (Class.Interface.Method PROCEDURE) ──
        // Must run before word.includes('.') to intercept the dot-prefixed word.
        const threePartImplMatch = fullLine.match(/^([\w:]+)\.([\w:]+)\.([\w:]+)\s+(?:PROCEDURE|FUNCTION)/i);
        if (threePartImplMatch) {
            const [, clsName, ifacePart, methPart] = threePartImplMatch;
            const ifaceStart = clsName.length + 1;
            const ifaceEnd   = ifaceStart + ifacePart.length;
            const methStart  = ifaceEnd + 1;
            const methEnd    = methStart + methPart.length;

            if (position.character >= methStart && position.character <= methEnd) {
                logger.test(`🔌 [FAR] Route A — 3-part impl, cursor on method "${methPart}" (iface=${ifacePart})`);
                return this.provideInterfaceMethodReferences(methPart, ifacePart, document, context.includeDeclaration, token);
            }
            if (position.character >= ifaceStart && position.character <= ifaceEnd) {
                logger.test(`🔌 [FAR] Route A — 3-part impl, cursor on interface name "${ifacePart}"`);
                return this.provideImplementsReferences(ifacePart, document, token);
            }
        }

        // ── Route B: cursor on interface name inside IMPLEMENTS(IfaceName) ──
        const implementsRe = /\bIMPLEMENTS\s*\(\s*(\w+)\s*\)/gi;
        let implementsM: RegExpExecArray | null;
        while ((implementsM = implementsRe.exec(fullLine)) !== null) {
            const ifaceName = implementsM[1];
            const nameStart = implementsM.index + implementsM[0].indexOf(ifaceName);
            const nameEnd   = nameStart + ifaceName.length;
            if (position.character >= nameStart && position.character <= nameEnd) {
                logger.test(`🔌 [FAR] Route B — IMPLEMENTS(${ifaceName}), routing to IMPLEMENTS references`);
                return this.provideImplementsReferences(ifaceName, document, token);
            }
        }

        // ── Route R (#320): routine label / DO site ──
        // Routine labels are procedure-local (#211/#264) and may contain '::'
        // (Menu::MENUBAR1). The DO site tokenizes as SEVERAL tokens (Menu : :
        // MENUBAR1), so token-value scans can never find it — resolve through
        // the same scoped resolver hover/F12 use, and gather DO sites by line
        // scan. Fires ONLY when the word names a routine visible at the cursor
        // AND the cursor sits on the label or a DO targeting it — single-colon
        // prefixed words (LOC:MyVar) keep their extensive prefix machinery.
        if (!word.includes('.')) {
            const routineStructure = TokenCache.getInstance().getStructure(document);
            const routineToken = routineStructure
                ? TokenHelper.findScopedRoutineToken(routineStructure, word, position.line)
                : undefined;
            if (routineToken) {
                const onLabel = routineToken.line === position.line;
                const doMatch = fullLine.match(ClarionPatterns.DO_ROUTINE);
                const onDoSite = !!doMatch && doMatch[1].toLowerCase() === word.toLowerCase();
                if (onLabel || onDoSite) {
                    this.trace({ route: 'routine', word });
                    return this.provideRoutineReferences(word, routineToken, routineStructure!, document, context.includeDeclaration);
                }
            }

            // ── Route G (#321): GOTO statement label ──
            // Same shape as Route R with GOTO's tighter scope: exactly the
            // current ROUTINE-or-PROCEDURE unit (Language Reference). Per-hit
            // re-resolution excludes same-name labels in other units AND keeps
            // procedure code and routine bodies apart — the generic symbol
            // path treated the whole procedure (routines included) as one
            // 'local' scope and bled across the unit boundary.
            const gotoStructure = TokenCache.getInstance().getStructure(document);
            const gotoLabelToken = gotoStructure
                ? TokenHelper.findScopedStatementLabelToken(gotoStructure, tokens, word, position.line)
                : undefined;
            if (gotoLabelToken) {
                const onLabel = gotoLabelToken.line === position.line;
                const gotoMatch = fullLine.match(ClarionPatterns.GOTO_LABEL);
                const onGotoSite = !!gotoMatch && gotoMatch[1].toLowerCase() === word.toLowerCase();
                if (onLabel || onGotoSite) {
                    this.trace({ route: 'gotoLabel', word });
                    return this.provideGotoLabelReferences(word, gotoLabelToken, gotoStructure!, tokens, document, context.includeDeclaration);
                }
            }
        }

        // Route to member-access path when word contains a dot
        if (word.includes('.')) {
            this.trace({ route: 'member', word });
            return this.provideMemberReferences(word, document, position, context, undefined, undefined, token);
        }

        // Check if the cursor is inside a CLASS body BEFORE trying plain symbol search.
        // findSymbol may resolve the word as a different same-named module variable declared
        // before the CLASS, so we must detect CLASS context first.
        // (tokens already retrieved above for the comment guard)
        const enclosingClass = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Class &&
            t.line < position.line &&          // CLASS keyword is strictly before cursor line
            t.finishesAt !== undefined &&
            t.finishesAt >= position.line
        );
        // #560 — only the line's LABEL names a member. A cursor on a field's type
        // (`ViewMetric &ctViewMetric`), a parameter type or an attribute asked for a member
        // of that name, found none and returned nothing; resolve those like any other word.
        const bodyLabel = /^[A-Za-z_][A-Za-z0-9_:]*/.exec(fullLine);
        const cursorOnBodyLabel = !!bodyLabel && position.character <= bodyLabel[0].length;
        if (enclosingClass && cursorOnBodyLabel) {
            const classLine = document.getText({
                start: { line: enclosingClass.line, character: 0 },
                end: { line: enclosingClass.line, character: 999 }
            });
            const moduleMatch = classLine.match(/MODULE\s*\(\s*['"](.+?)['"]\s*\)/i);
            const classModuleFile = moduleMatch?.[1];
            logger.test(`🏛️ [FAR] Route: CLASS body (class=${enclosingClass.label ?? '?'}, module=${classModuleFile ?? 'none'}) → member-access path`);
            // #846 — a label inside a GROUP nested in the class body is that structure's field, not
            // a member of the class: searched as the field declared on this line.
            const inNestedStructure = tokens.some(t =>
                t.type === TokenType.Structure && ['GROUP', 'QUEUE', 'RECORD'].includes(t.value.toUpperCase()) &&
                t.line > enclosingClass.line && t.line < position.line &&
                t.finishesAt !== undefined && t.finishesAt > position.line);
            this.trace({ route: inNestedStructure ? 'class-body-structure-field' : 'class-body-member', word });
            return this.provideMemberReferences(`SELF.${word}`, document, position, context, classModuleFile, enclosingClass.label, token,
                inNestedStructure ? position.line : undefined);
        }

        // Check if cursor is on a MethodImplementation line for a locally-declared class.
        // e.g. "MetroForm.TakeAccepted PROCEDURE()" where MetroForm has no MODULE attribute.
        // findSymbol would resolve TakeAccepted to the base-class INC, causing a full-solution
        // scan — intercept here and redirect to the local-class member path instead.
        const methodImplToken = tokens.find(t =>
            t.subType === TokenType.MethodImplementation &&
            t.label !== undefined &&
            t.line === position.line
        );
        // #844 — only the method's own name: a word in the parameter list is a parameter.
        const onImplLabel = (label: string): boolean => {
            const at = fullLine.toLowerCase().indexOf(label.toLowerCase());
            return at >= 0 && position.character <= at + label.length;
        };
        if (methodImplToken?.label && onImplLabel(methodImplToken.label)) {
            const dotIdx = methodImplToken.label.indexOf('.');
            const implClassName = dotIdx > 0 ? methodImplToken.label.substring(0, dotIdx) : null;
            if (implClassName && this.isClassDeclaredInDocument(implClassName, document)) {
                const classToken = tokens.find(t =>
                    t.type === TokenType.Structure &&
                    t.subType === TokenType.Class &&
                    (t.label ?? '').toLowerCase() === implClassName.toLowerCase()
                );
                const classLine = classToken ? document.getText({
                    start: { line: classToken.line, character: 0 },
                    end: { line: classToken.line, character: 999 }
                }) : '';
                if (!/MODULE\s*\(\s*['"]/i.test(classLine)) {
                    logger.test(`🏛️ [FAR] Route: MethodImpl of local class "${implClassName}" → restricting to current file`);
                    this.trace({ route: 'method-impl-local', word });
                    return this.provideMemberReferences(`SELF.${word}`, document, position, context, undefined, implClassName, token);
                }
            }
        }

        // Check if cursor is inside an INTERFACE body — find all implementations + call sites
        const enclosingInterface = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Interface &&
            t.line < position.line &&
            t.finishesAt !== undefined &&
            t.finishesAt >= position.line
        );
        if (enclosingInterface) {
            logger.test(`🔌 [FAR] Route: INTERFACE body (iface=${enclosingInterface.label ?? '?'}) → interface-method path`);
            const overload = this.interfaceOverloadAt(tokens, enclosingInterface, word, document, position.line);
            return this.provideInterfaceMethodReferences(word, enclosingInterface.label ?? word, document, context.includeDeclaration, token, overload);
        }

        // ── Route C: cursor on interface name IN the declaration line itself ──
        // e.g. "WindowComponent" in "WindowComponent  INTERFACE,TYPE"
        // The enclosingInterface check above requires t.line < position.line, so the
        // declaration line itself falls through here — detect it explicitly.
        const ifaceDeclToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Interface &&
            t.line === position.line
        );
        if (ifaceDeclToken && ifaceDeclToken.label) {
            const ifaceLabelLower = ifaceDeclToken.label.toLowerCase();
            if (word.toLowerCase() === ifaceLabelLower) {
                logger.test(`🔌 [FAR] Route C — INTERFACE declaration name "${word}" → IMPLEMENTS references`);
                return this.provideImplementsReferences(ifaceDeclToken.label, document, token);
            }
        }

        // ── Route D: CLASS TYPE name — always global, never scope-limited ──
        // Must run before findSymbol to prevent parameter/local scope limiting.
        const classTypeRef = await this.findClassTypeReferences(word, document, context.includeDeclaration, token, crossProjectDll);
        if (classTypeRef !== null) {
            this.trace({ route: 'class-type', word });
            return classTypeRef;
        }

        // Plain symbol path
        // #970: on a field's own declaration the field is the symbol: a lookup of its bare label
        // took a same-named label elsewhere (a class member) for it.
        let foundSymbol = await this.ownStructureFieldSymbol(word, document, tokens, position)
            ?? await this.procedureWhereUsedAsOne(
                await this.symbolFinder.findSymbol(word, document, position), word, document, tokens, position, token)
            ?? await this.findMapPrototype(word, document, tokens, token);
        // #963: `N(...)` with no procedure N is the built-in, whatever data of that name is in
        // scope (the compiler's reading: `S = CLIP(S)` beside `Clip LONG`).
        const lines = documentLines(document);
        if (foundSymbol && foundSymbol.type !== 'PROCEDURE' && foundSymbol.type !== 'FUNCTION' &&
            isBuiltinCallAt(lines, position.line, position.character, word)) {
            foundSymbol = null;
        }
        if (!foundSymbol) {
            if (token?.isCancellationRequested) return null;
            if (this.isUndeclaredBuiltin(word, document, tokens, lines, position)) {
                this.trace({ route: 'builtin', word });
                return null;
            }
            // Fallback: check if word is a MAP/MODULE-declared procedure (not a variable)
            this.trace({ route: 'procedure-hunt', word });
            return this.findProcedureReferences(word, document, tokens, context.includeDeclaration, token, undefined, crossProjectDll);
        }
        const symbolInfo = await this.mapDeclarationOfImplementation(foundSymbol, document, tokens);

        const searchWord = symbolInfo.token.value;
        // #923: files searched on reach alone; their hits are checked against the declaration.
        const gainedFiles = new Set<string>();
        const filesToSearch = this.getFilesToSearch(symbolInfo, document, crossProjectDll, gainedFiles);
        this.trace({ route: 'plain-symbol', word, scope: symbolInfo.scope.type, files: filesToSearch.length, files_on_reach: gainedFiles.size });

        // Build OverloadFilter for procedure / method declarations to distinguish
        // overloads (fe254d6f). When the cursor is on an overloaded procedure decl,
        // sibling decls + impls with non-matching signatures are filtered from the
        // result. Type-aware via `MethodOverloadResolver.signaturesMatch` (5f7478dc).
        const overloadFilter = this.buildPlainSymbolOverloadFilter(symbolInfo, document);

        logger.test(`[FAR] Plain symbol "${searchWord}" — scope: ${symbolInfo.scope.type}, declared at ${path.basename(decodeURIComponent(symbolInfo.location.uri))}:${symbolInfo.location.line}`);

        // When the declaration is in a MEMBER file, also walk MAP INCLUDE files to find
        // the MODULE declaration (e.g. startproc.inc) and add it to the search list.
        if (this.isMemberFile(symbolInfo.location.uri)) {
            const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
            const procedureSubTypes = new Set([
                TokenType.GlobalProcedure, TokenType.MapProcedure,
                TokenType.MethodDeclaration, TokenType.MethodImplementation
            ]);
            const incDecl = await this.findProcedureInMapIncludes(searchWord.toLowerCase(), currentPath, procedureSubTypes, new Set(), token);
            if (incDecl && !filesToSearch.includes(incDecl.uri)) {
                filesToSearch.push(incDecl.uri);
            }
        }

        logger.test(`[FAR] Searching ${filesToSearch.length} file(s) for "${searchWord}":\n` +
            filesToSearch.map(f => `  ${path.basename(decodeURIComponent(f))}`).join('\n'));

        // For structure field scope, collect all PRE prefixes that map to this field
        const fieldPrefixes = symbolInfo.scope.type === 'field'
            ? this.collectFieldPrefixes(symbolInfo, document)
            : undefined;

        if (fieldPrefixes && fieldPrefixes.size > 0) {
            logger.info(`🔑 Field prefixes for "${searchWord}": ${[...fieldPrefixes].join(', ')}`);
        }

        const locations: Location[] = [];
        // CLASS labels declared inside a procedure have method implementations outside the
        // procedure scope (e.g. ThisWindow.Init PROCEDURE).  Detect this case and expand
        // the token search to the full file while still only searching the current file.
        const isClassLabelDecl = symbolInfo.scope.type === 'local' &&
            symbolInfo.token.type === TokenType.Label &&
            tokens.some(t =>
                t.line === symbolInfo.token.line &&
                t.type === TokenType.Structure &&
                t.subType === TokenType.Class
            );
        // #315: index pre-filter — skip files that provably lack the word.
        const refIdxPlain = ReferenceCountIndex.getInstance();
        await refIdxPlain.verifyFilesFresh(filesToSearch);
        let ycPlain = 0;
        const reachFiles: { key: string; kept: Location[]; ownsProcedure: boolean }[] = [];
        // #925: data spelled like the procedure is not a use of it.
        const isProcedureSearch = symbolInfo.type === 'PROCEDURE' || symbolInfo.type === 'FUNCTION';
        // ... and a call beside the data is not a use of the data (a parameter, a local, a
        // routine's local, module data, and since #982 global data: `CLIP(S)` beside a global
        // Clip is the built-in, in every file of the program).
        const isDataSearch = !isProcedureSearch && !searchWord.includes(':') &&
            ['parameter', 'local', 'routine', 'module', 'global'].includes(symbolInfo.scope.type) &&
            !this.isProcedureDeclaration(symbolInfo.location.uri, symbolInfo.location.line);
        for (const fileUri of filesToSearch) {
            if (await this.yieldIfNeeded(ycPlain++, token)) return null;
            if (!refIdxPlain.mayContain(fileUri, searchWord)) continue;
            let fileLocations = this.findReferencesInFile(fileUri, searchWord, symbolInfo, context.includeDeclaration, fieldPrefixes, isClassLabelDecl, overloadFilter, document);
            const fileKey = ReferencesProvider.searchSetKey(fileUri);
            if (gainedFiles.has(fileKey) || (isProcedureSearch && this.isUniversalMemberWithOwnProcedure(fileUri, searchWord, symbolInfo.location.uri))) {
                const checked = await this.keepHitsOfDeclaration(fileLocations, fileUri, searchWord,
                    { uri: symbolInfo.location.uri, line: symbolInfo.location.line }, document, token);
                if (checked === null) return null;
                fileLocations = checked.kept;
                // The request's own file is not recorded: the occurrence under the cursor is a use.
                if (fileKey !== ReferencesProvider.searchSetKey(document.uri) && (checked.ownsProcedure || checked.kept.length > 0)) {
                    reachFiles.push({ key: fileKey, kept: checked.kept, ownsProcedure: checked.ownsProcedure });
                }
            } else if (isProcedureSearch) {
                const withoutData = this.dropDataOfThatName(fileLocations, fileUri, searchWord, document, token);
                if (withoutData === null) return null;
                fileLocations = withoutData;
            } else if (isDataSearch) {
                fileLocations = this.dropCallsOfThatName(fileLocations, fileUri, symbolInfo, document);
            }
            locations.push(...fileLocations);
        }
        // A project that declares a procedure of that name for itself: a call in one of its
        // modules that sees neither prototype is taken as its own (#364), not as a use of this.
        // The owning project is read off the project file lists, and only when one is found.
        // #928: a file may be listed by several projects. Its hits are dropped only when every
        // project that lists it declares the name: in the build of one that does not, the
        // call is a use of this procedure.
        if (reachFiles.some(f => f.ownsProcedure)) {
            const projectsOf = new Map<string, object[]>();
            for (const project of SolutionManager.getInstance()?.solution?.projects ?? []) {
                for (const uri of ReferencesProvider.projectSourceUris(project)) {
                    const key = ReferencesProvider.searchSetKey(uri);
                    const listing = projectsOf.get(key);
                    if (!listing) projectsOf.set(key, [project]);
                    else if (!listing.includes(project)) listing.push(project);
                }
            }
            // A project declares the name on the evidence of a file it alone lists: a file
            // several projects list shows that one of them declares it, not which.
            const owners = new Set(reachFiles.filter(f => f.ownsProcedure)
                .map(f => projectsOf.get(f.key) ?? []).filter(listing => listing.length === 1).map(listing => listing[0]));
            const notThis = new Set<Location>();
            for (const f of reachFiles) {
                const listing = projectsOf.get(f.key);
                if (listing && listing.every(project => owners.has(project))) f.kept.forEach(loc => notThis.add(loc));
            }
            if (notThis.size > 0) locations.splice(0, locations.length, ...locations.filter(loc => !notThis.has(loc)));
        }

        // A structure field: `.Field` was matched by name, whatever the receiver; drop the
        // accesses whose receiver reaches another declaration.
        if (symbolInfo.scope.type === 'field') {
            const kept = await this.keepFieldAccessesOfDeclaration(locations, searchWord,
                { file: symbolInfo.location.uri, line: symbolInfo.location.line }, document, token);
            if (kept === null) return null;
            locations.splice(0, locations.length, ...kept);
        }

        logger.test(`[FAR] ✅ ${locations.length} reference(s) found for "${searchWord}"`);
        return locations.length > 0 ? locations : null;
    }

    // ─── Member access (SELF.Order, mgr.Order) ───────────────────────────────

    /**
     * #1008 — the INTERFACE whose method prototype is at `file`:`line`: its name, the document
     * declaring it, and the overload the prototype is, when the interface declares the method more
     * than once. Null when no INTERFACE body holds that line.
     */
    private async interfacePrototypeAt(
        file: string,
        line: number,
        methodName: string,
        document: TextDocument
    ): Promise<{ ifaceName: string; doc: TextDocument; overload?: { signature: string; arity: Arity } } | null> {
        const sameFile = toCanonicalUri(file).toLowerCase() === toCanonicalUri(document.uri).toLowerCase();
        const loaded = sameFile ? null : await this.memberLocator.loadDocumentForPath(toFsPath(file));
        const doc = sameFile ? document : loaded?.doc;
        if (!doc) return null;
        const tokens = sameFile ? this.tokenCache.getTokens(document) : loaded!.tokens;
        const iface = tokens.find(t =>
            t.type === TokenType.Structure && t.subType === TokenType.Interface &&
            t.line < line && (t.finishesAt ?? -1) > line);
        if (!iface?.label) return null;
        return { ifaceName: iface.label, doc, overload: this.interfaceOverloadAt(tokens, iface, methodName, doc, line) };
    }

    /**
     * #1003 — the overload the cursor is on, when it is on the prototype of a method the INTERFACE
     * declares more than once: its signature (read whole) and the argument counts it takes.
     * Undefined for a method declared once, or a cursor elsewhere in the body.
     */
    private interfaceOverloadAt(
        tokens: Token[],
        iface: Token,
        methodName: string,
        document: TextDocument,
        line: number
    ): { signature: string; arity: Arity } | undefined {
        const methodLower = methodName.toLowerCase();
        const prototypes = tokens.filter(t =>
            t.subType === TokenType.InterfaceMethod &&
            t.line > iface.line && t.line < (iface.finishesAt ?? -1) &&
            t.label?.toLowerCase() === methodLower);
        if (prototypes.length < 2 || !prototypes.some(t => t.line === line)) return undefined;
        const signature = logicalLineOf(document, line).trim();
        return { signature, arity: prototypeArity(signature) };
    }

    /**
     * The files an interface method's references can be in, and what is known of them before any
     * is tokenized: `methodFiles` may hold the method (the #934 name-index prune), `interfaceFiles`
     * those of them that also name the interface, `referenceNames` the names declared `&ifaceName`
     * (#939). Null when cancelled. #1008: shared by Find All References from the INTERFACE body and
     * Go to Implementation's search for the implementing bodies, which asks for `methodFiles` alone
     * (`bodiesOnly`): `interfaceFiles` and `referenceNames` are then left empty, and no file is read
     * for the names.
     */
    private async interfaceMethodFiles(
        methodName: string,
        ifaceName: string,
        document: TextDocument,
        token?: CancellationToken,
        bodiesOnly = false
    ): Promise<{ methodFiles: string[]; interfaceFiles: Set<string>; referenceNames: Set<string> } | null> {
        // Collect all files to search: project files + current file
        const filesToSearch: string[] = [document.uri];
        // #934 — a Set beside the list: includes() made collecting the files quadratic.
        // #1008 — keyed by the canonical, case-folded URI: the project's files and the include
        // scan's MODULE files spell one file differently, and it was searched twice.
        const fileKey = (uri: string) => toCanonicalUri(uri).toLowerCase();
        const listed = new Set<string>(filesToSearch.map(fileKey));
        const addFile = (uri: string): boolean => {
            const key = fileKey(uri);
            if (listed.has(key)) return false;
            listed.add(key);
            filesToSearch.push(uri);
            return true;
        };
        const sm = SolutionManager.getInstance();
        if (sm?.solution?.projects?.length) {
            for (const project of sm.solution.projects) {
                for (const sf of project.sourceFiles) {
                    const fullPath = path.isAbsolute(sf.relativePath) ? sf.relativePath : path.join(project.path, sf.relativePath);
                    addFile(`file:///${fullPath.replace(/\\/g, '/')}`);
                }
            }
        }

        // When no solution is loaded (e.g. browsing LibSrc directly), find MODULE files
        // by scanning the current file's tokens for CLASS ... IMPLEMENTS(ifaceName) MODULE('x.clw')
        if (!sm?.solution?.projects?.length) {
            const docTokens = this.getTokensForUri(document.uri);
            const docContent = document.uri === document.uri ? document.getText() : (this.getFileContent(document.uri) ?? '');
            const docLines = docContent.split('\n');
            for (const t of docTokens) {
                if (t.type === TokenType.Structure && t.subType === TokenType.Class) {
                    const ln = docLines[t.line] ?? '';
                    if (/\bIMPLEMENTS\s*\(\s*\w+\s*\)/i.test(ln)) {
                        const moduleMatch = ln.match(/MODULE\s*\(\s*['"](.+?)['"]\s*\)/i);
                        if (moduleMatch) {
                            const resolved = this.resolveModuleFile(moduleMatch[1], document.uri);
                            if (resolved) addFile(resolved);
                        }
                    }
                }
            }
        }

        // Scan `.inc` files via the canonical 3-layer chain (sibling +
        // RED-derived dirs from each project + libsrc) for:
        //   (a) classes that IMPLEMENTS(ifaceName) with a MODULE declaration → add those CLW files
        //   (b) the INC that DECLARES the interface itself (ifaceName INTERFACE) → add that INC
        // This covers both: starting from the interface declaration AND starting from an implementation.
        // RED-derived layer added by 8f1965c3 (audit follow-up Q1).
        // #939 — (c) the names declared `&ifaceName` in such an .inc (a class's member): a call
        // through one is written in another file. Read from the text the scan holds.
        const referenceNames = new Set<string>();
        const referenceDeclRe = ReferencesProvider.interfaceReferenceDeclaration(ifaceName);
        for (const inc of this.scanIncludeDirectoriesForInterface(ifaceName, document, sm)) {
            // (a) IMPLEMENTS — add the MODULE CLW file
            if (inc.implementsIt) {
                const moduleRe = /MODULE\s*\(\s*['"](.+?)['"]\s*\)/gi;
                let m: RegExpExecArray | null;
                while ((m = moduleRe.exec(inc.text)) !== null) {
                    const resolved = this.resolveModuleFile(m[1], inc.uri);
                    if (resolved && addFile(resolved)) {
                        logger.test(`[FAR] Found implementor via LibSrc scan: ${path.basename(decodeURIComponent(resolved))} (from ${inc.name})`);
                    }
                }
            }

            // (b) INTERFACE declaration — add the INC itself so the InterfaceMethod token is found
            if (inc.declaresIt && addFile(inc.uri)) {
                logger.test(`[FAR] Found interface declaration in: ${inc.name}`);
            }

            if (inc.refersToIt && !bodiesOnly) {
                for (const m of inc.text.matchAll(referenceDeclRe)) referenceNames.add(m[1].toLowerCase());
            }
        }

        logger.test(`[FAR] Interface method "${methodName}" (${ifaceName}) — searching ${filesToSearch.length} file(s)` +
            (sm?.solution?.projects?.length ? ` [solution: ${sm.solution.projects.length} project(s)]` : ' [no solution — using current file + MODULE fallback]') + ':\n' +
            filesToSearch.map(f => `  ${path.basename(decodeURIComponent(f))}`).join('\n'));

        // #934 — ask the name index which files can matter before reading any of them, as the
        // plain-symbol and member searches do (#315). Every reference this search reports sits
        // in a file that holds the method's name: the declaration, a Class.Interface.Method
        // implementation, a method of an implementing class, a call. So a file without it is
        // skipped altogether. The implementing classes are looked for only where the
        // interface's name is as well: they are found from an IMPLEMENTS in the same file.
        // (#939: a call through a reference need not be; see the call sites below.)
        // The cursor's file is never skipped: it is searched as the editor holds it, and the
        // index's answer for it can be the one for the file on disk, without an unsaved edit.
        await ReferenceCountIndex.getInstance().verifyFilesFresh(filesToSearch);
        const mayHoldMethod = this.nameIndexProbe(methodName);
        const mayHoldInterface = this.nameIndexProbe(ifaceName);
        const methodFiles: string[] = [];
        const interfaceFiles = new Set<string>();
        let ycIfacePrune = 0;
        for (const fileUri of filesToSearch) {
            if (await this.yieldIfNeeded(ycIfacePrune++, token)) return null;
            const isCursorFile = fileUri === document.uri;
            const holdsInterface = !bodiesOnly && (isCursorFile || mayHoldInterface(fileUri));
            if (!isCursorFile && !mayHoldMethod(fileUri)) {
                // #939 — nothing here can be a reference to the method, but a reference to the
                // interface may be DECLARED here (a global in the PROGRAM, a class's member) and
                // called through in another file. Its text is read for those names; it is not
                // tokenized. Only where the index says the interface is named: when it cannot
                // answer for the name, that would be every file of the solution, and none is read.
                if (holdsInterface && mayHoldInterface.canPrune) {
                    const text = this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
                    for (const m of (text ?? '').matchAll(referenceDeclRe)) referenceNames.add(m[1].toLowerCase());
                }
                continue;
            }
            methodFiles.push(fileUri);
            if (holdsInterface) interfaceFiles.add(fileUri);
        }

        return { methodFiles, interfaceFiles, referenceNames };
    }

    /**
     * A body of the interface's method, `Class.IFace.Method PROCEDURE` with IFace the interface
     * itself: its location at the method name. Undefined for any other token: a class's own
     * `Class.Method` is another method (#1010).
     */
    private static interfaceBodyAt(fileUri: string, token: Token, ifaceLower: string, methodLower: string): Location | undefined {
        if (token.subType !== TokenType.MethodImplementation || !token.label) return undefined;
        const parts = token.label.toLowerCase().split('.');
        if (parts.length !== 3 || parts[1] !== ifaceLower || parts[2] !== methodLower) return undefined;
        const methodCol = token.label.lastIndexOf('.') + 1;
        return Location.create(fileUri, Range.create(token.line, methodCol, token.line, methodCol + parts[2].length));
    }

    /**
     * #1008 — Go to Implementation for an interface method, from its prototype at `file`:`line`
     * (the declaration a call through an interface reference resolves to, or the cursor's own
     * line): the bodies the implementing classes write for it (`Impl.IFace.Method`), searched in
     * the files Find All References searches. Of several overloads, only that prototype's bodies.
     * Null when no INTERFACE body holds the line; 'cancelled' when the token stopped the search,
     * which is not the same as finding no body (the caller must not fall back to another answer).
     * With `ownerClass`, the bodies that class writes, when it writes any: a call through
     * `SELF.IFace` dispatches to the class's own body.
     */
    public async findInterfaceMethodBodies(
        file: string,
        line: number,
        methodName: string,
        document: TextDocument,
        token?: CancellationToken,
        ownerClass?: string
    ): Promise<Location[] | null | 'cancelled'> {
        const declared = await this.interfacePrototypeAt(file, line, methodName, document);
        if (!declared) return null;
        const files = await this.interfaceMethodFiles(methodName, declared.ifaceName, declared.doc, token, true);
        if (!files) return 'cancelled';
        const ifaceLower = declared.ifaceName.toLowerCase();
        const methodLower = methodName.toLowerCase();
        const signature = declared.overload?.signature;
        const ownerLower = ownerClass?.toLowerCase();
        const bodies: Location[] = [];
        const owned: Location[] = [];
        let yc = 0;
        for (const fileUri of files.methodFiles) {
            if (await this.yieldIfNeeded(yc++, token)) return 'cancelled';
            let lines: string[] | undefined;
            for (const t of this.getTokensForUri(fileUri) ?? []) {
                const body = ReferencesProvider.interfaceBodyAt(fileUri, t, ifaceLower, methodLower);
                if (!body) continue;
                if (signature) {
                    lines ??= (fileUri === declared.doc.uri ? declared.doc.getText() : (this.getFileContent(fileUri) ?? '')).split(/\r?\n/);
                    if (!this.overloadResolver.signaturesMatch(signature, logicalLine(lines, t.line).trim())) continue;
                }
                bodies.push(body);
                if (ownerLower && t.label!.split('.')[0].toLowerCase() === ownerLower) owned.push(body);
            }
        }
        if (owned.length) return owned;
        logger.info(`🔌 ${declared.ifaceName}.${methodName}: ${bodies.length} implementing bod${bodies.length === 1 ? 'y' : 'ies'}`);
        return bodies;
    }

    /**
     * Handle Find All References for a method declared inside an INTERFACE body.
     * Finds: the declaration, 3-part implementations (Class.IFace.Method), VIRTUAL declarations
     * in implementing classes, and call sites across all project files.
     * #1003: from one of several overloads (`overload`), only that overload's declarations,
     * implementations and the calls whose argument count it takes.
     */
    private async provideInterfaceMethodReferences(
        methodName: string,
        ifaceName: string,
        document: TextDocument,
        includeDeclaration: boolean,
        token?: CancellationToken,
        overload?: { signature: string; arity: Arity },
        callSite?: { document: TextDocument; receiverName: string }
    ): Promise<Location[] | null> {
        const methodLower = methodName.toLowerCase();
        const ifaceLower = ifaceName.toLowerCase();
        const locations: Location[] = [];
        // #1003: a file's lines, read once, for the overload checks below.
        const linesByUri = new Map<string, string[]>();
        const linesOf = (uri: string): string[] => {
            let lines = linesByUri.get(uri);
            if (!lines) {
                lines = (uri === document.uri ? document.getText() : (this.getFileContent(uri) ?? '')).split(/\r?\n/);
                linesByUri.set(uri, lines);
            }
            return lines;
        };
        /** A declaration or implementation header of the overload asked about (any, for no overload). */
        const isTheOverload = (uri: string, line: number): boolean =>
            !overload || this.overloadResolver.signaturesMatch(overload.signature, logicalLine(linesOf(uri), line).trim());
        const callShape = new RegExp(`^${ReferencesProvider.escapeForRegExp(methodName)}\\s*\\(`, 'i');
        /**
         * A call the overload asked about takes, by its argument count (any, for no overload): the
         * call at the reference's own column, read over its continuation lines, so two calls on one
         * line are counted apart. A reference with no parentheses is no call, and passes.
         */
        const callsTheOverload = (loc: Location): boolean => {
            if (!overload) return true;
            const lines = linesOf(loc.uri);
            const { line, character } = loc.range.start;
            const call = [(lines[line] ?? '').slice(character)];
            for (let l = line; l + 1 < lines.length && ClarionTokenizer.endsWithContinuation(lines[l]); l++) call.push(lines[l + 1]);
            const text = withContinuations(call, 0);
            return !callShape.test(text) || acceptsArgCount(overload.arity, countParametersInCall(text, methodName));
        };

        // #1008: the files to read, shared with Go to Implementation.
        const files = await this.interfaceMethodFiles(methodName, ifaceName, document, token);
        if (!files) return null;
        const { methodFiles, interfaceFiles, referenceNames } = files;
        // #1008 — asked from a call (SELF.I.Shut(1)): its receiver's name is a reference to the
        // interface, and its file is searched, wherever the class declaring that name lives.
        const callSiteKey = callSite ? toCanonicalUri(callSite.document.uri).toLowerCase() : undefined;
        if (callSite) {
            referenceNames.add(callSite.receiverName.toLowerCase());
            if (!methodFiles.some(u => toCanonicalUri(u).toLowerCase() === callSiteKey)) methodFiles.push(callSite.document.uri);
        }

        // #939 — the owner of a declaration: the interface asked about, or one it derives from
        // (a class implementing IChild writes `Cls.IChild.Method` for a method IParent declares).
        const owners = new Set(await this.memberLocator.interfaceAncestry(ifaceName, document));

        // Pre-build set of class names that implement this interface, per-file (keyed by fileUri)
        // so MethodDeclaration filtering is fast and accurate.
        const implementingClassesByFile = new Map<string, Set<string>>();
        const referenceNamesByFile = new Map<string, string[]>();
        let ycIfaceMap = 0;
        for (const fileUri of methodFiles) {
            if (await this.yieldIfNeeded(ycIfaceMap++, token)) return null;
            if (!interfaceFiles.has(fileUri)) continue;
            const ft = this.getTokensForUri(fileUri);
            if (!ft || ft.length === 0) continue;
            // The file's text is wanted only for a CLASS line: read it when the first one turns up.
            let fileLines: string[] | null = null;
            const implementors = new Set<string>();
            for (const t of ft) {
                if (t.type === TokenType.Structure && t.subType === TokenType.Class && t.label) {
                    fileLines ??= (fileUri === document.uri
                        ? document.getText()
                        : (this.getFileContent(fileUri) ?? '')).split('\n');
                    const ln = fileLines[t.line] ?? '';
                    const implRe = /\bIMPLEMENTS\s*\(\s*(\w+)\s*\)/gi;
                    let m: RegExpExecArray | null;
                    while ((m = implRe.exec(ln)) !== null) {
                        if (m[1].toLowerCase() === ifaceLower) {
                            implementors.add(t.label.toLowerCase());
                        }
                    }
                }
            }
            implementingClassesByFile.set(fileUri, implementors);
            // #939 — the references to the interface this file declares, from the tokens just read.
            const declaredHere = this.collectInterfaceVarNames(ft, ifaceName);
            referenceNamesByFile.set(fileUri, declaredHere);
            for (const name of declaredHere) referenceNames.add(name.toLowerCase());
        }

        let ycIfaceScan = 0;
        for (const fileUri of methodFiles) {
            if (await this.yieldIfNeeded(ycIfaceScan++, token)) return null;
            const fileTokens = this.getTokensForUri(fileUri);
            if (!fileTokens || fileTokens.length === 0) continue;

            for (const token of fileTokens) {
                if (token.type === TokenType.Comment || token.type === TokenType.String) continue;
                const labelLower = (token.label ?? '').toLowerCase();

                // InterfaceMethod declaration: report at the label (Variable) position on same line
                if (token.subType === TokenType.InterfaceMethod && labelLower === methodLower) {
                    // #939 — a method of the same name in another interface is another method.
                    const owner = token.parent?.label?.toLowerCase();
                    if (owner !== undefined && !owners.has(owner)) continue;
                    if (includeDeclaration && isTheOverload(fileUri, token.line)) {
                        // Find the preceding Variable/Label token on this line for exact position
                        const labelTok = fileTokens.find(t2 => t2.line === token.line && t2.value.toLowerCase() === methodLower);
                        const col = labelTok ? labelTok.start : token.start;
                        locations.push(Location.create(fileUri, Range.create(token.line, col, token.line, col + methodName.length)));
                    }
                    continue;
                }

                // MethodImplementation: only 3-part (Class.IFace.Method) where IFace matches exactly
                const body = ReferencesProvider.interfaceBodyAt(fileUri, token, ifaceLower, methodLower);
                if (body) {
                    if (isTheOverload(fileUri, token.line)) locations.push(body);
                    continue;
                }

                // MethodDeclaration (VIRTUAL) in a CLASS body — only if the enclosing class
                // implements this interface (prevents false positives from same-named methods
                // in unrelated classes).
                if (token.subType === TokenType.MethodDeclaration && labelLower === methodLower) {
                    const implementors = implementingClassesByFile.get(fileUri) ?? new Set<string>();
                    const parentClass = (token.parent?.label ?? '').toLowerCase();
                    if (implementors.has(parentClass) && isTheOverload(fileUri, token.line)) {
                        const labelTok = fileTokens.find(t2 => t2.line === token.line && t2.value.toLowerCase() === methodLower);
                        const col = labelTok ? labelTok.start : token.start;
                        locations.push(Location.create(fileUri, Range.create(token.line, col, token.line, col + methodName.length)));
                    }
                }
            }
        }

        logger.test(`✅ [FAR] Interface method "${methodName}" — ${locations.length} reference(s) found`);

        // ── Call sites: varName.MethodName() where varName &IfaceName ──
        // #939 — the reference may be declared in another file (a class's member in its .inc,
        // called as SELF.Member.Method in the .clw; a global of the PROGRAM), so the names are
        // those of the whole search, and the file need not name the interface. What a receiver
        // of such a name refers to is asked of the resolver hover and Go to Definition use. It
        // is asked only in a file whose tokens, already read above, put one of the names and
        // the method on one line.
        let ycIfaceCall = 0;
        for (const fileUri of methodFiles) {
            if (await this.yieldIfNeeded(ycIfaceCall++, token)) return null;
            const ft = this.getTokensForUri(fileUri);
            if (!ft || ft.length === 0) continue;
            // A name this file declares itself, matched by name as it always was.
            const byName: Location[] = [];
            for (const varName of referenceNamesByFile.get(fileUri) ?? []) {
                byName.push(...this.findMemberReferencesInFile(fileUri, methodName, undefined, undefined, varName, undefined, false));
            }
            if (!ReferencesProvider.lineHoldsNameAndMember(ft, referenceNames, methodLower)) {
                locations.push(...byName.filter(callsTheOverload));
                continue;
            }
            const callDoc = callSite && (fileUri === callSite.document.uri || toCanonicalUri(fileUri).toLowerCase() === callSiteKey)
                ? callSite.document : document;
            const calls = await this.interfaceCallsInFile(fileUri, callDoc, methodName, referenceNames, owners, byName, token);
            if (calls === null) return null;
            locations.push(...calls.filter(callsTheOverload));
        }

        // Deduplicate by uri+line+column — canonicalize the uri so mixed encodings
        // (file:///f%3A/… vs file:///f:/…) for the same file collapse (#196); the
        // column keeps two genuine same-line references distinct (#253).
        const seen = new Set<string>();
        const deduped = locations.filter(loc => {
            const key = canonicalLocationKey(loc.uri, loc.range.start.line, loc.range.start.character);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        logger.test(`✅ [FAR] Interface method "${methodName}" — ${deduped.length} reference(s) after call-site scan`);
        return deduped.length > 0 ? deduped : null;
    }

    /**
     * Find all IMPLEMENTS(IfaceName) references to a given interface across all project files.
     * Also includes the INTERFACE declaration itself.
     */
    private async provideImplementsReferences(
        ifaceName: string,
        document: TextDocument,
        token?: CancellationToken
    ): Promise<Location[] | null> {
        const ifaceLower = ifaceName.toLowerCase();
        const locations: Location[] = [];

        // Collect all files to search
        const filesToSearch: string[] = [document.uri];
        // #934 — a Set beside the list: includes() made collecting the files quadratic.
        const listed = new Set<string>(filesToSearch);
        const addFile = (uri: string): boolean => {
            if (listed.has(uri)) return false;
            listed.add(uri);
            filesToSearch.push(uri);
            return true;
        };
        const sm = SolutionManager.getInstance();
        if (sm?.solution?.projects?.length) {
            for (const project of sm.solution.projects) {
                for (const sf of project.sourceFiles) {
                    const fullPath = path.isAbsolute(sf.relativePath) ? sf.relativePath : path.join(project.path, sf.relativePath);
                    addFile(`file:///${fullPath.replace(/\\/g, '/')}`);
                }
            }
        }

        // #939 — a class or an interface need not be a project item: the .inc files beside the
        // sources and in the redirection file's directories are looked at too, as the
        // interface-method search looks at them.
        for (const inc of this.scanIncludeDirectoriesForInterface(ifaceName, document, sm)) {
            if (inc.implementsIt || inc.declaresIt) addFile(inc.uri);
        }

        logger.test(`[FAR] IMPLEMENTS("${ifaceName}") — searching ${filesToSearch.length} file(s)` +
            (sm?.solution?.projects?.length ? ` [solution: ${sm.solution.projects.length} project(s)]` : ' [no solution]') + ':\n' +
            filesToSearch.map(f => `  ${path.basename(decodeURIComponent(f))}`).join('\n'));

        // #934 — the interface's own line and every IMPLEMENTS of it name the interface, so a
        // file the name index knows to be without that name is not read. The cursor's file is
        // always read: the index may be answering for its copy on disk.
        await ReferenceCountIndex.getInstance().verifyFilesFresh(filesToSearch);
        const mayHoldInterface = this.nameIndexProbe(ifaceName);

        let ycImpl = 0;
        for (const fileUri of filesToSearch) {
            if (await this.yieldIfNeeded(ycImpl++, token)) return null;
            if (fileUri !== document.uri && !mayHoldInterface(fileUri)) continue;
            const fileTokens = this.getTokensForUri(fileUri);
            if (!fileTokens || fileTokens.length === 0) continue;

            // For the current document use its in-memory text; for other files read from disk.
            // Split once, whatever the number of classes in the file.
            let fileLines: string[] | null = null;
            const getLines = (): string[] => {
                if (!fileLines) {
                    let fileContent: string;
                    if (fileUri === document.uri) {
                        fileContent = document.getText();
                    } else {
                        try { fileContent = readSourceText(decodeURIComponent(fileUri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\')); } catch { fileContent = ''; }
                    }
                    fileLines = fileContent.split('\n');
                }
                return fileLines;
            };

            for (const token of fileTokens) {
                // INTERFACE declaration itself
                if (token.type === TokenType.Structure &&
                    token.subType === TokenType.Interface &&
                    (token.label ?? '').toLowerCase() === ifaceLower) {
                    locations.push(Location.create(fileUri, Range.create(token.line, 0, token.line, 0)));
                    continue;
                }

                // CLASS token that IMPLEMENTS this interface: check the line text
                if (token.type === TokenType.Structure &&
                    token.subType === TokenType.Class) {
                    const lines = getLines();
                    const ln = lines[token.line] ?? '';
                    const implRe = /\bIMPLEMENTS\s*\(\s*(\w+)\s*\)/gi;
                    let m: RegExpExecArray | null;
                    while ((m = implRe.exec(ln)) !== null) {
                        if (m[1].toLowerCase() === ifaceLower) {
                            const nameStart = m.index + m[0].indexOf(m[1]);
                            locations.push(Location.create(fileUri, Range.create(token.line, nameStart, token.line, nameStart + m[1].length)));
                        }
                    }
                }
            }
        }

        logger.test(`✅ [FAR] IMPLEMENTS "${ifaceName}" — ${locations.length} reference(s) found`);
        return locations.length > 0 ? locations : null;
    }

    /**
     * Handle Find All References for a dotted member access expression.
     * Resolves the declaring class then searches for all usages of that member.
     */
    private async provideMemberReferences(
        word: string,
        document: TextDocument,
        position: { line: number; character: number },
        context: { includeDeclaration: boolean },
        classModuleFile?: string,
        knownClassName?: string,
        token?: CancellationToken,
        structureFieldLine?: number
    ): Promise<Location[] | null> {
        const lastDot = word.lastIndexOf('.');
        const beforeDot = word.substring(0, lastDot);
        const memberName = word.substring(lastDot + 1);

        if (!memberName) return null;

        // Count call args at cursor position for overload-specific resolution, over the whole
        // statement (#999): a call continued with `|` has the arguments of its later lines.
        const cursorLineText = document.getText({
            start: { line: position.line, character: 0 },
            end: { line: position.line, character: 10000 }
        });
        const callArgCount = countCallArgumentsAt(document, position.line, memberName);
        logger.info(`📊 Call arg count at cursor: ${callArgCount} for "${memberName}"`);

        let declarationFile: string | null = null;
        let declarationLine: number = -1;
        let className: string | null = knownClassName ?? null;
        // #846 — the target is a field a structure declares itself (an inline GROUP's field in a
        // class body): its declaration, from the class-body route or the resolved access.
        let structureTarget: { file: string; line: number } | undefined =
            structureFieldLine !== undefined ? { file: document.uri, line: structureFieldLine } : undefined;
        // #989 — the cursor is on the member's implementation header (`Class.Method PROCEDURE(...)`).
        let cursorOnImplementationHeader = false;
        // --- Resolve the declaring class ---------------------------------
        const isSelfOrParent = /^(self|parent)$/i.test(beforeDot);
        // #654: the anchor is the declaration hover and F12 name - DottedAccessResolver (#651, #652),
        // with the argument-type pick when the access is a call.
        const escapedMember = memberName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const isCall = new RegExp(`\\b${escapedMember}\\s*\\(`, 'i').test(cursorLineText);
        const resolveAnchor = () => this.dottedAccess.resolve(beforeDot, memberName, document, position.line, isCall ? callArgCount : undefined);

        if (structureTarget) {
            // The class-body route on a field of a GROUP nested in the class: the cursor's line IS
            // the declaration. SELF.<field> would name the class's own member of that name.
            declarationFile = structureTarget.file;
            declarationLine = structureTarget.line;
        } else if (isSelfOrParent) {
            // #637 / #654 — each receiver's own class, named the way hover and F12 name it (#626 for
            // SELF, #648 for PARENT), then the shared member lookup. SELF and PARENT both went
            // to ClassMemberResolver.findClassMemberInfo, which starts at SELF's class, so
            // PARENT.x in an override anchored on the override itself.
            const info = (await resolveAnchor())?.member ?? null;
            if (info) {
                declarationFile = info.file;
                declarationLine = info.line;
                className = info.className;
                logger.info(`✅ SELF.${memberName} → class="${info.className}" at ${info.file}:${info.line}`);
            } else {
                logger.info(`⚠️ SELF.${memberName}: class resolution failed, doing best-effort search`);
            }
        } else {
            // Multi-level chain (SELF.A.B), Tier 2 local variable (mgr.Member),
            // or cursor on MethodImplementation line (ClassName.Method PROCEDURE).
            const tokens = this.tokenCache.getTokens(document);

            // Fast path: check if the cursor line IS a MethodImplementation —
            // e.g. "FieldPairsClass.Init PROCEDURE". In that case beforeDot IS the
            // class name; skip variable-type resolution and go straight to member search.
            const implToken = tokens.find(t =>
                t.subType === TokenType.MethodImplementation &&
                t.label &&
                t.line === position.line
            );
            if (implToken && implToken.label) {
                const dotIdx = implToken.label.indexOf('.');
                const implClass = dotIdx > 0 ? implToken.label.substring(0, dotIdx) : null;
                const implMethod = dotIdx > 0 ? implToken.label.substring(dotIdx + 1).toLowerCase() : '';
                if (implClass && implMethod === memberName.toLowerCase()) {
                    cursorOnImplementationHeader = true;
                    // Treat exactly like SELF.Member resolution but with a known class name
                    // #637 — the class the implementation line names, through the shared lookup.
                    const info = await this.memberLocator.findMemberInClass(implClass, memberName, document, callArgCount, position.line);
                    if (info) {
                        declarationFile = info.file;
                        declarationLine = info.line;
                        className = info.className ?? implClass;
                    } else {
                        // findClassMemberInfo failed — CLASS is in an INCLUDE file.
                        // Walk the INCLUDE statements of the current CLW to find the INC
                        // that declares this class, then look up the member there.
                        className = implClass;
                        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
                        const incUri = await this.findClassDeclarationInIncludes(implClass, currentPath, new Set(), token);
                        if (incUri) {
                            const incTokens = this.getTokensForUri(incUri);
                            if (incTokens) {
                                // Find the label token for the member inside the class body
                                const classToken = incTokens.find(t =>
                                    t.type === TokenType.Structure &&
                                    t.subType === TokenType.Class &&
                                    (t.label ?? '').toLowerCase() === implClass.toLowerCase()
                                );
                                if (classToken) {
                                    const memberToken = incTokens.find(t =>
                                        t.type === TokenType.Label &&
                                        t.value.toLowerCase() === memberName.toLowerCase() &&
                                        t.line > classToken.line &&
                                        classToken.finishesAt !== undefined &&
                                        t.line <= classToken.finishesAt
                                    );
                                    if (memberToken) {
                                        declarationFile = incUri;
                                        declarationLine = memberToken.line;
                                    } else {
                                        declarationFile = incUri;
                                    }
                                }
                            }
                        }
                    }
                    logger.info(`✅ MethodImpl cursor: "${implClass}.${memberName}" → class="${className}", decl=${declarationFile ?? 'unknown'}`);
                }
            }

            if (!className) {
                // #654: the declaration hover and F12 name. (References' own chain walk and Tier 2
                // typed-variable lookup below read a local `ThisWindow CLASS(Base)` as Base, #642; they
                // stay as the fallback for what the resolver does not name.)
                const access = await resolveAnchor();
                // #1008 — a call through an interface reference (`I &IShut`, `I.Shut(1)`, or a
                // class member `SELF.I.Shut(1)`, read as a chain) is a use of the interface's
                // method: it lists what its prototype lists, bodies included.
                if (access?.member.isInterface) {
                    const declared = await this.interfacePrototypeAt(access.member.file, access.member.line, memberName, document);
                    if (declared) {
                        this.trace({ route: 'interface-call', word });
                        // The receiver's last segment joins referenceNames. For `SELF.IFace.F()`
                        // that is the interface name itself, which names no reference - harmless.
                        return this.provideInterfaceMethodReferences(
                            memberName, declared.ifaceName, declared.doc, context.includeDeclaration, token, declared.overload,
                            { document, receiverName: beforeDot.substring(beforeDot.lastIndexOf('.') + 1) });
                    }
                }
                if (access) {
                    declarationFile = access.member.file;
                    declarationLine = access.member.line;
                    className = access.member.className;
                    if (access.structureField) structureTarget = { file: access.member.file, line: access.member.line };
                    logger.info(`✅ ${beforeDot}.${memberName} → class="${className}" at ${declarationFile}:${declarationLine}`);
                }
            }

            if (!className) {
                // Normal chain / Tier 2 resolution
                const chainedResolver = new ChainedPropertyResolver();
                const vsPos: Position = { line: position.line, character: position.character };
                let info: ChainedMemberInfo | null = await chainedResolver.resolve(beforeDot, memberName, document, vsPos);

                if (!info) {
                    info = await this.resolveViaVariableType(beforeDot, memberName, document, position, callArgCount);
                }

                if (!info) {
                    const isSelfChain = /^(self|parent)\b/i.test(beforeDot);
                    if (isSelfChain) {
                        logger.info(`⚠️ Chain resolution failed for "${beforeDot}.${memberName}", doing best-effort SELF chain search`);
                    } else {
                        logger.info(`❌ Member "${memberName}" could not be resolved for beforeDot="${beforeDot}"`);
                        return null;
                    }
                } else {
                    declarationFile = info.file;
                    declarationLine = info.line;
                    className = info.className;
                    logger.info(`✅ ${beforeDot}.${memberName} → class="${info.className}" at ${info.file}:${info.line}`);
                }
            }
        }

        // A field of a GROUP or QUEUE declared in this document (`Tally.Rows`) is data, not a
        // class member: the class-member scan below matched `.Rows` behind any receiver and
        // missed the group's own accesses. Answer from the field's declaration instead, so a
        // use site lists what the declaration lists. #970: a field declared in another file (a
        // global GROUP of the PROGRAM, used from a MEMBER module) is answered from its file. Its
        // tokens come from the caches; a document is loaded only when the declaration is such a field.
        if (!isSelfOrParent && declarationFile && declarationLine >= 0) {
            const sameFile = toCanonicalUri(declarationFile).toLowerCase() === toCanonicalUri(document.uri).toLowerCase();
            const declTokens = sameFile
                ? this.tokenCache.getTokens(document)
                : this.tokenCache.getTokensByUri(declarationFile) ?? this.getTokensForUri(declarationFile);
            const declToken = tokensOnLine(declTokens, declarationLine).find(t =>
                t.start === 0 && t.type === TokenType.Label);
            if (declToken && this.structureFieldQualifier(declToken, () => declTokens)) {
                const declDoc = sameFile ? document : (await this.memberLocator.loadDocumentForPath(toFsPath(declarationFile)))?.doc;
                if (declDoc) {
                    this.trace({ route: 'member-structure-field', word });
                    return this.provideReferencesUnfiltered(declDoc, { line: declarationLine, character: 0 }, context, token);
                }
            }
        }
        // --- Determine files to search -----------------------------------
        // If we resolved a declarationFile (INC) and no classModuleFile was passed in,
        // extract the MODULE('xyz.clw') attribute from the CLASS declaration in that INC.
        // This ensures FieldPairsClass.Init PROCEDURE in ABUTIL.CLW is found even when
        // the chain was resolved dynamically (not via CLASS body detection).
        let effectiveModuleFile = classModuleFile;
        if (!effectiveModuleFile && declarationFile && className) {
            effectiveModuleFile = this.extractModuleFileFromClass(declarationFile, className) ?? undefined;
            if (effectiveModuleFile) {
                logger.info(`📦 Extracted MODULE file "${effectiveModuleFile}" from class "${className}"`);
            }
        }

        // When a CLASS is declared in the current document with no MODULE attribute,
        // all implementations are in the same file — but cross-procedure callers
        // can live in sibling MEMBER files. Restricting to `[document.uri]` blocks
        // those callers (Eve test 2 RED). Widening to all project files would scan
        // thousands of files and hang on large solutions.
        //
        // P2b track-(a) fix (task 10ea5a80): use FRG to widen to MEMBER siblings
        // (and reverse-includes) when available; fall through to project scan only
        // when FRG is empty (test fixtures without graph setup).
        const isLocalClass = !effectiveModuleFile && !!className &&
            this.isClassDeclaredInDocument(className, document);

        // #346: a class declared inside a procedure's DATA section is invisible
        // outside its file — and sibling members each carry their OWN same-named
        // class (every generated window has a BRW1), so family scanning returns
        // other procedures' unrelated instances. Restrict to the current doc.
        // Module-level local classes keep the family widening (3be2b68d Eve pin:
        // sibling members hold real instance callers of module-data TYPE classes).
        const isProcedureLocalClass = isLocalClass &&
            this.isClassProcedureLocal(className!, document);
        if (isLocalClass) {
            logger.test(`📌 [FAR] "${className}" is a local class — ${isProcedureLocalClass
                ? 'procedure-local, restricting to current document'
                : 'widening search to MEMBER siblings + reverse-includes'}`);
        }

        const filesToSearch = isProcedureLocalClass
            ? [document.uri]
            : isLocalClass
                ? this.getLocalClassSearchFiles(document)
                : this.getMemberSearchFiles(document, declarationFile, effectiveModuleFile);
        if (isProcedureLocalClass) {
            this.trace({ files_source: 'proc-local-current-doc' });
        }

        // #846 — a structure's own field is searched as that field, in the files its class's
        // members are searched in, not as the class member of that name.
        if (structureTarget) {
            this.trace({ route: 'member-structure-own-field', word, files: filesToSearch.length });
            return this.findStructureFieldReferences(structureTarget, memberName, filesToSearch, document, context.includeDeclaration, token);
        }

        this.trace({
            member: memberName,
            before_dot: beforeDot,
            class_name: className ?? '',
            decl_file: declarationFile ? path.basename(decodeURIComponent(declarationFile)) : '',
            module_attr: effectiveModuleFile ?? '',
            is_local_class: String(isLocalClass),
            files: filesToSearch.length,
        });
        logger.info(`🔍 Searching ${filesToSearch.length} file(s) for ${className ?? '?'}.${memberName}`);

        // Build overload filter: capture both arity range AND cursor decl signature.
        // - arity range: used by call-site filters (existing behavior pre-fe254d6f).
        // - declSignature: used for type-aware decl-on-decl filtering via
        //   `MethodOverloadResolver.signaturesMatch` (fe254d6f Phase A B-extension).
        //
        // Resolution order:
        //   1. Use resolved declarationFile + declarationLine when available (existing path).
        //   2. Fallback: when class-body cursor route is taken and declarationFile didn't
        //      resolve (findClassMemberInfo failed), use the cursor's own document + position
        //      line — the cursor IS on the decl in the class-body route.
        let overloadFilter: OverloadFilter | undefined;
        let filterDeclFile: string | null = null;
        let filterDeclLine: number = -1;
        if (declarationFile && declarationLine >= 0) {
            filterDeclFile = declarationFile;
            filterDeclLine = declarationLine;
        } else if (knownClassName) {
            // Class-body / MethodImpl-of-local-class fallback — cursor IS the decl.
            filterDeclFile = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            filterDeclLine = position.line;
        }
        if (filterDeclFile && filterDeclLine >= 0) {
            // filterDeclFile may arrive as FS-path (legacy paths) OR URI form (synthesized
            // info from `findMemberInDocumentTokens`). Normalize once for comparisons.
            const declHasUriPrefix = /^file:\/\/\//i.test(filterDeclFile);
            const filterDeclFsPath = declHasUriPrefix
                ? decodeURIComponent(filterDeclFile.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\')
                : filterDeclFile;
            const filterDeclUri = declHasUriPrefix
                ? filterDeclFile
                : 'file:///' + filterDeclFile.replace(/\\/g, '/');
            const declFileNorm = filterDeclFsPath.replace(/\\/g, '/').toLowerCase();

            // Try in-memory document text first if cursor file matches; then check TokenCache
            // for cross-file in-memory documents (cursor in MEMBER, decl in PROGRAM file —
            // 671d7cd8 cross-file path); fall back to disk for production-loaded files.
            // #994: the declaration read whole (logicalLine), so a prototype continued with `|`
            // gives its full signature.
            let declLineText: string | null = null;
            const declOf = (text: string): string | null => logicalLine(text.split(/\r?\n/), filterDeclLine) || null;
            const docFsPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, ''));
            if (docFsPath.replace(/\\/g, '/').toLowerCase() === declFileNorm) {
                declLineText = declOf(document.getText());
            }
            if (!declLineText) {
                // Cross-file in-memory case (e.g. caller-cursor in MEMBER, decl in PROGRAM).
                // TokenCache caches documentText for any open buffer; case-insensitive lookup
                // bridges FRG-lowercased vs original-case URIs.
                const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(filterDeclUri);
                if (cachedText) {
                    declLineText = declOf(cachedText);
                }
            }
            if (!declLineText) {
                const diskText = this.readFileTextForUri(filterDeclUri);
                declLineText = diskText === null ? null : declOf(diskText);
            }
            if (declLineText && ProcedureUtils.containsProcedureKeyword(declLineText)) { // #247: PROCEDURE ≡ FUNCTION
                const { minArgs, maxArgs } = prototypeArity(declLineText); // #967: shared
                overloadFilter = {
                    minArgs,
                    maxArgs,
                    declarationLine: filterDeclLine,
                    declarationFileNorm: filterDeclFile.toLowerCase(),
                    declSignature: declLineText.trim(),
                    anchorVirtual: isVirtualPrototype(declLineText)
                };
                logger.info(`🎯 Overload filter: args ${minArgs}–${maxArgs}, sig="${overloadFilter.declSignature}" (decl at line ${filterDeclLine})`);
            }
        }

        // P2b track-(b): gather all sibling overload signatures for type-aware
        // call-site overload picking inside the matching loop. Empty / single-entry
        // means no type-aware filtering needed (matching loop short-circuits).
        const candidateOverloads = (className && filterDeclFile)
            ? this.gatherClassMemberOverloads(className, memberName, filterDeclFile, document)
            : [];

        /** Re-points the anchor (and the overload filter) at another overload of the member. */
        const repointAnchor = (matched: { signature: string; declarationLine: number }, why: string): void => {
            if (!overloadFilter || matched.declarationLine === overloadFilter.declarationLine) return;
            logger.info(`🎯 ${why} re-points the anchor: decl line ${overloadFilter.declarationLine} → ${matched.declarationLine}`);
            declarationLine = matched.declarationLine;
            const { minArgs, maxArgs } = prototypeArity(matched.signature);
            overloadFilter = {
                minArgs,
                maxArgs,
                declarationLine: matched.declarationLine,
                declarationFileNorm: overloadFilter.declarationFileNorm,
                declSignature: matched.signature,
                anchorVirtual: isVirtualPrototype(matched.signature)
            };
        };

        // #989: on an implementation header the anchor came from the member lookup, which picks
        // an overload by arity alone - the first declared of `Log(LONG a)` and `Log(*STRING s)`.
        // The header's own parameter list names its declaration, as Go to Definition matches it,
        // with the decl/impl comparison the scan applies to every declaration and header. A header
        // continued with `|` is read whole (#998).
        if (cursorOnImplementationHeader && candidateOverloads.length > 1 && overloadFilter) {
            const own = candidateOverloads.filter(c => this.overloadResolver.signaturesMatch(c.signature, logicalLineOf(document, position.line).trim()));
            if (own.length === 1) repointAnchor(own[0], '[#989] Implementation header signature');
        }

        // #249: cursor-side anchor enrichment. findClassMemberInfo anchors by ARITY
        // only, so for same-arity different-type overloads the FIRST-DECLARED overload
        // won regardless of the cursor call's argument types — and the type-aware
        // per-call-site filter then EXCLUDED every call site of the correct overload,
        // including the line FAR was invoked from (rename then rewrote the wrong
        // family and skipped the renamed occurrence). When the cursor is on a CALL
        // SITE of an overloaded member, classify its arguments with FAR's own sync
        // type index and re-point the anchor to the arg-type-matched overload.
        // Decl/impl-header cursors no-op naturally: the token after the name is
        // PROCEDURE/FUNCTION, not '(', so classifyArguments returns null.
        if (candidateOverloads.length > 1 && overloadFilter) {
            const cursorTokens = this.tokenCache.getTokens(document);
            const memberLower = memberName.toLowerCase();
            const callIdx = cursorTokens.findIndex(t =>
                t.line === position.line && !!t.value &&
                (t.value.toLowerCase() === memberLower ||
                 t.value.toLowerCase().endsWith('.' + memberLower)));
            if (callIdx >= 0) {
                const cursorVarIndex = this.scopeTypeIndex.buildFileVarTypeIndex(cursorTokens);
                const cursorGlobalScope = this.scopeTypeIndex.loadGlobalScopeForCursor(document);
                const cursorCtx: ClassifierContext = {
                    resolveSymbolType: (name, line) =>
                        this.scopeTypeIndex.lookupVarTypeAtLine(cursorVarIndex, cursorGlobalScope ?? null, line, name.toLowerCase())
                };
                const args = new CallSiteArgumentClassifier().classifyArguments(cursorTokens, callIdx, cursorCtx);
                if (args && args.length > 0) {
                    const result = new MethodOverloadResolver().findOverloadByArgClassifications(
                        args, candidateOverloads.map(c => c.signature));
                    if (!result.matchedAll && result.matchedIndex >= 0) {
                        repointAnchor(candidateOverloads[result.matchedIndex], '[#249] Cursor-call args');
                    }
                }
            }
        }

        // #315: one batched ASYNC freshness pass over all candidates up front —
        // the family walk + scan loop then prune via TTL-verified counts with no
        // per-file sync stat (measured 9.8s of serial statSync in one call).
        const verifyStart = Date.now();
        await ReferenceCountIndex.getInstance().verifyFilesFresh(filesToSearch);
        this.trace({ verify_ms: Date.now() - verifyStart });

        // Build class family (declaring class + all subclasses) so that SELF.Member
        // references in subclass method implementations are included.
        const familyStart = Date.now();
        // #994: a method that is not virtual is hidden by a subclass that redeclares it.
        const hidden = overloadFilter?.declSignature && !overloadFilter.anchorVirtual
            ? { member: memberName, signature: overloadFilter.declSignature }
            : undefined;
        if (className && !overloadFilter?.declSignature) {
            // No prototype read for the anchor: whether it is virtual is unknown, so no subclass is
            // taken for hiding it and the family stays whole.
            this.trace({ hiding_skipped: 'no_signature' });
        }
        const classFamily = className
            ? await this.buildClassFamily(className, filesToSearch, token, hidden)
            : undefined;
        this.trace({ family_size: classFamily?.size ?? 0, family_ms: Date.now() - familyStart });

        // Phase B+ Tier 6 — load global scope from PROGRAM file via FRG so the
        // matching loop can resolve receivers declared at PROGRAM level. Loaded
        // ONCE per match and shared across every file in `filesToSearch`. Empty
        // map when there's no resolvable PROGRAM file (e.g. cursor file IS the
        // PROGRAM, or FRG not built — module scope of cursor file then carries
        // anything the global lookup would have caught anyway).
        const globalScope = this.scopeTypeIndex.loadGlobalScopeForCursor(document) ?? undefined;

        // --- Scan files for member usages --------------------------------
        const locations: Location[] = [];

        // When we know the exact declaration location (resolved from INC/CLASS), inject it
        // directly rather than relying on the scanner — the scanner only matches Label tokens
        // inside CLASS bodies, which misses declarations in QUEUE/GROUP/RECORD structures.
        if (context.includeDeclaration && declarationFile && declarationLine >= 0) {
            const memberLen = memberName.length;
            // Find the actual column of the member name on that line
            const declTokens = this.getTokensForUri(declarationFile);
            const declToken = declTokens?.find(t =>
                t.line === declarationLine && t.value.toLowerCase() === memberName.toLowerCase());
            const col = declToken?.start ?? 0;
            locations.push(Location.create(declarationFile,
                Range.create(declarationLine, col, declarationLine, col + memberLen)));
        }

        // Dedup filesToSearch case-insensitively — multiple sources may contribute the same
        // file with different case (FRG-lowercased + project-scan original-case). Prefer the
        // first occurrence so cursor's-document URI wins when present.
        const filesToSearchDeduped: string[] = [];
        const seenLowerUris = new Set<string>();
        for (const f of filesToSearch) {
            const lower = f.toLowerCase();
            if (seenLowerUris.has(lower)) continue;
            seenLowerUris.add(lower);
            filesToSearchDeduped.push(f);
        }
        // #315: the index's per-file word counts are a safe pre-filter — a file
        // with zero occurrences of the member's name cannot contain a reference,
        // so skip it before any disk read / tokenize (unknown files never prune).
        const refIdx = ReferenceCountIndex.getInstance();
        const scanStart = Date.now();
        let scanCount = 0;
        let prunedCount = 0;
        let ycMember = 0;
        // #550 — the global scope a scanned file's receivers resolve against is that of
        // the SCANNED file's program, not the cursor's: from an accessory's bare MEMBER()
        // implementation the cursor has no program, and a generated module's call on an
        // object declared in ITS program never resolved. One load per program, memoised.
        const scopeByFile = new Map<string, Map<string, string> | undefined>();
        // #933 — the programs whose dates this request has checked: one stat each, not one per module.
        const programDatesChecked = new Set<string>();
        // #936 — how each scanned file was read: `sparse`, `open`, `cached`, or `full_<reason>`.
        const scanReads: Record<string, number> = {};
        for (const fileUri of filesToSearchDeduped) {
            if (await this.yieldIfNeeded(ycMember++, token)) return null;
            if (!refIdx.mayContain(fileUri, memberName)) { prunedCount++; continue; }
            scanCount++;
            const scopeKey = fileUri.toLowerCase();
            let scanScope = scopeByFile.get(scopeKey);
            if (!scopeByFile.has(scopeKey)) {
                scanScope = this.scopeTypeIndex.loadGlobalScopeForFileUri(fileUri, programDatesChecked) ?? globalScope;
                scopeByFile.set(scopeKey, scanScope);
            }
            const pendingChains: PendingChainHit[] = [];
            const hits = this.findMemberReferencesInFile(fileUri, memberName, className ?? undefined, classFamily, beforeDot ?? undefined, overloadFilter, context.includeDeclaration, document, candidateOverloads, scanScope, pendingChains, scanReads);
            locations.push(...hits);
            if (pendingChains.length > 0) {
                const kept = await this.keepChainHitsOfClassFamily(pendingChains, fileUri, document, memberName, className ?? undefined, classFamily, token);
                if (kept === null) return null;
                locations.push(...kept);
            }
        }
        // #936: how the scanned files were read. scan_sparse + scan_open + scan_cached + scan_full
        // = scan_files; each scan_full_<reason> is a part of scan_full, the files read from disk
        // and tokenized whole.
        const sparseReads = scanReads.sparse ?? 0, openReads = scanReads.open ?? 0, cachedReads = scanReads.cached ?? 0;
        const fullReads: Record<string, number> = {};
        for (const [how, count] of Object.entries(scanReads)) if (how.startsWith('full_')) fullReads[`scan_${how}`] = count;
        this.trace({
            scan_files: scanCount, scan_pruned: prunedCount, scan_ms: Date.now() - scanStart, index_built: String(refIdx.isBuilt),
            scan_sparse: sparseReads, scan_open: openReads, scan_cached: cachedReads,
            scan_full: scanCount - sparseReads - openReads - cachedReads, ...fullReads,
        });

        // Optionally strip the declaration itself
        if (!context.includeDeclaration && declarationFile && declarationLine >= 0) {
            const normDecl = declarationFile.toLowerCase();
            return locations.filter(loc =>
                !(loc.uri.toLowerCase() === normDecl && loc.range.start.line === declarationLine)
            );
        }

        logger.info(`✅ Found ${locations.length} member reference(s) to "${memberName}"`);
        // Deduplicate by uri+line+column. Canonicalize the uri (decode + lowercase) so
        // the same file in different case OR encoding shapes — FRG-derived (encoded) vs
        // project-scan-derived (un-encoded file:///f:/…) — collapses (#196). A prior
        // version lowercased but did NOT decode, so f%3a ≠ f: still slipped through.
        // The column keeps two genuine same-line references distinct (#253) — line-only
        // keying made rename edit just one occurrence per line (broken compile).
        const seen = new Set<string>();
        const deduped = locations.filter(loc => {
            const key = canonicalLocationKey(loc.uri, loc.range.start.line, loc.range.start.character);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
        return deduped.length > 0 ? deduped : null;
    }

    /**
     * Tier 2: resolve `variableName.memberName` by looking up the variable's declared type.
     * e.g. `mgr &ViewManager` → type=ViewManager → find `memberName` in ViewManager.
     *
     * 0c289e16 Phase B — REWIRED to consume the substrate from `10ea5a80` + `9142af9f`.
     * Pre-rewire, this used `symbolFinder.findSymbol` + `extractClassName` and returned
     * null for procedure-local class instances (the Mark-reported caller-cursor null
     * symptom for FAR + F2-rename). Post-rewire, it walks `lookupVarTypeAtLine`'s full
     * 7-tier resolution chain (routine-local → params → proc-local → SELF.field →
     * module → global) — single substrate serving BOTH cursor sides:
     *   - cursor-on-decl path (provideMemberReferences matching loop) — wired by 10ea5a80
     *   - cursor-on-call-site path (this entry point)                  — wired by this commit
     * Eliminates the silent-asymmetry where F2 from a class-method decl found global-receiver
     * callers but F2 from the call site returned null.
     */
    private async resolveViaVariableType(
        variableName: string,
        memberName: string,
        document: TextDocument,
        position: { line: number; character: number },
        callArgCount?: number
    ): Promise<ChainedMemberInfo | null> {
        // Must be a plain identifier (no dots), not SELF/PARENT
        if (variableName.includes('.') || /^(self|parent)$/i.test(variableName)) return null;

        const tokens = this.tokenCache.getTokens(document);
        const fileVarIndex = this.scopeTypeIndex.buildFileVarTypeIndex(tokens);
        const globalScope = this.scopeTypeIndex.loadGlobalScopeForCursor(document);
        const rawType = this.scopeTypeIndex.lookupVarTypeAtLine(
            fileVarIndex, globalScope, position.line, variableName.toLowerCase());
        if (!rawType) return null;

        const typeName = extractClassName(rawType);
        if (!typeName) return null;

        logger.info(`Tier2: "${variableName}" has type "${typeName}", looking up member "${memberName}"`);
        // #637 — the shared lookup (CLASS, GROUP or QUEUE; per-project copy, #571), which
        // replaces ClassMemberResolver.findMemberInNamedStructure.
        const info = await this.memberLocator.findMemberInClass(typeName, memberName, document, callArgCount);
        if (info) return info;

        // 0c289e16 Phase B fallback — when StructureDeclarationIndexer can't find the
        // class (no SolutionManager-loaded project, or class is in-memory only and not
        // yet on disk), scan the cursor's own document tokens directly. Production paths
        // hit this only when the class is local to the cursor's file — same scenario the
        // 10ea5a80 `getLocalClassSearchFiles` widening covers from the other direction.
        return this.findMemberInDocumentTokens(memberName, typeName, document, tokens);
    }

    /**
     * In-document fallback for `resolveViaVariableType` when the
     * `StructureDeclarationIndexer` lookup misses (test fixtures without
     * SolutionManager, or classes declared in the cursor's own file before
     * the project index has rebuilt). Scans the cursor's tokens first; if
     * the class isn't there, walks the FRG MEMBER edge to the PROGRAM file
     * and tries its tokens (cross-file case — cursor in MEMBER calling a
     * class declared at PROGRAM scope).
     */
    private findMemberInDocumentTokens(
        memberName: string,
        typeName: string,
        document: TextDocument,
        tokens: Token[]
    ): ChainedMemberInfo | null {
        // Try cursor's own document first.
        const local = this.scanTokensForClassMember(memberName, typeName, document.uri, tokens);
        if (local) return local;

        // Try the PROGRAM file (cross-file: cursor in MEMBER, class declared in PROGRAM).
        const graph = FileRelationshipGraph.getInstance();
        if (graph.isBuilt) {
            const docFsPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, ''))
                .replace(/\//g, '\\');
            // #893: through a MEMBER shim too, as every module → PROGRAM lookup here does.
            const programFsPath = graph.getModuleProgram(docFsPath);
            if (programFsPath) {
                const programUri = 'file:///' + programFsPath.replace(/\\/g, '/');
                const programTokens = this.getTokensForUri(programUri);
                if (programTokens && programTokens.length > 0) {
                    return this.scanTokensForClassMember(memberName, typeName, programUri, programTokens);
                }
            }
        }
        return null;
    }

    /**
     * Helper for `findMemberInDocumentTokens` — scan a single token stream for the
     * named CLASS structure and return a synthesized `ChainedMemberInfo` for the
     * matching member declaration. Returns null when the class or member isn't
     * present in those tokens. `info.file` is URI form (file:///) — `Location.create`
     * downstream consumes URIs; the overloadFilter setup's in-memory-text check
     * tolerates URI-form via the TokenCache fallback added for `671d7cd8`.
     */
    private scanTokensForClassMember(
        memberName: string,
        typeName: string,
        fileUri: string,
        tokens: Token[]
    ): ChainedMemberInfo | null {
        const typeNameLower = typeName.toLowerCase();
        const memberLower = memberName.toLowerCase();

        const classToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Class &&
            t.label?.toLowerCase() === typeNameLower &&
            t.finishesAt !== undefined && t.finishesAt > t.line);
        if (!classToken) return null;

        const methodToken = tokens.find(t =>
            t.subType === TokenType.MethodDeclaration &&
            t.label?.toLowerCase() === memberLower &&
            t.line > classToken.line &&
            t.line < (classToken.finishesAt ?? Infinity));
        if (!methodToken) return null;

        return {
            type: 'method',
            className: typeName,
            line: methodToken.line,
            file: fileUri
        };
    }

    /**
     * Files to search for member references.
     * Always includes: the current document, the declaration file (INC), and all project CLW files.
     * Also adds any MODULE('file.clw') referenced by the enclosing CLASS declaration.
     * Class members (SELF.Order) can be used in any implementation file in the project.
     */

    /**
     * P2b track-(b) — gather all overload declarations for `className.memberName`
     * from the file containing the class declaration. Used by the matching loop
     * to type-discriminate call sites against the cursor's decl line.
     * Public for #992: Rename's override check picks the parent's overload by signature.
     */
    public gatherClassMemberOverloads(
        className: string,
        memberName: string,
        declFile: string,
        document: TextDocument
    ): Array<{ signature: string; declarationLine: number }> {
        const result: Array<{ signature: string; declarationLine: number }> = [];

        // declFile may arrive as FS-path (legacy) or URI form (synthesized info from
        // findMemberInDocumentTokens). Normalize once.
        const hasUriPrefix = /^file:\/\/\//i.test(declFile);
        const declFsPath = hasUriPrefix
            ? decodeURIComponent(declFile.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\')
            : declFile;
        const declUri = hasUriPrefix
            ? declFile
            : 'file:///' + declFile.replace(/\\/g, '/');
        const declFsNorm = declFsPath.replace(/\\/g, '/').toLowerCase();
        const docFsNorm = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, ''))
            .replace(/\//g, '\\').replace(/\\/g, '/').toLowerCase();

        // #998: each declaration read whole (logicalLine), so a prototype continued with `|` gives
        // its full signature, as every other signature comparison here reads it.
        let lookupTokens: Token[] | null = null;
        let getLineText: (line: number) => string;
        if (declFsNorm === docFsNorm) {
            lookupTokens = this.tokenCache.getTokens(document);
            const docLines = document.getText().split(/\r?\n/);
            getLineText = (line) => logicalLine(docLines, line);
        } else {
            lookupTokens = this.getTokensForUri(declUri);
            // Try TokenCache for in-memory documents first; fall back to disk for production-loaded files.
            const declText = this.tokenCache.getDocumentTextByUriCaseInsensitive(declUri) ?? this.readFileTextForUri(declUri);
            const declLines = declText === null ? [] : declText.split(/\r?\n/);
            getLineText = (line) => logicalLine(declLines, line);
        }
        if (!lookupTokens || lookupTokens.length === 0) return result;

        const classNameLower = className.toLowerCase();
        const memberLower = memberName.toLowerCase();

        for (const t of lookupTokens) {
            if (t.type === TokenType.Structure && t.subType === TokenType.Class &&
                t.label?.toLowerCase() === classNameLower && t.children) {
                for (const child of t.children) {
                    if (child.subType === TokenType.MethodDeclaration &&
                        child.label?.toLowerCase() === memberLower) {
                        const sig = getLineText(child.line).trim();
                        if (sig && ProcedureUtils.containsProcedureKeyword(sig)) { // #247: PROCEDURE ≡ FUNCTION
                            result.push({ signature: sig, declarationLine: child.line });
                        }
                    }
                }
            }
        }
        return result;
    }

    private getLocalClassSearchFiles(document: TextDocument): string[] {
        const files = new Set<string>([document.uri]);
        const docFsPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');

        const graph = FileRelationshipGraph.getInstance();
        this.trace({
            frg_built: String(graph.isBuilt),
            frg_program_of_doc: graph.isBuilt ? path.basename(graph.getModuleProgram(docFsPath) ?? '') : '',
            frg_member_edges_of_doc: graph.isBuilt ? graph.getMemberFiles(docFsPath).length : -1,
        });
        if (graph.isBuilt) {
            // (1) MEMBER siblings: files sharing the same PROGRAM('main') parent.
            // Include the PROGRAM file itself — its global CODE can hold callers.
            // #893: a module headed by an INCLUDEd shim reaches its PROGRAM through the shim.
            const programFile = graph.getModuleProgram(docFsPath);
            if (programFile) {
                files.add('file:///' + programFile);
                for (const memberFsPath of graph.getMemberFiles(programFile)) {
                    files.add('file:///' + memberFsPath);
                }
            }
            // (1b) #315: the cursor document may BE the program file (class
            // declared global in the app CLW — the GPF Reporter shape). Its
            // MEMBER files are the family; without this the widening came up
            // empty and the fallback below scanned EVERY project in the
            // solution (3,016 files on Mark's VM — "finding references" that
            // never finished).
            for (const memberFsPath of graph.getMemberFiles(docFsPath)) {
                files.add('file:///' + memberFsPath);
            }
            // (2) Reverse-includes: anyone explicitly INCLUDEing the cursor's file.
            const visited = new Set<string>();
            const queue: string[] = [docFsPath];
            while (queue.length > 0) {
                const current = queue.shift()!;
                const norm = current.toLowerCase().replace(/\\/g, '/');
                if (visited.has(norm)) continue;
                visited.add(norm);
                for (const edge of graph.getReverseIncludes(current)) {
                    files.add('file:///' + edge.fromFile);
                    queue.push(edge.fromFile);
                }
            }
            if (files.size > 1) {
                logger.info(`[FRG] getLocalClassSearchFiles: widened to ${files.size} file(s) via MEMBER siblings + reverse includes`);
                this.trace({ files_source: 'frg-family' });
                return Array.from(files);
            }
            // (3) #315: exact-path lookups found nothing — the MEMBER edges may
            // have resolved to a DIFFERENT copy of this program file (FRG's
            // resolveFile answers in solution-project order, and redirection can
            // place another copy ahead of the one the editor opened). Same
            // basename = same logical app: use those edges' members + targets.
            const byBasename = graph.getMemberEdgesByProgramBasename(docFsPath);
            this.trace({ frg_member_edges_by_basename: byBasename.length });
            if (byBasename.length) {
                for (const e of byBasename) {
                    files.add('file:///' + e.fromFile);
                    files.add('file:///' + e.toFile); // the winning copy — its global CODE can hold callers
                    // #893: an edge from a MEMBER shim; the modules are the files that INCLUDE it
                    // (one hop, as getMemberFiles).
                    for (const includer of graph.getIncludingFiles(e.fromFile)) {
                        files.add('file:///' + includer);
                    }
                }
                logger.info(`[FRG] getLocalClassSearchFiles: widened to ${files.size} file(s) via basename-matched MEMBER edges`);
                this.trace({ files_source: 'frg-family-basename' });
                return Array.from(files);
            }
            // FRG built but yielded nothing useful — fall through to project scan.
        }

        // Graph not ready or returned no widening — fall back to project files.
        // #315 (review finding): a LOCAL class is invisible outside its own
        // program unit, so even the fallback must scope to the document's OWN
        // project (the pattern getMemberSearchFiles already uses). The old
        // all-projects union is what let template-generated same-named classes
        // (ThisGPF in 40 apps) cross-match. All-projects remains only as the
        // last resort when the owning project can't be determined.
        const solutionManager = SolutionManager.getInstance();
        const ownProject = solutionManager?.findProjectForFile?.(docFsPath); // #894: the full path, so a same-named file in another project is not taken
        const projects = ownProject ? [ownProject] : (solutionManager?.solution?.projects ?? []);
        for (const project of projects) {
            for (const sourceFile of project.sourceFiles) {
                const fullPath = path.isAbsolute(sourceFile.relativePath)
                    ? sourceFile.relativePath
                    : path.join(project.path, sourceFile.relativePath);
                files.add(`file:///${fullPath.replace(/\\/g, '/')}`);
            }
        }

        const result = Array.from(files);
        this.trace({ files_source: ownProject ? 'own-project-fallback' : 'project-fallback' });
        logger.info(`📂 [local-class] search files: ${result.length}${ownProject ? ` (project ${ownProject.name})` : ''}`);
        return result;
    }

    /**
     * #557 — every INCLUDE of the file named on the cursor's INCLUDE line, across the
     * solution: the answer to "which file pulls this into global scope?" that Find All
     * References on the type name cannot give (an INCLUDE line never mentions the type).
     * Direct includers come from the file graph's reverse INCLUDE edges; when an includer
     * is itself an include file, its includers follow, each hop listing the INCLUDE line
     * that names that hop's file, so the PROGRAM carrying it appears. Includes inside
     * conditional COMPILE / OMIT blocks are edges like any other. Null when the cursor is
     * not on an INCLUDE directive or its file name.
     */
    private provideIncludeReferences(document: TextDocument, position: { line: number; character: number }): Location[] | null {
        const tokens = this.tokenCache.getTokens(document);
        const directive = tokens.find(t => t.line === position.line && t.type === TokenType.Directive && t.value.toUpperCase() === 'INCLUDE');
        if (!directive) return null;
        const literal = tokens.find(t => t.line === position.line && t.type === TokenType.String && t.start > directive.start);
        if (!literal) return null;
        if (position.character < directive.start || position.character > literal.start + literal.value.length) return null;
        const target = literal.value.replace(/^'|'$/g, '');
        if (!target) return null;

        // The INCLUDE lines naming `target` in one file, found by a TEXT scan — a
        // tokenize per includer was 240s over ABBROWSE.INC's includers on app1.sln.
        const base = path.basename(target).toLowerCase();
        const includeLinesFor = (uri: string): Location[] => {
            const text = uri.toLowerCase() === document.uri.toLowerCase()
                ? document.getText()
                : this.tokenCache.getDocumentTextByUriCaseInsensitive(uri) ?? this.readFileTextForUri(uri);
            if (text === null) return [];
            const out: Location[] = [];
            const lines = text.split(/\r?\n/);
            for (let ln = 0; ln < lines.length; ln++) {
                const line = lines[ln];
                if (/^\s*!/.test(line)) continue;
                INCLUDE_LINE_RE.lastIndex = 0;
                let m: RegExpExecArray | null;
                while ((m = INCLUDE_LINE_RE.exec(line)) !== null) {
                    if (path.basename(m[1]).toLowerCase() !== base) continue;
                    const nameStart = m.index + m[0].length - m[1].length - 1; // inside the opening quote
                    out.push(Location.create(uri, Range.create(ln, nameStart, ln, nameStart + m[1].length)));
                }
            }
            return out;
        };

        const locations: Location[] = includeLinesFor(document.uri);
        const graph = FileRelationshipGraph.getInstance();
        if (graph.isBuilt) {
            // ONE hop — the files that include this file directly. Following includers of
            // includers turned an ABC header into the whole include graph (5,912 hits in
            // 2,403 files). To go up a level, run References on the includer's own INCLUDE line.
            const docFsPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const targetPath = graph.getForwardEdges(docFsPath)
                .find(e => e.type === 'INCLUDE' && path.basename(e.toFile).toLowerCase() === base)?.toFile;
            if (targetPath) {
                for (const includer of graph.getIncludingFiles(targetPath)) {
                    const uri = 'file:///' + includer.replace(/\\/g, '/');
                    if (uri.toLowerCase() !== document.uri.toLowerCase()) locations.push(...includeLinesFor(uri));
                }
            }
        }
        if (locations.length === 0) return null;
        const seenLoc = new Set<string>();
        return locations.filter(l => {
            const k = `${decodeURIComponent(l.uri).toLowerCase()}#${l.range.start.line}:${l.range.start.character}`;
            if (seenLoc.has(k)) return false;
            seenLoc.add(k);
            return true;
        });
    }

    private getMemberSearchFiles(
        document: TextDocument,
        declarationFile: string | null,
        classModuleFile?: string
    ): string[] {
        const files = new Set<string>();
        files.add(document.uri);
        if (declarationFile) {
            files.add(declarationFile);
        }

        // If the CLASS has a MODULE('xyz.clw') attribute, resolve and add that file.
        // classModuleFile may be either a raw filename ("ABUTIL.CLW") or an already-resolved URI.
        if (classModuleFile) {
            if (classModuleFile.startsWith('file:///')) {
                files.add(classModuleFile);
            } else {
                // Resolve relative to the declaration file first, then document, then redirection
                const context = declarationFile ?? document.uri;
                const resolved = this.resolveModuleFile(classModuleFile, context);
                if (resolved) files.add(resolved);
            }
        }

        // No-solution mode fallback: if we only have an INC declaration file and no explicit
        // CLASS MODULE('x.clw') hint, probe same-basename CLW via the canonical resolver.
        const solutionManager = SolutionManager.getInstance();
        if (!solutionManager?.solution && declarationFile) {
            const declPath = decodeURIComponent(declarationFile.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const inferredImpl = path.basename(declPath, path.extname(declPath)) + '.clw';
            const resolvedImpl = resolveFileInNoSolutionMode(inferredImpl, declarationFile);
            if (resolvedImpl) {
                files.add(`file:///${resolvedImpl.path.replace(/\\/g, '/')}`);
            }

            // Also widen to sibling .clw files in the active file's directory so no-solution
            // FAR can include cross-procedure callers in adjacent MEMBER modules.
            const sourcePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const sourceDir = path.dirname(sourcePath);
            try {
                for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
                    if (entry.isFile() && entry.name.toLowerCase().endsWith('.clw')) {
                        files.add(`file:///${path.join(sourceDir, entry.name).replace(/\\/g, '/')}`);
                    }
                }
            } catch {
                // best-effort widening only
            }
        }

        // Use the FileRelationshipGraph to narrow the search: find all files that
        // transitively include the class's declaration file (INC), rather than scanning
        // every project source file. This is a BFS over reverse INCLUDE edges.
        const graph = FileRelationshipGraph.getInstance();
        if (graph.isBuilt && declarationFile) {
            const fsPath = decodeURIComponent(declarationFile.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const visited = new Set<string>();
            const queue: string[] = [fsPath];

            while (queue.length > 0) {
                const current = queue.shift()!;
                const normCurrent = current.toLowerCase().replace(/\\/g, '/');
                if (visited.has(normCurrent)) continue;
                visited.add(normCurrent);

                const reverseEdges = graph.getReverseIncludes(current);
                for (const edge of reverseEdges) {
                    // edge.fromFile is already normalized (lowercase forward-slash, no file://)
                    const fromUri = 'file:///' + edge.fromFile;
                    files.add(fromUri);
                    queue.push(edge.fromFile);
                }
            }

            // #550 — a class instance declared at global level in a PROGRAM (or in an .inc
            // the PROGRAM includes) is visible in every MEMBER module of that program, so a
            // module can call its methods without including the class's .inc itself — the
            // reverse-include walk alone never reached those modules, and a call site was
            // found only when the cursor happened to be in it. Every file reached above
            // that is a PROGRAM contributes its MEMBER modules (getMemberFiles is empty for
            // anything else). Same rule as #524 for PROGRAM globals.
            for (const reached of visited) {
                for (const memberFsPath of graph.getMemberFiles(reached.replace(/\//g, '\\'))) {
                    files.add('file:///' + memberFsPath);
                }
            }

            if (files.size > 2) {
                logger.info(`[FRG] getMemberSearchFiles: narrowed to ${files.size} file(s) via reverse includes`);
                return Array.from(files);
            }
            // If graph gave us nothing useful (only document + declarationFile), fall through to full scan
        }

        // Graph not ready or returned no additional files — fall back to scanning all project files
        if (solutionManager?.solution?.projects?.length) {
            for (const project of solutionManager.solution.projects) {
                for (const sourceFile of project.sourceFiles) {
                    const fullPath = path.isAbsolute(sourceFile.relativePath) ? sourceFile.relativePath : path.join(project.path, sourceFile.relativePath);
                    const uri = `file:///${fullPath.replace(/\\/g, '/')}`;
                    files.add(uri);
                }
            }
        }

        const result = Array.from(files);
        logger.info(`📂 Search file list: ${result.map(f => f.split('/').pop()).join(', ')}`);
        return result;
    }

    /**
     * Resolve a MODULE('file.clw') filename to a file URI by searching:
     * 1. Same directory as the source INC file
     * 2. All project search paths via SolutionManager.findFileWithExtension
     */
    private resolveModuleFile(moduleFileName: string, sourceUri: string): string | null {
        try {
            const sourcePath = decodeURIComponent(sourceUri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
            const sourceDir = sourcePath.substring(0, sourcePath.lastIndexOf('\\'));

            // 1. Same directory as the INC
            const candidate = `${sourceDir}\\${moduleFileName}`;
            if (fs.existsSync(candidate)) {
                return `file:///${candidate.replace(/\\/g, '/')}`;
            }

            // 2. Search via project redirection paths
            const solutionManager = SolutionManager.getInstance();
            if (solutionManager?.solution?.projects?.length) {
                const ext = moduleFileName.substring(moduleFileName.lastIndexOf('.'));
                for (const project of solutionManager.solution.projects) {
                    const searchPaths = typeof project.getSearchPaths === 'function' ? project.getSearchPaths(ext) : [];
                    for (const searchPath of searchPaths) {
                        const candidate2 = `${searchPath}\\${moduleFileName}`;
                        if (fs.existsSync(candidate2)) {
                            return `file:///${candidate2.replace(/\\/g, '/')}`;
                        }
                    }
                }
            }

            // 3. No-solution mode canonical resolver (local dir + libsrc + .red)
            const noSolutionResolved = resolveFileInNoSolutionMode(moduleFileName, sourceUri);
            if (noSolutionResolved) {
                return `file:///${noSolutionResolved.path.replace(/\\/g, '/')}`;
            }
        } catch {
            // ignore resolution errors
        }
        return null;
    }

    /**
     * Walk INCLUDE('...') statements in the given CLW file (using redirection paths)
     * and return the URI of the first file that contains a CLASS declaration with
     * the given class name. Returns null if not found.
     */
    private async findClassDeclarationInIncludes(className: string, fromPath: string, visited: Set<string> = new Set(), token?: CancellationToken): Promise<string | null> {
        if (visited.has(fromPath.toLowerCase())) return null;
        visited.add(fromPath.toLowerCase());
        // #256 — cancellable + cooperative: early-out on a superseded request and
        // yield the event loop every FILES_PER_YIELD files so a deep/wide .inc
        // chain can't stall interactive requests (visited.size is the shared
        // monotone per-file counter across the recursion).
        if (await this.yieldIfNeeded(visited.size, token)) return null;

        const content = this.readIncludeWalkSource(fromPath);
        if (content === null) return null;

        const classLower = className.toLowerCase();
        const lines = content.split('\n');
        const solutionManager = SolutionManager.getInstance();
        const fromDir = fromPath.substring(0, fromPath.lastIndexOf('\\'));

        const compiled = compiledIncludeTest(fromPath, content); // #807
        for (const [lineIndex, line] of lines.entries()) {
            const includeMatch = line.match(/INCLUDE\s*\(\s*['"](.+?)['"]\s*\)/i);
            if (!includeMatch || !compiled.atLine(lineIndex)) continue;

            const includeFileName = includeMatch[1];

            // Resolve: same dir first, then redirection
            let resolvedPath: string | null = null;
            const candidate = `${fromDir}\\${includeFileName}`;
            if (fs.existsSync(candidate)) {
                resolvedPath = candidate;
            } else if (solutionManager?.solution?.projects?.length) {
                const ext = includeFileName.substring(includeFileName.lastIndexOf('.'));
                for (const project of solutionManager.solution.projects) {
                    for (const sp of (typeof project.getSearchPaths === 'function' ? project.getSearchPaths(ext) : [])) {
                        const c2 = `${sp}\\${includeFileName}`;
                        if (fs.existsSync(c2)) { resolvedPath = c2; break; }
                    }
                    if (resolvedPath) break;
                }
            }
            if (!resolvedPath) continue;

            const incUri = `file:///${resolvedPath.replace(/\\/g, '/')}`;

            // Check token cache for a CLASS with this label
            const incTokens = this.getTokensForUri(incUri);
            if (incTokens) {
                const found = incTokens.find(t =>
                    t.type === TokenType.Structure &&
                    t.subType === TokenType.Class &&
                    (t.label ?? '').toLowerCase() === classLower
                );
                if (found) return incUri;
            } else {
                // Not cached — scan the raw file for the class name
                try {
                    const incContent = readSourceText(resolvedPath);
                    const rx = new RegExp(`^\\s*${className}\\s+CLASS\\b`, 'im');
                    if (rx.test(incContent)) return incUri;
                } catch { /* ignore */ }
            }
        }
        return null;
    }

    /**
     * in that file and extract the raw MODULE('filename.clw') attribute string.
     * Returns the raw filename (e.g. "ABUTIL.CLW"), not a URI — caller resolves it.
     */
    private extractModuleFileFromClass(declarationFileUri: string, className: string): string | null {
        const tokens = this.getTokensForUri(declarationFileUri);
        if (!tokens) return null;

        const classLower = className.toLowerCase();
        for (const t of tokens) {
            if (t.type === TokenType.Structure && t.subType === TokenType.Class &&
                (t.label ?? '').toLowerCase() === classLower) {
                const fileContent = this.getFileContent(declarationFileUri);
                if (!fileContent) return null;
                const lines = fileContent.split('\n');
                const classLine = lines[t.line] ?? '';
                const moduleMatch = classLine.match(/MODULE\s*\(\s*['"](.+?)['"]\s*\)/i);
                return moduleMatch?.[1] ?? null;
            }
        }
        return null;
    }

    /** Read raw file content for a URI, using TokenCache file map or fs. */
    private getFileContent(fileUri: string): string | null {
        try {
            const path = decodeURIComponent(fileUri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
            return readSourceText(path);
        } catch {
            return null;
        }
    }

    /**
     * Given a declaring class name, return the full set of classes that should be
     * accepted when filtering SELF.Member references: the declaring class itself
     * plus every class that directly or indirectly inherits from it
     * (`ClassB CLASS(ClassA)` — `(` delimiter then a Variable naming the parent).
     *
     * #294 follow-up (110s block, symbol=ThisGPF._EncodeEmail): the original
     * inheritance walk cold-tokenized EVERY candidate file with no awaits.
     * #315 follow-up: even yielding, tokenizing thousands of candidates per lens
     * click ran for minutes on Mark's VM. A subclass declaration must textually
     * contain its parent's name, so the walk now expands a frontier: each round
     * tokenizes only not-yet-scanned files that mention (per the reference
     * index's word counts) at least one CURRENT family member, then closes over
     * the collected child→parent pairs. Transitive chains land in later rounds
     * (SubB CLASS(SubA) is picked up once SubA joins the family). When the index
     * isn't built, mayContain answers true and every file scans — the pre-#315
     * behavior. Yields between files and honors cancellation (returning the
     * partial family — the caller's own checkpointed loop bails right after).
     */
    /**
     * #320 — references for a ROUTINE label: the label (once) + every DO site
     * that RESOLVES to this routine. Every `DO <name>` occurrence in the file
     * is re-resolved through `TokenHelper.findScopedRoutineToken` at ITS line,
     * which buys procedure-locality and the Rule-4 method chain (#285) for
     * free: a same-named routine in another procedure resolves to its own
     * token and is excluded. Routines and all their DO sites live in one
     * source file by language rule, so no cross-file scan exists.
     */
    private provideRoutineReferences(
        word: string,
        routineToken: Token,
        structure: DocumentStructure,
        document: TextDocument,
        includeDeclaration: boolean
    ): Location[] {
        const locations: Location[] = [];
        if (includeDeclaration) {
            // The routine token IS the ROUTINE keyword — `value` is "ROUTINE", `label` is the
            // routine's name — so its own start and length describe the keyword, not the label.
            // Reported that way, the declaration highlights the word ROUTINE, and a second
            // extension contributing the label's range shows as a separate reference to the same
            // place. See TokenHelper.getRoutineLabelRange.
            locations.push(Location.create(document.uri, TokenHelper.getRoutineLabelRange(routineToken)));
        }

        const wordLower = word.toLowerCase();
        const doRe = /\bDO\s+([A-Za-z_][A-Za-z0-9_:]*)/gi;
        for (let ln = 0; ln < document.lineCount; ln++) {
            let text = document.getText({
                start: { line: ln, character: 0 },
                end: { line: ln, character: Number.MAX_VALUE }
            });
            // Blank out string literals (preserving columns), then ignore
            // matches at or beyond a line comment.
            text = text.replace(/'(?:[^']|'')*'/g, s => ' '.repeat(s.length));
            const bang = text.indexOf('!');
            doRe.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = doRe.exec(text)) !== null) {
                if (bang !== -1 && m.index >= bang) break;
                if (m[1].toLowerCase() !== wordLower) continue;
                if (TokenHelper.findScopedRoutineToken(structure, m[1], ln) !== routineToken) continue;
                const nameStart = m.index + m[0].length - m[1].length;
                locations.push(Location.create(document.uri, {
                    start: { line: ln, character: nameStart },
                    end: { line: ln, character: nameStart + m[1].length }
                }));
            }
        }
        return locations;
    }

    /**
     * References for a `?Name` field equate: every `?Name` in this file that resolves to the
     * same control, by the rule hover and F12 use (utils/FieldEquateResolver). Resolving each
     * hit at ITS line keeps a same-named control in another procedure's window out, and puts a
     * use inside a method of the procedure's local WindowManager class with that procedure.
     * A window's controls are visible only to the code of the procedure that declares it, which
     * is in the same file, so no cross-file scan exists.
     *
     * The declaration is the `?Name` in the control's `USE()`. Ranges cover the name without
     * the `?`: that is the word rename replaces.
     */
    private provideFieldEquateReferences(document: TextDocument, feqToken: Token, includeDeclaration: boolean): Location[] | null {
        const structure = this.tokenCache.getStructure(document);
        const controlsAt = (line: number): Token[] => {
            const target = resolveFieldEquate(structure, feqToken.value, line);
            return target ? controlsOf(target) : [];
        };
        const controlKeys = (line: number): Set<string> => new Set(controlsAt(line).map(c => `${c.line}:${c.start}`));
        const declared = controlsAt(feqToken.line);
        const wanted = new Set(declared.map(c => `${c.line}:${c.start}`));
        if (wanted.size === 0) return null;

        const nameLower = feqToken.value.toLowerCase();
        const locations: Location[] = [];
        // #455: an equate derived from USE(variable) has no `?Name` at its declaration. The
        // variable in the USE() declares it, so that is what is listed, whole.
        if (includeDeclaration) {
            for (const control of declared) {
                if (!structure.isDerivedFieldEquate(control)) continue;
                const span = structure.getControlDeclarationSpan(control);
                locations.push(Location.create(document.uri, Range.create(span.line, span.start, span.line, span.end)));
            }
        }
        for (const t of this.tokenCache.getTokens(document)) {
            if (t.type !== TokenType.FieldEquateLabel || t.value.toLowerCase() !== nameLower) continue;
            if (![...controlKeys(t.line)].some(k => wanted.has(k))) continue;
            if (!includeDeclaration) {
                const before = document.getText({ start: { line: t.line, character: 0 }, end: { line: t.line, character: t.start } });
                if (/\bUSE\s*\(\s*$/i.test(before)) continue;
            }
            locations.push(Location.create(document.uri, Range.create(t.line, t.start + 1, t.line, t.start + t.value.length)));
        }
        return locations.length > 0 ? locations : null;
    }

    /**
     * #321 — references for a GOTO statement label: the label (once) + every
     * GOTO site that RESOLVES to it. Each `GOTO <name>` occurrence is
     * re-resolved through `TokenHelper.findScopedStatementLabelToken` at ITS
     * line, which enforces GOTO's one-unit scope for free: a same-name label
     * in another procedure — or in a routine of the SAME procedure — resolves
     * to its own token and is excluded. GOTO cannot cross files by language
     * rule, so no cross-file scan exists.
     */
    private provideGotoLabelReferences(
        word: string,
        labelToken: Token,
        structure: DocumentStructure,
        tokens: Token[],
        document: TextDocument,
        includeDeclaration: boolean
    ): Location[] {
        const locations: Location[] = [];
        if (includeDeclaration) {
            locations.push(Location.create(document.uri, {
                start: { line: labelToken.line, character: labelToken.start },
                end: { line: labelToken.line, character: labelToken.start + labelToken.value.length }
            }));
        }

        const wordLower = word.toLowerCase();
        const gotoRe = /\bGOTO\s+([A-Za-z_][A-Za-z0-9_:]*)/gi;
        // #321 stretch: BREAK/CYCLE sites are the loop-label reference family —
        // when the label names a labelled LOOP/ACCEPT, its BREAK/CYCLE sites
        // re-resolve via the enclosing-loop rule (which excludes same-name
        // labels in other procedures by range alone) and join the set.
        const breakCycleRe = /\b(?:BREAK|CYCLE)\s+([A-Za-z_][A-Za-z0-9_:]*)/gi;
        for (let ln = 0; ln < document.lineCount; ln++) {
            let text = document.getText({
                start: { line: ln, character: 0 },
                end: { line: ln, character: Number.MAX_VALUE }
            });
            // Blank out string literals (preserving columns), then ignore
            // matches at or beyond a line comment.
            text = text.replace(/'(?:[^']|'')*'/g, s => ' '.repeat(s.length));
            const bang = text.indexOf('!');
            gotoRe.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = gotoRe.exec(text)) !== null) {
                if (bang !== -1 && m.index >= bang) break;
                if (m[1].toLowerCase() !== wordLower) continue;
                if (TokenHelper.findScopedStatementLabelToken(structure, tokens, m[1], ln) !== labelToken) continue;
                const nameStart = m.index + m[0].length - m[1].length;
                locations.push(Location.create(document.uri, {
                    start: { line: ln, character: nameStart },
                    end: { line: ln, character: nameStart + m[1].length }
                }));
            }
            breakCycleRe.lastIndex = 0;
            while ((m = breakCycleRe.exec(text)) !== null) {
                if (bang !== -1 && m.index >= bang) break;
                if (m[1].toLowerCase() !== wordLower) continue;
                if (TokenHelper.findEnclosingLoopLabelToken(tokens, m[1], ln) !== labelToken) continue;
                const nameStart = m.index + m[0].length - m[1].length;
                locations.push(Location.create(document.uri, {
                    start: { line: ln, character: nameStart },
                    end: { line: ln, character: nameStart + m[1].length }
                }));
            }
        }
        return locations;
    }

    /**
     * The declaring class and every subclass, transitively. #994: with `hidden` (the member and
     * the prototype of a method that is NOT virtual), a subclass that declares the member with
     * the same signature hides it - static binding: its calls, its SELF calls and those through
     * its own receivers run its method - so it leaves the family with its whole subtree. A class
     * label declared more than once (a module's many `ThisWindow`) leaves only when every
     * declaration of it hides the member. Every parent of each label is kept (a generated app's
     * ThisWindow derives from WindowManager in one procedure and from ReportManager in another):
     * a label joins the family when any of its parents is in it, leaves with a hidden subtree
     * only when all of them leave, and its parents serve the PARENT rule (familyParents).
     */
    private async buildClassFamily(
        declaringClass: string,
        fileUris: string[],
        token?: CancellationToken,
        hidden?: { member: string; signature: string }
    ): Promise<Set<string>> {
        const refIdx = ReferenceCountIndex.getInstance();
        const family = new Set<string>([declaringClass.toLowerCase()]);
        const pairs = new Map<string, Set<string>>(); // childLower → every parentLower read, accumulated
        // #994: per class label, how many declarations were read and how many redeclare the member.
        const declarations = new Map<string, number>();
        const hidingDeclarations = new Map<string, number>();
        const memberRe = hidden
            ? new RegExp(`^${hidden.member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(PROCEDURE|FUNCTION)\\b`, 'i')
            : undefined;
        const scanned = new Set<string>();
        let yc = 0;

        for (;;) {
            let scannedThisRound = false;
            for (const uri of fileUris) {
                if (scanned.has(uri)) continue;
                // #315 (review finding): yield BEFORE the mayContain probe — the
                // prune branch previously never yielded, so the sweep over 2,963
                // pruned candidates ran as ONE synchronous block (~10s, the
                // max_blocked_ms=4796 family in Mark's log).
                if (await this.yieldIfNeeded(yc++, token)) return family;
                let mentionsFamily = false;
                for (const name of family) {
                    if (refIdx.mayContain(uri, name)) { mentionsFamily = true; break; }
                }
                if (!mentionsFamily) continue;
                scanned.add(uri);
                scannedThisRound = true;
                // #550 — a text scan, not a tokenize: the family only needs `Label CLASS(Parent)`
                // lines, and a Clarion label always starts in column 1. Tokenizing every
                // candidate (108 generated modules mentioning the class on app1.sln) cost 12.7s
                // of a 13.7s search; reading them and matching one anchored regex does not.
                const text = this.tokenCache.getDocumentTextByUriCaseInsensitive(uri) ?? this.readFileTextForUri(uri);
                if (text === null) continue;
                CLASS_DERIVATION_RE.lastIndex = 0;
                let cm: RegExpExecArray | null;
                while ((cm = CLASS_DERIVATION_RE.exec(text)) !== null) {
                    const child = cm[1].toLowerCase();
                    const parents = pairs.get(child) ?? new Set<string>();
                    parents.add(cm[2].toLowerCase());
                    pairs.set(child, parents);
                    if (hidden && memberRe) {
                        declarations.set(child, (declarations.get(child) ?? 0) + 1);
                        if (this.classBodyDeclares(text, cm.index, memberRe, hidden.signature)) {
                            hidingDeclarations.set(child, (hidingDeclarations.get(child) ?? 0) + 1);
                        }
                    }
                }
            }

            // Close over everything collected so far.
            const sizeBefore = family.size;
            let changed = true;
            while (changed) {
                changed = false;
                for (const [child, parents] of pairs) {
                    if (!family.has(child) && [...parents].some(p => family.has(p))) {
                        family.add(child);
                        changed = true;
                    }
                }
            }

            // Done when nothing new was scanned, or scanning added no new names
            // (no new names → next round's mayContain answers can't change).
            if (!scannedThisRound || family.size === sizeBefore) break;
        }

        this.trace({ family_files_scanned: scanned.size, family_files_pruned: fileUris.length - scanned.size });

        // #994: the hiding classes and everything below them leave the family.
        if (hidden) {
            const declaringLower = declaringClass.toLowerCase();
            const hiders = [...hidingDeclarations.entries()]
                .filter(([name, n]) => name !== declaringLower && family.has(name) && n === declarations.get(name))
                .map(([name]) => name);
            if (hiders.length > 0) {
                const gone = new Set<string>(hiders);
                let grew = true;
                while (grew) {
                    grew = false;
                    for (const [child, parents] of pairs) {
                        if (gone.has(child) || child === declaringLower || !family.has(child)) continue;
                        // Below the hider through every parent it has in the family.
                        const inFamily = [...parents].filter(p => family.has(p));
                        if (inFamily.length > 0 && inFamily.every(p => gone.has(p))) {
                            gone.add(child);
                            grew = true;
                        }
                    }
                }
                for (const name of gone) family.delete(name);
                this.trace({ family_hiding_pruned: gone.size });
                logger.info(`🧬 #994 "${hidden.member}" is hidden by [${hiders.join(', ')}]: pruned [${[...gone].join(', ')}]`);
            }
        }
        this.familyParents.set(family, pairs);

        if (family.size > 1) {
            logger.info(`🧬 Class family for "${declaringClass}": [${Array.from(family).join(', ')}]`);
        }
        return family;
    }

    /**
     * #994 — whether the CLASS whose declaration starts at `classIndex` of `text` declares a
     * method `memberRe` names with a signature matching `signature`: its body's column-0
     * prototypes, each read whole (logicalLine, so one continued with `|` is compared entire),
     * up to the END (or `.`) that closes the class. A GROUP data member opens a structure whose
     * own END does not close the class, and a method named Queue, Group or Record opens none
     * (classBodyNesting, shared with MethodOverloadResolver).
     */
    private classBodyDeclares(text: string, classIndex: number, memberRe: RegExp, signature: string): boolean {
        const eol = text.indexOf('\n', classIndex);
        const header = TokenCache.codePart(text.slice(classIndex, eol < 0 ? text.length : eol).replace(/\r$/, '')).trim();
        if (/(\bEND|\.)$/i.test(header)) return false; // `Kid CLASS(Base) END`: an empty body
        const lines: string[] = [];
        let pos = eol < 0 ? text.length : eol + 1;
        while (lines.length < 1000 && pos < text.length) {
            const next = text.indexOf('\n', pos);
            lines.push(text.slice(pos, next < 0 ? text.length : next).replace(/\r$/, ''));
            pos = next < 0 ? text.length : next + 1;
        }
        let depth = 0;
        for (let k = 0; k < lines.length; k++) {
            if (k > 0 && ClarionTokenizer.endsWithContinuation(lines[k - 1])) continue; // read with the line it continues
            const nesting = classBodyNesting(TokenCache.codePart(lines[k]).trim());
            if (nesting === 'open') { depth++; continue; }
            if (nesting === 'close') {
                if (depth === 0) return false;
                depth--;
                continue;
            }
            if (depth > 0 || !memberRe.test(lines[k])) continue;
            if (this.overloadResolver.signaturesMatch(signature, logicalLine(lines, k))) return true;
        }
        return false;
    }

    /**
     * Returns true when the named CLASS is declared inside the current document's
     * token tree (i.e. it is a "local" class, not imported from an INC file).
     * Used to avoid scanning the entire solution for classes that can only be
     * referenced within the declaring file.
     */
    private isClassDeclaredInDocument(className: string, document: TextDocument): boolean {
        const tokens = this.tokenCache.getTokens(document);
        const nameLower = className.toLowerCase();
        return tokens.some(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Class &&
            (t.label ?? '').toLowerCase() === nameLower
        );
    }

    /**
     * True when the class's declaration in this document sits inside a
     * procedure's DATA section (between a procedure/method label and its CODE
     * marker) — procedure-local scope, unreferenceable from other files (#346).
     */
    private isClassProcedureLocal(className: string, document: TextDocument): boolean {
        const tokens = this.tokenCache.getTokens(document);
        const nameLower = className.toLowerCase();
        const decl = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Class &&
            (t.label ?? '').toLowerCase() === nameLower);
        if (!decl) { return false; }
        return tokens.some(t =>
            TokenHelper.isProcedureOrFunction(t) &&
            t.line < decl.line &&
            (t.executionMarker?.line ?? t.finishesAt ?? -1) > decl.line);
    }

    /**
     * Counts call arguments from the token stream starting after a given token index.
     * Looks for '(' on the same line, then counts top-level commas until matching ')'.
     * Returns -1 if no parentheses found (property access, not a call).
     * Returns 0 if empty parens found.
     */
    private countCallArgsFromTokens(tokens: Token[], afterIndex: number): number {
        const callLine = tokens[afterIndex].line;
        let j = afterIndex + 1;
        while (j < tokens.length && tokens[j].line === callLine) {
            const t = tokens[j];
            if (t.type === TokenType.Delimiter && t.value === '(') {
                let depth = 1;
                let commas = 0;
                let hasContent = false;
                j++;
                while (j < tokens.length && depth > 0) {
                    const inner = tokens[j];
                    if (inner.type === TokenType.Delimiter) {
                        if (inner.value === '(') depth++;
                        else if (inner.value === ')') {
                            depth--;
                        } else if (inner.value === ',' && depth === 1) {
                            commas++;
                        }
                    } else if (inner.type !== TokenType.Comment) {
                        hasContent = true;
                    }
                    j++;
                }
                return (hasContent || commas > 0) ? commas + 1 : 0;
            }
            if (t.type !== TokenType.Comment) break;
            j++;
        }
        return -1;
    }

    /**
     * #846 — the references of a field a structure declares itself (a field of an inline GROUP in
     * a class body): its declaration, and every `receiver.Field` in `filesToSearch` whose receiver
     * resolves, as hover and Go to Definition resolve it (DottedAccessResolver), to that same
     * declaration. The class-member search matched `.Field` by the receiver's class, so it listed
     * the class's own same-named member and missed the field's own accesses.
     *
     * Every `.Field` on a line counts, the middle of a chain too (`SELF.Grp.Sub.Deep` for `Sub`),
     * and a subscript is no part of the receiver (`SELF.Arr[1].Hits`). Only a receiver ending in
     * the structure's own label can reach one of its fields, so others are not resolved. One
     * resolve per receiver per scope (procedure, method or routine). Null when nothing is found
     * or the search is cancelled.
     */
    private async findStructureFieldReferences(
        target: { file: string; line: number },
        memberName: string,
        filesToSearch: string[],
        cursorDocument: TextDocument,
        includeDeclaration: boolean,
        token?: CancellationToken
    ): Promise<Location[] | null> {
        const sameFile = (a: string, b: string): boolean =>
            toCanonicalUri(a).toLowerCase() === toCanonicalUri(b).toLowerCase();
        const memberLower = memberName.toLowerCase();
        const locations: Location[] = [];

        const declUri = toCanonicalUri(target.file);
        const declTokens = this.getTokensForUri(declUri) ?? [];
        // The structure that declares the field: the innermost GROUP / QUEUE / RECORD around it.
        const structureLabel = declTokens
            .filter(t => t.type === TokenType.Structure && ['GROUP', 'QUEUE', 'RECORD'].includes(t.value.toUpperCase()) &&
                t.line < target.line && t.finishesAt !== undefined && t.finishesAt > target.line)
            .sort((a, b) => b.line - a.line)[0]?.label?.toLowerCase();
        if (includeDeclaration) {
            const declToken = declTokens.find(t => t.line === target.line && t.value.toLowerCase() === memberLower);
            const col = declToken?.start ?? 0;
            locations.push(Location.create(declUri, Range.create(target.line, col, target.line, col + memberName.length)));
        }

        // #315: one batched freshness pass, as the member path does, so the prune below stats nothing.
        await ReferenceCountIndex.getInstance().verifyFilesFresh(filesToSearch);
        const refIdx = ReferenceCountIndex.getInstance();
        const escaped = memberName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const access = new RegExp(`\\.(${escaped})(?![\\w:])`, 'gi');
        const seenFiles = new Set<string>();
        let steps = 0;
        for (const fileUri of filesToSearch) {
            if (await this.yieldIfNeeded(steps++, token)) return null;
            if (seenFiles.has(fileUri.toLowerCase())) continue;
            seenFiles.add(fileUri.toLowerCase());
            if (!refIdx.mayContain(fileUri, memberName)) continue;

            const isCursorFile = sameFile(fileUri, cursorDocument.uri);
            const text = isCursorFile
                ? cursorDocument.getText()
                : this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
            if (text === null) continue;
            const doc = isCursorFile ? cursorDocument : this.tokenCache.closedFileDocument(fileUri, text);
            const lines = text.split(/\r?\n/);
            // #890: one tokenize per file. getStructure caches the tokens with the structure it
            // builds; asking the closed-file cache first tokenized the same text a second time.
            const structure = this.tokenCache.getStructure(doc);
            const tokens = this.tokenCache.getTokens(doc);
            const verdicts = new Map<string, boolean | undefined>();
            // #890: the file's tokens by line, built on its first match (was a scan of every token per match).
            let byLine: Map<number, Token[]> | undefined;
            const tokensOn = (line: number): Token[] => {
                if (!byLine) {
                    byLine = new Map();
                    for (const t of tokens) {
                        const row = byLine.get(t.line);
                        if (row) row.push(t); else byLine.set(t.line, [t]);
                    }
                }
                return byLine.get(line) ?? [];
            };

            for (let line = 0; line < lines.length; line++) {
                const lineText = lines[line];
                if (!lineText.toLowerCase().includes('.' + memberLower)) continue;
                access.lastIndex = 0;
                for (let m = access.exec(lineText); m; m = access.exec(lineText)) {
                    const memberStart = m.index + 1;
                    // Code only: the name sits in an access token, not a comment or a string.
                    const covering = tokensOn(line).find(t => t.start <= memberStart && memberStart < t.start + t.value.length);
                    if (!covering || covering.type === TokenType.Comment || covering.type === TokenType.String) continue;
                    const receiver = ReferencesProvider.fieldAccessReceiver(lines, line, m.index);
                    if (!receiver) continue;
                    const lastSegment = receiver.substring(receiver.lastIndexOf('.') + 1).toLowerCase();
                    if (structureLabel && lastSegment !== structureLabel) continue;

                    if (await this.yieldIfNeeded(steps++, token)) return null;
                    const keep = await this.fieldAccessVerdict(receiver, memberName, doc, structure, line, target, verdicts, true);
                    if (keep !== false) {
                        locations.push(Location.create(fileUri,
                            Range.create(line, memberStart, line, memberStart + memberName.length)));
                    }
                }
            }
        }
        return locations.length > 0 ? locations : null;
    }

    /**
     * #846 — the receiver of a `.Field` access whose dot is at `dotIndex` of line `line` (`SELF.Grp`
     * in `SELF.Grp.Field`), a subscript being no part of it (`SELF.Arr[1].Hits`). Undefined when
     * what precedes the dot is not a plain dotted name. #940: for a dot that opens a continuation
     * line, what precedes it is on the lines above.
     */
    private static fieldAccessReceiver(lines: string[], line: number, dotIndex: number): string | undefined {
        const receiver = ChainedPropertyResolver.extractChain(
            receiverTextBeforeDot(n => lines[n], line, dotIndex).replace(/\[[^\][]*\]/g, ''));
        return /^[A-Za-z_][\w:]*(\.[A-Za-z_][\w:]*)*$/.test(receiver) ? receiver : undefined;
    }

    /**
     * #846 — whether `receiver.memberName` on `line` of `doc` names the field declared at
     * `target`, as hover and Go to Definition resolve it (DottedAccessResolver): true, false
     * when it names another declaration, undefined when it does not resolve. With
     * `ownFieldOnly`, only a field the structure declares itself counts (#846). One resolve per
     * receiver per scope (procedure, method or routine), kept in `verdicts`; each caller decides
     * what an unresolved access means for it.
     */
    private async fieldAccessVerdict(
        receiver: string,
        memberName: string,
        doc: TextDocument,
        structure: DocumentStructure,
        line: number,
        target: { file: string; line: number },
        verdicts: Map<string, boolean | undefined>,
        ownFieldOnly = false
    ): Promise<boolean | undefined> {
        const scope = TokenHelper.getInnermostScopeAtLine(structure, line);
        const key = receiver.toLowerCase() + '@' + (scope ? scope.line : -1);
        if (verdicts.has(key)) return verdicts.get(key);
        let verdict: boolean | undefined;
        try {
            const r = await this.dottedAccess.resolve(receiver, memberName, doc, line, undefined);
            verdict = r
                ? (!ownFieldOnly || !!r.structureField) &&
                  r.member.line === target.line &&
                  toCanonicalUri(r.member.file).toLowerCase() === toCanonicalUri(target.file).toLowerCase()
                : undefined;
        } catch {
            verdict = undefined;
        }
        verdicts.set(key, verdict);
        return verdict;
    }

    /**
     * The search from a structure field's declaration matches `.Field` by name, behind any
     * receiver, so it listed `x.Field` of every structure with a field of that name. Drop an
     * access whose receiver resolves to another declaration; keep one that does not resolve,
     * as the other receiver checks here do (rename must not miss a use). Accesses without a
     * dot (`PRE:Field`, the declaration) are kept. Null when the search is cancelled.
     */
    private async keepFieldAccessesOfDeclaration(
        locations: Location[],
        memberName: string,
        target: { file: string; line: number },
        cursorDocument: TextDocument,
        token?: CancellationToken
    ): Promise<Location[] | null> {
        type FileContext = { doc: TextDocument; lines: string[]; structure: DocumentStructure; verdicts: Map<string, boolean | undefined> };
        const files = new Map<string, FileContext | null>();
        const kept: Location[] = [];
        let steps = 0;
        for (const loc of locations) {
            const fileKey = toCanonicalUri(loc.uri).toLowerCase();
            let ctx = files.get(fileKey);
            if (ctx === undefined) {
                const isCursorFile = fileKey === toCanonicalUri(cursorDocument.uri).toLowerCase();
                const text = isCursorFile
                    ? cursorDocument.getText()
                    : this.tokenCache.getDocumentText(loc.uri) ?? this.readFileTextForUri(loc.uri);
                if (text === null) {
                    ctx = null;
                } else {
                    const doc = isCursorFile ? cursorDocument : this.tokenCache.closedFileDocument(loc.uri, text);
                    // The structure kept here may outlive its closed-file entry: a search over
                    // more files than the closed-file cache holds evicts it, and the file is
                    // then tokenized afresh for whoever asks next. That is sound because the
                    // structure is asked by line, never matched against another token list.
                    ctx = { doc, lines: text.split(/\r?\n/), structure: this.tokenCache.getStructure(doc), verdicts: new Map() };
                }
                files.set(fileKey, ctx);
            }
            const line = loc.range.start.line;
            const dotIndex = loc.range.start.character - 1;
            const lineText = ctx?.lines[line] ?? '';
            const receiver = ctx && dotIndex >= 0 && lineText[dotIndex] === '.'
                ? ReferencesProvider.fieldAccessReceiver(ctx.lines, line, dotIndex)
                : undefined;
            if (!ctx || !receiver) {
                kept.push(loc);
                continue;
            }
            if (await this.yieldIfNeeded(steps++, token)) return null;
            const verdict = await this.fieldAccessVerdict(receiver, memberName, ctx.doc, ctx.structure, line, target, ctx.verdicts);
            if (verdict !== false) kept.push(loc);
        }
        return kept;
    }

    /**
     * The `SELF.Field.Member` hits of one scanned file (findMemberReferencesInFile's
     * pendingChains) whose receiver is of the target class family. The receiver is named the
     * way hover and F12 name it (DottedAccessResolver), so `SELF.Field` is the type `Field` is
     * declared with in SELF's class, wherever that class is declared. One resolve per receiver
     * per method: SELF is the same class throughout a method. A receiver that does not resolve
     * is kept, the bias of the other receiver checks here (rename must not miss a use), and so
     * is one whose resolve fails - except a `strict` hit (#955: a chain rooted in a variable or a
     * structure's label, matched by the member's name alone), which only a receiver of the
     * family keeps. Null when the search is cancelled.
     */
    private async keepChainHitsOfClassFamily(
        pending: PendingChainHit[],
        fileUri: string,
        cursorDocument: TextDocument,
        memberName: string,
        className: string | undefined,
        classFamily: Set<string> | undefined,
        token?: CancellationToken
    ): Promise<Location[] | null> {
        const classLower = className?.toLowerCase();
        const unchecked = () => pending.filter(p => !p.strict).map(p => p.location);
        if (!classLower) return unchecked();
        let doc: TextDocument | null = cursorDocument;
        if (cursorDocument.uri.toLowerCase() !== fileUri.toLowerCase()) {
            const text = this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
            doc = text === null ? null : this.tokenCache.closedFileDocument(fileUri, text);
        }
        if (!doc) return unchecked();

        const inFamily = (name: string | undefined): boolean => !!name &&
            (classFamily ? classFamily.has(name.toLowerCase()) : name.toLowerCase() === classLower);
        const methods = this.getTokensForUri(fileUri).filter(t =>
            t.subType === TokenType.MethodImplementation && t.finishesAt !== undefined);
        const verdicts = new Map<string, boolean>();
        const kept: Location[] = [];
        let resolves = 0;
        for (const p of pending) {
            const method = methods.find(t => p.line >= t.line && p.line <= t.finishesAt!);
            const key = p.receiver.toLowerCase() + '@' + (method ? method.line : -1) + (p.strict ? '!' : '');
            let keep = verdicts.get(key);
            if (keep === undefined) {
                if (await this.yieldIfNeeded(resolves++, token)) return null;
                try {
                    const r = await this.dottedAccess.resolve(p.receiver, memberName, doc, p.line, undefined);
                    // #846: a structure's own field (`SELF.Grp.Hits`, Grp an inline GROUP) is no
                    // class member, though the class whose body declares the GROUP owns it.
                    keep = r ? !r.structureField && (inFamily(r.receiverClass) || inFamily(r.member.className)) : !p.strict;
                } catch {
                    keep = !p.strict;
                }
                verdicts.set(key, keep);
            }
            if (keep) kept.push(p.location);
        }
        return kept;
    }

    /**
     * Find every occurrence of `memberName` used in dot-notation in a single file.
     * When `className` is provided, SELF.Member matches are restricted to method
     * implementations belonging to that class or any of its subclasses (`classFamily`).
     *
     * Token patterns covered:
     *   1. StructureField  "SELF.Order"       — penultimate is SELF/PARENT, filtered by enclosing method class
     *   2. StructureField  "SELF.Sort.Thumb"  — 3+ segments; filtered by chainPrefix when known
     *   3. StructureField  "Order.Something"  — first segment matches (chain continuation token)
     *   4. Variable        "Order"            — terminal access preceded by Delimiter '.' or StructureField
     *   4b. Variable / Function "Order"       — after StructurePrefix "Glo:Obj" (`Glo:Obj.Order`, no '.' token)
     *   5. Label (col 0)   "Order"            — declaration inside a CLASS body of the right class
     *
     * @param chainPrefix  The full expression before the final member (e.g. "SELF.Sort" for SELF.Sort.Thumb).
     *                     When provided, 3-level chain matches are restricted to this exact prefix,
     *                     preventing false positives from same-named members on different intermediate props.
     */
    private findMemberReferencesInFile(
        fileUri: string,
        memberName: string,
        className?: string,
        classFamily?: Set<string>,
        chainPrefix?: string,
        overloadFilter?: OverloadFilter,
        includeDeclaration: boolean = true,
        currentDocument?: TextDocument,
        candidateOverloads?: Array<{ signature: string; declarationLine: number }>,
        globalScope?: Map<string, string>,
        pendingChains?: PendingChainHit[],
        nameSearchReads?: Record<string, number>
    ): Location[] {
        // #936 — with `nameSearchReads` (the member search's scan of candidate files), a closed
        // file the cache does not hold may be read sparsely: this function reads the tokens on
        // the lines that hold the name, and of the rest the procedures, the classes and what the
        // variable-type index reads (labels and data sections), all of which a sparse read has.
        // How the file was read is counted there. Every other caller reads the file's tokens.
        let tokens: Token[];
        if (nameSearchReads) {
            const read = this.tokenCache.getTokensForNameSearch(fileUri, memberName);
            const how = read.read === 'full' ? `full_${read.reason ?? 'unknown'}` : read.read;
            nameSearchReads[how] = (nameSearchReads[how] ?? 0) + 1;
            tokens = read.tokens;
        } else {
            tokens = this.getTokensForUri(fileUri);
        }
        if (!tokens || tokens.length === 0) return [];

        // P2b track-(b) + Phase B+: file-level variable-type index covering Tiers 2-5.
        // Tier 6 (global) is loaded externally and passed as `globalScope`.
        const fileVarIndex = this.scopeTypeIndex.buildFileVarTypeIndex(tokens);
        const effectiveGlobalScope = globalScope ?? null;

        // P2b track-(b): classifier + resolver for type-aware overload filtering.
        // Only instantiated once per file; cheap stateless objects.
        const argClassifier = new CallSiteArgumentClassifier();
        const overloadResolver = new MethodOverloadResolver();
        const classifierCtx: ClassifierContext = {
            resolveSymbolType: (name, line) =>
                this.scopeTypeIndex.lookupVarTypeAtLine(fileVarIndex, effectiveGlobalScope, line, name.toLowerCase())
        };

        const memberLower = memberName.toLowerCase();
        const classLower = className?.toLowerCase();
        // Normalize chainPrefix: when it's just SELF/PARENT we don't use it for 3-level filtering
        const chainPrefixLower = chainPrefix && !/^(self|parent)$/i.test(chainPrefix)
            ? chainPrefix.toLowerCase()
            : undefined;
        const locations: Location[] = [];

        // Pre-build method scope map: for each MethodImplementation, record its class name
        // and line range so we can filter SELF.Member matches by class.
        // token.label = "ClassName.MethodName" for MethodImplementation tokens.
        type MethodScope = { classLower: string; startLine: number; endLine: number };
        const methodScopes: MethodScope[] = [];
        if (classLower) {
            for (const t of tokens) {
                if (t.subType === TokenType.MethodImplementation && t.label && t.finishesAt !== undefined) {
                    const dotIdx = t.label.indexOf('.');
                    const methodClass = dotIdx > 0 ? t.label.substring(0, dotIdx).toLowerCase() : '';
                    methodScopes.push({ classLower: methodClass, startLine: t.line, endLine: t.finishesAt });
                }
            }
        }

        const familyParents = classFamily ? this.familyParents.get(classFamily) : undefined;
        /**
         * Returns true if the given line falls inside a method implementation of the target class
         * family. `viaParent`: the access is `PARENT.x`, which runs the member of the method's
         * class's parent - a reference when that parent is in the family. #994: so it holds for
         * a hiding class's own `PARENT.x` (the hiding class itself is pruned from the family). On
         * a family nothing was pruned from it is the rule the PARENT branches apply: any subclass
         * method, not the declaring class's own.
         */
        const isInTargetClass = (line: number, viaParent = false): boolean => {
            if (!classLower) return true; // no class filter — accept all
            const scope = methodScopes.find(s => line >= s.startLine && line <= s.endLine);
            if (!scope) return false; // not inside any known method
            if (viaParent && classFamily && familyParents) {
                const parents = familyParents.get(scope.classLower);
                return !!parents && [...parents].some(p => classFamily.has(p));
            }
            // Accept if the method's class is the declaring class or any subclass
            return classFamily ? classFamily.has(scope.classLower) : scope.classLower === classLower;
        };

        // Read file lines once for overload-filtered MethodImplementation param checking.
        // Resolution order: (1) cursor's in-memory document if URIs match (case-insensitive);
        // (2) TokenCache for any other in-memory buffer at this URI (cross-file FAR with
        // open-but-unsaved files OR test-fixture files seeded via MultiFileFARFixture);
        // (3) disk read for production-loaded files. The TokenCache step (added 671d7cd8)
        // closes the silent-asymmetry where impl-discrimination skipped on cross-file scans
        // because disk-read failed for in-memory buffers.
        let fileLines: string[] | null = null;
        if (overloadFilter) {
            if (currentDocument && currentDocument.uri.toLowerCase() === fileUri.toLowerCase()) {
                fileLines = currentDocument.getText().split(/\r?\n/);
            }
            if (!fileLines) {
                const cachedText = this.tokenCache.getDocumentTextByUriCaseInsensitive(fileUri);
                if (cachedText) fileLines = cachedText.split(/\r?\n/);
            }
            if (!fileLines) {
                try {
                    const filePath = decodeURIComponent(fileUri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
                    fileLines = readSourceText(filePath).split(/\r?\n/);
                } catch { fileLines = null; }
            }
        }
        const fileUriNorm = fileUri.toLowerCase();

        /** Checks if a given arg count is compatible with the overload filter's range. */
        const isCompatibleArgCount = (argCount: number): boolean => {
            if (!overloadFilter) return true;
            if (argCount < 0) return true; // no parens = property access, always include
            return argCount >= overloadFilter.minArgs && argCount <= overloadFilter.maxArgs;
        };

        // P2b track-(b): type-aware call-site filter. Composes the existing arity check
        // with the call-site argument classifier + overload-by-args resolver. Skips the
        // type pick when there's only one candidate overload (nothing to disambiguate).
        // Match-all fallback (silent-failure-pushback bias per Mark pick (b)) means an
        // ambiguous call site is INCLUDED in results — false-positive over false-negative
        // for F2-rename safety.
        const isCompatibleCallSite = (callIdx: number): boolean => {
            const argCount = this.countCallArgsFromTokens(tokens, callIdx);
            if (!isCompatibleArgCount(argCount)) return false;
            if (!candidateOverloads || candidateOverloads.length <= 1) return true;
            if (argCount < 0) return true; // property access, no overload pick
            const args = argClassifier.classifyArguments(tokens, callIdx, classifierCtx);
            if (!args) return true;
            const result = overloadResolver.findOverloadByArgClassifications(
                args,
                candidateOverloads.map(c => c.signature)
            );
            if (result.matchedAll || result.matchedIndex < 0) return true; // conservative
            if (!overloadFilter) return true;
            return candidateOverloads[result.matchedIndex].declarationLine === overloadFilter.declarationLine;
        };

        /** Checks if a declaration line is the matched overload's declaration. */
        const isMatchedDeclaration = (line: number, fileNorm: string): boolean => {
            if (!overloadFilter) return true;
            return line === overloadFilter.declarationLine && fileNorm === overloadFilter.declarationFileNorm;
        };

        // Pre-build the set of lines that are MethodImplementation headers for the target class.
        // When !includeDeclaration, any token that lands on these lines is part of a declaration
        // and must be excluded — even if pattern-matched by another branch (e.g. StructureField).
        const implHeaderLines: Set<number> = !includeDeclaration && classLower
            ? new Set(tokens
                .filter(t => t.subType === TokenType.MethodImplementation && t.label &&
                             t.label.substring(0, t.label.lastIndexOf('.')).toLowerCase() === classLower)
                .map(t => t.line))
            : new Set<number>();

        // A SELF/PARENT-rooted chain ending in the member (`SELF.Field.Member`). Any class's `Field`
        // matches here, so the hit goes to pendingChains for the receiver's class check. #986: so
        // it does whatever the cursor's own receiver was, when the class is known: a cursor on
        // `SELF.Inner.Open(1)` or on the `Base.Open PROCEDURE` header compared every receiver
        // with its own text, `SELF.Inner` or `Base`, and a chain through another receiver of the
        // class, or any chain from the header, was dropped. With no class, the text decides.
        const typeChecksChains = !!classLower && !!pendingChains;
        const chainReceiverMayMatch = (receiverLower: string): boolean =>
            typeChecksChains || !chainPrefixLower || receiverLower === chainPrefixLower;
        const addChainHit = (location: Location, receiver: string): void => {
            if (pendingChains && (typeChecksChains || !chainPrefixLower)) {
                pendingChains.push({ location, receiver, line: location.range.start.line });
            } else {
                locations.push(location);
            }
        };

        /**
         * P2b track-(b) + #269: `receiver.Member` with a variable as receiver - the receiver's
         * declared type, resolved via the tier index at any tier (routine-local, parameter,
         * procedure-local, module, global), is in the class family. Pre-#269 the cursor-on-call-site
         * path matched receivers TEXTUALLY against the cursor's chainPrefix name: a routine-shadowed
         * same-name receiver of a DIFFERENT class leaked in (rename rewrote the wrong class's
         * method) and a same-class receiver under another name (`minst.Check()`) was missed.
         * Conservative fallback: an UNRESOLVABLE receiver that matches the cursor's receiver name
         * stays included (rename safety - same bias as the ambiguous-call-site rule). With no
         * class context, the legacy textual receiver-name match (e.g. INIMgr.Init where
         * chainPrefix is the variable name and the class could not be resolved).
         */
        const isTargetVariableReceiver = (receiverLower: string, line: number): boolean => {
            if (classLower) {
                const varType = this.scopeTypeIndex.lookupVarTypeAtLine(
                    fileVarIndex, effectiveGlobalScope, line, receiverLower);
                // #315: an inline instance (`ThisGPF Class(Parent)`) declares an
                // anonymous class whose name IS the label — its methods are
                // implemented as Label.Method, so the receiver's own name is the
                // class name, not the raw type base 'class'.
                const varTypeBase = inlineInstanceAwareTypeBase(varType, receiverLower);
                const matchesFamily = varTypeBase !== undefined &&
                    (classFamily ? classFamily.has(varTypeBase) : varTypeBase === classLower);
                const unresolvedNameMatch = varType === undefined &&
                    !!chainPrefixLower && receiverLower === chainPrefixLower;
                return matchesFamily || unresolvedNameMatch;
            }
            return !!chainPrefixLower && receiverLower === chainPrefixLower;
        };

        // The text of a line of this file, read once and only when asked (a colon-named
        // receiver's dot is checked in the text: no token stands for it).
        let textLines: string[] | null | undefined;
        const lineTextOf = (line: number): string => {
            if (textLines === undefined) {
                textLines = fileLines
                    ?? (currentDocument && currentDocument.uri.toLowerCase() === fileUriNorm
                        ? currentDocument.getText().split(/\r?\n/) : null)
                    ?? this.tokenCache.getDocumentTextByUriCaseInsensitive(fileUri)?.split(/\r?\n/)
                    ?? null;
                if (!textLines) {
                    try {
                        const filePath = decodeURIComponent(fileUri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
                        textLines = readSourceText(filePath).split(/\r?\n/);
                    } catch { textLines = null; }
                }
            }
            return textLines?.[line] ?? '';
        };

        /**
         * #940 — what a member written at the start of a continuation line hangs off
         * (`SELF |` / `.Total`): the chain that ends the line above, read from its tokens. The
         * tokenizer marks such a member (afterContinuedDot), since no token stands for its dot.
         * A chain the tokenizer split is put together again as the one-line branches below do,
         * from tokens one character (the dot) apart, and a line above that is itself such a
         * member (`.Inner |`) is followed upwards. Undefined when the line above does not end in
         * a plain name: a subscript, a call's parenthesis.
         */
        const continuedReceiverOf = (index: number): string | undefined => {
            let j = index - 1;
            if (j < 0 || tokens[j].type !== TokenType.LineContinuation || tokens[j].line >= tokens[index].line) return undefined;
            while (j >= 0 && tokens[j].type === TokenType.LineContinuation) j--; // a line holding only `|`
            if (j < 0) return undefined;
            const last = tokens[j];
            let text: string;
            if (last.type === TokenType.StructurePrefix) text = resolvePrefixedName(tokens, j).name;
            else if (last.type === TokenType.StructureField || last.type === TokenType.Variable || /^(self|parent)$/i.test(last.value)) text = last.value;
            else return undefined;
            let first = j;
            while (first > 0) {
                const before = tokens[first - 1];
                if (before.type !== TokenType.StructureField || before.line !== tokens[first].line ||
                    before.start + before.value.length + 1 !== tokens[first].start) break;
                text = before.value + '.' + text;
                first--;
            }
            if (!tokens[first].afterContinuedDot) return text;
            const outer = continuedReceiverOf(first);
            return outer === undefined ? undefined : outer + '.' + text;
        };

        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token.type === TokenType.Comment || token.type === TokenType.String) continue;

            // #940 — a member at the start of a continuation line, after the dot. Its receiver is
            // on the line above; from there it is judged as the same access on one line is below.
            if (token.afterContinuedDot) {
                const segments = token.value.split('.');
                const isLast = segments[segments.length - 1].toLowerCase() === memberLower;
                if (!isLast && segments[0].toLowerCase() !== memberLower) continue;
                const outer = continuedReceiverOf(i);
                if (outer === undefined) continue;
                // `.Total`, `.Inner.Amount` (the member last) or `.Inner.Amount` (the member first).
                const receiver = isLast ? [outer, ...segments.slice(0, -1)].join('.') : outer;
                const receiverLower = receiver.toLowerCase();
                const start = isLast ? token.start + token.value.lastIndexOf('.') + 1 : token.start;
                const location = Location.create(fileUri, Range.create(token.line, start, token.line, start + memberName.length));
                if (!isCompatibleCallSite(i)) continue;
                if (receiverLower === 'self' || receiverLower === 'parent') {
                    if (!isInTargetClass(token.line, receiverLower === 'parent')) continue;
                    // PARENT.Member in the target class's own method is the parent's member.
                    if (receiverLower === 'parent' && classLower) {
                        const scope = methodScopes.find(s => token.line >= s.startLine && token.line <= s.endLine);
                        if (scope && scope.classLower === classLower) continue;
                    }
                    locations.push(location);
                } else if (/^(self|parent)\./.test(receiverLower)) {
                    if (chainReceiverMayMatch(receiverLower)) addChainHit(location, receiver);
                } else if (!receiver.includes('.') && (classLower || chainPrefixLower)) {
                    if (isTargetVariableReceiver(receiverLower, token.line)) locations.push(location);
                }
                continue;
            }

            if (token.type === TokenType.StructureField) {
                const parts = token.value.split('.');
                const lastSeg = parts[parts.length - 1].toLowerCase();

                if (lastSeg === memberLower) {
                    const penultimate = parts.length >= 2 ? parts[parts.length - 2].toLowerCase() : '';

                    if ((penultimate === 'self' || penultimate === 'parent') && isInTargetClass(token.line, penultimate === 'parent')) {
                        // PARENT.Member inside the TARGET class's own method calls the *parent's*
                        // implementation — that is NOT a reference to the target class's method.
                        // Only include PARENT.Member when we are inside a SUBCLASS method.
                        if (penultimate === 'parent' && classLower) {
                            const scope = methodScopes.find(s => token.line >= s.startLine && token.line <= s.endLine);
                            if (scope && scope.classLower === classLower) {
                                continue; // skip: calling grandparent, not target class
                            }
                        }
                        // 2-segment: SELF.Member — direct access, filter by enclosing method class
                        if (isCompatibleCallSite(i)) {
                            locations.push(Location.create(fileUri,
                                Range.create(token.line, token.start + token.value.lastIndexOf('.') + 1,
                                             token.line, token.start + token.value.length)));
                        }

                    } else if (parts.length >= 3 &&
                               (parts[0].toLowerCase() === 'self' || parts[0].toLowerCase() === 'parent') &&
                               penultimate !== memberLower) {
                        // 3+ segment all-in-one: SELF.X.Member (e.g. SELF.Sort.Thumb tokenized as one token)
                        const prefixOfToken = token.value.substring(0, token.value.lastIndexOf('.')).toLowerCase();
                        if (chainReceiverMayMatch(prefixOfToken)) {
                            if (isCompatibleCallSite(i)) {
                                addChainHit(Location.create(fileUri,
                                    Range.create(token.line, token.start + token.value.lastIndexOf('.') + 1,
                                                 token.line, token.start + token.value.length)),
                                    token.value.substring(0, token.value.lastIndexOf('.')));
                            }
                        }

                    } else if (parts[0].toLowerCase() !== 'self' && parts[0].toLowerCase() !== 'parent') {
                        // Split chain: tokenizer split "SELF.Sort.Resets.Init" into
                        // StructureField("SELF.Sort") + StructureField("Resets.Init").
                        // Check whether the preceding token on the same line is a SELF-rooted
                        // StructureField whose value + "." + this token's value reconstructs
                        // the expected chainPrefix + "." + memberName.
                        const prev = i > 0 ? tokens[i - 1] : null;
                        if (prev && prev.type === TokenType.StructureField &&
                            prev.line === token.line &&
                            /^(self|parent)\b/i.test(prev.value)) {
                            // Full chain = prev.value + "." + token.value
                            const fullChain = (prev.value + '.' + token.value).toLowerCase();
                            if (chainReceiverMayMatch(fullChain.substring(0, fullChain.lastIndexOf('.')))) {
                                if (isCompatibleCallSite(i)) {
                                    const receiver = prev.value + '.' + token.value;
                                    addChainHit(Location.create(fileUri,
                                        Range.create(token.line, token.start + token.value.lastIndexOf('.') + 1,
                                                     token.line, token.start + token.value.length)),
                                        receiver.substring(0, receiver.lastIndexOf('.')));
                                }
                            }
                        } else if (parts.length === 2 && (classLower || chainPrefixLower)) {
                            // var.member — the receiver is a variable of the target class family,
                            // for BOTH cursor sides (isTargetVariableReceiver). A colon chain in
                            // front of it belongs to the receiver: a prefix longer than the
                            // tokenizer's PREFIX:Field pattern (`CommonLib:Obj.Hits`), or a second
                            // colon (`reg:WIN:Obj.Hits`), arrives as `<link> ':'` + "Obj.Hits",
                            // and reading the receiver as `Obj` typed another variable.
                            const sep = tokens[i - 1];
                            const receiver = i >= 2 && sep.value === ':' && sep.line === token.line && sep.start + 1 === token.start
                                ? resolvePrefixedName(tokens, i - 2).name + ':' + parts[0]
                                : parts[0];
                            if (isTargetVariableReceiver(receiver.toLowerCase(), token.line)) {
                                if (!includeDeclaration && implHeaderLines.has(token.line)) continue; // impl header line
                                if (isCompatibleCallSite(i)) {
                                    locations.push(Location.create(fileUri,
                                        Range.create(token.line, token.start + token.value.lastIndexOf('.') + 1,
                                                     token.line, token.start + token.value.length)));
                                }
                            }
                        } else if (parts.length === 3 && !chainPrefixLower && classLower &&
                                   parts[0].toLowerCase() === 'self') {
                            // Phase B+ Tier 4: SELF.field.method receiver (cursor on class-body decl,
                            // call site is `SELF.someInst.Append(...)` from inside a method body).
                            // Look up the field via the enclosing class's data members.
                            const fieldKey = 'self.' + parts[1].toLowerCase();
                            const fieldType = this.scopeTypeIndex.lookupVarTypeAtLine(
                                fileVarIndex, effectiveGlobalScope, token.line, fieldKey);
                            if (fieldType) {
                                const fieldTypeBase = inlineInstanceAwareTypeBase(fieldType, parts[1].toLowerCase())!;
                                const matchesFamily = classFamily ? classFamily.has(fieldTypeBase) : fieldTypeBase === classLower;
                                if (matchesFamily) {
                                    if (!includeDeclaration && implHeaderLines.has(token.line)) continue;
                                    if (isCompatibleCallSite(i)) {
                                        locations.push(Location.create(fileUri,
                                            Range.create(token.line, token.start + token.value.lastIndexOf('.') + 1,
                                                         token.line, token.start + token.value.length)));
                                    }
                                }
                            }
                        }
                    }
                } else {
                    const firstDot = token.value.indexOf('.');
                    const firstSeg = token.value.substring(0, firstDot).toLowerCase();
                    if (firstSeg === memberLower && isInTargetClass(token.line)) {
                        const location = Location.create(fileUri,
                            Range.create(token.line, token.start,
                                         token.line, token.start + firstDot));
                        // #846 — the continuation of a chain the tokenizer split (`SELF.Grp` +
                        // `Sub.Deep`): the member hangs off that chain, which may be an inline
                        // GROUP's field rather than the class's, so its receiver is checked.
                        const prev = i > 0 ? tokens[i - 1] : null;
                        if (prev && prev.type === TokenType.StructureField && prev.line === token.line &&
                            prev.start + prev.value.length + 1 === token.start) {
                            addChainHit(location, prev.value);
                        } else {
                            locations.push(location);
                        }
                    }
                }
                continue;
            }

            // A colon-named variable as receiver (`Glo:Obj.Hits`, `Loc:Obj.Bump()`) tokenizes as
            // StructurePrefix("Glo:Obj") + Variable / Function("Hits"), with no token for the dot
            // between them, so neither the StructureField branch above nor the explicit-dot one
            // below saw it: such an access was never a reference, from any start point. Its
            // receiver is the variable, read as `Obj.Hits`'s is, with the whole colon chain
            // (`Glo:A:B:Obj` arrives as several tokens, see PrefixChain).
            if ((token.type === TokenType.Variable || token.type === TokenType.Function) &&
                token.value.toLowerCase() === memberLower) {
                const prev = i > 0 ? tokens[i - 1] : null;
                if (prev && prev.type === TokenType.StructurePrefix && prev.line === token.line &&
                    prev.start + prev.value.length + 1 === token.start &&
                    lineTextOf(token.line).charAt(token.start - 1) === '.') {
                    const receiver = resolvePrefixedName(tokens, i - 1).name;
                    if (isTargetVariableReceiver(receiver.toLowerCase(), token.line) &&
                        (includeDeclaration || !implHeaderLines.has(token.line)) &&
                        isCompatibleCallSite(i)) {
                        locations.push(Location.create(fileUri,
                            Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                    }
                    continue;
                }
            }

            // #955 — a chain rooted in a variable or a structure's label (`Rec.Item.Total`,
            // `Rec.Item.Apply()`) tokenizes as StructureField("Rec.Item") + Variable / Function,
            // with no token for the dot between them. The branches here read only a SELF / PARENT
            // root in that shape, so such an access was no reference from any start point. Its
            // receiver is checked through the resolver hover and Go to Definition use, never by
            // its text, and strictly: a receiver that does not resolve (a FILE's field without
            // its RECORD, a record of a dictionary) drops the hit, or Rename would edit it.
            if ((token.type === TokenType.Variable || token.type === TokenType.Function) &&
                token.value.toLowerCase() === memberLower && classLower && pendingChains) {
                const prev = i > 0 ? tokens[i - 1] : null;
                if (prev && prev.type === TokenType.StructureField && prev.line === token.line &&
                    prev.start + prev.value.length + 1 === token.start &&
                    !/^(self|parent)\./i.test(prev.value)) {
                    if (isCompatibleCallSite(i)) {
                        pendingChains.push({
                            location: Location.create(fileUri, Range.create(token.line, token.start, token.line, token.start + token.value.length)),
                            receiver: prev.value,
                            line: token.line,
                            strict: true,
                        });
                    }
                    continue;
                }
            }

            // Phase B+ Tier 4 — SELF.field.method receiver tokenizes as
            // StructureField("SELF.X") + Function("Method"). Look up X via the enclosing
            // class's data members and confirm type matches family.
            // #986: a field the scanned file does not declare (the class is declared in an
            // include file), a longer chain (`SELF.A.B.Method()`), and a cursor with a receiver
            // of its own (on a call, or on the implementation header) skipped this, and the
            // call was no reference. Those go to the receiver's class check (addChainHit).
            if ((token.type === TokenType.Function || token.type === TokenType.Variable) &&
                token.value.toLowerCase() === memberLower && classLower) {
                const prev = i > 0 ? tokens[i - 1] : null;
                if (prev && prev.type === TokenType.StructureField && prev.line === token.line) {
                    const prevParts = prev.value.split('.');
                    if (!chainPrefixLower && prevParts.length === 2 && prevParts[0].toLowerCase() === 'self') {
                        const fieldKey = 'self.' + prevParts[1].toLowerCase();
                        const fieldType = this.scopeTypeIndex.lookupVarTypeAtLine(
                            fileVarIndex, effectiveGlobalScope, token.line, fieldKey);
                        if (fieldType) {
                            const fieldTypeBase = inlineInstanceAwareTypeBase(fieldType, prevParts[1].toLowerCase())!;
                            const matchesFamily = classFamily ? classFamily.has(fieldTypeBase) : fieldTypeBase === classLower;
                            if (matchesFamily) {
                                if (!includeDeclaration && implHeaderLines.has(token.line)) continue;
                                if (isCompatibleCallSite(i)) {
                                    locations.push(Location.create(fileUri,
                                        Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                                    continue;
                                }
                            }
                        }
                    }
                    if (token.type === TokenType.Function && typeChecksChains &&
                        prev.start + prev.value.length + 1 === token.start &&
                        /^(self|parent)\./i.test(prev.value) &&
                        !prev.value.toLowerCase().endsWith('.' + memberLower)) {
                        if (isCompatibleCallSite(i)) {
                            addChainHit(Location.create(fileUri,
                                Range.create(token.line, token.start, token.line, token.start + token.value.length)),
                                prev.value);
                        }
                        continue;
                    }
                }
            }

            if (token.type === TokenType.Variable && token.value.toLowerCase() === memberLower) {
                const prev = tokens[i - 1];
                if (prev && prev.line === token.line) {
                    if (prev.type === TokenType.Delimiter && prev.value === '.') {
                        // Check for typed variable access first: INIMgr.Init
                        // where the token before the dot is the variable name matching chainPrefixLower.
                        if (chainPrefixLower && i >= 2) {
                            const beforeDotToken = tokens[i - 2];
                            if (beforeDotToken && beforeDotToken.line === token.line &&
                                beforeDotToken.value.toLowerCase() === chainPrefixLower) {
                                if (isCompatibleCallSite(i)) {
                                    locations.push(Location.create(fileUri,
                                        Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                                }
                            } else if (isInTargetClass(token.line, i >= 2 && /^parent$/i.test(tokens[i - 2].value))) {
                                const preDot = i >= 2 ? tokens[i - 2] : undefined;
                                if (preDot && /^parent$/i.test(preDot.value) && classLower) {
                                    // PARENT.Member: only include from subclass methods, not from
                                    // the declaring class itself (that would be a grandparent call).
                                    const scope = methodScopes.find(s => token.line >= s.startLine && token.line <= s.endLine);
                                    if (!scope || scope.classLower !== classLower) {
                                        if (isCompatibleCallSite(i)) {
                                            locations.push(Location.create(fileUri,
                                                Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                                        }
                                    }
                                } else if (isCompatibleCallSite(i)) {
                                    locations.push(Location.create(fileUri,
                                        Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                                }
                            }
                        } else if (isInTargetClass(token.line, i >= 2 && /^parent$/i.test(tokens[i - 2].value))) {
                            // Explicit dot: e.g. var.Thumb where var is resolved to the right class
                            const preDot = i >= 2 ? tokens[i - 2] : undefined;
                            if (preDot && /^parent$/i.test(preDot.value) && classLower) {
                                const scope = methodScopes.find(s => token.line >= s.startLine && token.line <= s.endLine);
                                if (!scope || scope.classLower !== classLower) {
                                    if (isCompatibleCallSite(i)) {
                                        locations.push(Location.create(fileUri,
                                            Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                                    }
                                }
                            } else if (isCompatibleCallSite(i)) {
                                locations.push(Location.create(fileUri,
                                    Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                            }
                        }
                    } else if (prev.type === TokenType.StructureField &&
                               prev.line === token.line &&
                               /^(self|parent)\b/i.test(prev.value) &&
                               !prev.value.toLowerCase().endsWith('.' + memberLower)) {
                        // Implicit dot: StructureField "SELF.Sort" immediately before Variable "Thumb"
                        // (tokenizer splits SELF.Sort.Thumb into StructureField + Variable).
                        // If we know the exact chain prefix, verify the StructureField value matches it.
                        if (chainReceiverMayMatch(prev.value.toLowerCase())) {
                            if (isCompatibleCallSite(i)) {
                                addChainHit(Location.create(fileUri,
                                    Range.create(token.line, token.start, token.line, token.start + token.value.length)),
                                    prev.value);
                            }
                        }
                    }
                }
                continue;
            }

            // Member declaration at column 0 — only inside the correct CLASS body
            if (token.type === TokenType.Label && token.start === 0 &&
                token.value.toLowerCase() === memberLower) {
                if (!includeDeclaration) continue; // skip CLASS body declarations when not wanted
                const enclosingStruct = tokens.slice(0, i).reverse().find(t =>
                    t.type === TokenType.Structure &&
                    t.finishesAt !== undefined &&
                    t.finishesAt >= token.line
                );
                if (enclosingStruct && enclosingStruct.subType === TokenType.Class) {
                    // When className is known, verify the label of the CLASS matches.
                    // #992: an override of a VIRTUAL anchor is a reference too, at every level of
                    // the family below it (valid code makes a same-signature prototype there VIRTUAL
                    // or DERIVED). Only by signature: the line/file fallback names the anchor alone.
                    const enclosingLower = (enclosingStruct.label ?? '').toLowerCase();
                    const isOverride = !!overloadFilter?.anchorVirtual && !!overloadFilter.declSignature &&
                        !!classFamily?.has(enclosingLower);
                    if (!classLower || enclosingLower === classLower || isOverride) {
                        // Type-aware overload distinction (fe254d6f Phase A B-extension):
                        // when the cursor's decl signature is known, only include this
                        // candidate decl when its signature matches via signaturesMatch.
                        // Falls back to line/file equality (existing isMatchedDeclaration
                        // semantics) when no signature is captured.
                        let isSigMatch = isMatchedDeclaration(token.line, fileUriNorm);
                        if (overloadFilter?.declSignature && fileLines) {
                            const candidateSig = logicalLine(fileLines, token.line).trim(); // #994: continued with `|`
                            isSigMatch = candidateSig.length > 0 &&
                                this.overloadResolver.signaturesMatch(overloadFilter.declSignature, candidateSig);
                        }
                        if (isSigMatch) {
                            locations.push(Location.create(fileUri,
                                Range.create(token.line, token.start, token.line, token.start + token.value.length)));
                        }
                    }
                }
            }

            // Procedure implementation: "ClassName.MethodName PROCEDURE" at col 0
            // The PROCEDURE token has subType=MethodImplementation and label="ClassName.MethodName".
            // The method name itself is the Variable token immediately before PROCEDURE on the same line.
            // Post-fe254d6f: only the matching-signature impl is included when overloadFilter
            // carries declSignature; falls back to arity-only filtering otherwise. Pre-fe254d6f
            // aggregated all overloads — that was the bug Mark reported for stringtheory.inc:415.
            if (token.subType === TokenType.MethodImplementation && token.label) {
                if (!includeDeclaration) continue; // skip implementation headers when not wanted
                const dotIdx = token.label.indexOf('.');
                if (dotIdx > 0) {
                    const implClass = token.label.substring(0, dotIdx).toLowerCase();
                    const implMethod = token.label.substring(dotIdx + 1).toLowerCase();
                    const inFamily = classFamily ? classFamily.has(implClass) : implClass === classLower;
                    if (implMethod === memberLower && (!classLower || inFamily)) {
                        // Filter by overload (fe254d6f Phase A B-extension): when the
                        // cursor's decl signature is known, prefer type-aware
                        // signaturesMatch; fall back to arity range when only minArgs/
                        // maxArgs are populated (e.g. dot-access path's pre-fe254d6f
                        // arity-only filter for non-procedure callers).
                        if (overloadFilter && fileLines) {
                            const implLineText = logicalLine(fileLines, token.line); // #994: continued with `|`
                            if (overloadFilter.declSignature) {
                                const candidateSig = implLineText.trim();
                                if (!candidateSig ||
                                    !this.overloadResolver.signaturesMatch(overloadFilter.declSignature, candidateSig)) {
                                    continue; // wrong overload (type-aware check)
                                }
                            } else {
                                const implParamCount = countParametersInDeclaration(implLineText);
                                if (implParamCount < overloadFilter.minArgs || implParamCount > overloadFilter.maxArgs) {
                                    continue; // wrong overload (arity-only check)
                                }
                            }
                        }
                        // The method-name token is the Variable immediately before PROCEDURE on the same line
                        const nameToken = i > 0 && tokens[i - 1].line === token.line &&
                            tokens[i - 1].value.toLowerCase() === implMethod ? tokens[i - 1] : null;
                        if (nameToken) {
                            locations.push(Location.create(fileUri,
                                Range.create(nameToken.line, nameToken.start,
                                             nameToken.line, nameToken.start + nameToken.value.length)));
                        }
                    }
                }
            }
        }

        return locations;
    }

    // ─── Plain symbol helpers ─────────────────────────────────────────────────

    /**
     * A procedure's IMPLEMENTATION label in a MEMBER module resolves as its own
     * module-scope declaration, and getFilesToSearch widens a module procedure only
     * through the declaring file's forward MODULE edges and its includers. An
     * implementation module has neither — the MODULE edge runs from the MAP that
     * declares it — so FAR from `Target PROCEDURE` answered only that line, while
     * the MAP line and every call site answered all of them (#602 from the other end).
     *
     * Follow the edge back the way Go to Definition does from the same label
     * (findMapDeclarationInMemberFile) and search from that declaration, which is
     * then the search FAR runs from the MAP line: #602 widens a PROGRAM MAP to the
     * program. Anything else is returned unchanged.
     */
    private async mapDeclarationOfImplementation(symbolInfo: SymbolInfo, document: TextDocument, tokens: Token[]): Promise<SymbolInfo> {
        if (symbolInfo.type !== 'PROCEDURE' || symbolInfo.scope.type !== 'module') return symbolInfo;
        if (symbolInfo.location.uri !== document.uri) return symbolInfo;
        const name = symbolInfo.token.value.toLowerCase();
        const impl = tokens.find(t =>
            t.line === symbolInfo.location.line &&
            t.subType === TokenType.GlobalProcedure &&
            (t.label ?? '').toLowerCase() === name);
        if (!impl) return symbolInfo;
        const memberToken = resolveMemberHeaderTokenForUri(tokens, document.uri);
        if (!memberToken?.referencedFile) return symbolInfo;

        const signature = document.getText({
            start: { line: impl.line, character: 0 },
            end: { line: impl.line, character: Number.MAX_VALUE }
        });
        const mapDecl = await new CrossFileResolver(this.tokenCache).findMapDeclarationInMemberFile(
            impl.label!, memberToken.referencedFile, document, signature,
            getLocalMapScope(document.uri)?.containingProcedure);
        if (!mapDecl) return symbolInfo;

        logger.test(`[FAR] Implementation label "${impl.label}" → searching from its MAP declaration at ${path.basename(mapDecl.file)}:${mapDecl.line}`);
        return {
            ...symbolInfo,
            location: { uri: mapDecl.location.uri, line: mapDecl.line, character: mapDecl.location.range.start.character },
        };
    }

    /**
     * #924 — a built-in that no lookup placed has no declaration to list, so the project-wide
     * hunt for one is not run. It still runs where it answers for a procedure of that name:
     * in the module of a procedure's local MAP, and in a document that itself declares one.
     * #963: and only where the built-in may be meant (a call, or a bare YIELD), not at a label,
     * `Grp.Size` or `Clip = 1`, which name a declaration of the program.
     */
    private isUndeclaredBuiltin(word: string, document: TextDocument, tokens: Token[], lines: LineReader, position: Position): boolean {
        if (!mayBeBuiltinUse(lines, position.line, position.character, word)) return false;
        if (getLocalMapScope(document.uri)?.containingProcedure) return false;
        return this.findProcedureLabelLine(word.toLowerCase(), tokens, ReferencesProvider.PROCEDURE_SUBTYPES) === null;
    }

    private static readonly PROCEDURE_SUBTYPES = new Set([TokenType.GlobalProcedure, TokenType.MapProcedure, TokenType.MethodDeclaration, TokenType.MethodImplementation]);

    /**
     * #924 — the prototype of a procedure the symbol lookup did not place, found the way Go to
     * Definition finds it at a call: in the document's own MAPs with the files they INCLUDE
     * (MapProcedureResolver.findMapDeclaration), then in the MAP of the MEMBER parent
     * (CrossFileResolver.findMapDeclarationInMemberFile), then in the files either MAP
     * INCLUDEs (findDeclarationInMapIncludes; also for a name a built-in has, which a
     * library may prototype as its own). The symbol lookup reads a prototype
     * of another file from the procedure index, which holds .inc and .equ files only, and a
     * prototype of the document from a label at column 0: a library map file is a .clw whose
     * prototypes are written `Name(params)`, indented, so it had neither. Last, the document
     * itself is such a file: a prototype in one of its MODULE blocks, outside any MAP.
     *
     * Null leaves the request to the project-wide hunt it went to before; so does a module
     * that is the target of a procedure's local MAP, and a prototype in a MAP inside a
     * procedure, which that hunt scopes.
     */
    private async findMapPrototype(word: string, document: TextDocument, tokens: Token[], cancel?: CancellationToken): Promise<SymbolInfo | null> {
        if (word.includes('.') || getLocalMapScope(document.uri)?.containingProcedure) return null;
        try {
            const wordLower = word.toLowerCase();
            const nameColumn = (lineTokens: Token[], fallback: number) => lineTokens.find(t => t.value.toLowerCase() === wordLower)?.start ?? fallback;
            let declaration: { uri: string; line: number; character: number } | null = null;
            const inMap = this.mapResolver.findMapDeclaration(word, tokens, document);
            if (inMap) declaration = { uri: inMap.uri, line: inMap.range.start.line, character: inMap.range.start.character };
            if (cancel?.isCancellationRequested) return null;
            if (!declaration) {
                const memberToken = resolveMemberHeaderTokenForUri(tokens, document.uri);
                const inParent = memberToken?.referencedFile
                    ? await new CrossFileResolver(this.tokenCache).findMapDeclarationInMemberFile(word, memberToken.referencedFile, document)
                    : null;
                if (inParent) declaration = { uri: inParent.location.uri, line: inParent.line, character: inParent.location.range.start.character };
            }
            if (cancel?.isCancellationRequested) return null;
            if (!declaration) {
                const included = await this.mapResolver.findDeclarationInMapIncludes(word, document, tokens, true);
                if (included) {
                    declaration = { uri: included.doc.uri, line: included.declLine, character: nameColumn(tokensOnLine(included.tokens, included.declLine), 0) };
                }
            }
            if (!declaration && TokenHelper.findMapStructures(tokens).length === 0) {
                const own = this.symbolFinder.findModuleScopedProcToken(tokens, wordLower);
                if (own) declaration = { uri: document.uri, line: own.line, character: nameColumn(tokensOnLine(tokens, own.line), own.start) };
            }
            if (!declaration) return null;

            const sameDocument = ReferencesProvider.searchSetKey(declaration.uri) === ReferencesProvider.searchSetKey(document.uri);
            const declTokens = sameDocument ? tokens : this.getTokensForUri(declaration.uri);
            const declLine = declaration.line;
            const insideProcedure = declTokens.some(t => TokenHelper.isProcedureOrFunction(t) &&
                (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation) &&
                t.line < declLine && (t.finishesAt === undefined || t.finishesAt >= declLine));
            if (insideProcedure) return null;
            // As the symbol lookup reports a prototype: global in a PROGRAM file, else of its module.
            const inProgram = declTokens.some(t => t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'PROGRAM');
            const token = { value: word, type: TokenType.Label, line: declLine, start: declaration.character } as unknown as Token;
            logger.test(`[FAR] "${word}" placed by the MAP lookup at ${path.basename(decodeURIComponent(declaration.uri))}:${declLine} (#924)`);
            return {
                token,
                type: 'PROCEDURE',
                scope: { token, type: inProgram ? 'global' : 'module' },
                location: declaration,
                originalWord: word,
                searchWord: word,
            };
        } catch (error) {
            logger.info(`#924: MAP lookup failed for "${word}": ${error}`);
            return null;
        }
    }

    /**
     * Build an OverloadFilter for the plain-symbol path when the symbol is a
     * procedure/method/global procedure declaration. Captures the cursor's
     * declaration signature so `findReferencesInFile` can use
     * `MethodOverloadResolver.signaturesMatch` (5f7478dc) for type-aware
     * decl-on-decl filtering — siblings of the same name with different
     * signatures are filtered out (fe254d6f).
     *
     * Returns undefined when the declaration line text doesn't match the
     * PROCEDURE shape (no overload distinction needed for non-procedure symbols).
     */
    private buildPlainSymbolOverloadFilter(symbolInfo: SymbolInfo, document?: TextDocument): OverloadFilter | undefined {
        // Read the declaration line from the in-memory TextDocument when possible
        // (declaration is in the same file as the cursor); fall back to disk read.
        let declLineText: string | null = null;
        // #994: read whole (logicalLine), as findReferencesInFile reads the declarations it
        // compares this signature with; a prototype continued with `|` keeps its comment out.
        if (document && document.uri === symbolInfo.location.uri) {
            declLineText = logicalLine(document.getText().split(/\r?\n/), symbolInfo.location.line) || null;
        }
        if (!declLineText) {
            const diskText = this.readFileTextForUri(symbolInfo.location.uri);
            declLineText = diskText === null ? null : logicalLine(diskText.split(/\r?\n/), symbolInfo.location.line) || null;
        }
        if (!declLineText || !ProcedureUtils.containsProcedureKeyword(declLineText)) return undefined; // #247: PROCEDURE ≡ FUNCTION

        const { minArgs, maxArgs } = prototypeArity(declLineText);
        const filter: OverloadFilter = {
            minArgs,
            maxArgs,
            declarationLine: symbolInfo.location.line,
            declarationFileNorm: symbolInfo.location.uri.toLowerCase(),
            declSignature: declLineText.trim()
        };

        // #268 — gather ALL same-name declaration signatures from the declaration
        // file (the sibling overload set) so `findReferencesInFile` can classify
        // call-site arguments against them and drop other-overload call sites.
        const declTokens = this.getTokensForUri(symbolInfo.location.uri);
        if (declTokens && declTokens.length > 0) {
            const nameLower = symbolInfo.token.value.toLowerCase();
            const sameDocLines = (document && document.uri === symbolInfo.location.uri)
                ? document.getText().split(/\r?\n/)
                : null;
            const declFileLines = sameDocLines ?? this.readFileTextForUri(symbolInfo.location.uri)?.split(/\r?\n/) ?? null;
            const readDeclLine = (line: number): string | null =>
                declFileLines ? (logicalLine(declFileLines, line) || null) : null; // #994: read whole
            const candidates: Array<{ signature: string; declarationLine: number }> = [];
            for (const t of declTokens) {
                if (!TokenHelper.isProcedureOrFunction(t)) continue;
                if (t.subType !== TokenType.MapProcedure && t.subType !== TokenType.MethodDeclaration) continue;
                if ((t.label ?? '').toLowerCase() !== nameLower) continue;
                const sig = readDeclLine(t.line);
                if (sig && ProcedureUtils.containsProcedureKeyword(sig)) {
                    candidates.push({ signature: sig.trim(), declarationLine: t.line });
                }
            }
            if (candidates.length > 1) filter.candidates = candidates;
        }

        logger.test(`🎯 [FAR] Plain-symbol OverloadFilter: args ${minArgs}–${maxArgs}, ${filter.candidates?.length ?? 1} overload(s), sig="${filter.declSignature}"`);
        return filter;
    }

    /**
     * Determine the set of file URIs to scan based on the symbol's scope.
     */
    /**
     * #526 — the search set for exported global data, or null when the symbol is not
     * exported data.
     *
     * Definer: the declaring project when its own .exp exports the name (cursor in the
     * globals module), else the first project reached through the declaring project's
     * ProjectReference chain whose .exp exports it. Family: the definer plus every
     * project that references it directly (the #330 reverse lookup), plus the
     * declaring project itself. Fallback: an EXTERNAL declaration whose chain reaches
     * no exporter (the DLL's project is outside the solution) searches every project.
     * Both are pruned by the reference index, so the cost follows the files that
     * mention the name, not the family size.
     */
    private exportedDataFamily(symbolInfo: SymbolInfo, currentDocument: TextDocument): string[] | null {
        const solutionManager = SolutionManager.getInstance();
        const projects = (solutionManager?.solution?.projects ?? []) as DllProjectLike[];
        if (projects.length === 0) return null;
        const name = symbolInfo.searchWord ?? symbolInfo.originalWord ?? symbolInfo.token.value;
        if (!name) return null;
        const declUri = symbolInfo.location.uri;
        const declPath = decodeURIComponent(declUri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const declProject = (solutionManager?.findProjectForFile?.(declPath) as DllProjectLike | undefined) ?? null;
        if (!declProject) return null;
        // Until the reference index is built (seconds after start) nothing can be pruned,
        // and a family of 34 projects would mean scanning the whole solution (73s cold on
        // app1.sln). Stay project-scoped until then, as before #526.
        if (!ReferenceCountIndex.getInstance().isBuilt) {
            logger.test(`[FAR] #526: reference index not built yet → project-scoped search for "${name}"`);
            return null;
        }
        const exp = ExpExportIndex.getInstance();
        const byName = new Map<string, DllProjectLike>();
        for (const p of projects) byName.set(p.name.toLowerCase(), p);

        // Definer: self, else breadth-first through ProjectReference names.
        let definer: DllProjectLike | null = exp.isExportedData(declProject, name) ? declProject : null;
        if (!definer) {
            const seen = new Set<string>([declProject.name.toLowerCase()]);
            const queue: DllProjectLike[] = [declProject];
            while (queue.length > 0 && !definer) {
                const p = queue.shift()!;
                for (const ref of p.projectReferences ?? []) {
                    const key = ref?.name?.toLowerCase();
                    if (!key || seen.has(key)) continue;
                    seen.add(key);
                    const target = byName.get(key);
                    if (!target) continue;
                    if (exp.isExportedData(target, name)) { definer = target; break; }
                    queue.push(target);
                }
            }
        }

        const isExternalDecl = (): boolean => {
            const tokens = this.getTokensForUri(declUri);
            return tokens.some(t => t.line === symbolInfo.location.line && t.value.toUpperCase() === 'EXTERNAL');
        };
        if (!definer && !isExternalDecl()) return null;

        const refIdx = ReferenceCountIndex.getInstance();
        const files: string[] = [currentDocument.uri];
        const seenFiles = new Set<string>([decodeURIComponent(currentDocument.uri).toLowerCase()]);
        const pushUri = (uri: string) => {
            const key = decodeURIComponent(uri).toLowerCase();
            if (seenFiles.has(key)) return;
            seenFiles.add(key);
            files.push(uri);
        };
        pushUri(declUri);
        const pushProject = (project: DllProjectLike, prune: boolean) => {
            for (const sf of project.sourceFiles || []) {
                if (!sf?.relativePath) continue;
                const fullPath = path.isAbsolute(sf.relativePath) ? sf.relativePath : path.join(project.path, sf.relativePath);
                if (prune && !refIdx.mayContain(fullPath, name)) continue;
                pushUri(`file:///${fullPath.replace(/\\/g, '/')}`);
            }
        };

        if (definer) {
            pushProject(definer, true);
            pushProject(declProject, true);
            const defNameLower = definer.name.toLowerCase();
            for (const p of projects) {
                if (p === definer || p === declProject) continue;
                if ((p.projectReferences || []).some(r => r?.name && r.name.toLowerCase() === defNameLower)) pushProject(p, true);
            }
            logger.test(`[FAR] #526: "${name}" exported by ${definer.name} → data family spans ${files.length} file(s)`);
            return files;
        }
        for (const p of projects) pushProject(p, true);
        logger.test(`[FAR] #526: "${name}" is EXTERNAL with no exporter in the solution → all projects, ${files.length} file(s) after pruning`);
        return files;
    }

    /**
     * #559 — a .cwproj lists modules only, so a use of a global name inside an INCLUDE'd
     * file (a global instance in a data include, a class field typed with the class, a
     * MAP prototype) was never a candidate. Walk the file graph's INCLUDE edges from the
     * files already in the set and add each reached include whose text mentions the name.
     *
     * Library source folders are skipped: a vendor include cannot name a solution type,
     * and the ABC chain alone is hundreds of files. The text check keeps an include that
     * never mentions the name from being tokenized (the reference index covers modules
     * only, so it cannot prune these). Returns the number of files added.
     */
    private addIncludedFiles(
        allFiles: string[],
        alwaysIncludeNames: Set<string>,
        word: string
    ): number {
        const graph = FileRelationshipGraph.getInstance();
        if (!graph.isBuilt || !word) return 0;
        const wordLower = word.toLowerCase();
        const libsrcPrefixes = (serverSettings.libsrcPaths ?? [])
            .filter(p => !!p)
            .map(p => p.replace(/\\/g, '/').toLowerCase().replace(/\/?$/, '/'));
        const inLibsrc = (p: string) => libsrcPrefixes.some(prefix => p.startsWith(prefix));
        const toKey = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\\/g, '/').toLowerCase();

        const inSet = new Set(allFiles.map(toKey));
        const visited = new Set<string>(inSet);
        let frontier = [...inSet];
        let added = 0;
        while (frontier.length > 0) {
            const next: string[] = [];
            for (const file of frontier) {
                for (const edge of graph.getForwardEdges(file)) {
                    if (edge.type !== 'INCLUDE') continue;
                    const inc = edge.toFile;
                    if (visited.has(inc)) continue;
                    visited.add(inc);
                    if (inLibsrc(inc)) continue;
                    next.push(inc);
                    if (alwaysIncludeNames.has(path.basename(inc))) continue;
                    const text = this.readIncludeWalkSource(inc.replace(/\//g, '\\'));
                    if (text === null || !text.toLowerCase().includes(wordLower)) continue;
                    allFiles.push(`file:///${inc}`);
                    added++;
                }
            }
            frontier = next;
        }
        return added;
    }

    /**
     * #523 — a class implementation compiled through LINK() is never a .cwproj item, so
     * `project.sourceFiles` never lists it and a global symbol used inside it was
     * invisible to FAR and rename. The file graph reaches such files through the CLASS
     * MODULE edge of the declaring .inc (#522): add every MODULE-target file that is not
     * a project item, restricted to the declaring project's folder when that is known
     * so a same-named family in another project cannot leak in (#364). Returns the
     * number of files added.
     */
    private addLinkOnlyImplementations(
        allFiles: string[],
        alwaysInclude: Set<string>,
        alwaysIncludeNames: Set<string>,
        projectDir: string | undefined
    ): number {
        const graph = FileRelationshipGraph.getInstance();
        if (!graph.isBuilt) return 0;
        const solutionManager = SolutionManager.getInstance();
        const projectItems = new Set<string>();
        for (const project of solutionManager?.solution?.projects ?? []) {
            for (const sf of project.sourceFiles) {
                const abs = path.isAbsolute(sf.relativePath) ? sf.relativePath : path.join(project.path, sf.relativePath);
                projectItems.add(abs.replace(/\\/g, '/').toLowerCase());
            }
        }
        const dirPrefix = projectDir
            ? projectDir.replace(/\\/g, '/').toLowerCase().replace(/\/?$/, '/')
            : undefined;
        let added = 0;
        for (const impl of graph.getModuleImplementationFiles()) {
            if (projectItems.has(impl)) continue;
            if (dirPrefix && !impl.startsWith(dirPrefix)) continue;
            const uri = `file:///${impl}`;
            if (alwaysInclude.has(uri) || alwaysIncludeNames.has(path.basename(impl))) continue;
            if (allFiles.includes(uri)) continue;
            allFiles.push(uri);
            added++;
        }
        return added;
    }

    /** The key a search-set file is compared by: one file has several URI spellings. */
    private static searchSetKey(uri: string): string {
        return decodeURIComponent(uri).replace(/\\/g, '/').toLowerCase();
    }

    private static projectSourceUris(project: { path: string; sourceFiles: { relativePath: string }[] }): string[] {
        return (project.sourceFiles ?? []).filter(sf => sf?.relativePath).map(sf => {
            const fullPath = path.isAbsolute(sf.relativePath) ? sf.relativePath : path.join(project.path, sf.relativePath);
            return `file:///${fullPath.replace(/\\/g, '/')}`;
        });
    }

    /**
     * #602, #923 — a procedure declared at program level (its declaring file is not a MEMBER
     * module) is callable from every module of every program that sees the declaration, so
     * `files` (the declaring file, its MODULE targets, its includers) is widened to them:
     *   - a solution: the project that owns the declaring file, else the project of EVERY
     *     program that includes it (a library header two programs include);
     *   - a solution, and nothing owns or includes the declaring file (the procedure index
     *     answered for a header the file graph does not know): every project;
     *   - no solution: the files connected to the request's document and the declaration.
     * A file this adds beyond the first owning project is recorded in `gained`: the name was
     * matched there on reach alone, so the caller keeps a hit only when it resolves to this
     * declaration (keepHitsOfDeclaration). Returns what it widened to, for the log.
     */
    private widenToProgramCallers(symbolInfo: SymbolInfo, currentDocument: TextDocument, files: string[], gained?: Set<string>): string | null {
        const solutionManager = SolutionManager.getInstance();
        const graph = FileRelationshipGraph.getInstance();
        const declUri = symbolInfo.location.uri;
        const declPath = decodeURIComponent(declUri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const have = new Set(files.map(ReferencesProvider.searchSetKey));
        const add = (uri: string, unproven: boolean) => {
            const key = ReferencesProvider.searchSetKey(uri);
            if (have.has(key)) return;
            have.add(key);
            files.push(uri);
            if (unproven) gained?.add(key);
        };

        // A header the graph has no node for gave no MODULE edge above: read the target off
        // the declaration's own MODULE block, so the body is searched.
        if (!graph.isBuilt || !graph.getForwardEdges(declPath.replace(/\\/g, '/').toLowerCase()).some(e => e.type === 'MODULE')) {
            const moduleRef = this.getTokensForUri(declUri).find(t =>
                t.line === symbolInfo.location.line &&
                t.parent?.type === TokenType.Structure &&
                t.parent.value.toUpperCase() === 'MODULE' &&
                t.parent.referencedFile !== undefined)?.parent?.referencedFile;
            if (moduleRef && !/\.(dll|lib)$/i.test(moduleRef)) {
                const target = this.resolveModuleFile(moduleRef, declUri);
                if (target) add(target, false);
            }
        }

        const projects = solutionManager?.solution?.projects;
        if (!solutionManager || !projects?.length) {
            for (const uri of this.getNoSolutionConnectedFiles(new Set([currentDocument.uri, declUri]), currentDocument)) {
                add(uri, true);
            }
            return 'the files connected to it (no solution)';
        }

        // #894: the full path, not the file name.
        const owners: (typeof projects[number])[] = [];
        const owner = solutionManager.findProjectForFile?.(declPath);
        if (owner) {
            owners.push(owner);
        } else if (graph.isBuilt) {
            // A MAP in an .inc the PROGRAM INCLUDEs is the PROGRAM's MAP too, but the .inc is
            // rarely a project source file.
            for (const programFile of graph.getIncludingProgramFiles(declPath)) {
                const project = solutionManager.findProjectForFile?.(programFile.replace(/\//g, '\\'));
                if (project && !owners.includes(project)) owners.push(project);
            }
        }
        if (owners.length > 0) {
            owners.forEach((project, i) => {
                for (const uri of ReferencesProvider.projectSourceUris(project)) add(uri, i > 0);
            });
            return owners.map(p => `project "${p.name}"`).join(', ');
        }
        if (!graph.isBuilt || graph.getIncludingFiles(declPath).length > 0) return null; // included by modules only: theirs (#322)
        // #926: a PROGRAM no project owns. Its MAP is its own: another program reaches a
        // procedure of that name only through its own declaration, which is another procedure.
        const ownFiles = this.unownedProgramFiles(declUri);
        if (ownFiles) {
            for (const uri of ownFiles) add(uri, true);
            return 'the files of its program (no project owns it)';
        }
        for (const project of projects) {
            for (const uri of ReferencesProvider.projectSourceUris(project)) add(uri, true);
        }
        return 'every project (nothing owns or includes the declaring file)';
    }

    /**
     * #926 — the files of a PROGRAM source that no project of the solution owns, or null when
     * `declUri` is not a PROGRAM source: the file, the MODULE targets its own MAP names (the
     * file graph is built from the projects' files and rarely knows this program), and what
     * the graph does know of it (its MEMBER modules, its MODULE and INCLUDE targets).
     */
    private unownedProgramFiles(declUri: string): string[] | null {
        const tokens = this.getTokensForUri(declUri);
        if (!tokens.some(t => t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'PROGRAM')) return null;
        const files = [declUri];
        for (const t of tokens) {
            if (t.type !== TokenType.Structure || t.value.toUpperCase() !== 'MODULE' || !t.referencedFile) continue;
            if (/\.(dll|lib)$/i.test(t.referencedFile)) continue;
            const target = this.resolveModuleFile(t.referencedFile, declUri);
            if (target) files.push(target);
        }
        const graph = FileRelationshipGraph.getInstance();
        if (graph.isBuilt) {
            const declPath = decodeURIComponent(declUri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            for (const member of graph.getMemberFiles(declPath)) files.push(`file:///${member}`);
            for (const edge of graph.getForwardEdges(declPath)) {
                if (edge.type === 'MODULE' || edge.type === 'INCLUDE') files.push(`file:///${edge.toFile}`);
            }
        }
        return files;
    }

    /**
     * #923 — the file the request came from is always searched: the occurrence under the
     * cursor is a use of the symbol by construction. With `withProject`, and only when the
     * document was missing, so are the other sources of its project. All of it is `gained`.
     */
    private addRequestDocument(files: string[], currentDocument: TextDocument, gained?: Set<string>, withProject: boolean = false): void {
        const have = new Set(files.map(ReferencesProvider.searchSetKey));
        const docKey = ReferencesProvider.searchSetKey(currentDocument.uri);
        if (have.has(docKey)) return;
        files.push(currentDocument.uri);
        gained?.add(docKey);
        if (!withProject) return;
        const docPath = decodeURIComponent(currentDocument.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const project = SolutionManager.getInstance()?.findProjectForFile?.(docPath);
        if (!project) return;
        have.add(docKey);
        for (const uri of ReferencesProvider.projectSourceUris(project)) {
            const key = ReferencesProvider.searchSetKey(uri);
            if (have.has(key)) continue;
            have.add(key);
            files.push(uri);
            gained?.add(key);
        }
    }

    /**
     * #923 — the hits of one file that widenToProgramCallers added on reach alone. A hit is
     * kept only on a positive match: it resolves to the declaration searched for. One that
     * resolves elsewhere (a local, a label or a field of that name, another project's
     * procedure of that name: #483, #364), to nothing, or whose lookup fails is dropped:
     * rename edits what is listed, and these files were never searched before, so nothing
     * listed until now can be lost. `ownsProcedure`: a hit resolved to another procedure of
     * that name, declared at module or program level. Null when the search is cancelled.
     */
    private async keepHitsOfDeclaration(
        locations: Location[],
        fileUri: string,
        word: string,
        target: { uri: string; line: number },
        cursorDocument: TextDocument,
        token?: CancellationToken
    ): Promise<{ kept: Location[]; ownsProcedure: boolean } | null> {
        if (locations.length === 0) return { kept: locations, ownsProcedure: false };
        const targetKey = ReferencesProvider.searchSetKey(target.uri);
        const isCursorFile = ReferencesProvider.searchSetKey(fileUri) === ReferencesProvider.searchSetKey(cursorDocument.uri);
        const text = isCursorFile ? cursorDocument.getText() : this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
        if (text === null) return { kept: [], ownsProcedure: false };
        const doc = isCursorFile ? cursorDocument : this.tokenCache.closedFileDocument(fileUri, text);
        const tokens = this.tokenCache.getTokensByUri(doc.uri) ?? this.tokenCache.getTokens(doc);
        const wordLower = word.toLowerCase();
        let ownsProcedure = false;
        const asPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        let sees: boolean | undefined;
        const seesTarget = (): boolean => sees ??= FileRelationshipGraph.getInstance().isBuilt &&
            FileRelationshipGraph.getInstance().isDeclarationReachableFrom(asPath(target.uri), asPath(fileUri)) === true;
        const judge =(resolved: SymbolInfo | null): boolean => {
            if (!resolved) return false;
            if (ReferencesProvider.searchSetKey(resolved.location.uri) === targetKey && resolved.location.line === target.line) return true;
            // #928: the lookup answers a prototype of this file's own MAP first. Where the file
            // also sees the declaration searched for, that prototype can only be an overload
            // (the compiler refuses the same signature twice), and the overload filter has
            // already taken its uses out of the hits.
            if (resolved.type === 'PROCEDURE' && resolved.scope.type !== 'local' &&
                ReferencesProvider.searchSetKey(resolved.location.uri) === ReferencesProvider.searchSetKey(fileUri) &&
                this.isProcedureDeclaration(resolved.location.uri, resolved.location.line) && seesTarget()) return true;
            // #928: a MEMBER module's own MAP declares for that module, not for its project.
            if (resolved.type === 'PROCEDURE' && resolved.scope.type !== 'local' && !this.isMemberFile(resolved.location.uri)) ownsProcedure = true;
            return false;
        };
        const resolveAt = async (position: { line: number; character: number }): Promise<boolean> => {
            try {
                const found = await this.procedureWhereUsedAsOne(
                    await this.symbolFinder.findSymbol(word, doc, position), word, doc, tokens, position, token)
                    ?? await this.findMapPrototype(word, doc, tokens, token);
                return judge(found ? await this.mapDeclarationOfImplementation(found, doc, tokens) : null);
            } catch {
                return false;
            }
        };
        const isProcedureBody = (t: Token) => TokenHelper.isProcedureOrFunction(t) &&
            (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation);
        // Prototypes of that name in a MAP inside a procedure: the name is that procedure's
        // own within it, whatever the lookup below answers for the file.
        const localMapOwners = tokens.filter(t => TokenHelper.isProcedureOrFunction(t) &&
            t.subType === TokenType.MapProcedure && t.label?.toLowerCase() === wordLower)
            .map(proto => tokens.filter(t => isProcedureBody(t) && t.line < proto.line &&
                (t.finishesAt === undefined || t.finishesAt >= proto.line)).sort((a, b) => b.line - a.line)[0])
            .filter((owner): owner is Token => owner !== undefined);
        // A plain name resolves the same way throughout a file once the enclosing routine and
        // procedure hold no parameter, local or MAP prototype of that name: those are settled
        // per hit, in the document, and the file's own answer is looked up once (twice: code
        // inside a procedure and code outside any are different lookups; a lookup per
        // procedure tripled the time of a cold search). A name with a colon can also be
        // shadowed late, by the word after its colon, so it is looked up once per scope.
        const colon = word.includes(':');
        const verdicts = new Map<Token | string, boolean>();
        const kept: Location[] = [];
        let steps = 0;
        for (const loc of locations) {
            if (await this.yieldIfNeeded(steps++, token)) return null;
            const line = loc.range.start.line;
            if (localMapOwners.some(owner => owner.line < line && (owner.finishesAt === undefined || owner.finishesAt >= line))) continue;
            const scope = TokenHelper.getInnermostScopeAtLine(tokens, line);
            if (!colon && scope) {
                const shadow = (scope.subType === TokenType.Routine ? this.symbolFinder.findRoutineLocalVariable(word, tokens, scope, doc) : null)
                    ?? this.symbolFinder.findParameter(word, doc, scope)
                    ?? this.symbolFinder.findLocalVariable(word, tokens, scope, doc, undefined, line);
                if (shadow) {
                    if (judge(shadow)) kept.push(loc);
                    continue;
                }
            }
            const memoKey = !scope ? 'unscoped' : colon ? scope : 'scoped';
            let verdict = verdicts.get(memoKey);
            if (verdict === undefined) {
                verdict = await resolveAt(loc.range.start);
                verdicts.set(memoKey, verdict);
            }
            if (verdict) kept.push(loc);
        }
        return { kept, ownsProcedure };
    }

    /**
     * #928 — a universal member module (a bare `MEMBER()`: it sees no program's MAP) whose own
     * MAP declares a procedure of that name. The name is its own there, so its hits are
     * checked against the declaration like those of a file searched on reach alone. A module
     * that names its program cannot declare the name and signature again (the compiler
     * refuses it); an overload there is left to the overload filter.
     */
    private isUniversalMemberWithOwnProcedure(fileUri: string, word: string, declarationUri: string): boolean {
        if (ReferencesProvider.searchSetKey(fileUri) === ReferencesProvider.searchSetKey(declarationUri)) return false;
        const graph = FileRelationshipGraph.getInstance();
        if (!graph.isBuilt) return false;
        const tokens = this.getTokensForUri(fileUri);
        if (!tokens.some(t => t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'MEMBER')) return false;
        if (graph.getModuleProgram(decodeURIComponent(fileUri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\')) !== undefined) return false;
        const wordLower = word.toLowerCase();
        const firstBody = tokens.find(t => TokenHelper.isProcedureOrFunction(t) &&
            (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation));
        return tokens.some(t => TokenHelper.isProcedureOrFunction(t) && t.subType === TokenType.MapProcedure &&
            t.label?.toLowerCase() === wordLower && (!firstBody || t.line < firstBody.line));
    }

    /**
     * #925 — what the symbol lookup found at `position`, or the procedure of that name when it
     * found data there and the occurrence is the procedure's: used as only a procedure can be
     * (usedAsProcedure), the label of a PROCEDURE or FUNCTION line, or the name on a prototype
     * line written without the keyword. Beside module or global data of that name, a
     * prototype written `Name(params)` has no label at column 0, and the lookup answers the
     * data wherever the cursor is. A parameter stays the parameter (one declared with a
     * prototype's name is called as `Name(...)`); so does the data when the MAP lookup
     * places no procedure of that name.
     */
    private async procedureWhereUsedAsOne(found: SymbolInfo | null, word: string, document: TextDocument, tokens: Token[],
        position: { line: number; character: number }, cancel?: CancellationToken): Promise<SymbolInfo | null> {
        if (!found || found.type === 'PROCEDURE' || found.type === 'FUNCTION' || found.scope.type === 'parameter' || word.includes(':')) return found;
        const range = TokenHelper.getWordRangeAtPosition(document, position);
        if (!range) return found;
        const after = document.getText({ start: range.end, end: { line: position.line + 1, character: 0 } });
        const wordLower = word.toLowerCase();
        const isProcedures = /^\s+(PROCEDURE|FUNCTION)\b/i.test(after) ||
            tokens.some(t => t.line === position.line && t.type === TokenType.Function && t.value.toLowerCase() === wordLower) ||
            // A word at column 0 is a label being declared, never a call.
            (range.start.character > 0 && this.usedAsProcedure(document, Location.create(document.uri, range)));
        return isProcedures ? (await this.findMapPrototype(word, document, tokens, cancel)) ?? found : found;
    }

    /**
     * #925 — the hits of one file for a procedure, without the data of that name. Data and a
     * procedure of one name coexist (compiled, Clarion 10): where a parameter, a local, a
     * routine's local or the file's own module data declares the name, an occurrence is that
     * data unless it is used as only a procedure can be: `Name(...)`, `Name` alone as a
     * statement, the argument of `START(`, or the label of a PROCEDURE line. The scope is read
     * with the lookups findSymbol uses, once per scope. Known limit: any other pass by name
     * beside such data reads as the data, and global data seen from another module is not looked up.
     */
    private dropDataOfThatName(locations: Location[], fileUri: string, word: string, cursorDocument: TextDocument, token?: CancellationToken): Location[] | null {
        if (locations.length === 0 || word.includes(':')) return locations;
        const isCursorFile = ReferencesProvider.searchSetKey(fileUri) === ReferencesProvider.searchSetKey(cursorDocument.uri);
        const text = isCursorFile ? cursorDocument.getText() : this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
        if (text === null) return locations;
        const doc = isCursorFile ? cursorDocument : this.tokenCache.closedFileDocument(fileUri, text);
        const tokens = this.tokenCache.getTokensByUri(doc.uri) ?? this.tokenCache.getTokens(doc);
        const isData = (found: SymbolInfo | null): boolean => !!found && found.type !== 'PROCEDURE' && found.type !== 'FUNCTION' &&
            (found.scope.type === 'parameter' || !this.isProcedureDeclaration(doc.uri, found.location.line));
        let moduleData: boolean | undefined;
        const dataInScope = new Map<Token, boolean>();
        const declaresData = (line: number): boolean => {
            const scope = TokenHelper.getInnermostScopeAtLine(tokens, line);
            if (scope) {
                let local = dataInScope.get(scope);
                if (local === undefined) {
                    // The local lookup reads the whole procedure, its routines' data included:
                    // a routine's data is in scope in that routine only.
                    const ofThisScope = (found: SymbolInfo | null): SymbolInfo | null => {
                        const at = found ? TokenHelper.getInnermostScopeAtLine(tokens, found.location.line) : undefined;
                        return at && at.subType === TokenType.Routine && at !== scope ? null : found;
                    };
                    local = isData((scope.subType === TokenType.Routine ? this.symbolFinder.findRoutineLocalVariable(word, tokens, scope, doc) : null)
                        ?? this.symbolFinder.findParameter(word, doc, scope)
                        ?? ofThisScope(this.symbolFinder.findLocalVariable(word, tokens, scope, doc, undefined, line)));
                    dataInScope.set(scope, local);
                }
                if (local) return true;
            }
            moduleData ??= isData(this.symbolFinder.findModuleVariable(word, tokens, doc));
            return moduleData;
        };
        const kept: Location[] = [];
        for (const loc of locations) {
            const line = loc.range.start.line;
            const known = dataInScope.size;
            const data = declaresData(line);
            // A scope looked up for the first time: the lookups are the cost of this pass.
            if (dataInScope.size !== known && token?.isCancellationRequested) return null;
            if (!data || this.usedAsProcedure(doc, loc) || (loc.range.start.character === 0 && this.isProcedureDeclaration(doc.uri, line))) kept.push(loc);
        }
        return kept;
    }

    /**
     * #925 — whether the name at `loc` is used as only a procedure can be (compiled, Clarion
     * 10: each form beside a local of that name builds with the procedure and fails with
     * "Unknown procedure label" without it): `Name(...)`, also with its argument list after a
     * `|` (`Name |` then `(1)`), the argument of `START(`, or a statement of the name alone, as
     * StatementPosition reads one (#983: after THEN, ELSE, `;` or a column-0 label, ended by
     * ELSE or `Name .` too). `Name.Field`, `Name[1]`, `Name{...}`, `Name = 1`, `X = Name` and
     * a name continued by `|` into anything but its argument list are not. A word at column 0
     * is a label being declared.
     */
    private usedAsProcedure(doc: TextDocument, loc: Location): boolean {
        const line = loc.range.start.line;
        const start = loc.range.start.character;
        const end = loc.range.end.character;
        const lineOf = documentLines(doc);
        const lineText = lineOf(line) ?? '';
        if (/^\s*\(/.test(lineText.slice(end))) return true;
        if (/\bSTART\s*\(\s*$/i.test(lineText.slice(0, start))) return true;
        if (start === 0) return false;
        return isBareStatementAt(lineOf, line, start, end) || isCallAcrossBreakAt(lineOf, line, end);
    }

    /**
     * #925 — the hits of one file for data (a parameter, a local, a routine's local, module
     * data, and since #982 global data), without the calls of a procedure of that name beside
     * it: a statement of the name alone is never the data, and `Name(...)` is only when the
     * data is a parameter (one declared with a prototype's name is called that way).
     */
    private dropCallsOfThatName(locations: Location[], fileUri: string, symbolInfo: SymbolInfo, cursorDocument: TextDocument): Location[] {
        if (locations.length === 0) return locations;
        const isCursorFile = ReferencesProvider.searchSetKey(fileUri) === ReferencesProvider.searchSetKey(cursorDocument.uri);
        // #982: a global's hits span the program. Whether any hit may be a call is read from the
        // tokens the search has just read the file through (a cache hit); a file whose hits are
        // all plain data uses keeps them without its text being read at all.
        const tokens = isCursorFile ? this.tokenCache.getTokens(cursorDocument) : this.getTokensForUri(fileUri);
        if (tokens.length > 0 && !locations.some(loc => ReferencesProvider.mayBeUsedAsProcedure(tokens, loc))) return locations;
        const text = isCursorFile ? cursorDocument.getText() : this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
        if (text === null) return locations;
        const doc = isCursorFile ? cursorDocument : this.tokenCache.closedFileDocument(fileUri, text);
        const isParameter = symbolInfo.scope.type === 'parameter';
        return locations.filter(loc => {
            if (!this.usedAsProcedure(doc, loc)) return true;
            if (!isParameter) return false;
            const line = loc.range.start.line;
            const after = doc.getText({ start: loc.range.end, end: { line: line + 1, character: 0 } });
            return /^\s*\(/.test(after);
        });
    }

    /**
     * #982 — whether the hit at `loc` may be used as only a procedure can be, read from the
     * file's tokens: `(` after it, the argument of `START(`, or a word that may stand alone as a
     * statement (nothing, `;`, THEN, ELSE or a column-0 label before it on its line; nothing,
     * `;`, `.`, ELSE or a `|` continuation after it, `&|` not: #983). A superset of
     * usedAsProcedure, which decides from the text; a hit whose token is not found answers
     * true, so the text decides. Its starts and ends are utils/StatementPosition's, read loosely
     * from tokens: it must stay a superset of them.
     */
    private static mayBeUsedAsProcedure(tokens: Token[], loc: Location): boolean {
        const line = loc.range.start.line;
        const start = loc.range.start.character;
        const i = tokenIndexAt(tokens, line, start);
        if (i < 0 || tokens[i].start !== start) return true;
        const end = start + tokens[i].value.length;
        // Within a line tokens are not always in start order: take the nearest on each side.
        let prev: Token | undefined, before: Token | undefined, next: Token | undefined;
        let first = i;
        while (first > 0 && tokens[first - 1].line === line) first--;
        for (let k = first; k < tokens.length && tokens[k].line === line; k++) {
            const t = tokens[k];
            if (k === i || t.type === TokenType.Comment) continue;
            if (t.start >= end && (!next || t.start < next.start)) next = t;
            if (t.start + t.value.length <= start) {
                if (!prev || t.start > prev.start) { before = prev; prev = t; }
                else if (!before || t.start > before.start) before = t;
            }
        }
        if (next?.value === '(') return true;
        if (prev?.value === '(' && before?.value.toUpperCase() === 'START') return true;
        const starts = !prev || prev.value === ';' || /^(?:THEN|ELSE)$/i.test(prev.value)
            || (prev.type === TokenType.Label && prev.start === 0);
        // A `|` continuation takes the rest of its line, a comment included, into one token (`| ! c`).
        const ends = !next || next.value === ';' || next.value === '.' || next.value === '|' || /^ELSE$/i.test(next.value)
            || (next.type === TokenType.LineContinuation && next.value.startsWith('|'));
        return starts && ends;
    }

    private getFilesToSearch(symbolInfo: SymbolInfo, currentDocument: TextDocument, crossProjectDll: boolean = true, gained?: Set<string>): string[] {
        const scopeType = symbolInfo.scope.type;
        const solutionManager = SolutionManager.getInstance();
        const graph = FileRelationshipGraph.getInstance();
        if (!solutionManager?.solution) {
            graph.ensureNoSolutionGraphForDocument(currentDocument);
        }

        if (scopeType === 'local' || scopeType === 'parameter' || scopeType === 'routine') {
            logger.test(`[FAR] Scope="${scopeType}" → searching only current file`);
            return [currentDocument.uri];
        }
        // #526 — exported global data (a data DLL's globals module defines it, its .exp
        // exports `$NAME`, consumers re-declare it EXTERNAL): the family is the exporting
        // project plus every project referencing it. Checked before the scope branches
        // because the definition lives in a bare-MEMBER module (module data by the
        // language rule) and the re-declarations are PROGRAM data — neither branch
        // would look across projects. Rename keeps the #330 policy (crossProjectDll).
        if (crossProjectDll && symbolInfo.type !== 'PROCEDURE' && symbolInfo.type !== 'FUNCTION') {
            const family = this.exportedDataFamily(symbolInfo, currentDocument);
            if (family) return family;
        }

        if (scopeType === 'module') {
            // Module-level MAP procedures (type='PROCEDURE') are only available within the current
            // MEMBER module — do not expand to project-wide search.
            if (symbolInfo.type === 'PROCEDURE') {
                // Use FRG to also include MODULE implementation files from the declaring file.
                // For a MAP-declared procedure, its implementation lives in a MODULE target file.
                const declaringFilePath = decodeURIComponent(symbolInfo.location.uri.replace(/^file:\/\/\//i, ''))
                    .replace(/\\/g, '/').toLowerCase();
                const implFiles: string[] = [symbolInfo.location.uri];

                if (graph.isBuilt) {
                    const moduleEdges = graph.getForwardEdges(declaringFilePath)
                        .filter(e => e.type === 'MODULE');
                    for (const edge of moduleEdges) {
                        const implUri = `file:///${edge.toFile}`;
                        if (!implFiles.includes(implUri)) {
                            implFiles.push(implUri);
                        }
                    }
                    // #322: a module-callout INC (MODULE + prototype) is INCLUDE'd
                    // into MANY modules' MAPs ("Req'd for module callout resolution"
                    // in generated code) — the procedure is callable from every
                    // including module, so they all belong in the candidate set.
                    // A literal in-file module MAP has no reverse INCLUDE edges and
                    // keeps the old declaring+targets behavior.
                    const pushUnique = (fsPath: string) => {
                        const uri = `file:///${fsPath}`;
                        if (!implFiles.includes(uri)) implFiles.push(uri);
                    };
                    // Case A — the declaration resolved to the callout INC itself.
                    for (const includer of graph.getIncludingFiles(declaringFilePath)) {
                        pushUnique(includer);
                    }
                    // Case B — the declaration resolved to the IMPLEMENTATION module
                    // (its label is in-file). Its callout INC is an INCLUDE'd file
                    // whose MODULE edge points back at this module; widen through
                    // that INC's includers. Ordinary INCLUDEs (equates etc.) have no
                    // MODULE-back edge and are skipped.
                    for (const incEdge of graph.getForwardEdges(declaringFilePath).filter(e => e.type === 'INCLUDE')) {
                        const moduleBack = graph.getForwardEdges(incEdge.toFile)
                            .some(e => e.type === 'MODULE' && e.toFile === declaringFilePath);
                        if (!moduleBack) continue;
                        pushUnique(incEdge.toFile);
                        for (const includer of graph.getIncludingFiles(incEdge.toFile)) {
                            pushUnique(includer);
                        }
                    }
                }

                // #330 tier 2: a MAP procedure declared inside MODULE('x.dll')
                // (consumer re-declaration) — or declared in a project whose
                // .exp exports it (defining side) — unifies FAR across the DLL
                // boundary: the defining project plus every consumer, via the
                // load-time-cached projectReferences reverse lookup. The .exp
                // check is lazy + mtime-validated (no load-time work, per the
                // #330 perf constraint).
                if (crossProjectDll) {
                    const word330 = symbolInfo.searchWord ?? symbolInfo.originalWord ?? symbolInfo.token.value;
                    const defining330 = this.resolveDllDefiningProject(symbolInfo.location.uri, symbolInfo.location.line);
                    if (defining330 && this.expandDllExportFamily(word330, defining330, implFiles)) {
                        this.addRequestDocument(implFiles, currentDocument, gained);
                        logger.test(`[FAR] Scope="module" (MAP procedure) → #330 DLL-export family, ${implFiles.length} file(s)`);
                        return implFiles;
                    }
                }

                // #602 — tier 1 vs tier 2. The Language Reference's MAP page gives three levels of
                // availability: a MAP in the PROGRAM source module declares procedures "available
                // for use throughout the program"; a MAP in a MEMBER module, only within that
                // module; a PROCEDURE-local MAP, only within the procedure. The narrow set above is
                // right for the second, which is what its comment describes — but a declaration in
                // a PROGRAM's MAP is the FIRST, and every module of that program may reference it.
                //
                // Both resolve to `module` scope here, so the narrow rule was applied to both. On
                // app1.sln that made RenderDoc, declared in DataUtil.clw's MAP, answer 7 references
                // from its declaration and 8 from one of its own call sites — the same symbol giving
                // two answers depending on where it was right-clicked.
                //
                // Widen rather than replace: the graph-derived set above carries MODULE targets and
                // including modules that project enumeration alone would miss, and the #330 family
                // above still returns early on its own terms.
                if (!this.isMemberFile(symbolInfo.location.uri)) {
                    const widened = this.widenToProgramCallers(symbolInfo, currentDocument, implFiles, gained);
                    this.addRequestDocument(implFiles, currentDocument, gained, true);
                    if (widened) {
                        logger.test(`[FAR] Scope="module" (MAP procedure) → declared at program level, widened to ${widened}, ${implFiles.length} file(s) (#602, #923)`);
                        return implFiles;
                    }
                }

                this.addRequestDocument(implFiles, currentDocument, gained);
                logger.test(`[FAR] Scope="module" (MAP procedure) → searching ${implFiles.length} file(s): declaring + MODULE targets + including modules`);
                return implFiles;
            }
            const isMember = this.isMemberFile(symbolInfo.location.uri);
            const isProcDecl = this.isProcedureDeclaration(symbolInfo.location.uri, symbolInfo.location.line);
            logger.test(`[FAR] Scope="module": isMemberFile=${isMember}, isProcedureDeclaration=${isProcDecl}`);
            if (!isMember && isProcDecl) {
                // Non-MEMBER file procedure declaration at module level (PROGRAM file MAP entry) —
                // fall through to global search so all call sites are found.
            } else {
                if (isMember && !isProcDecl && graph.isBuilt) {
                    const declaringPath = decodeURIComponent(symbolInfo.location.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
                    const programFile = graph.getModuleProgram(declaringPath); // #893: also through an INCLUDEd shim
                    if (programFile) {
                        const siblingMemberUris = graph.getMemberFiles(programFile)
                            .map(memberFile => fsPathToUri(memberFile.replace(/\//g, '\\')));
                        if (siblingMemberUris.length > 0) {
                            logger.test(`[FAR] Scope="module" cross-MEMBER variable → searching ${siblingMemberUris.length} sibling MEMBER file(s)`);
                            return siblingMemberUris;
                        }
                    }
                }
                // #524 — data declared in a PROGRAM file, or in a file the PROGRAM INCLUDEs at
                // global level, is global: the Language Reference's MEMBER page makes it
                // visible to every MEMBER('program') module, and invisible to a bare MEMBER()
                // "universal member module". The graph encodes exactly that split: a named
                // MEMBER produces a MEMBER edge to its program, a bare one produces none. So
                // the search set is the declaring file, the files that include it, and the
                // MEMBER modules of any program among them (a LINK-only class file whose
                // MEMBER names the program is one of those since #522).
                if (!isMember && !isProcDecl && graph.isBuilt) {
                    const declaringPath = decodeURIComponent(symbolInfo.location.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
                    const programWide = this.programGlobalSearchSet(declaringPath, symbolInfo.location.uri);
                    if (programWide.length > 1) {
                        logger.test(`[FAR] Scope="module" PROGRAM global → searching ${programWide.length} file(s): declaring + includers + their MEMBER modules (#524)`);
                        return programWide;
                    }
                }
                // MEMBER-file module symbols are visible only within that MEMBER module.
                logger.test(`[FAR] Scope="module" → searching only declaring file: ${path.basename(decodeURIComponent(symbolInfo.location.uri))}`);
                return [symbolInfo.location.uri];
            }
        }

        // Global (or MEMBER-file procedure): all project source files when a solution is loaded
        const alwaysInclude = new Set<string>([
            currentDocument.uri,
            symbolInfo.location.uri  // always search the declaration file
        ]);
        // Track basenames already covered by alwaysInclude to avoid searching
        // redirection-resolved duplicates (e.g. C:\Clarion\...\ZipClassTesting.clw
        // when F:\Playground\ZipTest\ZipClassTesting.clw is already included)
        const alwaysIncludeNames = new Set<string>(
            [...alwaysInclude].map(u => path.basename(decodeURIComponent(u)).toLowerCase())
        );

        if (solutionManager?.solution?.projects?.length) {
            const allFiles: string[] = [...alwaysInclude];

            // Scope search to the project that declares the symbol.
            // Global symbols are visible only within their own program unit (project) —
            // searching all 40 projects for a symbol declared in project X is wrong.
            const declPath = decodeURIComponent(symbolInfo.location.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
            const declProject = solutionManager.findProjectForFile(declPath); // #894: the full path, so a same-named file in another project is not taken

            if (declProject) {
                for (const sourceFile of declProject.sourceFiles) {
                    const fullPath = path.isAbsolute(sourceFile.relativePath) ? sourceFile.relativePath : path.join(declProject.path, sourceFile.relativePath);
                    const uri = `file:///${fullPath.replace(/\\/g, '/')}`;
                    const basename = path.basename(fullPath).toLowerCase();
                    if (!alwaysInclude.has(uri) && !alwaysIncludeNames.has(basename)) {
                        allFiles.push(uri);
                    }
                }
                // #330 tier 2: an exported procedure's references span the
                // defining project AND every consuming project. The defining
                // project comes from the DECLARATION SHAPE (a consumer-side
                // hunt lands here with declProject = the consumer, and its
                // re-declaration's MODULE('x.dll') names the real definer).
                if (crossProjectDll && symbolInfo.type === 'PROCEDURE') {
                    const word330 = symbolInfo.searchWord ?? symbolInfo.originalWord ?? symbolInfo.token.value;
                    const defining330 = this.resolveDllDefiningProject(symbolInfo.location.uri, symbolInfo.location.line)
                        ?? (declProject as unknown as DllProjectLike);
                    this.expandDllExportFamily(word330, defining330, allFiles);
                }

                const linkOnly = this.addLinkOnlyImplementations(allFiles, alwaysInclude, alwaysIncludeNames, declProject.path);
                const includedFiles = this.addIncludedFiles(allFiles, alwaysIncludeNames, symbolInfo.token.value); // #559 — the word the scan loop searches
                logger.test(`[FAR] #559: ${includedFiles} include file(s) mention the name`);
                logger.test(`[FAR] Scope="${scopeType}" → project "${declProject.name}", ${allFiles.length} file(s) to search (${linkOnly} LINK-only implementation(s), #523)`);
                return allFiles;
            }

            // #926: a procedure of a PROGRAM no project owns, asked from one of its modules. As
            // in widenToProgramCallers the program's own files are searched, on reach alone;
            // every project held the same-named procedures of other programs, unfiltered.
            if (symbolInfo.type === 'PROCEDURE' && graph.isBuilt && graph.getIncludingFiles(declPath).length === 0) {
                const ownFiles = this.unownedProgramFiles(symbolInfo.location.uri);
                if (ownFiles) {
                    const have = new Set(allFiles.map(ReferencesProvider.searchSetKey));
                    for (const uri of ownFiles) {
                        const key = ReferencesProvider.searchSetKey(uri);
                        if (have.has(key)) continue;
                        have.add(key);
                        allFiles.push(uri);
                        gained?.add(key);
                    }
                    logger.test(`[FAR] Scope="${scopeType}" → a PROGRAM no project owns, ${allFiles.length} file(s) of its own (#926)`);
                    return allFiles;
                }
            }

            // Fallback: declaration not in any known project source list (e.g. INCLUDE-only symbol).
            // Search all project files so cross-project INCLUDE references are found.
            for (const project of solutionManager.solution.projects) {
                for (const sourceFile of project.sourceFiles) {
                    const fullPath = path.isAbsolute(sourceFile.relativePath) ? sourceFile.relativePath : path.join(project.path, sourceFile.relativePath);
                    const uri = `file:///${fullPath.replace(/\\/g, '/')}`;
                    const basename = path.basename(fullPath).toLowerCase();
                    if (!alwaysInclude.has(uri) && !alwaysIncludeNames.has(basename)) {
                        allFiles.push(uri);
                    }
                }
            }
            const linkOnlyAll = this.addLinkOnlyImplementations(allFiles, alwaysInclude, alwaysIncludeNames, undefined);
            const includedAll = this.addIncludedFiles(allFiles, alwaysIncludeNames, symbolInfo.token.value); // #559 — the word the scan loop searches
            logger.test(`[FAR] #559: ${includedAll} include file(s) mention the name`);
            logger.test(`[FAR] Scope="${scopeType}" → global (no declaring project found), solution has ${solutionManager.solution.projects.length} project(s), ${allFiles.length} file(s) to search (${linkOnlyAll} LINK-only implementation(s), #523)`);
            return allFiles;
        }

        const noSolutionFiles = this.getNoSolutionConnectedFiles(alwaysInclude, currentDocument);
        logger.test(`[FAR] Scope="${scopeType}" → global but NO solution loaded, searching ${noSolutionFiles.length} connected file(s)`);

        return noSolutionFiles;
    }

    /**
     * #330 tier 2 — resolve the DEFINING project for a MAP declaration.
     * A declaration inside MODULE('x.dll'|'x.lib') maps the library basename
     * to the project whose main source is `<base>.clw` (the #299 pattern —
     * verified 1:1 against projectReferences on the real-solution substrate);
     * any other declaration belongs to the project owning the declaring file.
     * Third-party DLLs (no in-solution project) resolve to null.
     */
    private resolveDllDefiningProject(declUri: string, declLine: number): DllProjectLike | null {
        const solutionManager = SolutionManager.getInstance();
        if (!solutionManager?.solution?.projects?.length) return null;

        const tokens = this.getTokensForUri(declUri);
        const declTok = tokens?.find(t =>
            t.line === declLine &&
            t.parent !== undefined &&
            t.parent.type === TokenType.Structure &&
            t.parent.value.toUpperCase() === 'MODULE' &&
            t.parent.referencedFile !== undefined);
        const moduleRef = declTok?.parent?.referencedFile;

        if (moduleRef) {
            const ext = path.extname(moduleRef).toLowerCase();
            if (ext === '.dll' || ext === '.lib') {
                const base = path.basename(moduleRef, path.extname(moduleRef)).toLowerCase();
                return (solutionManager.solution.projects as DllProjectLike[]).find(p =>
                    (p.sourceFiles || []).some(sf => sf?.name && sf.name.toLowerCase() === `${base}.clw`)) ?? null;
            }
        }

        const declPath = decodeURIComponent(declUri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
        return (solutionManager.findProjectForFile?.(declPath) as DllProjectLike | undefined) ?? null;
    }

    /**
     * #330 tier 2 — when `word` is a plain procedure exported from
     * `defining`'s .exp (lazy, mtime-validated ExpExportIndex — never parsed
     * at solution load), extend `files` with the defining project's sources
     * plus every CONSUMER project's sources. Consumers come from the reverse
     * projectReferences lookup — data already cached at load, verified ≡ the
     * MODULE('x.dll') import set on the real 43-project substrate. Consumer
     * files are pre-pruned via ReferenceCountIndex.mayContain (safe-prune:
     * unknown/unbuilt answers true). Returns true when the expansion applied.
     */
    private expandDllExportFamily(word: string, defining: DllProjectLike, files: string[]): boolean {
        if (!word || !ExpExportIndex.getInstance().isExportedProcedure(defining, word)) return false;
        const solutionManager = SolutionManager.getInstance();
        if (!solutionManager?.solution?.projects?.length) return false;

        const refIdx = ReferenceCountIndex.getInstance();
        const seen = new Set(files.map(u => decodeURIComponent(u).toLowerCase()));
        const push = (project: DllProjectLike, prune: boolean) => {
            for (const sf of project.sourceFiles || []) {
                if (!sf?.relativePath) continue;
                const fullPath = path.isAbsolute(sf.relativePath) ? sf.relativePath : path.join(project.path, sf.relativePath);
                if (prune && !refIdx.mayContain(fullPath, word)) continue;
                const uri = `file:///${fullPath.replace(/\\/g, '/')}`;
                const key = decodeURIComponent(uri).toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                files.push(uri);
            }
        };

        push(defining, false);
        const defNameLower = defining.name.toLowerCase();
        for (const p of solutionManager.solution.projects as DllProjectLike[]) {
            if (p === defining) continue;
            if ((p.projectReferences || []).some(r => r?.name && r.name.toLowerCase() === defNameLower)) {
                push(p, true);
            }
        }
        logger.test(`[FAR] #330: "${word}" exported from ${defining.name} → DLL family spans ${files.length} file(s)`);
        return true;
    }

    private getNoSolutionConnectedFiles(seedUris: Set<string>, currentDocument: TextDocument): string[] {
        const graph = FileRelationshipGraph.getInstance();
        graph.ensureNoSolutionGraphForDocument(currentDocument);
        if (!graph.isBuilt) {
            return [...seedUris];
        }

        const results = new Set<string>(seedUris);
        const visited = new Set<string>();
        const queue: string[] = [...seedUris].map(uri =>
            decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\')
        );

        const enqueueFsPath = (filePath: string | undefined) => {
            if (!filePath) return;
            const uri = fsPathToUri(filePath);
            if (!results.has(uri)) {
                results.add(uri);
            }
            const norm = filePath.toLowerCase().replace(/\\/g, '/');
            if (!visited.has(norm)) {
                queue.push(filePath.replace(/\//g, '\\'));
            }
        };

        while (queue.length > 0) {
            const current = queue.shift()!;
            const normCurrent = current.toLowerCase().replace(/\\/g, '/');
            if (visited.has(normCurrent)) continue;
            visited.add(normCurrent);

            const programFile = graph.getProgramFile(current);
            if (programFile) {
                enqueueFsPath(programFile);
                for (const memberFile of graph.getMemberFiles(programFile)) {
                    enqueueFsPath(memberFile);
                }
            }

            for (const memberFile of graph.getMemberFiles(current)) {
                enqueueFsPath(memberFile);
            }

            for (const edge of graph.getReverseIncludes(current)) {
                enqueueFsPath(edge.fromFile);
            }

            for (const edge of graph.getForwardEdges(current)) {
                if (edge.type === 'IMPLICIT_INCLUDE') continue;
                enqueueFsPath(edge.toFile);
            }
        }

        return Array.from(results);
    }

    /**
     * Returns true if the given file URI contains a MEMBER statement,
     * indicating it is a member file of a Clarion program (not a standalone program).
     */
    /**
     * #524 — the files that can see data declared at global level in `declaringPath`:
     * the file itself, every file that INCLUDEs it (walking upward, since a global .inc
     * may be included by another .inc the PROGRAM includes), and the MEMBER modules of
     * every program reached that way. A file included only by a MEMBER module yields
     * that module and nothing else, which is module data's visibility.
     */
    private programGlobalSearchSet(declaringPath: string, declaringUri: string): string[] {
        const graph = FileRelationshipGraph.getInstance();
        const out = new Set<string>([declaringUri]);
        const seen = new Set<string>();
        const queue: { file: string; depth: number }[] = [{ file: declaringPath, depth: 0 }];
        const MAX_INCLUDE_DEPTH = 8;
        while (queue.length > 0) {
            const { file, depth } = queue.shift()!;
            const key = file.replace(/\\/g, '/').toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            for (const memberFsPath of graph.getMemberFiles(file)) {
                out.add(fsPathToUri(memberFsPath.replace(/\//g, '\\')));
            }
            if (depth >= MAX_INCLUDE_DEPTH) continue;
            for (const includer of graph.getIncludingFiles(file)) {
                out.add(fsPathToUri(includer.replace(/\//g, '\\')));
                queue.push({ file: includer, depth: depth + 1 });
            }
        }
        return [...out];
    }

    private isMemberFile(uri: string): boolean {
        try {
            const tokens = this.getTokensForUri(uri);
            if (tokens.some(t => t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'MEMBER')) return true;
            // #893: a module headed by an INCLUDEd shim (`INCLUDE('member.clw')`) has no MEMBER
            // token of its own; the graph records the MEMBER edge on the shim, so such a module is
            // recognised only once the graph is built (before that it reads as it did before #893).
            const graph = FileRelationshipGraph.getInstance();
            return graph.isBuilt &&
                graph.getModuleProgram(decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\')) !== undefined;
        } catch {
            return false;
        }
    }

    /**
     * Returns true if the given line in the file is a MAP/MODULE procedure declaration
     * (i.e. a PROCEDURE keyword with MapProcedure subType on that line).
     * Used to detect when a 'module'-scoped symbol is actually a procedure that can
     * be called from any MEMBER file in the program.
     */
    private isProcedureDeclaration(uri: string, line: number): boolean {
        try {
            const tokens = this.getTokensForUri(uri);
            return tokens.some(t =>
                t.line === line &&
                TokenHelper.isProcedureOrFunction(t) &&
                (t.subType === TokenType.MapProcedure ||
                 t.subType === TokenType.GlobalProcedure ||
                 t.subType === TokenType.MethodDeclaration)
            );
        } catch {
            return false;
        }
    }

    /**
     * Find all matching token locations in a single file for a plain symbol.
     */
    private findReferencesInFile(
        fileUri: string,
        searchWord: string,
        symbolInfo: SymbolInfo,
        includeDeclaration: boolean,
        fieldPrefixes?: Set<string>,
        ignoreLineScope?: boolean,
        overloadFilter?: OverloadFilter,
        currentDocument?: TextDocument
    ): Location[] {
        const locations: Location[] = [];
        const searchWordLower = searchWord.toLowerCase();

        try {
            const tokens = this.getTokensForUri(fileUri);
            if (!tokens || tokens.length === 0) return locations;

            // For overload distinction (fe254d6f): pre-build the set of lines
            // that are procedure declarations / implementations + lazily-loaded
            // file-line text for signature lookup. Used to classify each match
            // as "decl/impl line" (filter via signaturesMatch) vs "call site"
            // (no per-match filter — call-site type-aware filtering is P2b).
            const procedureSubTypesForFilter = new Set<TokenType>([
                TokenType.GlobalProcedure,
                TokenType.MapProcedure,
                TokenType.MethodDeclaration,
                TokenType.MethodImplementation
            ]);
            const procedureDeclLines: Set<number> = new Set();
            if (overloadFilter) {
                for (const t of tokens) {
                    if (TokenHelper.isProcedureOrFunction(t) &&
                        t.subType !== undefined &&
                        procedureSubTypesForFilter.has(t.subType)) {
                        procedureDeclLines.add(t.line);
                    }
                }
            }
            // Lazily-loaded line text of this file, the text its tokens came from: the current
            // document, else an open buffer, else the disk. Read for signaturesMatch lookups and
            // for a bare field hit's dotted-tail check (#901).
            let candidateFileLines: string[] | null | undefined;
            const getCandidateFileLines = (): string[] | null => {
                if (candidateFileLines !== undefined) return candidateFileLines;
                const text = currentDocument && currentDocument.uri === fileUri
                    ? currentDocument.getText()
                    : this.tokenCache.getDocumentText(fileUri) ?? this.readFileTextForUri(fileUri);
                candidateFileLines = text === null ? null : text.split(/\r?\n/);
                return candidateFileLines;
            };

            const scopeType = symbolInfo.scope.type;
            // A field of a GROUP or QUEUE that is not field-scoped (one declared in a procedure)
            // is reached as `Group.Field`: those accesses name it only through that group.
            const dotQualifier = scopeType !== 'field'
                ? this.structureFieldQualifier(symbolInfo.token, () => this.getTokensForUri(symbolInfo.location.uri))
                : undefined;
            let startLine = 0;
            let endLine = Number.MAX_SAFE_INTEGER;

            if (!ignoreLineScope && (scopeType === 'local' || scopeType === 'parameter' || scopeType === 'routine')) {
                // Local MAP procedures (type='PROCEDURE') are callable from method implementations
                // of locally-defined classes, which live outside the parent procedure's line range.
                // Skip the line-range restriction so those call sites are found.
                const isLocalProcDecl = scopeType === 'local' && symbolInfo.type === 'PROCEDURE';
                if (!isLocalProcDecl) {
                    const scopeToken = symbolInfo.scope.token;
                    startLine = scopeToken.line;
                    endLine = scopeToken.finishesAt ?? Number.MAX_SAFE_INTEGER;
                }
            }

            // Build valid line ranges: base scope range + any locally-declared class method impl ranges.
            // Locally-declared classes (e.g. ThisWindow CLASS(WindowManager) declared inside a procedure)
            // have their method implementations outside the parent procedure's finishesAt, so we extend
            // the search to include those implementation bodies.
            let validLineRanges: Array<[number, number]> = [[startLine, endLine]];

            if (startLine > 0 || endLine < Number.MAX_SAFE_INTEGER) {
                const scopeToken = symbolInfo.scope.token;
                if (TokenHelper.isProcedureOrFunction(scopeToken)) {
                    // Collect locally-declared CLASS names from the data section of the parent procedure.
                    // Data section is between the procedure line and the CODE execution marker.
                    const dataEndLine = scopeToken.executionMarker?.line ?? endLine;
                    const localClassNames = new Set<string>();
                    for (const t of tokens) {
                        if (t.type === TokenType.Structure &&
                            t.subType === TokenType.Class &&
                            t.line > startLine && t.line < dataEndLine &&
                            t.label) {
                            localClassNames.add(t.label.toLowerCase());
                        }
                    }

                    if (localClassNames.size > 0) {
                        for (const t of tokens) {
                            if (TokenHelper.isProcedureOrFunction(t) &&
                                t.subType === TokenType.MethodImplementation &&
                                t.label &&
                                t.line > endLine) {
                                // Method impl labels are 2-part (ClassName.MethodName) for locally-declared
                                // class methods. Extract the class name from the first segment.
                                const dotIdx = t.label.indexOf('.');
                                const implClassName = dotIdx > 0
                                    ? t.label.substring(0, dotIdx).toLowerCase()
                                    : '';
                                if (implClassName && localClassNames.has(implClassName)) {
                                    // Guard against cross-contamination: if another GlobalProcedure starts
                                    // between our scope end and this impl, the impl belongs to that later
                                    // procedure, not to our scope procedure.
                                    const hasInterveningProc = tokens.some(tp =>
                                        TokenHelper.isProcedureOrFunction(tp) &&
                                        tp.subType === TokenType.GlobalProcedure &&
                                        tp.line > endLine && tp.line < t.line
                                    );
                                    if (!hasInterveningProc) {
                                        validLineRanges.push([t.line, t.finishesAt ?? Number.MAX_SAFE_INTEGER]);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            const declarationLine = symbolInfo.location.line;
            const declarationUri = symbolInfo.location.uri;
            // A field of a PRE()'d structure is reached as `Pre:Field` or `Struct.Field` (#845), one of
            // a PRE-less structure only as `Struct.Field` (#350): a bare word is never the field. A
            // PRE-less GROUP declared in a procedure is searched with the procedure's scope
            // (dotQualifier), not 'field', and follows the same rule.
            const fieldQualifiedOnly = (scopeType === 'field' &&
                (!!(symbolInfo.token.structurePrefix || symbolInfo.scope.token?.structurePrefix) ||
                 TokenHelper.requiresDotQualification(symbolInfo.token))) ||
                (!!dotQualifier && TokenHelper.requiresDotQualification(symbolInfo.token));

            // #970 — the labels of the structures that declare the field, innermost first.
            const ownStructureLabels = new Set<string>();
            for (let p = symbolInfo.token.parent; p && p.type === TokenType.Structure; p = p.parent) {
                if (p.label) ownStructureLabels.add(p.label.toLowerCase());
            }

            // #268 — lazily-built per-file classifier context for call-site
            // overload filtering (only when this file actually contains a call).
            let callSiteCtx: ClassifierContext | null = null;
            let callSiteClassifier: CallSiteArgumentClassifier | null = null;

            for (let i = 0; i < tokens.length; i++) {
                const token = tokens[i];
                if (!validLineRanges.some(([s, e]) => token.line >= s && token.line <= e)) continue;
                if (token.type === TokenType.Comment || token.type === TokenType.String) continue;

                let matchStart = token.start;
                let matchLength = token.value.length;

                if (token.value.toLowerCase() === searchWordLower) {
                    // A structure keyword (`Window WINDOW(...)`, a MAP block) is the keyword, not a
                    // reference to a variable spelled like it: the structure's name is its own Label.
                    // Nor is a CODE or DATA statement standing alone on its line; `Code = 1` is a reference.
                    if (token.type === TokenType.Structure) continue;
                    if (token.type === TokenType.ExecutionMarker &&
                        isBareExecutionMarker(token, line => tokensOnLine(tokens, line))) continue;
                    // Exact match — for field scope, skip other structure field declarations
                    // (col-0 Label with a parent Structure) that are not the declaration line itself
                    if (scopeType === 'field' &&
                        token.start === 0 &&
                        token.parent !== undefined &&
                        !(fileUri === declarationUri && token.line === declarationLine)) {
                        continue;
                    }
                    // The declaration's own label. #970: only the label, not the same word elsewhere
                    // on its line (`Total LIKE(Total)` names another variable in the parentheses).
                    const isDeclarationLabel = fileUri === declarationUri && token.line === declarationLine &&
                        token.start === symbolInfo.location.character;
                    // #845 — a field reached only qualified (fieldQualifiedOnly, above): a bare word
                    // spelled like it is some other variable. A prefix the tokenizer split off
                    // (`LONGPREFIX` `:` `Answer`, #600) is still the field's.
                    if (fieldQualifiedOnly && !isDeclarationLabel &&
                        !this.isOwnQualifiedTail(tokens, i, fieldPrefixes, () => getCandidateFileLines()?.[token.line])) {
                        continue;
                    }
                    // #970 — and a dotted tail is the field only through one of its own
                    // structures: `Outer.Inner.Total` is not the `Total` of `Sums GROUP`.
                    if (dotQualifier && fieldQualifiedOnly && !isDeclarationLabel &&
                        !this.dotTailThroughOwnStructure(getCandidateFileLines()?.[token.line], token.start, ownStructureLabels)) {
                        continue;
                    }
                    // #487 — and for a NON-field symbol (a local, module or global), a col-0
                    // declaration that is a field of a PRE()'d or PRE-less structure is a
                    // different symbol: `fq:loc` is only ever reached through its qualifier,
                    // so it is not a reference to the bare local `loc` and must not be listed.
                    if (scopeType !== 'field' &&
                        token.start === 0 &&
                        (token.structurePrefix || SymbolFinderService.requiresDotQualification(token)) &&
                        !(fileUri === declarationUri && token.line === declarationLine)) {
                        continue;
                    }
                    // #975 — nor is the label of a member of a CLASS or an INTERFACE: a member is
                    // reached only through its object, never by the bare word.
                    if (scopeType !== 'field' && token.start === 0 && !isDeclarationLabel &&
                        isClassMemberLabel(tokens, token)) {
                        continue;
                    }
                    // #975 — nor the tail of a chain: `Crate.Dims.Wide` arrives as `Crate.Dims` and
                    // a bare `Wide` right after the dot, which is the field of the class's GROUP,
                    // never a global or local spelled like it. (A field searched with its own
                    // qualifier is judged by dotTailThroughOwnStructure, above.)
                    if (scopeType !== 'field' && !dotQualifier && token.start > 0 &&
                        getCandidateFileLines()?.[token.line]?.charAt(token.start - 1) === '.') {
                        continue;
                    }
                    // #827 — the tail of a colon type in a declaration (`*HTTP:Answer answer`
                    // arrives as `*HTTP` ':' `Answer` `answer`) is the type, not a reference.
                    if (this.isColonTypeTail(tokens, i)) continue;
                } else if (token.type === TokenType.ReferenceVariable &&
                           token.value.toLowerCase() === '&' + searchWordLower) {
                    // &TypeName reference-variable declaration: e.g. "Behavior &StandardBehavior,PRIVATE"
                    matchStart = token.start + 1; // skip the leading '&'
                    matchLength = searchWord.length;
                } else if (token.type === TokenType.PointerParameter &&
                           token.value.replace(/^\*\s*/, '').toLowerCase() === searchWordLower) {
                    // #561 — *TypeName pointer parameter in a prototype: "Init PROCEDURE(*ctThing pThing)".
                    // One token covers the star, any spaces after it and the type name.
                    matchStart = token.start + (token.value.length - searchWord.length);
                    matchLength = searchWord.length;
                } else if (scopeType === 'field' && (token.type === TokenType.StructureField || token.type === TokenType.Class)) {
                    // Field reference via dot-notation: "QZipF.version" when searching for "version"
                    const dotIndex = token.value.lastIndexOf('.');
                    if (dotIndex >= 0 && token.value.substring(dotIndex + 1).toLowerCase() === searchWordLower) {
                        matchStart = token.start + dotIndex + 1;
                        matchLength = searchWord.length;
                    } else {
                        continue;
                    }
                } else if (scopeType === 'field' && fieldPrefixes && fieldPrefixes.size > 0) {
                    // PRE:field notation — e.g. "QDir:version" where QDir is PRE() of the queue
                    const colonIndex = token.value.lastIndexOf(':');
                    if (colonIndex > 0) {
                        const prefix = token.value.substring(0, colonIndex);
                        const field = token.value.substring(colonIndex + 1);
                        if (field.toLowerCase() === searchWordLower && fieldPrefixes.has(prefix.toLowerCase())) {
                            matchStart = token.start + colonIndex + 1;
                            matchLength = searchWord.length;
                        } else {
                            continue;
                        }
                    } else {
                        continue;
                    }
                } else if (dotQualifier && token.type === TokenType.StructureField &&
                           this.isQualifiedFieldAccess(token.value, dotQualifier, searchWordLower)) {
                    // `Tally.Rows` when searching for the field Rows of `Tally GROUP`
                    matchStart = token.start + token.value.length - searchWord.length;
                    matchLength = searchWord.length;
                } else if (token.type === TokenType.StructureField || token.type === TokenType.Class) {
                    // Object prefix of a StructureField: "st.SetValue" when searching for "st"
                    const dotIndex = token.value.indexOf('.');
                    if (dotIndex > 0 && token.value.substring(0, dotIndex).toLowerCase() === searchWordLower) {
                        matchLength = dotIndex;
                    } else {
                        continue;
                    }
                } else if (token.label?.toLowerCase() === searchWordLower &&
                           token.value.toLowerCase() !== searchWordLower &&
                           !TokenHelper.isProcedureOrFunction(token) &&
                           token.type !== TokenType.Structure) {
                    // MAP shorthand / structure label: the Structure/Procedure token itself carries
                    // label="ZipQueueType" but the Label token on the same line already matches.
                    matchLength = token.label!.length;
                } else if (searchWordLower.includes(':') &&
                           searchWordLower.endsWith(':' + token.value.toLowerCase())) {
                    // #600: a colon-qualified name arrives as ONE token or SEVERAL depending on how
                    // long its prefix is. StructurePrefix caps the prefix at eight characters
                    // (`[A-Z][A-Z0-9_]{0,7}`), so an indented `GLO:Init` is a single token whose
                    // value matches above, while `CommonLib:Init` — nine — splits into
                    // Variable(CommonLib) ':' Function(Init) and matches nothing. The declaration is
                    // unaffected because a name at column 0 is one Label whatever its length, which
                    // is why the symbol resolved correctly and only its CALL SITES went missing.
                    //
                    // The endsWith test above is a cheap reject before the backward walk, which only
                    // then rejoins the chain. Same helper as #597's classifier fix — one name
                    // arriving as several tokens is one bug, not one per consumer.
                    const prefixed = resolvePrefixedName(tokens, i);
                    if (prefixed.name.toLowerCase() !== searchWordLower) continue;
                    matchStart = prefixed.start;
                    matchLength = prefixed.name.length;
                } else if (searchWordLower.endsWith(':') && token.value === ':' && i > 0 &&
                           tokens[i - 1].line === token.line &&
                           tokens[i - 1].start + tokens[i - 1].value.length === token.start) {
                    // #929 — a name that ends in a colon (`Name:`, a label may) is one Label at
                    // column 0 and, indented, the name and then the `:` welded to it. The call
                    // `  Name:` is the name ending at the token before, plus this colon. A name
                    // ending in two colons is rejoined by the branch above.
                    // The name must end at this colon: `Name:Field`, a longer name with the
                    // same first two tokens, is a prefixed variable and no call.
                    const after = tokens[i + 1];
                    if (after && after.line === token.line && after.start === token.start + 1 &&
                        /^[A-Za-z0-9_:]/.test(after.value)) continue;
                    const prefixed = resolvePrefixedName(tokens, i - 1);
                    if ((prefixed.name + ':').toLowerCase() !== searchWordLower) continue;
                    matchStart = prefixed.start;
                    matchLength = prefixed.name.length + 1;
                } else {
                    continue;
                }

                if (!includeDeclaration && fileUri === declarationUri && token.line === declarationLine) continue;

                // OverloadFilter: skip wrong-overload decl/impl matches via type-aware
                // signaturesMatch (fe254d6f). Bare references with no parens pass through.
                if (overloadFilter && overloadFilter.declSignature && procedureDeclLines.has(token.line)) {
                    const lines = getCandidateFileLines();
                    const candidateSig = lines ? logicalLine(lines, token.line).trim() : undefined; // #994: continued with `|`
                    if (!candidateSig || !this.overloadResolver.signaturesMatch(overloadFilter.declSignature, candidateSig)) {
                        continue;
                    }
                }

                // #268 — type-aware CALL-SITE filtering (mirrors the member path's
                // isCompatibleCallSite): arity band first (default-aware bounds from
                // the filter), then classify the call's arguments against the sibling
                // overload signatures. Conservative bias (Mark's pick (b)): a call
                // the classifier can't disambiguate stays INCLUDED — false-positive
                // over false-negative for rename safety. Decl/impl lines never reach
                // here as calls: countCallArgsFromTokens needs `(` as the next
                // significant token, and `name PROCEDURE(` has the keyword between.
                if (overloadFilter && !procedureDeclLines.has(token.line)) {
                    const argCount = this.countCallArgsFromTokens(tokens, i);
                    if (argCount >= 0) {
                        if (argCount < overloadFilter.minArgs || argCount > overloadFilter.maxArgs) continue;
                        const cands = overloadFilter.candidates;
                        if (cands && cands.length > 1) {
                            if (!callSiteCtx) {
                                const fileVarIndex = this.scopeTypeIndex.buildFileVarTypeIndex(tokens);
                                callSiteCtx = {
                                    resolveSymbolType: (name, line) =>
                                        this.scopeTypeIndex.lookupVarTypeAtLine(fileVarIndex, null, line, name.toLowerCase())
                                };
                                callSiteClassifier = new CallSiteArgumentClassifier();
                            }
                            const args = callSiteClassifier!.classifyArguments(tokens, i, callSiteCtx);
                            if (args) {
                                const result = this.overloadResolver.findOverloadByArgClassifications(
                                    args, cands.map(c => c.signature));
                                if (!result.matchedAll && result.matchedIndex >= 0 &&
                                    cands[result.matchedIndex].declarationLine !== overloadFilter.declarationLine) {
                                    continue; // call site belongs to a different overload
                                }
                            }
                        }
                    }
                }

                locations.push(Location.create(
                    fileUri,
                    Range.create(token.line, matchStart, token.line, matchStart + matchLength)
                ));
            }
        } catch (error) {
            logger.error(`❌ Error searching ${fileUri}: ${error instanceof Error ? error.message : String(error)}`);
        }

        return locations;
    }

    /**
     * The lower-cased label of the GROUP, QUEUE, FILE or RECORD that declares `declToken`
     * as a field, or undefined when it is not such a field. A structure with the TYPE
     * attribute is excluded: its fields are reached through the variables declared with
     * it (`MyQ.Field` for `MyQ QUEUE(BaseQ)`), never through its own label.
     */
    private structureFieldQualifier(declToken: Token, getDeclTokens: () => Token[]): string | undefined {
        const parent = declToken.parent;
        if (declToken.type !== TokenType.Label || !parent?.label) return undefined;
        if (parent.type !== TokenType.Structure) return undefined;
        if (!LABEL_QUALIFIED_STRUCTURES.has(parent.value.toUpperCase())) return undefined;
        return isTypeStructure(getDeclTokens(), parent) ? undefined : parent.label.toLowerCase();
    }

    /**
     * #970 - whether the word at `start` of `lineText` may be the field declared in the structures
     * labelled `structureLabels` (lower case). A word reached through a dot is the field only when
     * the name before the dot is one of those structures: `Outer.Inner.Total` is not the `Total`
     * of `Sums GROUP`. A word with no dot before it, on a line not known, or behind a dot whose
     * name cannot be read is kept, for the other checks to judge.
     */
    private dotTailThroughOwnStructure(lineText: string | undefined, start: number, structureLabels: Set<string>): boolean {
        const receiver = receiverBeforeDot(lineText, start);
        if (!receiver) return true;
        // A prefixed receiver (`PER:Addr.Street`) names its structure after the colon.
        return structureLabels.has(receiver.substring(receiver.lastIndexOf(':') + 1).toLowerCase());
    }

    /**
     * #970 - the field declared as `word` on the line of `position`, the cursor on its label, as
     * the symbol to search for: the field's own token, in the scope of its outermost structure
     * (global, module or local), so the search names it through its structure (`Sums.Total`).
     * Null when the word there is no field of a structure reached by its label
     * (structureFieldQualifier), or the structure does not resolve to itself.
     */
    private async ownStructureFieldSymbol(word: string, document: TextDocument, tokens: Token[],
                                          position: { line: number; character: number }): Promise<SymbolInfo | null> {
        const line = position.line;
        const label = ownStructureFieldLabel(tokens, line, position.character, word);
        // A field of a TYPE structure is reached through the variables declared with it.
        if (!label || !this.structureFieldQualifier(label, () => tokens)) return null;
        let outer = label.parent!;
        while (outer.parent?.type === TokenType.Structure) outer = outer.parent;
        if (!outer.label) return null;
        const owner = await this.symbolFinder.findSymbol(outer.label, document, { line: outer.line, character: 0 });
        if (!owner || owner.location.line !== outer.line ||
            toCanonicalUri(owner.location.uri).toLowerCase() !== toCanonicalUri(document.uri).toLowerCase()) {
            return null;
        }
        const type = tokensOnLine(tokens, line).find(t => t.start > label.start)?.value ?? owner.type;
        return {
            token: label,
            type,
            scope: owner.scope,
            location: { uri: document.uri, line, character: label.start },
            originalWord: word,
            searchWord: word,
        };
    }

    /**
     * Whether a dotted StructureField token (`Tally.Rows`, `Outer.Tally.Rows`)
     * accesses the field `fieldLower` through the structure labelled `qualifierLower`:
     * the last segment is the field and the one before it is that structure.
     */
    private isQualifiedFieldAccess(value: string, qualifierLower: string, fieldLower: string): boolean {
        // #970: a space may stand before the dot (`Plain .Total` is one token).
        const segments = value.toLowerCase().split('.').map(s => s.trim());
        return segments.length >= 2 &&
            segments[segments.length - 1] === fieldLower &&
            segments[segments.length - 2] === qualifierLower;
    }

    /**
     * #827 — whether `tokens[index]` is the last part of a colon-qualified TYPE name in a
     * declaration, so it can never be a reference to a variable of the same name.
     *
     * A colon type the tokenizer does not keep whole arrives as `<link> ':' <tail>`:
     * `*HTTP:Answer answer` is PointerParameter(`*HTTP`) ':' Variable(`Answer`)
     * Variable(`answer`). The tail is a type when the chain opens with a `*` or `&`
     * type marker, or when a name follows it directly (`TYPE:Name param`) — a
     * qualified name used as a value (`PRE:Field = 1`) is followed by an operator,
     * a delimiter or nothing, and keeps matching as before.
     */
    private isColonTypeTail(tokens: Token[], index: number): boolean {
        const token = tokens[index];
        const colon = tokens[index - 1];
        if (!colon || colon.value !== ':' || colon.line !== token.line || colon.start + 1 !== token.start) return false;

        // Walk back over `<link> ':'` pairs welded together on this line to the chain's first link.
        let j = index - 1;
        let first: Token | undefined;
        while (j >= 1) {
            const sep = tokens[j];
            const link = tokens[j - 1];
            if (sep.value !== ':' || sep.line !== token.line || link.line !== token.line ||
                link.start + link.value.length !== sep.start) break;
            first = link;
            j -= 2;
        }
        if (!first) return false;
        if (first.type === TokenType.PointerParameter || first.type === TokenType.ReferenceVariable) return true;

        const next = tokens[index + 1];
        return !!next && next.line === token.line && next.start > token.start + token.value.length &&
            (next.type === TokenType.Variable || next.type === TokenType.Label);
    }

    /**
     * #845 — whether `tokens[index]`, a bare field name, is the tail of a qualified name: one of
     * the field's own prefixes split off by the tokenizer (`LONGPREFIX` `:` `Answer`), or a
     * `.` right before it (`Struct` `.` `Field`). Either way it is the field, not a namesake.
     * The tokenizer drops the last dot of a longer chain (`SELF.Grp.Field` arrives as
     * `SELF.Grp` `Field`), so the dot is also looked for in the token's line, which `getLineText`
     * reads only when the tokens have not settled it.
     */
    private isOwnQualifiedTail(tokens: Token[], index: number, fieldPrefixes?: Set<string>,
                               getLineText?: () => string | undefined): boolean {
        const token = tokens[index];
        const before = tokens[index - 1];
        if (before && before.line === token.line && before.value === '.' &&
            before.start + 1 === token.start) {
            return true;
        }
        const prefixed = resolvePrefixedName(tokens, index);
        if (prefixed.startIndex !== index) {
            const prefix = prefixed.name.substring(0, prefixed.name.length - token.value.length - 1).toLowerCase();
            if (fieldPrefixes?.has(prefix)) return true;
        }
        return receiverBeforeDot(getLineText?.(), token.start) !== undefined;
    }

    /**
     * Collect all PRE prefixes that reference fields of the same structure as the given field.
     *
     * Strategy:
     * 1. The field token itself may carry structurePrefix (from DocumentStructure).
     * 2. Also find variables in the current file (and searched files) declared as the
     *    same queue/group type (parent structure label) and collect their prefixes.
     *
     * Returns a Set of lowercase prefix strings (e.g. {"qdir", "qzipf"}).
     */
    private collectFieldPrefixes(symbolInfo: SymbolInfo, document: TextDocument): Set<string> {
        const prefixes = new Set<string>();

        // 1. Direct prefix from the field token (set by DocumentStructure/StructureProcessor)
        const directPrefix = symbolInfo.token.structurePrefix;
        if (directPrefix) {
            prefixes.add(directPrefix.toLowerCase());
        }

        // 2. The parent structure token's prefix
        const parentStructureToken = symbolInfo.scope.token; // set to fieldToken.parent! in findStructureField
        if (parentStructureToken?.structurePrefix) {
            prefixes.add(parentStructureToken.structurePrefix.toLowerCase());
        }

        // 3. Find any variables declared as the same structure type (e.g. QZipF QUEUE(ZipQueueType))
        //    and collect their prefixes too. Search declaration file tokens.
        try {
            const declTokens = this.getTokensForUri(symbolInfo.location.uri);
            const parentLabel = parentStructureToken?.label?.toLowerCase();

            for (let i = 0; i < declTokens.length; i++) {
                const t = declTokens[i];
                if (t.type === TokenType.Structure && t.structurePrefix && t.label && parentLabel) {
                    // Match variables whose type references the parent structure label: by name, or
                    // as the type argument of `Tq QUEUE(TotQ),PRE(TQ)`.
                    const open = declTokens[i + 1];
                    const typeArg = open?.value === '(' && open.line === t.line ? declTokens[i + 2] : undefined;
                    if (t.label.toLowerCase() === parentLabel || t.structurePrefix.toLowerCase() === parentLabel ||
                        (typeArg?.line === t.line && typeArg.value.toLowerCase() === parentLabel)) {
                        prefixes.add(t.structurePrefix.toLowerCase());
                    }
                }
            }
        } catch {
            // ignore
        }

        return prefixes;
    }

    /**
     * Find a col-0 Label token matching wordLower — used for type/structure definitions
     * like QUEUE, GROUP, CLASS, FILE that aren't procedures.
     * Skips tokens that are children of a Structure (those are fields, not standalone labels),
     * and labels after the file's data section: those are locals of a procedure or ROUTINE (or
     * statement labels), which no other code can reach. The data section ends at the first
     * procedure body, the PROGRAM's CODE, or a ROUTINE (an INCLUDEd file may hold only one).
     * A procedure type (`ProcT PROCEDURE(LONG),TYPE`) and a procedure field of a structure are
     * data, though the tokenizer tags them as procedures too.
     */
    private findLabelDeclarationLine(wordLower: string, tokens: Token[]): number | null {
        const isProcedureBody = (t: Token): boolean =>
            (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation) &&
            ProcedureUtils.isProcedureKeyword(t.value) &&
            t.parent === undefined &&
            !tokensOnLine(tokens, t.line).some(o =>
                o.type === TokenType.Attribute && o.start > t.start && o.value.toUpperCase() === 'TYPE');
        const endsDataSection = (t: Token): boolean =>
            isProcedureBody(t) ||
            (t.type === TokenType.ExecutionMarker && t.value.toUpperCase() === 'CODE' &&
             isBareExecutionMarker(t, line => tokensOnLine(tokens, line))) ||
            ((t.type === TokenType.Routine || t.type === TokenType.Keyword) && t.value.toUpperCase() === 'ROUTINE');
        let found: number | null = null;
        for (const t of tokens) {
            // Tokens arrive in line order; a procedure's own name label precedes its keyword on that line.
            if (endsDataSection(t)) return found !== null && found < t.line ? found : null;
            if (found !== null && t.line > found) return found;
            if (found === null &&
                t.start === 0 &&
                t.parent === undefined &&   // exclude structure fields
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value.toLowerCase() === wordLower) {
                found = t.line;
            }
        }
        return found;
    }

    /**
     * Walk all INCLUDE files reachable from the given source file and find a
     * col-0 Label declaration matching wordLower.
     */
    private async findLabelInIncludes(
        wordLower: string,
        fromPath: string,
        visited: Set<string> = new Set(),
        token?: CancellationToken
    ): Promise<{ uri: string; line: number } | null> {
        if (visited.has(fromPath.toLowerCase())) return null;
        visited.add(fromPath.toLowerCase());
        // #256 — cancellable + cooperative (see findClassDeclarationInIncludes).
        if (await this.yieldIfNeeded(visited.size, token)) return null;

        const content = this.readIncludeWalkSource(fromPath);
        if (content === null) return null;

        const fromDir = fromPath.substring(0, fromPath.lastIndexOf('\\'));
        const includePattern = /INCLUDE\s*\(\s*['"]([^'"]+)['"]\s*(?:,\s*ONCE)?\s*\)/gi;
        const compiled = compiledIncludeTest(fromPath, content); // #807
        let match: RegExpExecArray | null;
        while ((match = includePattern.exec(content)) !== null) {
            if (!compiled.atOffset(match.index)) continue;
            const incFileName = match[1];
            let incPath: string | null = null;
            const sameDirCandidate = `${fromDir}\\${incFileName}`;
            if (fs.existsSync(sameDirCandidate)) {
                incPath = sameDirCandidate;
            } else {
                const solutionManager = SolutionManager.getInstance();
                if (solutionManager?.solution?.projects?.length) {
                    const ext = incFileName.substring(incFileName.lastIndexOf('.'));
                    for (const project of solutionManager.solution.projects) {
                        const searchPaths = typeof project.getSearchPaths === 'function' ? project.getSearchPaths(ext) : [];
                        for (const sp of searchPaths) {
                            const candidate = `${sp}\\${incFileName}`;
                            if (fs.existsSync(candidate)) { incPath = candidate; break; }
                        }
                        if (incPath) break;
                    }
                }
            }
            if (!incPath) continue;
            const incUri = `file:///${incPath.replace(/\\/g, '/')}`;
            const incTokens = this.getTokensForUri(incUri);
            const line = this.findLabelDeclarationLine(wordLower, incTokens);
            if (line !== null) return { uri: incUri, line };
            const nested = await this.findLabelInIncludes(wordLower, incPath, visited, token);
            if (nested) return nested;
        }
        return null;
    }

    /**
     * Given a token array, find the line number of a procedure declaration for `wordLower`.
     *
     * A procedure declaration is identified by a line that contains BOTH:
     *   - A Label/Variable token with value === wordLower (the procedure name label)
     *   - A Procedure keyword token with subType in `procedureSubTypes`
     *
     * Returns the line number, or null if not found.
     */
    private findProcedureLabelLine(
        wordLower: string,
        tokens: Token[],
        procedureSubTypes: Set<TokenType>
    ): number | null {
        // Build a set of lines that have a PROCEDURE keyword with a procedure subType
        const procedureLines = new Set<number>();
        for (const t of tokens) {
            if (TokenHelper.isProcedureOrFunction(t) && t.subType !== undefined && procedureSubTypes.has(t.subType)) {
                procedureLines.add(t.line);
            }
        }

        // Find a Label/Variable on a procedure line with value matching wordLower
        // (handles explicit syntax: "WindowsZipTest  PROCEDURE()")
        for (const t of tokens) {
            if (!procedureLines.has(t.line)) continue;
            if ((t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value.toLowerCase() === wordLower) {
                return t.line;
            }
        }

        // Also handle MAP shorthand syntax where the token itself carries the subType:
        //   Pattern 1 (single token): value="WindowsZipTest()", label="WindowsZipTest", subType=MapProcedure
        //   Pattern 2 (separate tokens): value="WindowsZipTest", label="WindowsZipTest", subType=MapProcedure
        // (same logic DocumentStructure uses in findProceduresInMap)
        for (const t of tokens) {
            if (t.subType !== undefined && procedureSubTypes.has(t.subType) &&
                t.label?.toLowerCase() === wordLower) {
                return t.line;
            }
        }

        return null;
    }

    /**
     * Procedure fallback for Find All References.
     *
     * When `findSymbol` returns null (word is not a variable/parameter), check whether
     * the word is a MAP/MODULE-declared procedure or a GlobalProcedure. If so, search
     * all project source files for references to that procedure name.
     *
     * Detection strategy (in priority order):
     * 1. Any line in current-file tokens where a Label/Variable === word precedes a
     *    PROCEDURE keyword with a procedure subType (GlobalProcedure / MapProcedure / etc.)
     * 2. Same check across all cached project source files
     * 3. Same check after walking MAP INCLUDE files from the current CLW
     */
    private async findClassTypeReferences(
        word: string,
        document: TextDocument,
        includeDeclaration: boolean,
        token?: CancellationToken,
        crossProjectDll: boolean = true
    ): Promise<Location[] | null> {
        // Check if the word is a known CLASS type via the class definition indexer
        const fromPath = decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
        const projectPath = SolutionManager.getInstance()?.getProjectPathForFile(fromPath) ?? path.dirname(fromPath);
        let knownDecl: { uri: string; line: number };
        try {
            const sdi = StructureDeclarationIndexer.getInstance();
            await sdi.getOrBuildIndex(projectPath);
            const definitions = sdi.find(word, projectPath);
            if (definitions.length === 0) return null;
            // #309: the SDI hit IS the declaration — pass it through. Without this,
            // findProcedureReferences hunted a PROCEDURE named like the class across
            // every project file (cold: readFileSync + tokenize each), a futile
            // full-solution walk measured at 114s in one sync block on a CLASS lens.
            const def = definitions.find(d => !d.isType) ?? definitions[0];
            knownDecl = {
                uri: `file:///${def.filePath.replace(/\\/g, '/')}`,
                line: def.line
            };
        } catch {
            return null;
        }

        // It IS a class type — do a global search using the procedure-reference machinery
        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);
        return this.findProcedureReferences(word, document, tokens, includeDeclaration, token, knownDecl, crossProjectDll);
    }

    private async findProcedureReferences(
        word: string,
        document: TextDocument,
        currentTokens: Token[],
        includeDeclaration: boolean,
        token?: CancellationToken,
        knownDecl?: { uri: string; line: number },
        crossProjectDll: boolean = true
    ): Promise<Location[] | null> {
        // If the current file is a local-MAP implementation target, restrict search
        // to only files reachable via that same procedure-local MAP scope.
        const localScope = getLocalMapScope(document.uri);
        if (localScope?.containingProcedure) {
            return this.findLocalMapProcedureReferences(word, document, includeDeclaration, localScope, token);
        }

        const wordLower = word.toLowerCase();
        const procedureSubTypes = new Set([
            TokenType.GlobalProcedure,
            TokenType.MapProcedure,
            TokenType.MethodDeclaration,
            TokenType.MethodImplementation
        ]);
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');

        // #309: when the caller already resolved the declaration (class lens via SDI),
        // the whole hunt below is dead weight — skip straight to the search phase.
        let declarationUri: string | null = knownDecl?.uri ?? null;
        let declarationLine: number = knownDecl?.line ?? 0;
        let incDecl: { uri: string; line: number } | null = null;

        // #309: the hunt walks (potentially) every project source file, cold-tokenizing
        // closed ones — with no checkpoint it ran 114s as ONE sync block on a lens
        // resolve, starving the loop so the resolve budget/ceiling never fired. One
        // shared counter across both walk phases: yield every FILES_PER_YIELD files
        // and honor cancellation between files.
        let ycHunt = 0;

        if (!declarationUri) {
            // 1. Check current-file tokens
            const localDeclLine = this.findProcedureLabelLine(wordLower, currentTokens, procedureSubTypes);
            if (localDeclLine !== null) {
                declarationUri = document.uri;
                declarationLine = localDeclLine;
            }

            if (!declarationUri) {
                // 2. Check all cached project files
                const solutionManager = SolutionManager.getInstance();
                if (solutionManager?.solution?.projects?.length) {
                    // #364 — hunt the CURRENT document's project FIRST. A procedure
                    // name that also exists in another project (e.g. LogText in
                    // both ProjData and ProjSetup) must resolve to the
                    // declaration in the project the user is actually in. Without
                    // this, a same-named declaration in an earlier-listed project
                    // wins, and getFilesToSearch then scopes the whole search to
                    // that wrong project — leaking its references and dropping every
                    // real one (the reported "only 2 references" under-count).
                    const currentProject = solutionManager.findProjectForFile(currentPath);
                    const orderedProjects = currentProject
                        ? [currentProject, ...solutionManager.solution.projects.filter(p => p !== currentProject)]
                        : solutionManager.solution.projects;
                    outerLoop: for (const project of orderedProjects) {
                        for (const sourceFile of project.sourceFiles) {
                            if (await this.yieldIfNeeded(++ycHunt, token)) return null;
                            const fullPath = path.isAbsolute(sourceFile.relativePath) ? sourceFile.relativePath : path.join(project.path, sourceFile.relativePath);
                            const uri = `file:///${fullPath.replace(/\\/g, '/')}`;
                            const fileTokens = this.getTokensForUri(uri);
                            const declLine = this.findProcedureLabelLine(wordLower, fileTokens, procedureSubTypes);
                            if (declLine !== null) {
                                declarationUri = uri;
                                declarationLine = declLine;
                                break outerLoop;
                            }
                        }
                    }
                }
            }

            // 3. Walk MAP INCLUDE files from current CLW — always, so we can include the INC
            //    declaration site in results even when a project-file implementation was found first.
            incDecl = await this.findProcedureInMapIncludes(wordLower, currentPath, procedureSubTypes, new Set(), token);

            if (!declarationUri && incDecl) {
                declarationUri = incDecl.uri;
                declarationLine = incDecl.line;
            }

            if (!declarationUri) {
                // 4. Last resort: find any col-0 Label declaration across project + INCLUDE files
                //    This handles type names (ZipQueueType, MyClass, etc.) that are structure
                //    definitions rather than procedures.
                const labelLine = this.findLabelDeclarationLine(wordLower, currentTokens);
                if (labelLine !== null) {
                    declarationUri = document.uri;
                    declarationLine = labelLine;
                } else {
                    // Search project files
                    const solutionManager = SolutionManager.getInstance();
                    if (solutionManager?.solution?.projects?.length) {
                        outerLoop2: for (const project of solutionManager.solution.projects) {
                            for (const sourceFile of project.sourceFiles) {
                                if (await this.yieldIfNeeded(++ycHunt, token)) return null;
                                const fullPath = path.isAbsolute(sourceFile.relativePath) ? sourceFile.relativePath : path.join(project.path, sourceFile.relativePath);
                                const uri = `file:///${fullPath.replace(/\\/g, '/')}`;
                                const fileTokens = this.getTokensForUri(uri);
                                const ll = this.findLabelDeclarationLine(wordLower, fileTokens);
                                if (ll !== null) { declarationUri = uri; declarationLine = ll; break outerLoop2; }
                            }
                        }
                    }
                    // Also walk INCLUDE files
                    if (!declarationUri) {
                        const incDecl2 = await this.findLabelInIncludes(wordLower, currentPath, new Set(), token);
                        if (incDecl2) { declarationUri = incDecl2.uri; declarationLine = incDecl2.line; }
                    }
                }
            }
        }

        if (!declarationUri) {
            logger.info(`❌ No symbol found for "${word}"`);
            return null;
        }

        logger.info(`✅ "${word}" identified as procedure — global search from declaration ${declarationUri}:${declarationLine}`);

        // Build a synthetic SymbolInfo with global scope so getFilesToSearch returns all project files
        const dummyScopeToken: Token = {
            type: TokenType.Variable,
            subType: undefined,
            value: word,
            line: 0,
            start: 0,
            maxLabelLength: 0,
            parent: undefined,
            children: []
        };
        const syntheticInfo: SymbolInfo = {
            token: dummyScopeToken,
            type: 'PROCEDURE',
            scope: { token: dummyScopeToken, type: 'global' },
            location: { uri: declarationUri, line: declarationLine, character: 0 },
            originalWord: word,
            searchWord: word
        };

        // Search all project files, plus any INC file where the MAP/MODULE declaration lives.
        const filesToSearch = this.getFilesToSearch(syntheticInfo, document, crossProjectDll);
        if (incDecl && !filesToSearch.includes(incDecl.uri)) {
            filesToSearch.push(incDecl.uri);
        }
        // #309: a caller-supplied declaration can live outside the project file list
        // (e.g. a class declared in a redirection-reachable INC) — make sure its own
        // file is searched so the declaration site appears in the results.
        if (knownDecl && !filesToSearch.includes(knownDecl.uri)) {
            filesToSearch.push(knownDecl.uri);
        }
        logger.info(`📁 Searching ${filesToSearch.length} file(s) for procedure "${word}"`);

        // Build OverloadFilter from the resolved declaration so siblings of the same
        // name with different signatures are filtered via signaturesMatch (fe254d6f).
        const overloadFilter = this.buildPlainSymbolOverloadFilter(syntheticInfo, document);

        const locations: Location[] = [];
        // #315: index pre-filter — skip files that provably lack the word.
        const refIdx = ReferenceCountIndex.getInstance();
        await refIdx.verifyFilesFresh(filesToSearch);
        let ycProc = 0;
        for (const fileUri of filesToSearch) {
            if (await this.yieldIfNeeded(ycProc++, token)) return null;
            if (!refIdx.mayContain(fileUri, word)) continue;
            locations.push(...this.findReferencesInFile(fileUri, word, syntheticInfo, includeDeclaration, undefined, undefined, overloadFilter, document));
        }

        logger.info(`✅ Found ${locations.length} reference(s) to procedure "${word}"`);
        return locations.length > 0 ? locations : null;
    }

    /**
     * References search restricted to files reachable from a procedure-local MAP.
     * Called when the current implementation file is the target of a MODULE declared
     * inside a procedure body — only files sharing that same local-MAP scope are searched.
     */
    private async findLocalMapProcedureReferences(
        word: string,
        document: TextDocument,
        includeDeclaration: boolean,
        localScope: LocalMapScope,
        token?: CancellationToken
    ): Promise<Location[] | null> {
        const graph = FileRelationshipGraph.getInstance();
        const declaringUri = `file:///${localScope.declaringFile}`;
        const filesToSearch = new Set<string>([declaringUri, document.uri]);

        if (graph.isBuilt) {
            graph.getForwardEdges(localScope.declaringFile)
                .filter(e => e.type === 'MODULE' &&
                    e.containingProcedure?.toUpperCase() === localScope.containingProcedure!.toUpperCase())
                .forEach(e => filesToSearch.add(`file:///${e.toFile}`));
        }

        const dummyToken: Token = {
            type: TokenType.Variable,
            subType: undefined,
            value: word,
            line: 0,
            start: 0,
            maxLabelLength: 0,
            parent: undefined,
            children: []
        };
        const syntheticInfo: SymbolInfo = {
            token: dummyToken,
            type: 'PROCEDURE',
            scope: { token: dummyToken, type: 'global' },
            location: { uri: declaringUri, line: 0, character: 0 },
            originalWord: word,
            searchWord: word
        };

        const locations: Location[] = [];
        let ycLocalMap = 0;
        for (const fileUri of filesToSearch) {
            if (await this.yieldIfNeeded(ycLocalMap++, token)) return null;
            locations.push(...this.findReferencesInFile(fileUri, word, syntheticInfo, includeDeclaration));
        }

        logger.info(`✅ [LocalMAP] Found ${locations.length} reference(s) to "${word}" (local to ${localScope.containingProcedure}), searched ${filesToSearch.size} file(s)`);
        return locations.length > 0 ? locations : null;
    }

    /**
     * Walk MAP INCLUDE files referenced from the given CLW source file.
     * Returns the URI + line of the first INCLUDE file that declares the word
     * as a MAP/MODULE procedure.
     */
    private async findProcedureInMapIncludes(
        wordLower: string,
        fromPath: string,
        procedureSubTypes: Set<TokenType>,
        visited: Set<string> = new Set(),
        token?: CancellationToken
    ): Promise<{ uri: string; line: number } | null> {
        if (visited.has(fromPath.toLowerCase())) return null;
        visited.add(fromPath.toLowerCase());
        // #256 — cancellable + cooperative (see findClassDeclarationInIncludes).
        if (await this.yieldIfNeeded(visited.size, token)) return null;

        const content = this.readIncludeWalkSource(fromPath);
        if (content === null) return null;

        const fromDir = fromPath.substring(0, fromPath.lastIndexOf('\\'));
        const includePattern = /INCLUDE\s*\(\s*['"]([^'"]+)['"]\s*(?:,\s*ONCE)?\s*\)/gi;
        const compiled = compiledIncludeTest(fromPath, content); // #807
        let match: RegExpExecArray | null;

        while ((match = includePattern.exec(content)) !== null) {
            if (!compiled.atOffset(match.index)) continue;
            const incFileName = match[1];

            // Resolve via same-dir first, then project redirection
            let incPath: string | null = null;
            const sameDirCandidate = `${fromDir}\\${incFileName}`;
            if (fs.existsSync(sameDirCandidate)) {
                incPath = sameDirCandidate;
            } else {
                const solutionManager = SolutionManager.getInstance();
                if (solutionManager?.solution?.projects?.length) {
                    const ext = incFileName.substring(incFileName.lastIndexOf('.'));
                    for (const project of solutionManager.solution.projects) {
                        const searchPaths = typeof project.getSearchPaths === 'function' ? project.getSearchPaths(ext) : [];
                        for (const sp of searchPaths) {
                            const candidate = `${sp}\\${incFileName}`;
                            if (fs.existsSync(candidate)) { incPath = candidate; break; }
                        }
                        if (incPath) break;
                    }
                }
            }

            if (!incPath) continue;

            const incUri = `file:///${incPath.replace(/\\/g, '/')}`;
            const incTokens = this.getTokensForUri(incUri);
            const declLine = this.findProcedureLabelLine(wordLower, incTokens, procedureSubTypes);
            if (declLine !== null) return { uri: incUri, line: declLine };

            // Recurse into nested INCLUDEs
            const nested = await this.findProcedureInMapIncludes(wordLower, incPath, procedureSubTypes, visited, token);
            if (nested) return nested;
        }

        return null;
    }

    /**
     * #256 — source text for the INCLUDE-chain walkers: prefer the live editor
     * buffer (open-but-unsaved edits to INCLUDE lines are honored) over a disk
     * read. TokenCache keys are canonical (#260), so any URI spelling of
     * `fromPath` hits. Returns null when the file is unreadable.
     */
    private readIncludeWalkSource(fromPath: string): string | null {
        const live = this.tokenCache.getDocumentTextByUriCaseInsensitive(fsPathToUri(fromPath));
        if (live !== null) return live;
        try { return readSourceText(fromPath); } catch { return null; }
    }

    /**
     * Get tokens for a URI — uses the in-memory cache for open documents,
     * falls back to reading and tokenizing from disk for closed files.
     */
    private getTokensForUri(uri: string): Token[] {
        // #188 — delegate to the shared mtime-validated closed-file cache so each
        // file is tokenized at most once (open buffers still win; case-insensitive
        // lookup preserved inside). Previously this re-read + re-tokenized from
        // disk on EVERY call AND ran DocumentStructure.process() a second time
        // (tokenize() already runs it), so one reference count re-parsed the same
        // huge file ~4-5×.
        return this.tokenCache.getTokensForClosedFile(uri);
    }

    /**
     * #934 — "can this file hold `name`?", from the name index (#315). False only for a file
     * the index has scanned and found without the name; a file it does not know, a name it
     * does not count and an index not yet built all answer true, so nothing is skipped on a
     * guess. Only a plain identifier is asked about: the index records a name with a colon
     * whole and by segment, never by a part of several segments, so such a name always scans.
     * Call verifyFilesFresh on the candidates first.
     *
     * #939 — `canPrune` is false for a name the index never says no about (one that is not a
     * plain identifier, or a word it does not count): the probe then answers true of every
     * file, and a caller that reads the files it says yes to would read them all.
     */
    private nameIndexProbe(name: string): ((fileUri: string) => boolean) & { canPrune: boolean } {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || CLARION_STRUCTURAL_WORDS.has(name.toLowerCase())) {
            return Object.assign(() => true, { canPrune: false });
        }
        const refIdx = ReferenceCountIndex.getInstance();
        return Object.assign((fileUri: string) => refIdx.mayContain(fileUri, name), { canPrune: true });
    }

    /**
     * The .inc files that matter to a search for `ifaceName`, among those beside the cursor's
     * file, in the redirection file's .inc directories and in libsrc (buildIncDirsToScan): the
     * ones that declare the interface, name it in an IMPLEMENTS, or declare a reference to it.
     * Each comes with the text read for the test. Shared by the interface-method and the
     * IMPLEMENTS searches (#939); every .inc of those directories is read once per call.
     */
    private scanIncludeDirectoriesForInterface(
        ifaceName: string,
        document: TextDocument,
        sm: SolutionManager | null
    ): Array<{ uri: string; name: string; text: string; implementsIt: boolean; declaresIt: boolean; refersToIt: boolean }> {
        const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const name = ReferencesProvider.escapeForRegExp(ifaceName);
        const implementsRe = new RegExp(`\\bIMPLEMENTS\\s*\\(\\s*${name}\\s*\\)`, 'i');
        const ifaceDeclRe = new RegExp(`^[ \\t]*${name}[ \\t]+INTERFACE\\b`, 'im');
        const referenceRe = new RegExp(`&[ \\t]*${name}(?![\\w:])`, 'i');
        const found: Array<{ uri: string; name: string; text: string; implementsIt: boolean; declaresIt: boolean; refersToIt: boolean }> = [];
        for (const dir of buildIncDirsToScan(currentFilePath, sm)) {
            let dirEntries: string[];
            try { dirEntries = fs.readdirSync(dir); } catch { continue; }
            for (const fname of dirEntries) {
                if (!fname.toLowerCase().endsWith('.inc')) continue;
                const incPath = path.join(dir, fname);
                let text: string;
                try { text = readSourceText(incPath); } catch { continue; }
                const implementsIt = implementsRe.test(text);
                const declaresIt = ifaceDeclRe.test(text);
                const refersToIt = referenceRe.test(text);
                if (implementsIt || declaresIt || refersToIt) {
                    found.push({ uri: `file:///${incPath.replace(/\\/g, '/')}`, name: fname, text, implementsIt, declaresIt, refersToIt });
                }
            }
        }
        return found;
    }

    private static escapeForRegExp(text: string): string {
        return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /** #939 — a line that declares a reference to the interface: `Label  &IfaceName`. Group 1 is the label. */
    private static interfaceReferenceDeclaration(ifaceName: string): RegExp {
        return new RegExp(`^([A-Za-z_][\\w:]*)[ \\t]+&[ \\t]*${ReferencesProvider.escapeForRegExp(ifaceName)}(?![\\w:])`, 'gim');
    }

    /**
     * #939 — whether some line of `tokens` holds both one of `names` (lower case) and the
     * member: the only lines on which `name.Member` or `SELF.name.Member` can be written. A
     * test on tokens the search has read already, made before any receiver is resolved.
     */
    private static lineHoldsNameAndMember(tokens: Token[], names: Set<string>, memberLower: string): boolean {
        if (names.size === 0) return false;
        let line = -1;
        let member = false;
        let name = false;
        for (const t of tokens) {
            if (t.line !== line) { line = t.line; member = false; name = false; }
            if (t.type === TokenType.Comment || t.type === TokenType.String) continue;
            const parts = t.value.toLowerCase().split('.');
            const last = parts.length - 1;
            if (parts[last] === memberLower) member = true;
            else if (names.has(parts[last])) name = true;
            for (let i = 0; i < last; i++) if (names.has(parts[i])) name = true;
            if (member && name) return true;
        }
        return false;
    }

    /**
     * #939 — the calls of an interface's method in one file: `receiver.Method` where the
     * receiver's last name is one of `names`, the references to the interface the whole search
     * found, and the receiver refers to the interface (`owners`: it, or one it derives from) as
     * hover and Go to Definition resolve it (DottedAccessResolver). `byName` are the calls
     * matched by a name this file declares itself: one is dropped only when its receiver
     * resolves to something else, and kept when it does not resolve. One resolve per receiver
     * per scope. Null when the search is cancelled.
     */
    private async interfaceCallsInFile(
        fileUri: string,
        cursorDocument: TextDocument,
        methodName: string,
        names: Set<string>,
        owners: Set<string>,
        byName: Location[],
        token?: CancellationToken
    ): Promise<Location[] | null> {
        const isCursorFile = toCanonicalUri(fileUri).toLowerCase() === toCanonicalUri(cursorDocument.uri).toLowerCase();
        const doc = isCursorFile ? cursorDocument : this.tokenCache.closedFileDocumentFor(fileUri);
        if (!doc) return byName;
        const structure = this.tokenCache.getStructure(doc);
        const tokens = this.tokenCache.getTokens(doc);
        const lines = doc.getText().split(/\r?\n/);
        const methodLower = methodName.toLowerCase();

        const verdicts = new Map<string, boolean | undefined>();
        let steps = 0;
        /** true: the interface's method; false: another declaration; undefined: not resolved. Null when cancelled. */
        const verdictOf = async (receiver: string, line: number): Promise<boolean | undefined | null> => {
            const scope = TokenHelper.getInnermostScopeAtLine(structure, line);
            const key = receiver.toLowerCase() + '@' + (scope ? scope.line : -1);
            if (verdicts.has(key)) return verdicts.get(key);
            if (await this.yieldIfNeeded(steps++, token)) return null;
            let verdict: boolean | undefined;
            try {
                const r = await this.dottedAccess.resolve(receiver, methodName, doc, line, undefined);
                verdict = r
                    ? owners.has((r.member.className ?? '').toLowerCase()) || owners.has((r.receiverClass ?? '').toLowerCase())
                    : undefined;
            } catch {
                verdict = undefined;
            }
            verdicts.set(key, verdict);
            return verdict;
        };

        const kept: Location[] = [];
        const taken = new Set<string>();
        for (const loc of byName) {
            const line = loc.range.start.line;
            const dotIndex = loc.range.start.character - 1;
            const lineText = lines[line] ?? '';
            const receiver = dotIndex >= 0 && lineText[dotIndex] === '.'
                ? ReferencesProvider.fieldAccessReceiver(lines, line, dotIndex)
                : undefined;
            if (receiver) {
                const verdict = await verdictOf(receiver, line);
                if (verdict === null) return null;
                if (verdict === false) continue;
            }
            kept.push(loc);
            taken.add(`${line}:${loc.range.start.character}`);
        }

        const access = new RegExp(`\\.(${ReferencesProvider.escapeForRegExp(methodName)})(?![\\w:])`, 'gi');
        let byLine: Map<number, Token[]> | undefined;
        const tokensOn = (line: number): Token[] => {
            if (!byLine) {
                byLine = new Map();
                for (const t of tokens) {
                    const row = byLine.get(t.line);
                    if (row) row.push(t); else byLine.set(t.line, [t]);
                }
            }
            return byLine.get(line) ?? [];
        };
        for (let line = 0; line < lines.length; line++) {
            const lineText = lines[line];
            if (!lineText.toLowerCase().includes('.' + methodLower)) continue;
            access.lastIndex = 0;
            for (let m = access.exec(lineText); m; m = access.exec(lineText)) {
                const memberStart = m.index + 1;
                if (taken.has(`${line}:${memberStart}`)) continue;
                // Code only: the name sits in an access token, not a comment or a string.
                const covering = tokensOn(line).find(t => t.start <= memberStart && memberStart < t.start + t.value.length);
                if (!covering || covering.type === TokenType.Comment || covering.type === TokenType.String) continue;
                const receiver = ReferencesProvider.fieldAccessReceiver(lines, line, m.index);
                if (!receiver) continue;
                if (!names.has(receiver.substring(receiver.lastIndexOf('.') + 1).toLowerCase())) continue;
                const verdict = await verdictOf(receiver, line);
                if (verdict === null) return null;
                if (verdict === true) {
                    kept.push(Location.create(fileUri, Range.create(line, memberStart, line, memberStart + methodName.length)));
                }
            }
        }
        return kept;
    }

    /**
     * Returns the names of all variables declared as &IfaceName in the given token list.
     * Used by provideInterfaceMethodReferences to find call sites like conn.MethodName().
     */
    private collectInterfaceVarNames(tokens: Token[], ifaceName: string): string[] {
        const ifaceLower = ifaceName.toLowerCase();
        const varNames: string[] = [];
        for (let i = 0; i < tokens.length - 1; i++) {
            const t = tokens[i];
            const next = tokens[i + 1];
            if (t.type === TokenType.Label && next.type === TokenType.ReferenceVariable) {
                const refType = next.value.replace(/^&\s*/, '').toLowerCase();
                if (refType === ifaceLower) {
                    varNames.push(t.value);
                }
            }
        }
        return varNames;
    }
}
