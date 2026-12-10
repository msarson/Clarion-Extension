import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import { Token, TokenType } from '../../ClarionTokenizer';
import { TokenHelper } from '../../utils/TokenHelper';
import { KeywordService } from '../../utils/KeywordService';
import { BuiltinFunctionService } from '../../utils/BuiltinFunctionService';
import { isBuiltinCallOrStatementAt } from '../../utils/BuiltinUse'; // #967, #974
import { documentLines, LineReader } from '../../utils/ContinuedReceiver';
import { continuesLineAbove, isBareStatementAt } from '../../utils/StatementPosition'; // #984
import { CompilerFlagService } from '../../utils/CompilerFlagService'; // #420
import { SymbolFinderService, resetSymbolFinderPerfStats, readSymbolFinderPerfStats } from '../../services/SymbolFinderService';
import { StructureDeclarationIndexer } from '../../utils/StructureDeclarationIndexer';
import { CLARION_STRUCTURAL_WORDS } from '../../services/ReferenceCountIndex';
import { makeTimeSlicer } from '../../utils/cooperativeScan';
import { isClassMemberLabel } from '../../utils/TokenIndexes'; // #975
import LoggerManager from '../../logger';

// Inherit the default log level (debug in dev, error in release per
// LoggingConfig). The `[#62]` breadcrumbs below use logger.info so dev users
// running this extension via F5 can see them in the Clarion Language Server
// output channel; release users won't see them (no extra noise). Promote to
// error level temporarily when chasing a regression on the validator path.
const logger = LoggerManager.getLogger('UndeclaredVariableDiagnostics');
const perfLogger = LoggerManager.getLogger('UndeclaredVariableDiagnostics.Perf', 'perf');

/**
 * Issue #62 — opt-in diagnostic for identifiers used in code that don't
 * resolve to any declaration in the current file.
 *
 * Conservative by design: false-positive trust is critical for diagnostics.
 * Cross-file global resolution is out of scope; if a name isn't declared in
 * the current document the diagnostic fires, so users with cross-file globals
 * should keep the feature off.
 *
 * v1 (commit a8a8e3e): bare-identifier LHS of assignments only.
 * v2 sub-feature 1 (commit 626480d): RHS expressions on assignment lines.
 * v2 sub-feature 2 (commit f161c40): IF / WHILE / UNTIL / CASE / OF / OROF /
 * ELSIF condition expressions.
 * v2 sub-feature 3 (this commit): dotted-access shapes — `Obj.Field` checks
 * the leading scope name `Obj` and leaves the member portion alone.
 *
 * Forms still skipped: prefixed (`Cus:Field`), indexed (`arr[i]`),
 * field-equate (`?Ctrl`), and dotted forms whose leading scope contains any
 * of those characters (`Cus:Field.method` still skipped — has a colon).
 *
 * Resolution: a name is considered declared when it appears anywhere in this
 * file as a `TokenType.Label`, or as a `TokenType.Variable` outside any CODE
 * section (covering procedure parameters and structure-shape declarations).
 * Built-in Clarion identifiers (SELF, PARENT, RECORDS, ERRORCODE, …) are
 * always treated as declared — `SELF.Method` doesn't fire because `SELF` is
 * built-in.
 *
 * Gate: `serverSettings.undeclaredVariablesEnabled`. Caller short-circuits.
 */

// Augmented-assignment leaders. Clarion tokenises `+=` as two adjacent
// Operator tokens `+` then `=`; we accept these by peeking past the leader.
const COMPOUND_LEADERS = new Set(['+', '-', '*', '/', '&', '%']);

// Condition-introducing keywords. Each marks the start of an expression
// whose Variable references should be checked against `declaredNames`.
// `THEN` is treated as a stop-token rather than a condition keyword — it
// terminates the IF / ELSIF condition portion and any tokens after it on
// the same line belong to the trailing single-line statement (deferred).
const CONDITION_KEYWORDS = new Set([
    'IF', 'ELSIF', 'WHILE', 'UNTIL', 'CASE', 'OF', 'OROF',
]);

// Identifiers that the runtime / language always provides — never warn on
// these even if the document doesn't declare them locally.
const BUILT_IN_IDENTIFIERS = new Set([
    'SELF', 'PARENT', 'NULL', 'TRUE', 'FALSE',
    // #967: no built-in function here. RECORDS, ERRORCODE, SIZE and the like are reached only by
    // a call written with its brackets; bare, both compilers read the name as undeclared.
    // Built-in property targets: PRINTER{PROPPRINT:Device}, TARGET{PROP:Text}, SYSTEM{PROP:Icon}.
    'PRINTER', 'TARGET', 'SYSTEM',
]);

