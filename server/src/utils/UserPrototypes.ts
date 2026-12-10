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
import { getCrossFileEpoch } from './crossFileEpoch';
import { StructureDeclarationIndexer } from './StructureDeclarationIndexer';
import { BuiltinFunctionService } from './BuiltinFunctionService';
import { builtinArities, acceptsArgCount, builtinFitsInstead, callArgumentCount } from './BuiltinArity';

/** How many MEMBER modules' parent paths are remembered; the oldest goes first (#963). */
const MEMBER_PARENTS_KEPT = 64;
/**
 * A MEMBER module's parent path, by the module's uri, for the version it was read at and the
 * cross-file epoch it was resolved in: a file created, deleted or moved, or a redirection change,
 * may resolve the MEMBER name to another file (#963).
 * Module-level, so hover, Go to Definition, Go to Implementation, call hierarchy and signature
 * help share one memo whichever instance asks.
 */
const memberParents = new Map<string, { version: number; epoch: number; path: string | null }>();

/** How many answers of the MEMBER-file MAP lookup are remembered; the oldest goes first. */
const MEMBER_MAP_LOOKUPS_KEPT = 256;
/**
 * The MEMBER-file MAP lookup's answer (the prototype's uri and line, or none), by module uri, name
 * and local MAP scope, for the module's version, the cross-file epoch it was asked in, and the
 * TokenCache stamps of the parent and of the file holding the prototype (TokenCache.textStamp).
 * The lookup resolves the parent through the redirection and reads its MAPs; a built-in's name
 * with no user prototype is asked on every hover and F12. Module-level, like memberParents.
 */
const memberMapLookups = new Map<string, { version: number; epoch: number; stamps: string; hit: { uri: string; line: number } | null }>();

export class UserPrototypes {
    private tokenCache = TokenCache.getInstance();

    constructor(private mapResolver: MapProcedureResolver, private crossFileResolver: CrossFileResolver) {}

    /**
     * The MEMBER parent of `document`, or null. Asked on every built-in hover meets: the parent's
     * path is remembered per version of the module and cross-file epoch (a parent not found too),
     * and its tokens come from TokenCache, which tokenizes it once per change (#963).
     */
    async memberParentDocument(document: TextDocument): Promise<{ doc: TextDocument; tokens: Token[] } | null> {
        const parentPath = await this.memberParentPath(document);
        if (!parentPath) return null;
        try {
            const parentUri = pathToCanonicalUri(parentPath);
            const parentDoc = this.tokenCache.closedFileDocumentFor(parentUri)
                ?? this.tokenCache.closedFileDocument(parentUri, readSourceText(parentPath));
            return { doc: parentDoc, tokens: this.tokenCache.getTokens(parentDoc) };
        } catch {
            return null;
        }
    }

    /** The path of `document`'s MEMBER parent, or null; remembered as memberParents says. */
    private async memberParentPath(document: TextDocument): Promise<string | null> {
        const version = document.version;
        const remembered = memberParents.get(document.uri);
        const epoch = getCrossFileEpoch();
        if (remembered?.version === version && remembered.epoch === epoch) return remembered.path;
        const memberToken = resolveMemberHeaderTokenForUri(this.tokenCache.getTokens(document), document.uri);
        if (!memberToken?.referencedFile) return null;
        // A parent not found is not remembered (#963): it is looked for again on the next ask, so
        // a parent created later answers without waiting for the epoch to move.
        const parentPath = await this.crossFileResolver.resolveFile(memberToken.referencedFile, document.uri);
        if (!parentPath) return null;
        // Remembered for the version asked about, and only if the module did not move meanwhile.
        if (document.version === version) {
            memberParents.delete(document.uri);
            if (memberParents.size >= MEMBER_PARENTS_KEPT) {
                memberParents.delete(memberParents.keys().next().value!);
            }
            memberParents.set(document.uri, { version, epoch, path: parentPath });
        }
        return parentPath;
    }

