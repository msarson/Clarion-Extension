import { Token, TokenType } from "./ClarionTokenizer";
import { BranchInfo, BranchKind } from './tokenizer/TokenTypes';
import LoggerManager from "./logger";
import { ProcedureUtils } from './utils/ProcedureUtils';
import { isAttributeKeyword } from './utils/AttributeKeywords';
import { resolvePrefixedName, prefixedNameStartsLine, followsColon } from './utils/PrefixChain';
import { MAP_STRUCTURE_KEYWORD, MAP_PROTOTYPE_NON_NAME } from './utils/MapPrototypeRules';
import { WindowDescriptor, WindowDescriptorParser } from './tokenizer/WindowDescriptorParser';
import { ViewDescriptor, ViewDescriptorParser } from './tokenizer/ViewDescriptorParser';
import { ControlService } from './utils/ControlService';
import { ScopeResolver } from './scope/ScopeResolver';
import { firstTokenAfterLine } from './utils/TokenLineIndex';
import { deriveFieldEquateFromUse } from './utils/UseFieldEquate';
import { isBareExecutionMarker } from './utils/ExecutionMarker';
import { OmitCompileDetector } from './utils/OmitCompileDetector';

/**
 * A document's source lines: a split array, or an accessor over the document so a caller on the
 * per-edit path need not split the whole text (#733). An array satisfies it as it is.
 */
export interface SourceLines {
    readonly length: number;
    at(line: number): string | undefined;
}

/**
 * The two structure keywords that can open a block inside a MAP body. Matched
 * EXACTLY, never by prefix (#477): a procedure may legitimately be called
 * `MapFields`, `Mapper` or `ModuleList`, and a prefix test rejects those as if
 * they were the keyword, leaving a real prototype unmarked for good.
 */
// MAP_STRUCTURE_KEYWORD / MAP_PROTOTYPE_NON_NAME now live in utils/MapPrototypeRules so the include
// path (#593) makes the same judgement rather than its own.

/**
 * Words that cannot themselves be the NAME of a prototype in a MAP body — the
 * block keywords plus the procedure keywords, which introduce the other form
 * (`name PROCEDURE ...`) rather than being a name.
 */


export type { WindowDescriptor } from './tokenizer/WindowDescriptorParser';
export type { ViewDescriptor } from './tokenizer/ViewDescriptorParser';
export type { BranchInfo, BranchKind } from './tokenizer/TokenTypes';

const logger = LoggerManager.getLogger("DocumentStructure");

// #354: DocumentStructure.process() runs on every tokenize of every file. Its per-token
// info/debug trace sites build their template-literal arguments even when the log level
// suppresses output. Gate them behind an env flag so the strings are never constructed in
// production (same pattern as #353's CLARION_TOKENIZER_TRACE in ClarionTokenizer).
const DOCSTRUCT_TRACE = process.env.CLARION_DOCSTRUCT_TRACE === '1';
logger.setLevel("error");// Production: Only log errors

/**
 * Snapshot of every container the cursor is nested inside, plus shortcut flags
 * for the common predicates. Returned by {@link DocumentStructure.getStructureContextAt}.
 *
 * Containment is strict: a line that opens or closes a structure (the line carrying
 * the keyword or the line carrying its END/period) is NOT considered to be inside
 * that structure. This matches the existing isInMapBlock/isInClassBlock semantics.
 */
export interface StructureContext {
    /** Innermost containing structure, or null at file scope. Same as `chain[0]`. */
    innermost: Token | null;
    /** Containing structures from innermost to outermost. Empty when at file scope. */
    chain: Token[];
    /** First scope-defining ancestor (PROCEDURE / FUNCTION / MethodImpl / ROUTINE / MODULE), or null. */
    scope: Token | null;
    inMap: boolean;
    inModule: boolean;
    inClass: boolean;
    inInterface: boolean;
    /** True if the cursor is inside a WINDOW or an APPLICATION. */
    inWindow: boolean;
    inReport: boolean;
    inFile: boolean;
    inView: boolean;
    /** True if the cursor is inside any data-bearing aggregate: QUEUE, GROUP, or RECORD. */
    inQueueOrGroupOrRecord: boolean;
}

const EMPTY_STRUCTURE_CONTEXT: StructureContext = {
    innermost: null,
    chain: [],
    scope: null,
    inMap: false,
    inModule: false,
    inClass: false,
    inInterface: false,
    inWindow: false,
    inReport: false,
    inFile: false,
    inView: false,
    inQueueOrGroupOrRecord: false,
};

/**
 * One logical Clarion line — possibly spanning multiple physical lines via the
 * `|` continuation marker. Returned by {@link DocumentStructure.getLogicalLine}.
 *
 * `joinedText` strips the trailing `|` of each continuation segment (replaced
 * with a single space to preserve token boundaries) and strips inline `!` comments.
 * Consumers that want the raw form should iterate `tokens` directly.
 */
export interface LogicalLine {
    /** Physical line where the logical line begins (the first line of the chain). */
    startLine: number;
    /** Physical line where the logical line ends. Equals `startLine` when there is
     *  no `|` continuation. */
    endLine: number;
    /** Concatenated source text with `|` markers replaced by single spaces and
     *  inline `!` comments stripped. */
    joinedText: string;
    /** Tokens that comprise the logical line, in source order, with
     *  `LineContinuation` and `Comment` tokens excluded. References live tokens
     *  from `tokensByLine` — do not re-tokenize the joined text. */
    tokens: Token[];
    /** Maps a 0-based column in `joinedText` back to its physical (line, column).
     *  O(log n) on the segment count via binary search. */
    map(joinedColumn: number): { line: number; column: number };
}

export class DocumentStructure {
    private structureStack: Token[] = [];
    private procedureStack: Token[] = [];
    private routineStack: Token[] = [];
    private foundData: boolean = false;
    private insideClassOrInterfaceOrMapDepth: number = 0;
    private structureIndentMap: Map<Token, number> = new Map();
    private maxLabelWidth: number = 0;

    // 🚀 PERFORMANCE: Index structures for O(1) lookups
    private labelIndex: Map<string, Token> = new Map();
    // Procedure / routine indexes keyed by uppercase label.
    // Built by buildSemanticIndexes() at the end of process(), once subType
    // assignments are final. Values are arrays because Clarion allows overloads
    // (multiple procedures sharing a name with different signatures).
    private procedureIndex: Map<string, Token[]> = new Map();
    private routineIndex: Map<string, Token[]> = new Map();
    private tokensByLine: Map<number, Token[]> = new Map();
    private structuresByType: Map<string, Token[]> = new Map();
    private parentIndex: Map<Token, Token> = new Map(); // 🚀 PERFORMANCE: O(1) parent lookups
    /** Issue #233 (Rule 4): declaring-procedure line -> its Local Derived Method impl tokens.
     * Built by linkLocalDerivedMethodsPass(); read via getMethodsForDeclaringProcedure(). */
    private methodsByDeclaringProcedureLine: Map<number, Token[]> = new Map();
    /** Issue #233 (Stage 2): lazily-built canonical scope resolver over this structure's tokens.
     * Cleared at the start of process() so a re-run doesn't serve a stale resolver. */
    private _scopeResolver?: ScopeResolver;
    /**
     * Flat ?name → all matching FieldEquateLabel tokens across the document.
     * Used by `findControl(name)` (no scope) and `findControlAll(name)`.
     * Names are stored uppercase including the leading `?` so `?MyButton` keys as `?MYBUTTON`.
     */
    private fieldEquateIndex: Map<string, Token[]> = new Map();
    /**
     * Per-structure ?name → FieldEquateLabel token, keyed by the containing
     * WINDOW/REPORT/APPLICATION/TOOLBAR/MENUBAR token. The later declaration
     * wins when a structure declares the same `?name` twice, as in the compiler
     * (a warning: `Label duplicated, second used`).
     * Also holds the equates derived from `USE(variable)` (#455): records that are
     * not in the token stream, see `deriveFieldEquateAt`.
     */
    private fieldEquatesByStructure: Map<Token, Map<string, Token>> = new Map();
    /** #455 - derived field equate → the columns of the variable in its USE(); reset by linkUsesPass. */
    private derivedFieldEquateSpans: Map<Token, { start: number; end: number }> = new Map();
    /**
     * EQUATE Label index keyed by uppercase name. Plain EQUATEs are keyed by
     * their raw label (`MAX_ROWS`); ITEMIZE-EQUATEs are keyed by both their
     * raw label AND their PRE-expanded form (`Clr:Red`). Population happens
     * in linkEquatesPass after Gap D's `dataType` is on the Label tokens.
     */
    private equateIndex: Map<string, Token> = new Map();
    /** Cached list of ITEMIZE structure tokens for fast `getItemizeBlocks()` returns. */
    private itemizeBlocks: Token[] = [];
    /**
     * Structured WINDOW / APPLICATION / REPORT header descriptors keyed by
     * the container's Structure token. Built by `populateWindowDescriptors()`
     * during process(); consumed by `getWindowDescriptor` and the cursor-aware
     * `getActiveWindowDescriptor`.
     */
    private windowDescriptors: Map<Token, WindowDescriptor> = new Map();
    /**
     * VIEW descriptor cache — keyed by the VIEW Structure token, value is the
     * parsed `{ from, projectedFields, joins }` from `ViewDescriptorParser`.
     * Populated during process() by `populateViewDescriptors()`.
     */
    private viewDescriptors: Map<Token, ViewDescriptor> = new Map();

    /**
     * Reverse IMPLEMENTS index: for each interface name (UPPER), the list of CLASS
     * tokens that declare `IMPLEMENTS(InterfaceName)` in their attribute clause.
     * Built by `linkImplementorsPass` from the CLASS tokens' `implementedInterfaces`
     * arrays (set by handleStructureToken). First-occurrence order preserved within
     * each bucket; duplicates of the same class do not occur because each CLASS is
     * processed once.
     */
    private implementorsByInterface: Map<string, Token[]> = new Map();
    /**
     * Lazy cache for {@link getLogicalLine}. Each physical line in a continued
     * chain maps to the SAME LogicalLine object (so any line in the chain returns
     * the same answer). Cleared via {@link clearLogicalLineCache} whenever the
     * underlying tokens / line text could change.
     */
    private logicalLinesByPhysicalLine: Map<number, LogicalLine> = new Map();

    /** Where the Directive tokens are, so the OMIT-body search need not walk every token (#733). */
    private directiveIndexes: number[] = [];

    /**
     * #936 — set by a pass over a sparse read (see the constructor) when a structure of a data
     * section is still open where a CODE section begins. In a full read an END of that code
     * could close it; the sparse pass does not read the code's ENDs, so its extents are not
     * the full read's and the file has to be read in full.
     */
    public structureOpenWhereCodeBegins = false;

    /**
     * @param codeLines #936 — given for a sparse read only (tokenizer/SparseLines): per line, 1
     *   inside a CODE section and 2 on the line that opens one. Most lines of code were passed
     *   over, so the structures of the code that was read (an IF holding the searched name,
     *   whose END was passed over) cannot be paired: on a line marked 1 a structure, an END and
     *   a WHILE or UNTIL open and close nothing. Without it every token is read as before.
     */
    constructor(private tokens: Token[], private lines?: SourceLines, private readonly codeLines?: Uint8Array) {
        // 🚀 PERFORMANCE: Build indexes first for fast lookups
        this.buildIndexes();
        this.maxLabelWidth = this.processLabels();
    }

    /**
     * Idempotently add a child to a parent token's children array. Replaces
     * the legacy
     *
     *   parent.children = parent.children || [];
     *   parent.children.push(child);
     *
     * pattern that appeared at ~10 sites in this file. The `.push` is NOT
     * idempotent across `process()` passes — and `process()` is called more
     * than once on the same token array in production paths (TokenCache.
     * incrementalTokenize merging cached + freshly tokenized tokens;
     * ScopeAnalyzer / MapProcedureResolver / AttributeDiagnostics constructing
     * their own DocumentStructure on tokens the tokenizer already processed
     * once). Without a guard, every re-pass appends the same child again,
     * growing children arrays unboundedly across edits. Filed as task
     * da2e9721 after the aeb6cea dispatch-gate fix exposed the duplication
     * path. See `project_documentstructure_idempotency.md` for the broader
     * idempotency contract.
     */
    private addChildOnce(parent: Token, child: Token): void {
        if (!parent.children) parent.children = [];
        if (!parent.children.includes(child)) parent.children.push(child);
    }

    /**
     * 🚀 PERFORMANCE: Build index structures for fast lookups
     */
    private buildIndexes(): void {
        const perfStart = performance.now();
        
        // Index tokens by line for fast line-based lookups
        for (let i = 0; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            if (token.type === TokenType.Directive) this.directiveIndexes.push(i);
            if (!this.tokensByLine.has(token.line)) {
                this.tokensByLine.set(token.line, []);
            }
            this.tokensByLine.get(token.line)!.push(token);
            
            // Index labels
            if (token.type === TokenType.Label && token.label) {
                this.labelIndex.set(token.label.toUpperCase(), token);
            }
            
            // Index structures by type
            if (token.type === TokenType.Structure) {
                const structType = token.value.toUpperCase();
                if (!this.structuresByType.has(structType)) {
                    this.structuresByType.set(structType, []);
                }
                this.structuresByType.get(structType)!.push(token);
            }
        }
        
        // The parent index is built on first read (parents()), or by process(). #715: it
        // was built here and then cleared and rebuilt by process(), which nearly every
        // caller runs next - two passes over every token on each re-tokenize.

        const indexTime = performance.now() - perfStart;
        logger.perf('Built indexes', {
            'time_ms': indexTime.toFixed(2),
            'tokens': this.tokens.length,
            'labels': this.labelIndex.size,
            'lines': this.tokensByLine.size,
            'struct_types': this.structuresByType.size
        });
    }

    private parentIndexBuilt = false;

    /** The parent index, built from the tokens' current state if nothing has built it yet. */
    private parents(): Map<Token, Token> {
        if (!this.parentIndexBuilt) this.buildParentIndex();
        return this.parentIndex;
    }

    /**
     * 🚀 PERFORMANCE: Build parent relationship index for O(1) parent lookups
     * This eliminates the need for O(n) scans to find parent structures
     */
    private buildParentIndex(): void {
        this.parentIndexBuilt = true;
        const structureStack: Token[] = [];
        
        for (const token of this.tokens) {
            // Pop completed structures from the stack
            while (structureStack.length > 0) {
                const top = structureStack[structureStack.length - 1];
                if (top.finishesAt !== undefined && top.finishesAt < token.line) {
                    structureStack.pop();
                } else {
                    break;
                }
            }
            
            // Current parent is top of stack (if any)
            if (structureStack.length > 0) {
                this.parentIndex.set(token, structureStack[structureStack.length - 1]);
            }
            
            // Push new structures onto the stack
            if (this.isStructureToken(token)) {
                structureStack.push(token);
            }
        }
    }

    /**
     * Check if a token represents a structure that can have children
     */
    private isStructureToken(token: Token): boolean {
        // Structures: CLASS, INTERFACE, MAP, MODULE, GROUP, QUEUE, FILE, etc.
        if (token.type === TokenType.Structure) {
            return true;
        }
        
        // Procedures: PROCEDURE, FUNCTION, METHOD implementations
        if (token.subType === TokenType.Procedure ||
            token.subType === TokenType.GlobalProcedure ||
            token.subType === TokenType.MethodImplementation) {
            return true;
        }
        
        // Routines (nested procedures)
        if (token.subType === TokenType.Routine) {
            return true;
        }
        
        return false;
    }

    /**
     * 🚀 PERFORMANCE: Get the immediate parent token (O(1) lookup)
     * @param token The token to find the parent of
     * @returns The parent token or undefined if at top level
     */
    public getParent(token: Token): Token | undefined {
        return this.parents().get(token);
    }

    /**
     * 🚀 PERFORMANCE: Get the parent scope token (O(1) lookup)
     * A scope is a procedure, routine, or top-level structure
     * @param token The token to find the parent scope of
     * @returns The parent scope token or undefined if at top level
     */
    public getParentScope(token: Token): Token | undefined {
        let parent = this.getParent(token);
        
        // Walk up the parent chain until we find a scope-defining structure
        while (parent) {
            if (this.isScopeToken(parent)) {
                return parent;
            }
            parent = this.getParent(parent);
        }
        
        return undefined;
    }

    /**
     * Check if a token defines a scope (procedure, routine, or module-like structure)
     */
    private isScopeToken(token: Token): boolean {
        // Procedures and routines define scopes
        if (token.subType === TokenType.Procedure ||
            token.subType === TokenType.GlobalProcedure ||
            token.subType === TokenType.MethodImplementation ||
            token.subType === TokenType.Routine) {
            return true;
        }
        
        // MODULE structures define scopes
        if (token.type === TokenType.Structure && 
            token.value.toUpperCase() === 'MODULE') {
            return true;
        }
        
        return false;
    }

    /**
     * 🚀 PERFORMANCE: Get tokens on a specific line (O(1) lookup)
     * @param line Line number
     * @returns Array of tokens on that line, or undefined if no tokens
     */
    public getTokensByLine(line: number): Token[] | undefined {
        return this.tokensByLine.get(line);
    }

    /** All tokens backing this structure. Issue #233 — lets ScopeResolver operate over a
     * cached structure without re-tokenizing. */
    public getTokens(): Token[] {
        return this.tokens;
    }

    /** Issue #233 (Stage 2): the canonical scope resolver for this structure, built once and
     * cached. Use this instead of ad-hoc range scans for "what scope encloses this line?". */
    public getScopeResolver(): ScopeResolver {
        if (!this._scopeResolver) {
            this._scopeResolver = new ScopeResolver(this.tokens);
        }
        return this._scopeResolver;
    }

    /**
     * Resolves the chain of containing structures at the given line and returns
     * convenience flags for the most common predicates. Single source of truth
     * for "what container am I in" — replaces the older isInMapBlock /
     * isInModuleBlock / isInWindowStructure / isInClassBlock helpers, which now
     * call through to this method.
     *
     * Containment is strict: the structure-opening line and the END/period line
     * are NOT considered inside the structure (matches the existing helpers).
     *
     * @param line Line number to inspect (0-based)
     * @param _character Reserved for future use (cursor-character precision)
     */
    public getStructureContextAt(line: number, _character?: number): StructureContext {
        const seed = this.findSeedTokenForLine(line);
        if (!seed) return EMPTY_STRUCTURE_CONTEXT;

        const chain: Token[] = [];
        let scope: Token | null = null;

        // Walk from the seed's parent upward. We deliberately start one level
        // above the seed so a structure-keyword token on its own opening line
        // resolves to the OUTER chain rather than to itself.
        let cursor: Token | undefined = this.parents().get(seed);
        while (cursor) {
            if (cursor.type === TokenType.Structure) {
                if (
                    cursor.finishesAt !== undefined &&
                    line > cursor.line &&
                    line < cursor.finishesAt
                ) {
                    chain.push(cursor);
                }
            } else if (!scope && this.isScopeToken(cursor)) {
                scope = cursor;
            }
            cursor = this.parents().get(cursor);
        }

        return this.buildStructureContext(chain, scope);
    }

