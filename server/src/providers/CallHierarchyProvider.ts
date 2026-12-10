import { TextDocument } from 'vscode-languageserver-textdocument';
import {
    CallHierarchyItem, CallHierarchyIncomingCall, CallHierarchyOutgoingCall,
    Location, Position, Range, SymbolKind, CancellationToken
} from 'vscode-languageserver/node';
import { Token, TokenType } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { TokenHelper } from '../utils/TokenHelper';
import { KeywordService } from '../utils/KeywordService';
import { BuiltinFunctionService } from '../utils/BuiltinFunctionService';
import { DirectiveService } from '../utils/DirectiveService';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { UserPrototypes } from '../utils/UserPrototypes'; // #967
import { callArgumentCount } from '../utils/BuiltinArity'; // #967
import { DefinitionProvider } from './DefinitionProvider';
import { ImplementationProvider } from './ImplementationProvider';
import { ReferencesProvider } from './ReferencesProvider';
import { isCall } from './diagnostics/UnresolvedProcedureCallDiagnostics';
import LoggerManager from '../logger';

const logger = LoggerManager.getLogger('CallHierarchyProvider');
logger.setLevel('error');
const perfLogger = LoggerManager.getLogger('CallHierarchyProvider.Perf', 'perf');

/**
 * #509 — LSP call hierarchy. "Who calls this" (incoming) and "what does this call"
 * (outgoing) for a procedure, method implementation or routine, walkable a level at
 * a time in the editor's peek view.
 *
 * Nothing here scans the corpus itself. A call site resolves to its target the way
 * Ctrl+F12 / F12 do (ImplementationProvider, then DefinitionProvider), callers come
 * from Find All References filtered to actual call sites (the #481 classification:
 * `Proc(...)`, or a bare `Proc` statement; `START(Proc)` and other references are
 * not calls), and `DO Name` is a call to the routine of that name in the same
 * procedure. A call from a PROGRAM's main CODE section is attributed to an item
 * named PROGRAM, since it has no enclosing procedure.
 *
 * Items carry `data.kind` ('procedure' | 'routine' | 'program') so the two follow-up
 * requests know how to expand them without re-deriving it from the range.
 */

type ItemKind = 'procedure' | 'routine' | 'program';
interface ItemData { kind: ItemKind }

/** A procedure / method implementation / routine token with a label and a body. */
function isCallable(t: Token): boolean {
    if (t.subType === TokenType.Routine && !!t.label) return true;
    return TokenHelper.isProcedureOrFunction(t) && !!t.label &&
        (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MethodImplementation);
}

/**
 * #977 — a call of a member: `Obj.Open(1)`, `SELF.Reset()`, `PARENT.Calc(2)` inside an
 * expression, the tail of a chain (`SELF.Inner.Open(1)`), a continued `SELF |` / `.Open(1)`,
 * and a method with no parameters called by a bare statement (`SELF.Reset`: a call's
 * parentheses are optional, `objectname.procname` for a method). A value use
 * (`x = Obj.Count`, `IF SELF.Ready`) is none. The member's name and its column, or null.
 *
 * The tokenizer gives `Obj.Open` as one StructureField token, and the tail of a chain or a
 * continued member as a Function or Variable token right after a dot the tokens leave out.
 *
 * Its statement start and end are those of utils/StatementPosition (#983), read from tokens
 * over a chain: change one, change the other.
 */
