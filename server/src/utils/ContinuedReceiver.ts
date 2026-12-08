/**
 * #940 — the receiver of a member written on a continuation line, after the dot.
 *
 *     SELF |
 *       .Total = 1
 *
 * is `SELF.Total = 1` to the compiler: the member hangs off what the line above ends with.
 * The readers of a dotted access take the receiver from the text before the dot, on the
 * member's own line. Here that text is blank, and the receiver is read from the lines above.
 *
 * The other way round (`SELF. |` and the name on the next line) is refused by the compiler: a
 * dot followed by white space ends a structure. Nothing here reads that form.
 */
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ClarionTokenizer } from '../ClarionTokenizer';

/** The text of line `n`, without its line break; undefined past either end. */
export type LineReader = (n: number) => string | undefined;

/** A document's lines, one at a time. */
export function documentLines(document: TextDocument): LineReader {
    const count = document.lineCount;
    return n => n < 0 || n >= count ? undefined
        : document.getText({ start: { line: n, character: 0 }, end: { line: n, character: Number.MAX_VALUE } }).replace(/[\r\n]+$/, '');
}

/** A line that ends in `|`, without the `|`, the comment after it and the white space before it. */
function beforeContinuation(text: string): string {
    let inString = false;
    let end = text.length;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "'") inString = !inString;
        else if (ch === '!' && !inString) { end = i; break; }
    }
    return text.substring(0, end).trimEnd().slice(0, -1).trimEnd();
}

/**
 * The text a member's receiver is read from: what stands before the dot at `dotIndex` of line
 * `line`. When that is blank and the line continues the one above, the text the statement
 * holds before the dot on the lines above (`SELF`, or `SELF.Inner` for a chain written over
 * three lines), joined as it would read on one line. A line holding only `|` is passed over.
 * An empty line, or one of spaces, ends the statement (both compilers refuse a member after
 * one), so the search stops there. Otherwise the line's own text, blank or not.
 */
export function textBeforeDot(lineAt: LineReader, line: number, dotIndex: number): string {
    const own = (lineAt(line) ?? '').substring(0, dotIndex);
    if (own.trim() !== '') return own;
    for (let k = line - 1; k >= 0; k--) {
        const above = lineAt(k) ?? '';
        // An empty line ends the statement too: it ends in no continuation.
        if (!ClarionTokenizer.endsWithContinuation(above)) return own;
        const code = beforeContinuation(above);
        if (code.trim() === '') continue;
        // The line above is itself a member on a continuation line: `.Inner |`.
        const lead = /^\s*\.(?=[A-Za-z_])/.exec(code);
        if (!lead) return code;
        const dot = lead[0].length - 1;
        const outer = textBeforeDot(lineAt, k, dot);
        // That line continues nothing: it has no receiver, and so this member has none.
        return outer.trim() === '' ? own : outer + code.substring(dot);
    }
    return own;
}

/**
 * True when the dot at `dotIndex` of line `line` opens a continuation line and a receiver
 * stands on the lines above: the one case in which a dot with nothing before it on its own
 * line is a member access. A name follows such a dot; `.5` after `1 + |` is a number.
 */
export function isContinuedMemberDot(lineAt: LineReader, line: number, dotIndex: number): boolean {
    const text = lineAt(line) ?? '';
    return text.charAt(dotIndex) === '.' && text.substring(0, dotIndex).trim() === '' &&
        /[A-Za-z_]/.test(text.charAt(dotIndex + 1)) &&
        textBeforeDot(lineAt, line, dotIndex).trim() !== '';
}
