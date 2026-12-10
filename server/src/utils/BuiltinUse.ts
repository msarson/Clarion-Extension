import { BuiltinFunctionService } from './BuiltinFunctionService';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { LineReader, isContinuedMemberDot } from './ContinuedReceiver';

/**
 * #963 - where a word named like a built-in stands decides whether the built-in can be meant.
 *
 * The compiler reads `N(...)` as the built-in N unless the program declares a procedure N, even
 * with a variable or field N in scope (Clarion 10 and 12 build `S = CLIP(S)` beside `Clip LONG`
 * and `SIZE(Grp)` beside a field Size). A built-in that takes no arguments may also be called
 * bare (`YIELD`). Anywhere else the name is a declaration of the program: `Clip = 1`,
 * `Grp.Size`, `REC:Size`, and the label that declares it.
 *
 * A member call (`SELF.Clear()`, `Q.Free()`, a bare `Win.Display` statement) is a method, never
 * data: the dot tiers resolve it, and the symbol lookup keeps its #374 early exit for it, as it
 * did before #963. A field of a GROUP is never called, so `X.N(` is not the field this issue
 * is about.
 */

/**
 * The start of the whole word `word` on `line` that covers `character`, or -1. A prefix colon
 * before it is a boundary (the `Size` of `BOX:Size`); a colon after it is not (`SIZE:x` is
 * another name). The cursor may stand anywhere from the word's first character to its end.
 */
export function wordStartAt(line: string, character: number, word: string): number {
    const lower = line.toLowerCase();
    const w = word.toLowerCase();
    const isPart = (c: string | undefined) => !!c && /[A-Za-z0-9_]/.test(c);
    for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + 1)) {
        if (isPart(line[i - 1]) || isPart(line[i + w.length]) || line[i + w.length] === ':') continue;
        if (character >= i && character <= i + w.length) return i;
    }
    return -1;
}

/** How the word at `start` hangs off what comes before it: after a dot, after a prefix colon, or neither. */
export function memberKindAt(lineReader: LineReader, lineNo: number, start: number): 'dot' | 'prefix' | null {
    const line = lineReader(lineNo) ?? '';
    const before = line.slice(0, start);
    if (before.endsWith(':')) return 'prefix';
    const trimmed = before.trimEnd();
    if (!trimmed.endsWith('.')) return null;
    const dot = trimmed.length - 1;
    // A dot that opens the line is a member only when the line continues a receiver (#940).
    if (trimmed.trim() === '.') return isContinuedMemberDot(lineReader, lineNo, dot) ? 'dot' : null;
    return 'dot';
}

/** True when the word at `start` is a member: after a dot (`Grp.Size`) or a prefix (`BOX:Size`). */
export function isMemberStart(lineReader: LineReader, lineNo: number, start: number): boolean {
    return memberKindAt(lineReader, lineNo, start) !== null;
}

