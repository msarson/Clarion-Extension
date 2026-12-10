import { DocumentStructure } from './DocumentStructure';
import LoggerManager from './logger';
import { TokenType, Token } from './tokenizer/TokenTypes';
import { PatternMatcher } from './tokenizer/PatternMatcher';
import { StructureProcessor } from './tokenizer/StructureProcessor';
import { ProcedureParameterParser } from './tokenizer/ProcedureParameterParser';
import { DeclaredValueParser } from './tokenizer/DeclaredValueParser';
import type { SparsePlan } from './tokenizer/SparseLines';

const logger = LoggerManager.getLogger("Tokenizer");
logger.setLevel("error"); // Only show errors and PERF

// #353: per-token logging and per-regex-exec profiling in the tokenize hot loop
// cost real CPU even when suppressed — the template-literal arguments (including
// the full source line) are constructed BEFORE the logger's level check, and the
// pattern profiler paired performance.now() calls with Map updates around every
// exec. On the real 873KB/68k-token program file that overhead measured ~4.3s —
// which blocked the event loop wherever the first cross-file consumer (RVD
// receiver-type resolution) forced the parent tokenize. Everything per-token or
// per-exec is now gated behind this env flag; per-tokenize phase logs stay live.
const TOKENIZER_TRACE = process.env.CLARION_TOKENIZER_TRACE === '1';

/** #580 — the previous non-blank character before `index` is '(' or ',', or there is none. */
function opensOptionalParameter(line: string, index: number): boolean {
    let j = index - 1;
    while (j >= 0 && (line[j] === ' ' || line[j] === '\t')) j--;
    return j < 0 || line[j] === '(' || line[j] === ',';
}

/**
 * #580 — the next non-blank character after `index` is ',' or ')'; or, while a bracket is open,
 * '|' (continuation), '!' (comment) or the end of the line. A leading close on a continuation
 * line (a bracket opened on an earlier line) is always followed by ',' or ')'.
 */
function closesOptionalParameter(line: string, index: number, bracketOpen: boolean): boolean {
    let j = index + 1;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
    if (line[j] === ',' || line[j] === ')') return true;
    return bracketOpen && (j >= line.length || line[j] === '|' || line[j] === '!');
}

/**
 * #590 — structure keywords that can name the TYPE of a parameter. Exactly the declaration
 * structures the Variable pattern excludes: because it excludes them, a keyword that reaches
 * that pattern matches from its SECOND character (QUEUE -> "UEUE"), which is how the type of
 * `<REPORT R>` or `DoIt(a,QUEUE q)` lost its first letter. Executable structures (IF, LOOP,
 * CASE...) and the namespace-like MAP/MODULE are deliberately absent: they never name a type.
 */
const PARAMETER_TYPE_KEYWORDS = ['APPLICATION', 'INTERFACE', 'RECORD', 'REPORT', 'WINDOW', 'QUEUE', 'CLASS', 'GROUP', 'FILE', 'VIEW'];

/**
 * #980 — the word lists that are tried before StructureField and accept a word followed by a dot.
 * Such a word followed by `.` and a name is the receiver of a member access (`Box.Dims.Wide`,
 * `Name.Go()`): a label may be spelled like a control, an attribute or a property. A period
 * straight before a letter is never a terminator, so the word is never the keyword there.
 */
const RECEIVER_KEYWORD_TYPES = new Set<TokenType>([
    TokenType.WindowElement, TokenType.Attribute, TokenType.Property, TokenType.Keyword, TokenType.Directive,
]);
/** A member access after the word: optional spaces (as StructureField allows, #574), a dot, a name. */
const MEMBER_ACCESS_AFTER = /^[ \t]*\.[A-Za-z_]/;

/**
 * #590 — the structure keyword at `position` when it is naming a parameter's type, else null.
 *
 * A parameter type is introduced by ',' or '<' (`DoIt(a,QUEUE q)`, `<REPORT R>`). The caller emits
 * it as a Keyword, the same token #416 already produced for a keyword inside (...) or <...>; doing
 * it here rather than in the Structure branch keeps it independent of each structure pattern's own
 * trailing lookahead — WINDOW's requires '(' or ',' after the word, so `<WINDOW wnd>` (16 times in
 * the shipped builtins.clw) never reached that branch at all.
 *
 * Qualified names are NOT included: ':' and '.' are handled by the Structure branch, which lets
 * them fall through to the patterns that match the whole name.
 */
function parameterTypeKeywordAt(line: string, position: number): string | null {
    if (position === 0) return null;
    const prev = line[position - 1];
    if (prev !== ',' && prev !== '<') return null;
    for (const keyword of PARAMETER_TYPE_KEYWORDS) {
        if (line.length - position < keyword.length) continue;
        if (line.substr(position, keyword.length).toUpperCase() !== keyword) continue;
        const after = line[position + keyword.length];
        // A whole word: the next character cannot continue an identifier. `<QUEUEDItem q>` is a
        // name that merely starts with QUEUE, and `,FILES` is not FILE.
        if (after !== undefined && /[A-Za-z0-9_:.]/.test(after)) continue;

        if (prev === '<') {
            // An omittable parameter — `<REPORT R>` and the abbreviated `<QUEUE>` alike. A call
            // never writes an argument as `<Window>`, so no name is required here. The '<' must
            // actually open a parameter though: in `IF a<Window` it is a comparison (#580's rule).
            return opensOptionalParameter(line, position - 1) ? line.substr(position, keyword.length) : null;
        }

        // After ',' the two readings collide: `(...,VIEW V,...)` is a prototype's parameter type,
        // but `INIMgr.Fetch('Main',Window)` passes a structure as an ARGUMENT and must stay a
        // variable — it is a real reference that F12 and Find All References have to resolve.
        // Only a following parameter NAME tells them apart; no call writes two names side by side.
        let j = position + keyword.length;
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
        const startsName = j < line.length && /[A-Za-z_]/.test(line[j]);
        return startsName ? line.substr(position, keyword.length) : null;
    }
    return null;
}

/**
 * #579 — at `position`, optional whitespace then a name ending in an implicit-variable suffix
 * (# LONG, $ REAL, " STRING(32)). Returns the name's start and end, or null. A hand scan rather than
 * a regex: it runs at every position of every line, and `^\s*` over an aligned run of spaces would
 * backtrack. Several keyword patterns (END among them) start with \s* and match from the gap, so
 * the whitespace has to be looked through here.
 */
function implicitVariableAt(line: string, position: number): { start: number; end: number } | null {
    let i = position;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    const start = i;
    const first = line.charCodeAt(i);
    const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    if (!isLetter(first)) return null;
    i++;
    while (i < line.length) {
        const c = line.charCodeAt(i);
        if (isLetter(c) || (c >= 48 && c <= 57)) i++;
        else break;
    }
    const suffix = line[i];
    return suffix === '#' || suffix === '$' || suffix === '"' ? { start, end: i + 1 } : null;
}

// Re-export types for backward compatibility
export { TokenType, Token } from './tokenizer/TokenTypes';



export class ClarionTokenizer {
    private text: string;
    private tokens: Token[];
    private lines: string[];
    private tabSize: number;  // ✅ Store tabSize
    maxLabelWidth: number = 0;
    private _documentStructure: DocumentStructure | null = null;
    private skipStructureProcessing: boolean;
    /** #715 — whether the first line is read as inside a CODE section: the one piece of state
     *  tokenizing carries from line to line, so a span tokenized on its own starts as a full pass would. */
    private initialInCodeSection: boolean;
    
    // 🚀 PERF: Cache analyzed procedures to avoid re-scanning in incremental updates
    private static analyzedProcedures = new Map<string, Set<number>>();  // uri -> Set of procedure line numbers

