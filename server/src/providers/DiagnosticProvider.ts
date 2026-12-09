import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import { yieldToRequests } from '../utils/cooperativeScan';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { DocumentStructure } from '../DocumentStructure';
import { TokenCache } from '../TokenCache';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { serverSettings, isDiagnosticEnabled, applyCheckSeverity } from '../serverSettings';
import { DiagnosticCheckId } from '../../../common/diagnosticChecks';
import { SolutionManager } from '../solution/solutionManager';
import LoggerManager from '../logger';

import { validateStructureTerminators, validateConditionalBlocks, validateFileStructures, validateCaseStructures, validateExecuteStructures, validateViewProjectFields } from './diagnostics/StructureDiagnostics';
import { validateClassInterfaceImplementationAsync as _validateClassInterfaceImplementationAsync, validateClassProperties } from './diagnostics/ClassDiagnostics';
import { validateReturnStatements, validateDiscardedReturnValuesForPlainCalls, validateDiscardedReturnValues as _validateDiscardedReturnValues, RVD_SCAN_CAPPED_CODE } from './diagnostics/ReturnValueDiagnostics';
import { validateCycleBreakOutsideLoop } from './diagnostics/ControlFlowDiagnostics';
import { validateUndeclaredVariablesAsync as _validateUndeclaredVariablesAsync } from './diagnostics/UndeclaredVariableDiagnostics';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { validateReservedKeywordLabels, validateIntrinsicRedefinitions } from './diagnostics/LabelDiagnostics';
import { validateMissingIncludes, validateMissingConstants } from './diagnostics/MissingIncludeDiagnostics';
import { validateUnresolvedFileReferences } from './diagnostics/UnresolvedFileReferenceDiagnostics';
import { validateMissingMapDeclarations, validateMissingImplementations } from './diagnostics/MapDeclarationDiagnostics';
import { validatePrivateProcedureCalls } from './diagnostics/PrivateProcedureDiagnostics';
import { validateUnresolvedProcedureCalls as _validateUnresolvedProcedureCalls } from './diagnostics/UnresolvedProcedureCallDiagnostics';
import { validateUnicodeCharacters } from './diagnostics/UnicodeDiagnostics';
import { validateAttributeApplicability } from './diagnostics/AttributeDiagnostics';
import { validateItemizeBlocks } from './diagnostics/ItemizeDiagnostics';
import { validateByRefArguments } from './diagnostics/ByRefArgumentDiagnostics';
import { validateIndistinguishablePrototypes } from './diagnostics/IndistinguishablePrototypeDiagnostics';
import { OmitCompileDetector } from '../utils/OmitCompileDetector';
import { inactiveCodeTest } from '../utils/ConditionalIncludes';

const logger = LoggerManager.getLogger("DiagnosticProvider");
logger.setLevel("error");

// #306 — the sync pass costs ~1s on a 1,640-token generated module and blocks the
// loop at exactly the moment the user starts interacting; the aggregate number can't
// say which of the 16 validators is fat. Always-on perf channel, emits only when the
// pass is slow.
const perfLogger = LoggerManager.getLogger("DiagnosticProvider.Perf", "perf");
const SYNC_PASS_REPORT_THRESHOLD_MS = 300;

/**
 * Diagnostic Provider for Clarion Language.
 * Thin facade — all validation logic lives in the diagnostics/ sub-modules.
 */
export class DiagnosticProvider {