interface ScopeRange {
    /** Line of the procedure's CODE / DATA execution marker. */
    codeStart: number;
    /** Line where the procedure / routine ends. */
    end: number;
}

/**
 * Synchronous variant — single-file scope only (existing #62 v1+v2 surface).
 * Used by:
 *   - Existing test suite (`DiagnosticProvider.test.ts`) for v1+v2 behavior pinning
 *   - Internal call from the async variant for the fast-path collection
 *
 * Production callers should prefer the async variant which adds cross-file
 * Tier 5b/6/7 coverage via `SymbolFinderService` fallback. The sync entry
 * point is preserved as an export so existing tests don't churn through
 * an async migration just to pin single-file behavior.
 */
export function validateUndeclaredVariables(tokens: Token[], document: TextDocument): Diagnostic[] {
    const ctx = buildScopeContext(tokens, document);
    if (!ctx) return [];
    return collectUndeclaredDiagnostics(ctx, document);
}

/**
 * Async variant — full canonical-scope-chain resolution via `SymbolFinderService`.
 * Closes #115 (paired with task `6b40d7da`); follow-up to #62.
 *
 * Hybrid Option B per Eve's Phase A audit (`9d95e13`): preserves single-file
 * fast-path (Tier 1 Routine Local + Tier 2/3 + same-file Tier 5a) and falls
 * through to `SymbolFinder.findSymbol` on miss for Tier 5b/6/7 cross-file
 * resolution. Memoization-upfront — each unique candidate name is resolved
 * at most ONCE per validation cycle regardless of code-section reference
 * count.
 */
export async function validateUndeclaredVariablesAsync(
    tokens: Token[],
    document: TextDocument,
    symbolFinder: SymbolFinderService
): Promise<Diagnostic[]> {
    const t0 = Date.now();
    const ctx = buildScopeContext(tokens, document);
    if (!ctx) return [];
    const ctxMs = Date.now() - t0;
    await augmentDeclaredViaSymbolFinder(ctx, document, symbolFinder);
    const augmentDoneMs = Date.now() - t0;
    const result = collectUndeclaredDiagnostics(ctx, document);
    const totalMs = Date.now() - t0;
    if (totalMs > 1000) {
        // Stage split so the augment-detail line can't hide sync stages
        // (#345 attribution — the wrapper's 'Validator undeclaredVar' total
        // additionally includes DiagnosticProvider.filterOmitted).
        perfLogger.perf('undeclaredVar stage split', {
            total_ms: totalMs,
            ctx_ms: ctxMs,
            augment_ms: augmentDoneMs - ctxMs,
            collect_ms: totalMs - augmentDoneMs,
            uri: document.uri
        });
    }
    return result;
}

interface ScopeContext {
    tokens: Token[];
    codeRanges: ScopeRange[];
    declaredNames: Set<string>;
    isInsideCode: (line: number) => boolean;
}

/**
 * Build the per-file scope context: code ranges + initial declared-name set
 * (the v1+v2 single-file fast-path). Returns null when there's nothing to
 * validate (no tokens, no code ranges, or no labels at all).
 */
