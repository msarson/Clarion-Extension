import { Token, TokenType } from '../tokenizer/TokenTypes';
import { tokensOnLine } from './TokenLineIndex';
import { isClassMemberLabel } from './TokenIndexes';

/**
 * #960 - where an attribute word stands decides what it is.
 *
 * The tokenizer reads a word on its attribute list (FIRST, NAME, TYPE, USE, PRE, STATIC,
 * OWNER ...) as an Attribute wherever it stands, but a procedure may carry any of those
 * names, and its calls then arrive as Attribute tokens too. A real attribute always follows
 * a comma of its declaration: `,PRE(REC)`, `,NAME('x')`, `,FIRST`, or a `|` continuation
 * whose line ended in that comma. A call never does, unless it is an argument, and an
 * argument sits inside the parentheses of its call.
 */

/**
 * True when tokens[i] stands where an attribute stands: right after a comma of its
 * statement, outside any parentheses or brackets. The statement is followed back over `|`
 * continuations.
 */
export function isInAttributePosition(tokens: Token[], i: number): boolean {
    let line = tokens[i]?.line;
    if (line === undefined) return false;
    let previous: Token | undefined;
    let depth = 0;
    for (let j = i - 1; j >= 0; j--) {
        const t = tokens[j];
        if (t.line !== line) {
            // The last token of an earlier line: the statement goes on there only through a `|`.
            if (t.type !== TokenType.LineContinuation) break;
            line = t.line;
            continue;
        }
        if (t.type === TokenType.LineContinuation || t.type === TokenType.Comment) continue;
        if (!previous) previous = t;
        if (t.value === ')' || t.value === ']') depth++;
        else if (t.value === '(' || t.value === '[') {
            if (depth === 0) return false; // inside a call's arguments or an index
            depth--;
        }
    }
    return previous?.value === ',';
}

/** True when the line before tokens[i]'s line ends in a `|`, so tokens[i] does not start a statement. */
function continuesStatement(tokens: Token[], i: number): boolean {
    const prev = tokens[i - 1];
    return !!prev && prev.line < tokens[i].line && prev.type === TokenType.LineContinuation;
}

/**
 * True when tokens[i], an Attribute token, is a call of a procedure that shares the word:
 * not in attribute position, and either followed by `(` on its line or standing alone as
 * a statement (`  First`, `  First.`), as a bare Variable call does.
 */
export function isAttributeNamedCall(tokens: Token[], i: number): boolean {
    const t = tokens[i];
    if (!t || t.type !== TokenType.Attribute) return false;
    if (isInAttributePosition(tokens, i)) return false;
    const next = tokens[i + 1];
    if (next && next.line === t.line && next.value === '(') return true;
    const prev = tokens[i - 1];
    if (prev && prev.line === t.line) return false;
    if (continuesStatement(tokens, i)) return false;
    if (!next || next.line !== t.line) return true;
    return next.type === TokenType.EndStatement && (!tokens[i + 2] || tokens[i + 2].line !== t.line);
}

/**
 * The index of the token covering (line, character), or -1. A token that contains the
 * character wins over one that merely ends there: at the start of `FIRST` in `,FIRST` the
 * comma ends where FIRST begins.
 */
export function tokenIndexAt(tokens: Token[], line: number, character: number): number {
    // Tokens run in order of line: find the line's first token by halving. Within a line they
    // are not always in start order (a colour literal in COLOR(...) comes before its `(`), so
    // the whole line is scanned.
    let lo = 0;
    let hi = tokens.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tokens[mid].line < line) lo = mid + 1;
        else hi = mid;
    }
    let endsHere = -1;
    for (let i = lo; i < tokens.length && tokens[i].line === line; i++) {
        const t = tokens[i];
        const end = t.start + t.value.length;
        if (character >= t.start && character < end) return i;
        if (character === end && endsHere < 0) endsHere = i;
    }
    return endsHere;
}

/** True when the token covering (line, character) is an Attribute standing in attribute position. */
export function isAttributeUseAt(tokens: Token[], line: number, character: number): boolean {
    const i = tokenIndexAt(tokens, line, character);
    return i >= 0 && tokens[i].type === TokenType.Attribute && isInAttributePosition(tokens, i);
}

/**
 * #970 - the column-0 label on `line` spelled `word` when the cursor, at `character`, is on it,
 * and not on the same word elsewhere on the line (`Total LIKE(Total)`).
 */
function labelUnderCursor(tokens: Token[], line: number, character: number, word: string): Token | undefined {
    const lower = word.toLowerCase();
    return tokensOnLine(tokens, line).find(t =>
        t.type === TokenType.Label && t.start === 0 && t.value.toLowerCase() === lower &&
        character <= t.value.length);
}

/** The structures whose fields are reached through their label: `Grp.Field`, `Pers.Record.Field`. */
export const LABEL_QUALIFIED_STRUCTURES: ReadonlySet<string> = new Set(['GROUP', 'QUEUE', 'FILE', 'RECORD']);

