/**
 * #936 — which lines of a file a search for one name has to tokenize.
 *
 * A search for a name reads, of a file, the tokens on the lines that hold the name and the
 * declaration skeleton around them: labels, procedures, routines and what their data sections
 * declare. Every other line of a CODE section can be passed over, as a blank line is, without
 * changing a token on the lines that are read: line numbers and columns stay what they are,
 * and the state the tokenizer carries from line to line (the CODE section, the open OMIT and
 * COMPILE terminators, a `|` continuation and its open parentheses) is only ever set by lines
 * that are read.
 *
 * The plan is made with the tokenizer's own line tests, in the tokenizer's order, so the two
 * cannot disagree about a line. The unit is the statement: lines joined by `|` are read or
 * passed over together. A statement is read when any of its lines
 *   - is outside a CODE section, or sets the section (CODE, DATA, ROUTINE, PROCEDURE);
 *   - starts in column 0 (a label, wherever it stands);
 *   - names OMIT or COMPILE, or lies in an open OMIT or COMPILE block, terminator line included;
 *   - holds the name, as a substring in any letter case;
 *   - is the last line of the file that is not blank (a procedure still open there ends on it).
 */
import { ClarionTokenizer } from '../ClarionTokenizer';
import { Token, TokenType } from './TokenTypes';

export interface SparsePlan {
    /** The file's lines. */
    lines: string[];
    /** Per line: 1 when it is tokenized, 0 when it is passed over. */
    keep: Uint8Array;
    /** Per line: 1 inside a CODE section, 2 on the line that opens one, else 0. */
    codeLines: Uint8Array;
    /** How many lines that are not blank are passed over. */
    skipped: number;
    /** The statements that hold the name, as [first line, last line] pairs in order. */
    nameStatements: number[];
    /** The last line that is not blank; -1 in a file of blank lines. */
    lastLine: number;
    /** Set when the file has to be read in full whatever is found: the reason. */
    unsafe?: string;
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_:]*$/;
const DIRECTIVE = /\b(?:OMIT|COMPILE)\b/i;

/** Whether a name can be looked for as text: letters, digits, `_` and `:` only. */
export function isPlainName(name: string): boolean {
    return PLAIN_NAME.test(name);
}

/**
 * A test for `name` anywhere in a line, in any letter case. Each letter is a class of its two
 * cases, which is what comparing lower-cased values accepts; `k` also takes the Kelvin sign,
 * the one other character that lower-cases to an ASCII letter.
 */
function nameTest(name: string): RegExp {
    // One search asks for the same name in every file it reads: the last test is kept.
    if (lastNameTest && lastNameTest.name === name) return lastNameTest.test;
    let source = '';
    for (const ch of name) {
        const lower = ch.toLowerCase(), upper = ch.toUpperCase();
        if (lower === upper) source += ch; // a digit, `_` or `:`
        else source += lower === 'k' ? '[kK\\u212A]' : `[${lower}${upper}]`;
    }
    lastNameTest = { name, test: new RegExp(source) };
    return lastNameTest.test;
}
let lastNameTest: { name: string; test: RegExp } | undefined;

/** The plan for a search for `name` (a plain name, see isPlainName) in a file of these lines. */
export function planSparseLines(lines: string[], name: string): SparsePlan {
    const count = lines.length;
    const keep = new Uint8Array(count).fill(1);
    const codeLines = new Uint8Array(count);
    const plan: SparsePlan = { lines, keep, codeLines, skipped: 0, nameStatements: [], lastLine: -1 };
    const holdsName = nameTest(name);

    // The tokenizer's line-to-line state.
    const openTerminators: string[] = [];
    let inCodeSection = false;
    let previousLineContinues = false;

    // The statement being read: its first line, its last line so far, and what was found in it.
    let first = -1, last = -1, nonBlank = 0;
    let read = false, named = false;
    const closeStatement = (isLast: boolean): void => {
        if (first < 0) return;
        if (named) plan.nameStatements.push(first, last);
        if (!read && !isLast) {
            keep.fill(0, first, last + 1);
            plan.skipped += nonBlank;
        }
        first = -1;
    };

    for (let i = 0; i < count; i++) {
        const raw = lines[i];
        const inBlock = openTerminators.length > 0;
        const line = ClarionTokenizer.blankDirectiveTerminators(raw, openTerminators);
        const directive = DIRECTIVE.test(raw);
        if (directive) ClarionTokenizer.collectDirectiveTerminators(raw, openTerminators);
        // A blank line ends a continued statement, as it does in the tokenizer (#954). One that
        // is blank only once a terminator is taken off it ends nothing, and lies in a block,
        // whose lines are all read.
        if (line.trim() === '') {
            if (ClarionTokenizer.isBlankLine(raw)) previousLineContinues = false;
            continue;
        }
        if (!previousLineContinues) {
            closeStatement(false);
            first = i;
            nonBlank = 0;
            read = false;
            named = false;
        }
        last = i;
        nonBlank++;
        plan.lastLine = i;
        previousLineContinues = ClarionTokenizer.endsWithContinuation(line);

        const sets = ClarionTokenizer.codeSectionSetBy(line);
        if (sets !== undefined) inCodeSection = sets;
        const code = inCodeSection && sets === undefined;
        if (code) codeLines[i] = 1;
        else if (sets === true) codeLines[i] = 2;

        const holds = holdsName.test(raw);
        if (holds) {
            named = true;
            // A member written at the start of a line: what it hangs off is on a line above.
            if (/^\s*\./.test(raw)) plan.unsafe = 'leading_dot';
        }
        const column0 = raw.charCodeAt(0) !== 32 && raw.charCodeAt(0) !== 9;
        if (!code || holds || column0 || directive || inBlock) read = true;
    }
    closeStatement(true);
    return plan;
}

/**
 * Whether the tokens of a sparse read can stand for the full read's: undefined when they can,
 * else the reason they cannot.
 *   - `no_tokens`: the tokenizer gave nothing.
 *   - `last_line`: the file's last line gave no token, so where the full read's tokens end is
 *     not known, and a procedure open at the end of the file ends on that line.
 *   - `parens`: in a statement that holds the name, a parenthesis closes that was not opened or
 *     opens and is not closed. The argument count of a call is read forward until its
 *     parentheses balance, which here would run into lines that were passed over.
 */
export function sparseReadFails(tokens: Token[], plan: SparsePlan): string | undefined {
    if (tokens.length === 0) return 'no_tokens';

    const statementOf = new Map<number, number>();
    for (let s = 0; s < plan.nameStatements.length; s += 2) {
        for (let line = plan.nameStatements[s]; line <= plan.nameStatements[s + 1]; line++) statementOf.set(line, s / 2);
    }
    const depth = new Int32Array(plan.nameStatements.length / 2);
    let lastLineHasToken = false;
    for (const token of tokens) {
        if (token.line === plan.lastLine) lastLineHasToken = true;
        if (token.type !== TokenType.Delimiter || (token.value !== '(' && token.value !== ')')) continue;
        const statement = statementOf.get(token.line);
        if (statement === undefined) continue;
        if (token.value === '(') depth[statement]++;
        else if (--depth[statement] < 0) return 'parens';
    }
    if (depth.some(d => d !== 0)) return 'parens';
    if (!lastLineHasToken) return 'last_line';
    return undefined;
}
