import { Location, Position } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { toFsPath } from './UriUtils';
import { TokenCache } from '../TokenCache';
import { ArgumentTypeResolver } from './ArgumentTypeResolver';
import { CallSiteArgumentClassifier } from './CallSiteArgumentClassifier';
import { MapProcedureResolver } from './MapProcedureResolver';
import { MethodOverloadResolver } from './MethodOverloadResolver';
import { readSourceText } from './SourceText';
import { logicalLineOf } from './ClassMemberScan';

/**
 * #948 — the one pick of a MAP procedure's prototype for a call, shared by hover, Go to
 * Definition and Go to Implementation. Each of them finds a declaration of the name first,
 * through its own tiers, and that is the first prototype of the name; this then says which
 * of the overloads the call's arguments pick, reading the declared type of a variable
 * argument (#881, where it was hover's alone).
 */
export type Prototype = { line: number; text: string };
export type OverloadChoice =
    | { kind: 'picked'; prototype: Prototype }
    /** `noCall`: the word is not on a call with arguments to read, as in `START(Name)`. */
    | { kind: 'open'; list: Prototype[]; noCall: boolean };

/** Where the call is written. Its arguments are read and typed here, never in the declaring file. */
export interface CallSite {
    document: TextDocument;
    tokens: Token[];
    position: Position;
    /** The text of the call's line (its continuation lines are read from `document`). */
    line: string;
}

// Built on first use: ArgumentTypeResolver and the overload resolver import each other.
let argumentTypes: ArgumentTypeResolver | undefined;

/**
 * Of the prototypes that overload the one on `declLine`, the one the call's arguments pick.
 * 'picked' when they choose one; otherwise 'open' with the prototypes they leave open, every
 * one when nothing can be read from the call. Null when the name has a single prototype:
 * typing the arguments, the only cost here past a scan of the declaring file's tokens, is
 * paid for an overloaded name alone.
 */
export async function choosePrototype(
    mapResolver: MapProcedureResolver, word: string,
    declDoc: TextDocument, declTokens: Token[], declLine: number, call: CallSite,
): Promise<OverloadChoice | null> {
    if (!namedOnTwoLines(declTokens, word)) return null;
    const protos = mapResolver.overloadedPrototypes(word, declTokens, declDoc, declLine);
    if (protos.length < 2) return null;
    const texts = MapProcedureResolver.callArgumentTexts(word, wholeCall(call), call.position.character);
    if (!texts) return { kind: 'open', list: protos, noCall: true };

    const classifier = new CallSiteArgumentClassifier();
    const args = texts.map(s => classifier.classifyArgumentText(s, call.tokens));
    argumentTypes ??= new ArgumentTypeResolver();
    await argumentTypes.enrichArgs(args, call.tokens, call.document, call.position);
    const signatures = protos.map(p => p.text.trim());
    const overloads = new MethodOverloadResolver();
    const picked = overloads.findOverloadByArgClassifications(args, signatures);
    if (!picked.matchedAll && picked.matchedIndex >= 0) {
        return { kind: 'picked', prototype: protos[picked.matchedIndex] };
    }
    const compatible = overloads.filterOverloadsByArgClassifications(args, signatures);
    if (compatible.length === 1) return { kind: 'picked', prototype: protos[compatible[0]] };
    return { kind: 'open', list: compatible.length > 1 ? compatible.map(i => protos[i]) : protos, noCall: false };
}

/**
 * #1001 — the call's line with its `|` continuation lines joined in, so `Calc(|` / `1, 2)` has
 * its arguments to read. The joined text drops the first line's indent; it is put back so the
 * cursor's column still falls on the same name.
 */
function wholeCall(call: CallSite): string {
    if (!ClarionTokenizer.endsWithContinuation(call.line)) return call.line;
    return /^\s*/.exec(call.line)![0] + logicalLineOf(call.document, call.position.line);
}

/**
 * The cheap test ahead of everything else: a name with two prototypes in one file is written
 * as a procedure on two lines of it at least, whether they sit in one MAP or two, in a MODULE
 * block or bare in an included file. One pass over its tokens, stopped at the second line; a
 * body of the procedure or a call to it in that file counts too, so true only means the
 * prototypes are worth listing.
 */
function namedOnTwoLines(declTokens: Token[], word: string): boolean {
    const lower = word.toLowerCase();
    let first = -1;
    for (const t of declTokens) {
        const procedure = t.subType === TokenType.MapProcedure || t.subType === TokenType.GlobalProcedure || t.type === TokenType.Function;
        if (!procedure || (t.label?.toLowerCase() !== lower && t.value.toLowerCase() !== lower)) continue;
        if (first === -1) first = t.line;
        else if (t.line !== first) return true;
    }
    return false;
}

/** The prototype a call picks, with the file that declares it. */
export interface PickedPrototype {
    doc: TextDocument;
    tokens: Token[];
    prototype: Prototype;
    /** The procedure's name on the prototype's line. */
    location: Location;
}

/**
 * choosePrototype from a declaration a lookup tier has found, given as its file and line.
 * The picked prototype, or null when there is nothing to change in the tier's answer: one
 * prototype, a choice the arguments leave open, or a declaring file that cannot be read.
 *
 * `known.prototypes` is the number of prototypes the tier's own lookup met, where it counted
 * them: at one, nothing is read or scanned here. `known.declaring` is the declaring file
 * when the tier has it in hand; otherwise it is fetched, and only for a name not known to
 * have a single prototype.
 */
export async function pickedPrototypeAt(
    mapResolver: MapProcedureResolver, word: string, declUri: string, declLine: number, call: CallSite,
    known: { prototypes?: number; declaring?: { doc: TextDocument; tokens: Token[] } } = {},
): Promise<PickedPrototype | null> {
    if (known.prototypes === 1) return null;
    const source = known.declaring ?? declaringFiles.read(declUri, call);
    if (!source) return null;
    const choice = await choosePrototype(mapResolver, word, source.doc, source.tokens, declLine, call);
    if (choice?.kind !== 'picked') return null;
    const { line } = choice.prototype;
    // The line as written: a continued prototype's text is its lines joined, without their indent.
    const written = source.doc.getText({ start: { line, character: 0 }, end: { line, character: Number.MAX_SAFE_INTEGER } });
    const nameStart = Math.max(0, written.toLowerCase().indexOf(word.toLowerCase()));
    return {
        ...source,
        prototype: choice.prototype,
        location: Location.create(source.doc.uri, {
            start: { line, character: nameStart },
            end: { line, character: nameStart + word.length },
        }),
    };
}

/** The declaring file as the server sees it: the calling document itself, an open buffer, else disk. */
function declaringSource(declUri: string, call: CallSite): { doc: TextDocument; tokens: Token[] } | null {
    if (declUri === call.document.uri) return { doc: call.document, tokens: call.tokens };
    try {
        const cache = TokenCache.getInstance();
        const doc = cache.closedFileDocumentFor(declUri)
            ?? cache.closedFileDocument(declUri, readSourceText(toFsPath(declUri)));
        return { doc, tokens: cache.getTokens(doc) };
    } catch {
        return null;
    }
}

/** Every read of a declaring file for the pick goes through here, where a test counts them. */
export const declaringFiles = { read: declaringSource };