function buildScopeContext(tokens: Token[], document: TextDocument): ScopeContext | null {
    if (tokens.length === 0) return null;

    const codeRanges: ScopeRange[] = [];
    for (const t of tokens) {
        const isProc =
            TokenHelper.isProcedureOrFunction(t) &&
            (t.subType === TokenType.GlobalProcedure ||
                t.subType === TokenType.MethodImplementation);
        const isRoutine = t.type === TokenType.Routine;
        if (!isProc && !isRoutine) continue;
        if (t.executionMarker === undefined || t.finishesAt === undefined) continue;
        codeRanges.push({ codeStart: t.executionMarker.line, end: t.finishesAt });
    }

    // #516 — a PROGRAM's own main CODE section is executable code too, but it is not a
    // procedure implementation, so the loop above misses it. Its CODE marker is an
    // ExecutionMarker token that no procedure/routine claims as its own executionMarker.
    // Add it as a code range from that marker to just before the first procedure/method
    // implementation (or EOF), so its identifiers are checked — and, as importantly, are
    // NOT added to declaredNames below as if they were declarations. MEMBER files have no
    // main CODE, so this only fires for a PROGRAM.
    const isProgram = tokens.some(t => t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'PROGRAM');
    if (isProgram) {
        const claimedMarkerLines = new Set<number>();
        for (const t of tokens) if (t.executionMarker) claimedMarkerLines.add(t.executionMarker.line);
        const mainCode = tokens.find(t => t.type === TokenType.ExecutionMarker && !claimedMarkerLines.has(t.line));
        if (mainCode) {
            let end = tokens[tokens.length - 1].line;
            for (const t of tokens) {
                const isImpl = TokenHelper.isProcedureOrFunction(t) &&
                    (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation);
                if (isImpl && t.line > mainCode.line) { end = t.line - 1; break; }
            }
            if (end > mainCode.line) codeRanges.push({ codeStart: mainCode.line, end });
        }
    }

    if (codeRanges.length === 0) {
        // #62 mode-C breadcrumb: validator ran but found no procedure/function
        // implementations with both executionMarker and finishesAt set. The
        // declared-name set + diagnostic loop is skipped, so no findings are
        // produced. If this fires for a file the user thinks SHOULD have
        // diagnostics, the suspect is `DocumentStructure.process()` not
        // populating those fields for the file's procedure shape (e.g. the
        // all-in-one PROGRAM layout where inline procedures sit AFTER the
        // PROGRAM's main CODE marker).
        logger.info(`[#62] early-exit: 0 code ranges in ${tokens.length} tokens — no procedure/function/routine impl with executionMarker+finishesAt — uri=${document.uri}`);
        return null;
    }

    const isInsideCode = (line: number): boolean =>
        codeRanges.some(r => line > r.codeStart && line <= r.end);

    const declaredNames = new Set<string>();
    for (const t of tokens) {
        // #975: not a member of a CLASS or an INTERFACE, which a bare name never names.
        if (t.type === TokenType.Label && t.value) {
            if (!isClassMemberLabel(tokens, t)) declaredNames.add(t.value.toUpperCase());
        } else if ((t.type === TokenType.Variable || t.type === TokenType.Property) && t.value && !isInsideCode(t.line)) {
            // #967: a Property word (Width, Size...) names a parameter as any other word does.
            declaredNames.add(t.value.toUpperCase());
        }
    }
    if (declaredNames.size === 0) return null;

    return { tokens, codeRanges, declaredNames, isInsideCode };
}

/**
 * Phase B (#115) cross-file augmentation. Walks Variable tokens inside CODE
 * sections, collects names that miss the single-file fast-path, and resolves
 * each via `SymbolFinder.findSymbol` from a probe position at the first
 * procedure's CODE marker. Resolved names are added back to declaredNames
 * (memoization: at most one async lookup per unique name per cycle).
 */
// #351's isColonAdjacentFragment was folded into isGluedNumberSuffix (#358):
// that discriminator already covers ':' on both sides AND the dotted-member
// case, so the augment pass now shares the collect pass's single check.