    public static validateDocument(
        document: TextDocument,
        tokens?: Token[],
        caller?: string,
        getOpenDocumentContent?: (absPath: string) => string | null
    ): Diagnostic[] {
        const perfStart = performance.now();

        // #258: supply ONE DocumentStructure to the validators that need it, instead of
        // each building + process()ing its own over the same token array (3 redundant
        // passes per validation cycle, previously). Fresh-tokenize path reuses the
        // structure tokenize() already built; cache-tokens path reuses the cached one.
        let structure: DocumentStructure | undefined;
        if (!tokens) {
            const tokenizer = new ClarionTokenizer(document.getText());
            tokens = tokenizer.tokenize();
            structure = tokenizer.getDocumentStructure() ?? undefined;
        } else {
            structure = TokenCache.getInstance().getStructure(document);
        }

        const diagnostics: Diagnostic[] = [];
        const timings: Array<[string, number]> = [];
        for (const [name, checkId, run] of this.syncChecks(document, tokens, structure)) {
            if (!isDiagnosticEnabled(checkId)) continue;
            const t0 = performance.now();
            diagnostics.push(...applyCheckSeverity(checkId, run())); // #543
            timings.push([name, performance.now() - t0]);
        }
        return this.finishSyncPass(diagnostics, timings, perfStart, tokens, document, caller);
    }

    /**
     * #715 step 2 — the same checks as validateDocument, one at a time with a macrotask yield
     * before each, so a request that arrives meanwhile (a hover just after an edit) is answered
     * between two checks instead of after the whole pass. Null when `isStale` turns true at a
     * yield: a newer version exists and this answer would be discarded.
     */
    public static async validateDocumentYielding(
        document: TextDocument,
        tokens: Token[],
        caller: string | undefined,
        isStale: () => boolean
    ): Promise<Diagnostic[] | null> {
        const perfStart = performance.now();
        await yieldToRequests();
        if (isStale()) return null;
        const structure = TokenCache.getInstance().getStructure(document);
        const diagnostics: Diagnostic[] = [];
        const timings: Array<[string, number]> = [];
        for (const [name, checkId, run] of this.syncChecks(document, tokens, structure)) {
            if (!isDiagnosticEnabled(checkId)) continue;
            await yieldToRequests();
            if (isStale()) return null;
            const t0 = performance.now();
            diagnostics.push(...applyCheckSeverity(checkId, run())); // #543
            timings.push([name, performance.now() - t0]);
        }
        await yieldToRequests();
        if (isStale()) return null;
        return this.finishSyncPass(diagnostics, timings, perfStart, tokens, document, caller);
    }

    private static syncChecks(document: TextDocument, tokens: Token[], structure: DocumentStructure | undefined): Array<[string, DiagnosticCheckId, () => Diagnostic[]]> {
        // #181: class-interface-implementation and (6b40d7da/#115) undeclared-variable
        // validators live in the ASYNC pass — they resolve cross-file via
        // MemberLocator / SymbolFinderService. See the server.ts await sites.
        // #542 — [perf-timing name, check id (its clarion.diagnostics.<id>.enabled setting), validator].
        // Each runs only when isDiagnosticEnabled(id), which also applies the master switch.
        return [
            ['structureTerminators', 'unterminatedStructures', () => validateStructureTerminators(tokens!, document)],
            ['conditionalBlocks', 'omitCompileBlocks', () => validateConditionalBlocks(tokens!, document)],
            ['fileStructures', 'fileDeclarations', () => validateFileStructures(tokens!, document)],
            ['caseStructures', 'caseStructures', () => validateCaseStructures(tokens!, document)],
            ['executeStructures', 'executeStructures', () => validateExecuteStructures(tokens!, document)],
            ['returnStatements', 'returnStatements', () => validateReturnStatements(tokens!, document, structure)],
            ['classProperties', 'classProperties', () => validateClassProperties(tokens!, document)],
            ['discardedReturnPlainCalls', 'discardedReturnValues', () => validateDiscardedReturnValuesForPlainCalls(tokens!, document)],
            ['cycleBreakOutsideLoop', 'cycleBreakOutsideLoop', () => validateCycleBreakOutsideLoop(tokens!, document)],
            ['reservedKeywordLabels', 'reservedKeywordLabels', () => validateReservedKeywordLabels(tokens!, document)],
            ['intrinsicRedefinitions', 'intrinsicRedefinitions', () => validateIntrinsicRedefinitions(tokens!, document)], // #702
            ['unicodeCharacters', 'unicodeCharacters', () => validateUnicodeCharacters(document)],
            ['attributeApplicability', 'attributeApplicability', () => validateAttributeApplicability(tokens!, document, structure)],
            ['itemizeBlocks', 'itemizeBlocks', () => validateItemizeBlocks(tokens!, document)],
            ['indistinguishablePrototypes', 'indistinguishablePrototypes', () => validateIndistinguishablePrototypes(tokens!, document)],
            ['byRefArguments', 'byRefArguments', () => validateByRefArguments(tokens!, document)],
        ];
    }