    /**
     * True iff the line is inside any structure whose keyword matches one of the
     * supplied names (case-insensitive). Convenience over getStructureContextAt
     * for ad-hoc multi-keyword checks. Returns false when no keywords are passed.
     */
    public isInsideStructure(line: number, ...keywords: string[]): boolean {
        if (keywords.length === 0) return false;
        const upper = new Set(keywords.map(k => k.toUpperCase()));
        const ctx = this.getStructureContextAt(line);
        return ctx.chain.some(t => upper.has(t.value.toUpperCase()));
    }

    /**
     * Pick a token to start the parent walk from. Prefers tokens on the queried
     * line; on blank lines walks FORWARD to the next non-empty line, falling back
     * to walking backward only past EOF.
     *
     * Why forward first: walking back from a blank line can land on a structure's
     * opening line, and the seed there is the structure's label — whose parent
     * resolves to the OUTER scope, missing the structure that actually contains
     * the queried line. Walking forward lands on a child token whose parent
     * resolves correctly through `parentIndex`.
     */
    private findSeedTokenForLine(line: number): Token | null {
        let lineTokens = this.tokensByLine.get(line);
        if (lineTokens && lineTokens.length > 0) return lineTokens[0];

        const lastLine = this.tokens[this.tokens.length - 1]?.line ?? 0;
        for (let s = line + 1; s <= lastLine; s++) {
            lineTokens = this.tokensByLine.get(s);
            if (lineTokens && lineTokens.length > 0) return lineTokens[0];
        }
        for (let s = line - 1; s >= 0; s--) {
            lineTokens = this.tokensByLine.get(s);
            if (lineTokens && lineTokens.length > 0) return lineTokens[0];
        }
        return null;
    }

    private buildStructureContext(chain: Token[], scope: Token | null): StructureContext {
        const has = (kw: string) => chain.some(t => t.value.toUpperCase() === kw);
        return {
            innermost: chain[0] ?? null,
            chain,
            scope,
            inMap: has('MAP'),
            inModule: has('MODULE'),
            inClass: has('CLASS'),
            inInterface: has('INTERFACE'),
            inWindow: has('WINDOW') || has('APPLICATION'),
            inReport: has('REPORT'),
            inFile: has('FILE'),
            inView: has('VIEW'),
            inQueueOrGroupOrRecord: has('QUEUE') || has('GROUP') || has('RECORD'),
        };
    }

    /**
     * Gets the control and structure context at a specific position
     * Used for context-aware IntelliSense features
     */
    /**
     * True when `token` is the suffix of a `Prefix:Suffix` compound — i.e. the
     * token immediately preceding it on the same line is `:`. Such a token (e.g.
     * the `Region` in `CREATE:Region`) is part of an EQUATE constant, not a
     * control declaration, so getControlContextAt must not treat it as enclosing
     * control context. Mirrors the compound-name understanding behind the
     * AttributeDiagnostics #174/#175/#177 guards. (#179)
     */
    private isCompoundNameSuffix(token: Token): boolean {
        const lineTokens = this.tokensByLine.get(token.line) || [];
        const idx = lineTokens.indexOf(token);
        if (idx <= 0) return false;
        return lineTokens[idx - 1].value === ':';
    }

    /**
     * True when `token` opens its line, optionally after a label — where a control
     * declaration's keyword sits (`TEXT,AT(...)`, `Lbl BUTTON(...)`). The same word later
     * on the line is a parameter or an argument: the `Text` in
     * `DeclApply PROCEDURE(STRING Text),PRIVATE` is no TEXT control. Mirrors
     * findControlKeyword in DeclaredAttributes. (#759)
     */
    private opensItsLine(token: Token): boolean {
        const lineTokens = this.tokensByLine.get(token.line) || [];
        for (const t of lineTokens) {
            if (t === token) return true;
            if (t.type !== TokenType.Label) return false;
        }
        return false;
    }

    /**
     * True when `line` ends with a `|` line-continuation — i.e. the following
     * physical line is a continuation of this one. Used by getControlContextAt to
     * walk only the unbroken continuation chain above the cursor (rather than a
     * blind fixed window that reaches across closed structure boundaries). (#180)
     */
    private lineHasContinuation(line: number): boolean {
        const lineTokens = this.tokensByLine.get(line) || [];
        for (let i = lineTokens.length - 1; i >= 0; i--) {
            const t = lineTokens[i];
            if (t.type === TokenType.Comment) continue;
            return t.type === TokenType.LineContinuation || t.value === '|';
        }
        return false;
    }

    public getControlContextAt(line: number, character: number): {
        controlType: string | null;
        controlToken: Token | null;
        structureType: string | null;
        structureToken: Token | null;
        isInControlDeclaration: boolean;
    } {
        // Get tokens on this line
        const lineTokens = this.tokensByLine.get(line) || [];
        
        // Walk backwards from character position to find control keyword
        let controlToken: Token | null = null;
        for (let i = lineTokens.length - 1; i >= 0; i--) {
            const token = lineTokens[i];
            
            // If we're past our position, skip
            if (token.start > character) continue;
            
            // If we hit the start of the line and it's not a control, we're done
            if (token.start < character) {
                // Check if this is a window element (control)
                if (token.type === TokenType.WindowElement ||
                    token.type === TokenType.Structure) {
                    const upperValue = token.value.toUpperCase();

                    // Check if it's a known control type — but NOT when the token is
                    // the suffix of a `Prefix:Suffix` compound (e.g. `Region` in
                    // `CREATE:Region`), which is an EQUATE constant, not a control
                    // declaration (#179), nor when it does not open its line, e.g. a
                    // parameter named `Text` (#759).
                    if (this.isControlKeyword(upperValue) && !this.isCompoundNameSuffix(token) &&
                        this.opensItsLine(token)) {
                        controlToken = token;
                        break;
                    }
                }
            }
        }
        
        // If no control found on the current line, the cursor may sit on a
        // `|`-CONTINUATION line of a control's attribute list (e.g. a control
        // declared as `BUTTON(...),AT(...), |` whose attributes continue onto the
        // next line). Walk back ONLY across the unbroken continuation chain above
        // the cursor — NOT a fixed line window.
        //
        // A fixed ~10-line window reached across closed structure boundaries: e.g.
        // a WINDOW's IMAGE control followed (after the WINDOW's END) by a CLASS
        // whose `Init PROCEDURE(),...,DERIVED` method then mis-resolved to IMAGE.
        // The continuation chain structurally excludes any declaration the cursor
        // is not actually a continuation of. (#180)
        if (!controlToken) {
            for (let checkLine = line - 1;
                 checkLine >= 0 && this.lineHasContinuation(checkLine);
                 checkLine--) {
                const prevLineTokens = this.tokensByLine.get(checkLine) || [];

                // Look for a control keyword on this continuation line
                for (const token of prevLineTokens) {
                    if (token.type === TokenType.WindowElement ||
                        token.type === TokenType.Structure) {
                        const upperValue = token.value.toUpperCase();
                        // Skip `Prefix:Suffix` compound suffixes (e.g. `Region` in
                        // `CREATE:Region`) — an EQUATE constant, not a control (#179) —
                        // and a word that does not open its line (#759).
                        if (this.isControlKeyword(upperValue) && !this.isCompoundNameSuffix(token) &&
                            this.opensItsLine(token)) {
                            controlToken = token;
                            break;
                        }
                    }
                }
                if (controlToken) break;
            }
        }
        
        // Get the parent structure (WINDOW, REPORT, etc.)
        let structureToken: Token | null = null;
        if (controlToken && controlToken.parent) {
            structureToken = controlToken.parent;
        } else {
            // TODO(Gap K follow-up): this fallback walks `structureStack`, which is
            // the build-time stack and is empty by the time external callers run.
            // Effectively dead code — to be removed once a follow-up cleanup task
            // confirms no caller relies on it. New callers should prefer
            // getStructureContextAt() instead.
            for (let i = this.structureStack.length - 1; i >= 0; i--) {
                const struct = this.structureStack[i];
                if (struct.line <= line) {
                    structureToken = struct;
                    break;
                }
            }
        }
        
        return {
            controlType: controlToken?.value.toUpperCase() || null,
            controlToken,
            structureType: structureToken?.value.toUpperCase() || null,
            structureToken,
            isInControlDeclaration: controlToken !== null
        };
    }

    /**
     * Checks if a keyword is a known control type. Delegates to `ControlService`
     * so the recognised set is the union of `clarion-controls.json`'s
     * `windowControls` and `reportControls` arrays — single source of truth
     * shared with `WordCompletionProvider.collectControls` and `AttributeService`.
     *
     * Previously this method carried its own hard-coded list that drifted from
     * the JSON: report-only controls (DETAIL, HEADER, FOOTER, FORM) were missed,
     * and any new control added to the JSON required a parallel edit here.
     * Refactored as Gap J of the DocumentStructure audit.
     */
    private isControlKeyword(keyword: string): boolean {
        return ControlService.getInstance().isControl(keyword);
    }

    /**
     * Which lines are the body of an unconditional OMIT block (after the directive, before the
     * terminator line), as a per-line flag; undefined when there are none or no source lines were
     * given. Same blocks as OmitCompileDetector: a conditional OMIT/COMPILE cannot be evaluated
     * here and stays live, and the terminator line stays live (its other text is code).
     */
    private omittedLines(): Uint8Array | undefined {
        const lines = this.lines;
        if (!lines || !this.directiveIndexes.some(i => this.tokens[i].value.toUpperCase() === 'OMIT')) return undefined;
        const blocks = OmitCompileDetector.findDirectiveBlocksInLines(this.tokens, lines.length, l => lines.at(l) ?? '', this.directiveIndexes);
        let flags: Uint8Array | undefined;
        for (const block of blocks) {
            if (block.type !== 'OMIT') continue;
            const end = block.endLine ?? lines.length;
            for (let line = block.startLine + 1; line < end; line++) {
                (flags ??= new Uint8Array(lines.length))[line] = 1;
            }
        }
        return flags;
    }

    /**
     * Inside an OMIT body, the structures open when the body began: an END or WHILE/UNTIL in the
     * body cannot close them. 0 outside an OMIT body.
     */
    private omitFloor = 0;

    /**
     * Leaves an OMIT body: a structure it opened and left open is closed with the body, on its
     * last line, and the floor is lifted.
     */
    private leaveOmitBody(lastLine: number, mapDepth: number): void {
        while (this.structureStack.length > this.omitFloor) this.structureStack.pop()!.finishesAt = lastLine;
        this.insideClassOrInterfaceOrMapDepth = mapDepth;
        this.omitFloor = 0;
    }

    public process(): void {
        // Issue #233: any cached scope resolver is stale once we re-derive structure.
        this._scopeResolver = undefined;
        const omitted = this.omittedLines();
        this.omitFloor = 0;
        // The MAP/CLASS depth when the current OMIT body began; undefined outside one.
        let mapDepthAtOmit: number | undefined;
        const codeLines = this.codeLines;
        this.structureOpenWhereCodeBegins = false;
        for (let i = 0; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            // #936: in a sparse read, a line of code opens and closes no structure.
            const codeMark = codeLines === undefined ? 0 : codeLines[token.line];
            const sparseCode = codeMark === 1;
            if (codeMark !== 0 && this.structureStack.length > 0) this.structureOpenWhereCodeBegins = true;

            // An unconditional OMIT body is not code: its structures and ENDs pair with each other
            // and never with the code around it. Compiler-verified (Clarion 12): an IF opened in an
            // OMIT body whose `.` sits just past the terminator line leaves that `.` to the IF
            // around the block. Read as code, the omitted IF took the `.`, the outer IF took the
            // next END, and every structure above it closed one END late (an ACCEPT never closed,
            // so every CYCLE in it was "outside of a LOOP or ACCEPT"). The structures around the
            // body stay on the stack, so a prototype omitted inside a MAP still reads as one.
            const inOmit = omitted !== undefined && omitted[token.line] === 1;
            if (inOmit && mapDepthAtOmit === undefined) {
                mapDepthAtOmit = this.insideClassOrInterfaceOrMapDepth;
                this.omitFloor = this.structureStack.length;
            } else if (!inOmit && mapDepthAtOmit !== undefined) {
                this.leaveOmitBody(this.tokens[i - 1].line, mapDepthAtOmit);
                mapDepthAtOmit = undefined;
            }

            // ✅ Always prioritize structure tokens first.
            // TokenType.Procedure is included for idempotency: handleProcedureToken
            // rewrites Keyword → Procedure on the first pass, so when process()
            // runs a second time on the same token array (e.g. via TokenCache
            // incrementalTokenize merging cached + freshly tokenized tokens),
            // PROCEDURE / FUNCTION tokens kept from the prior pass would otherwise
            // fall through every branch and get skipped. That made the procedureStack
            // and executionMarker assignments drift across edits — symptom: #62
            // stale-diagnostic on multi-procedure PROGRAM shapes (Alice, 2026-05-04).
            if (token.type === TokenType.Keyword ||
                token.type === TokenType.ExecutionMarker ||
                token.type === TokenType.Procedure) {
                const upperValue = token.value.toUpperCase();
                
                // Handle PROCEDURE and FUNCTION (both are procedure declarations in modern Clarion)
                if (ProcedureUtils.isProcedureKeyword(upperValue)) {
                    this.handleProcedureToken(token, i);
                    continue;
                }
                
                switch (upperValue) {
                    case "ROUTINE":
                        this.handleRoutineToken(token, i);
                        break;
                    case "CODE":
                    case "DATA":
                        // #855: `Code = 1` in a procedure body is an assignment to a
                        // variable labelled Code, not a second CODE statement.
                        if (this.isCodeOrDataStatement(token)) this.handleExecutionMarker(token);
                        break;
                    case "WHILE":
                    case "UNTIL":
                        // Check if this WHILE/UNTIL terminates a LOOP
                        if (!sparseCode) this.handleLoopTerminator(token, i);
                        break;
                }
            } else if (token.type === TokenType.Structure) {
                if (!sparseCode) this.handleStructureToken(token, i);
            } else if (token.type === TokenType.EndStatement) {
                if (!sparseCode) this.handleEndStatementForStructure(token, i);
            } else if (
                (token.type === TokenType.Label && token.start === 0) ||
                token.type === TokenType.Variable ||
                token.type === TokenType.StructurePrefix
            ) {
                // Special case: CODE/DATA at column 0 should be execution markers, not field labels
                const upperValue = token.value.toUpperCase();
                // #855: only when nothing but a comment follows it. `Code  CSTRING(16)`
                // is a field or variable labelled Code (compiler-verified legal on C10
                // and C12) and belongs to its structure like any other label.
                if ((token.type === TokenType.Label && token.start === 0) && (upperValue === 'CODE' || upperValue === 'DATA') &&
                    this.isCodeOrDataStatement(token)) {
                    if (DOCSTRUCT_TRACE) logger.info(`🔧 [ROUTINE-DATA-FIX] Handling CODE/DATA as execution marker: "${token.value}" at line ${token.line}`);
                    if (DOCSTRUCT_TRACE) logger.debug(`🔧 [ROUTINE-DATA-FIX] Handling CODE/DATA as execution marker: "${token.value}" at line ${token.line}`);
                    this.handleExecutionMarker(token);
                }
                // Add label tokens as children of their parent structure (for GROUP/QUEUE/RECORD fields).
                // #969: not the tail of a PRE:Name the tokenizer split (`Key1 KEY(LINE:Depth)`,
                // LINE being a window control): that bare Depth is a use of the field.
                else if (this.structureStack.length > 0 && !followsColon(this.tokens, i)) {
                    const parentStructure = this.structureStack[this.structureStack.length - 1];
                    const structureTypes = ["RECORD", "GROUP", "QUEUE", "FILE", "VIEW", "WINDOW", "REPORT"];
                    if (structureTypes.includes(parentStructure.value.toUpperCase())) {
                        this.addChildOnce(parentStructure, token);
                        token.parent = parentStructure;
                        token.isStructureField = true;
                        token.structureParent = parentStructure;
                        if (parentStructure.structurePrefix) {
                            token.structurePrefix = parentStructure.structurePrefix;
                        }
                        if (DOCSTRUCT_TRACE) logger.info(`📌 Added field '${token.value}' as child of structure '${parentStructure.value}'`);
                    }
                }
            }
            
        }
        if (mapDepthAtOmit !== undefined) {
            this.leaveOmitBody(this.tokens[this.tokens.length - 1].line, mapDepthAtOmit);
        }
        
        // Resolve file references for all tokens that have them
        this.resolveFileReferences();
        
        // Close any procedures that are still open at the end of the file
        this.closeRemainingProcedures();
        this.assignMaxLabelLengths();

        // Rebuild the parentIndex now that finishesAt and subType are set by process().
        // The constructor built it before process() ran, so finishesAt was undefined and
        // isStructureToken() had no subType data — the index was effectively empty.
        this.parentIndex.clear();
        this.buildParentIndex();

        // Build name-keyed indexes for procedures and routines now that subTypes are final.
        this.buildSemanticIndexes();

        // Build the FieldEquate (?Ctrl) indexes and link USE() tokens to their targets.
        this.linkUsesPass();

        // Build the EQUATE / ITEMIZE-EQUATE index. Reads `dataType` set by Charlie's
        // Gap D populator, so it must run after that — which is implicit because
        // populateDeclaredValues runs in the tokenizer step before DocumentStructure
        // is even constructed.
        this.linkEquatesPass();

        // Build the reverse IMPLEMENTS index from each CLASS token's
        // `implementedInterfaces` array (set in handleStructureToken).
        this.linkImplementorsPass();

        // Issue #233 (Rule 1): stamp each procedure/method-impl/routine with its executable
        // extent end (`codeFinishesAt`). Runs after the parentIndex rebuild + closures so
        // `children` and `finishesAt` are final. Additive — never mutates `finishesAt`.
        this.computeCodeExtents();

        // Issue #233 (Rule 4): link Local Derived Method implementations to the procedure
        // whose LOCAL data declared their CLASS. Depends on structuresByType (CLASS) and the
        // parentIndex, both final by now.
        this.linkLocalDerivedMethodsPass();

        // Invalidate the lazy logical-line cache. process() can run more than
        // once on the same DS (e.g. TokenCache fallbacks), and stale chains
        // would point at out-of-date Token references.
        this.clearLogicalLineCache();

        // Parse WINDOW / APPLICATION / REPORT header attributes into structured
        // descriptors. Runs after the logical-line cache is cleared so the pass
        // can use a fresh cache via `getLogicalLine` to handle multi-line headers
        // joined by `|` continuations.
        this.populateWindowDescriptors();

        // Parse VIEW headers + bodies into structured descriptors. Like the
        // window descriptor pass above, this runs after the logical-line cache
        // is cleared so multi-line VIEW headers / clauses can be joined cleanly.
        this.populateViewDescriptors();

        // Walk every CASE / IF structure and record its OF / OROF / ELSE / ELSIF
        // clauses on the parent token's `branches` field.
        this.populateBranches(omitted);
    }