function memberCallAt(tokens: Token[], i: number, lineOf: (n: number) => string): { name: string; start: number } | null {
    const t = tokens[i];
    // A dot right after `)` is never a member's: it ends a statement (`IF a THEN b().; Close(1)`),
    // and a member of a call's result does not compile.
    const dotBefore = (k: number) => {
        const text = lineOf(tokens[k].line);
        return text[tokens[k].start - 1] === '.' && text[tokens[k].start - 2] !== ')';
    };
    let name: string;
    let start: number;
    if (t.type === TokenType.StructureField && t.value.includes('.')) {
        const dot = t.value.lastIndexOf('.');
        name = t.value.slice(dot + 1);
        start = t.start + dot + 1;
    } else if ((t.type === TokenType.Function || t.type === TokenType.Variable) && dotBefore(i)) {
        name = t.value;
        start = t.start;
    } else {
        return null;
    }
    if (!/^[A-Za-z_]/.test(name)) return null;
    if (tokens[i + 1]?.line === t.line && tokens[i + 1].value === '(') return { name, start };

    // A bare statement: nothing follows the member on its line but a comment, a terminator (`.`,
    // `;`) or an ELSE (`IF x THEN Obj.Reset ELSE ...`: ELSE is the one keyword that may follow a
    // bare call on its line; OF and ELSIF need a `;` first, C10/C12)...
    let n = i + 1;
    while (tokens[n]?.line === t.line && tokens[n].type === TokenType.Comment) n++;
    const next = tokens[n];
    const endsStatement = !next || next.line !== t.line || next.type === TokenType.EndStatement || next.value === ';' ||
        /^ELSE$/i.test(next.value);
    if (!endsStatement) return null;
    // ...and its receiver starts the statement (back over the chain, any `|` continuation and
    // a comment beside it), a column-0 label before it included (`Lbl  Obj.Reset`, #983).
    let head = i;
    while (head > 0 && (tokens[head].type === TokenType.LineContinuation || tokens[head].type === TokenType.Comment || dotBefore(head))) head--;
    const before = tokens[head - 1];
    const startsStatement = !before ||
        (before.line !== tokens[head].line && before.type !== TokenType.LineContinuation) ||
        before.value === ';' || before.type === TokenType.EndStatement || /^(THEN|ELSE)$/i.test(before.value) ||
        (before.type === TokenType.Label && before.start === 0 && before.line === tokens[head].line);
    return startsStatement ? { name, start } : null;
}

/**
 * The argument list written after `from` on the line, upper-cased (`(1, X)`); '' with none, and
 * null when it does not close on the line: what follows a `|` is not on it, so two such calls
 * read alike here and must not share a memo key.
 */
function argumentText(lineText: string, from: number): string | null {
    let i = from;
    while (lineText[i] === ' ' || lineText[i] === '\t') i++;
    if (lineText[i] !== '(') return '';
    let depth = 0;
    for (let j = i; j < lineText.length; j++) {
        // A string literal's brackets are text (`Obj.Log(')', 1)`); `''` inside one is a quote.
        if (lineText[j] === "'") {
            const close = lineText.indexOf("'", j + 1);
            if (close < 0) return null;
            j = close;
            continue;
        }
        if (lineText[j] === '(') depth++;
        else if (lineText[j] === ')' && --depth === 0) return lineText.slice(i, j + 1).toUpperCase();
    }
    return null;
}

/**
 * #977 review — the memo key of the member call at tokens[i]: calls with one key resolve alike.
 * A one-token member call (`SELF.Open(1)`) is known by its receiver, member and arguments, in
 * `scope`; a chain's tail or a continued member, whose receiver is not in its token, and a call
 * whose arguments run onto the next line, only by its place.
 */
function memberCallKey(tokens: Token[], i: number, member: { name: string; start: number }, lineOf: (n: number) => string, scope: string): string {
    const t = tokens[i];
    const args = t.type === TokenType.StructureField ? argumentText(lineOf(t.line), member.start + member.name.length) : null;
    return args === null ? `@${t.line}:${t.start}` : `${scope}|${t.value.toUpperCase()}${args}`;
}

export class CallHierarchyProvider {
    private readonly tokenCache = TokenCache.getInstance();
    /** #967 — the program's own prototypes of a built-in's name, to read a call by its argument count. */
    private readonly userPrototypes = new UserPrototypes(new MapProcedureResolver(), new CrossFileResolver(this.tokenCache));

    constructor(
        private readonly definitionProvider: DefinitionProvider = new DefinitionProvider(),
        private readonly implementationProvider: ImplementationProvider = new ImplementationProvider(),
        private readonly referencesProvider: ReferencesProvider = new ReferencesProvider()
    ) {}

    // ── prepare ─────────────────────────────────────────────────────────────

