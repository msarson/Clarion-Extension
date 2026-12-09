import { Token, TokenType } from '../tokenizer/TokenTypes';

/**
 * #711 — name-keyed indexes over one token array, each built on first use in one pass and kept as
 * long as the array lives (a cached array is never mutated after it is handed out; an edit builds a
 * new one, and the length check catches one that grew anyway).
 *
 * Every bucket keeps the array's order and holds a SUPERSET of what the original whole-array
 * predicate could accept, so `bucket.find(predicate)` returns exactly what `tokens.find(predicate)`
 * did. Hover on a `PREFIX:Field` name ran half a dozen such walks per file searched — the current
 * module, its MEMBER parent and every include — answering no in most of them.
 */
type Buckets = Map<string, Token[]>;
interface Indexes {
    length: number;
    byPrefix?: Buckets;
    structuresByLabel?: Buckets;
    topLabels?: Buckets;
    includes?: Token[];
    classMembers?: Set<Token>;
    memberHeader?: { token: Token | undefined };
}
const memo = new WeakMap<Token[], Indexes>();
const NONE: Token[] = [];

function indexesOf(tokens: Token[]): Indexes {
    let ix = memo.get(tokens);
    if (!ix || ix.length !== tokens.length) {
        ix = { length: tokens.length };
        memo.set(tokens, ix);
    }
    return ix;
}

function bucket(map: Buckets, key: string, t: Token): void {
    const list = map.get(key);
    if (list) list.push(t); else map.set(key, [t]);
}

/** Tokens whose `structurePrefix` is `prefix` (any case). */
export function tokensWithPrefix(tokens: Token[], prefix: string): Token[] {
    const ix = indexesOf(tokens);
    if (!ix.byPrefix) {
        ix.byPrefix = new Map();
        for (const t of tokens) if (t.structurePrefix) bucket(ix.byPrefix, t.structurePrefix.toUpperCase(), t);
    }
    return ix.byPrefix.get(prefix.toUpperCase()) ?? NONE;
}

/** Structure tokens whose `label` is `label` (any case). */
export function structuresWithLabel(tokens: Token[], label: string): Token[] {
    const ix = indexesOf(tokens);
    if (!ix.structuresByLabel) {
        ix.structuresByLabel = new Map();
        for (const t of tokens) if (t.type === TokenType.Structure && t.label) bucket(ix.structuresByLabel, t.label.toUpperCase(), t);
    }
    return ix.structuresByLabel.get(label.toUpperCase()) ?? NONE;
}

/** Column-0 Label tokens with no parent whose value is `name` (any case): top-level declarations. */
export function topLevelLabels(tokens: Token[], name: string): Token[] {
    const ix = indexesOf(tokens);
    if (!ix.topLabels) {
        ix.topLabels = new Map();
        for (const t of tokens) {
            if (t.type === TokenType.Label && t.start === 0 && t.parent === undefined) bucket(ix.topLabels, t.value.toLowerCase(), t);
        }
    }
    return ix.topLabels.get(name.toLowerCase()) ?? NONE;
}

/**
 * #975 — whether `t` is the column-0 label of a member of a CLASS or an INTERFACE: a line inside its
 * body. A member is reached only through its object (`Obj.Total`, `SELF.Total`); a bare name never
 * names one, even in a method of its own class (`Unknown identifier` on Clarion 10 and 12).
 * Every column-0 label in the body counts: an EQUATE there is `Not valid inside structure` and
 * ITEMIZE does not parse (both compilers), so only data and prototypes can be declared there.
 * MemberLocatorService.isVariableLookupCandidate states the same rule by line, for tokens that are
 * not column-0 labels.
 */
export function isClassMemberLabel(tokens: Token[], t: Token): boolean {
    const ix = indexesOf(tokens);
    if (!ix.classMembers) {
        const members = new Set<Token>();
        let bodyFrom = -1;
        let bodyTo = -1;
        // One body at a time: a CLASS or an INTERFACE never nests inside another (a GROUP in a
        // class body is not a new body, its labels stay inside this range), so the next class
        // simply replaces the range. A class with no END yet has no finishesAt and no body.
        for (const x of tokens) {
            if (x.type === TokenType.Structure && (x.subType === TokenType.Class || x.subType === TokenType.Interface) &&
                x.finishesAt !== undefined && x.finishesAt > x.line) {
                bodyFrom = x.line;
                bodyTo = x.finishesAt;
            } else if (x.type === TokenType.Label && x.start === 0 && x.line > bodyFrom && x.line < bodyTo) {
                members.add(x);
            }
        }
        ix.classMembers = members;
    }
    return ix.classMembers.has(t);
}

/** INCLUDE tokens that name a file. */
export function includeTokens(tokens: Token[]): Token[] {
    const ix = indexesOf(tokens);
    if (!ix.includes) ix.includes = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
    return ix.includes;
}

/** The module's MEMBER('parent') header token (TokenHelper.findMemberHeaderToken's rule). */
export function memberHeaderToken(tokens: Token[]): Token | undefined {
    const ix = indexesOf(tokens);
    if (!ix.memberHeader) {
        ix.memberHeader = {
            token: tokens.find(t => t.value !== undefined && t.value.toUpperCase() === 'MEMBER' && t.referencedFile !== undefined),
        };
    }
    return ix.memberHeader.token;
}
