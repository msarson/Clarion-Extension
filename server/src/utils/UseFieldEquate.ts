/**
 * The field equate a control gets from a variable named in its USE() attribute (#455).
 *
 * Language Reference, "Field Equate Labels" and "USE": the label is `?` plus the variable's
 * label, an array element appends an underscore and each element number, and a field of a
 * complex structure swaps its periods for colons, since a label may hold a colon and not a
 * period. A third USE() parameter names the equate outright, so nothing is derived then.
 *
 *   USE(Order)          -> ?Order
 *   USE(LOC:Qty, 100)   -> ?LOC:Qty
 *   USE(Totals[2])      -> ?Totals_2      USE(Grid[1,2]) -> ?Grid_1_2
 *   USE(Cust.Name)      -> ?Cust:Name
 *   USE(Shown,,?Other)  -> nothing derived (the third parameter is the equate)
 *   USE(?OkButton)      -> nothing derived (the equate is written out)
 *
 * A subscript that is not an integer constant derives nothing: such a USE() does not compile
 * (`Indices must be constant`, test-programs/FieldEquateTest). Any constant derives, 0 and
 * one past the array's dimension included: the compiler declares `?Totals_0` without complaint.
 */
export interface DerivedFieldEquate {
    /** The equate, with its leading `?`. */
    name: string;
    /** Offsets of the variable expression inside the argument text passed in. */
    start: number;
    end: number;
}

const SEGMENT = '[A-Za-z_][A-Za-z0-9_:]*(?:\\s*\\[\\s*\\d+(?:\\s*,\\s*\\d+)*\\s*\\])?';
const USE_VARIABLE = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})*$`);

/** `argumentText` is what stands between the parentheses of one `USE(...)`. */
export function deriveFieldEquateFromUse(argumentText: string): DerivedFieldEquate | null {
    const params = splitTopLevel(argumentText);
    if (params.length >= 3 && params[2].text.trim() !== '') return null;

    const first = params[0];
    const variable = first.text.trim();
    if (!USE_VARIABLE.test(variable)) return null;

    const name = '?' + variable
        .replace(/\s+/g, '')
        .replace(/\[([\d,]+)\]/g, (_m, subscripts: string) => '_' + subscripts.split(',').join('_'))
        .replace(/\./g, ':');
    const start = first.start + (first.text.length - first.text.trimStart().length);
    return { name, start, end: start + variable.length };
}

/** Splits on the commas that separate parameters, not those inside brackets or strings. */
function splitTopLevel(text: string): Array<{ text: string; start: number }> {
    const out: Array<{ text: string; start: number }> = [];
    let depth = 0;
    let inString = false;
    let from = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) { if (ch === "'") inString = false; continue; }
        if (ch === "'") inString = true;
        else if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth--;
        else if (ch === ',' && depth === 0) {
            out.push({ text: text.slice(from, i), start: from });
            from = i + 1;
        }
    }
    out.push({ text: text.slice(from), start: from });
    return out;
}