async function augmentDeclaredViaSymbolFinder(
    ctx: ScopeContext,
    document: TextDocument,
    symbolFinder: SymbolFinderService
): Promise<void> {
    const candidateNames = new Set<string>();
    // #967: a name spelled like a built-in is looked up from one of its own uses. From any other
    // position findSymbol cannot tell the value use from a built-in call and takes the #374 exit.
    const ownProbe = new Map<string, { line: number; character: number }>();
    for (const t of ctx.tokens) {
        // #300: match detectCheckableName's own acceptance set. Dotted receivers
        // (`thisStartup.Module`) tokenize as TokenType.StructureField — the Variable-only gate
        // here meant the COLLECT pass flagged their leading name while this AUGMENT pass never
        // attempted to resolve it: the diagnostic condemned names it never looked up.
        if (t.type !== TokenType.Variable && t.type !== TokenType.StructureField && t.type !== TokenType.Property &&
            t.type !== TokenType.Class) continue; // #984: `Amount2.` (detectCheckableName decides)
        if (!ctx.isInsideCode(t.line)) continue;
        // A bare call closed by its period (`IF X THEN Tidy.`) is no value: nothing to look up.
        if (t.type === TokenType.Class && isBareStatementAt(documentLines(document), t.line, t.start, t.start + t.value.length)) continue;
        const candidate = detectCheckableName(t, document);
        if (!candidate) continue;
        const upper = candidate.name.toUpperCase();
        if (ctx.declaredNames.has(upper)) continue;
        if (BUILT_IN_IDENTIFIERS.has(upper)) continue;
        // #124 — skip Clarion language keywords (AND/OR/XOR/NOT/TO/BY/...). The
        // tokenizer emits these as TokenType.Variable; without this filter they trip
        // the SymbolFinder cross-file lookup AND fire false-positive diagnostics.
        if (KeywordService.getInstance().isKeyword(candidate.name)) continue;
        // #345: built-in statements/functions (OPEN, GET, CLEAR, ...) are not in
        // the 40-entry keyword list — 'OPEN' alone triggered the full include-
        // chain cold build (32s measured) hunting a declaration that can't exist.
        // #967, #974: only where the built-in is reached, a written call or a whole statement.
        if (isBuiltinCallOrStatementAt(documentLines(document), t.line, t.start, t.value)) continue;
        // #420: predefined compiler flags (DLL_MODE, _DEBUG_, _C80_ …) are set by the
        // compiler — never declared, never flagged, never worth a cross-file lookup.
        if (CompilerFlagService.getInstance().isCompilerFlag(candidate.name)) continue;
        // #351/#358: skip tokens that are FRAGMENTS of a larger compound the
        // tokenizer split — the same discriminator the COLLECT pass uses
        // (isGluedNumberSuffix). Covers colon-adjacent prefix chains
        // (ScrollSort:AllowAlpha, #351) AND dotted-member leaves: the trailing
        // segment of `TemplateHelper.Debug.DriverOptions` tokenizes as a bare
        // Variable preceded by '.', so it looks like a standalone name but is
        // member access that can never resolve. 51 such leaves on the real
        // CommonLib.clw cost ~9s warm / triggered the ~18.5s chain cold build,
        // while COLLECT already ignored them (asymmetry = pure wasted lookups).
        // Using the shared discriminator realigns AUGMENT with COLLECT (#300).
        if (isGluedNumberSuffix(t, document)) continue;
        candidateNames.add(upper);
        if (!ownProbe.has(upper) && BuiltinFunctionService.getInstance().isBuiltin(candidate.name)) {
            ownProbe.set(upper, { line: t.line, character: t.start });
        }
    }
    if (candidateNames.size === 0) return;

    // Probe inside the first procedure's CODE section so SymbolFinder's scope
    // walk picks up parameters / locals / module / global / class-member tiers
    // correctly. Clarion is case-insensitive — passing the upper-cased name
    // resolves identically.
    const probePos = { line: ctx.codeRanges[0].codeStart + 1, character: 0 };
    // #297: each findSymbol is a scope walk that can span files; on big generated modules the
    // candidate set is large and the loop holds the LSP loop — yield on a time budget.
    const timeSlice = makeTimeSlicer();
    // #298: SymbolFinder's variable-scope chain does not cover INCLUDE-chain / libsrc EQUATEs
    // (SelectRecord, CtrlShiftP…) — but the structure declaration index does (EQUATE +
    // ITEMIZE_EQUATE across the redirection search paths and libsrc), and hover answers from
    // it. This diagnostic is conservative by contract: if ANY of our own resolution paths
    // knows the name, don't flag it. The SDI lookup is an in-memory map hit, so it runs
    // FIRST — sparing the (more expensive) findSymbol scope walk for genuine variables.
    const sdi = StructureDeclarationIndexer.getInstance();
    // #345 — attribute where the augment loop's time goes: SDI vs findSymbol,
    // and within findSymbol the global-include vs sibling-member tiers.
    const augmentT0 = Date.now();
    resetSymbolFinderPerfStats();
    let sdiHits = 0, resolvedCount = 0, errorCount = 0, findSymbolMs = 0;
    const slowest: Array<{ name: string; ms: number }> = [];
    const unresolvedNames: string[] = [];
    for (const upperName of candidateNames) {
        await timeSlice();
        try {
            if (sdi.find(upperName).length > 0) {
                ctx.declaredNames.add(upperName);
                sdiHits++;
                continue;
            }
            const nameT0 = Date.now();
            const resolved = await symbolFinder.findSymbol(upperName, document, ownProbe.get(upperName) ?? probePos);
            const nameMs = Date.now() - nameT0;
            findSymbolMs += nameMs;
            slowest.push({ name: upperName, ms: nameMs });
            if (resolved) { ctx.declaredNames.add(upperName); resolvedCount++; }
            else { unresolvedNames.push(upperName); }
        } catch (err) {
            errorCount++;
            unresolvedNames.push(`${upperName}(ERR)`);
            logger.info(`[#115] symbolFinder.findSymbol error for "${upperName}": ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    const augmentMs = Date.now() - augmentT0;
    if (augmentMs > 1000) {
        const sf = readSymbolFinderPerfStats();
        const top = slowest.sort((a, b) => b.ms - a.ms).slice(0, 5)
            .map(s => `${s.name}=${s.ms}`).join(', ');
        // NB: perf-channel loggers silence info(); only perf() emits.
        perfLogger.perf('undeclaredVar augment detail', {
            total_ms: augmentMs,
            candidates: candidateNames.size,
            sdi_hits: sdiHits,
            resolved: resolvedCount,
            unresolved: unresolvedNames.length,
            errors: errorCount,
            findSymbol_ms: findSymbolMs,
            global_tier_ms: sf.globalMs,
            global_tier_calls: sf.globalCalls,
            sibling_tier_ms: sf.siblingMs,
            sibling_tier_calls: sf.siblingCalls,
            top,
            unresolved_names: unresolvedNames.slice(0, 10).join(', '),
            uri: document.uri
        });
    }
}

/**
 * Walk every code-section line and emit diagnostics for undeclared names.
 * Pure of async work — runs against the (possibly async-augmented) declared
 * set in `ctx`.
 */
function collectUndeclaredDiagnostics(ctx: ScopeContext, document: TextDocument): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const { tokens, declaredNames, isInsideCode } = ctx;
    const startLen = tokens.length;

    // Group tokens by line for first-token-on-line lookups.
    const tokensByLine = new Map<number, Token[]>();
    for (const t of tokens) {
        let bucket = tokensByLine.get(t.line);
        if (!bucket) {
            bucket = [];
            tokensByLine.set(t.line, bucket);
        }
        bucket.push(t);
    }

    // #984: each statement, not each line: a value after THEN, ELSE or `;`, or on a line that
    // continues the one above, is read as on a line of its own.
    const docLines = document.getText().split(/\r?\n/);
    for (const lineTokens of codeStatements(tokensByLine, isInsideCode, n => docLines[n])) {
        // Assignment check: LHS (v1 + v2 sub-feature 3 dotted) + RHS
        // (v2 sub-feature 1) fire when the first significant token of the
        // statement resolves to a checkable name shape — bare identifier OR
        // dotted-access scope.
        const first = firstSignificant(lineTokens, 0);
        const lhsCandidate = first ? detectCheckableName(first, document) : null;
        if (lhsCandidate) {
            const firstIdx = lineTokens.indexOf(first!);
            const next = firstSignificant(lineTokens, firstIdx + 1);
            let rhsStartIdx = -1;
            if (next && next.value === '=') {
                rhsStartIdx = lineTokens.indexOf(next) + 1;
            } else if (next && COMPOUND_LEADERS.has(next.value)) {
                const after = firstSignificant(lineTokens, lineTokens.indexOf(next) + 1);
                if (after && after.value === '=' && after.line === next.line) {
                    rhsStartIdx = lineTokens.indexOf(after) + 1;
                }
            }
            if (rhsStartIdx >= 0) {
                // LHS check (v1 + dotted v2.3): flag the checkable name when undeclared.
                if (!declaredNames.has(lhsCandidate.name.toUpperCase())) {
                    diagnostics.push(makeDiagnostic(first!, lhsCandidate.name, lhsCandidate.length));
                }
                // RHS check (v2 sub-feature 1): walk every name token after the
                // assignment operator. Function calls tokenise as
                // `TokenType.Function`, not Variable, so they're skipped
                // automatically — call-site validation lives elsewhere.
                for (const rhsDiag of collectUndeclaredInRange(lineTokens, rhsStartIdx, declaredNames, document)) {
                    diagnostics.push(rhsDiag);
                }
            }
        }

        // Condition check (v2 sub-feature 2): on every line, look for the
        // first occurrence of a condition-introducing keyword (IF / ELSIF /
        // WHILE / UNTIL / CASE / OF / OROF). From that token forward, walk
        // Variable tokens with the same filter as the assignment RHS check,
        // stopping at THEN (so single-line `IF cond THEN stmt.` doesn't
        // bleed into the trailing statement — that's a separate concern).
        for (const condDiag of collectUndeclaredInConditions(lineTokens, declaredNames, document)) {
            diagnostics.push(condDiag);
        }
    }

    logger.info(`[#62] scanned ${startLen} tokens, ${ctx.codeRanges.length} code ranges, ${diagnostics.length} diagnostics`);
    return diagnostics;
}

/**
 * #984 - the statements of the code lines, each as its tokens in order. A line splits at `;`,
 * THEN and ELSE (`IF X THEN B = 1 ELSE B = 2.` is the condition and two statements), and a
 * line that continues the one above (`B = |` then `Amount2`) joins the statement that line
 * ends with. The `|` itself and comments are left out. The split points are where
 * utils/StatementPosition starts a statement (#983): change one, change the other.
 */
function codeStatements(tokensByLine: Map<number, Token[]>, isInsideCode: (line: number) => boolean, lineOf: LineReader): Token[][] {
    const statements: Token[][] = [];
    let current: Token[] = [];
    let lastLine = -2;
    const lines = [...tokensByLine.keys()].sort((a, b) => a - b);
    for (const line of lines) {
        if (!isInsideCode(line)) continue;
        if (!(lastLine === line - 1 && continuesLineAbove(lineOf, line))) {
            current = [];
            statements.push(current);
        }
        lastLine = line;
        const lineTokens = tokensByLine.get(line)!;
        const lastCode = [...lineTokens].reverse().find(t => t.type !== TokenType.Comment);
        for (const t of lineTokens) {
            if (t.type === TokenType.Comment || t.type === TokenType.LineContinuation) continue;
            if (t === lastCode && t.value === '|') continue;
            const upper = t.value.toUpperCase();
            if (t.value === ';' || upper === 'THEN' || upper === 'ELSE') {
                current = [];
                statements.push(current);
                continue;
            }
            current.push(t);
        }
    }
    return statements.filter(s => s.length > 0);
}

function firstSignificant(lineTokens: Token[], fromIndex: number): Token | undefined {
    for (let i = fromIndex; i < lineTokens.length; i++) {
        const t = lineTokens[i];
        if (t.type !== TokenType.Comment) return t;
    }
    return undefined;
}

function containsSpecialChars(value: string): boolean {
    // Skip prefixed (Cus:Field), dotted (obj.member), indexed (arr[i]), and
    // field-equate (?Ctrl) forms. These have member / scope / runtime
    // semantics that the LHS-only v1 deliberately doesn't try to validate.
    return /[:.\[\]?]/.test(value);
}

/**
 * Build the diagnostic for an undeclared name reference. Centralised so LHS,
 * RHS, condition, and dotted-access checks all surface identical text + range
 * shape. For dotted-access shapes the `name` is the leading scope and the
 * `length` is shorter than the token's full value, so the diagnostic range
 * covers only the offending scope name (`Obj` in `Obj.Field.Deeper`).
 */
function makeDiagnostic(token: Token, name: string, length: number): Diagnostic {
    return {
        severity: DiagnosticSeverity.Warning,
        range: {
            start: { line: token.line, character: token.start },
            end: { line: token.line, character: token.start + length }
        },
        message: `'${name}' is not declared in this file.`,
        source: 'clarion',
        code: 'undeclared-variable'
    };
}

/**
 * Decide whether a Variable token is a checkable name reference, returning
 * the `{ name, length }` to use for the declared-name lookup AND the
 * diagnostic range. Returns null if the token is not checkable.
 *
 * Two shapes are checkable:
 *   1. Bare identifier (no `:`, `.`, `[`, `]`, `?`). The whole value IS the
 *      name.
 *   2. Dotted access (`Obj.Field` / `Obj.Field.Deeper`) where the leading
 *      scope is a bare identifier and the value contains no other special
 *      characters. The leading scope is the name; the diagnostic range
 *      covers only that part.
 *
 * Built-in identifiers (SELF, PARENT, …) are non-checkable in either shape —
 * `SELF.Method` doesn't fire because `SELF` is built-in.
 */

interface CheckableName {
    name: string;
    length: number;
}
/** #984 - a Class token that is a bare word closed by a terminating period: `Amount2.`, not `Amount2.Field`. */
function isTerminatedName(token: Token, document: TextDocument): boolean {
    if (token.type !== TokenType.Class || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) return false;
    const end = token.start + token.value.length;
    const after = document.getText({ start: { line: token.line, character: end }, end: { line: token.line, character: end + 2 } });
    return /^\.(?![A-Za-z0-9_:])/.test(after);
}

function detectCheckableName(token: Token, document: TextDocument): CheckableName | null {
    // Bare-identifier shape — `TokenType.Variable`, and since #967 the Property words (Size,
    // Width, Text...) the tokenizer sets apart: bare in code, they are names like any other. Dotted shapes
    // (`Obj.Field`) tokenise as `TokenType.StructureField` so the dotted
    // branch below also accepts that type.
    // #984: a capitalised word right before a terminating period (`B = Amount2.`) arrives as a
    // Class token; it is the same bare name.
    if (token.type === TokenType.Variable || token.type === TokenType.Property || isTerminatedName(token, document)) {
        if (!containsSpecialChars(token.value)) {
            if (BUILT_IN_IDENTIFIERS.has(token.value.toUpperCase())) return null;
            // #124 — Clarion operator/control-flow keywords (AND/OR/XOR/NOT/TO/BY/...)
            // tokenize as TokenType.Variable. Suppress them here so the walker doesn't
            // false-positive on `IF a AND b` or `a = b TO 10`.
            if (KeywordService.getInstance().isKeyword(token.value)) return null;
            // #319 — structural words KeywordService doesn't carry (DO, GOTO, …) also
            // tokenize as Variable. `DO` alone cost 6.9s of a 7.7s validation on the
            // real app: it's stoplisted in the reference index, so mayContain answers
            // true conservatively and the sibling walk loaded the whole family for it.
            if (CLARION_STRUCTURAL_WORDS.has(token.value.toLowerCase())) return null;
            // #345 — built-in statements/functions (OPEN, GET, CLEAR, ...) are
            // runtime-provided; never flag and never spend lookups on them.
            // #967 — but only where the built-in is reached: a call written with its brackets, or
            // a whole statement (YIELD). Used as a value (`Size = 1`, `X = Today`) the name is
            // undeclared unless the program declares it (Clarion 10 and 12: "Unknown identifier").
            if (isBuiltinCallOrStatementAt(documentLines(document), token.line, token.start, token.value)) return null;
            // #420 — predefined compiler flags are compiler-provided, see the augment pass.
            if (CompilerFlagService.getInstance().isCompilerFlag(token.value)) return null;
            return { name: token.value, length: token.value.length };
        }
    }

    // Dotted-access shape — must have at least one `.`, no `:`, no brackets,
    // no `?`. The leading part before the first `.` must be a bare
    // identifier (letter/underscore start, then alphanumerics / underscores).
    // Both `TokenType.Variable` (when the tokenizer happened to keep it as
    // Variable) and `TokenType.StructureField` (the typical bucket for
    // `prefix.member` style values) are accepted here. Other token types
    // (Function, Keyword, etc.) are not — those are not name references.
    if (token.type !== TokenType.Variable && token.type !== TokenType.StructureField) {
        return null;
    }
    if (/[:\[\]?]/.test(token.value)) return null;
    const dottedMatch = /^([A-Za-z_][A-Za-z0-9_]*)\./.exec(token.value);
    if (!dottedMatch) return null;
    const scope = dottedMatch[1];
    if (BUILT_IN_IDENTIFIERS.has(scope.toUpperCase())) return null;
    // #124 — same keyword filter as bare-identifier branch (parallel symmetry).
    if (KeywordService.getInstance().isKeyword(scope)) return null;
    return { name: scope, length: scope.length };
}

/**
 * Walk a slice of `lineTokens` (`fromIdx` to end) and produce a diagnostic for
 * every `TokenType.Variable` token that fails the same declared-name test as
 * the LHS check. Used by the v2 RHS / conditions / dotted-access extensions.
 *
 * Filter set is intentionally identical to the LHS check:
 *   - skip comments;
 *   - skip non-Variable tokens (Function calls, Keywords, operators, literals);
 *   - skip tokens whose value contains `:.\[\]?` (prefix / dotted / indexed /
 *     field-equate forms) — sub-feature 3 narrows the dotted case;
 *   - skip built-in identifiers (SELF, PARENT, …);
 *   - skip declared names;
 *   - skip Variable tokens that sit IMMEDIATELY adjacent to a preceding
 *     `TokenType.Number` token. The Clarion tokenizer doesn't recognise hex
 *     (`1000h`), binary (`101b`), or octal (`17q`) numeric suffixes — it
 *     splits them into a Number token and a 1-char Variable token glued
 *     against it. The validator treats that glued Variable as part of the
 *     number literal, not a name reference. Otherwise tests like
 *     `pAdr = 1000h` (valid Clarion hex assignment) trip the RHS check on
 *     the `h`. Adjacency = no whitespace gap between the tokens.
 *
 * Each surviving Variable token produces one diagnostic.
 */
function collectUndeclaredInRange(
    lineTokens: Token[],
    fromIdx: number,
    declaredNames: Set<string>,
    document: TextDocument
): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    for (let i = fromIdx; i < lineTokens.length; i++) {
        const t = lineTokens[i];
        if (t.type === TokenType.Comment) continue;
        const candidate = detectCheckableName(t, document);
        if (!candidate) continue;
        if (declaredNames.has(candidate.name.toUpperCase())) continue;
        if (isGluedNumberSuffix(t, document)) continue;
        diagnostics.push(makeDiagnostic(t, candidate.name, candidate.length));
    }
    return diagnostics;
}

/**
 * v2 sub-feature 2: scan a line for condition-introducing keywords (IF /
 * ELSIF / WHILE / UNTIL / CASE / OF / OROF) and collect undeclared bare-
 * identifier references that appear in the condition expression.
 *
 * Stops at the first `THEN` keyword on the line — `IF cond THEN stmt.` is
 * a single-line conditional where the trailing `stmt` is a separate
 * statement; flagging it here would double-count once the trailing-statement
 * check ships separately.
 *
 * Multiple condition keywords on the same line (e.g. `LOOP WHILE x > 0`)
 * fire from the EARLIEST keyword position so the WHILE/UNTIL condition is
 * scanned even when LOOP appears first; LOOP itself isn't a condition
 * keyword. The scan range still terminates at THEN if THEN appears on the
 * line.
 *
 * Reuses `collectUndeclaredInRange`'s filter (Variable + non-special-char +
 * non-builtin + non-declared + non-glued-numeric-suffix).
 */
function collectUndeclaredInConditions(
    lineTokens: Token[],
    declaredNames: Set<string>,
    document: TextDocument
): Diagnostic[] {
    // Find the earliest condition keyword on the line (skipping comments).
    // Structural keywords (IF / CASE / LOOP-with-WHILE-or-UNTIL) tokenise as
    // `TokenType.Structure` (they have an `END`). Branch keywords (ELSIF / OF /
    // OROF / WHILE / UNTIL) tokenise as `TokenType.ConditionalContinuation` or
    // `TokenType.Keyword`. The match is by VALUE — type is widened to whichever
    // bucket the tokenizer uses for these names. THEN is always a Keyword.
    let condIdx = -1;
    let thenIdx = -1;
    for (let i = 0; i < lineTokens.length; i++) {
        const t = lineTokens[i];
        if (t.type === TokenType.Comment) continue;
        const upper = t.value.toUpperCase();
        if (condIdx === -1 && CONDITION_KEYWORDS.has(upper)) {
            condIdx = i;
        }
        if (upper === 'THEN' && thenIdx === -1) {
            thenIdx = i;
        }
    }
    if (condIdx === -1) return [];

    const fromIdx = condIdx + 1;
    if (thenIdx === -1 || thenIdx <= condIdx) {
        return collectUndeclaredInRange(lineTokens, fromIdx, declaredNames, document);
    }
    // Scan only the range [condIdx+1, thenIdx). Slice + helper handles it.
    const slice = lineTokens.slice(0, thenIdx);
    return collectUndeclaredInRange(slice, fromIdx, declaredNames, document);
}

/**
 * Detect Variable tokens that are part of a larger expression where the
 * bare-identifier check shouldn't fire. The Clarion tokenizer doesn't always
 * emit composite expressions as a single token — `arr[1].member`,
 * `BogusObj.Field.Deeper`, `?MyButton.Hide`, and numeric suffixes like
 * `1000h` all break apart in subtle ways, leaving small Variable tokens
 * that misleadingly look like name references. Each of those is handled by
 * a different surface signal in the source text, but the discriminator is
 * the SAME: peek at the character immediately to the left of the token's
 * start (and immediately to the right of its end) and skip the token when
 * the surrounding character is one of:
 *
 *   - prev char is a digit  → numeric suffix (`1000h` / `101b` / `17q`).
 *   - prev char is `.`      → dotted-access member continuation
 *                              (`Deeper` in `BogusObj.Field.Deeper` after
 *                              the tokenizer split it).
 *   - prev char is `:`      → prefix-form field after the colon (defensive
 *                              cover for tokenizer edge cases).
 *   - next char is `[`      → indexed-access subject (`arr` in `arr[1]`).
 *   - next char is `:`      → prefix-form prefix (`Cus` in `Cus:Field`).
 *
 * The validator's contract (matching v1 LHS behaviour) is that none of
 * these composite forms should fire diagnostics — they're either valid
 * member / index / field-equate references whose semantics live elsewhere,
 * or they're Clarion literals the tokenizer doesn't understand.
 *
 * Limitation: this rejects `(1)foo`-style expressions where `foo` is a
 * legitimate identifier glued to a closing `)`. Clarion grammar doesn't
 * emit that shape — function calls and indexing both insert delimiters
 * between the closing paren/bracket and any following identifier.
 *
 * Function name kept as `isGluedNumberSuffix` for backward-compat with
 * existing callers; behaviour is now the broader "is this token glued to
 * any non-bare-identifier expression shape" check.
 */
function isGluedNumberSuffix(token: Token, document: TextDocument): boolean {
    const lineEnd = token.start + token.value.length;
    const before = token.start > 0
        ? document.getText({
            start: { line: token.line, character: 0 },
            end: { line: token.line, character: token.start }
        })
        : '';
    const after = document.getText({
        start: { line: token.line, character: lineEnd },
        end: { line: token.line, character: lineEnd + 1 }
    });
    const prevChar = before.length > 0 ? before.charAt(before.length - 1) : '';
    const nextChar = after.length > 0 ? after.charAt(0) : '';

    if (/[0-9]/.test(prevChar)) return true;
    if (prevChar === '.') return true;
    if (prevChar === ':') return true;
    if (nextChar === '[') return true;
    if (nextChar === ':') return true;
    return false;
}