    /**
     * Walks every CASE and IF structure and records its OF / OROF / ELSE / ELSIF
     * clauses on the parent token's `branches` array. Branches are emitted in
     * source order; each entry covers the body lines that belong to that branch
     * (up to the next branch's keyword line, or the END line for the last).
     *
     * Nested CASE/IF inside a branch are handled by their own `populateBranches`
     * pass — the outer pass skips their inner ConditionalContinuation tokens to
     * avoid double-attribution.
     *
     * `omitted` is the unconditional OMIT body flags from `process()`. A branch keyword in an
     * OMIT body belongs only to a CASE/IF opened in that body, as the body's ENDs do: an ELSE
     * left in an omitted block is not a branch of the CASE around the block.
     */
    private populateBranches(omitted: Uint8Array | undefined): void {
        const cases = this.structuresByType.get('CASE') ?? [];
        const ifs   = this.structuresByType.get('IF') ?? [];
        const containers: Token[] = [...cases, ...ifs];
        if (containers.length === 0) return;

        // #188 — collect the OF/OROF/ELSE/ELSIF branch keywords ONCE (O(T)) so each
        // container scans this small list instead of re-scanning every token in the
        // document (was O(containers × T)). Token order is preserved.
        const isBranchKeyword = (v: string): boolean => {
            const u = v.toUpperCase();
            return u === 'OF' || u === 'OROF' || u === 'ELSE' || u === 'ELSIF';
        };
        const allBranchTokens = this.tokens.filter(t =>
            t.type === TokenType.ConditionalContinuation && isBranchKeyword(t.value)
        );

        // Always reset — process() may run more than once on the same DS.
        for (const container of containers) container.branches = undefined;

        // #711 — each branch keyword goes to every container around it (line < t.line < finishesAt)
        // that has no INNER container around it too (one starting on a later line and ending
        // earlier — that block owns it). One walk in line order keeps the containers open at each
        // keyword, so a keyword checks only the few blocks enclosing it; comparing every container
        // with every other and with every keyword in the document was quadratic.
        const byStart = containers
            .filter(c => c.finishesAt !== undefined)
            .sort((a, b) => a.line - b.line);
        const owned = new Map<Token, Token[]>();
        let open: Token[] = [];
        let next = 0;
        const inOmit = (line: number): boolean => omitted !== undefined && omitted[line] === 1;
        for (const t of allBranchTokens) {
            while (next < byStart.length && byStart[next].line < t.line) open.push(byStart[next++]);
            if (open.some(c => c.finishesAt! <= t.line)) open = open.filter(c => c.finishesAt! > t.line);
            // Only a structure opened in the OMIT body can own an omitted keyword. One opened in a
            // body closes with it, so "opened in an OMIT body" here means this body.
            const keywordOmitted = inOmit(t.line);
            for (const container of open) {
                if (keywordOmitted && !inOmit(container.line)) continue;
                const inNested = open.some(n =>
                    n !== container && n.line > container.line && n.finishesAt! < container.finishesAt!
                );
                if (inNested) continue;
                const list = owned.get(container);
                if (list) list.push(t); else owned.set(container, [t]);
            }
        }

        for (const container of containers) {
            if (container.finishesAt === undefined) continue;
            const branchTokens = owned.get(container) ?? [];
            if (branchTokens.length === 0) continue;
            // Sort by source position (line then column) to be deterministic.
            branchTokens.sort((a, b) =>
                a.line !== b.line ? a.line - b.line : a.start - b.start
            );

            const branches: BranchInfo[] = [];
            for (let i = 0; i < branchTokens.length; i++) {
                const tok = branchTokens[i];
                const next = branchTokens[i + 1];
                const startLine = tok.line;
                const endLine = next ? next.line - 1 : container.finishesAt - 1;
                const kind = tok.value.toUpperCase() as BranchKind;
                const valueExpr = kind === 'ELSE' ? undefined : this.extractBranchExpression(tok);
                const entry: BranchInfo = {
                    kind,
                    startLine,
                    endLine,
                    keywordToken: tok,
                };
                if (valueExpr !== undefined) entry.valueExpr = valueExpr;
                branches.push(entry);
            }
            container.branches = branches;
        }
    }

    /**
     * Returns the conditional expression text that follows an OF / OROF / ELSIF
     * keyword on its logical line, joined across `|` continuations. Trailing
     * whitespace is trimmed; comments are already stripped by `getLogicalLine`.
     */
    private extractBranchExpression(keywordToken: Token): string | undefined {
        const logical = this.getLogicalLine(keywordToken.line);
        if (!logical) return undefined;
        const joined = logical.joinedText;
        // Find the keyword in the joined text (case-insensitive). The keyword's
        // physical column is `keywordToken.start` on its physical line, but the
        // joined text might have rewritten leading whitespace; so search for
        // the first occurrence of the keyword as a whole word.
        const re = new RegExp(`\\b${keywordToken.value.toUpperCase()}\\b`, 'i');
        const match = joined.match(re);
        if (!match || match.index === undefined) return undefined;
        const after = joined.slice(match.index + match[0].length).trim();
        return after === '' ? undefined : after;
    }

    /**
     * Walks every WINDOW, APPLICATION, and REPORT structure token and parses
     * its header line (joined across `|` continuations via Alice's Gap P
     * `getLogicalLine`) into a `WindowDescriptor`. Stored in `windowDescriptors`
     * keyed by the structure Token for O(1) lookup.
     */
    private populateWindowDescriptors(): void {
        this.windowDescriptors.clear();
        for (const containerType of ['WINDOW', 'APPLICATION', 'REPORT'] as const) {
            const tokens = this.structuresByType.get(containerType);
            if (!tokens) continue;
            for (const tok of tokens) {
                const logical = this.getLogicalLine(tok.line);
                const headerText = logical?.joinedText ?? this.getPhysicalLineText(tok.line);
                this.windowDescriptors.set(tok, WindowDescriptorParser.parse(headerText));
            }
        }
    }

    /**
     * Walks every VIEW structure, builds a logical-joined header (the
     * `MyView VIEW(File)` line) and a logical-joined body (every line strictly
     * between the VIEW opener and its END), and parses both into a
     * `ViewDescriptor`. Stored in `viewDescriptors` keyed by the VIEW Token
     * for O(1) `getViewDescriptor` lookup.
     */
    private populateViewDescriptors(): void {
        this.viewDescriptors.clear();
        const views = this.structuresByType.get('VIEW');
        if (!views) return;
        for (const view of views) {
            if (view.finishesAt === undefined) continue;
            const headerLogical = this.getLogicalLine(view.line);
            const headerText = headerLogical?.joinedText ?? this.getPhysicalLineText(view.line);

            // Build the body by joining every logical line strictly between
            // the VIEW header chain end and the END line. Skip lines that are
            // already part of the header's `|` chain.
            const bodyChunks: string[] = [];
            const headerEnd = headerLogical?.endLine ?? view.line;
            let line = headerEnd + 1;
            while (line < view.finishesAt) {
                const logical = this.getLogicalLine(line);
                if (logical) {
                    bodyChunks.push(logical.joinedText);
                    line = logical.endLine + 1;
                } else {
                    line++;
                }
            }
            const bodyText = bodyChunks.join('\n');
            this.viewDescriptors.set(view, ViewDescriptorParser.parse(headerText, bodyText));
        }
    }

    /**
     * Single-pass over the token stream that:
     *   1) builds the flat fieldEquateIndex of every `?Name` FieldEquateLabel,
     *   2) builds per-structure ?name maps for windows/reports/applications/toolbars/menubars,
     *   3) sets `linkedTo` on every USE keyword token whose argument resolves to a known
     *      FieldEquateLabel, Label/Variable, or StructurePrefix-qualified field,
     *   4) sets `hasNoFieldEquate = true` on USE tokens whose argument is the bare `?`
     *      "no field equate" idiom (a FieldEquateLabel with value `?` since the
     *      tokenizer follow-up; falls back to detecting the empty-arg form for safety).
     *
     * A duplicate ?name within one structure is a compiler WARNING, not an error
     * (`Label duplicated, second used`), and the later declaration holds the name; the
     * per-structure index follows that (#455). No diagnostic is raised for it here.
     */
    private linkUsesPass(): void {
        this.fieldEquateIndex.clear();
        this.fieldEquatesByStructure.clear();
        this.structuresByPrefix = undefined; // #711 — rebuilt from this pass's tokens

        // Container structures whose direct FieldEquateLabel descendants we map per-structure.
        const containerKeywords = ['WINDOW', 'APPLICATION', 'REPORT', 'TOOLBAR', 'MENUBAR'];

        // 1. Flat index of every ?name token in the document.
        for (const token of this.tokens) {
            if (token.type !== TokenType.FieldEquateLabel) continue;
            const key = token.value.toUpperCase();
            const list = this.fieldEquateIndex.get(key);
            if (list) list.push(token); else this.fieldEquateIndex.set(key, [token]);
        }

        // 2. Per-structure maps. Walk each known container and record the equates declared
        //    between its open and close: a FieldEquateLabel token, or the equate a control
        //    derives from the variable in its USE() (#455). When one name is declared twice the
        //    LATER declaration holds it, written or derived alike: the compiler warns
        //    `Label duplicated, second used` (test-programs/FieldEquateTest, Clarion 10 and 12).
        this.derivedFieldEquateSpans.clear();
        const keptByLine = new Map<number, Token[]>();
        const owners: Array<{ start: number; end: number }> = [];
        for (const kw of containerKeywords) {
            const containers = this.structuresByType.get(kw);
            if (!containers) continue;
            // A TOOLBAR or MENUBAR sits inside a WINDOW or APPLICATION, and that outer
            // structure is the one whose controls share a set of equates.
            const ownsControls = kw !== 'TOOLBAR' && kw !== 'MENUBAR';
            for (const c of containers) {
                if (c.finishesAt === undefined) continue;
                const perName = new Map<string, Token>();
                if (!ownsControls && owners.some(o => c.line > o.start && c.line < o.end)) {
                    // Only what its own controls kept: one that lost its name to a later
                    // control of the outer structure does not declare it.
                    for (let line = c.line + 1; line < c.finishesAt; line++) {
                        for (const equate of keptByLine.get(line) ?? []) perName.set(equate.value.toUpperCase(), equate);
                    }
                } else {
                    const derivedEnds = new Map<Token, number>();
                    // #711: start at the container, not the top of the document (quadratic per WINDOW).
                    for (let k = firstTokenAfterLine(this.tokens, c.line); k < this.tokens.length; k++) {
                        const token = this.tokens[k];
                        if (token.line >= c.finishesAt) break;
                        if (token.type === TokenType.FieldEquateLabel) {
                            perName.set(token.value.toUpperCase(), token);
                        } else if (ownsControls) {
                            const found = this.deriveFieldEquateAt(k);
                            if (!found) continue;
                            perName.set(found.equate.value.toUpperCase(), found.equate);
                            derivedEnds.set(found.equate, found.end);
                        }
                    }
                    if (ownsControls) {
                        owners.push({ start: c.line, end: c.finishesAt });
                        for (const equate of perName.values()) {
                            const end = derivedEnds.get(equate);
                            if (end !== undefined) this.derivedFieldEquateSpans.set(equate, { start: equate.start, end });
                            const onLine = keptByLine.get(equate.line);
                            if (onLine) onLine.push(equate); else keptByLine.set(equate.line, [equate]);
                        }
                    }
                }
                if (perName.size > 0) this.fieldEquatesByStructure.set(c, perName);
            }
        }

        // 3. Walk USE keyword tokens and resolve their argument to a target token.
        for (let i = 0; i < this.tokens.length; i++) {
            const t = this.tokens[i];
            if (t.value.toUpperCase() !== 'USE') continue;
            // USE outside an attribute list (e.g. a stray label, comment matching) — skip
            // unless followed immediately by '('.
            const open = this.tokens[i + 1];
            if (!open || open.value !== '(' || open.line !== t.line) continue;

            // Collect the tokens between this `(` and its matching `)`. We use the
            // token stream's existing depth tracking rather than the source string.
            const args: Token[] = [];
            let depth = 1;
            let j = i + 2;
            for (; j < this.tokens.length; j++) {
                const a = this.tokens[j];
                if (a.value === '(') { depth++; args.push(a); continue; }
                if (a.value === ')') {
                    depth--;
                    if (depth === 0) break;
                    args.push(a);
                    continue;
                }
                args.push(a);
            }

            // v1 forms only: single FieldEquateLabel, single Label/Variable, single StructurePrefix.
            // The Clarion `USE(?)` "no field equate" idiom now tokenises as a FieldEquateLabel
            // with value `?` (Gap C follow-up). It still gets the convenience flag so
            // consumers can branch on it directly without reading linkedTo's value.
            if (args.length === 0) {
                // Defensive — older tokenizer behaviour where `?` was dropped entirely.
                t.hasNoFieldEquate = true;
                continue;
            }
            if (args.length === 1) {
                const a = args[0];
                if (a.type === TokenType.FieldEquateLabel) {
                    if (a.value === '?') {
                        // Bare `?` — no underlying control; flag and skip linking.
                        t.hasNoFieldEquate = true;
                    } else {
                        t.linkedTo = a;
                    }
                    continue;
                }
                if (a.type === TokenType.StructurePrefix) {
                    // Resolve the structure-prefix target via the existing prefix machinery.
                    const target = this.resolveStructurePrefixTarget(a);
                    if (target) t.linkedTo = target;
                    continue;
                }
                if (a.type === TokenType.Variable || a.type === TokenType.Label || a.type === TokenType.Function) {
                    const target = this.labelIndex.get(a.value.toUpperCase());
                    if (target) t.linkedTo = target;
                    continue;
                }
            }
            // Multi-token argument forms — defer.
        }
    }

    /**
     * #455 - the field equate the control declares when `tokens[index]` is the `USE` of a
     * `USE(variable)`: `USE(Order)` makes `?Order`. Null for any other token, for a `USE(?Name)`,
     * and when a third parameter names the equate (utils/UseFieldEquate has the rules).
     *
     * The result is a FieldEquateLabel-shaped record that is NOT in the token stream: no `?Name`
     * is written at the declaration. It sits at the variable inside the USE(), whose extent
     * {@link getControlDeclarationSpan} gives. The name is read from the source text, because
     * the tokens drop the period of a three-part `Grp.Sub.Field`.
     *
     * The parentheses may span `|`-continued lines (the compiler takes that); the variable
     * itself must be whole on one of them.
     */
    private deriveFieldEquateAt(index: number): { equate: Token; end: number } | null {
        const use = this.tokens[index];
        if (use.value.length !== 3 || use.value.toUpperCase() !== 'USE') return null;
        const open = this.tokens[index + 1];
        if (!open || open.value !== '(' || open.line !== use.line) return null;

        // The closing parenthesis, and where each continued line's `|` cuts its text off.
        let depth = 1;
        let close: Token | undefined;
        const continuedAt = new Map<number, number>();
        for (let j = index + 2; j < this.tokens.length; j++) {
            const a = this.tokens[j];
            if (a.type === TokenType.LineContinuation || a.value === '|') { continuedAt.set(a.line, a.start); continue; }
            if (a.type === TokenType.Comment) continue;
            if (a.line !== use.line && !continuedAt.has(a.line - 1)) break; // ran off the statement
            if (a.value === '(') depth++;
            else if (a.value === ')' && --depth === 0) { close = a; break; }
        }
        if (!close) return null;

        // The argument text, one piece per physical line, joined by a space.
        const pieces: Array<{ line: number; column: number; offset: number; length: number }> = [];
        let text = '';
        for (let line = use.line; line <= close.line; line++) {
            const from = line === use.line ? open.start + 1 : 0;
            const to = line === close.line ? close.start : continuedAt.get(line);
            if (to === undefined) return null;
            const piece = this.getPhysicalLineText(line).slice(from, to);
            if (text) text += ' ';
            pieces.push({ line, column: from, offset: text.length, length: piece.length });
            text += piece;
        }

        const derived = deriveFieldEquateFromUse(text);
        if (!derived) return null;
        const at = pieces.find(p => derived.start >= p.offset && derived.end <= p.offset + p.length);
        if (!at) return null;

        const start = at.column + derived.start - at.offset;
        return {
            equate: { type: TokenType.FieldEquateLabel, value: derived.name, line: at.line, start, maxLabelLength: 0 },
            end: start + (derived.end - derived.start)
        };
    }

    /**
     * Resolve a StructurePrefix token (`PRE:Name`) to the field token it references.
     * Looks for a structure with matching `structurePrefix` and a child Label whose
     * value matches the suffix. Returns undefined when ambiguous or unresolved.
     */
    private resolveStructurePrefixTarget(prefixToken: Token): Token | undefined {
        const colonIdx = prefixToken.value.indexOf(':');
        if (colonIdx < 0) return undefined;
        const prefix = prefixToken.value.slice(0, colonIdx).toUpperCase();
        const fieldName = prefixToken.value.slice(colonIdx + 1).toUpperCase();
        if (!prefix || !fieldName) return undefined;

        // #711: the structures for each prefix, in document order, built once per pass — scanning
        // every token for every USE(PRE:Field) was quadratic in the document's size.
        if (!this.structuresByPrefix) {
            this.structuresByPrefix = new Map();
            for (const token of this.tokens) {
                if (token.type !== TokenType.Structure || !token.structurePrefix || !token.children) continue;
                const key = token.structurePrefix.toUpperCase();
                const list = this.structuresByPrefix.get(key);
                if (list) list.push(token); else this.structuresByPrefix.set(key, [token]);
            }
        }
        for (const token of this.structuresByPrefix.get(prefix) ?? []) {
            const hit = token.children!.find(c => c.value.toUpperCase() === fieldName);
            if (hit) return hit;
        }
        return undefined;
    }

    /** #711 — structures by PRE() prefix for resolveStructurePrefixTarget; reset by linkUsesPass. */
    private structuresByPrefix: Map<string, Token[]> | undefined;

    /**
     * Walk the token list once and populate procedureIndex + routineIndex by uppercase label.
     * Procedure subtypes covered: GlobalProcedure, MethodImplementation, MapProcedure,
     * MethodDeclaration, InterfaceMethod. Tokens with no label are skipped (cannot be looked
     * up by name anyway).
     */
    private buildSemanticIndexes(): void {
        this.procedureIndex.clear();
        this.routineIndex.clear();

        for (const token of this.tokens) {
            if (!token.label) continue;
            const upperKey = token.label.toUpperCase();

            const sub = token.subType;
            if (
                sub === TokenType.GlobalProcedure ||
                sub === TokenType.MethodImplementation ||
                sub === TokenType.MapProcedure ||
                sub === TokenType.MethodDeclaration ||
                sub === TokenType.InterfaceMethod
            ) {
                const list = this.procedureIndex.get(upperKey);
                if (list) list.push(token); else this.procedureIndex.set(upperKey, [token]);
            }

            if (sub === TokenType.Routine) {
                const list = this.routineIndex.get(upperKey);
                if (list) list.push(token); else this.routineIndex.set(upperKey, [token]);
            }
        }
    }

