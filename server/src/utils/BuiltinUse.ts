import { BuiltinFunctionService } from './BuiltinFunctionService';

/**
 * #963 - where a word named like a built-in stands decides whether the built-in can be meant.
 *
 * The compiler reads `N(...)` as the built-in N unless the program declares a procedure N, even
 * with a variable or field N in scope (Clarion 10 and 12 build `S = CLIP(S)` beside `Clip LONG`
 * and `SIZE(Grp)` beside a field Size). A built-in that takes no arguments may also be called
 * bare (`YIELD`). Anywhere else the name is a declaration of the program: `Clip = 1`,
 * `Grp.Size`, and the label that declares it.
 */

/**
 * The start of the whole word `word` on `line` that covers `character`, or -1. A prefix colon
 * before it is a boundary (the `Size` of `BOX:Size`); see isMemberStart.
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

/** True when the word at `start` is a member: after a dot (`Grp.Size`) or a prefix (`BOX:Size`). */
function isMemberStart(line: string, start: number): boolean {
    const before = line.slice(0, start);
    return before.endsWith(':') || before.trimEnd().endsWith('.');
}

/** True when `word`, starting at `start` on `line`, is followed by `(`: written as a call. */
export function isWrittenAsCall(line: string, start: number, word: string): boolean {
    return /^\s*\(/.test(line.slice(start + word.length));
}

/**
 * True when `word` at `character` on `line` may be the built-in of that name: written as a call,
 * or bare when the built-in needs no arguments. False for a name no built-in has, for the label
 * that declares the name, for a member after a dot or a prefix, and for a bare use of a name whose built-in
 * needs arguments. When the cursor is not on the word the built-in reading is kept.
 */
export function mayBeBuiltinUse(line: string, character: number, word: string): boolean {
    const builtins = BuiltinFunctionService.getInstance();
    if (!builtins.isBuiltin(word)) return false;
    const start = wordStartAt(line, character, word);
    if (start < 0) return true;
    if (start === 0) return false;
    if (isMemberStart(line, start)) return false;
    if (isWrittenAsCall(line, start, word)) return true;
    return builtins.canCallWithoutArguments(word);
}

/** True when `word` at `character` on `line` is a call `N(` of a built-in N. */
export function isBuiltinCallAt(line: string, character: number, word: string): boolean {
    if (!BuiltinFunctionService.getInstance().isBuiltin(word)) return false;
    const start = wordStartAt(line, character, word);
    return start > 0 && !isMemberStart(line, start) && isWrittenAsCall(line, start, word);
}