    public async prepare(document: TextDocument, position: Position, cancel?: CancellationToken): Promise<CallHierarchyItem[] | null> {
        const t0 = Date.now();
        const tokens = this.tokenCache.getTokens(document);
        if (!tokens?.length) return null;

        // 1. On a procedure / routine declaration line: that callable.
        const own = tokens.find(t => t.line === position.line && isCallable(t));
        if (own) return [this.itemFor(document.uri, tokens, own)];

        // #991: on a method's prototype in a class body, the method: its implementation, as Go to
        // Implementation finds it from the prototype, else the prototype. An include file has no
        // containing procedure and no program code to fall back to.
        const prototype = tokens.find(t => t.line === position.line && t.subType === TokenType.MethodDeclaration && !!t.label);
        if (prototype) {
            const target = await this.resolveCallee(document, { line: position.line, character: prototype.start + 1 }, cancel);
            if (target) return [target];
        }

        // 2. On a call site: the callee (its implementation where one exists).
        const at = this.tokenAt(tokens, position);
        if (at) {
            const idx = tokens.indexOf(at);
            const doTarget = this.routineCalledByDo(tokens, idx);
            if (doTarget) return [this.itemFor(document.uri, tokens, doTarget)];
            // #981: on the member of a member call, the method it names (resolved at the member,
            // as outgoing calls resolve it). On its receiver the cursor is on no call.
            const member = memberCallAt(tokens, idx, this.lineReader(document));
            if (member) {
                if (position.character >= member.start) {
                    const target = await this.resolveCallee(document, { line: at.line, character: member.start + 1 }, cancel);
                    if (target) return [target];
                }
            } else if (isCall(tokens, idx, this.lineReader(document)) || tokens[idx - 1]?.value === '.') {
                const target = await this.resolveCallee(document, { line: at.line, character: at.start + 1 }, cancel);
                if (target) return [target];
            }
        }

        // 3. Anywhere else: the callable containing the cursor.
        const container = this.containerOf(tokens, position.line);
        const item = container ? this.itemFor(document.uri, tokens, container) : this.programItem(document.uri, tokens);
        perfLogger.perf('call hierarchy prepare', { ms: Date.now() - t0, uri: document.uri });
        return item ? [item] : null;
    }

    // ── incoming ────────────────────────────────────────────────────────────

    public async incomingCalls(item: CallHierarchyItem, cancel?: CancellationToken): Promise<CallHierarchyIncomingCall[]> {
        const t0 = Date.now();
        const loaded = await this.load(item.uri);
        if (!loaded) return [];
        const data = item.data as ItemData | undefined;
        const groups = new Map<string, CallHierarchyIncomingCall>();
        const add = (from: CallHierarchyItem, range: Range) => {
            const key = `${from.uri}#${from.range.start.line}`;
            const g = groups.get(key);
            if (g) g.fromRanges.push(range); else groups.set(key, { from, fromRanges: [range] });
        };

        if (data?.kind === 'routine') {
            // A routine is callable only from its own procedure: its DO sites are there.
            const { tokens } = loaded;
            const routine = tokens.find(t => t.subType === TokenType.Routine && t.line === item.range.start.line);
            const proc = routine ? this.procedureOwning(tokens, routine.line) : undefined;
            if (routine && proc) {
                for (let i = 0; i < tokens.length; i++) {
                    const t = tokens[i];
                    if (t.line <= proc.line || t.line > (proc.finishesAt ?? proc.line)) continue;
                    const target = this.routineCalledByDo(tokens, i);
                    if (target !== routine) continue;
                    const from = this.containerOf(tokens, t.line);
                    add(from ? this.itemFor(item.uri, tokens, from) : this.programItem(item.uri, tokens)!, this.rangeOf(t));
                }
            }
        } else if (data?.kind === 'procedure') {
            // #981: a method's label is `Class.Method`, and References is asked at the method's
            // name: at the class name it finds the class.
            const dot = item.name.lastIndexOf('.');
            const asked = dot < 0 ? item.selectionRange.start
                : { line: item.selectionRange.start.line, character: item.selectionRange.start.character + dot + 1 };
            const refs = await this.referencesProvider.provideReferences(
                loaded.document, asked, { includeDeclaration: false }, cancel
            ).catch(() => null);
            const byUri = new Map<string, Location[]>();
            for (const r of refs ?? []) byUri.set(r.uri, [...(byUri.get(r.uri) ?? []), r]);
            const sameFile = (a: string, b: string) => decodeURIComponent(a).toLowerCase() === decodeURIComponent(b).toLowerCase();
            for (const [uri, locs] of byUri) {
                if (cancel?.isCancellationRequested) break;
                const target = await this.load(uri);
                if (!target) continue;
                const { tokens } = target;
                const lineOf = this.lineReader(target.document);
                // #981 review: a member site resolves once per key in a file (see memberCallKey), in
                // the scope of the procedure or method that holds it. Not wider: a receiver may be a
                // name the procedure declares for itself, a class of one name may be declared locally
                // in several procedures of a module (a generated app's ThisWindow), and an argument
                // that picks an overload may be a local of each method.
                const memo = new Map<string, Promise<CallHierarchyItem | null>>();
                const scopeOf = (t: Token) => {
                    const owner = this.procedureOwning(tokens, t.line);
                    return `${(owner?.label ?? '').toUpperCase()}@${owner?.line ?? -1}`;
                };
                for (const loc of locs) {
                    if (cancel?.isCancellationRequested) break;
                    const { line, character } = loc.range.start;
                    // A prototype / implementation line declares the name; it is not a call.
                    // (isProcedureOrFunction alone also matches a Function CALL token — the
                    // label is what marks a declaration.)
                    if (tokens.some(t => t.line === line && TokenHelper.isProcedureOrFunction(t) && !!t.label)) continue;
                    // #981: a member call (`Obj.Open(1)`, one token from its receiver on) whose member
                    // starts here, kept when it resolves to this method: References lists the calls
                    // of every override with it, and outgoing calls file those under the override.
                    const holder = tokens.findIndex(t => t.line === line && t.start <= character && character < t.start + t.value.length);
                    const member = holder >= 0 ? memberCallAt(tokens, holder, lineOf) : null;
                    if (member && member.start === character) {
                        const key = memberCallKey(tokens, holder, member, lineOf, scopeOf(tokens[holder]));
                        let resolving = memo.get(key);
                        if (!resolving) {
                            resolving = this.resolveCallee(target.document, { line, character: character + 1 }, cancel);
                            memo.set(key, resolving);
                        }
                        const to = await resolving;
                        if (!to || !sameFile(to.uri, item.uri) || to.range.start.line !== item.range.start.line) continue;
                        const from = this.containerOf(tokens, line);
                        const fromItem = from ? this.itemFor(uri, tokens, from) : this.programItem(uri, tokens);
                        if (fromItem) add(fromItem, { start: { line, character }, end: { line, character: character + member.name.length } });
                        continue;
                    }
                    const idx = tokens.findIndex(t => t.line === line && t.start === character);
                    if (idx < 0) continue;
                    if (!isCall(tokens, idx, lineOf)) continue;
                    const from = this.containerOf(tokens, loc.range.start.line);
                    const fromItem = from ? this.itemFor(uri, tokens, from) : this.programItem(uri, tokens);
                    if (fromItem) add(fromItem, this.rangeOf(tokens[idx]));
                }
            }
        }
        const result = [...groups.values()];
        perfLogger.perf('call hierarchy incoming', { ms: Date.now() - t0, item: item.name, callers: result.length });
        return result;
    }