/** True when `word`, starting at `start` on `line`, is followed by `(`: written as a call. */
export function isWrittenAsCall(line: string, start: number, word: string): boolean {
    return /^\s*\(/.test(line.slice(start + word.length));
}

/** True when the word at column 0 of `lineNo` is a label: the line does not continue the one above. */
function isLabelColumn(lineReader: LineReader, lineNo: number): boolean {
    const above = lineNo > 0 ? lineReader(lineNo - 1) : undefined;
    return above === undefined || !ClarionTokenizer.endsWithContinuation(above);
}

/**
 * True when `word` at `character` on line `lineNo` may be the built-in of that name, or a method
 * of that name: written as a call, or bare as the whole statement when the built-in needs no
 * arguments (#974: not as a value, `X = Today`). False for a name no built-in has, for the label
 * that declares the name, for a member after a prefix, for a field after a dot, and for any other
 * bare use. When the cursor is not on the word the built-in reading is kept.
 */
export function mayBeBuiltinUse(lineReader: LineReader, lineNo: number, character: number, word: string): boolean {
    const builtins = BuiltinFunctionService.getInstance();
    if (!builtins.isBuiltin(word)) return false;
    const line = lineReader(lineNo) ?? '';
    const start = wordStartAt(line, character, word);
    if (start < 0) return true;
    // A label declares the name: data (`Size LONG`) is the program's, not the built-in. The
    // label of a procedure (its prototype or its body) keeps the path it had before #963:
    // Find All References lists such a procedure through the procedure search (#924).
    // Not detected: a PROCEDURE or FUNCTION keyword on a continuation line below the label.
    if (start === 0 && isLabelColumn(lineReader, lineNo)) return /^\S+\s+(?:PROCEDURE|FUNCTION)\b/i.test(line);
    const member = memberKindAt(lineReader, lineNo, start);
    if (member === 'prefix') return false;
    if (member === 'dot') {
        if (isWrittenAsCall(line, start, word)) return true;
        return builtins.canCallWithoutArguments(word) && isMethodStatement(line, start, word);
    }
    return isBuiltinCallOrStatementAt(lineReader, lineNo, start, word);
}

/**
 * #967, #974 - true when the built-in `word` at `start` on line `lineNo` is reached: a call
 * written with its brackets (`CLIP(T)`, also across a line break: `CLIP |` then `(T)`), or, for
 * a built-in that takes no arguments, the whole statement (`YIELD`). Clarion 10 and 12 read a
 * bare built-in anywhere else (`X = Today`, `IF ERRORCODE THEN`, `Take(Today)`) as an ordinary
 * name: "Unknown identifier" unless the program declares it. The caller rules out members.
 */
export function isBuiltinCallOrStatementAt(lineReader: LineReader, lineNo: number, start: number, word: string): boolean {
    const builtins = BuiltinFunctionService.getInstance();
    if (!builtins.isBuiltin(word)) return false;
    const line = lineReader(lineNo) ?? '';
    if (isWrittenAsCall(line, start, word) || isCallAcrossBreak(lineReader, lineNo, start, word)) return true;
    return builtins.canCallWithoutArguments(word) && isBareStatementAt(lineReader, lineNo, start, word);
}

/** True when `word` at `start` ends its line before a `|` (and a comment) and the next line opens with `(`. */
function isCallAcrossBreak(lineReader: LineReader, lineNo: number, start: number, word: string): boolean {
    const after = (lineReader(lineNo) ?? '').slice(start + word.length);
    // A `|` that ends the line, before any comment: not the OR operator of `Size | Y`.
    if (!/^\s*\|\s*(?:!.*)?$/.test(after)) return false;
    return /^\s*\(/.test(lineReader(lineNo + 1) ?? '');
}

/**
 * True when the bare word at `start` is a whole statement. It starts the statement: alone at
 * the start of a line that does not continue the one above, after a label at column 0, after a
 * `;` that ends the statement before, or after THEN or ELSE on the same line (`IF X THEN HALT.`,
 * `ELSE YIELD`). And it ends it: the end of the line, a comment, a `;`, the period that closes
 * a structure, or ELSE.
 */
function isBareStatementAt(lineReader: LineReader, lineNo: number, start: number, word: string): boolean {
    const line = lineReader(lineNo) ?? '';
    const after = line.slice(start + word.length);
    if (!/^\s*(?:[;!]|\.(?![A-Za-z0-9_:])|ELSE\b|$)/i.test(after)) return false;
    const before = line.slice(0, start);
    if (/;\s*$/.test(before) || /(?:^|\s)(?:THEN|ELSE)\s+$/i.test(before)) return true;
    // At the start of the line: not when the line continues the statement above (`X = |` then `Today`).
    if (lineNo > 0 && ClarionTokenizer.endsWithContinuation(lineReader(lineNo - 1) ?? '')) return false;
    return /^\s*$/.test(before) || /^[A-Za-z_][A-Za-z0-9_:]*\s+$/.test(before);
}

/**
 * True when the bare member `word` at `start`, after a dot, is the whole statement: a method
 * called without parentheses (`Win.Display`, `Lbl Win.Display ! note`). Nothing but a comment
 * or `;` follows it, and before its receiver chain stands only white space, a `;` ending the
 * statement before, or a label at column 0. Read as data anywhere else (`x = Grp.Today`,
 * `RETURN Rec.Clock`, `IF Grp.Today THEN`, `Grp.Display = 1`). A member whose dot opens a
 * continuation line has its receiver on the line above, and is read as data.
 */
function isMethodStatement(line: string, start: number, word: string): boolean {
    if (!/^\s*(?:[!;]|$)/.test(line.slice(start + word.length))) return false;
    const dot = line.slice(0, start).trimEnd().length - 1;
    let chainStart = dot;
    while (chainStart > 0 && /[A-Za-z0-9_:.?]/.test(line[chainStart - 1])) chainStart--;
    if (chainStart === dot) return false;
    const before = line.slice(0, chainStart);
    const statement = before.slice(before.lastIndexOf(';') + 1);
    if (statement.trim() === '') return true;
    return statement === before && /^[A-Za-z_][A-Za-z0-9_:]*\s+$/.test(before);
}

/** True when `word` at `character` on line `lineNo` is a call `N(` of a built-in N, not of a method. */
export function isBuiltinCallAt(lineReader: LineReader, lineNo: number, character: number, word: string): boolean {
    if (!BuiltinFunctionService.getInstance().isBuiltin(word)) return false;
    const line = lineReader(lineNo) ?? '';
    const start = wordStartAt(line, character, word);
    if (start < 0 || (start === 0 && isLabelColumn(lineReader, lineNo))) return false;
    return !isMemberStart(lineReader, lineNo, start) && isWrittenAsCall(line, start, word);
}