    /**
     * Builds the equate index and PRE-expands ITEMIZE_EQUATE labels.
     *
     * Detection: a column-0 Label whose line carries an `EQUATE` keyword token.
     * Charlie's Gap D `dataType` field is NOT used here, even though it would be
     * the natural check, because `populateDeclaredValues` runs at tokenize step 6
     * — AFTER `DocumentStructure.process()` (step 2) — so `dataType` is undefined
     * when this pass runs. The shared Token instances do receive `dataType` later,
     * which means consumers reading from this index post-tokenize see the enriched
     * value (e.g. `findEquate(name).dataValue`); only the in-pass detection needs
     * the line-token fallback.
     *
     * For each EQUATE Label, walks `parentIndex` upward looking for the nearest
     * ITEMIZE ancestor that carries a PRE prefix. If one is found, the Label gets
     * `prefixedEquateName = '<prefix>:<label>'` and the equateIndex receives both
     * the prefixed and the bare-name keys (callers can look up either form).
     *
     * Inner ITEMIZE without PRE inherits the next ancestor's PRE — the loop keeps
     * walking past prefix-less ITEMIZE blocks until either a PRE-bearing ancestor
     * is found or the chain ends. This handles the nested-no-PRE / outer-with-PRE
     * case that StructureDeclarationIndexer's regex pass already supports.
     *
     * TODO(Gap B follow-up): an ITEMIZE block containing a non-EQUATE statement is
     * a Clarion compile error — candidate Diagnostic, tracked separately.
     */
    private linkEquatesPass(): void {
        this.equateIndex.clear();
        this.itemizeBlocks = this.structuresByType.get('ITEMIZE')
            ? [...this.structuresByType.get('ITEMIZE')!]
            : [];

        for (const t of this.tokens) {
            if (t.type !== TokenType.Label) continue;
            if (t.start !== 0) continue;
            // Note: deliberately NOT filtering on `isStructureField`. Tokenizer step 2.5
            // (StructureProcessor.processStructureFieldPrefixes) marks every Label inside
            // a PRE-bearing structure — including ITEMIZE — as a structure field, which
            // would skip the very EQUATEs we want to index. The line-text EQUATE check
            // below is a stricter filter that already excludes non-EQUATE structure
            // fields (RECORD/GROUP/QUEUE etc. carry STRING/LONG/LIKE on their lines, not
            // EQUATE), so the redundant filter is dropped here.
            if (!this.lineContainsEquateKeyword(t.line, t.start)) continue;

            // Walk ancestors looking for the nearest ITEMIZE with a PRE prefix.
            let pre: string | undefined;
            let cursor: Token | undefined = this.parents().get(t);
            while (cursor) {
                if (
                    cursor.type === TokenType.Structure &&
                    cursor.value.toUpperCase() === 'ITEMIZE' &&
                    cursor.structurePrefix
                ) {
                    pre = cursor.structurePrefix;
                    break;
                }
                cursor = this.parents().get(cursor);
            }

            if (pre) {
                // A member already spelled with the prefix keeps its name (`BtnState:Normal`
                // under `BtnState ITEMIZE,PRE()`), it is not prefixed a second time.
                t.prefixedEquateName = t.value.toUpperCase().startsWith(pre.toUpperCase() + ':')
                    ? t.value
                    : `${pre}:${t.value}`;
                this.equateIndex.set(t.prefixedEquateName.toUpperCase(), t);
            }
            // Always index by the raw label too — callers may look up either form.
            // First-occurrence-wins on collisions (rare; would be a duplicate symbol).
            const rawKey = t.value.toUpperCase();
            if (!this.equateIndex.has(rawKey)) {
                this.equateIndex.set(rawKey, t);
            }
        }
    }

    /**
     * Builds the reverse IMPLEMENTS index. Walks every CLASS token in
     * `structuresByType.get('CLASS')` and pushes it into a per-interface bucket
     * for each name in its `implementedInterfaces` array. Names are normalised
     * to uppercase for lookup.
     */
    private linkImplementorsPass(): void {
        this.implementorsByInterface.clear();
        const classes = this.structuresByType.get('CLASS');
        if (!classes) return;

        for (const cls of classes) {
            const interfaces = cls.implementedInterfaces;
            if (!interfaces || interfaces.length === 0) continue;
            for (const ifaceName of interfaces) {
                const key = ifaceName.toUpperCase();
                const bucket = this.implementorsByInterface.get(key);
                if (bucket) bucket.push(cls);
                else this.implementorsByInterface.set(key, [cls]);
            }
        }
    }

    /**
     * Issue #233 (Rule 1). Stamps `codeFinishesAt` on every PROCEDURE / METHODIMPL / ROUTINE.
     *
     * Clarion rule: a procedure's executable code ends at the first of {its first ROUTINE,
     * the next PROCEDURE, EOF}. `finishesAt` already handles "next PROCEDURE / EOF" (it is set
     * only at those boundaries), but it deliberately spans PAST the procedure's own routines.
     * So the only missing case is the first-ROUTINE truncation, derived here from the already
     * populated `children`. For a routine (which cannot contain routines) and for a procedure
     * with no routines, `codeFinishesAt` == `finishesAt`.
     *
     * Purely additive: `finishesAt` is never changed, so the ~30 existing consumers are untouched.
     */
    private computeCodeExtents(): void {
        for (const token of this.tokens) {
            const sub = token.subType;
            const isProcedure =
                sub === TokenType.Procedure ||
                sub === TokenType.GlobalProcedure ||
                sub === TokenType.MethodImplementation;
            const isRoutine = sub === TokenType.Routine;
            if (!isProcedure && !isRoutine) continue;
            if (token.finishesAt === undefined) continue;

            if (isRoutine) {
                token.codeFinishesAt = token.finishesAt;
                continue;
            }

            // Procedure / method-impl: pull back to the line before the first child ROUTINE.
            let firstRoutineLine: number | undefined;
            for (const child of token.children ?? []) {
                if (child.subType === TokenType.Routine) {
                    if (firstRoutineLine === undefined || child.line < firstRoutineLine) {
                        firstRoutineLine = child.line;
                    }
                }
            }
            token.codeFinishesAt =
                firstRoutineLine !== undefined
                    ? Math.min(firstRoutineLine - 1, token.finishesAt)
                    : token.finishesAt;
        }
    }

    /**
     * Issue #233 (Rule 4). Links "Local Derived Methods" to their declaring procedure.
     *
     * A CLASS declared in a procedure's LOCAL data section produces methods that share the
     * declaring procedure's scope (its local data AND routines are visible inside them). The
     * language requires such methods to be implemented in the same module, immediately after
     * the declaring procedure. We therefore:
     *   1. Collect every CLASS whose enclosing scope is a GlobalProcedure (a procedure-local
     *      class) → record it on `procedure.localClassTokens` and index by class name.
     *   2. For each MethodImplementation `Class.Method`, if `Class` names a procedure-local
     *      class, bind it to the NEAREST PRECEDING such procedure (deterministic per the
     *      "immediately after" placement rule) via `declaringProcedureLine`.
     *
     * This replaces the prior heuristic of broad-scanning ALL global procedures.
     */
    private linkLocalDerivedMethodsPass(): void {
        this.methodsByDeclaringProcedureLine.clear();

        // class-name (upper) -> declaring GlobalProcedure tokens, in source order
        const localClassesByName: Map<string, Token[]> = new Map();

        const classes = this.structuresByType.get('CLASS');
        if (classes) {
            // #258: process() runs more than once on shared tokens — a bare push is
            // non-idempotent (each extra pass duplicated every entry). Reset owners
            // before rebuilding, mirroring the `branches` reset in populateBranches.
            for (const cls of classes) {
                const owner = this.getParentScope(cls);
                if (owner) owner.localClassTokens = undefined;
            }
            for (const cls of classes) {
                const owner = this.getParentScope(cls);
                if (!owner || owner.subType !== TokenType.GlobalProcedure) continue;

                const className = this.getStructureLabelName(cls);
                if (!className) continue;

                (owner.localClassTokens ??= []).push(cls);
                const key = className.toUpperCase();
                const arr = localClassesByName.get(key);
                if (arr) arr.push(owner); else localClassesByName.set(key, [owner]);
            }
        }

        if (localClassesByName.size === 0) return;

        for (const token of this.tokens) {
            if (token.subType !== TokenType.MethodImplementation) continue;
            const label = token.label;
            if (!label || !label.includes('.')) continue;

            const className = label.split('.')[0].toUpperCase();
            const candidates = localClassesByName.get(className);
            if (!candidates) continue;

            // Nearest preceding declaring procedure (a local derived method is implemented
            // immediately after the procedure that declares its class).
            let best: Token | undefined;
            for (const proc of candidates) {
                if (proc.line <= token.line && (!best || proc.line > best.line)) {
                    best = proc;
                }
            }
            if (!best) continue;

            token.declaringProcedureLine = best.line;
            const arr = this.methodsByDeclaringProcedureLine.get(best.line);
            if (arr) arr.push(token); else this.methodsByDeclaringProcedureLine.set(best.line, [token]);
        }
    }

    /**
     * Returns the column-0 label name declared on a structure token's own line
     * (e.g. `MyClass` for `MyClass CLASS(Parent)`). Mirrors the topLabel lookup used
     * by assignMaxLabelLengths. Undefined for anonymous / inline structures.
     */
    private getStructureLabelName(structureToken: Token): string | undefined {
        const sameLine = this.tokensByLine.get(structureToken.line);
        if (!sameLine) return undefined;
        const topLabel = sameLine.find(t => t.type === TokenType.Label && t.start === 0);
        return topLabel?.value;
    }

    /**
     * Issue #233 (Rule 4): the Local Derived Method implementation tokens bound to the
     * GlobalProcedure that begins on `procedureLine`. Empty when none.
     */
    public getMethodsForDeclaringProcedure(procedureLine: number): Token[] {
        return this.methodsByDeclaringProcedureLine.get(procedureLine) ?? [];
    }

    /**
     * True iff a token on `line` after column `afterColumn` has value EQUATE.
     * Used by `linkEquatesPass` to recognise EQUATE Label declarations without
     * relying on Gap D's `dataType` (which is populated later in the tokenize
     * pipeline — see linkEquatesPass docstring for the timing rationale).
     */
    private lineContainsEquateKeyword(line: number, afterColumn: number): boolean {
        const lineTokens = this.tokensByLine.get(line);
        if (!lineTokens) return false;
        for (const t of lineTokens) {
            if (t.start <= afterColumn) continue;
            if (t.value && t.value.toUpperCase() === 'EQUATE') return true;
        }
        return false;
    }

    /** #855 — a CODE or DATA statement stands alone on its line (see utils/ExecutionMarker). */
    private isCodeOrDataStatement(token: Token): boolean {
        return isBareExecutionMarker(token, line => this.tokensByLine.get(line) ?? []);
    }

    private handleExecutionMarker(token: Token): void {
        const currentProcedure = this.procedureStack[this.procedureStack.length - 1] ?? null;
        const currentRoutine = this.routineStack[this.routineStack.length - 1] ?? null;

        if (token.value.toUpperCase() === "DATA") {
            if (currentRoutine) {
                currentRoutine.hasLocalData = true;
                this.foundData = true;
            } else if (currentProcedure) {
                currentProcedure.hasLocalData = true;
                this.foundData = true;
            }
        }

        if (token.value.toUpperCase() === "CODE") {
            if (currentRoutine) {
                currentRoutine.executionMarker = token;
                if (DOCSTRUCT_TRACE) logger.info(`🚀 CODE execution marker set for ROUTINE '${currentRoutine.value}' at Line ${token.line}`);
            } else if (currentProcedure) {
                currentProcedure.executionMarker = token;
                if (DOCSTRUCT_TRACE) logger.info(`🚀 CODE execution marker set for PROCEDURE '${currentProcedure.label}' (line ${currentProcedure.line}) at Line ${token.line}. Stack depth: ${this.procedureStack.length}`);
            } else {
                logger.warn(`⚠️ CODE statement found at Line ${token.line}, but no valid procedure or routine to assign it to.`);
            }
        }
    }

    private processLabels(): number {
        let maxLabelWidth = 0;

        for (const token of this.tokens) {
            const insideExecutionCode = this.procedureStack.length > 0;

            // A CODE or DATA statement written at column 0 (the compiler accepts it) stays the
            // execution marker: the outline and the diagnostics only look for ExecutionMarker.
            // `Code  LONG` is not bare and still becomes a Label (#855).
            if (token.type === TokenType.ExecutionMarker && this.isCodeOrDataStatement(token)) continue;

            if (!insideExecutionCode && token.start === 0 && 
                token.type !== TokenType.Comment && 
                token.type !== TokenType.Directive && 
                token.type !== TokenType.EndStatement &&  // ✅ Don't convert END tokens to labels
                token.value !== '?') {
                token.type = TokenType.Label;
                token.label = token.value;
                maxLabelWidth = Math.max(maxLabelWidth, token.value.length);
                if (DOCSTRUCT_TRACE) logger.info(`📌 Label '${token.value}' detected at Line ${token.line}, structureStack.length=${this.structureStack.length}`);

                // Enrich structureType: look for a Structure/Type token after the label on the same line
                // e.g. "Names FILE,DRIVER(...)" → Names.structureType = 'FILE'
                // Must be done here (not in buildIndexes) because processLabels is what sets token.type=Label
                const lineTokens = this.tokensByLine.get(token.line);
                if (lineTokens) {
                    const structToken = lineTokens.find(t =>
                        t.start > token.start &&
                        (t.type === TokenType.Structure || t.type === TokenType.Type)
                    );
                    if (structToken) {
                        token.structureType = structToken.value.toUpperCase();
                    }
                }

                // #262: a ~60-line "field-of-structure" branch gated on
                // `this.structureStack.length > 0` was deleted here — provably dead:
                // processLabels() runs ONLY from the constructor, before process() has
                // ever pushed to structureStack, so the gate was always false. The live
                // equivalent (isStructureField / structureParent / structurePrefix /
                // addChildOnce) is process()'s field-of-structure block. The dead branch
                // was also the only writer of the never-read `nestedLabel` field,
                // removed from TokenTypes with it.
            }
        }

        return maxLabelWidth;
    }

    private assignMaxLabelLengths(): void {
        // #188 — index children by parent once (O(T)) instead of
        // `this.tokens.filter(t => t.parent === token)` per structure (O(S×T)).
        // Same predicate, just indexed → provably identical results.
        const childrenByParent = new Map<Token, Token[]>();
        for (const t of this.tokens) {
            if (!t.parent) continue;
            let arr = childrenByParent.get(t.parent);
            if (!arr) { arr = []; childrenByParent.set(t.parent, arr); }
            arr.push(t);
        }

        for (const token of this.tokens) {
            if (token.type !== TokenType.Structure) continue;

            if (token.parent && token.parent.type === TokenType.Structure) continue;
            if (token.subType === TokenType.Procedure || token.subType === TokenType.Routine) continue;

            const executionMarkerLine = token.parent?.executionMarker?.line ?? null;
            if (executionMarkerLine !== null && token.line > executionMarkerLine) {
                token.maxLabelLength = 0;
                continue;
            }

            let maxLabelLength = 0;

            // Top label: the column-0 Label on the structure's own line.
            // (tokensByLine preserves token order, so .find returns the same first match.)
            const sameLine = this.tokensByLine.get(token.line) || [];
            const topLabel = sameLine.find(t => t.type === TokenType.Label && t.start === 0);
            if (topLabel) {
                maxLabelLength = topLabel.value.length;
            }

            // All Label children. The former separate `inlineLabels` pass
            // (parent===token, start===0, Label, line>token.line) is a strict
            // subset of this loop, so its Math.max is already covered here.
            const structureTokens = childrenByParent.get(token) || [];
            for (const childToken of structureTokens) {
                if (childToken.type === TokenType.Label) {
                    maxLabelLength = Math.max(maxLabelLength, childToken.value.length);
                }
            }

            token.maxLabelLength = maxLabelLength;
        }
    }

