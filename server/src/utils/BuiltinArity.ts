/**
 * #967 - which of a built-in and the program's own procedure of the same name a call means.
 *
 * Compiled on Clarion 10.0.12567 and the Clarion 12 beta 12.0.14204, with the same result:
 * beside a user `Clip(STRING,LONG)`, `CLIP(T)` is the built-in and `CLIP(T, 2)` the user's. A
 * user prototype that could take an argument count the built-in takes does not compile (C10
 * "Indistinguishable new prototype", C12 "your prototype has the same Name(prototype) as a
 * built-in function"), so the count decides. A compiler intrinsic such as SIZE is the
 * exception: a user Size redefines it ("Redefining system intrinsic") and answers every call
 * it fits. Both cases read the same way: the built-in only where no user prototype takes the
 * call's argument count and the built-in does.
 */
import { BuiltinFunctionService } from './BuiltinFunctionService';
import { ClarionPatterns } from './ClarionPatterns';
import { countParametersInDeclaration } from './ClassMemberScan';
import { MapProcedureResolver } from './MapProcedureResolver';

export interface Arity {
    minArgs: number;
    maxArgs: number;
}

/**
 * The argument counts a prototype takes: every parameter at most, and at least those without a
 * default or angle brackets. Takes `Name PROCEDURE(...)` / `FUNCTION` lines, and the keyword-less
 * MAP form `Name(...)`.
 */
export function prototypeArity(declText: string): Arity {
    const text = /\b(?:PROCEDURE|FUNCTION)\b/i.test(declText)
        ? declText
        : declText.replace(/^(\s*[A-Za-z_][A-Za-z0-9_:]*)\s*\(/, '$1 PROCEDURE(');
    const maxArgs = countParametersInDeclaration(text);
    return { minArgs: maxArgs - ClarionPatterns.countDefaultParams(text), maxArgs };
}

export const acceptsArgCount = (arity: Arity, count: number): boolean =>
    count >= arity.minArgs && count <= arity.maxArgs;

/** The argument counts of each of the built-in's signatures; `[x]` and `<x>` are optional, `x...` repeats. */
export function builtinArities(word: string): Arity[] {
    return BuiltinFunctionService.getInstance().getSignatures(word).map(sig => {
        const label = sig.label;
        const open = label.indexOf('(');
        const close = label.lastIndexOf(')');
        if (open < 0 || close <= open) return { minArgs: 0, maxArgs: 0 };
        const inner = label.slice(open + 1, close);
        if (inner.trim() === '') return { minArgs: 0, maxArgs: 0 };
        // Split at the commas outside parentheses; a piece is optional when it opens inside
        // brackets or starts with one (`[step]`, `x [,caption]`, `<LONG n>`).
        // A piece written with `...` (`[value...]`, `[,fileLabel2, ...]`) repeats: no upper bound.
        let depth = 0, optionalDepth = 0, min = 0, max = 0;
        let piece = '', pieceOptional = false;
        const finish = () => {
            if (piece.includes('...')) max = Infinity;
            if (piece.replace(/[\[\]<>]|\.\.\./g, '').trim() !== '') {
                max++;
                if (!pieceOptional && !/^\s*[\[<]/.test(piece)) min++;
            }
            piece = '';
            pieceOptional = optionalDepth > 0;
        };
        for (const ch of inner) {
            if (ch === ',' && depth === 0) { finish(); continue; }
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            else if (ch === '[' || ch === '<') optionalDepth++;
            else if (ch === ']' || ch === '>') optionalDepth--;
            piece += ch;
        }
        finish();
        return { minArgs: min, maxArgs: max };
    });
}

/** The number of arguments of the call of `word` at `character` on `line`; null when it is not a call written with its brackets. */
export function callArgumentCount(word: string, line: string, character: number): number | null {
    return MapProcedureResolver.callArgumentTexts(word, line, character)?.length ?? null;
}

/**
 * True when the call means the built-in rather than the program's procedure: the name is a
 * built-in, the call's argument count is known, no user prototype takes it and the built-in does.
 */
export function builtinFitsInstead(word: string, argCount: number | null, userPrototypes: string[]): boolean {
    if (argCount === null || !BuiltinFunctionService.getInstance().isBuiltin(word)) return false;
    if (userPrototypes.some(p => acceptsArgCount(prototypeArity(p), argCount))) return false;
    return builtinArities(word).some(a => acceptsArgCount(a, argCount));
}

/**
 * The prototypes (and bodies) of procedure `word` written in a source text: `Name PROCEDURE(...)`,
 * `Name FUNCTION(...)` or the keyword-less `Name(...)`. A body states the same parameters as its
 * prototype, so it counts the same.
 */
export function prototypesNamedIn(text: string, word: string): string[] {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^\\s*${escaped}\\s*(?:(?:PROCEDURE|FUNCTION)\\b.*|\\(.*)$`, 'i');
    return text.split(/\r?\n/).filter(l => re.test(l) && !/^\s*!/.test(l));
}