    // ── outgoing ────────────────────────────────────────────────────────────

    public async outgoingCalls(item: CallHierarchyItem, cancel?: CancellationToken): Promise<CallHierarchyOutgoingCall[]> {
        const t0 = Date.now();
        const loaded = await this.load(item.uri);
        if (!loaded) return [];
        const { document, tokens } = loaded;
        const data = item.data as ItemData | undefined;
        const first = item.range.start.line;
        const last = item.range.end.line;
        const keywords = KeywordService.getInstance();
        const builtins = BuiltinFunctionService.getInstance();
        const directives = DirectiveService.getInstance();

        const groups = new Map<string, CallHierarchyOutgoingCall>();
        const memo = new Map<string, Promise<CallHierarchyItem | null>>();
        const builtinByCount = new Map<string, boolean>();
        const lineOf = this.lineReader(document);
        const add = (to: CallHierarchyItem, range: Range) => {
            const key = `${to.uri}#${to.range.start.line}`;
            const g = groups.get(key);
            if (g) g.fromRanges.push(range); else groups.set(key, { to, fromRanges: [range] });
        };

        for (let i = 0; i < tokens.length; i++) {
            if (cancel?.isCancellationRequested) break;
            const t = tokens[i];
            if (t.line < (data?.kind === 'program' ? first : first + 1) || t.line > last) continue;
            const routine = this.routineCalledByDo(tokens, i);
            if (routine) { add(this.itemFor(item.uri, tokens, routine), this.rangeOf(t)); continue; }
            // #977: a member call is resolved at the member, as Go to Implementation / Definition
            // resolve it there; it is never a built-in or a MAP procedure. One item is one scope
            // (its SELF, its locals), so the key needs none (see memberCallKey).
            const member = memberCallAt(tokens, i, lineOf);
            if (member) {
                const memberKey = memberCallKey(tokens, i, member, lineOf, '');
                let resolving = memo.get(memberKey);
                if (!resolving) {
                    resolving = this.resolveCallee(document, { line: t.line, character: member.start + 1 }, cancel);
                    memo.set(memberKey, resolving);
                }
                const to = await resolving;
                if (to) add(to, { start: { line: t.line, character: member.start }, end: { line: t.line, character: member.start + member.name.length } });
                continue;
            }
            if (!isCall(tokens, i, lineOf)) continue;
            const name = t.value;
            // #960: a call that arrived as an Attribute token is a procedure named like an
            // attribute; some of those words are built-ins too (NAME, TYPE), and the one the
            // program declares wins. A genuine built-in resolves to nothing below.
            // #963: so does any built-in's name (CLIP, NEXT): a procedure the program declares
            // under it is the callee; a genuine built-in call resolves to nothing, once per name.
            if (t.type !== TokenType.Attribute && !builtins.isBuiltin(name) && (keywords.isKeyword(name) || directives.isDirective(name))) continue;
            if (name.toUpperCase() === 'DO') continue;
            // #967: a built-in's name is read by its argument count: `CLIP(T)` beside a user
            // `Clip(STRING,LONG)` is the built-in, no call of the procedure. (A call with a
            // receiver is a member call, answered above.)
            let count = '';
            if (builtins.isBuiltin(name)) {
                const lineText = lineOf(t.line);
                count = String(callArgumentCount(name, lineText, t.start) ?? '');
                const countKey = `${name.toUpperCase()}/${count}`;
                let builtin = builtinByCount.get(countKey);
                if (builtin === undefined) {
                    builtin = await this.userPrototypes.builtinByArgumentCount(name, lineText, t.start, document);
                    builtinByCount.set(countKey, builtin);
                }
                if (builtin) continue;
            }
            const key = `${name.toUpperCase()}|${count}`;
            let pending = memo.get(key);
            if (!pending) { pending = this.resolveCallee(document, { line: t.line, character: t.start + 1 }, cancel); memo.set(key, pending); }
            const to = await pending;
            if (to) add(to, this.rangeOf(t));
        }
        const result = [...groups.values()];
        perfLogger.perf('call hierarchy outgoing', { ms: Date.now() - t0, item: item.name, callees: result.length });
        return result;
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    /** The callee's item for the call named at `position`: implementation first (Ctrl+F12), then definition (F12). */
    private async resolveCallee(document: TextDocument, position: Position, cancel?: CancellationToken): Promise<CallHierarchyItem | null> {
        const pick = (r: Location | Location[] | null | undefined): Location | null =>
            !r ? null : Array.isArray(r) ? (r[0] ?? null) : r;
        let loc: Location | null = null;
        try { loc = pick(await this.implementationProvider.provideImplementation(document, position, cancel) as Location | Location[] | null); } catch { /* fall through */ }
        if (!loc) {
            try { loc = pick(await this.definitionProvider.provideDefinition(document, position, cancel) as Location | Location[] | null); } catch { /* fall through */ }
        }
        if (!loc) return null;
        const target = await this.load(loc.uri);
        if (!target) return null;
        const line = loc.range.start.line;
        const callable = target.tokens.find(t => t.line === line && isCallable(t));
        if (callable) return this.itemFor(loc.uri, target.tokens, callable);
        // A MAP prototype (no implementation found) or a class method declaration: still a target.
        const decl = target.tokens.find(t => t.line === line && TokenHelper.isProcedureOrFunction(t) && !!t.label);
        if (decl) {
            return {
                name: decl.label!, kind: SymbolKind.Function, detail: 'prototype', uri: loc.uri,
                range: this.lineRange(target.tokens, line), selectionRange: this.labelRange(target.tokens, line, decl.label!),
                data: { kind: 'procedure' } as ItemData,
            };
        }
        return null;
    }

    /** `DO Name` — tokens[i] is `DO`; the routine of that name in the same procedure, or null. */
    private routineCalledByDo(tokens: Token[], i: number): Token | null {
        const t = tokens[i];
        if (!t || t.value.toUpperCase() !== 'DO') return null;
        const next = tokens[i + 1];
        if (!next || next.line !== t.line) return null;
        const name = next.value.toUpperCase();
        const proc = this.procedureOwning(tokens, t.line);
        const routines = tokens.filter(r => r.subType === TokenType.Routine && r.label?.toUpperCase() === name);
        return routines.find(r => !proc || (r.line > proc.line && r.line <= (proc.finishesAt ?? Infinity))) ?? routines[0] ?? null;
    }

    /** The routine or procedure whose body contains `line` (routine first: it is the tighter scope). */
    private containerOf(tokens: Token[], line: number): Token | undefined {
        const routine = tokens.find(t => t.subType === TokenType.Routine && t.label && t.line <= line && line <= (t.finishesAt ?? t.line));
        if (routine && routine.line !== line) return routine;
        return this.procedureOwning(tokens, line);
    }

    /** The procedure / method implementation whose range contains `line` (routines included in the range). */
    private procedureOwning(tokens: Token[], line: number): Token | undefined {
        let best: Token | undefined;
        for (const t of tokens) {
            if (!isCallable(t) || t.subType === TokenType.Routine) continue;
            if (t.line <= line && line <= (t.finishesAt ?? t.line) && (!best || t.line > best.line)) best = t;
        }
        return best;
    }

    private itemFor(uri: string, tokens: Token[], callable: Token): CallHierarchyItem {
        const isRoutine = callable.subType === TokenType.Routine;
        const label = callable.label!;
        // A procedure's own code ends where its first routine starts (codeFinishesAt);
        // the routines are separate items.
        const end = isRoutine ? (callable.finishesAt ?? callable.line) : (callable.codeFinishesAt ?? callable.finishesAt ?? callable.line);
        return {
            name: label,
            kind: isRoutine ? SymbolKind.Function : label.includes('.') ? SymbolKind.Method : SymbolKind.Function,
            detail: isRoutine ? 'ROUTINE' : (callable.subType === TokenType.MethodImplementation ? 'method' : 'procedure'),
            uri,
            range: { start: { line: callable.line, character: 0 }, end: { line: end, character: this.lineLength(tokens, end) } },
            selectionRange: this.labelRange(tokens, callable.line, label),
            data: { kind: isRoutine ? 'routine' : 'procedure' } as ItemData,
        };
    }

    /** A PROGRAM's main CODE section as an item, for calls that have no enclosing procedure. */
    private programItem(uri: string, tokens: Token[]): CallHierarchyItem | null {
        const program = tokens.find(t => t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'PROGRAM');
        if (!program) return null;
        const claimed = new Set<number>();
        for (const t of tokens) if (t.executionMarker) claimed.add(t.executionMarker.line);
        const code = tokens.find(t => t.type === TokenType.ExecutionMarker && !claimed.has(t.line));
        if (!code) return null;
        let end = tokens[tokens.length - 1].line;
        for (const t of tokens) if (isCallable(t) && t.subType !== TokenType.Routine && t.line > code.line) { end = t.line - 1; break; }
        return {
            name: 'PROGRAM', kind: SymbolKind.Module, detail: 'main code', uri,
            range: { start: { line: code.line, character: 0 }, end: { line: end, character: this.lineLength(tokens, end) } },
            selectionRange: this.rangeOf(code),
            data: { kind: 'program' } as ItemData,
        };
    }

    /** A line of the document's text by number ('' past its end). */
    private lineReader(document: TextDocument): (n: number) => string {
        const lines = document.getText().split(/\r?\n/);
        return n => lines[n] ?? '';
    }

    private tokenAt(tokens: Token[], position: Position): Token | undefined {
        return tokens.find(t => t.line === position.line && position.character >= t.start && position.character <= t.start + t.value.length);
    }
    private rangeOf(t: Token): Range {
        return { start: { line: t.line, character: t.start }, end: { line: t.line, character: t.start + t.value.length } };
    }
    private labelRange(tokens: Token[], line: number, label: string): Range {
        const tok = tokens.find(t => t.line === line && t.value.toUpperCase() === label.toUpperCase());
        return tok ? this.rangeOf(tok) : { start: { line, character: 0 }, end: { line, character: label.length } };
    }
    private lineRange(tokens: Token[], line: number): Range {
        return { start: { line, character: 0 }, end: { line, character: this.lineLength(tokens, line) } };
    }
    private lineLength(tokens: Token[], line: number): number {
        let end = 0;
        for (const t of tokens) if (t.line === line) end = Math.max(end, t.start + t.value.length);
        return end;
    }

    /**
     * The document and tokens for a uri: what the editor holds when the file is open, and
     * otherwise the closed-file cache's, which is bounded, checks the file's date and
     * registers nothing in the open-document map (#941). An open file is left as it is: a
     * plain document made from its text had version 1, and asking for its tokens set the
     * open file's version back to that.
     */
    private async load(uri: string): Promise<{ document: TextDocument; tokens: Token[] } | null> {
        try {
            const document = this.tokenCache.closedFileDocumentFor(uri);
            if (!document) return null;
            return { document, tokens: this.tokenCache.getTokens(document) };
        } catch (err) {
            logger.info(`cannot load ${uri}: ${err instanceof Error ? err.message : String(err)}`);
            return null;
        }
    }
}