    private handleStructureToken(token: Token, globalIndex: number): void {
        if (!token.subType) {
            // Assign the specific subType that matches the structure keyword so that
            // consumers can check token.subType === TokenType.Class etc. reliably.
            switch (token.value.toUpperCase()) {
                case 'CLASS':     token.subType = TokenType.Class; break;
                case 'INTERFACE': token.subType = TokenType.Interface; break;
                case 'QUEUE':     token.subType = TokenType.Structure; break;
                case 'GROUP':     token.subType = TokenType.Structure; break;
                default:          token.subType = TokenType.Structure; break;
            }
        }

        // 🛑 #504: JOIN opens a structure only inside a VIEW (or a JOIN nested in one) —
        // Language Reference > View Structures > JOIN. Anywhere else the `Join(` shape
        // is a prototype, a call or a label: demote it so it never eats an END.
        if (token.value.toUpperCase() === "JOIN") {
            const owner = this.structureStack[this.structureStack.length - 1];
            const ownerName = owner?.value.toUpperCase();
            if (ownerName !== "VIEW" && ownerName !== "JOIN") {
                if (DOCSTRUCT_TRACE) logger.info(`📛 Demoting JOIN at line ${token.line} – not inside a VIEW (owner: ${ownerName ?? 'none'})`);
                token.type = TokenType.Keyword;
                token.subType = undefined;
                return;
            }
        }

        // 🛑 Special handling: Skip MODULE structures that are part of CLASS attribute list
        if (token.value.toUpperCase() === "MODULE") {
            // 🚀 PERFORMANCE: Use tokensByLine index
            const sameLine = this.tokensByLine.get(token.line) || [];
            const currentIndex = sameLine.findIndex(t => t === token);

            for (let j = currentIndex - 1; j >= 0; j--) {
                const prev = sameLine[j];
                if (prev.value === ',') {
                    if (DOCSTRUCT_TRACE) logger.info(`📛 Skipping MODULE at line ${token.line} – part of CLASS attribute list`);
                    return;
                }
                if (prev.value === '(' || prev.type === TokenType.Structure || prev.type === TokenType.Keyword) {
                    break;
                }
            }
        }
        
        // 🛑 Special handling: Skip TOOLBAR when it's inside a function call like SELF.AddItem(Toolbar)
        if (token.value.toUpperCase() === "TOOLBAR") {
            // 🚀 PERFORMANCE: Use tokensByLine index
            const sameLine = this.tokensByLine.get(token.line) || [];
            const currentIndex = sameLine.findIndex(t => t === token);
            
            // Check if TOOLBAR is inside parentheses
            let insideParentheses = false;
            let parenDepth = 0;
            
            for (let j = 0; j < sameLine.length; j++) {
                const t = sameLine[j];
                if (t.value === '(') parenDepth++;
                if (t.value === ')') parenDepth--;
                
                if (j === currentIndex && parenDepth > 0) {
                    insideParentheses = true;
                    break;
                }
            }
            
            if (insideParentheses) {
                if (DOCSTRUCT_TRACE) logger.info(`📛 Skipping TOOLBAR at line ${token.line} – inside function call`);
                token.type = TokenType.Variable; // Change to variable instead
                return;
            }
        }

        // ✅ Assign the structure's label from the preceding same-line token before any
        // early return below. A structure that closes on the same line (endsOnSameLine,
        // checked further down) used to return before label assignment ran, so single-line
        // declarations like "fq QUEUE(FILE:Queue) END" never got their label ("fq") attached
        // to the token — the outline showed a bare "QUEUE" node instead of "QUEUE (fq)".
        const sameLine = this.tokensByLine.get(token.line) || [];
        const structureIndex = sameLine.indexOf(token);
        if (structureIndex > 0) {
            const prevToken = sameLine[structureIndex - 1];
            if (prevToken.type === TokenType.Label) {
                token.label = prevToken.value;
            } else if (
                structureIndex === 1 &&
                prevToken.type === TokenType.Variable &&
                (token.value.toUpperCase() === 'LOOP' || token.value.toUpperCase() === 'ACCEPT')
            ) {
                // Issue #65: indented `Label LOOP` / `Label ACCEPT` inside CODE
                // sections — the tokenizer only emits TokenType.Label at column 0,
                // so an indented loop label arrives as a leading Variable. Promote
                // it so BREAK <Label> / CYCLE <Label> can resolve to this loop.
                token.label = prevToken.value;
            }
        }

        // ✅ Check if structure ends on the same line (single-line declaration)
        // Examples: "AnswerDateTime GROUP(DateTimeType)." or "MyGroup GROUP;END"
        // Also applies to single-line control flow: "IF condition THEN statement." or "IF x THEN y END"
        // Handles line continuation: "IF x THEN | \n statement."
        //
        // #536 — the terminator is not necessarily the LAST token of the line. Statements may
        // follow it after a separator:
        //     OF DeleteKey ; IF ~RECORDS(xQ) THEN RETURN END ; GlobalRequest = Action:Delete
        // Checking only the line's last token pushed that IF onto the stack, while the END
        // handler (which treats any END sharing a line with a structure keyword as inline)
        // never popped it — so the IF stayed open, swallowed the CASE's END, and the CASE was
        // reported as unterminated. So: scan the tokens AFTER the keyword on its logical line
        // and take the first END / period at nesting depth 0, counting structures opened
        // further along the same line so that their END is not mistaken for ours
        // (`IF x THEN LOOP ; BREAK ; END ; y = 1` — that END closes the LOOP).
        let endsOnSameLine = false;
        let continuationLine = token.line;
        let depth = 0;
        let firstLine = true;
        const lastLine = this.tokens[this.tokens.length - 1].line;

        // Follow line continuations to find the actual end
        scan: while (continuationLine <= lastLine) {
            const lineTokens = this.tokensByLine.get(continuationLine) || [];

            // Find the last non-comment token on this line
            let lastSignificantToken: Token | undefined;
            for (let i = lineTokens.length - 1; i >= 0; i--) {
                const t = lineTokens[i];
                if (t.type !== TokenType.Comment) {
                    lastSignificantToken = t;
                    break;
                }
            }

            if (!lastSignificantToken) {
                break; // Empty line or only comments
            }

            // On the keyword's own line only the tokens AFTER it can terminate it.
            let i = firstLine ? lineTokens.indexOf(token) + 1 : 0;
            firstLine = false;
            for (; i < lineTokens.length; i++) {
                const t = lineTokens[i];
                if (t.type === TokenType.Comment) continue;
                if (t.type === TokenType.Structure) {
                    depth++;
                    continue;
                }
                // #584 — the word END counts only as an END statement token: a name such as
                // `access_token:end` in `IF access_token:end > 0` is not this IF's terminator.
                const isEnd = t.type === TokenType.EndStatement ||
                              t.value === '.';
                if (!isEnd) continue;
                if (depth > 0) {
                    depth--; // closes a structure opened later on this line
                    continue;
                }
                endsOnSameLine = true;
                token.finishesAt = continuationLine;
                t.inlineTerminator = true; // #578 — the END handler must not pop the stack for it
                // #586 — and it closes THIS structure, so hovering it can say so (#575 / #582).
                // A one-line structure is never pushed on the stack, so the END handler never
                // links its terminator; this scan is the only place that knows the pairing.
                t.parent = token;
                // Mark if this spans multiple lines due to continuation
                if (continuationLine > token.line) {
                    token.isSingleLineWithContinuation = true;
                }
                break scan;
            }

            // Check if this line has a continuation character
            const hasContinuation = lastSignificantToken.type === TokenType.LineContinuation ||
                                   lastSignificantToken.value === '|';

            if (!hasContinuation) {
                break; // Found the end of the statement
            }

            // Statement continues on next line
            continuationLine++;
        }
        
        // If structure ends on same line, don't push to stack (no folding needed)
        if (endsOnSameLine) {
            return;
        }
        
        // ✅ Special handling: MODULE inside CLASS/INTERFACE doesn't get pushed to stack
        // It doesn't need its own END - the CLASS/INTERFACE END terminates it
        if (token.value.toUpperCase() === 'MODULE' && this.structureStack.length > 0) {
            const parentStructure = this.structureStack[this.structureStack.length - 1];
            const parentType = parentStructure.value.toUpperCase();
            
            if (parentType === 'CLASS' || parentType === 'INTERFACE') {
                // MODULE inside CLASS/INTERFACE - don't push to stack, just set parent relationship
                token.parent = parentStructure;
                this.addChildOnce(parentStructure, token);
                // Set finishesAt to the parent's finishesAt (will be set when parent closes)
                // For now, we'll set it in handleEndStatementForStructure
                if (DOCSTRUCT_TRACE) logger.info(`📌 MODULE inside ${parentType} at Line ${token.line} - not pushing to stack`);
                return;
            }
        }

        token.maxLabelLength = 0;
        this.structureStack.push(token);

        // Add parent-child relationship with current procedure or structure
        // Special case: MODULE inside MAP should be child of MAP, not the containing procedure
        const isModuleInMap = token.value.toUpperCase() === 'MODULE' && 
                              this.structureStack.length > 1 &&
                              this.structureStack[this.structureStack.length - 2].value.toUpperCase() === 'MAP';
        
        if (isModuleInMap || this.structureStack.length > 1) {
            // Prioritize structure stack (nested structures or MODULE in MAP)
            const parentStructure = this.structureStack[this.structureStack.length - 2];
            token.parent = parentStructure;
            this.addChildOnce(parentStructure, token);
            if (DOCSTRUCT_TRACE) logger.info(`🔗 Structure ${token.value} at Line ${token.line} parented to structure ${parentStructure.value}`);

            // Mark RECORD tokens whose direct parent is a FILE — lifts the manual
            // parent-walk that consumers (e.g. StructureDiagnostics) used to do.
            if (
                token.value.toUpperCase() === 'RECORD' &&
                parentStructure.value.toUpperCase() === 'FILE'
            ) {
                token.isFileRecord = true;
            }
        } else if (this.procedureStack.length > 0) {
            // Fall back to procedure parent only if no structure parent exists
            const parentProcedure = this.procedureStack[this.procedureStack.length - 1];
            token.parent = parentProcedure;
            this.addChildOnce(parentProcedure, token);
            if (DOCSTRUCT_TRACE) logger.info(`🔗 Structure ${token.value} at Line ${token.line} parented to procedure ${parentProcedure.value}`);
        }

        // (label already assigned above, before the endsOnSameLine early return)
        if (DOCSTRUCT_TRACE) logger.info(`🧱 Opened ${token.value} at Line ${token.line} ${token.label}`);

        // ✅ Extract structure prefix if present (PRE)
        // Look for PRE attribute in the same line or next few lines
        // This works for all structure types (FILE, QUEUE, GROUP, RECORD, etc.)
        // 🚀 PERFORMANCE: Search only in relevant lines
        const searchEndLine = Math.min(token.line + 20, this.tokens[this.tokens.length - 1]?.line || token.line);
        
        prefixSearch: for (let line = token.line; line <= searchEndLine; line++) {
            const tokensInLine = this.tokensByLine.get(line) || [];
            
            for (let idx = 0; idx < tokensInLine.length; idx++) {
                const t = tokensInLine[idx];

                // If we hit an END statement or another structure, stop searching
                if (t.type === TokenType.EndStatement ||
                    (t.type === TokenType.Structure && t !== token)) {
                    break prefixSearch;
                }

                // Look for PRE attribute
                if (t.value.toUpperCase() === "PRE") {
                    // Check if PRE is followed by parentheses with a prefix
                    if (idx + 1 < tokensInLine.length && tokensInLine[idx + 1].value === "(") {
                        let prefixValue = "";
                        let j = idx + 2;

                        // Extract the prefix value inside the parentheses
                        while (j < tokensInLine.length && tokensInLine[j].value !== ")") {
                            prefixValue += tokensInLine[j].value;
                            j++;
                        }

                        if (prefixValue) {
                            token.structurePrefix = prefixValue;
                            if (DOCSTRUCT_TRACE) logger.info(`📌 Found structure prefix: ${prefixValue} for ${token.value} at Line ${token.line}`);
                        }
                    }
                    // An ITEMIZE with an empty prefix (`Color ITEMIZE,PRE` / `,PRE()`) uses its own
                    // label: its members are `Color:Name`. Without a label there is no prefix.
                    // A member labelled `Pre` (a column-0 Label) is not the attribute.
                    if (!token.structurePrefix && token.label && t.type !== TokenType.Label &&
                        token.value.toUpperCase() === 'ITEMIZE') {
                        token.structurePrefix = token.label;
                    }
                    break prefixSearch;
                }
            }
        }

        if (["CLASS", "MAP", "INTERFACE", "MODULE"].includes(token.value.toUpperCase())) {
            if (DOCSTRUCT_TRACE) logger.info(`Checking if ${token.value.toUpperCase()} is inline`);
            // 🚀 PERFORMANCE: Use tokensByLine index
            const sameLine = this.tokensByLine.get(token.line) || [];
            if (DOCSTRUCT_TRACE) logger.info(`Same line tokens: ${sameLine.map(t => t.value).join(", ")}`);
            const currentIndex = sameLine.findIndex(t => t === token);
            let isInlineAttribute = false;

            for (let j = currentIndex - 1; j >= 0; j--) {
                const prev = sameLine[j];
                if (prev.value === ',') {
                    isInlineAttribute = true;
                    break;
                }
                if (prev.value === '(' || prev.type === TokenType.Structure || prev.type === TokenType.Keyword) {
                    break;
                }
            }

            if (DOCSTRUCT_TRACE) logger.info(`Is inline attribute: ${isInlineAttribute}`);

            if (!isInlineAttribute) {
                this.insideClassOrInterfaceOrMapDepth++;
                // Store the structure type in the token's value
                // We'll use this later to identify the type of structure
                if (DOCSTRUCT_TRACE) logger.info(`Inside ${token.value.toUpperCase()} structure, depth: ${this.insideClassOrInterfaceOrMapDepth}`);
                
                // Special handling for MAP structure: look for shorthand procedure declarations
                if (token.value.toUpperCase() === "MAP") {
                    if (DOCSTRUCT_TRACE) logger.info(`🗺️ Found MAP structure at line ${token.line}, calling processShorthandProcedures()`);
                    this.processShorthandProcedures(token, globalIndex);
                }
            } else {
                if (DOCSTRUCT_TRACE) logger.info('Skipping inline attribute');
                return;
            }
        }

        // ✅ Extract IMPLEMENTS() interface names for CLASS tokens
        if (token.value.toUpperCase() === 'CLASS' && token.subType === TokenType.Class) {
            const lineTokens2 = this.tokensByLine.get(token.line) || [];
            const ifaceNames: string[] = [];
            for (let i = 0; i < lineTokens2.length - 1; i++) {
                const t = lineTokens2[i];
                if (t.value.toUpperCase() === 'IMPLEMENTS' && lineTokens2[i + 1]?.value === '(') {
                    // Collect the name inside the parens
                    let j = i + 2;
                    let name = '';
                    while (j < lineTokens2.length && lineTokens2[j].value !== ')') {
                        name += lineTokens2[j].value;
                        j++;
                    }
                    if (name) ifaceNames.push(name);
                }
            }
            if (ifaceNames.length > 0) {
                token.implementedInterfaces = ifaceNames;
                if (DOCSTRUCT_TRACE) logger.info(`📋 CLASS '${token.label}' implements: ${ifaceNames.join(', ')}`);
            }
        }

        // Store the structure's actual indent position for later use when closing with END
        // Use the structure token's actual start position, not maxLabelWidth
        let indentLevel = token.start;
        this.structureIndentMap.set(token, indentLevel);
    }

    /**
     * Process shorthand procedure declarations in MAP structures
     * In MAP structures, procedures can be declared without the PROCEDURE keyword
     * Format: ProcedureName(parameters),returnType
     *
     * Handles two tokenization patterns:
     * 1. Single token: "Dos2DriverPipe(Long pOpCode, long pClaFCB, long pVarList)"
     * 2. Separate tokens: "SaveRecord" followed by "(" token
     */
    private processShorthandProcedures(mapToken: Token, mapIndex: number): void {
        if (mapIndex === -1) return;
        
        if (DOCSTRUCT_TRACE) logger.info(`🔍 Processing shorthand procedures in MAP at line ${mapToken.line}`);
        
        // Find the END statement for this MAP
        let endIndex = -1;
        let depth = 1;
        // Innermost enclosing structure, so a declaration inside MODULE('x.clw') is
        // parented to that MODULE and not to the outer MAP. Consumers rely on the
        // distinction: a bare entry parented to the MAP is a self-declaration (#338),
        // one parented to a MODULE is implemented in the file that MODULE names.
        const structureStack: Token[] = [mapToken];
        
        for (let i = mapIndex + 1; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            
            if (token.type === TokenType.Structure) {
                depth++;
                structureStack.push(token);
            } else if (token.type === TokenType.EndStatement) {
                depth--;
                if (depth === 0) {
                    endIndex = i;
                    break;
                }
                if (structureStack.length > 1) structureStack.pop();
            }
            
            // #597 — a prototype name may carry a PRE:FIX: chain, and indented (which is
            // how prototypes are actually written inside a MAP) the tokenizer's
            // PREFIX:Field pattern takes over. That pattern captures exactly ONE colon,
            // so the same name arrives in different shapes depending on how many colons
            // it has and how long the prefix is: `WIN:Show` as one StructurePrefix token,
            // `reg:WIN:Show` as three tokens, `LONGPREFIX:Name` as three of other types
            // again. The type tests below were written for the unprefixed shapes only, so
            // a one-token prefixed name was skipped on type and a split one was labelled
            // with its tail alone — dropping the prefix that every consumer then searches
            // for. resolvePrefixedName puts the name back together whichever way it split.
            const prefixed = resolvePrefixedName(this.tokens, i);
            const isChainTail = prefixed.startIndex !== i;
            // A prefixed name only counts as a declaration when it STARTS its line. That
            // is what keeps a prefixed TYPE ARGUMENT — `BuildIt(GROUP(CFG:Type) pG)` —
            // from being read as a second prototype. The unprefixed shapes keep the
            // looser test they already had, so nothing that worked before changes.
            const isPrefixedName = (isChainTail || token.type === TokenType.StructurePrefix) &&
                                   prefixedNameStartsLine(this.tokens, i);

            // Pattern 1: Look for tokens that contain an opening parenthesis in the same token value
            // In shorthand syntax, the procedure name and opening parenthesis are in the same token
            if (token.value.includes("(") && token.value !== "(" &&
                // #477: compare the NAME half exactly, not the whole fused value by
                // prefix. `MODULE('f.clw')` must still be excluded — but `ModuleList(1)`
                // is a prototype, and the old `startsWith("module")` rejected both.
                !MAP_STRUCTURE_KEYWORD.test(token.value.split("(")[0].trim()) &&
                !token.value.startsWith("!")) {
                // This looks like a shorthand procedure declaration
                token.subType = TokenType.MapProcedure;
                token.parent = mapToken;
                this.addChildOnce(mapToken, token);

                // Extract the procedure name (everything before the opening parenthesis)
                const procName = token.value.split("(")[0].trim();

                // CRITICAL FIX: Set the token's label to the procedure name
                // This ensures it will be displayed correctly in the outline view
                token.label = procName;
                
                if (DOCSTRUCT_TRACE) logger.info(`📌 Found MAP shorthand procedure (single token): ${procName} at line ${token.line}`);
            }
            // Pattern 2: Check if this token is followed by "(" (separate tokens)
            else if ((token.type === TokenType.Function ||
                      token.type === TokenType.Variable ||
                      token.type === TokenType.Label ||
                      isPrefixedName) &&
                     i + 1 < this.tokens.length &&
                     this.tokens[i + 1].value === "(" &&
                     // #477: these were `startsWith("module")` / `startsWith("map")`,
                     // meant to exclude the keywords themselves. They also excluded every
                     // procedure whose NAME merely begins with those letters — MapFoo,
                     // Mapper, ModuleList — so a real prototype was never marked, and
                     // missing-map-declaration fired on it permanently, with no edit to
                     // the MAP able to silence it. Pattern 3 below already compares
                     // exactly; these now match it.
                     // #597: the guards test the JOINED name, not this one token. For an
                     // unprefixed name the two are the same string, so nothing changes;
                     // for a chain they ask the right question — `LONGPREFIX:Name` is a
                     // procedure, even though its tail token alone is the NAME attribute.
                     !MAP_STRUCTURE_KEYWORD.test(prefixed.name) &&
                     !token.value.startsWith("!") &&
                     !isAttributeKeyword(prefixed.name)) {
                // This looks like a shorthand procedure declaration with separate tokens
                token.subType = TokenType.MapProcedure;
                token.parent = mapToken;
                this.addChildOnce(mapToken, token);

                // Set the token's label to the procedure name (#597: prefix chain included)
                token.label = prefixed.name;

                if (DOCSTRUCT_TRACE) logger.info(`📌 Found MAP shorthand procedure (separate tokens): ${prefixed.name} at line ${token.line}`);
            }
            // Pattern 3: BARE declaration - a name alone on its line, with no parameter
            // list at all. This is the shape template-generated apps emit for
            // parameterless procedures:
            //
            //     MAP
            //       MODULE('demoleg002.clw')
            //         BrowseInvoice
            //       END
            //     END
            //
            // Patterns 1 and 2 both key off a '(', so a bare name matched neither and
            // kept its tokenized type (Variable) with no subType. Every consumer that
            // asks "is this a MAP declaration?" tests subType against MapProcedure, so
            // the declaration was invisible to all of them: findMapDeclarationInMemberFile
            // located the right MODULE block, found zero declarations inside it, and
            // missing-map-declaration fired on a procedure that IS declared (#462).
            // A MAP body holds only prototypes and MODULE blocks, so an identifier that
            // STARTS a line here is a prototype.
            //
            // #466: the original cut also required the name to be the LAST token on its
            // line, which silently excluded most of the form. The Language Reference
            // (prototype_syntax.htm) gives the keyword-less prototype as:
            //
            //   name [(parameter list)] [,return type] [,calling convention] [,RAW]
            //        [,NAME( )] [,TYPE] [,DLL( )] [,PROC] [,PRIVATE]
            //
            // so everything after the name is optional AND repeatable — `MyProc,LONG`,
            // `MyProc,NAME('_x')`, `Func46(*CSTRING),REAL,C,RAW` are all prototypes. The
            // parenthesised forms are Pattern 2's; this one now accepts a following
            // comma, which covers every attribute tail.
            //
            // The load-bearing guard is that the name STARTS its line — that is what
            // separates a prototype from an argument, a continuation, or an attribute of
            // something else, and it is kept exactly as it was.
            else if ((token.type === TokenType.Variable ||
                      token.type === TokenType.Label ||
                      token.type === TokenType.Function ||
                      isPrefixedName) &&
                     token.subType === undefined &&
                     !isAttributeKeyword(prefixed.name) &&
                     !MAP_PROTOTYPE_NON_NAME.test(prefixed.name) &&
                     !token.value.startsWith("!") &&
                     /^[A-Za-z_][A-Za-z0-9_:.]*$/.test(prefixed.name) &&
                     // #597: the starts-its-line test now asks whether the NAME starts the
                     // line, prefix chain included. Asking it of the tail token alone
                     // rejected every split prefixed name, because a chain sat in front of
                     // it. For an unprefixed name this is the same test as before.
                     prefixedNameStartsLine(this.tokens, i) &&
                     (this.tokens[i + 1] === undefined ||
                      this.tokens[i + 1].line !== token.line ||
                      this.tokens[i + 1].value === ",")) {
                const owner = structureStack[structureStack.length - 1];
                token.subType = TokenType.MapProcedure;
                token.label = prefixed.name;
                token.parent = owner;
                this.addChildOnce(owner, token);

                if (DOCSTRUCT_TRACE) logger.info(`Found MAP bare procedure declaration: ${prefixed.name} at line ${token.line} inside ${owner.value.toUpperCase()}`);
            }
        }
    }

