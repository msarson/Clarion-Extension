import { Location, Position } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { ArgumentTypeResolver } from './ArgumentTypeResolver';
import { CallSiteArgumentClassifier } from './CallSiteArgumentClassifier';
import { MapProcedureResolver } from './MapProcedureResolver';
import { MethodOverloadResolver } from './MethodOverloadResolver';
import { readSourceText } from './SourceText';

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
    /** The text of the call's line. */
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
    const protos = mapResolver.overloadedPrototypes(word, declTokens, declDoc, declLine);
    if (protos.length < 2) return null;
    const texts = MapProcedureResolver.callArgumentTexts(word, call.line, call.position.character);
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
 */
export async function pickedPrototypeAt(
    mapResolver: MapProcedureResolver, word: string, declUri: string, declLine: number, call: CallSite,
    declaring?: { doc: TextDocument; tokens: Token[] },
): Promise<PickedPrototype | null> {
    const source = declaring ?? declaringSource(declUri, call);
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
            ?? cache.closedFileDocument(declUri, readSourceText(decodeURIComponent(declUri.replace(/^file:\/\/\/?/i, ''))));
        return { doc, tokens: cache.getTokens(doc) };
    } catch {
        return null;
    }
}
