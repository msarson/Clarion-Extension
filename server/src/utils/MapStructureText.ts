import * as fs from 'fs';
import { readSourceText } from './SourceText';

/**
 * #937 — can this source hold a MAP or a MODULE block, judged from its text alone?
 *
 * A prototype is read from a file's tokens only inside a MAP structure or a MODULE structure of
 * that file. Tokenizing a file to find that it has neither is the cost this test saves: most of
 * what a PROGRAM includes is class headers and equates.
 *
 * The answer errs toward `true`. A wrong `true` costs a tokenize; a wrong `false` would hide a
 * declaration. So the word counts wherever the tokenizer could make a structure of it, and is
 * discounted only where it cannot:
 *  - after a `!` outside a string on its line (a comment), or inside a string;
 *  - directly after `:`, `.`, `,` or `<` (the tokenizer's own rule: a qualified name, an
 *    attribute, a parameter type);
 *  - MODULE after a comma on its line, spaces between or not: an attribute, `CLASS,MODULE('x')`.
 *    MODULE at the start of a continuation line is counted, though it is an attribute there too.
 * A `!` in a picture token ahead of the word on the same line would be taken for a comment; no
 * MAP or MODULE block is written after one.
 */
export function mayHoldMapStructure(text: string): boolean {
    const word = /\b(MAP|MODULE)\b/gi;
    let match: RegExpExecArray | null;
    while ((match = word.exec(text)) !== null) {
        const at = match.index;
        const lineStart = Math.max(text.lastIndexOf('\n', at - 1), text.lastIndexOf('\r', at - 1)) + 1;
        let inString = false;
        let inComment = false;
        for (let i = lineStart; i < at; i++) {
            const c = text.charCodeAt(i);
            if (c === 39 /* ' */) inString = !inString;
            else if (c === 33 /* ! */ && !inString) { inComment = true; break; }
        }
        if (inComment) {
            // Nothing else on this line counts.
            const lineEnd = text.indexOf('\n', at);
            if (lineEnd === -1) return false;
            word.lastIndex = lineEnd + 1;
            continue;
        }
        if (inString) continue;
        const before = at > lineStart ? text[at - 1] : '';
        if (before === ':' || before === '.' || before === ',' || before === '<') continue;
        if (match[1].toUpperCase() === 'MODULE') {
            let j = at - 1;
            while (j >= lineStart && (text[j] === ' ' || text[j] === '\t')) j--;
            if (j >= lineStart && text[j] === ',') continue;
        }
        return true;
    }
    return false;
}

/** Path (lower case) → the answer for the file as it was at `mtimeMs`. */
const answers = new Map<string, { mtimeMs: number; may: boolean }>();
const ANSWERS_MAX = 4096;

/**
 * mayHoldMapStructure for a file on disk, kept per file and asked again when the file's date
 * has moved. One stat on a hit; a read of the text, never a tokenize, on a miss. `undefined`
 * when the file cannot be read. Keeps text of no file and registers nothing.
 */
export function fileMayHoldMapStructure(fsPath: string): boolean | undefined {
    let mtimeMs: number;
    try { mtimeMs = fs.statSync(fsPath).mtimeMs; } catch { return undefined; }
    const key = fsPath.replace(/\//g, '\\').toLowerCase();
    const kept = answers.get(key);
    if (kept && kept.mtimeMs === mtimeMs) return kept.may;
    let may: boolean;
    try { may = mayHoldMapStructure(readSourceText(fsPath)); } catch { return undefined; }
    answers.delete(key);
    answers.set(key, { mtimeMs, may });
    while (answers.size > ANSWERS_MAX) {
        const oldest = answers.keys().next().value;
        if (oldest === undefined) break;
        answers.delete(oldest);
    }
    return may;
}

/** Test hook: forget every kept answer. */
export function __resetMapStructureAnswersForTest(): void {
    answers.clear();
}