    private handleLoopTerminator(token: Token, index: number): void {
        // WHILE or UNTIL can terminate a LOOP if:
        // 1. It's not at the beginning of the LOOP (LOOP WHILE... or LOOP UNTIL...)
        // 2. There's a LOOP on the structure stack
        
        // Find the NEAREST (innermost) open LOOP — search from the top of the
        // stack down. Using the outermost match (findIndex) misattributes a
        // header-form `LOOP UNTIL …` / `LOOP WHILE …` to an enclosing LOOP when
        // loops are nested: the same-line guard below then compares against the
        // wrong loop, treats the header condition as a terminator, and closes the
        // inner loop on its own line. (#178)
        let loopIndex = -1;
        for (let i = this.structureStack.length - 1; i >= this.omitFloor; i--) {
            if (this.structureStack[i].value.toUpperCase() === 'LOOP') {
                loopIndex = i;
                break;
            }
        }
        if (loopIndex === -1) {
            // No LOOP to terminate - this must be LOOP WHILE/UNTIL (at the start)
            return;
        }
        
        const loopStructure = this.structureStack[loopIndex];
        
        // Check if this WHILE/UNTIL is on the same line as the LOOP
        // If so, it's the opening condition, not a terminator
        if (loopStructure.line === token.line) {
            return;
        }
        
        // This WHILE/UNTIL terminates the LOOP
        // Pop everything from the stack until we get to (and including) the LOOP
        while (this.structureStack.length > loopIndex) {
            const poppedStructure = this.structureStack.pop()!;
            poppedStructure.finishesAt = token.line;
            if (DOCSTRUCT_TRACE) logger.info(`🔚 Closed ${poppedStructure.value} at Line ${token.line} (terminated by ${token.value.toUpperCase()})`);
        }
    }

    private handleEndStatementForStructure(token: Token, index: number): void {
        // ✅ An inline terminator closes a structure that opened on its own logical line, and was
        // claimed as such by that structure's same-line scan (handleStructureToken, #536).
        // #578 — this used to be "any structure keyword on the same line", which also caught an
        // END that comes BEFORE a one-line structure (`END ; IF c THEN d = 1.`) or AFTER one that
        // is already closed (`IF a THEN b = 1. END`): the structure the END really closes stayed
        // open (CBWndPreview.clw, ~1,900 lines). Asking whether this token IS a claimed terminator
        // keeps both sides of the decision in one place.
        if (token.inlineTerminator) {
            if (DOCSTRUCT_TRACE) logger.info(`🔚 Inline terminator '${token.value}' at Line ${token.line} (not popping stack)`);
            return;
        }
        
        // A period reached on the tail of a `|`-continued statement used to return here without
        // popping, on the premise that it "ends a continued statement, not a structure". Clarion
        // has no statement-terminating period: a standalone `.` is the END equivalent and nothing
        // else, whether or not the statement it follows was split across lines. Bailing left the
        // structure open, so the next END popped IT and its parent was reported unterminated —
        //
        //     IF hr = 0
        //       RETURN SELF.Run(a, b, |
        //         c, d).
        //     END
        //
        // where the `.` closes the inner IF and the END closes the outer one. Line continuation is
        // the tokenizer's concern; by the time a `.` arrives here typed as an EndStatement, the
        // decision that it IS a terminator has already been made.

        // Look ahead to find the next non-comment token. #188 — use the caller's
        // loop index instead of this.tokens.indexOf(token) (O(T) per END → O(1)).
        const currentIndex = index;
        let nextSignificantToken: Token | undefined;
        
        for (let i = currentIndex + 1; i < this.tokens.length; i++) {
            const t = this.tokens[i];
            // Skip comments and continue to next line
            if (t.type === TokenType.Comment) continue;
            // Found a token on a different line
            if (t.line > token.line) {
                nextSignificantToken = t;
                break;
            }
        }
        
        const nextValue = nextSignificantToken?.value.toUpperCase();
        const isElseOrElsif = nextValue === 'ELSE' || nextValue === 'ELSIF';
        const isOf = nextValue === 'OF';
        
        // This END/period terminates a structure from the stack
        // Simply pop the last opened structure - Clarion uses explicit END markers, not indentation
        // In an OMIT body, an END with nothing of the body's own left to close closes nothing.
        const lastStructure = this.structureStack.length > this.omitFloor ? this.structureStack.pop() : undefined;
        if (lastStructure) {
            lastStructure.finishesAt = token.line;
            
            // ✅ Set parent relationship so END knows what it closes
            token.parent = lastStructure;
            
            if (DOCSTRUCT_TRACE) logger.info(`🔚 Closed ${lastStructure.value} at Line ${token.line}`);
            
            // ✅ Special handling: Check if the structure that's NOW on top of the stack
            // (after popping) is an IF/CASE that continues with ELSE/ELSIF/OF
            if (this.structureStack.length > 0) {
                const parentStructure = this.structureStack[this.structureStack.length - 1];
                const parentType = parentStructure.value.toUpperCase();
                
                if ((parentType === 'IF' && isElseOrElsif) || (parentType === 'CASE' && isOf)) {
                    // The END closed a nested structure/branch, but the parent IF/CASE continues
                    if (DOCSTRUCT_TRACE) logger.info(`🔄 ${parentType} at Line ${parentStructure.line} continues with ${nextValue} at Line ${nextSignificantToken!.line}`);
                    // Parent IF/CASE stays on stack, will be closed by a later END
                }
            }
            
            if (["CLASS", "MAP", "INTERFACE", "MODULE"].includes(lastStructure.value.toUpperCase())) {
                this.insideClassOrInterfaceOrMapDepth = Math.max(0, this.insideClassOrInterfaceOrMapDepth - 1);
                if (DOCSTRUCT_TRACE) logger.info(`Exiting ${lastStructure.value.toUpperCase()} structure, depth: ${this.insideClassOrInterfaceOrMapDepth}`);
            }
        }
    }

    /**
     * #804 — the token a PROCEDURE takes its label from. A long label often stands alone on its
     * line, continued with `|` (and maybe a comment), with PROCEDURE on the next: step back over
     * the continuation to the label.
     */
    private indexBeforeProcedure(index: number): number {
        let i = index - 1;
        let continued = false;
        while (i >= 0 && (this.tokens[i].type === TokenType.LineContinuation || this.tokens[i].type === TokenType.Comment)) {
            if (this.tokens[i].type === TokenType.LineContinuation) continued = true;
            i--;
        }
        // Only across a continuation: a comment alone on the line above is not part of this statement.
        return continued ? i : index - 1;
    }

    private tokenBeforeProcedure(index: number): Token | undefined {
        return this.tokens[this.indexBeforeProcedure(index)];
    }

    private handleProcedureInsideDefinition(token: Token, index: number): void {
        const prevToken = this.tokenBeforeProcedure(index);
        if (prevToken?.type === TokenType.Label) {
            token.label = prevToken.value;
         //   token.subType = TokenType.Procedure; // optional but useful
            if (DOCSTRUCT_TRACE) logger.info(`📌 Found method definition '${token.label}' at line ${token.line} inside CLASS/MAP`);
        }
    }

    private handleProcedureToken(token: Token, index: number): void {
        // #804: the name is assembled from the label's position and line, which a `|` continuation
        // may put on the line above the PROCEDURE.
        const prevIndex = this.indexBeforeProcedure(index);
        const prevToken = this.tokens[prevIndex];
        const nameLine = prevToken?.line ?? token.line;
    
        // 🧠 Determine token type based on context
        if (this.insideClassOrInterfaceOrMapDepth > 0) {
            // It's a declaration inside CLASS, MAP, INTERFACE, or MODULE
            const parent = this.structureStack[this.structureStack.length - 1];
            const parentType = parent?.value.toUpperCase();
            token.label = prevToken?.value ?? "AnonymousMethod";
        
            token.type = TokenType.Procedure; // ✅ Always keep as Procedure
            if (parentType === "CLASS") {
                token.subType = TokenType.MethodDeclaration;
            } else if (parentType === "MAP") {
                token.subType = TokenType.MapProcedure;
                if (DOCSTRUCT_TRACE) logger.info(`📌 Found MAP procedure: ${token.label}`);
            } else if (parentType === "MODULE") {
                token.subType = TokenType.MapProcedure; // Use same type for MODULE procedures
                if (DOCSTRUCT_TRACE) logger.info(`📌 Found MODULE procedure: ${token.label}`);
            } else if (parentType === "INTERFACE") {
                token.subType = TokenType.InterfaceMethod;
            } else {
                token.subType = TokenType.MethodDeclaration; // fallback
            }
        
            token.parent = parent;
            this.addChildOnce(parent, token);

            if (DOCSTRUCT_TRACE) logger.info(`📌 Declared ${TokenType[token.subType]} '${token.label}' inside ${parentType} at line ${token.line}`);
            return;
        }
        
        // Only close the previous procedure if we're not inside a CLASS/MAP/INTERFACE
        const lastProc = this.procedureStack[this.procedureStack.length - 1];
        if (lastProc) {
            this.handleProcedureClosure(token.line - 1);
        }
        
        // Check for method implementation: Look for pattern like "ClassName.MethodName PROCEDURE"
        // This could be tokenized as: Label(ClassName) + Variable(MethodName) + Keyword(PROCEDURE)
        // Or for interface methods: Label(ClassName) + Variable(InterfaceName) + Variable(MethodName) + Keyword(PROCEDURE)
        // Or in some cases: Label(ClassName.MethodName) + Keyword(PROCEDURE)
        // Or interface: Label(ClassName.InterfaceName.MethodName) + Keyword(PROCEDURE)
        let isMethodImpl = false;
        let fullProcedureName = prevToken?.value ?? "AnonymousProcedure";
        
        // Check if prevToken is a label, variable, attribute, or structure field that might be part of a method name.
        // StructurePrefix counts too: a method name carrying a SINGLE colon (e.g. `Free:qLegend` in
        // `GraphLegendClass.Free:qLegend PROCEDURE`) is captured whole by StructurePrefix's
        // `Prefix:Field` pattern, so it arrives here as the prevToken. Without it such a line never
        // enters this block at all and falls through to GlobalProcedure named just the colon segment.
        if (prevToken?.type === TokenType.Label || prevToken?.type === TokenType.Variable ||
            prevToken?.type === TokenType.Attribute || prevToken?.type === TokenType.StructureField ||
            prevToken?.type === TokenType.StructurePrefix) {
            // Check if the previous token contains dots (entire qualified name in one token)
            if (prevToken.value.includes(".")) {
                // The previous token itself contains dots (e.g., "IConnection.CloseSocket" for 3-part)
                // Look back for a Label token on the same line to find the class name prefix
                const prevPrevToken = prevIndex >= 1 ? this.tokens[prevIndex - 1] : undefined;
                if (prevPrevToken && prevPrevToken.line === nameLine && prevPrevToken.type === TokenType.Label) {
                    fullProcedureName = prevPrevToken.value + '.' + prevToken.value;
                } else {
                    fullProcedureName = prevToken.value;
                }
                isMethodImpl = true;
            } else {
                // Build the full name by looking back at previous tokens on the same line
                // Collect all tokens before PROCEDURE that are part of the qualified name
                const nameParts: string[] = [prevToken.value];
                let segmentStart = prevToken.start;
                let lookbackIndex = prevIndex - 1;

                const isNamePartToken = (t: Token) =>
                    t.type === TokenType.Label || t.type === TokenType.Variable ||
                    t.type === TokenType.Attribute || t.type === TokenType.StructurePrefix;

                // Look back to collect ClassName.InterfaceName.MethodName pattern
                while (lookbackIndex >= 0) {
                    const lookbackToken = this.tokens[lookbackIndex];

                    // Stop if we're on a different line
                    if (lookbackToken.line !== nameLine) break;

                    // A bare ':' immediately touching the segment being built continues a
                    // chained colon-qualified identifier (e.g. "My:My:Method") rather than
                    // ending the name. StructurePrefix's own pattern only captures ONE colon
                    // segment ("Prefix:Field"), so a second colon in the chain gets tokenized
                    // as a stray Delimiter — glue it (and the piece before it) back onto the
                    // segment instead of letting it stop the walk.
                    if (lookbackToken.type === TokenType.Delimiter && lookbackToken.value === ':' &&
                        lookbackToken.start + 1 === segmentStart) {
                        const before = lookbackIndex >= 1 ? this.tokens[lookbackIndex - 1] : undefined;
                        if (before && before.line === nameLine && isNamePartToken(before) &&
                            before.start + before.value.length === lookbackToken.start) {
                            nameParts[0] = before.value + ':' + nameParts[0];
                            segmentStart = before.start;
                            lookbackIndex -= 2;
                            continue;
                        }
                        break;
                    }

                    // Stop if we hit a non-name token
                    if (!isNamePartToken(lookbackToken)) break;

                    // Add this part to the beginning
                    nameParts.unshift(lookbackToken.value);
                    segmentStart = lookbackToken.start;
                    lookbackIndex--;
                }

                // If we collected more than one part, it's a method implementation
                if (nameParts.length > 1) {
                    fullProcedureName = nameParts.join('.');
                    isMethodImpl = true;
                }
            }
        }
        
        token.label = fullProcedureName;
        token.type = TokenType.Procedure; // ✅ Always keep as Procedure
        token.subType = isMethodImpl ? TokenType.MethodImplementation : TokenType.GlobalProcedure;
        
        // Skip assigning parent for method implementations — handled in postprocessing
        if (!isMethodImpl && this.structureStack.length > 0) {
            const parent = this.structureStack[this.structureStack.length - 1];
            token.parent = parent;
            this.addChildOnce(parent, token);
        }
        
        this.procedureStack.push(token);
        
        if (DOCSTRUCT_TRACE) logger.info(`📌 Registered ${TokenType[token.subType]} '${token.label}' at line ${token.line}`);
    }

    private handleRoutineToken(token: Token, index: number): void {
        if (this.procedureStack.length === 0) return;

        this.handleRoutineClosure(token.line - 1);

        let parentProcedure = this.procedureStack[this.procedureStack.length - 1];
        token.parent = parentProcedure;
        this.addChildOnce(parentProcedure, token);

        token.subType = TokenType.Routine;
        const prevToken = this.tokens[index - 1];
        token.label = prevToken?.value ?? "AnonymousRoutine";

        this.routineStack.push(token);
        this.foundData = false;
    }

    private handleProcedureClosure(endLine: number): void {
        const lastProcedure = this.procedureStack.pop();
        if (lastProcedure) {
            if (DOCSTRUCT_TRACE) logger.info(`📤 Closed ${lastProcedure.subType} ${lastProcedure.value} at line ${endLine}`);
            lastProcedure.finishesAt = endLine;
        }

        while (this.routineStack.length > 0) {
            this.handleRoutineClosure(endLine);
        }
    }

    private handleRoutineClosure(endLine: number): void {
        if (this.routineStack.length > 0) {
            const lastRoutine = this.routineStack.pop();
            if (lastRoutine) {
                lastRoutine.finishesAt = endLine;
            }
        }
    }

    public closeRemainingProcedures(): void {
        while (this.procedureStack.length > 0) {
            const lastProcedure = this.procedureStack.pop();
            if (lastProcedure) {
                lastProcedure.finishesAt = this.tokens[this.tokens.length - 1]?.line ?? 0;
                logger.warn(`⚠️ [EOF] PROCEDURE '${lastProcedure.value}' closed at Line ${lastProcedure.finishesAt}`);
            }
        }

        while (this.routineStack.length > 0) {
            const lastRoutine = this.routineStack.pop();
            if (lastRoutine) {
                lastRoutine.finishesAt = this.tokens[this.tokens.length - 1]?.line ?? 0;
                logger.warn(`⚠️ [EOF] ROUTINE '${lastRoutine.value}' closed at Line ${lastRoutine.finishesAt}`);
            }
        }
    }

    /**
     * Resolve file references for tokens that contain file references
     * Handles MODULE, INCLUDE, LINK, MEMBER, etc. by checking token sequences
     */
    private resolveFileReferences(): void {
        // Note: We're storing unresolved filenames
        // Actual path resolution happens via RedirectionParser when needed
        // #807: an INCLUDE in a COMPILE/OMIT block that does not compile is decided by
        // TokenCache.applyConditionalIncludes, which knows the file's path; not here.

        for (let i = 0; i < this.tokens.length; i++) {
            const token = this.tokens[i];
            if (!token.value) continue;
            
            const upperValue = token.value.toUpperCase();
            
            // Check for MODULE followed by ('filename')
            if (upperValue === 'MODULE') {
                const filename = this.extractFilenameAfterKeyword(i);
                if (filename) {
                    token.referencedFile = filename;
                    if (DOCSTRUCT_TRACE) logger.info(`✅ MODULE token at line ${token.line} references: ${token.referencedFile}`);
                }
            }
            
            // Check for LINK followed by ('filename') or ('filename',num)
            if (upperValue === 'LINK') {
                const filename = this.extractFilenameAfterKeyword(i);
                if (filename) {
                    token.referencedFile = filename;
                    if (DOCSTRUCT_TRACE) logger.info(`✅ LINK token at line ${token.line} references: ${token.referencedFile}`);
                }
            }
            
            // Check for INCLUDE followed by ('filename')
            if (upperValue === 'INCLUDE') {
                const filename = this.extractFilenameAfterKeyword(i);
                if (filename) {
                    token.referencedFile = filename;
                    if (DOCSTRUCT_TRACE) logger.info(`✅ INCLUDE token at line ${token.line} references: ${token.referencedFile}`);
                }
            }
            
            // Check for MEMBER followed by ('filename')
            if (upperValue === 'MEMBER') {
                const filename = this.extractFilenameAfterKeyword(i);
                if (filename) {
                    token.referencedFile = filename;
                    if (DOCSTRUCT_TRACE) logger.info(`✅ MEMBER token at line ${token.line} references: ${token.referencedFile}`);
                }
            }
        }
    }
    