    private static finishSyncPass(
        diagnostics: Diagnostic[], timings: Array<[string, number]>, perfStart: number,
        tokens: Token[], document: TextDocument, caller: string | undefined
    ): Diagnostic[] {
        // #306 — name the fat validators when the sync pass is slow.
        const totalMs = performance.now() - perfStart;
        if (totalMs >= SYNC_PASS_REPORT_THRESHOLD_MS) {
            const top = timings
                .filter(([, ms]) => ms >= 25)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([name, ms]) => `${name}=${Math.round(ms)}`)
                .join(', ');
            perfLogger.perf("Sync validation pass slow", {
                total_ms: Math.round(totalMs),
                top: top || '(no single validator ≥25ms — cost is spread/tokenize)',
                token_count: tokens.length,
                caller: caller ?? 'unknown',
                uri: document.uri
            });
        }

        logger.perf(`🚀 Validation complete${caller ? ` (caller: ${caller})` : ''}`, {
            'time_ms': (performance.now() - perfStart).toFixed(2),
            'tokens': tokens.length,
            'diagnostics': diagnostics.length
        });

        return this.filterOmitted(diagnostics, tokens, document);
    }

    /**
     * #255 — drop diagnostics whose line is inside a block that does not compile:
     * compiled-out code isn't in the active build, so flagging it is pure noise
     * (matches how C++ IDEs treat inactive `#if 0` regions). Rename deliberately
     * still sees omitted code — this filter is diagnostics-only. Applied at the
     * facade so every validator (sync + async passes) is covered.
     *
     * #270 — that includes a conditional block decided from its switch (an EQUATE,
     * also one from an earlier INCLUDE, or a project define), read as #807 reads
     * INCLUDEs. A block whose switch is not known stays live.
     */
    private static filterOmitted(diagnostics: Diagnostic[], tokens: Token[], document: TextDocument): Diagnostic[] {
        if (diagnostics.length === 0) return diagnostics;
        // Diagnostics ON a directive line are STRUCTURAL (e.g. "unterminated
        // OMIT") — they must survive even when that directive sits inside another
        // omitted range, or nesting problems would hide their own reports. Read
        // from the tokens: a conditional directive never becomes one of the blocks.
        const directiveLines = new Set<number>();
        for (const t of tokens) {
            if (t.type === TokenType.Directive && /^(?:OMIT|COMPILE)$/i.test(t.value)) directiveLines.add(t.line);
        }
        if (directiveLines.size === 0) return diagnostics;
        const blocks = OmitCompileDetector.findDirectiveBlocks(tokens, document);
        const inactive = this.inactiveLineTest(tokens, document);
        return diagnostics.filter(d => {
            const line = d.range.start.line;
            return directiveLines.has(line) ||
                !(OmitCompileDetector.isLineOmittedWithBlocks(line, blocks) || inactive(line));
        });
    }

    /** #270 — one reading per token list: every validator of a pass filters with the same one. */
    private static inactiveLineTest(tokens: Token[], document: TextDocument): (line: number) => boolean {
        const memo = this.inactiveMemo.get(tokens);
        if (memo && memo.uri === document.uri && memo.version === document.version) return memo.test;
        const filePath = /^file:/i.test(document.uri)
            ? decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\')
            : null;
        const test = inactiveCodeTest(filePath, document.getText());
        this.inactiveMemo.set(tokens, { uri: document.uri, version: document.version, test });
        return test;
    }
    private static inactiveMemo = new WeakMap<Token[], { uri: string; version: number; test: (line: number) => boolean }>();

    /** Async pass: warn when dot-access method call discards a return value. Closes #61 */
    public static async validateDiscardedReturnValues(
        tokens: Token[],
        document: TextDocument,
        memberLocator: MemberLocatorService,
        getOpenDocumentContent?: (absPath: string) => string | null,
        isStale?: () => boolean
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('discardedReturnValues')) return []; // #542
        const diagnostics = applyCheckSeverity('discardedReturnValues', this.filterOmitted(await _validateDiscardedReturnValues(tokens, document, memberLocator, getOpenDocumentContent, isStale), tokens, document)); // #543
        // #944 — the cap notice takes a Hint from the setting, never Warning or Error.
        for (const d of diagnostics) {
            if (d.code === RVD_SCAN_CAPPED_CODE) d.severity = Math.max(d.severity ?? DiagnosticSeverity.Information, DiagnosticSeverity.Information) as DiagnosticSeverity;
        }
        return diagnostics;
    }

    /**
     * Async pass: warn when a CLASS implements an interface but omits one of its
     * methods — resolving the interface same-file or via the class file's INCLUDE
     * chain. Closes #165 (same-file) / #181 (cross-file).
     */
    public static async validateClassInterfaceImplementation(
        tokens: Token[],
        document: TextDocument,
        memberLocator: MemberLocatorService
    ): Promise<Diagnostic[]> {
        // #258: production callers pass cache tokens — reuse the cached structure.
        const structure = TokenCache.getInstance().getStructure(document);
        if (!isDiagnosticEnabled('interfaceImplementation')) return []; // #542
        return applyCheckSeverity('interfaceImplementation', this.filterOmitted(await _validateClassInterfaceImplementationAsync(tokens, document, memberLocator, structure), tokens, document)); // #543
    }

    /** Async pass: warn when a procedure implementation has no MAP declaration in the parent file. Closes #89 */
    public static async validateMissingMapDeclarations(
        tokens: Token[],
        document: TextDocument,
        getOpenDocumentContent?: (absPath: string) => string | null
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('missingMapDeclarations')) return []; // #542
        return applyCheckSeverity('missingMapDeclarations', this.filterOmitted(await validateMissingMapDeclarations(tokens, document, getOpenDocumentContent), tokens, document)); // #543
    }

    /** Async pass: warn when a MAP/MODULE declaration has no implementation in the referenced CLW. Closes #89 */
    public static async validateMissingImplementations(
        tokens: Token[],
        document: TextDocument,
        getOpenDocumentContent?: (absPath: string) => string | null
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('missingImplementations')) return []; // #542
        return applyCheckSeverity('missingImplementations', this.filterOmitted(await validateMissingImplementations(tokens, document, getOpenDocumentContent), tokens, document)); // #543
    }

    /** Async pass: warn on a call to a PRIVATE MAP prototype from outside its own module. #481 */
    public static async validatePrivateProcedureCalls(
        tokens: Token[],
        document: TextDocument,
        getOpenDocumentContent?: (absPath: string) => string | null
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('privateProcedureCalls')) return []; // #542
        return applyCheckSeverity('privateProcedureCalls', this.filterOmitted(await validatePrivateProcedureCalls(tokens, document, getOpenDocumentContent), tokens, document)); // #543
    }

    /** Async pass: warn when a variable's type is defined in an .inc not yet included. Closes #83 */
    public static async validateMissingIncludes(
        tokens: Token[],
        document: TextDocument
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('missingIncludes')) return []; // #542
        return applyCheckSeverity('missingIncludes', this.filterOmitted(await validateMissingIncludes(tokens, document), tokens, document)); // #543
    }

    /**
     * Async pass: an INCLUDE or MEMBER naming a file that cannot be found (#695), resolved as the
     * file graph resolves it. Waits for the solution: before its redirection is known every
     * INCLUDE would look missing.
     */
    public static async validateUnresolvedFileReferences(document: TextDocument): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('unresolvedFileReferences')) return [];
        if (!SolutionManager.getInstance()?.solution?.projects?.length) return [];
        const filePath = decodeURIComponent(document.uri.replace(/^file:\/\/\/?/, '')).replace(/\//g, '\\');
        const { FileRelationshipGraph } = await import('../FileRelationshipGraph');
        const graph = FileRelationshipGraph.getInstance();
        return applyCheckSeverity('unresolvedFileReferences',
            validateUnresolvedFileReferences(document, filePath, (target, from) => graph.resolveReference(target, from)));
    }

    /**
     * Async pass: warn when a VIEW's PROJECT/JOIN names a field absent from the
     * FROM/JOIN file. Lived in the sync pass until #352 — its cold include-chain
     * walk blocked the onDidOpen handler ~4.4s on large solutions, before the
     * solution was even loaded. The #345 phase-4 memo makes repeat passes ~0ms;
     * this placement keeps the one cold build off the interactive path.
     */
    public static async validateViewProjectFields(
        tokens: Token[],
        document: TextDocument,
        getOpenDocumentContent?: (absPath: string) => string | null
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('viewProjectFields')) return []; // #542
        return applyCheckSeverity('viewProjectFields', this.filterOmitted(validateViewProjectFields(tokens, document, getOpenDocumentContent), tokens, document)); // #543
    }

    /** Async pass: info when a variable's class requires Link/DLL project constants not yet defined. Closes #83 */
    public static async validateMissingConstants(
        tokens: Token[],
        document: TextDocument
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('missingConstants')) return []; // #542
        return applyCheckSeverity('missingConstants', this.filterOmitted(await validateMissingConstants(tokens, document), tokens, document)); // #543
    }

    /**
     * Async pass: undeclared-variable diagnostic with full canonical-scope-chain
     * resolution. Routes through `SymbolFinderService.findSymbol` for cross-file
     * Tier 5b/6/7 coverage that single-file token walks miss. Gated by
     * `serverSettings.undeclaredVariablesEnabled`. Closes #115 (paired with
     * task `6b40d7da`); follow-up to #62.
     */
    /**
     * #517 — opt-in (off by default) diagnostic for a call to a procedure that
     * resolves to no declaration in the solution. Gated by
     * `serverSettings.unresolvedProcedureCallsEnabled`; the underlying validator
     * additionally yields nothing until the procedure index is built, so it is
     * safe in no-solution mode too.
     */
    public static async validateUnresolvedProcedureCalls(tokens: Token[], document: TextDocument): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('unresolvedProcedureCalls')) return []; // #542
        return applyCheckSeverity('unresolvedProcedureCalls', this.filterOmitted(await _validateUnresolvedProcedureCalls(tokens, document), tokens, document)); // #543
    }

    public static async validateUndeclaredVariables(
        tokens: Token[],
        document: TextDocument,
        symbolFinder: SymbolFinderService
    ): Promise<Diagnostic[]> {
        if (!isDiagnosticEnabled('undeclaredVariables')) return []; // #542
        // #287 — in no-solution mode there is no cross-file symbol index, so `SymbolFinder` can't
        // resolve globals declared in other files (GlobalRequest, GlobalResponse, module/global data,
        // etc.). Every such legitimate cross-file global would then be flagged as undeclared. The
        // diagnostic's value depends on that index, so we suppress it entirely until a solution is
        // loaded (`SolutionManager.getInstance() === null` is the canonical no-solution signal).
        // Loading the solution restores full coverage; the off-switch setting remains for those who
        // want it disabled even with a solution.
        if (SolutionManager.getInstance() === null) {
            logger.info('[#287] undeclared-variable diagnostic skipped — no solution loaded (cross-file globals unresolvable)');
            return [];
        }
        return applyCheckSeverity('undeclaredVariables', this.filterOmitted(await _validateUndeclaredVariablesAsync(tokens, document, symbolFinder), tokens, document)); // #543
    }
}