    /**
     * #936 — with `sparse`, only the lines its plan keeps are tokenized (see tokenizer/SparseLines);
     * the others are passed over as blank lines are. The plan was made from this text.
     */
    constructor(text: string, tabSize: number = 2, skipStructureProcessing: boolean = false, initialInCodeSection: boolean = false,
        private readonly sparse?: SparsePlan) {  // ✅ Default to 2 if not provided
        this.text = text;
        this.tokens = [];
        this.lines = [];
        this.tabSize = tabSize;  // ✅ Store the provided or default value
        this.skipStructureProcessing = skipStructureProcessing;
        this.initialInCodeSection = initialInCodeSection;
        
        // 🚀 PERFORMANCE: Initialize compiled patterns once
        PatternMatcher.initializePatterns();
    }


    /**
     * Whether `line` puts the tokenizer inside a CODE section (true), outside one (false), or
     * leaves it as it was (undefined). Structures are declarations outside CODE and execution
     * structures inside it.
     */
    static codeSectionSetBy(line: string): boolean | undefined {
        // #333: CODE may carry a trailing ! comment (appgen emits e.g. `CODE   !STOP('Print')`)
        if (/^\s*code\s*(!.*)?$/i.test(line)) return true;
        // DATA/ROUTINE sections can have structures. The DATA header stands alone on its line,
        // like CODE: a statement starting with a variable called Data (`data = ''`) is code.
        if (/^\s*data\s*(!.*)?$/i.test(line)) return false;
        if (/^\s*ROUTINE\b/i.test(line)) return false;
        if (/(?<![:\w])(?:PROCEDURE|FUNCTION)\b/i.test(line)) {
            // Strip string literals and comments before checking — "function" inside a string
            // like Trace('...function pointers...') must not reset inCodeSection.
            // Use negative lookbehind to avoid matching qualified identifiers like token:function.
            const stripped = line.replace(/'([^']|'')*'/g, '').replace(/!.*$/, '');
            if (/(?<![:\w])(?:PROCEDURE|FUNCTION)\b/i.test(stripped)) return false; // declarations before CODE can have structures
        }
        return undefined;
    }

    /**
     * The terminator line of an OMIT/COMPILE block: the terminator text itself is not code.
     * Compiler-verified (Clarion 12): inside a MAP's MODULE, `COMPILE('END***',_WIDTH32_)` closed
     * by the line `END***` builds, so `END***` does not close the MODULE; and a block closed by
     * `END XYZ` with terminator 'XYZ' builds too, so the rest of the line is still read. Read as
     * code, `END***` matched EndStatement and closed the MODULE a line early — the MODULE's own
     * END then closed the MAP, and every declaration after it was misread.
     *
     * Returns `line` with the text of each open terminator it contains (outside string literals,
     * as OmitCompileDetector finds them) blanked to spaces, so columns are unchanged, and removes
     * those terminators from `open`.
     */
    /**
     * #415/#821 — the running '(' and optional-parameter '<' depth over line[0..pos), skipping
     * string literals and stopping at a comment. `*Min` is the lowest the run dipped: below zero
     * means a group opened on an earlier line closed on this one. `carriedParens` is the '(' depth
     * left open by the statement's earlier lines: a '<' leading the line opens an optional
     * parameter only inside a parameter list, else it is a comparison continuing an expression.
     */
    static bracketRuns(line: string, pos: number, carriedParens = 0): { parenRun: number; parenMin: number; brkRun: number; brkMin: number } {
        let parenRun = 0, parenMin = 0;
        let brkRun = 0, brkMin = 0;
        let inString = false;
        for (let i = 0; i < pos; i++) {
            const ch = line[i];
            if (inString) {
                if (ch === "'") {
                    if (line[i + 1] === "'") { i++; continue; } // escaped '' stays in string
                    inString = false;
                }
                continue;
            }
            if (ch === "'") { inString = true; continue; }
            if (ch === '!') break; // rest of the line is a comment
            if (ch === '(') parenRun++;
            else if (ch === ')') { parenRun--; if (parenRun < parenMin) parenMin = parenRun; }
            // #580 — '<' / '>' are also comparison operators (a<b, a > b, <>, <=, >=).
            // Only a '<' where a parameter can start opens an optional parameter, and
            // only a '>' where one can end closes it; otherwise a comparison left a
            // bracket "open" (or dipped below zero) and demoted every later structure
            // keyword on the line: `IF P<2 THEN x=1. ; IF P THEN c=2.`.
            else if (ch === '<') {
                if (opensOptionalParameter(line, i) && (carriedParens + parenRun > 0 || line.slice(0, i).trim() !== '')) brkRun++;
            }
            else if (ch === '>') {
                if (closesOptionalParameter(line, i, brkRun > 0)) { brkRun--; if (brkRun < brkMin) brkMin = brkRun; }
            }
        }
        return { parenRun, parenMin, brkRun, brkMin };
    }

    /** #771 — the line ends with the '|' continuation (outside a string, before any comment). */
    static endsWithContinuation(line: string): boolean {
        let inString = false;
        let last = '';
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (inString) {
                if (ch === "'") inString = false; // '' re-enters on the next character
                continue;
            }
            if (ch === "'") { inString = true; last = ch; continue; }
            if (ch === '!') break;
            if (ch !== ' ' && ch !== '\t' && ch !== '\r') last = ch; // #775: a CRLF line split on '\n' keeps its '\r'
        }
        return last === '|';
    }

    /**
     * #954 — a line of nothing but spaces or tabs. After a `|` continuation it ends the
     * statement (compiled on Clarion 10 and 12); a line holding only the `|` carries it on.
     * Tested on the raw line: one that is blank only once an OMIT/COMPILE terminator is taken
     * off it ends nothing.
     */
    static isBlankLine(line: string): boolean {
        return line.trim() === '';
    }

    static blankDirectiveTerminators(line: string, open: string[]): string {
        if (open.length === 0) return line;
        const withoutStrings = line.replace(/'([^']|'')*'/g, m => ' '.repeat(m.length));
        let result = line;
        for (let i = open.length - 1; i >= 0; i--) {
            const at = withoutStrings.indexOf(open[i]);
            if (at < 0) continue;
            result = result.slice(0, at) + ' '.repeat(open[i].length) + result.slice(at + open[i].length);
            open.splice(i, 1);
        }
        return result;
    }

    /** Adds the terminator of each OMIT/COMPILE directive on `line` (not in a comment) to `open`. */
    static collectDirectiveTerminators(line: string, open: string[]): void {
        if (!/\b(?:OMIT|COMPILE)\b/i.test(line)) return;
        const commentAt = line.replace(/'([^']|'')*'/g, m => ' '.repeat(m.length)).indexOf('!');
        const code = commentAt >= 0 ? line.slice(0, commentAt) : line;
        for (const m of code.matchAll(/\b(?:OMIT|COMPILE)\s*\(\s*'((?:[^']|'')+)'/gi)) {
            open.push(m[1].replace(/''/g, "'"));
        }
    }

    /**
     * #715 — whether a full pass is inside a CODE section when it reaches line `index`: set by the
     * nearest line above that sets it, else outside.
     */
    static codeSectionAt(index: number, lineAt: (i: number) => string): boolean {
        for (let i = index - 1; i >= 0; i--) {
            const sets = ClarionTokenizer.codeSectionSetBy(lineAt(i));
            if (sets !== undefined) return sets;
        }
        return false;
    }

    /** ✅ Public method to tokenize text */
    public tokenize(): Token[] {
        // 📊 METRICS: Start performance measurement
        const perfStart = performance.now();
        const charCount = this.text.length;
        
        try {
            logger.info("🔍 [DEBUG] Starting tokenization...");
            
            // Check if the text is XML
            if (this.text.trim().startsWith('<?xml') || this.text.trim().startsWith('<Project')) {
                logger.warn("⚠️ [DEBUG] Detected XML content, skipping tokenization");
                return [];
            }
            
            const splitStart = performance.now();
            this.lines = this.sparse ? this.sparse.lines : this.text.split(/\r?\n/);
            const splitTime = performance.now() - splitStart;
            logger.info(`🔍 [DEBUG] Split into ${this.lines.length} lines (${splitTime.toFixed(2)}ms)`);

            const tokenizeStart = performance.now();
            this.tokenizeLines(this.lines); // ✅ Step 1: Tokenize all lines
            const tokenizeTime = performance.now() - tokenizeStart;
            logger.info(`🔍 [DEBUG] Tokenized ${this.tokens.length} tokens (${tokenizeTime.toFixed(2)}ms)`);
            
            const structureStart = performance.now();
            if (!this.skipStructureProcessing) {
                this.processDocumentStructure(); // ✅ Step 2: Process relationships
            }
            const structureTime = performance.now() - structureStart;
            logger.info("🔍 [DEBUG] Document structure processed");
            
            const prefixStart = performance.now();
            if (!this.skipStructureProcessing) {
                StructureProcessor.processStructureFieldPrefixes(this.tokens, this.lines); // ✅ Step 2.5: Process structure field prefixes
            }
            const prefixTime = performance.now() - prefixStart;
            logger.info(`🔍 [DEBUG] Structure field prefixes processed (${prefixTime.toFixed(2)}ms)`);
            
            const routineVarsStart = performance.now();
            if (!this.skipStructureProcessing) {
                this.tokenizeRoutineVariables(); // ✅ Step 3: Tokenize routine DATA section variables
            }
            const routineVarsTime = performance.now() - routineVarsStart;
            logger.info(`🔍 [DEBUG] Routine variables tokenized (${routineVarsTime.toFixed(2)}ms)`);
            
            const procedureVarsStart = performance.now();
            if (!this.skipStructureProcessing) {
                this.tokenizeProcedureLocalVariables(); // ✅ Step 4: Tokenize procedure local variables
            }
            const procedureVarsTime = performance.now() - procedureVarsStart;
            logger.info(`🔍 [DEBUG] Procedure local variables tokenized (${procedureVarsTime.toFixed(2)}ms)`);

            const paramParseStart = performance.now();
            if (!this.skipStructureProcessing) {
                this.populateProcedureParameters(); // ✅ Step 5: Attach structured parameter lists to procedure tokens
            }
            const paramParseTime = performance.now() - paramParseStart;
            logger.info(`🔍 [DEBUG] Procedure parameters parsed (${paramParseTime.toFixed(2)}ms)`);

            const declValueStart = performance.now();
            if (!this.skipStructureProcessing) {
                this.populateDeclaredValues(); // ✅ Step 6: Attach dataType/dataValue to column-0 Label tokens
            }
            const declValueTime = performance.now() - declValueStart;
            logger.info(`🔍 [DEBUG] Declared values parsed (${declValueTime.toFixed(2)}ms)`);
            
            // 📊 METRICS: Calculate and log performance stats
            const totalTime = performance.now() - perfStart;
            const tokensPerMs = this.tokens.length / totalTime;
            const charsPerMs = charCount / totalTime;
            const linesPerMs = this.lines.length / totalTime;
            
            logger.perf('Tokenization complete', {
                'total_ms': totalTime.toFixed(2),
                'lines': this.lines.length,
                'lines_per_ms': linesPerMs.toFixed(1),
                'chars': charCount,
                'chars_per_ms': charsPerMs.toFixed(0),
                'tokens': this.tokens.length,
                'tokens_per_ms': tokensPerMs.toFixed(1),
                'split_ms': splitTime.toFixed(2),
                'split_pct': ((splitTime/totalTime)*100).toFixed(1) + '%',
                'tokenize_ms': tokenizeTime.toFixed(2),
                'tokenize_pct': ((tokenizeTime/totalTime)*100).toFixed(1) + '%',
                'structure_ms': structureTime.toFixed(2),
                'structure_pct': ((structureTime/totalTime)*100).toFixed(1) + '%',
                'prefix_ms': prefixTime.toFixed(2),
                'prefix_pct': ((prefixTime/totalTime)*100).toFixed(1) + '%',
                'routine_vars_ms': routineVarsTime.toFixed(2),
                'routine_vars_pct': ((routineVarsTime/totalTime)*100).toFixed(1) + '%',
                'procedure_vars_ms': procedureVarsTime.toFixed(2),
                'procedure_vars_pct': ((procedureVarsTime/totalTime)*100).toFixed(1) + '%'
            });
            
            return this.tokens;
        } catch (error) {
            const totalTime = performance.now() - perfStart;
            logger.error(`❌ [DEBUG] Error in tokenize after ${totalTime.toFixed(2)}ms: ${error instanceof Error ? error.message : String(error)}`);
            return [];
        }
    }

    /** ✅ Step 1: Tokenize all lines */
    private tokenizeLines(lines: string[]): void {
        const patterns = PatternMatcher.getCompiledPatterns();
        const structurePatterns = PatternMatcher.getStructurePatterns();
        const types = PatternMatcher.getOrderedTypes();
        
        // 🔬 PROFILING: Track time spent per pattern type
        const patternTiming = new Map<TokenType, number>();
        const patternMatches = new Map<TokenType, number>();
        const patternTests = new Map<TokenType, number>();
        
        for (const type of types) {
            patternTiming.set(type, 0);
            patternMatches.set(type, 0);
            patternTests.set(type, 0);
        }
        
        // 🚀 PERF: Track CODE context to skip Structure patterns in execution sections
        let inCodeSection = this.initialInCodeSection;
        let tokensOnCurrentLine = 0;
        // Terminators of the OMIT/COMPILE blocks opened so far and not yet closed.
        const openTerminators: string[] = [];
        // #771: the previous line ended with '|', so this line continues its statement.
        let previousLineContinues = false;
        // #940: the last line with code opened with a dot and was no member of the line above it.
        let dotLineWithoutReceiver = false;
        // #940: the last line with code ends in the continuation, and each line holding only the
        // continuation since then hangs directly under a line that continues.
        let codeContinuesToHere = false;
        // #821: open '(' / '<' depth at the end of the statement's lines so far.
        let openParensCarried = 0;
        let openBracketsCarried = 0;

        // #936: the lines a sparse read passes over. None of them sets the state above.
        const keep = this.sparse?.keep;

        for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
            if (keep !== undefined && keep[lineNumber] === 0) continue;
            const line = ClarionTokenizer.blankDirectiveTerminators(lines[lineNumber], openTerminators);
            ClarionTokenizer.collectDirectiveTerminators(lines[lineNumber], openTerminators);
            if (line.trim() === "") {
                // #954: a blank line ends a continued statement (and the groups it left open).
                if (ClarionTokenizer.isBlankLine(lines[lineNumber])) previousLineContinues = false;
                continue;
            }
            const continuesStatement = previousLineContinues;
            previousLineContinues = ClarionTokenizer.endsWithContinuation(line);
            // #821: '(' and '<' groups left open by the earlier lines of this statement.
            const carriedParens = continuesStatement ? openParensCarried : 0;
            const carriedBrackets = continuesStatement ? openBracketsCarried : 0;
            if (previousLineContinues) {
                const r = ClarionTokenizer.bracketRuns(line, line.length, carriedParens);
                openParensCarried = Math.max(0, carriedParens + r.parenRun);
                openBracketsCarried = Math.max(0, carriedBrackets + r.brkRun);
            } else {
                openParensCarried = 0;
                openBracketsCarried = 0;
            }

            let position = 0;
            tokensOnCurrentLine = 0; // Reset for new line
            const firstTokenOfLine = this.tokens.length; // #940
            
            // 🚀 PERFORMANCE: Only expand tabs if line contains tabs
            let column = 0;
            if (line.includes('\t')) {
                const expandedLine = StructureProcessor.expandTabs(line, this.tabSize);
                column = expandedLine.match(/^(\s*)/)?.[0].length || 0;
            } else {
                column = line.match(/^(\s*)/)?.[0].length || 0;
            }
            
            // 🚀 PERF: Check if this line enters CODE section (structures are declarations, not execution)
            const sets = ClarionTokenizer.codeSectionSetBy(line);
            if (sets !== undefined) inCodeSection = sets;

            // #579 — most lines hold no implicit-variable suffix at all; skip the per-position check there.
            const lineMayHoldImplicit = line.includes('#') || line.includes('$') || line.includes('"');

            while (position < line.length) {
                const substring = line.slice(position);
                let matched = false;

                // #579 — a name immediately followed by an implicit-variable suffix (# LONG, $ REAL,
                // " STRING) is that variable, whatever the name: END#, IF#, LOOP#, RETURN#, Msg"
                // all compile. Every keyword, structure, directive and attribute pattern matches
                // at the word boundary BEFORE the suffix, so ImplicitVariable (late in the order)
                // never got the chance: END# closed the enclosing LOOP. Column 0 stays with the
                // Label pattern, and a name continuing a qualifier (Pre:Name#, Obj.Name#) is left
                // to the prefix/field patterns; a picture's letters (@K###K) are the picture's.
                const implicit = lineMayHoldImplicit ? implicitVariableAt(line, position) : null;
                if (implicit && implicit.start > 0) {
                    const prev = line[implicit.start - 1];
                    if (prev !== ':' && prev !== '.' && prev !== '@' && !/\w/.test(prev)) {
                        this.tokens.push({ type: TokenType.ImplicitVariable, value: line.slice(implicit.start, implicit.end), line: lineNumber, start: implicit.start, maxLabelLength: 0 });
                        column += implicit.end - position;
                        position = implicit.end;
                        tokensOnCurrentLine++;
                        continue;
                    }
                }

                // #590 — a structure keyword directly after ',' or '<' is the TYPE of a parameter,
                // not a structure opener and not a variable. Emitted here, before the pattern loop,
                // it keeps its first character; left to the patterns it reached the Variable
                // pattern, which excludes structure keywords and so matched from the second one.
                // The ',' / '<' test is inline: this runs at every position of every line, and a
                // call per position measured ~4% of tokenize time across the corpus (#581 territory).
                const beforeToken = position > 0 ? line[position - 1] : '';
                const parameterType = (beforeToken === ',' || beforeToken === '<')
                    ? parameterTypeKeywordAt(line, position)
                    : null;
                if (parameterType) {
                    this.tokens.push({ type: TokenType.Keyword, value: parameterType, line: lineNumber, start: position, maxLabelLength: 0 });
                    position += parameterType.length;
                    column += parameterType.length;
                    tokensOnCurrentLine++;
                    continue;
                }

                // 🚀 PERFORMANCE: Character-class filtering - classify once, test only relevant patterns
                const firstChar = substring[0];
                const charClass = PatternMatcher.getCharClass(firstChar);
                const relevantTypes = PatternMatcher.getPatternsByCharClass().get(charClass) || types;

                // ✅ Check if current position is inside parentheses (...) or optional parameters <...>
                // Structure keywords inside these contexts are parameter types, not structure declarations.
                //
                // #415: robust to two things the naive per-line counter got wrong:
                //   (a) parens/brackets INSIDE string literals (e.g. a LIST's FORMAT('48R(2)...')
                //       picture string) — skip quoted text ('' escapes a quote); and
                //   (b) a group opened on a PREVIOUS continuation line. A leading unmatched ')'/'>'
                //       (the running depth dipping below 0) means the group was opened earlier in the
                //       logical (continued) line, so the effective depth is offset by that minimum.
                //       Without this, a multi-line FORMAT(...) closing with `...'),FROM(QUEUE)` read
                //       QUEUE as top-level and misclassified it as an (unterminated) structure opener.
                const isInsideParamsOrTemplate = (pos: number): boolean => {
                    const r = ClarionTokenizer.bracketRuns(line, pos, carriedParens);
                    // #821 — a group opened on an earlier line of this continued statement
                    // (`PROCEDURE(LONG a, |` then `LONG option, |`) is still open here.
                    if (carriedParens + r.parenRun > 0 || carriedBrackets + r.brkRun > 0) return true;
                    const parenDepth = r.parenRun - Math.min(0, r.parenMin);
                    const brkDepth = r.brkRun - Math.min(0, r.brkMin);
                    return parenDepth > 0 || brkDepth > 0;
                };

                // Test only patterns relevant to this character class
                for (const tokenType of relevantTypes) {
                    // ✅ Special handling for Structure - test each pattern individually to preserve negative lookbehinds
                    if (tokenType === TokenType.Structure) {
                        // 🚀 PERF: Early exit guards for Structure patterns
                        // Distinguish between declaration structures and execution structures
                        const upperSubstring = substring.toUpperCase();
                        
                        // Check what kind of structure this might be
                        const isExecutionStructure = 
                            upperSubstring.startsWith('IF') ||
                            upperSubstring.startsWith('LOOP') ||
                            upperSubstring.startsWith('CASE') ||
                            upperSubstring.startsWith('ACCEPT') ||
                            upperSubstring.startsWith('EXECUTE') ||
                            upperSubstring.startsWith('BEGIN');
                        
                        const isDeclarationStructure =
                            upperSubstring.startsWith('APPLICATION') ||
                            upperSubstring.startsWith('FILE') ||
                            upperSubstring.startsWith('QUEUE') ||
                            upperSubstring.startsWith('GROUP') ||
                            upperSubstring.startsWith('RECORD') ||
                            upperSubstring.startsWith('CLASS') ||
                            upperSubstring.startsWith('INTERFACE') ||
                            upperSubstring.startsWith('WINDOW') ||
                            upperSubstring.startsWith('REPORT') ||
                            upperSubstring.startsWith('MODULE') ||
                            upperSubstring.startsWith('MAP') ||
                            upperSubstring.startsWith('VIEW') ||
                            upperSubstring.startsWith('JOIN') ||   // #504: VIEW's nested JOIN ... END
                            upperSubstring.startsWith('SHEET') ||
                            upperSubstring.startsWith('TAB') ||
                            upperSubstring.startsWith('OPTION') ||
                            upperSubstring.startsWith('MENU') ||
                            upperSubstring.startsWith('MENUBAR') ||
                            upperSubstring.startsWith('TOOLBAR') ||
                            upperSubstring.startsWith('ITEMIZE') ||
                            upperSubstring.startsWith('DETAIL') ||
                            upperSubstring.startsWith('HEADER') ||
                            upperSubstring.startsWith('FOOTER') ||
                            upperSubstring.startsWith('FORM') ||
                            upperSubstring.startsWith('OLE');
                        
                        // Skip DECLARATION structures in CODE section (they're not valid there)
                        // But ALLOW execution structures (IF/LOOP/CASE) - they're needed for control flow
                        if (inCodeSection && isDeclarationStructure) {
                            continue;
                        }
                        
                        // Skip EXECUTION structures before CODE section (they're not valid there)
                        if (!inCodeSection && isExecutionStructure) {
                            continue;
                        }
                        
                        // Note: Removed tokensOnCurrentLine check - declaration structures CAN be indented
                        // Removed column check - structures can appear at any indentation level (except labels which must be at column 0)
                        
                        // 🚀 PERF: Check if this looks like a structure keyword
                        const hasStructureKeyword = isExecutionStructure || isDeclarationStructure;
                        
                        if (!hasStructureKeyword) {
                            // No structure keyword found at start, skip all structure pattern tests
                            continue;
                        }
                        
                        // Test each structure pattern individually
                        for (const [structName, structPattern] of Object.entries(structurePatterns)) {
                            const testStart = TOKENIZER_TRACE ? performance.now() : 0;
                            const match = structPattern.exec(substring);
                            if (TOKENIZER_TRACE) {
                                patternTiming.set(tokenType, (patternTiming.get(tokenType) || 0) + (performance.now() - testStart));
                                patternTests.set(tokenType, (patternTests.get(tokenType) || 0) + 1);
                            }

                            if (match && match.index === 0) {
                                // #980 — a structure word followed by `.Name` is a receiver, never an opener.
                                if (MEMBER_ACCESS_AFTER.test(line.slice(position + match[0].length))) {
                                    continue; // Try next structure pattern
                                }
                                // ✅ FIX: structures that declare a NAMED INSTANCE (FILE/QUEUE/GROUP/RECORD/
                                // CLASS/INTERFACE/WINDOW/REPORT/APPLICATION) always require a preceding label
                                // — "Label STRUCTURETYPE,attrs". These keywords are NOT reserved words in
                                // Clarion; they're fully legal variable/label names (e.g. "Report &STRING"
                                // declares a reference-to-STRING variable named Report). A Clarion label must
                                // start at column 0 (confirmed directly against the compiler: indenting a
                                // label desyncs the parser and produces unrelated errors on the following
                                // tokens) — so if this match is at column 0, it can only be the label itself,
                                // never a structure type in second position (which always has a label before
                                // it). Let it fall through to Label/Variable instead of misclassifying it as
                                // an (unterminated) structure declaration.
                                // Deliberately narrow — do NOT extend this to isDeclarationStructure's full
                                // list. MAP, MODULE, ITEMIZE, JOIN, HEADER/FOOTER/FORM/DETAIL, and
                                // MENU/MENUBAR/TOOLBAR/SHEET/TAB/OPTION are namespace-like or nested-body
                                // constructs that are legitimately written BARE, with no preceding label
                                // (e.g. "MAP ... MODULE('') ... END ... END"). Gating on the full list here
                                // caused a confirmed regression in the analogous fix in ClarionAssistant's
                                // own per-slot structure-balance heuristic (ModernEmbeditorDiagnostics.cs) —
                                // MAP/MODULE stopped being tracked as openers, desyncing END matching.
                                // Execution structures (IF/LOOP/CASE/...) were never gated — they
                                // legitimately have no preceding label either.
                                const requiresLabel =
                                    structName === 'FILE' || structName === 'QUEUE' || structName === 'GROUP' ||
                                    structName === 'RECORD' || structName === 'CLASS' || structName === 'INTERFACE' ||
                                    structName === 'WINDOW' || structName === 'REPORT' || structName === 'APPLICATION' ||
                                    structName === 'VIEW';
                                if (requiresLabel && position === 0) {
                                    if (TOKENIZER_TRACE) logger.debug(`⏭️ Skipping structure keyword '${structName}' (${match[0]}) at column 0 - a Clarion label always starts at column 0, so this word is being used as a label`);
                                    continue; // Try next structure pattern
                                }

                                // #771: MODULE opens a structure only as the first word of a statement.
                                // At the start of a continuation line it is an attribute of the statement
                                // being continued (a CLASS's MODULE('file.clw')).
                                if (structName === 'MODULE' && continuesStatement && tokensOnCurrentLine === 0) {
                                    continue; // Try next structure pattern
                                }

                                // ✅ CRITICAL FIX: Check if structure keyword is inside optional parameters or qualified identifiers or parameter lists
                                // This prevents matching keywords that are:
                                // - Part of qualified identifiers like nts:case or obj.case (preceded by : or .)
                                // - Inside optional parameters like <report pReport> (inside unclosed <...>)
                                // - Inside parameter lists like PROCEDURE(...,REPORT,...) (inside unclosed (...))
                                // ':' and '.' introduce a QUALIFIED NAME (nts:case, obj.case); falling
                                // through is right for those, because the StructurePrefix/StructureField
                                // patterns match the whole name and nothing is lost. ',' and '<'
                                // introduce a parameter TYPE and are handled before this loop (#590).
                                if (position > 0) {
                                    const prevChar = line[position - 1];
                                    if (prevChar === ':' || prevChar === '.' || prevChar === ',' || prevChar === '<') {
                                        if (TOKENIZER_TRACE) logger.debug(`⏭️ Skipping structure keyword '${structName}' (${match[0]}) at position ${position} - preceded by '${prevChar}'`);
                                        continue; // Try next structure pattern
                                    }
                                }

                                // ✅ FIX: Check if followed by colon (prefix notation like Queue:FileDrop)
                                // If the structure keyword is immediately followed by ':', it's a prefix, not a structure
                                const endPosition = position + match[0].length;
                                if (endPosition < line.length && line[endPosition] === ':') {
                                    if (TOKENIZER_TRACE) logger.debug(`⏭️ Skipping structure keyword '${structName}' (${match[0]}) at position ${position} - followed by ':' (prefix notation)`);
                                    continue; // Try next structure pattern
                                }

                                // Check if inside parentheses or optional parameters
                                if (isInsideParamsOrTemplate(position)) {
                                    if (TOKENIZER_TRACE) logger.debug(`⏭️ Skipping structure keyword '${structName}' (${match[0]}) at position ${position} - inside parameters or optional params`);
                                    // #416: this is a structure keyword used as an attribute argument /
                                    // parameter type (e.g. FROM(QUEUE), PROCEDURE(FILE,KEY)), NOT a
                                    // structure opener. Emit it as a KEYWORD reference token and advance —
                                    // otherwise it falls through to the Variable pattern, which EXCLUDES
                                    // structure keywords, and the leading character is dropped
                                    // (QUEUE -> "UEUE"). Keyword (not Variable) is deliberate: the
                                    // document-symbol/structure builders ignore keywords, so a keyword-named
                                    // parameter type does not become a spurious outline declaration.
                                    const refValue = match[0].trimStart();
                                    const refLead = match[0].length - refValue.length;
                                    this.tokens.push({
                                        type: TokenType.Keyword,
                                        value: refValue,
                                        line: lineNumber,
                                        start: position + refLead,
                                        maxLabelLength: 0
                                    });
                                    position += match[0].length;
                                    column += match[0].length;
                                    matched = true;
                                    tokensOnCurrentLine++;
                                    break; // stop testing other structure patterns
                                }
                                
                                if (TOKENIZER_TRACE) patternMatches.set(tokenType, (patternMatches.get(tokenType) || 0) + 1);

                                // ✅ Trim leading whitespace from token value (some patterns like FILE, QUEUE, VIEW include \s)
                                const tokenValue = match[0].trimStart();
                                
                                // Calculate actual start position accounting for leading whitespace in match
                                const leadingWhitespace = match[0].length - tokenValue.length;
                                
                                // Create token for this structure
                                const newToken: Token = {
                                    type: TokenType.Structure,
                                    value: tokenValue,
                                    line: lineNumber,
                                    start: position + leadingWhitespace,
                                    maxLabelLength: 0
                                };
                                
                                this.tokens.push(newToken);
                                position += match[0].length;
                                column += match[0].length;
                                matched = true;
                                tokensOnCurrentLine++; // 🚀 PERF: Track tokens on line
                                
                                if (TOKENIZER_TRACE) logger.info(`✅ Matched Structure '${structName}': ${tokenValue} at line ${lineNumber}`);
                                break; // Found a match, stop testing other structure patterns
                            }
                        }
                        
                        if (matched) break; // Already found a structure match, skip other token types
                        continue; // No structure match found, but skip the normal pattern.get() logic below and try next token type
                    }
                    
                    const pattern = patterns.get(tokenType);
                    if (!pattern) continue;

                    if (tokenType === TokenType.Label && column !== 0) continue; // ✅ Labels must be in column 0
                    
                    // 🚀 PERF: Context-based guards for low-hit patterns
                    if (tokenType === TokenType.LineContinuation) {
                        // Only test at end of line or after & character
                        if (position < line.length - 2 && firstChar !== '&' && firstChar !== '|') {
                            continue; // Skip expensive regex if not near end or continuation character
                        }
                    }
                    
                    if (tokenType === TokenType.ImplicitVariable) {
                        // Only test if we've seen a potential suffix character recently
                        const hasSuffix = substring.includes('$') || substring.includes('#') || substring.includes('"');
                        if (!hasSuffix) {
                            continue; // No implicit type suffix visible, skip test
                        }
                    }
                    
                    if (tokenType === TokenType.Class) {
                        // Only test if dot follows (Class pattern matches identifier before .)
                        const dotPos = substring.indexOf('.');
                        if (dotPos === -1 || dotPos > 50) {
                            continue; // No dot nearby, skip expensive test
                        }
                    }

                    // In executable code `&` is string concatenation (or `&=`), never a reference
                    // declaration: `'Rows: ' & Num` became one `& Num` token, which hid the use of
                    // Num and split `& Grp.Field`. Skipped here, the `&` is stepped over as before a
                    // string literal and the name tokenizes normally. Declarations are not in a CODE
                    // section, and a procedure header line resets it, so `&LONG pX` stays a reference.
                    if (tokenType === TokenType.ReferenceVariable && inCodeSection) continue;

                    // 🔬 PROFILING: Time each pattern test (only when tracing — #353)
                    const testStart = TOKENIZER_TRACE ? performance.now() : 0;
                    let match = pattern.exec(substring);
                    if (TOKENIZER_TRACE) {
                        patternTiming.set(tokenType, patternTiming.get(tokenType)! + (performance.now() - testStart));
                        patternTests.set(tokenType, patternTests.get(tokenType)! + 1);
                    }

                    if (match && match.index === 0) {
                        // ✅ CRITICAL FIX: For Keyword tokens, check if preceded by : or . in original line
                        // This prevents matching keywords that are part of qualified identifiers like nts:case or obj.case
                        // #834: CODE/DATA too - `Class.Iface.Data PROCEDURE` names a method called Data
                        if ((tokenType === TokenType.Keyword || tokenType === TokenType.ExecutionMarker) && position > 0) {
                            const prevChar = line[position - 1];
                            if (prevChar === ':' || prevChar === '.') {
                                // Skip this match - it's part of a qualified identifier
                                if (TOKENIZER_TRACE) logger.debug(`⏭️ Skipping keyword '${match[0]}' at position ${position} - preceded by '${prevChar}'`);
                                continue;
                            }
                        }
                        // #980 — a receiver spelled like a keyword: leave it to StructureField.
                        if (RECEIVER_KEYWORD_TYPES.has(tokenType) &&
                            MEMBER_ACCESS_AFTER.test(line.slice(position + match[0].length))) {
                            continue;
                        }
                        // #584 — the same for the END word of the END-statement pattern: `Pre:End`
                        // and `Obj.End` are qualified names, not terminators (`ACCESS_TOKEN:END = …`
                        // closed the enclosing LOOP). A period terminator is not a word and is unaffected.
                        if (tokenType === TokenType.EndStatement) {
                            const word = match[0].trimStart();
                            const wordStart = position + (match[0].length - word.length);
                            const prevChar = wordStart > 0 ? line[wordStart - 1] : '';
                            if (/^end$/i.test(word) && (prevChar === ':' || prevChar === '.')) {
                                continue;
                            }
                        }

                        if (TOKENIZER_TRACE) patternMatches.set(tokenType, patternMatches.get(tokenType)! + 1);
                        
                        // ✅ Structure tokens are handled above in special block
                        let newTokenType = tokenType;
                        
                        // Calculate actual start position accounting for leading whitespace in match
                        const trimmedValue = match[0].trim();
                        const leadingWhitespace = match[0].length - trimmedValue.length;
                        
                        let newToken: Token = {
                            type: newTokenType,
                            value: trimmedValue,
                            line: lineNumber,
                            start: position + leadingWhitespace,
                            maxLabelLength: 0
                        };
                        
                        // ✅ Special handling for structure field references
                        if (tokenType === TokenType.StructureField) {
                            // Extract structure and field parts from dot notation (e.g., Invoice.Customer or Queue:Browse:1.ViewPosition)
                            const dotIndex = match[0].lastIndexOf('.');
                            if (TOKENIZER_TRACE && dotIndex > 0) {
                                const structurePart = match[0].substring(0, dotIndex);
                                const fieldPart = match[0].substring(dotIndex + 1);
                                logger.info(`🔍 Detected structure field reference: ${structurePart}.${fieldPart}`);
                            }
                        } else if (tokenType === TokenType.StructurePrefix) {
                            // Extract prefix and field parts from prefix notation (e.g., INV:Customer)
                            // For complex cases like Queue:Browse:1:Field, we need to find the last colon
                            const colonIndex = match[0].lastIndexOf(':');
                            if (TOKENIZER_TRACE && colonIndex > 0) {
                                const prefixPart = match[0].substring(0, colonIndex);
                                const fieldPart = match[0].substring(colonIndex + 1);
                                logger.info(`🔍 Detected structure prefix reference: ${prefixPart}:${fieldPart}`);
                            }
                        }
                        
                        this.tokens.push(newToken);
                        // 🌈 Special handling for COLOR(...) and (#776) FILL(...): each colour argument
                        // becomes a ColorValue token at its own column, for the editor's swatches.
                        const colorKeyword = match[0].trim().toUpperCase();
                        if ((tokenType === TokenType.Function && colorKeyword === "COLOR") ||
                            (tokenType === TokenType.Attribute && colorKeyword === "FILL")) {
                            // The '(' must follow the keyword: a bare FILL takes no colour.
                            const afterKeyword = newToken.start + trimmedValue.length;
                            const parenStart = /^\s*\(/.test(line.substring(afterKeyword)) ? line.indexOf("(", afterKeyword) : -1;
                            if (parenStart > -1) {
                                const rawParams: string[] = [];
                                let parenDepth = 1;
                                let paramStart = parenStart + 1;
                                for (let currentPos = parenStart + 1; currentPos < line.length && parenDepth > 0; currentPos++) {
                                    const char = line[currentPos];
                                    if (char === "(") parenDepth++;
                                    else if (char === ")") parenDepth--;
                                    if ((char === "," && parenDepth === 1) || parenDepth === 0) {
                                        const raw = line.substring(paramStart, currentPos);
                                        const param = raw.trim();
                                        if (param) {
                                            rawParams.push(param);
                                            const isEquate = /^COLOR:[A-Za-z0-9]+$/i.test(param);
                                            const isRGBHex = /^(-)?([0-9A-F]+)H$/i.test(param);
                                            if (isEquate || isRGBHex) {
                                                const paramColumn = paramStart + raw.indexOf(param);
                                                this.tokens.push({
                                                    type: TokenType.ColorValue,
                                                    value: param,
                                                    line: lineNumber,
                                                    start: paramColumn,
                                                    maxLabelLength: 0
                                                });
                                                if (TOKENIZER_TRACE) logger.info(`🌈 ${colorKeyword} param tokenized: ${param} ${paramColumn}`);
                                            }
                                        }
                                        paramStart = currentPos + 1;
                                    }
                                }

                                // Store as custom metadata
                                newToken.colorParams = rawParams;
                                if (TOKENIZER_TRACE) logger.info(`🎨 Parsed ${colorKeyword} params at line ${lineNumber}: ${rawParams.join(", ")}`);
                            }
                        }
                        else if (TOKENIZER_TRACE && match[0].toUpperCase() === "COLOR") {
                            logger.info(`🌈 COLOR name detected at line ${lineNumber} ${tokenType}`);
                        }

                        if (TOKENIZER_TRACE) {
                            logger.info(`Detected: Token Type: ${newToken.type} Token Value: '${newToken.value}' at Line ${newToken.line}, Column ${newToken.start}`);
                            logger.info(`Line: ${line}`);
                        }

                        position += match[0].length;
                        column += match[0].length;
                        matched = true;
                        tokensOnCurrentLine++; // 🚀 PERF: Track tokens on line
                        break;


                    }
                }

                if (!matched) {
                    // #274 — in a CODE/execution section, a reserved structure keyword can appear
                    // as a VALUE: a WINDOW whose label is literally `Window`, passed by name
                    // (`INIMgr.Fetch('Main', Window)`), or any structure keyword used as an
                    // argument (`Foo(WINDOW)`). The Structure pattern is correctly rejected in
                    // expression context, but no identifier pattern accepts a reserved word at its
                    // start, so the old single-char advance dropped the leading character
                    // (`Window`→`indow`) — which then classified as an unresolvable variable and
                    // broke call-site argument typing / hover-F12 overload resolution. Consume the
                    // WHOLE identifier as a Variable instead.
                    //
                    // Outside a CODE section the whole identifier is taken only straight after a
                    // member dot (#996): there it is a member name, as in the header
                    // `Bag.Queue PROCEDURE`. Anywhere else in a declaration section the same word is
                    // a parameter TYPE (`GET PROCEDURE(FILE,KEY)`) that the outline and structure
                    // passes expect absent, so the single-character advance stays there (signatures
                    // are read from the raw line text, so overload resolution is unaffected).
                    const afterDot = position > 0 && line[position - 1] === '.';
                    const identMatch = inCodeSection || afterDot ? /^[A-Za-z_]\w*/.exec(line.slice(position)) : null;
                    if (identMatch) {
                        this.tokens.push({
                            type: TokenType.Variable,
                            value: identMatch[0],
                            line: lineNumber,
                            start: position,
                            maxLabelLength: 0
                        });
                        position += identMatch[0].length;
                        column += identMatch[0].length;
                        tokensOnCurrentLine++;
                    } else {
                        position++;
                        column++;
                    }
                }
            }

            // #940 — `SELF |` / `.Total`: a continuation line that starts with a dot directly before
            // a name is a member of what the line above ends with. No token stands for that
            // dot, so the name's token carries the fact. The line directly above must end in the
            // continuation: an empty line in between ends the statement for the compiler.
            // A line above that opens with a dot itself (`.Inner |`) must be such a member too,
            // or neither has a receiver.
            let dot = 0;
            while (dot < line.length && (line[dot] === ' ' || line[dot] === '\t')) dot++;
            const opensWithDot = line[dot] === '.';
            const directlyContinued = continuesStatement && lineNumber > 0 && ClarionTokenizer.endsWithContinuation(lines[lineNumber - 1]);
            let marked = false;
            if (opensWithDot && !dotLineWithoutReceiver && directlyContinued && codeContinuesToHere) {
                for (let t = firstTokenOfLine; t < this.tokens.length; t++) {
                    const first = this.tokens[t];
                    if (first.start !== dot + 1) continue;
                    if (/^[A-Za-z_]/.test(first.value)) marked = first.afterContinuedDot = true;
                    break;
                }
            }
            // A line holding only the continuation (and perhaps a comment) carries the line above
            // it on to the next, when it hangs directly under a line that continues: under a
            // finished statement, or after an empty line, nothing is continued through it.
            let sawBar = false;
            let sawCode = false;
            for (let t = firstTokenOfLine; t < this.tokens.length && !sawCode; t++) {
                const type = this.tokens[t].type;
                if (type === TokenType.LineContinuation) sawBar = true;
                else if (type !== TokenType.Comment) sawCode = true;
            }
            if (sawBar && !sawCode) {
                if (!directlyContinued) codeContinuesToHere = false;
            } else {
                dotLineWithoutReceiver = opensWithDot && !marked;
                codeContinuesToHere = previousLineContinues; // this line ends in the continuation
            }
        }

        // 🔬 PROFILING: Report pattern timing statistics (counters only populate under the trace flag — #353)
        if (!TOKENIZER_TRACE) return;
        logger.info('🔬 [PROFILING] Pattern performance analysis:');

        // Sort by time spent (descending)
        const sortedByTime = Array.from(patternTiming.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10); // Top 10 slowest
        
        const totalPatternTime = Array.from(patternTiming.values()).reduce((sum, time) => sum + time, 0);
        
        for (const [type, time] of sortedByTime) {
            const tests = patternTests.get(type) || 0;
            const matches = patternMatches.get(type) || 0;
            const avgTime = tests > 0 ? time / tests : 0;
            const hitRate = tests > 0 ? (matches / tests) * 100 : 0;
            const pct = totalPatternTime > 0 ? (time / totalPatternTime) * 100 : 0;
            
            logger.perf(`Pattern: ${TokenType[type]}`, {
                'total_ms': time.toFixed(2),
                'pct': pct.toFixed(1) + '%',
                'tests': tests,
                'matches': matches,
                'hit_rate': hitRate.toFixed(1) + '%',
                'avg_us': (avgTime * 1000).toFixed(2)
            });
        }
        
        logger.perf('Pattern summary', {
            'total_pattern_ms': totalPatternTime.toFixed(2),
            'total_tests': Array.from(patternTests.values()).reduce((sum, n) => sum + n, 0),
            'total_matches': Array.from(patternMatches.values()).reduce((sum, n) => sum + n, 0)
        });
    }



    private processDocumentStructure(): void {
        // ✅ First Pass: Identify Labels & Compute Max Label Length

        // ✅ Second Pass: Process Token Relationships
        // ✅ Create a DocumentStructure instance and process the tokens
        const documentStructure = new DocumentStructure(this.tokens, this.lines, this.sparse?.codeLines);
        documentStructure.process();
        this._documentStructure = documentStructure;
    }

    /** Returns the DocumentStructure built during tokenize(). Callers should use this
     *  instead of creating a new DocumentStructure and calling process() again, which
     *  would mutate tokens a second time and corrupt subType assignments. */
    public getDocumentStructure(): DocumentStructure | null {
        return this._documentStructure;
    }

    /** ✅ Tokenize variables in routine DATA sections */
    private tokenizeRoutineVariables(): void {
        // Find all routines with DATA sections
        const routines = this.tokens.filter(t => 
            t.subType === TokenType.Routine && t.hasLocalData
        );

        for (const routine of routines) {
            let inDataSection = false;
            const routineEnd = routine.finishesAt || this.lines.length - 1;
            
            // Search from routine start to routine end
            for (let lineNum = routine.line; lineNum <= routineEnd; lineNum++) {
                const line = this.lines[lineNum];
                if (!line) continue;
                
                // Check for DATA keyword (#333: tolerate trailing ! comment)
                if (line.match(/^\s*data\s*(!.*)?$/i)) {
                    inDataSection = true;
                    continue;
                }

                // Check for CODE keyword (ends DATA section)
                if (line.match(/^\s*code\s*(!.*)?$/i)) {
                    inDataSection = false;
                    break;
                }
                
                // If in DATA section, tokenize variable declarations
                if (inDataSection) {
                    // Match variable declarations: varName   type or varName type(size)
                    // Variables in routines start at column 0 (after any leading whitespace is removed)
                    // Updated to handle types with parameters like CSTRING(1024), STRING(255), etc.
                    const varMatch = line.match(/^([A-Za-z_][A-Za-z0-9_:]*)\s+(&?[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?)/i);
                    if (varMatch) {
                        const varName = varMatch[1];
                        const isReference = varMatch[2].startsWith('&');

                        // #267 — mark the EXISTING col-0 Label in place. The main tokenize
                        // pass already produced this token; splicing a second one here put a
                        // phantom duplicate in the raw array (never processed by
                        // DocumentStructure, so its metadata diverged from the original).
                        // Only fill an empty subType — DocumentStructure's assignments win.
                        const existing = this.tokens.find(t =>
                            t.line === lineNum && t.start === 0 &&
                            t.type === TokenType.Label &&
                            t.value.toLowerCase() === varName.toLowerCase());
                        if (existing && existing.subType === undefined) {
                            existing.subType = isReference ? TokenType.ReferenceVariable : TokenType.Variable;
                        }
                    }
                }
            }
        }
    }

    /**
     * Walks every procedure-style token (the 5 subtypes set by DocumentStructure)
     * and attaches a structured `parameters` array parsed from its declaration
     * line. Reconstructs multi-line declarations by following Clarion's `|`
     * line-continuation runs from the procedure's source line forward.
     *
     * This pass runs after DocumentStructure.process() so subType assignments
     * are final.
     */
    private populateProcedureParameters(): void {
        const procedureSubtypes = new Set<TokenType>([
            TokenType.GlobalProcedure,
            TokenType.MethodImplementation,
            TokenType.MapProcedure,
            TokenType.MethodDeclaration,
            TokenType.InterfaceMethod,
        ]);

        for (const token of this.tokens) {
            if (token.subType === undefined || !procedureSubtypes.has(token.subType)) continue;
            if (!token.label) continue;

            const joined = this.joinedDeclarationLine(token.line);
            token.parameters = ProcedureParameterParser.parse(joined);
        }
    }

    /**
     * Returns the logical declaration line at `startLine`, joining any
     * subsequent lines that the previous line ended with a `|` continuation
     * marker. Strips the `|` and any trailing comment so the result is the
     * pure code text the parameter parser expects.
     */
    private joinedDeclarationLine(startLine: number): string {
        const stripContinuation = (s: string): string => {
            // Strip end-of-line `!`-comment, then strip a trailing `|` continuation.
            const out = s.replace(/!.*$/, '');
            // Trailing continuation, `|` or `&|`, with the whitespace around it. #660: done by
            // trimming, not /\s*&?\s*\|\s*$/ — unanchored, with two adjacent \s*, that regex
            // was cubic in a long run of spaces (a prototype padding its parameter list with
            // ~490 spaces took ~10ms a line, 2.6s for one generated class header).
            let t = out.trimEnd();
            if (!t.endsWith('|')) return out;
            t = t.slice(0, -1).trimEnd();
            if (t.endsWith('&')) t = t.slice(0, -1).trimEnd();
            return t;
        };
        const hasContinuation = (s: string): boolean => {
            const stripped = s.replace(/!.*$/, '').trimEnd();
            return /\|$/.test(stripped) || /&\s*\|$/.test(stripped);
        };

        let i = startLine;
        const parts: string[] = [];
        while (i < this.lines.length) {
            const raw = this.lines[i];
            const cont = hasContinuation(raw);
            parts.push(stripContinuation(raw));
            if (!cont) break;
            i++;
        }
        return parts.join(' ');
    }

    /**
     * Walks every column-0 Label token and parses the declaration line into
     * `dataType` (and `dataValue` when a parenthesised arg is present). Skips
     * structure-field labels (their declarations live inside aggregates and
     * fall under different parsing rules) and labels that already carry a
     * procedure-style subType (handled by the parameter populator above).
     */
    private populateDeclaredValues(): void {
        for (const token of this.tokens) {
            if (token.type !== TokenType.Label) continue;
            if (token.start !== 0) continue;
            if (token.isStructureField) continue;
            if (token.subType !== undefined) continue; // procedure / routine declarations excluded

            const line = this.lines[token.line];
            if (!line) continue;

            const result = DeclaredValueParser.parse(line);
            if (!result) continue;

            token.dataType = result.dataType;
            if (result.dataValue !== undefined) {
                token.dataValue = result.dataValue;
            }
        }
    }

    /** ✅ Tokenize local variables in procedures/methods/functions */
    private tokenizeProcedureLocalVariables(): void {
        // Find all procedure/method IMPLEMENTATIONS. Declarations — MAP/MODULE
        // prototypes, CLASS method declarations, INTERFACE methods — have no body
        // and no local data section, and they never open a scope so they have no
        // finishesAt: the EOF fallback below made each of them scan from its line
        // to the first CODE statement. #353: a program file's MAP holds hundreds
        // of prototypes ~10k lines above CODE — a quadratic that measured >400ms
        // per tokenize on the real 873KB program file. Any column-0 declaration
        // in those ranges already carries a Label token, so nothing was ever
        // collected from them anyway.
        // #485: a function CALL (`x = CLIP(y)`) is a Function-typed token too — with
        // no body, no finishesAt, and so the EOF fallback range below. Every call
        // then scanned forward to the next CODE keyword: on a 5,992-line library
        // source that was 5,133 "candidates", 15 million line reads and 1.47s (8x
        // the main tokenise pass). Only an IMPLEMENTATION has a local data section;
        // the document-structure pass (already run) marks those GlobalProcedure /
        // MethodImplementation. A Procedure/Function token it left unmarked counts
        // only if it opened a scope (has finishesAt) — a call never does.
        const procedures = this.tokens.filter(t =>
            (t.subType === TokenType.GlobalProcedure ||
                t.subType === TokenType.MethodImplementation) ||
            ((t.type === TokenType.Procedure || t.type === TokenType.Function) &&
                t.subType === undefined &&
                t.finishesAt !== undefined)
        );

        // 🚀 PERF: Skip if no procedures found
        if (procedures.length === 0) {
            return;
        }

        // 🚀 PERF: Build line-to-token index ONCE (O(n) instead of O(n²))
        const tokensByLine = new Map<number, Token[]>();
        for (const token of this.tokens) {
            if (!tokensByLine.has(token.line)) {
                tokensByLine.set(token.line, []);
            }
            tokensByLine.get(token.line)!.push(token);
        }

        // Collect new tokens to add (batch insert at end)
        const newTokens: Token[] = [];

        for (const proc of procedures) {
            // 🚀 PERF: Skip if procedure was already analyzed (marked)
            if (proc.localVariablesAnalyzed) {
                continue;
            }
            
            const procEnd = proc.finishesAt || this.lines.length - 1;
            
            // 🚀 PERF: Early exit if procedure has no local data section
            // Procedures without local variables have CODE on the next non-blank line
            const nextLine = this.lines[proc.line + 1]?.trim();
            if (nextLine && nextLine.match(/^code\s*(!.*)?$/i)) {
                proc.localVariablesAnalyzed = true;
                continue; // No local variables, skip this procedure
            }
            
            // Search from procedure declaration to CODE statement
            for (let lineNum = proc.line + 1; lineNum <= procEnd; lineNum++) {
                const line = this.lines[lineNum];
                if (!line) continue;
                
                // Stop at CODE keyword (#333: tolerate trailing ! comment)
                if (line.match(/^\s*code\s*(!.*)?$/i)) {
                    break;
                }
                
                // Match variable declarations at column 0: varName   type or varName type(size)
                const varMatch = line.match(/^([A-Za-z_][A-Za-z0-9_:]*)\s+(&?[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?)/i);
                if (varMatch) {
                    const varName = varMatch[1];
                    const isReference = varMatch[2].startsWith('&');
                    
                    // 🚀 PERF: O(1) lookup instead of O(n) find
                    const lineTokens = tokensByLine.get(lineNum);
                    const existingToken = lineTokens?.find(t => t.value === varName && t.start === 0);
                    
                    if (existingToken) {
                        continue;
                    }
                    
                    // Create a Variable or ReferenceVariable token
                    const varToken: Token = {
                        type: TokenType.Label,
                        subType: isReference ? TokenType.ReferenceVariable : TokenType.Variable,
                        value: varName,
                        line: lineNum,
                        start: 0,
                        maxLabelLength: 0
                    };
                    
                    newTokens.push(varToken);
                }
            }
            
            // 🚀 PERF: Mark procedure as analyzed
            proc.localVariablesAnalyzed = true;
        }

        // 🚀 PERF: Batch insert and sort ONCE instead of repeated splice operations
        if (newTokens.length > 0) {
            this.tokens.push(...newTokens);
            this.tokens.sort((a, b) => a.line - b.line || a.start - b.start);
        }
    }
}