    /**
     * Extract filename from token sequence like: KEYWORD ( 'filename' )
     * @param keywordIndex Index of the keyword token (MODULE, LINK, INCLUDE, etc.)
     * @returns The filename string or null
     */
    private extractFilenameAfterKeyword(keywordIndex: number): string | null {
        // Expected pattern: KEYWORD ( 'filename' [, more-args] )
        // tokens[i] = KEYWORD
        // tokens[i+1] = (
        // tokens[i+2] = 'filename'
        // tokens[i+3] = ) or , — #342: multi-argument forms are legal Clarion
        //   (INCLUDE('file','section'), LINK('file',flag)) and were silently
        //   dropped here, which killed the FRG edge, the document link, and
        //   the file-link hover for those lines.

        if (keywordIndex + 3 >= this.tokens.length) return null;

        const openParen = this.tokens[keywordIndex + 1];
        const filenameToken = this.tokens[keywordIndex + 2];
        const afterFilename = this.tokens[keywordIndex + 3];

        if (openParen?.value === '(' &&
            filenameToken?.value &&
            filenameToken.value.startsWith("'") &&
            (afterFilename?.value === ')' || afterFilename?.value === ',')) {
            // Remove quotes from filename
            return filenameToken.value.replace(/^'|'$/g, '');
        }

        return null;
    }

    // =====================================================
    // 🎯 Phase 1: Semantic Query APIs
    // High-level APIs to reduce code duplication in providers
    // =====================================================

    /**
     * Gets all MAP structure blocks in the document
     * @returns Array of MAP tokens (empty if none found)
     */
    public getMapBlocks(): Token[] {
        const mapTokens = this.structuresByType.get('MAP');
        return mapTokens ? [...mapTokens] : [];
    }

    public getModuleBlocks(): Token[] {
        const moduleTokens = this.structuresByType.get('MODULE');
        return moduleTokens ? [...moduleTokens] : [];
    }

    /**
     * Gets the MEMBER parent file (if this file is a MEMBER of another)
     * Searches first 10 lines for MEMBER statement
     * @returns Unresolved filename or null
     */
    public getMemberParentFile(): string | null {
        // #337: no line cap — comment banners above MEMBER are legal. Inline
        // (not TokenHelper.findMemberHeaderToken) because TokenHelper imports
        // DocumentStructure; same semantics, keep in unison.
        const memberToken = this.tokens.find(t =>
            t.value !== undefined &&
            t.value.toUpperCase() === 'MEMBER' &&
            t.referencedFile !== undefined
        );
        
        return memberToken?.referencedFile || null;
    }

    /**
     * Gets the MODULE file referenced by a CLASS token
     * Looks for MODULE in the CLASS's attribute list on the same line
     * @param classToken The CLASS structure token
     * @returns Unresolved filename or null
     */
    public getClassModuleFile(classToken: Token): string | null {
        if (!classToken || classToken.type !== TokenType.Structure || classToken.value.toUpperCase() !== 'CLASS') {
            return null;
        }

        // Find MODULE token on same line with referencedFile
        // MODULE in CLASS attributes appears after the CLASS token
        const moduleToken = this.tokens.find(t =>
            t.line === classToken.line &&
            t.start > classToken.start &&
            t.value.toUpperCase() === 'MODULE' &&
            t.referencedFile
        );

        return moduleToken?.referencedFile || null;
    }

    /**
     * @deprecated Use {@link getStructureContextAt}(line).inMap. Kept as a shim
     * for existing callers; will be removed once call sites migrate.
     */
    public isInMapBlock(line: number): boolean {
        return this.getStructureContextAt(line).inMap;
    }

    /**
     * @deprecated Use {@link getStructureContextAt}(line).inModule. Kept as a shim
     * for existing callers; will be removed once call sites migrate.
     */
    public isInModuleBlock(line: number): boolean {
        return this.getStructureContextAt(line).inModule;
    }

    /**
     * @deprecated Use {@link getStructureContextAt}(line).inWindow or .inReport.
     * Returns true for WINDOW, APPLICATION, or REPORT containment. Kept as a shim
     * for existing callers; will be removed once call sites migrate.
     */
    public isInWindowStructure(line: number): boolean {
        const ctx = this.getStructureContextAt(line);
        return ctx.inWindow || ctx.inReport;
    }

    /**
     * @deprecated Use {@link getStructureContextAt}(line).inClass. Kept as a shim
     * for existing callers; will be removed once call sites migrate.
     */
    public isInClassBlock(line: number): boolean {
        return this.getStructureContextAt(line).inClass;
    }

    /**
     * Gets all CLASS structure blocks in the document
     * @returns Array of CLASS tokens (empty if none found)
     */
    public getClasses(): Token[] {
        const classTokens = this.structuresByType.get('CLASS');
        return classTokens ? [...classTokens] : [];
    }

    /**
     * Gets all INTERFACE structure blocks in the document
     * @returns Array of INTERFACE tokens (empty if none found)
     */
    public getInterfaces(): Token[] {
        const ifaceTokens = this.structuresByType.get('INTERFACE');
        return ifaceTokens ? [...ifaceTokens] : [];
    }

    /**
     * Finds all MAP procedure declarations with matching name
     * Searches inside MAP blocks for procedure declarations (including overloads)
     * @param procName Procedure name to search for (case-insensitive)
     * @returns Array of matching tokens (empty if none found)
     */
    public findMapDeclarations(procName: string): Token[] {
        const results: Token[] = [];
        const upperProcName = procName.toUpperCase();
        
        // Get all MAP blocks
        const mapBlocks = this.getMapBlocks();
        
        for (const mapToken of mapBlocks) {
            const mapStart = mapToken.line;
            const mapEnd = mapToken.finishesAt;
            
            if (mapEnd === undefined) continue;
            
            // Find all tokens inside this MAP block
            for (const token of this.tokens) {
                if (token.line <= mapStart || token.line >= mapEnd) continue;
                
                // Check if this is a MAP procedure declaration
                const isMatch = (token.subType === TokenType.MapProcedure && 
                                 token.label?.toUpperCase() === upperProcName) ||
                                (token.type === TokenType.Function && 
                                 token.value.toUpperCase() === upperProcName);
                
                if (isMatch) {
                    results.push(token);
                }
            }
        }
        
        return results;
    }

    /**
     * Finds all global procedure implementations (not in MAP blocks).
     * Backed by procedureIndex; filters to GlobalProcedure subtype to preserve
     * the long-standing behaviour of skipping MAP declarations and method impls.
     * @param procName Procedure name to search for (case-insensitive)
     * @returns Array of matching procedure tokens (empty if none found)
     */
    public findProcedureImplementations(procName: string): Token[] {
        const candidates = this.procedureIndex.get(procName.toUpperCase());
        if (!candidates) return [];
        return candidates.filter(t => t.subType === TokenType.GlobalProcedure);
    }

    /**
     * Finds all method implementation tokens for a fully-qualified label such as
     * "ClassName.MethodName" (case-insensitive). Used by ImplementationProvider's
     * MethodImplementation hot path. Returns multiple results when the method is
     * overloaded.
     */
    public findMethodImplementations(qualifiedName: string): Token[] {
        const candidates = this.procedureIndex.get(qualifiedName.toUpperCase());
        if (!candidates) return [];
        return candidates.filter(t => t.subType === TokenType.MethodImplementation);
    }

    /**
     * Returns every MethodImplementation token in this document whose owning
     * class matches `classToken`'s name (case-insensitive). Strictly matches
     * the 2-part `ClassName.MethodName` label form; 3-part interface
     * implementations (`ClassName.IFace.Method`) are excluded — same guard
     * used by ImplementationProvider's MethodImplementation candidate filter.
     *
     * Reads the class name from `classToken.label ?? classToken.value`. Backed
     * by Gap A's `procedureIndex` — no full token scan.
     */
    public getClassMethodImplementations(classToken: Token): Token[] {
        const className = classToken.label ?? classToken.value;
        return this.getClassMethodImplementationsByName(className);
    }

    /**
     * String-keyed variant of `getClassMethodImplementations` — convenient for
     * callers that already have a class name (e.g. derived from a token's
     * dot-prefix) and don't need the CLASS Token.
     */
    public getClassMethodImplementationsByName(className: string): Token[] {
        const upper = className.toUpperCase();
        const results: Token[] = [];
        for (const list of this.procedureIndex.values()) {
            for (const t of list) {
                if (t.subType !== TokenType.MethodImplementation) continue;
                if (!t.label) continue;
                const parts = t.label.split('.');
                if (parts.length !== 2) continue;
                if (parts[0].toUpperCase() !== upper) continue;
                results.push(t);
            }
        }
        return results;
    }

    /**
     * Returns ROUTINE tokens. With no argument, returns every routine in the
     * document (caller can apply line-range or other filters). With a name,
     * returns only routines whose label matches case-insensitively.
     */
    public findRoutines(name?: string): Token[] {
        if (name === undefined) {
            const all: Token[] = [];
            for (const list of this.routineIndex.values()) all.push(...list);
            return all;
        }
        const list = this.routineIndex.get(name.toUpperCase());
        return list ? list.slice() : [];
    }

    /**
     * Returns every indexed procedure-style token regardless of subtype
     * (Global, MethodImplementation, MapProcedure, MethodDeclaration, InterfaceMethod).
     * Used by consumers that need a flat list of "all procedures in this document"
     * — e.g. UnreachableCodeProvider iterating procedure bodies.
     */
    public getAllProcedures(): Token[] {
        const all: Token[] = [];
        for (const list of this.procedureIndex.values()) all.push(...list);
        return all;
    }

    /**
     * Returns the RECORD child of a FILE structure, or undefined when the FILE
     * has no RECORD (a malformed declaration). The flag is set during process()
     * — callers don't need to walk the parent chain themselves.
     */
    public getFileRecord(fileToken: Token): Token | undefined {
        if (!fileToken.children) return undefined;
        return fileToken.children.find(c => c.isFileRecord === true);
    }

    /**
     * Returns the structured declared-value pair for a Label token.
     * `type` is the data-type keyword (uppercase, e.g. 'EQUATE', 'STRING', 'LIKE');
     * `value` is the raw text inside the (...) parens, or undefined for bare-type
     * declarations like `pId LONG`.
     *
     * Returns null when the label has no declared value attached (not a column-0
     * data declaration, or its line wasn't recognised by the populator).
     *
     * Backed by `Token.dataType` / `Token.dataValue`, populated by
     * `ClarionTokenizer.populateDeclaredValues()` — no re-parse here.
     */
    public getDeclaredValue(label: Token): { type?: string; value?: string } | null {
        if (label.dataType === undefined && label.dataValue === undefined) return null;
        return {
            type: label.dataType,
            value: label.dataValue,
        };
    }

    /**
     * Gets all global variables (labels at column 0 before first CODE marker)
     * Excludes procedure declarations and structure declarations
     * @returns Array of global variable tokens (empty if none found)
     */
    public getGlobalVariables(): Token[] {
        const results: Token[] = [];
        
        // Find first CODE marker to determine global scope boundary
        const firstCode = this.getFirstCodeMarker();
        const globalScopeEndLine = firstCode ? firstCode.line : Number.MAX_SAFE_INTEGER;
        
        // Find all labels at column 0 before first CODE
        for (const token of this.tokens) {
            if (token.type === TokenType.Label &&
                token.start === 0 &&
                token.line < globalScopeEndLine) {
                
                const upperValue = token.value.toUpperCase();
                
                // Skip keywords that might be tokenized as labels (DATA, CODE)
                if ((upperValue === 'DATA' || upperValue === 'CODE') && this.isCodeOrDataStatement(token)) {
                    continue;
                }
                
                // Exclude procedure declarations (have PROCEDURE or FUNCTION after them)
                // Exclude structure declarations (have CLASS, QUEUE, GROUP, etc. after them)
                const lineTokens = this.tokensByLine.get(token.line) || [];
                const hasStructureKeyword = lineTokens.some(t =>
                    t.start > token.start &&
                    t.type === TokenType.Structure
                );
                
                const hasProcedureKeyword = lineTokens.some(t =>
                    t.start > token.start &&
                    (t.value.toUpperCase() === 'PROCEDURE' ||
                     t.value.toUpperCase() === 'FUNCTION')
                );
                
                if (!hasStructureKeyword && !hasProcedureKeyword) {
                    results.push(token);
                }
            }
        }
        
        return results;
    }

    /**
     * Gets the first CODE marker token in the document
     * This marks the boundary between global scope and procedural code
     * CODE is tokenized as an ExecutionMarker when indented and a Label at column 0
     * @returns First CODE token or null if not found
     */
    public getFirstCodeMarker(): Token | null {
        // Find first CODE keyword or label
        for (const token of this.tokens) {
            if (token.value.toUpperCase() === 'CODE' &&
                // #856: an indented CODE is an ExecutionMarker token, a column-0 one a Label.
                (token.type === TokenType.ExecutionMarker || token.type === TokenType.Keyword ||
                 token.type === TokenType.Label) &&
                this.isCodeOrDataStatement(token)) {   // #855: not a global `Code  LONG`
                return token;
            }
        }
        
        return null;
    }

    /**
     * Checks if a token is in global scope (before first PROCEDURE)
     * @param token Token to check
     * @returns true if in global scope, false otherwise
     */
    public isInGlobalScope(token: Token): boolean {
        // Find first procedure declaration
        const firstProc = this.tokens.find(t =>
            t.subType === TokenType.GlobalProcedure ||
            ProcedureUtils.isProcedureKeyword(t.value) // #247: PROCEDURE ≡ FUNCTION
        );
        
        // If no procedure exists, everything is in global scope
        if (!firstProc) {
            return true;
        }
        
        // Token is in global scope if it comes before first PROCEDURE
        return token.line < firstProc.line;
    }

    // =====================================================
    // 🎯 Gap C: FieldEquate (?Ctrl) and USE() relationship APIs
    // =====================================================

    /**
     * Returns every FieldEquateLabel (`?Name`) token contained in `structureToken`,
     * which is expected to be a WINDOW / APPLICATION / REPORT / TOOLBAR / MENUBAR
     * — i.e. a structure that owns named controls. Pulled from the per-structure
     * index built by `linkUsesPass`, equates derived from a `USE(variable)`
     * included (#455). Order is declaration order; a name declared twice keeps
     * its first place and names the later control.
     */
    public getControlsInStructure(structureToken: Token): Token[] {
        const map = this.fieldEquatesByStructure.get(structureToken);
        if (!map) return [];
        return Array.from(map.values());
    }

    /**
     * Every WINDOW / APPLICATION / REPORT structure token declared inside
     * `procedureToken`'s body — the windows whose `?Name` controls are actually
     * reachable from code in this procedure. Backed by `structuresByType`, no
     * token re-walk. Scopes field-equate (`?`) completion to the current
     * procedure instead of every window in the file.
     */
    public getContainerStructuresInProcedure(procedureToken: Token): Token[] {
        if (procedureToken.finishesAt === undefined) return [];
        const result: Token[] = [];
        for (const kw of ['WINDOW', 'APPLICATION', 'REPORT'] as const) {
            const list = this.structuresByType.get(kw);
            if (!list) continue;
            for (const t of list) {
                if (t.line > procedureToken.line && t.line <= procedureToken.finishesAt) {
                    result.push(t);
                }
            }
        }
        return result;
    }

    /**
     * Look up a control by its `?Name` (case-insensitive; the leading `?` is required).
     * If `scope` is provided, search only that structure's per-name index. Without
     * `scope`, returns the first hit from the flat index, or null when ambiguous —
     * callers needing every match should use {@link findControlAll} instead.
     */
    public findControl(name: string, scope?: Token): Token | null {
        const key = name.toUpperCase();
        if (scope) {
            return this.fieldEquatesByStructure.get(scope)?.get(key) ?? null;
        }
        const list = this.fieldEquateIndex.get(key);
        if (!list || list.length === 0) return null;
        return list.length === 1 ? list[0] : null;
    }

    /**
     * Every match for `?Name` across the document. Used to disambiguate when the
     * same `?` identifier is declared in multiple windows in one file, or when a
     * caller wants to surface all candidates (e.g. ReferencesProvider).
     */
    public findControlAll(name: string): Token[] {
        const list = this.fieldEquateIndex.get(name.toUpperCase());
        return list ? [...list] : [];
    }

    /**
     * Every control DECLARATION of `?Name` in this document, paired with the
     * container that owns it.
     *
     * Distinct from {@link findControlAll}, which reads the flat token index and so
     * also returns every *reference* to the name — that index cannot tell a
     * `USE(?Name)` declaration from a `SELECT(?Name)` use. This walks the
     * per-structure maps instead, where only tokens inside a container's body are
     * recorded.
     *
     * A control declared in a TOOLBAR or MENUBAR nested inside a WINDOW is recorded
     * under both containers, so results are de-duplicated by control token; the
     * outer container wins, since `linkUsesPass` indexes WINDOW/APPLICATION/REPORT
     * before the nested keywords.
     */
    public findControlDeclarations(name: string): Array<{ control: Token; container: Token }> {
        const key = name.toUpperCase();
        const out: Array<{ control: Token; container: Token }> = [];
        const seen = new Set<Token>();
        for (const [container, perName] of this.fieldEquatesByStructure) {
            const hit = perName.get(key);
            if (hit && !seen.has(hit)) {
                seen.add(hit);
                out.push({ control: hit, container });
            }
        }
        return out;
    }

    /**
     * True when `control` (from {@link findControl}, {@link findControlDeclarations} or
     * {@link getControlsInStructure}) is an equate the compiler derives from a `USE(variable)`
     * rather than one written as `USE(?Name)` (#455). Its name is the variable's, so it cannot
     * be renamed on its own.
     */
    public isDerivedFieldEquate(control: Token): boolean {
        return this.derivedFieldEquateSpans.has(control);
    }

    /**
     * Where a control's field equate is declared: the `?Name` itself, or for a derived equate
     * the variable expression inside its `USE()` (`Totals[2]` for `?Totals_2`), which is not
     * as long as the equate's name (#455).
     */
    public getControlDeclarationSpan(control: Token): { line: number; start: number; end: number } {
        const span = this.derivedFieldEquateSpans.get(control);
        return span
            ? { line: control.line, start: span.start, end: span.end }
            : { line: control.line, start: control.start, end: control.start + control.value.length };
    }