/** True when `structure` has the TYPE attribute: its fields are reached through the variables declared with it. */
export function isTypeStructure(tokens: Token[], structure: Token): boolean {
    return tokensOnLine(tokens, structure.line).some(t =>
        t.start > structure.start && t.type === TokenType.Attribute && t.value.toUpperCase() === 'TYPE');
}

/**
 * #966 - the name the language gives the field whose own label `word` is, on `line`, with the
 * cursor on that label: `PRE:Field`, or undefined when the word there is not the label of a field
 * of a PRE'd structure.
 *
 * On its declaration a field's bare label names nothing (a PRE'd field is reached only as
 * `PRE:Field` or `Structure.Field`), so a word search for it lands on a same-named label elsewhere.
 * The tokenizer stamps the field's prefix on its label: the outermost one, which is the one the
 * language uses (StructureProcessor).
 */
export function ownPrefixedFieldName(tokens: Token[], line: number, character: number, word: string): string | undefined {
    const label = labelUnderCursor(tokens, line, character, word);
    return label?.structurePrefix ? `${label.structurePrefix}:${label.value}` : undefined;
}

/**
 * #970 - the label token of the field `word` declared on `line`, with the cursor on that label:
 * a column-0 label whose parent is a GROUP, QUEUE, FILE or RECORD. A class member has no parent,
 * and the controls of a WINDOW, REPORT or VIEW are no fields. Undefined otherwise.
 */
export function ownStructureFieldLabel(tokens: Token[], line: number, character: number, word: string): Token | undefined {
    const label = labelUnderCursor(tokens, line, character, word);
    const parent = label?.parent;
    return parent?.type === TokenType.Structure && LABEL_QUALIFIED_STRUCTURES.has(parent.value.toUpperCase())
        ? label : undefined;
}

/**
 * #975 - the label token of the member `word` of a CLASS or an INTERFACE declared on `line`, with
 * the cursor on that label: a property or a method prototype. Undefined otherwise. A member is
 * reached only through its object, so its bare label names nothing else (a same-named global).
 */
export function ownClassMemberLabel(tokens: Token[], line: number, character: number, word: string): Token | undefined {
    const label = labelUnderCursor(tokens, line, character, word);
    return label && isClassMemberLabel(tokens, label) ? label : undefined;
}

/**
 * #970 - the name the language gives the field without a prefix whose own label `word` is, on
 * `line`, with the cursor on that label: the labels of its structures and its own, dotted
 * (`Sums.Total`, `Outer.Inner.Total`). Undefined when the word there is not such a field, or a
 * structure on the way has no label, is a TYPE, or is no GROUP, QUEUE, FILE or RECORD.
 *
 * Without PRE a field is reached only through its structure: its bare label is `Unknown
 * identifier` on Clarion 10 and 12, and a word search for it lands on a same-named label
 * elsewhere (a class member).
 */
export function ownQualifiedFieldName(tokens: Token[], line: number, character: number, word: string): string | undefined {
    const label = ownStructureFieldLabel(tokens, line, character, word);
    if (!label || label.structurePrefix) return undefined;
    const names = [label.value];
    for (let p = label.parent; p && p.type === TokenType.Structure; p = p.parent) {
        if (!p.label || !LABEL_QUALIFIED_STRUCTURES.has(p.value.toUpperCase()) || isTypeStructure(tokens, p)) return undefined;
        names.unshift(p.label);
    }
    return names.join('.');
}

/**
 * The name before the `.` that stands right before `start` in `lineText`: `Sums` for the `Total`
 * of `Sums.Total`, `Sums[2].Total` and `Sums .Total`, `Inner` in `Outer.Inner[1].Total`,
 * `PER:Addr` in `PER:Addr.Street`. Spaces and balanced subscripts or parentheses between the name
 * and the dot are skipped. An empty string when the dot is there but no name before it can be
 * read; undefined when no dot stands right before `start`.
 */
export function receiverBeforeDot(lineText: string | undefined, start: number): string | undefined {
    if (!lineText || start <= 0 || lineText[start - 1] !== '.') return undefined;
    let end = start - 1;
    const skipSpaces = () => { while (end > 0 && /\s/.test(lineText[end - 1])) end--; };
    skipSpaces();
    while (end > 0 && (lineText[end - 1] === ']' || lineText[end - 1] === ')')) {
        let depth = 0;
        let i = end - 1;
        for (; i >= 0; i--) {
            const c = lineText[i];
            if (c === ']' || c === ')') depth++;
            else if ((c === '[' || c === '(') && --depth === 0) break;
        }
        if (i < 0) return '';
        end = i;
        skipSpaces();
    }
    return lineText.substring(0, end).match(/[A-Za-z_][\w:]*$/)?.[0] ?? '';
}