    /**
     * The prototypes of procedure `word` a call in `document` reaches: this file's MAP (with its
     * INCLUDEs), the MEMBER parent's, the parent's MAP that names this module, else a MAP's
     * INCLUDE found by the include walk. Empty when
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
        // The MAP that names this module in a MODULE block, wherever the parent reaches it: a MAP
        // in a file INCLUDEd outside the parent's own MAP too (#754). It reads the parent's MAPs
        // only, never the include chain, and its answer is remembered (memberMapLookups).
        if (prototypes.length === 0) {
            const found = await this.memberMapLookup(word, document, tokens, containing);
            const declSource = found ? this.documentAt(found.uri) : null;
            if (found && declSource) collect(declSource.doc, declSource.tokens, found.line);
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
        // built-in nor the program's procedure. #976's rule for the dot: only one directly against
        // the word, and not right after `)`, is a member's; in `IF x THEN y = 1.; Clip(T)` it ends the IF.
        const before = line.slice(0, character);
        if (before.endsWith(':') || (before.endsWith('.') && !before.endsWith(').'))) return false;
        const count = callArgumentCount(word, line, character);
        if (count === null || !builtinArities(word).some(a => acceptsArgCount(a, count))) return false;
        // #837/#649: a built-in call must not start the MAP include walk to prove a certain miss.
        // The walk runs only when the procedure index knows a procedure of this name. Without an
        // index, or for a prototype in a file the index does not scan, the lookups before the walk
        // still answer, and a prototype only the walk reaches leaves the call unread here: the
        // features then read it as they did before #967, never the user's count as the built-in.
        const indexed = StructureDeclarationIndexer.getInstance().findProcedure(word).length > 0;
        const prototypes = await this.prototypesFor(word, document, indexed);
        return prototypes.length > 0 && builtinFitsInstead(word, count, prototypes);
    }

    /**
     * Where the MEMBER parent's MAP that names this module declares `word`, or null; remembered
     * per module version and cross-file epoch, and while the parent and the file the prototype
     * was found in hold the text they were read at (an open, unsaved edit moves no epoch).
     */
    private async memberMapLookup(word: string, document: TextDocument, tokens: Token[], containing?: string): Promise<{ uri: string; line: number } | null> {
        const key = `${document.uri}|${word.toLowerCase()}|${containing?.toLowerCase() ?? ''}`;
        const version = document.version;
        const epoch = getCrossFileEpoch();
        const parentPath = await this.memberParentPath(document);
        const parentUri = parentPath ? pathToCanonicalUri(parentPath) : null;
        // A hit holds while the parent and the file holding the prototype keep their text. A
        // miss read files it cannot name (the parent's includes): it holds while no cache entry
        // is rewritten, and closed files move the epoch when they change on disk.
        const stampsOf = (hit: { uri: string } | null) => [
            parentUri ? this.tokenCache.textStamp(parentUri) : null,
            hit ? this.tokenCache.textStamp(hit.uri) : `rewrites:${this.tokenCache.cacheRewriteCount()}`,
        ].join('|');
        const remembered = memberMapLookups.get(key);
        if (remembered && remembered.version === version && remembered.epoch === epoch
            && remembered.stamps === stampsOf(remembered.hit)) {
            return remembered.hit;
        }
        // Taken before the lookup's awaits: an edit landing while it runs must not be stamped as
        // what it read. The file holding the prototype is known only afterwards; its stamp is
        // safe to take then while no cache entry was rewritten meanwhile.
        const rewritesBefore = this.tokenCache.cacheRewriteCount();
        const parentBefore = parentUri ? this.tokenCache.textStamp(parentUri) : null;
        const memberToken = resolveMemberHeaderTokenForUri(tokens, document.uri);
        const found = memberToken?.referencedFile
            ? await this.crossFileResolver.findMapDeclarationInMemberFile(word, memberToken.referencedFile, document, undefined, containing)
            : null;
        const hit = found ? { uri: found.location.uri, line: found.location.range.start.line } : null;
        const stamps = stampsOf(hit);
        const parentAfter = parentUri ? this.tokenCache.textStamp(parentUri) : null;
        // Remembered only when nothing moved while the lookup ran: the module at the version asked
        // about, no cache entry rewritten, and the parent as it was (or first read by the lookup
        // itself, from disk, this epoch). Not when no parent was found: one created later must
        // answer at once, as memberParentPath looks for it again (#963).
        if (parentUri && document.version === version && this.tokenCache.cacheRewriteCount() === rewritesBefore
            && (parentBefore === null || parentBefore === parentAfter)) {
            memberMapLookups.delete(key);
            if (memberMapLookups.size >= MEMBER_MAP_LOOKUPS_KEPT) memberMapLookups.delete(memberMapLookups.keys().next().value!);
            memberMapLookups.set(key, { version, epoch, stamps, hit });
        }
        return hit;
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