    /**
     * What does this USE keyword token's argument resolve to? Returns the linked
     * FieldEquateLabel / Label / Variable / StructurePrefix-qualified field token
     * set by `linkUsesPass`. Returns undefined for the `USE(?)` empty-arg idiom
     * (use {@link Token.hasNoFieldEquate} to detect that), and for v1-deferred
     * forms like chained access.
     */
    public getBoundTarget(useToken: Token): Token | undefined {
        return useToken.linkedTo;
    }

    /**
     * Reverse lookup: every USE keyword token in the current document whose
     * `linkedTo` resolves to `controlToken`. Single-document only in v1 — see
     * the `findReferencesToControlAcrossFiles` follow-up for cross-file support.
     */
    public findReferencesToControlInFile(controlToken: Token): Token[] {
        const refs: Token[] = [];
        for (const t of this.tokens) {
            if (t.value.toUpperCase() === 'USE' && t.linkedTo === controlToken) {
                refs.push(t);
            }
        }
        return refs;
    }

    // =====================================================
    // 🎯 Gap B: EQUATE / ITEMIZE block APIs
    // =====================================================

    /**
     * Returns every ITEMIZE structure token in the document. Cached at the end of
     * `process()` from `structuresByType.get('ITEMIZE')` — empty when there are none.
     */
    public getItemizeBlocks(): Token[] {
        return [...this.itemizeBlocks];
    }

    /**
     * Returns the EQUATE Label tokens declared inside the given ITEMIZE block,
     * in declaration order. Each member already has `prefixedEquateName` populated
     * if the ITEMIZE (or an outer ITEMIZE ancestor) carries a PRE prefix.
     * Returns an empty array if `itemizeToken` is not an ITEMIZE structure.
     */
    public getItemizeMembers(itemizeToken: Token): Token[] {
        if (
            itemizeToken.type !== TokenType.Structure ||
            itemizeToken.value.toUpperCase() !== 'ITEMIZE' ||
            itemizeToken.finishesAt === undefined
        ) {
            return [];
        }
        // Filter the equateIndex to tokens that fall strictly inside this ITEMIZE.
        // `getEquates()` already deduplicates and orders by source position.
        return this.getEquates().filter(t =>
            t.line > itemizeToken.line && t.line < itemizeToken.finishesAt!
        );
    }

    /**
     * O(1) lookup. Accepts either the raw EQUATE label (`MAX_ROWS`) or the
     * PRE-expanded ITEMIZE_EQUATE form (`Clr:Red`); both are keyed in the
     * same map. Case-insensitive. Returns the declaring Label token, which
     * already has `dataValue` populated by Charlie's Gap D when present.
     */
    public findEquate(name: string): Token | undefined {
        return this.equateIndex.get(name.toUpperCase());
    }

    /**
     * Every EQUATE Label in the document — plain or ITEMIZE-EQUATE — in
     * declaration order, deduplicated. Use to drive word-completion or any
     * other consumer that wants the full set without filtering tokens manually.
     *
     * Built from the equateIndex (populated by linkEquatesPass), then re-sorted
     * by source position so the iteration order is predictable for callers.
     */
    public getEquates(): Token[] {
        const seen = new Set<Token>();
        for (const t of this.equateIndex.values()) {
            seen.add(t);
        }
        return Array.from(seen).sort((a, b) =>
            a.line !== b.line ? a.line - b.line : a.start - b.start
        );
    }

    // =====================================================
    // 🎯 Gap H: Reverse IMPLEMENTS index
    // =====================================================

    // =====================================================
    // 🎯 Gap P: Continued-line joiner (`|` continuation)
    // =====================================================

    /**
     * Returns the {@link LogicalLine} that contains the given physical line —
     * the result of joining all `|`-continued physical lines into a single
     * logical line. Any line in a multi-line chain returns the SAME LogicalLine
     * object, so callers don't have to walk back to find the chain start.
     *
     * Containment rules:
     *   - Single-line case (no `|` continuation): returns a one-line LogicalLine
     *     with `startLine === endLine === line`.
     *   - Trailing `|` extends the chain: the next physical line is included.
     *   - A comment-only line in the middle of a chain (no `|` of its own) ends
     *     the chain at that line — Clarion semantics, see edge case 7 in the
     *     Gap P design.
     *   - String-literal `|` is preserved by the tokenizer (no `LineContinuation`
     *     token is emitted inside strings) and never extends a chain.
     *
     * Lazy: chains are built on first query and cached. Returns undefined when
     * `line` is out of range or has no tokens at all.
     */
    public getLogicalLine(line: number): LogicalLine | undefined {
        const cached = this.logicalLinesByPhysicalLine.get(line);
        if (cached) return cached;

        // Find the chain start — walk back while the previous line ends in `|`.
        let startLine = line;
        while (startLine > 0 && this.lineEndsWithContinuation(startLine - 1)) {
            startLine--;
        }

        const built = this.buildLogicalLine(startLine);
        if (!built) return undefined;

        // Cache under every physical line in the chain so any query hits.
        for (let l = built.startLine; l <= built.endLine; l++) {
            this.logicalLinesByPhysicalLine.set(l, built);
        }
        return built;
    }

    /**
     * Invalidates the {@link getLogicalLine} cache. Called automatically when
     * `process()` runs; external callers don't need to invoke this directly,
     * but it's exposed (private) for future incremental-update integration.
     */
    private clearLogicalLineCache(): void {
        this.logicalLinesByPhysicalLine.clear();
    }

    /**
     * True iff the given physical line ends with a `|` continuation marker.
     * Walks `tokensByLine` from the end skipping Comment tokens and reports
     * whether the last significant token is a `LineContinuation`.
     */
    private lineEndsWithContinuation(line: number): boolean {
        const lineTokens = this.tokensByLine.get(line);
        if (!lineTokens || lineTokens.length === 0) return false;
        for (let i = lineTokens.length - 1; i >= 0; i--) {
            const t = lineTokens[i];
            if (t.type === TokenType.Comment) continue;
            return t.type === TokenType.LineContinuation || t.value === '|';
        }
        return false;
    }

    /** Reconstructs a physical line's source text. Prefers the lines array
     *  when DS was constructed with one; otherwise composes a column-faithful
     *  approximation from the token stream. */
    private getPhysicalLineText(line: number): string {
        if (this.lines && line < this.lines.length) {
            return this.lines.at(line) ?? '';
        }
        const lineTokens = this.tokensByLine.get(line);
        if (!lineTokens || lineTokens.length === 0) return '';
        let cursor = 0;
        let out = '';
        for (const t of lineTokens) {
            if (t.start > cursor) out += ' '.repeat(t.start - cursor);
            out += t.value;
            cursor = t.start + t.value.length;
        }
        return out;
    }

    /** Walks lines from `startLine` joining `|`-continued segments, stripping
     *  inline comments and the `|` markers themselves, and returning a
     *  LogicalLine with token references and the column-mapping function. */
    private buildLogicalLine(startLine: number): LogicalLine | undefined {
        if (this.tokensByLine.get(startLine) === undefined &&
            this.lines === undefined) {
            return undefined;
        }
        if (this.lines && startLine >= this.lines.length) return undefined;

        const tokens: Token[] = [];
        const segments: { joinedStart: number; line: number; lineStart: number }[] = [];
        let joinedText = '';
        let lastLine = startLine;

        let physicalLine = startLine;
        while (true) {
            const lineTokens = this.tokensByLine.get(physicalLine);
            const continues = this.lineEndsWithContinuation(physicalLine);

            // Decide where to truncate this physical line: stop before the
            // first Comment token (strip inline comment) or before the
            // trailing LineContinuation token (strip the `|`).
            let truncateColumn = this.getPhysicalLineText(physicalLine).length;
            if (lineTokens) {
                for (const t of lineTokens) {
                    if (t.type === TokenType.Comment ||
                        t.type === TokenType.LineContinuation ||
                        (t.value === '|' && t.type !== TokenType.String)) {
                        truncateColumn = Math.min(truncateColumn, t.start);
                    }
                }
            }

            const rawLine = this.getPhysicalLineText(physicalLine);
            const segText = rawLine.slice(0, truncateColumn);

            // Record segment for column mapping. `joinedStart` is the column
            // in `joinedText` where this physical line's content begins.
            segments.push({
                joinedStart: joinedText.length,
                line: physicalLine,
                lineStart: 0,
            });

            // Add the physical line's content. Separate continuation segments
            // with a single space so tokens that abut the `|` don't run into
            // the next line's content.
            if (joinedText.length > 0) joinedText += ' ';
            // Re-record the segment after the separator so column 0 of the
            // physical line corresponds to (joinedStart + (joinedText.length -
            // segText.length)). Recompute joinedStart now that the separator
            // is in place.
            segments[segments.length - 1].joinedStart = joinedText.length;
            joinedText += segText;

            // Add tokens (excluding LineContinuation and Comment) in source order.
            if (lineTokens) {
                for (const t of lineTokens) {
                    if (t.type === TokenType.LineContinuation) continue;
                    if (t.type === TokenType.Comment) continue;
                    tokens.push(t);
                }
            }

            lastLine = physicalLine;
            if (!continues) break;
            physicalLine++;
            // Safety guard: bail if we've walked past the document.
            if (this.lines && physicalLine >= this.lines.length) break;
            if (!this.lines && this.tokensByLine.get(physicalLine) === undefined) break;
        }

        const logicalLine: LogicalLine = {
            startLine,
            endLine: lastLine,
            joinedText,
            tokens,
            map: (col: number) => {
                // Binary search for the segment whose joinedStart <= col.
                let lo = 0, hi = segments.length - 1;
                while (lo < hi) {
                    const mid = (lo + hi + 1) >>> 1;
                    if (segments[mid].joinedStart <= col) lo = mid;
                    else hi = mid - 1;
                }
                const seg = segments[lo];
                return {
                    line: seg.line,
                    column: seg.lineStart + (col - seg.joinedStart),
                };
            },
        };
        return logicalLine;
    }

    // =====================================================
    // 🎯 Gap N: PROGRAM / MEMBER document helpers
    // =====================================================

    /**
     * Returns the document kind of this file based on the leading
     * `TokenType.ClarionDocument` token (PROGRAM or MEMBER). Returns
     * `undefined` for files that have neither — typically standalone
     * `.inc` definition files or empty documents.
     */
    public getDocumentKind(): 'PROGRAM' | 'MEMBER' | undefined {
        for (const t of this.tokens) {
            if (t.type !== TokenType.ClarionDocument) continue;
            const v = t.value.toUpperCase();
            if (v === 'PROGRAM' || v === 'MEMBER') return v;
        }
        return undefined;
    }

    /**
     * Returns the program label preceding the PROGRAM keyword
     * (`MyProg PROGRAM` → `'MyProg'`). Looks at the same-line Label
     * token immediately before the PROGRAM keyword. Returns `undefined`
     * when the file has no PROGRAM declaration or PROGRAM has no label.
     */
    public getProgramName(): string | undefined {
        for (const t of this.tokens) {
            if (t.type !== TokenType.ClarionDocument) continue;
            if (t.value.toUpperCase() !== 'PROGRAM') continue;
            const lineTokens = this.tokensByLine.get(t.line);
            if (!lineTokens) return undefined;
            const idx = lineTokens.indexOf(t);
            for (let i = idx - 1; i >= 0; i--) {
                const prev = lineTokens[i];
                if (prev.type === TokenType.Label) return prev.value;
            }
            return undefined;
        }
        return undefined;
    }

    /**
     * Returns the unresolved filename argument of a `MEMBER('parent.clw')`
     * declaration — the literal text between the quotes. Returns `undefined`
     * for non-MEMBER files or for a bare `MEMBER` keyword without parens.
     *
     * The path-resolution variant {@link getMemberParentFile} returns the
     * resolved `referencedFile` (which may be a full path post-redirection);
     * use this method when the raw textual argument is what callers want
     * (e.g. hover surface area).
     */
    public getMemberParent(): string | undefined {
        for (const t of this.tokens) {
            if (t.type !== TokenType.ClarionDocument) continue;
            if (t.value.toUpperCase() !== 'MEMBER') continue;
            const lineTokens = this.tokensByLine.get(t.line);
            if (!lineTokens) return undefined;
            const idx = lineTokens.indexOf(t);
            // Pattern: MEMBER ( 'name.clw' )
            if (lineTokens[idx + 1]?.value !== '(') return undefined;
            const arg = lineTokens[idx + 2];
            if (!arg) return undefined;
            // String literal — strip surrounding quotes if present.
            return arg.value.replace(/^['"]|['"]$/g, '');
        }
        return undefined;
    }

    /**
     * Every CLASS token in this document that declares
     * `IMPLEMENTS(<interfaceName>)` — case-insensitive on the interface name.
     * Returns an empty array when nothing implements the interface (or when
     * the interface name is unknown to this file). Single-document only —
     * cross-file implementor lookup is `StructureDeclarationIndexer` territory.
     */
    public getImplementors(interfaceName: string): Token[] {
        const list = this.implementorsByInterface.get(interfaceName.toUpperCase());
        return list ? [...list] : [];
    }

    /**
     * Returns the structured descriptor for a WINDOW, APPLICATION, or REPORT
     * token — title, geometry, MDI mode, icon, and the residual attribute list.
     * Returns undefined when `structureToken` is not one of those three types
     * (or when it sits before `process()` has run).
     *
     * Backed by `populateWindowDescriptors()` which uses Gap P's `getLogicalLine`
     * to handle headers that span multiple physical lines via `|` continuation.
     */
    public getWindowDescriptor(structureToken: Token): WindowDescriptor | undefined {
        return this.windowDescriptors.get(structureToken);
    }

    /**
     * Convenience: returns the descriptor of the innermost WINDOW / APPLICATION
     * / REPORT structure that contains `line`, or undefined when the cursor is
     * not inside any container. Walks `getStructureContextAt(line).chain` from
     * innermost outward and returns the first descriptor it finds — handy for
     * Hover-at-cursor-on-control implementations that want "what window am I
     * in?" without re-parsing the structure stack.
     */
    public getActiveWindowDescriptor(line: number): WindowDescriptor | undefined {
        const ctx = this.getStructureContextAt(line);
        for (const ancestor of ctx.chain) {
            const desc = this.windowDescriptors.get(ancestor);
            if (desc) return desc;
        }
        return undefined;
    }

    /**
     * Returns the OF / OROF / ELSE / ELSIF clause boundaries recorded on a
     * CASE or IF parent token by `populateBranches()`. Empty array when
     * `caseOrIfToken` isn't a CASE/IF Structure or carries no branches.
     */
    public getBranches(caseOrIfToken: Token): BranchInfo[] {
        return caseOrIfToken.branches ? [...caseOrIfToken.branches] : [];
    }

    // =====================================================
    // 🎯 Issue #65: labelled LOOP / ACCEPT resolution
    // =====================================================

    /**
     * Resolves a `BREAK <Label>` / `CYCLE <Label>` target. Walks every LOOP
     * and ACCEPT structure that carries a label and contains `fromLine`, and
     * returns the innermost match by name (case-insensitive).
     *
     * Returns undefined when:
     *   - `name` is empty
     *   - no labelled LOOP/ACCEPT enclosing `fromLine` matches the name
     *   - the candidate has no `finishesAt` (incomplete document)
     *
     * Backed by `structuresByType` — no token re-walk per call. Consumers:
     * the BREAK/CYCLE-outside-LOOP diagnostic (#64) once it accepts label
     * targets, plus future hover / go-to-definition on loop labels.
     */
    public resolveLoopLabel(name: string, fromLine: number): Token | undefined {
        if (!name) return undefined;
        const target = name.toUpperCase();
        const buckets = ['LOOP', 'ACCEPT'];
        let best: Token | undefined;
        for (const bucket of buckets) {
            const list = this.structuresByType.get(bucket);
            if (!list) continue;
            for (const t of list) {
                if (!t.label) continue;
                if (t.label.toUpperCase() !== target) continue;
                if (t.finishesAt === undefined) continue;
                if (fromLine < t.line || fromLine > t.finishesAt) continue;
                if (!best || t.line > best.line) best = t;
            }
        }
        return best;
    }

    // =====================================================
    // 🎯 Gap L: VIEW block helpers
    // =====================================================

    /**
     * Returns every VIEW structure token in this document — convenience over
     * `structuresByType.get('VIEW') ?? []`. Empty when the document has no VIEWs.
     */
    public getViews(): Token[] {
        const views = this.structuresByType.get('VIEW');
        return views ? [...views] : [];
    }

    /**
     * Returns the structured `{ from, projectedFields, joins }` descriptor for
     * a VIEW token, parsed once during `process()` from the VIEW's header line
     * (joined across `|` continuations) and the body lines between the opener
     * and its END. Returns undefined when `viewToken` is not a VIEW that this
     * document tracked.
     */
    public getViewDescriptor(viewToken: Token): ViewDescriptor | undefined {
        return this.viewDescriptors.get(viewToken);
    }

    /**
     * @deprecated Use {@link getStructureContextAt}(line).inView. Kept as a
     * shim mirroring the older isInMapBlock / isInClassBlock helpers; will be
     * removed once call sites migrate.
     */
    public isInViewBlock(line: number): boolean {
        return this.getStructureContextAt(line).inView;
    }

    /**
     * Every IMPLEMENTS()-clause name token in this document that names
     * `interfaceName` (case-insensitive). Returns the first identifier token
     * inside each `IMPLEMENTS(...)` whose joined argument matches — useful to
     * `ReferencesProvider` for finding all places where an interface is wired
     * up as a contract. Tokens are returned in source order.
     *
     * Note: a multi-token IMPLEMENTS argument (e.g. whitespace inside the
     * parens) collapses to its first identifier token; that's the natural
     * "navigate to the name" position and matches how the forward extractor
     * in `handleStructureToken` joins the spelling.
     */
    public findInterfaceReferences(interfaceName: string): Token[] {
        const target = interfaceName.toUpperCase();
        const refs: Token[] = [];
        const classes = this.structuresByType.get('CLASS');
        if (!classes) return refs;

        for (const cls of classes) {
            const lineTokens = this.tokensByLine.get(cls.line);
            if (!lineTokens) continue;
            for (let i = 0; i < lineTokens.length - 1; i++) {
                const t = lineTokens[i];
                if (t.value.toUpperCase() !== 'IMPLEMENTS') continue;
                if (lineTokens[i + 1]?.value !== '(') continue;
                // Walk inside the parens collecting the joined identifier.
                let j = i + 2;
                let joined = '';
                let firstIdent: Token | undefined;
                while (j < lineTokens.length && lineTokens[j].value !== ')') {
                    const seg = lineTokens[j];
                    if (!firstIdent && /^[A-Za-z_]/.test(seg.value)) {
                        firstIdent = seg;
                    }
                    joined += seg.value;
                    j++;
                }
                if (firstIdent && joined.toUpperCase() === target) {
                    refs.push(firstIdent);
                }
            }
        }
        return refs;
    }
}
