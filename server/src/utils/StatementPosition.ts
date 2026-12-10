import { ClarionTokenizer } from '../ClarionTokenizer';
import { LineReader } from './ContinuedReceiver';

/**
 * #983 - where a statement starts and ends on a line, as Clarion 10 and 12 read it. Every
 * feature that asks "is this word a call statement?" reads it here: the built-in check (hover,
 * Go to Definition, the undeclared-variable check), the procedure-call detector (hover, Go to
 * Definition, Go to Implementation), the References filter, the unresolved-call and PRIVATE
 * checks, and the call hierarchy.
 *
 * Compiled on both (see #983, #984 and #990): a statement starts at the start of a line, after a
 * column-0 label, after the `;` that ends the statement before it, or after THEN or ELSE. A bare
 * call (no brackets) ends at the end of the line, a comment, a `;`, the period that closes a
 * structure (`Foo.`, `Foo .`), or ELSE, the one keyword allowed after it on its line: ELSIF and
 * OF need a `;` first. A `|` carries the statement on to the next line, so the first word there
 * starts none, and a name before a `|` is no bare statement; it is a call when its argument list
 * opens the next line (`Foo |` then `(1)`).
 *
 * Each answer reads the word's own line, and the line above it for a `|`: never more.
 */

/** `text` with the inside of each string literal blanked, so a `;` or THEN in one is text. */
function withoutStrings(text: string): string {
    let out = '';
    let inString = false;
    for (const ch of text) {
        if (ch === "'") { inString = !inString; out += ch; continue; }
        out += inString ? ' ' : ch;
    }
    return out;
}

/** True when line `lineNo` carries on the statement of the line above it (that line ends in `|`). */
export function continuesLineAbove(lineReader: LineReader, lineNo: number): boolean {
    return lineNo > 0 && ClarionTokenizer.endsWithContinuation(lineReader(lineNo - 1) ?? '');
}

/**
 * True when a statement starts at `start` on line `lineNo`: nothing before it on a line that does
 * not continue the one above, or a column-0 label there; a `;` ending the statement before; or
 * THEN or ELSE. Column 0 itself counts as a start: the callers that read a word there as a label
 * decide that themselves.
 */
export function startsStatementAt(lineReader: LineReader, lineNo: number, start: number): boolean {
    const before = withoutStrings((lineReader(lineNo) ?? '').slice(0, start));
    if (/;\s*$/.test(before) || /(?<![A-Za-z0-9_:])(?:THEN|ELSE)\s+$/i.test(before)) return true;
    if (!/^\s*$/.test(before) && !/^[A-Za-z_][A-Za-z0-9_:]*\s+$/.test(before)) return false;
    return !continuesLineAbove(lineReader, lineNo);
}

/**
 * True when a bare word ending at `end` on line `lineNo` ends its statement there: the end of the
 * line, a comment, a `;`, a terminating period (not the dot of `Foo.Field`), or ELSE.
 */
export function endsStatementAt(lineReader: LineReader, lineNo: number, end: number): boolean {
    return /^\s*(?:[;!]|\.(?![A-Za-z0-9_:])|ELSE\b|$)/i.test((lineReader(lineNo) ?? '').slice(end));
}

/** True when the bare word from `start` to `end` on line `lineNo` is a whole statement. */
export function isBareStatementAt(lineReader: LineReader, lineNo: number, start: number, end: number): boolean {
    return endsStatementAt(lineReader, lineNo, end) && startsStatementAt(lineReader, lineNo, start);
}

/** True when the word ending at `end` ends its line before a `|` (and a comment) and the next line opens with `(`. */
export function isCallAcrossBreakAt(lineReader: LineReader, lineNo: number, end: number): boolean {
    const after = (lineReader(lineNo) ?? '').slice(end);
    // A `|` that ends the line, before any comment: not the OR operator of `Size | Y`.
    if (!/^\s*\|\s*(?:!.*)?$/.test(after)) return false;
    return /^\s*\(/.test(lineReader(lineNo + 1) ?? '');
}
