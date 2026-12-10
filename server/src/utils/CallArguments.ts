/**
 * #1002 - the one scan of a call's argument list, shared by every reader that splits or counts
 * call arguments (countParametersInCall, MapProcedureResolver.callArgumentTexts, the hover
 * counters and the discarded-return check).
 *
 * Starting just after the call's `(`, it splits at the commas outside nested parentheses,
 * brackets and string literals and stops at the `)` that closes the call. Text inside quotes is
 * text: `'a,b'` is one argument and `'x)'` does not end the call. A doubled `''` inside a string
 * needs no special case: the first quote leaves the string and the second enters it again.
 */
export interface CallArgumentScan {
    /** Each argument's raw text, untrimmed; an omitted one is empty and holds its position (#250). `()` has none. */
    args: string[];
    /** The index in `text` of the `)` that closes the call; -1 when the text ends first. */
    close: number;
}

export function scanCallArguments(text: string, from: number): CallArgumentScan {
    const args: string[] = [];
    let depth = 0;
    let inString = false;
    let start = from;
    let close = -1;
    for (let i = from; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === "'") inString = false;
            continue;
        }
        if (ch === "'") inString = true;
        else if (ch === '(' || ch === '[') depth++;
        // An unmatched `]` or `)` never takes depth below zero, so commas still split and the call still closes.
        else if (ch === ']') { if (depth > 0) depth--; }
        else if (ch === ')') {
            if (depth <= 0) { close = i; break; }
            depth--;
        } else if (ch === ',' && depth === 0) {
            args.push(text.substring(start, i));
            start = i + 1;
        }
    }
    const last = text.substring(start, close < 0 ? text.length : close);
    if (args.length > 0 || last.trim() !== '') args.push(last);
    return { args, close };
}
