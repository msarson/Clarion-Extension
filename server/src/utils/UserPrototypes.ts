/**
 * #967 — the prototypes of the program's own procedure of a given name, as a call in a file
 * reaches them, and from them whether a call of a built-in's name means the built-in by its
 * argument count. Shared by hover, Go to Definition and call hierarchy.
 */
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { MapProcedureResolver } from './MapProcedureResolver';
import { CrossFileResolver } from './CrossFileResolver';
import { resolveMemberHeaderTokenForUri } from './MemberHeaderResolver';
import { getLocalMapScope } from './LocalMapScopeHelper';
import { readSourceText } from './SourceText';
import { pathToCanonicalUri, toFsPath } from './UriUtils';
import { StructureDeclarationIndexer } from './StructureDeclarationIndexer';
import { BuiltinFunctionService } from './BuiltinFunctionService';
import { builtinArities, acceptsArgCount, builtinFitsInstead, callArgumentCount } from './BuiltinArity';

/** How many MEMBER modules' parent paths are remembered; the oldest goes first (#963). */
const MEMBER_PARENTS_KEPT = 64;
/**
 * A MEMBER module's parent path, by the module's uri, for the version it was read at (#963).
 * Module-level, so hover, Go to Definition, Go to Implementation, call hierarchy and signature
 * help share one memo whichever instance asks.
 */
const memberParents = new Map<string, { version: number; path: string }>();

export class UserPrototypes {
    private tokenCache = TokenCache.getInstance();

    constructor(private mapResolver: MapProcedureResolver, private crossFileResolver: CrossFileResolver) {}

    /**
     * The MEMBER parent of `document`, or null. Asked on every built-in hover meets: the parent's
     * path is remembered per version of the module (a parent not found is not), and its tokens
     * come from TokenCache, which tokenizes it once per change (#963).
     */
    async memberParentDocument(document: TextDocument): Promise<{ doc: TextDocument; tokens: Token[] } | null> {
        const remembered = memberParents.get(document.uri);
        let parentPath = remembered?.version === document.version ? remembered.path : null;
        if (!parentPath) {
            const memberToken = resolveMemberHeaderTokenForUri(this.tokenCache.getTokens(document), document.uri);
            if (!memberToken?.referencedFile) return null;
            parentPath = await this.crossFileResolver.resolveFile(memberToken.referencedFile, document.uri);
            if (!parentPath) return null;
            memberParents.delete(document.uri);
            if (memberParents.size >= MEMBER_PARENTS_KEPT) {
                memberParents.delete(memberParents.keys().next().value!);
            }
            memberParents.set(document.uri, { version: document.version, path: parentPath });
        }
        try {
            const parentUri = pathToCanonicalUri(parentPath);
            const parentDoc = this.tokenCache.closedFileDocumentFor(parentUri)
                ?? this.tokenCache.closedFileDocument(parentUri, readSourceText(parentPath));
            return { doc: parentDoc, tokens: this.tokenCache.getTokens(parentDoc) };
        } catch {
            return null;
        }
    }

    /**
     * The prototypes of procedure `word` a call in `document` reaches: this file's MAP (with its
     * INCLUDEs), the MEMBER parent's, else a MAP's INCLUDE found by the include walk. Empty when
     * the program declares no such procedure. `walkIncludes` false skips that last walk.
     */
    async prototypesFor(word: string, document: TextDocument, walkIncludes = true): Promise<string[]> {
        const tokens = this.tokenCache.getTokens(document);
        const sources: Array<{ doc: TextDocument; tokens: Token[] }> = [{ doc: document, tokens }];
        const parent = await this.memberParentDocument(document);
        if (parent) sources.push(parent);
        const containing = getLocalMapScope(document.uri)?.containingProcedure;
        const prototypes: string[] = [];
        const collect = (doc: TextDocument, docTokens: Token[], declLine: number) => {
            const protos = this.mapResolver.overloadedPrototypes(word, docTokens, doc, declLine).map(p => p.text);
            prototypes.push(...(protos.length > 0 ? protos : [doc.getText().split(/\r?\n/)[declLine] ?? '']));
        };
        for (const source of sources) {
            const decl = this.mapResolver.findMapDeclaration(word, source.tokens, source.doc, undefined, containing);
            if (!decl) continue;
            // A prototype in a file the MAP INCLUDEs is read from that file.
            const declSource = decl.uri === source.doc.uri ? source : this.documentAt(decl.uri);
            if (declSource) collect(declSource.doc, declSource.tokens, decl.range.start.line);
        }
        if (prototypes.length === 0 && walkIncludes) {
            const hit = await this.mapResolver.findDeclarationInMapIncludes(word, document, tokens, true);
            if (hit) collect(hit.doc, hit.tokens, hit.declLine);
        }
        return prototypes;
    }

    /**
     * Whether the call of `word` at `character` on `line` means the built-in by its argument
     * count: the built-in takes that many arguments and no prototype of the program's procedure
     * of that name does. Only a built-in name written as a call the built-in can take is looked
     * up further.
     */
    async builtinByArgumentCount(word: string, line: string, character: number, document: TextDocument): Promise<boolean> {
        if (!BuiltinFunctionService.getInstance().isBuiltin(word)) return false;
        // A member call (`SELF.Open(W)`, `Obj.Clip(T)`, `PRE:Clip(T)`) is the member: neither the
        // built-in nor the program's procedure.
        const before = line.slice(0, character);
        if (before.endsWith(':') || before.trimEnd().endsWith('.')) return false;
        const count = callArgumentCount(word, line, character);
        if (count === null || !builtinArities(word).some(a => acceptsArgCount(a, count))) return false;
        // #837/#649: a built-in call must not start the MAP include walk to prove a certain miss.
        // The walk runs only when the procedure index knows a procedure of this name.
        const indexed = StructureDeclarationIndexer.getInstance().findProcedure(word).length > 0;
        const prototypes = await this.prototypesFor(word, document, indexed);
        return prototypes.length > 0 && builtinFitsInstead(word, count, prototypes);
    }

    /** The document and tokens of a file a MAP INCLUDEs, or null when it cannot be read. */
    private documentAt(uri: string): { doc: TextDocument; tokens: Token[] } | null {
        try {
            const doc = this.tokenCache.closedFileDocumentFor(uri)
                ?? this.tokenCache.closedFileDocument(uri, readSourceText(toFsPath(uri)));
            return { doc, tokens: this.tokenCache.getTokens(doc) };
        } catch {
            return null;
        }
    }
}
