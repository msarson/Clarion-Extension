/**
 * Resolves MAP procedure definitions and implementations
 * Uses DocumentStructure as single source of truth for MAP/PROCEDURE relationships
 * Supports overload resolution based on parameter types
 */

import { compiledIncludeTest } from './ConditionalIncludes'; // #807
import { Location, Position } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token, TokenType } from '../ClarionTokenizer';
import { ProcedureSignatureUtils } from './ProcedureSignatureUtils';
import { ProcedureUtils } from './ProcedureUtils';
import { CallSiteArgumentClassifier } from './CallSiteArgumentClassifier';
import { MethodOverloadResolver } from './MethodOverloadResolver';
import { DocumentStructure } from '../DocumentStructure';
import { ScopeAnalyzer } from './ScopeAnalyzer';
import { TokenCache } from '../TokenCache';
import { SolutionManager } from '../solution/solutionManager';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { TokenHelper } from './TokenHelper';
import { procedureNameRange } from './ProcedureNameRange'; // #689
import { pathToCanonicalUri } from './UriUtils';
import { resolveViaProjectRedirection, projectsOwnerFirst } from './RedirectionResolution';
import { cooperativeCheckpoint, makeTimeSlicer } from './cooperativeScan';
import { getCrossFileEpoch } from './crossFileEpoch';
import { CrossFileResolver } from './CrossFileResolver';
import { StructureDeclarationIndexer } from './StructureDeclarationIndexer';
import LoggerManager from '../logger';
import * as fsSync from 'fs';
import * as pathUtil from 'path';
import { resolveMemberHeader } from './MemberHeaderResolver';
import { readSourceText } from './SourceText'; // #879
import { logicalLine, logicalLineOf } from './ClassMemberScan'; // #853

/**
 * #711 — a module source as the server sees it: the open buffer's text as the token cache last
 * tokenized it, else disk (the shared cross-file policy, CrossFileResolver.loadExternalFileContent).
 * Reading disk for an open, edited file gave stale implementation lines, and tokenizing that text
 * under the file's uri replaced the live buffer's tokens — so the next request re-tokenized the
 * whole buffer: two full tokenizations per hover after an edit on a large module.
 */
function moduleSourceDocument(fsPath: string): TextDocument {
    const uri = pathToCanonicalUri(fsPath);
    // #937: asked for its tokens, this answers the editor's when the file is open and the
    // closed-file cache's otherwise, and registers nothing. Its text is the one that cache
    // holds: a module asked about several times in one request is read from disk once.
    const held = TokenCache.getInstance().closedFileDocumentFor(uri);
    if (held) return held;
    const text = CrossFileResolver.loadExternalFileContent(TokenCache.getInstance(), uri, fsPath);
    if (text === undefined) throw new Error(`cannot read ${fsPath}`);
    return TokenCache.getInstance().closedFileDocument(uri, text);
}

const logger = LoggerManager.getLogger("MapProcedureResolver");
logger.setLevel("error");

/**
 * #361 — walk-RESULT cache for findDeclarationInMapIncludes, keyed by
 * host+procName. The walk recursively reads + tokenizes the reachable MAP
 * include chain; on CommonLib.clw a hover over a NetTalk procedure (NetDebugTrace)
 * cost ~89s, and hovering repeatedly around a block re-paid it every time. The
 * walk result (including a NEGATIVE "no declaration reachable") is memoized here
 * and reused until the cross-file epoch bumps (the #340 watcher / #355 drift path
 * — the same invalidation every other cross-file memo uses). Module-level so it
 * survives across the per-request resolver instances.
 */
interface MapDeclWalkHit { docUri: string; declLine: number; hostPath?: string; }

/**
 * A declaration found by the MAP include walk. `hostPath` is set for a bare prototype
 * (acceptBarePrototype): the file whose MAP includes it, which is where its procedure is
 * implemented, as for a prototype written in that MAP directly.
 */
export interface MapIncludeDeclaration {
    doc: TextDocument; tokens: Token[]; declLine: number; hostPath?: string;
    /** #948 — false when the declaring file names the procedure on one line only: not overloaded. */
    overloaded?: boolean;
}
type WalkDeclaration = { doc: TextDocument; tokens: Token[]; declLine: number; bare?: true };
const mapDeclWalkCache = new Map<string, MapDeclWalkHit | null>();
let mapDeclWalkEpoch = -1;

/**
 * Per-file text facts for an include outside a MAP (outsideMapTextFacts), same epoch
 * invalidation. The walk cache above is per procedure name, so without this every new
 * name (the unresolved-call diagnostic asks for each one) re-read the text of every
 * include outside a MAP. `lowerText` is kept only for a file that has a MAP.
 */
interface OutsideMapTextFacts {
    hasMap: boolean;
    hasInclude: boolean;
    lowerText?: string;
    /** #809 — for a file with INCLUDEs but no MAP (a pass-through header): its INCLUDEs, read from the text. */
    passIncludes?: string[];
}
const outsideMapTextCache = new Map<string, OutsideMapTextFacts>();
let outsideMapTextEpoch = -1;

/**
 * #756 — resolveIncludeTarget results (from-file + name → path or null), same epoch invalidation:
 * the epoch moves when a file is created, deleted or changed on disk and when the configuration
 * changes, which is everything an INCLUDE's resolution depends on. Each walk resolved every
 * INCLUDE again with existsSync, two thirds of a lookup on a large generated module.
 */
const includeTargetCache = new Map<string, string | null>();
let includeTargetEpoch = -1;

/**
 * #756 — what the walk needs from one file, worked out once per token array instead of once per
 * procedure name: its MAP ranges, the prototype names it declares (first line wins, as the token
 * order did), and its INCLUDEs. Keyed by the token array, so an edited buffer (new tokens) is
 * summarized afresh and nothing stale is served.
 */
interface WalkRange { start: number; end: number; }
interface FileWalkSummary {
    mapRanges: WalkRange[];
    /** MapProcedure/Function tokens inside a MODULE block, by label and by value. */
    moduleDecl: Map<string, number>;
    /** The same, for MODULE blocks inside this file's own MAPs (an include outside a MAP, #754). */
    moduleDeclInMaps: Map<string, number>;
    /** A prototype outside any MODULE block (acceptBarePrototype). */
    bareDecl: Map<string, number>;
    /**
     * #948 — names written as a procedure on more than one line, counted across every kind of
     * declaration above together: overloads, or a prototype and its body. May say so of a
     * name with one prototype; never misses a name with two.
     */
    repeated: Set<string>;
    /** The file's INCLUDEs in text order; read from the text on first use. */
    includes?: Array<{ fileName: string; insideMap: boolean }>;
}
const walkSummaries = new WeakMap<Token[], FileWalkSummary>();

export class MapProcedureResolver {
    private scopeAnalyzer: ScopeAnalyzer;
    private crossFileCache?: any; // CrossFileCache type (optional to avoid circular dependency)

    constructor(crossFileCache?: any) {
        const tokenCache = TokenCache.getInstance();
        const solutionManager = SolutionManager.getInstance();
        this.scopeAnalyzer = new ScopeAnalyzer(tokenCache, solutionManager);
        this.crossFileCache = crossFileCache;
    }

    /**
     * #313 — locate a procedure's declaration inside a MODULE block of an INC that
     * is included in a MAP (the WinEvent pattern: include('winevent.inc') in the
     * PROGRAM's global MAP, module('winevent.clw') blocks inside the INC). Walks
     * INCLUDE targets from the given document AND its MEMBER parent. Shared by the
     * goto-implementation and hover call-site routes — both then run the proven
     * declaration-side resolution from the returned document/position.
     *
     * `acceptBarePrototype` also accepts a prototype that is not inside a MODULE
     * block. An included file's text becomes part of the MAP that includes it, so a
     * bare `Name PROCEDURE` there is a prototype for a procedure of the module whose
     * MAP includes it: this document, or the MEMBER parent when the INCLUDE is in the
     * parent's MAP (#649). That module is returned as `hostPath`; see
     * findImplementationForMapInclude.
     */
    public async findDeclarationInMapIncludes(
        procName: string,
        document: TextDocument,
        tokens: Token[],
        acceptBarePrototype = false
    ): Promise<MapIncludeDeclaration | null> {
        // #313 follow-up: MAP procedure names never contain dots — a dotted word is
        // member access, and running this walk for it cost 12s per hover on
        // PARENT._FindFirstBreak in a PROGRAM file (the walk exhaustively cold-loaded
        // every reachable INC before concluding "not a MAP procedure").
        if (procName.includes('.')) return null;

        // #361 — result cache (positive + NEGATIVE), epoch-invalidated. The walk
        // below is ~89s on a big NetTalk PROGRAM file; without this, hovering
        // repeatedly around a block re-pays it every time. A NEGATIVE result
        // (NetDebugTrace is not a reachable MAP proc) is exactly what needs
        // remembering — it's the common, most expensive case.
        const epoch = getCrossFileEpoch();
        if (epoch !== mapDeclWalkEpoch) {
            mapDeclWalkCache.clear();
            mapDeclWalkEpoch = epoch;
        }
        const cacheKey = `${document.uri.toLowerCase()}|${procName.toLowerCase()}${acceptBarePrototype ? '|bare' : ''}`;
        if (mapDeclWalkCache.has(cacheKey)) {
            const cached = mapDeclWalkCache.get(cacheKey)!;
            if (!cached) return null;
            // Re-derive the live doc/tokens (CrossFileCache makes this cheap) so a
            // stale document object is never handed out.
            const reloaded = await this.loadDocForWalk(
                decodeURIComponent(cached.docUri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\'));
            if (reloaded) return { doc: reloaded.document, tokens: reloaded.tokens, declLine: cached.declLine, hostPath: cached.hostPath, overloaded: this.summaryOf(reloaded.tokens).repeated.has(procName.toLowerCase()) };
            // Reload failed (file gone) — fall through to a fresh walk.
        }

        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
        const startPaths: string[] = [currentPath];

        const parentPath = await this.memberParentPathOf(tokens, currentPath);
        if (parentPath) startPaths.push(parentPath);

        // #362 — index-first POSITIVE fast-path. If the procedure index (built by a
        // cheap regex scan, a superset of the reachable includes) knows this proc
        // UNAMBIGUOUSLY, load just that ONE file and confirm it with the SAME
        // module-scoped check the walk uses — parity by construction — instead of
        // tokenizing the whole include chain. A unique hit is safe: this only runs on
        // a proc-CALL hover, so the proc is reachable, and a unique declaration IS the
        // target. Anything else (0, or >1 ambiguous, or the candidate isn't a
        // MODULE-scoped prototype) falls through to the unchanged walk — so this can
        // only speed up, never change an answer. (The negative "skip walk when the
        // index is empty" gate is deliberately NOT taken: a prototype could live in an
        // INCLUDEd .clw the SDI doesn't scan, and the walk must still find it.)
        const procHits = StructureDeclarationIndexer.getInstance().findProcedure(procName);
        // #483 — a unique hit is only "the target" if THIS file can reach it. The index
        // scans .inc/.equ only, so when two projects share a name and one declares it
        // in its PROGRAM's own MAP (never indexed) while the other uses a callout INC
        // (indexed, and visible through shared redirection paths), the lone hit is the
        // OTHER project's. Reject it and let the walk — which starts from this file
        // and its parent — find the right prototype. `undefined` (graph knows nothing
        // about the file) keeps the fast path, so no-solution mode is unchanged.
        // #483 follow-up — with PROGRAM MAPs indexed, a name declared by several projects
        // has several hits; the one THIS file can reach is still unambiguous.
        const frg = FileRelationshipGraph.getInstance();
        const reachableHits = procHits.length === 1
            ? procHits.filter(h => frg.isDeclarationReachableFrom(h.filePath, currentPath) !== false)
            : procHits.filter(h => frg.isDeclarationReachableFrom(h.filePath, currentPath) === true);
        if (reachableHits.length === 1) {
            const loaded = await this.loadDocForWalk(reachableHits[0].filePath);
            if (loaded) {
                const fastLine = this.findModuleScopedProcDeclLine(loaded.tokens, procName.toLowerCase());
                if (fastLine !== null) {
                    logger.info(`✅ #362: index fast-path — ${procName} in ${pathUtil.basename(reachableHits[0].filePath)}:${fastLine}`);
                    mapDeclWalkCache.set(cacheKey, { docUri: loaded.document.uri, declLine: fastLine });
                    return { doc: loaded.document, tokens: loaded.tokens, declLine: fastLine, overloaded: this.summaryOf(loaded.tokens).repeated.has(procName.toLowerCase()) };
                }
            }
        }

        const visited = new Set<string>();
        for (const start of startPaths) {
            const hit = await this.findModuleDeclarationInIncludesOf(start, procName, visited, 0, /* mapScopedRoot */ true, acceptBarePrototype);
            if (hit) {
                const hostPath = hit.bare ? start : undefined;
                mapDeclWalkCache.set(cacheKey, { docUri: hit.doc.uri, declLine: hit.declLine, hostPath });
                return { doc: hit.doc, tokens: hit.tokens, declLine: hit.declLine, hostPath, overloaded: this.summaryOf(hit.tokens).repeated.has(procName.toLowerCase()) };
            }
        }
        mapDeclWalkCache.set(cacheKey, null);
        return null;
    }

    /**
     * The implementation of a procedure declared where findDeclarationInMapIncludes found it.
     * A MODULE-block prototype names its source file, so the search starts from the
     * declaration. A bare prototype names none: its procedure is in the module whose MAP
     * includes it (`hostPath`), so the search runs from that module's MAP, as for a prototype
     * written there directly. That module is the MEMBER parent when the INCLUDE sits in the
     * parent's MAP; the procedure is then in the parent, not in the calling module (#649).
     */
    public async findImplementationForMapInclude(
        procName: string,
        hit: MapIncludeDeclaration
    ): Promise<Location | null> {
        const declLineText = hit.doc.getText({
            start: { line: hit.declLine, character: 0 },
            end: { line: hit.declLine, character: Number.MAX_SAFE_INTEGER }
        });
        if (!hit.hostPath) {
            return this.findProcedureImplementation(
                procName, hit.tokens, hit.doc, { line: hit.declLine, character: 0 },
                declLineText, TokenCache.getInstance().getStructure(hit.doc));
        }
        const host = await this.loadDocForWalk(hit.hostPath);
        if (!host) return null;
        const structure = TokenCache.getInstance().getStructure(host.document);
        // Any line inside one of the host's MAPs: with no MODULE block naming the procedure,
        // the search is the in-file one, whichever MAP it starts from.
        const map = structure.getMapBlocks().find(m => m.finishesAt !== undefined && m.finishesAt > m.line + 1);
        if (!map) return null;
        return this.findProcedureImplementation(
            procName, host.tokens, host.document, { line: map.line + 1, character: 0 },
            declLineText, structure);
    }

    /**
     * #362 — the walk's declaration test, extracted so the index fast-path and the
     * walk agree by construction: a MapProcedure/Function token named `nameLower`
     * that sits INSIDE a MODULE block. Returns the 0-based line, or null.
     * `withinOwnMaps` limits the MODULE blocks to those inside the file's own MAPs (#754).
     * Read from the file's walk summary (#756).
     */
    private findModuleScopedProcDeclLine(tokens: Token[], nameLower: string, withinOwnMaps = false): number | null {
        const summary = this.summaryOf(tokens);
        return (withinOwnMaps ? summary.moduleDeclInMaps : summary.moduleDecl).get(nameLower) ?? null;
    }

    /**
     * A prototype in a MAP-included file that is not inside a MODULE block. Tokenized
     * on its own, such a line is a GlobalProcedure; anything inside a CLASS or
     * INTERFACE has a method subtype and is excluded.
     */
    private findBareProcDeclLine(tokens: Token[], nameLower: string): number | null {
        return this.summaryOf(tokens).bareDecl.get(nameLower) ?? null;
    }

    /**
     * #756 — a file's walk summary (see FileWalkSummary), built on first use for this token array.
     * A declaration is a MapProcedure/Function token, by label or value, strictly inside a MODULE
     * block; `moduleDeclInMaps` counts only MODULE blocks strictly inside one of the file's MAPs.
     * The first token in order wins a name, as the token searches this replaces did.
     */
    private summaryOf(tokens: Token[]): FileWalkSummary {
        const known = walkSummaries.get(tokens);
        if (known) return known;
        const ranges = (keyword: string): WalkRange[] => tokens
            .filter(t => t.type === TokenType.Structure && t.value.toUpperCase() === keyword && t.finishesAt !== undefined)
            .map(t => ({ start: t.line, end: t.finishesAt! }));
        const mapRanges = ranges('MAP');
        const modules = ranges('MODULE');
        const inside = (line: number, within: WalkRange[]) => within.some(r => line > r.start && line < r.end);
        const modulesInMaps = modules.filter(m => inside(m.start, mapRanges));
        const moduleDecl = new Map<string, number>();
        const moduleDeclInMaps = new Map<string, number>();
        const bareDecl = new Map<string, number>();
        const repeated = new Set<string>();
        const add = (to: Map<string, number>, name: string | undefined, line: number) => {
            if (name) {
                const key = name.toLowerCase();
                if (!to.has(key)) to.set(key, line);
            }
        };
        // One record of every line that may declare a name, whichever map above holds it: a
        // MODULE-block prototype and a bare one of the same name are two prototypes (#948).
        // An indented `Name(...)` is a prototype inside a MAP or MODULE block; in a file with
        // no MAP of its own, an included one, it is a prototype anywhere.
        const firstLine = new Map<string, number>();
        const blocks = [...mapRanges, ...modules];
        for (const t of tokens) {
            if (t.subType === TokenType.MapProcedure || t.subType === TokenType.GlobalProcedure ||
                (t.type === TokenType.Function && (mapRanges.length === 0 || inside(t.line, blocks)))) {
                for (const name of [t.label, t.value]) {
                    if (!name) continue;
                    const key = name.toLowerCase();
                    const first = firstLine.get(key);
                    if (first === undefined) firstLine.set(key, t.line);
                    else if (first !== t.line) repeated.add(key);
                }
            }
            if ((t.subType === TokenType.MapProcedure || t.type === TokenType.Function) && modules.length > 0 && inside(t.line, modules)) {
                add(moduleDecl, t.label, t.line);
                add(moduleDecl, t.value, t.line);
                if (inside(t.line, modulesInMaps)) {
                    add(moduleDeclInMaps, t.label, t.line);
                    add(moduleDeclInMaps, t.value, t.line);
                }
            }
            if (t.subType === TokenType.GlobalProcedure || t.subType === TokenType.MapProcedure) add(bareDecl, t.label, t.line);
        }
        const summary: FileWalkSummary = { mapRanges, moduleDecl, moduleDeclInMaps, bareDecl, repeated };
        walkSummaries.set(tokens, summary);
        return summary;
    }

    /** #756 — a file's INCLUDEs in text order, each marked inside or outside the file's MAPs. Read once per summary. */
    private includesOf(summary: FileWalkSummary, content: string, filePath: string | null = null): Array<{ fileName: string; insideMap: boolean }> {
        if (summary.includes) return summary.includes;
        const lineStarts = [0];
        for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) lineStarts.push(i + 1);
        const offsetToLine = (offset: number): number => {
            let lo = 0, hi = lineStarts.length - 1;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
            }
            return lo;
        };
        const includes: Array<{ fileName: string; insideMap: boolean }> = [];
        const includePattern = /INCLUDE\s*\(\s*['"]([^'"]+)['"]/gi;
        const compiled = compiledIncludeTest(filePath, content); // #807
        let match: RegExpExecArray | null;
        while ((match = includePattern.exec(content)) !== null) {
            const line = offsetToLine(match.index);
            if (!compiled.atLine(line)) continue;
            includes.push({ fileName: match[1], insideMap: summary.mapRanges.some(r => line > r.start && line < r.end) });
        }
        summary.includes = includes;
        return includes;
    }

    /**
     * The MEMBER parent of a module: its literal MEMBER header, or the header of the
     * include shim that is its first statement (MemberHeaderResolver), resolved from
     * the file the MEMBER line is written in.
     */
    private async memberParentPathOf(tokens: Token[], filePath: string): Promise<string | null> {
        const header = resolveMemberHeader(tokens, filePath, {
            resolveInclude: (fileName, from) => this.resolveIncludeTarget(fileName, from)
        });
        if (!header) return null;
        return this.resolveIncludeTarget(TokenHelper.normalizeMemberFilename(header.token.referencedFile!), header.hostFile);
    }

    /**
     * Cheap pre-check before tokenizing an include that sits outside a MAP. Only a file
     * with a MAP statement can declare anything (MAP is a keyword, never a label, so it
     * is indented), and it can answer for `nameLower` only if its text names it or it
     * has INCLUDEs of its own for the walk to follow. A large API header with a MAP is
     * therefore tokenized only when a call to one of its procedures is looked up.
     *
     * #809 — a file with no MAP but INCLUDEs of its own is a pass-through (`'pass'`): a
     * header whose only job is to include the one that carries the MAP. Its own text
     * declares nothing, so it is never tokenized; the walk follows its INCLUDEs from the
     * text (`passIncludes`), each again an include outside a MAP.
     */
    private outsideMapIncludeRole(filePath: string, nameLower: string): 'map' | 'pass' | null {
        const facts = this.outsideMapTextFacts(filePath);
        if (!facts.hasMap) return facts.hasInclude ? 'pass' : null;
        return facts.hasInclude || facts.lowerText!.includes(nameLower) ? 'map' : null;
    }

    private outsideMapTextFacts(filePath: string): OutsideMapTextFacts {
        const epoch = getCrossFileEpoch();
        if (epoch !== outsideMapTextEpoch) {
            outsideMapTextCache.clear();
            outsideMapTextEpoch = epoch;
        }
        const key = filePath.toLowerCase();
        let facts = outsideMapTextCache.get(key);
        if (!facts) {
            const text = CrossFileResolver.loadExternalFileContent(
                TokenCache.getInstance(), pathToCanonicalUri(filePath), filePath);
            const hasMap = text !== undefined && /^[ \t]+MAP\b/im.test(text);
            const hasInclude = text !== undefined && /INCLUDE\s*\(/i.test(text);
            facts = {
                hasMap,
                hasInclude,
                lowerText: hasMap ? text!.toLowerCase() : undefined
            };
            if (!hasMap && hasInclude) {
                // A file without a MAP has no MAP ranges: every INCLUDE in it sits outside one.
                const noMap: FileWalkSummary = { mapRanges: [], moduleDecl: new Map(), moduleDeclInMaps: new Map(), bareDecl: new Map(), repeated: new Set() };
                facts.passIncludes = this.includesOf(noMap, text!, filePath).map(i => i.fileName);
            }
            outsideMapTextCache.set(key, facts);
        }
        return facts;
    }

    /**
     * Same-dir → redirection resolution for an INCLUDE/MEMBER filename (owner-first, #328),
     * memoized per cross-file epoch (#756).
     */
    private resolveIncludeTarget(fileName: string, fromPath: string): string | null {
        const epoch = getCrossFileEpoch();
        if (epoch !== includeTargetEpoch) {
            includeTargetCache.clear();
            includeTargetEpoch = epoch;
        }
        const key = `${fromPath.toLowerCase()}|${fileName.toLowerCase()}`;
        const known = includeTargetCache.get(key);
        if (known !== undefined) return known;
        const sameDir = pathUtil.join(pathUtil.dirname(fromPath), fileName);
        const resolved = fsSync.existsSync(sameDir) ? sameDir : resolveViaProjectRedirection(fileName, fromPath);
        includeTargetCache.set(key, resolved);
        return resolved;
    }

    /** Load a file's document + tokens, via CrossFileCache when available. */
    private async loadDocForWalk(filePath: string): Promise<{ document: TextDocument; tokens: Token[] } | null> {
        if (this.crossFileCache) {
            const cached = await this.crossFileCache.getOrLoadDocument(filePath);
            if (cached) return { document: cached.document, tokens: cached.tokens };
        }
        try {
            const doc = moduleSourceDocument(filePath); // #711 — the open buffer, not disk
            return { document: doc, tokens: TokenCache.getInstance().getTokens(doc) };
        } catch {
            return null;
        }
    }

    /** #313 — recursive INCLUDE walk for a declaration inside a MODULE block. Bounded + cooperative. */
    private async findModuleDeclarationInIncludesOf(
        fromPath: string,
        procName: string,
        visited: Set<string>,
        depth = 0,
        mapScopedRoot = false,
        acceptBarePrototype = false,
        passThrough = false
    ): Promise<WalkDeclaration | null> {
        if (depth > 4) return null;
        const key = fromPath.toLowerCase();
        if (visited.has(key)) return null;
        visited.add(key);
        if (await cooperativeCheckpoint(visited.size, undefined, 5)) return null;

        // #809 — a pass-through header (no MAP, only INCLUDEs) is walked from its text alone.
        const includes = passThrough
            ? (this.outsideMapTextFacts(fromPath).passIncludes ?? []).map(fileName => ({ fileName, insideMap: false }))
            : await this.tokenizedIncludesOf(fromPath);
        if (!includes) return null;
        return this.findDeclarationAmongIncludes(includes, fromPath, procName, visited, depth, mapScopedRoot, acceptBarePrototype);
    }

    private async tokenizedIncludesOf(fromPath: string): Promise<Array<{ fileName: string; insideMap: boolean }> | null> {
        const from = await this.loadDocForWalk(fromPath);
        if (!from) return null;
        // #756 — the file's INCLUDEs and MAP ranges come from its walk summary, worked out once.
        return this.includesOf(this.summaryOf(from.tokens), from.document.getText(),
            decodeURIComponent(from.document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\'));
    }

    private async findDeclarationAmongIncludes(
        includes: Array<{ fileName: string; insideMap: boolean }>,
        fromPath: string,
        procName: string,
        visited: Set<string>,
        depth: number,
        mapScopedRoot: boolean,
        acceptBarePrototype: boolean
    ): Promise<WalkDeclaration | null> {
        // #313 follow-up: at the ROOT files, only INCLUDEs that sit INSIDE a MAP block
        // can carry MODULE prototype blocks — walking every include of a PROGRAM file
        // (equates, class headers, …) multiplied the walk by an order of magnitude for
        // guaranteed misses. Files reached FROM a MAP include are MAP content
        // throughout, so the restriction only applies to map-scoped files (the roots,
        // and an INC that carries its own MAP — below).
        //
        // The one exception: an include OUTSIDE a MAP whose file holds its own MAP
        // (`MAP / MODULE('SomeLib') / … / END / END` — how a DLL usually ships its
        // prototypes, included in the global data section). Such a file is only loaded
        // when a cheap text check finds a MAP in it and the name (or INCLUDEs to follow),
        // so the guard above keeps its cost. #809 — the MAP file may sit one or more
        // includes further down, behind a header without a MAP that only includes it;
        // such a pass-through is followed from its text and never tokenized.
        const nameLower = procName.toLowerCase();

        // #361 — the inner loop below loads (and, cold, tokenizes) EVERY include of
        // this file with no yield between them; a big NetTalk chain blocked the event
        // loop ~38s in one stretch. Yield whenever a time budget elapses so the
        // editor stays responsive even on a cold, slow walk.
        const timeSlice = makeTimeSlicer();

        for (const include of includes) {
            const outsideMap = mapScopedRoot && !include.insideMap;
            const incPath = this.resolveIncludeTarget(include.fileName, fromPath);
            if (!incPath || visited.has(incPath.toLowerCase())) continue;
            if (outsideMap) {
                const role = this.outsideMapIncludeRole(incPath, nameLower);
                if (role === null) continue;
                if (role === 'pass') {
                    const through = await this.findModuleDeclarationInIncludesOf(
                        incPath, procName, visited, depth + 1, /* mapScopedRoot */ true, acceptBarePrototype, /* passThrough */ true);
                    if (through) return through;
                    continue;
                }
            }

            await timeSlice(); // #361 — keep the loop responsive across include loads
            const inc = await this.loadDocForWalk(incPath);
            if (!inc) continue;

            // Declaration = MapProcedure/Function token with our name, inside a MODULE block
            // (for an include outside a MAP: a MODULE block inside the file's own MAP).
            const moduleLine = outsideMap
                ? this.findModuleScopedProcDeclLine(inc.tokens, nameLower, /* withinOwnMaps */ true)
                : this.findModuleScopedProcDeclLine(inc.tokens, nameLower);
            const bareLine = moduleLine === null && !outsideMap && acceptBarePrototype
                ? this.findBareProcDeclLine(inc.tokens, nameLower)
                : null;
            const declLine = moduleLine ?? bareLine;
            if (declLine !== null) {
                logger.info(`✅ #313: declaration of ${procName} found in MAP-included ${pathUtil.basename(incPath)}:${declLine}`);
                return { doc: inc.document, tokens: inc.tokens, declLine, ...(bareLine !== null ? { bare: true } : {}) };
            }

            const nested = await this.findModuleDeclarationInIncludesOf(incPath, procName, visited, depth + 1, outsideMap, acceptBarePrototype);
            if (nested) return nested;
        }
        return null;
    }

    /**
     * Fast extraction of MODULE block containing a specific procedure from file content
     * Avoids tokenizing entire file by searching for procedure name first
     * @param content File content
     * @param procName Procedure name to search for
     * @returns Object with extracted text and line range, or null if not found
     */
    /**
     * 🚀 PERFORMANCE: Extract MODULE block containing a specific procedure declaration
     * Strategy: Find procedure declaration line, then search UPWARD to find enclosing MODULE
     * This handles multiple procedures in one MODULE and nested MODULEs correctly
     * 
     * @param content File content to search
     * @param procName Procedure name to find
     * @returns Extracted MODULE block with adjusted line numbers, or null if not found
     */
    private extractModuleBlockForProcedure(content: string, procName: string): { text: string; startLine: number; endLine: number } | null {
        const lines = content.split(/\r?\n/);
        
        // Step 1: Find the procedure IMPLEMENTATION (not DLL declaration)
        // Matches both formats:
        //   ProcedureName    PROCEDURE(params)     (column 0)
        //                    ProcedureName PROCEDURE(params)  (indented)
        //   ProcedureName    FUNCTION(params)      (both are valid in Clarion)
        // BUT excludes DLL declarations like: ProcedureName FUNCTION(...),DLL
        const procPattern = new RegExp(
            `^\\s*${procName}\\s+(?:PROCEDURE|FUNCTION)`,
            'im'
        );
        
        let procLineNum = -1;
        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            
            // Skip comments
            if (trimmed.startsWith('!')) {
                continue;
            }
            
            // Check if line matches procedure pattern
            if (procPattern.test(lines[i])) {
                const upperLine = lines[i].toUpperCase();
                
                // Skip if this is a DLL declaration (has ,DLL attribute)
                if (upperLine.includes(',DLL')) {
                    logger.info(`⏭️ Skipping DLL declaration at line ${i}: ${lines[i].trim()}`);
                    continue;
                }
                
                procLineNum = i;
                logger.info(`🎯 Found procedure ${procName} implementation at line ${i}`);
                break;
            }
        }
        
        if (procLineNum === -1) {
            logger.info(`⚠️ Procedure ${procName} implementation not found in file (may only have DLL declaration)`);
            return null;
        }
        
        // Step 2: Search UPWARD from procLineNum to find enclosing MODULE
        let moduleStartLine = -1;
        let depth = 0; // Track structure nesting depth
        
        for (let i = procLineNum - 1; i >= 0; i--) {
            const trimmed = lines[i].trim();
            const upperLine = trimmed.toUpperCase();
            
            // Skip comments and empty lines
            if (upperLine.startsWith('!') || trimmed === '') {
                continue;
            }
            
            // Look for structure closings (END or .)
            if (upperLine === 'END' || upperLine.startsWith('END ') || upperLine.startsWith('END!') || upperLine === '.') {
                depth++;
            }
            
            // Look for MODULE opening
            if (upperLine.startsWith('MODULE(')) {
                if (depth === 0) {
                    // Found our MODULE! (at the correct nesting level)
                    moduleStartLine = i;
                    logger.info(`✅ Found enclosing MODULE at line ${i}`);
                    break;
                } else {
                    // This MODULE belongs to an outer structure
                    depth--;
                }
            }
            
            // Look for other structure openings that increase depth
            if (upperLine.startsWith('MAP') || upperLine.startsWith('GROUP') || 
                upperLine.startsWith('QUEUE') || upperLine.startsWith('RECORD') ||
                upperLine.startsWith('CLASS') || upperLine.startsWith('INTERFACE')) {
                if (depth > 0) {
                    depth--;
                }
            }
        }
        
        if (moduleStartLine === -1) {
            logger.info(`⚠️ No enclosing MODULE found for procedure ${procName}`);
            return null;
        }
        
        // Step 3: Find MODULE end (search DOWN from moduleStart)
        let moduleEndLine = -1;
        depth = 1; // We're inside the MODULE
        
        for (let i = moduleStartLine + 1; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            const upperLine = trimmed.toUpperCase();
            
            // Skip comments
            if (upperLine.startsWith('!')) {
                continue;
            }
            
            // Look for structure openings
            if (upperLine.startsWith('MODULE(') || upperLine.startsWith('MAP') || 
                upperLine.startsWith('GROUP') || upperLine.startsWith('QUEUE') ||
                upperLine.startsWith('RECORD') || upperLine.startsWith('CLASS') ||
                upperLine.startsWith('INTERFACE')) {
                depth++;
            }
            
            // Look for structure closings
            if (upperLine === 'END' || upperLine.startsWith('END ') || upperLine.startsWith('END!') || upperLine === '.') {
                depth--;
                if (depth === 0) {
                    moduleEndLine = i;
                    logger.info(`✅ Found MODULE end at line ${i}`);
                    break;
                }
            }
        }
        
        if (moduleEndLine === -1) {
            logger.info(`⚠️ Could not find MODULE end for procedure ${procName}`);
            return null;
        }
        
        // Step 4: Extract the MODULE block
        const extractedLines = lines.slice(moduleStartLine, moduleEndLine + 1);
        const extractedText = extractedLines.join('\n');
        
        logger.info(`🚀 Extracted MODULE block: ${extractedLines.length} lines (${extractedText.length} chars)`);
        
        return {
            text: extractedText,
            startLine: moduleStartLine,
            endLine: moduleEndLine
        };
    }

    /**
     * #946 — the body of `procName` among a module's tokens that `declarationSignature` asks
     * for. Overloads share a name, so the module holds a body for each; the first with the
     * name is the body of one of them only. A prototype picks the body whose parameter list
     * is its own; a raw call line (#248) picks by the kinds of its arguments. With one body,
     * no signature, or no body that matches, the first: the answer there has always been.
     * `lines` is asked for only when the name has two bodies or more.
     */
    private pickBody(procName: string, moduleTokens: Token[], lines: () => string[], declarationSignature?: string): Token | undefined {
        const nameLower = procName.toLowerCase();
        const bodies = moduleTokens.filter(t =>
            t.subType === TokenType.GlobalProcedure && t.label?.toLowerCase() === nameLower);
        if (bodies.length < 2 || !declarationSignature) return bodies[0];

        const text = lines();
        const signatures = bodies.map(body => logicalLine(text, body.line).trim()); // a continued header whole
        const byCall = this.pickCandidateByCallArgs(procName, declarationSignature, moduleTokens, signatures);
        if (byCall >= 0) return bodies[byCall];

        // A prototype may be written `Name(types)`, with no keyword. Only a line that starts
        // with the name can be one, and a call written as a statement starts the same way: its
        // arguments then match a body only if they are spelled as that body's parameter types.
        const escaped = procName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const mayBePrototype = ProcedureUtils.containsProcedureKeyword(declarationSignature) ||
            new RegExp(`^\\s*${escaped}\\s*\\(`, 'i').test(declarationSignature);
        if (mayBePrototype) {
            const declParams = ProcedureSignatureUtils.extractParameterTypes(declarationSignature.trim());
            const match = bodies.find((_body, i) => ProcedureSignatureUtils.parametersMatch(
                declParams, ProcedureSignatureUtils.extractImplementationParameterTypes(signatures[i], true)));
            if (match) return match;
        }
        return bodies[0];
    }

    /** pickBody over a module source as the server sees it: the open buffer, else disk (#711). */
    private bodyInModuleSource(procName: string, fsPath: string, declarationSignature?: string): Token | undefined {
        const moduleDocument = moduleSourceDocument(fsPath);
        return this.pickBody(procName, TokenCache.getInstance().getTokens(moduleDocument),
            () => moduleDocument.getText().split(/\r?\n/), declarationSignature);
    }

    /**
     * #248: when the "signature" callers pass is actually a raw CALL-SITE line
     * (`x = Rep(4)` — no PROCEDURE/FUNCTION keyword), pick the overload by
     * classifying the call's ARGUMENTS, exactly like the other overload consumers.
     * The legacy extractParameterTypes path required the text to start with
     * `name(` or contain `PROCEDURE(...)`, so a mid-line call yielded [] — which
     * then "exactly matched" a zero-parameter overload.
     *
     * @returns matched candidate index, or -1 when the line isn't a call to
     *   `procName` / the args don't disambiguate (callers keep their existing
     *   conservative fallbacks).
     */
    private pickCandidateByCallArgs(
        procName: string,
        maybeCallLine: string,
        tokens: Token[],
        candidateSignatures: string[]
    ): number {
        // A line containing PROCEDURE/FUNCTION is a genuine signature — not a call.
        if (ProcedureUtils.containsProcedureKeyword(maybeCallLine)) return -1;
        if (candidateSignatures.length < 2) return -1;

        const segments = MapProcedureResolver.callArgumentTexts(procName, maybeCallLine);
        if (!segments) return -1;

        const classifier = new CallSiteArgumentClassifier();
        const args = segments.map(s => classifier.classifyArgumentText(s, tokens));
        const result = new MethodOverloadResolver().findOverloadByArgClassifications(
            args, candidateSignatures);
        return (!result.matchedAll && result.matchedIndex >= 0) ? result.matchedIndex : -1;
    }

    /**
     * The argument texts of a call to `procName` on a line, an omitted argument as an empty
     * text holding its position (#250); null when the line holds no complete call. With
     * `atCharacter`, the call whose name covers that column (#881: `Fmt(S) & Fmt(N)`);
     * otherwise, or when none does, the first. A name inside a string is not a call.
     * Only the one line is read: a call continued with `|` returns null.
     * Shared by the sync pick above and the hover's typed pick (#881).
     */
    public static callArgumentTexts(procName: string, maybeCallLine: string, atCharacter?: number): string[] | null {
        const escaped = procName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const callRe = new RegExp(`\\b${escaped}\\s*\\(`, 'ig');
        const insideString = (index: number) => (maybeCallLine.slice(0, index).match(/'/g)?.length ?? 0) % 2 === 1;
        let callMatch: RegExpExecArray | null = null;
        for (let m = callRe.exec(maybeCallLine); m !== null; m = callRe.exec(maybeCallLine)) {
            if (insideString(m.index)) continue;
            callMatch ??= m;
            if (atCharacter !== undefined && atCharacter >= m.index && atCharacter <= m.index + procName.length) {
                callMatch = m;
                break;
            }
        }
        if (!callMatch) return null;

        // Extract the balanced-paren argument text (Clarion strings are '...' with '' escapes).
        const openIdx = callMatch.index + callMatch[0].length - 1;
        let depth = 0, inString = false, closeIdx = -1;
        for (let i = openIdx; i < maybeCallLine.length; i++) {
            const ch = maybeCallLine[i];
            if (inString) {
                if (ch === "'") inString = false; // '' re-enters on the next quote
                continue;
            }
            if (ch === "'") { inString = true; continue; }
            if (ch === '(') depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0) { closeIdx = i; break; }
            }
        }
        if (closeIdx < 0) return null;
        const argText = maybeCallLine.substring(openIdx + 1, closeIdx);

        // Split top-level commas (depth- and string-aware); keep empty segments —
        // omitted args hold their position (#250).
        const segments: string[] = [];
        let current = '', segDepth = 0, segInString = false;
        for (const ch of argText) {
            if (segInString) {
                current += ch;
                if (ch === "'") segInString = false;
                continue;
            }
            if (ch === "'") { segInString = true; current += ch; continue; }
            if (ch === '(') segDepth++;
            else if (ch === ')') segDepth--;
            if (ch === ',' && segDepth === 0) { segments.push(current); current = ''; continue; }
            current += ch;
        }
        if (current.trim() !== '' || segments.length > 0) segments.push(current);
        return segments;
    }

    /**
     * #881 — the prototypes in a declaring file that overload the one on `declLine`: the same
     * name declared into the same scope, each with its line text. The one on `declLine` is
     * included, in order.
     */
    public overloadedPrototypes(procName: string, declTokens: Token[], declDoc: TextDocument, declLine: number): Array<{ line: number; text: string }> {
        const lower = procName.toLowerCase();
        const named = (t: Token) => t.label?.toLowerCase() === lower || t.value.toLowerCase() === lower;
        const ranges = (keyword: string) => declTokens
            .filter(t => t.type === TokenType.Structure && t.value.toUpperCase() === keyword && t.finishesAt !== undefined)
            .map(t => ({ start: t.line, end: t.finishesAt!, scope: t.parent }));
        const maps = ranges('MAP');
        const blocks = [...maps, ...ranges('MODULE')];
        const inside = (line: number, r: { start: number; end: number }) => line > r.start && line < r.end;
        // A prototype is a MapProcedure, or an indented `Name(...)` (a Function token) inside a
        // MAP or MODULE block. The same Function token anywhere else is a call to the procedure.
        const isPrototype = (t: Token) => named(t) &&
            (t.subType === TokenType.MapProcedure || (t.type === TokenType.Function && blocks.some(r => inside(t.line, r))));

        let lines: number[];
        if (maps.length === 0) {
            // A file with no MAP of its own is an included one: its text is part of the MAP that
            // includes it, so every line there that declares the name is a prototype of that MAP,
            // in a MODULE block or bare (#948).
            // A `Name PROCEDURE` with its CODE is a body, in whatever file.
            const declares = (t: Token) => isPrototype(t) ||
                (named(t) && t.subType === TokenType.GlobalProcedure && !t.executionMarker);
            if (!declTokens.some(t => t.line === declLine && declares(t))) return [];
            lines = declTokens.filter(declares).map(t => t.line);
        } else {
            // In a file with a MAP of its own, a `Name PROCEDURE` outside it is an implementation.
            const own = declTokens.find(t => t.line === declLine && isPrototype(t));
            if (!own) return [];
            // Overloads share a scope: a same-named prototype in another procedure's local MAP
            // declares another procedure, while two MAPs of the one PROGRAM, module or procedure
            // declare into the same scope (#948).
            const map = maps.filter(r => inside(own.line, r)).sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
            const sameScope = map ? maps.filter(r => r.scope === map.scope) : [];
            lines = declTokens
                .filter(t => isPrototype(t) && (map ? sameScope.some(r => inside(t.line, r)) : !maps.some(r => inside(t.line, r))))
                .map(t => t.line);
        }
        // A prototype continued with `|` is read whole (#948): from its first line alone the
        // parameter list never closes, and two such overloads cannot be told apart. Each is
        // read by its own lines; the document's text is not split.
        return [...new Set(lines)].sort((a, b) => a - b).map(line => ({ line, text: logicalLineOf(declDoc, line) }));
    }

    /**
     * Finds MAP procedure declaration for a PROCEDURE implementation
     * Searches for MapProcedure tokens or Function tokens inside MAP blocks
     * NOW INCLUDES tokens from MAP INCLUDE files
     * Supports overload resolution based on parameter types
     * @param procName Procedure name
     * @param tokens Document tokens
     * @param document Text document
     * @param implementationSignature Optional implementation signature for overload matching
     * @param containingProcedure Optional — when set, only search MAP blocks inside this procedure (local MAP scope)
     */
    public findMapDeclaration(
        procName: string, 
        tokens: Token[], 
        document: TextDocument,
        implementationSignature?: string,
        containingProcedure?: string,
        /** #948 — set to how many prototypes of the name the lookup met: one means not overloaded. */
        found?: { prototypes?: number }
    ): Location | null {
        logger.info(`Looking for MAP declaration for procedure: ${procName}`);

        if (!tokens || tokens.length === 0) {
            logger.info(`No tokens available`);
            return null;
        }

        // #353/#354 — the former debug block here ran a full-document
        // TokenHelper.findTokens({value:'MAP'}) scan (O(token count)) plus a
        // per-token log forEach, purely to feed logger.info calls the "error"
        // log level discards. On a 68k-token program that scan + string-building
        // ran on EVERY hover/F12 — part of the ~700ms per-interaction floor. The
        // authoritative lookup below (findMapStructures) is the only scan needed.
        const mapStructures = TokenHelper.findMapStructures(tokens);

        if (mapStructures.length === 0) {
            logger.info(`No MAP blocks found`);
            return null;
        }

        // Collect all candidate declarations
        const candidates: Array<{ token: Token, signature: string, lineText?: string }> = [];

        // The MAPs this lookup may search (local-MAP scoping applied once).
        const eligibleMaps = mapStructures.filter(mapToken => {
            if (mapToken.finishesAt === undefined) return false;
            // When containingProcedure is specified, only search MAPs whose immediate
            // parent in the token tree is the named procedure (local MAP scope).
            if (containingProcedure) {
                const mapParent = mapToken.parent;
                const parentLabel = mapParent?.label ?? mapParent?.value;
                if (!parentLabel || parentLabel.toUpperCase() !== containingProcedure.toUpperCase()) {
                    logger.info(`⏭️ Skipping MAP at line ${mapToken.line} — parent is '${parentLabel}', not '${containingProcedure}'`);
                    return false;
                }
            }
            return true;
        });

        // #484 — two passes. The document's OWN MAP tokens first: a generated app
        // declares every procedure in its PROGRAM's MAP, and expanding that MAP's
        // INCLUDEs meant tokenising every header it pulls in (app1's MAP INCLUDEs a
        // 5,992-line library source) on the first hover / F12 — ~1.7s — for a
        // prototype sitting right there in the document. The expansion now runs
        // only when the document itself does not declare the name.
        const passes: Array<{ label: string; tokensFor: (mapToken: Token) => Token[] }> = [
            { label: 'direct', tokensFor: m => TokenHelper.findTokens(tokens, { afterLine: m.line, beforeLine: m.finishesAt! }) },
            { label: 'including INCLUDEs', tokensFor: m => this.scopeAnalyzer.getMapTokensWithIncludes(m, document, tokens) },
        ];
        // #948 — every line met that may declare the name, a bare prototype in an included file
        // too, which is no candidate here: the count that says whether the name is overloaded.
        const lowerName = procName.toLowerCase();
        const declaringLines = new Set<string>();
        for (const pass of passes) {
        if (candidates.length > 0) break;
        declaringLines.clear();
        for (const mapToken of eligibleMaps) {
            const mapStartLine = mapToken.line;

            logger.info(`🗺️ Searching MAP at line ${mapStartLine} (${pass.label})...`);
            const tokensInMap = pass.tokensFor(mapToken);
            logger.info(`📋 Found ${tokensInMap.length} total tokens in MAP (${pass.label})`);

            // Look for MapProcedure tokens or Function tokens matching our procedure name.
            // The WHOLE name: an indented prototype's value is its name, so a prefix test
            // let `Log` match `LogViewer` and outrank the real global `Log` in hover.
            for (const t of tokensInMap) {
                if (t.label?.toLowerCase() === lowerName || (t.type === TokenType.Function && t.value.toLowerCase() === lowerName)) {
                    declaringLines.add(`${t.sourceFile ?? ''}|${t.line}`);
                }
                const isMatch = (t.subType === TokenType.MapProcedure && 
                                 (t.label?.toLowerCase() === procName.toLowerCase() || 
                                  t.value.toLowerCase() === procName.toLowerCase())) ||
                                (t.type === TokenType.Function && 
                                 t.value.toLowerCase() === procName.toLowerCase());
                
                if (isMatch) {
                    // Get the full line as signature
                    // If token is from an INCLUDE, get content from the INCLUDE file
                    let signature: string;
                    let lineText: string | undefined; // #689
                    let sourceUri: string;
                    
                    if (t.sourceFile && t.sourceContext?.isFromInclude) {
                        // Token is from an INCLUDE file
                        logger.info(`   Token found in INCLUDE file: ${t.sourceFile}`);
                        sourceUri = pathToCanonicalUri(t.sourceFile); // #251
                        
                        // Read the INCLUDE file to get the signature
                        try {
                            const fs = require('fs');
                            const content = readSourceText(t.sourceFile);
                            const lines = content.split('\n');
                            lineText = lines[t.line]?.replace(/\r$/, '');
                            signature = lines[t.line]?.trim() || '';
                        } catch (error) {
                            logger.info(`   ⚠️ Could not read INCLUDE file: ${error}`);
                            signature = t.value;
                        }
                    } else {
                        // Token is from the current document
                        sourceUri = document.uri;
                        const content = document.getText();
                        const lines = content.split('\n');
                        lineText = lines[t.line]?.replace(/\r$/, '');
                        signature = lines[t.line].trim();
                    }
                    
                    candidates.push({ token: t, signature, lineText });
                    logger.info(`✅ Found MAP declaration candidate at line ${t.line}: ${signature}`);
                    if (t.sourceFile) {
                        logger.info(`   📁 Source: ${t.sourceFile}`);
                    }
                }
            }
        }
        }

        if (candidates.length === 0) {
            logger.info(`No MAP declaration found for ${procName}`);
            return null;
        }
        if (found) found.prototypes = Math.max(candidates.length, declaringLines.size);

        // If only one candidate, return it
        if (candidates.length === 1) {
            const candidate = candidates[0];
            const targetUri = candidate.token.sourceFile && candidate.token.sourceContext?.isFromInclude
                ? pathToCanonicalUri(candidate.token.sourceFile) // #251
                : document.uri;
            
            logger.info(`Found single MAP declaration for ${procName} at line ${candidate.token.line}`);
            if (candidate.token.sourceFile) {
                logger.info(`   📁 Location: ${targetUri}`);
            }
            
            return Location.create(targetUri, procedureNameRange(candidate.token, candidate.lineText));
        }

        // Multiple candidates - use overload resolution
        logger.info(`Found ${candidates.length} overloaded MAP declarations for ${procName}`);

        // #248: callers routinely pass the raw CALL-SITE line here — pick the overload
        // by classifying the call's arguments before attempting signature-vs-signature
        // matching (which mis-fired on call lines: [] "matched" a 0-param overload).
        if (implementationSignature) {
            const picked = this.pickCandidateByCallArgs(
                procName, implementationSignature, tokens, candidates.map(c => c.signature));
            if (picked >= 0) {
                const candidate = candidates[picked];
                const targetUri = candidate.token.sourceFile && candidate.token.sourceContext?.isFromInclude
                    ? pathToCanonicalUri(candidate.token.sourceFile) // #251
                    : document.uri;
                logger.info(`✅ [#248] Call-args matched MAP decl at line ${candidate.token.line}`);
                return Location.create(targetUri, procedureNameRange(candidate.token, candidate.lineText));
            }
        }

        // If implementation signature provided, try type matching
        if (implementationSignature && ProcedureUtils.containsProcedureKeyword(implementationSignature)) {
            const implParams = ProcedureSignatureUtils.extractImplementationParameterTypes(implementationSignature, candidates.length > 1);
            logger.info(`Implementation parameter types: [${implParams.join(', ')}]`);
            
            for (const candidate of candidates) {
                const declParams = ProcedureSignatureUtils.extractParameterTypes(candidate.signature);
                logger.info(`Declaration at line ${candidate.token.line} parameter types: [${declParams.join(', ')}]`);
                
                if (ProcedureSignatureUtils.parametersMatch(implParams, declParams)) {
                    const targetUri = candidate.token.sourceFile && candidate.token.sourceContext?.isFromInclude
                        ? pathToCanonicalUri(candidate.token.sourceFile) // #251
                        : document.uri;
                    
                    logger.info(`✅ Found exact type match at line ${candidate.token.line}`);
                    if (candidate.token.sourceFile) {
                        logger.info(`   📁 Location: ${targetUri}`);
                    }
                    
                    return Location.create(targetUri, procedureNameRange(candidate.token, candidate.lineText));
                }
            }
            
            logger.info(`No exact type match found, returning first candidate`);
        }

        // Fallback to first candidate
        const firstCandidate = candidates[0];
        const targetUri = firstCandidate.token.sourceFile && firstCandidate.token.sourceContext?.isFromInclude
            ? pathToCanonicalUri(firstCandidate.token.sourceFile) // #251
            : document.uri;
        
        logger.info(`Returning first MAP declaration at line ${firstCandidate.token.line}`);
        if (firstCandidate.token.sourceFile) {
            logger.info(`   📁 Location: ${targetUri}`);
        }
        
        return Location.create(targetUri, procedureNameRange(firstCandidate.token, firstCandidate.lineText));
    }

    /**
     * Finds PROCEDURE implementation for a MAP declaration
     * Position must be inside a MAP block
     * Supports overload resolution based on parameter types
     * @param procName Procedure name
     * @param tokens Document tokens
     * @param document Text document
     * @param position Position in MAP declaration
     * @param declarationSignature Optional declaration signature for overload matching
     * @param documentStructure Optional pre-built DocumentStructure (for performance)
     */
    public async findProcedureImplementation(
        procName: string, 
        tokens: Token[], 
        document: TextDocument, 
        position: Position,
        declarationSignature?: string,
        documentStructure?: DocumentStructure
    ): Promise<Location | null> {
        logger.info(`Looking for implementation of ${procName} from position ${position.line}`);

        if (!tokens || tokens.length === 0) {
            logger.info(`No tokens available`);
            return null;
        }

        // Check if we're inside a PROCEDURE/ROUTINE block - if so, skip MAP logic
        // (we're in actual code, not in a MAP declaration section)
        // NOTE: Exclude ClarionDocument (PROGRAM/MODULE) since MAP declarations are inside those
        const procedureBlocks = TokenHelper.findTokens(tokens, {
            subType: TokenType.GlobalProcedure,
            beforeLine: position.line + 1,
            afterLine: position.line - 1
        }).filter(t => 
            t.finishesAt !== undefined &&
            t.finishesAt >= position.line
        );

        logger.info(`Checking if position ${position.line} is inside PROCEDURE/PROGRAM block. Found ${procedureBlocks.length} blocks containing this position`);
        if (procedureBlocks.length > 0) {
            logger.info(`Position ${position.line} is inside a PROCEDURE/ROUTINE/PROGRAM block (line ${procedureBlocks[0].line}-${procedureBlocks[0].finishesAt}), not a MAP declaration`);
            return null;
        }

        // Check if position is inside a MAP block using DocumentStructure.
        // #258: production call sites now pass the CACHED structure via `documentStructure`
        // (previously all omitted it, re-processing the shared cache tokens on every
        // hover/F12/Ctrl+F12). The build-from-passed-tokens fallback remains for direct
        // callers (tests) whose tokens are authoritative and may not be cache-backed.
        const docStructure = documentStructure || new DocumentStructure(tokens);
        if (!documentStructure) {
            docStructure.process();
        }
        
        // Special case: If the document is an INCLUDE file (has MODULE at top level without MAP)
        // and position is on a procedure declaration, find implementation via MODULE
        const isInMap = docStructure.isInMapBlock(position.line);
        const isIncludeFile = !isInMap;
        
        if (isIncludeFile) {
            logger.info(`Position ${position.line} is not inside a MAP block - checking if this is an INCLUDE file`);
            
            // Look for MODULE blocks in this file
            const moduleBlocks = TokenHelper.findTokens(tokens, {
                type: TokenType.Structure,
                value: 'MODULE'
            }).filter(t => t.referencedFile);
            
            if (moduleBlocks.length > 0) {
                logger.info(`   Found ${moduleBlocks.length} MODULE block(s) with referencedFile in this file`);
                
                // Check if the position is within any MODULE block (position could be on declaration inside MODULE)
                for (const moduleBlock of moduleBlocks) {
                    const moduleToken = moduleBlock;
                    logger.info(`   Checking MODULE('${moduleToken.referencedFile}') at line ${moduleToken.line}, finishesAt ${moduleToken.finishesAt}`);
                    
                    // Check if position is within this MODULE block
                    if (position.line >= moduleToken.line && 
                        moduleToken.finishesAt !== undefined && 
                        position.line <= moduleToken.finishesAt) {
                        
                        logger.info(`   Position ${position.line} is within MODULE block - this is an INCLUDE file`);
                        
                        // Find if the position is on a procedure declaration in this MODULE block
                        const procAtPosition = tokens.find(t =>
                            t.line === position.line &&
                            (t.subType === TokenType.MapProcedure || t.type === TokenType.Function) &&
                            (t.label?.toLowerCase() === procName.toLowerCase() || 
                             t.value.toLowerCase() === procName.toLowerCase())
                        );
                        
                        if (procAtPosition && moduleToken.referencedFile) {
                            logger.info(`   Position is on procedure declaration ${procName}, searching in MODULE file ${moduleToken.referencedFile}`);
                            const externalImpl = await this.findImplementationInModuleFile(
                                procName,
                                moduleToken.referencedFile,
                                document,
                                declarationSignature
                            );
                            if (externalImpl) {
                                return externalImpl;
                            }
                            logger.info(`   No implementation found in MODULE file`);
                        }
                    }
                }
            }
            
            logger.info(`Position ${position.line} is not inside a MAP block and not a MODULE INCLUDE file`);
            return null;
        }

        // Get MAP blocks for MODULE lookup
        const mapBlocks = docStructure.getMapBlocks();
        const mapBlock = mapBlocks.find(m =>
            m.line < position.line &&
            m.finishesAt !== undefined &&
            m.finishesAt > position.line
        );

        if (!mapBlock) {
            logger.info(`Could not find MAP block containing position ${position.line}`);
            return null;
        }
        
        // #484 — the document's own tokens first. In a generated app the prototype
        // AND its MODULE('x.clw') block are both in the PROGRAM's MAP, so expanding
        // the MAP's INCLUDEs (tokenising every header — app1's MAP pulls in a
        // 5,992-line library source, ~1s) proved nothing the document did not
        // already say. Keyed by NAME, as the expanded walk below is, because
        // `position` may carry an INCLUDE file's line number when the declaration
        // came from a header.
        const nameLower = procName.toLowerCase();
        const namesProc = (t: Token) =>
            (t.subType === TokenType.MapProcedure || t.type === TokenType.Function) &&
            (t.label?.toLowerCase() === nameLower || t.value.toLowerCase() === nameLower);
        const inDocModule = tokens.find(m =>
            m.type === TokenType.Structure && m.value.toUpperCase() === 'MODULE' && !!m.referencedFile &&
            m.finishesAt !== undefined && m.line >= mapBlock.line && m.finishesAt <= (mapBlock.finishesAt ?? Infinity) &&
            tokens.some(p => p.line > m.line && p.line < m.finishesAt! && namesProc(p)));
        if (inDocModule?.referencedFile) {
            logger.info(`   #484: ${procName} is declared in this document's MODULE('${inDocModule.referencedFile}') — no INCLUDE expansion`);
            const externalImpl = await this.findImplementationInModuleFile(
                procName, inDocModule.referencedFile, document, declarationSignature);
            if (externalImpl) return externalImpl;
        }
        // A prototype directly in this document's MAP, outside any MODULE, belongs to
        // this source module (Language Reference, MODULE: a MODULE "contains the
        // prototypes for the PROCEDUREs contained in the sourcefile") — the
        // implementation search below is in-file and needs no expansion either.
        const inDocPrototype = tokens.some(p =>
            p.line > mapBlock.line && p.line < (mapBlock.finishesAt ?? Infinity) && namesProc(p));

        // Get all tokens from MAP including INCLUDEs to find MODULE references
        const tokensInMap = (inDocModule || inDocPrototype)
            ? []
            : this.scopeAnalyzer.getMapTokensWithIncludes(mapBlock, document, tokens);
        logger.info(`   📋 Got ${tokensInMap.length} tokens from MAP (including INCLUDEs)`);
        
        // Find the MODULE block that contains the current position
        // When checking tokens from INCLUDE files, we need to look for MODULE tokens
        // that might reference the implementation file
        const moduleBlocks = tokensInMap.filter(t =>
            t.type === TokenType.Structure &&
            t.value.toUpperCase() === 'MODULE'
        );
        
        logger.info(`   Found ${moduleBlocks.length} MODULE blocks in MAP`);
        
        // Look for MODULE with referencedFile that matches our procedure
        for (const moduleBlock of moduleBlocks) {
            // Find the MODULE keyword token (with referencedFile) 
            const moduleTokens = tokensInMap.filter(t =>
                t.line === moduleBlock.line &&
                t.value.toUpperCase() === 'MODULE' &&
                t.referencedFile
            );
            
            if (moduleTokens.length > 0) {
                const moduleToken = moduleTokens[0];
                logger.info(`   MODULE('${moduleToken.referencedFile}') found at line ${moduleToken.line}`);
                
                // Check if the procedure we're looking for is declared within this MODULE block
                const proceduresInModule = tokensInMap.filter(t =>
                    t.line > moduleBlock.line &&
                    t.line < (moduleBlock.finishesAt || Infinity) &&
                    (t.subType === TokenType.MapProcedure || t.type === TokenType.Function) &&
                    (t.label?.toLowerCase() === procName.toLowerCase() || 
                     t.value.toLowerCase() === procName.toLowerCase())
                );
                
                if (proceduresInModule.length > 0 && moduleToken.referencedFile) {
                    logger.info(`   Found procedure ${procName} in MODULE block, searching external file`);
                    const externalImpl = await this.findImplementationInModuleFile(
                        procName, 
                        moduleToken.referencedFile,
                        document,
                        declarationSignature
                    );
                    if (externalImpl) {
                        return externalImpl;
                    }
                    logger.info(`   No implementation found in MODULE file`);
                }
            }
        }
        
        logger.info(`   No MODULE reference found for procedure, searching current file`);

        // Find all GlobalProcedure implementations with matching name in current file
        const candidates: Array<{ token: Token, signature: string, lineText?: string }> = [];
        
        const implementations = TokenHelper.findTokens(tokens, {
            subType: TokenType.GlobalProcedure
        }).filter(t => t.label?.toLowerCase() === procName.toLowerCase());

        if (implementations.length === 0) {
            logger.info(`No implementation found for ${procName}`);
            return null;
        }

        // Collect signatures for all implementations
        const content = document.getText();
        const lines = content.split(/\r?\n/);

        for (const impl of implementations) {
            const signature = logicalLine(lines, impl.line).trim(); // a continued header whole
            candidates.push({ token: impl, signature });
            logger.info(`Found implementation candidate at line ${impl.line}: ${signature}`);
        }

        // If only one candidate, return it
        if (candidates.length === 1) {
            const impl = candidates[0].token;
            logger.info(`Found single implementation for ${procName} at line ${impl.line}`);
            return Location.create(document.uri, procedureNameRange(impl));
        }

        // Multiple candidates - use overload resolution
        logger.info(`Found ${candidates.length} overloaded implementations for ${procName}`);

        // #248: callers routinely pass the raw CALL-SITE line here — pick the overload
        // by classifying the call's arguments before signature-vs-signature matching.
        if (declarationSignature) {
            const picked = this.pickCandidateByCallArgs(
                procName, declarationSignature, tokens, candidates.map(c => c.signature));
            if (picked >= 0) {
                const candidate = candidates[picked];
                logger.info(`✅ [#248] Call-args matched implementation at line ${candidate.token.line}`);
                return Location.create(document.uri, procedureNameRange(candidate.token, candidate.lineText));
            }
        }

        // If declaration signature provided, try type matching
        if (declarationSignature && ProcedureUtils.containsProcedureKeyword(declarationSignature)) {
            const declParams = ProcedureSignatureUtils.extractParameterTypes(declarationSignature);
            logger.info(`Declaration parameter types: [${declParams.join(', ')}]`);
            
            for (const candidate of candidates) {
                const implParams = ProcedureSignatureUtils.extractImplementationParameterTypes(candidate.signature, candidates.length > 1);
                logger.info(`Implementation at line ${candidate.token.line} parameter types: [${implParams.join(', ')}]`);
                
                if (ProcedureSignatureUtils.parametersMatch(declParams, implParams)) {
                    logger.info(`✅ Found exact type match at line ${candidate.token.line}`);
                    return Location.create(document.uri, procedureNameRange(candidate.token, candidate.lineText));
                }
            }
            
            logger.info(`No exact type match found, returning first candidate`);
        }

        // Fallback to first candidate
        const impl = candidates[0].token;
        logger.info(`Returning first implementation at line ${impl.line}`);
        return Location.create(document.uri, procedureNameRange(impl));
    }

    /**
     * Search for procedure implementation in external MODULE file
     * Uses RedirectionParser to resolve file path
     * @param procName Procedure name to find
     * @param moduleFile Filename from MODULE('filename')
     * @param document Current document (for path resolution context)
     * @param declarationSignature Optional signature for overload matching
     */
    private async findImplementationInModuleFile(
        procName: string,
        moduleFile: string,
        document: TextDocument,
        declarationSignature?: string
    ): Promise<Location | null> {
        try {
            const fs = await import('fs');
            const path = await import('path');
            
            // Try to resolve the file path using redirection
            const SolutionManager = (await import('../solution/solutionManager')).SolutionManager;
            const solutionManager = SolutionManager.getInstance();
            
            let resolvedPath: string | null = null;
            // #328: owner-first base for every redirection lookup in this walk
            const fromFsPath328 = decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');

            // #299: MODULE('X.DLL') / MODULE('X.LIB') is an external-library identifier (docs:
            // "may contain any unique identifier"), typically another project in this solution.
            // The old flow required redirection to resolve the PHYSICAL binary before trying the
            // source-project fallback — a DLL that isn't built (or whose output dir isn't in the
            // RED paths) dead-ended F12 even though every needed source file is in the solution.
            // Go straight from the library basename to its main source (ACMUTILS.DLL →
            // acmutils.clw); the existing MAP-walk below then follows the real MODULE('x.clw').
            // #313 (docs: MODULE — "specify MEMBER source file"): the sourcefile string
            // routinely OMITS the extension — the Language Reference's own example is
            // MODULE('Loadit') for loadit.clw, and shipped headers do the same
            // (MODULE('cwHH') in cwhh.inc). An extensionless name that resolves as
            // '<name>.clw' is a source module; only names that DON'T are treated as
            // external-library identifiers ("may contain any unique identifier" — the
            // #292/#299 case). Previously extname('cwHH')==='' routed straight into the
            // external-library branch and hard-returned null.
            let effectiveModuleFile = moduleFile;
            const moduleExt = path.extname(moduleFile).toLowerCase();
            let isSourceModule = ['.clw', '.inc', '.equ', '.eq', '.int'].includes(moduleExt);
            if (moduleExt === '') {
                const clwCandidate = `${moduleFile}.clw`;
                let clwResolved = resolveViaProjectRedirection(clwCandidate, fromFsPath328) !== null; // #328 owner-first
                if (!clwResolved) {
                    const currentDir = path.dirname(decodeURIComponent(document.uri.replace('file:///', '')).replace(/\//g, '\\'));
                    clwResolved = fs.existsSync(path.join(currentDir, clwCandidate));
                }
                if (clwResolved) {
                    logger.info(`✅ #313: extensionless MODULE('${moduleFile}') resolves as source module ${clwCandidate}`);
                    effectiveModuleFile = clwCandidate;
                    isSourceModule = true;
                }
            }
            if (!isSourceModule && solutionManager && solutionManager.solution) {
                const libBase = path.basename(moduleFile, path.extname(moduleFile)).toLowerCase();
                for (const proj of solutionManager.solution.projects) {
                    const mainFile = (proj.sourceFiles || []).find(sf =>
                        sf?.name && sf.name.toLowerCase() === `${libBase}.clw`);
                    if (mainFile) {
                        const fullPath = path.join(proj.path, mainFile.relativePath);
                        if (fs.existsSync(fullPath)) {
                            logger.info(`✅ #299: external-library MODULE '${moduleFile}' mapped to main source ${fullPath}`);
                            resolvedPath = fullPath;
                            break;
                        }
                    }
                }
                if (!resolvedPath) {
                    logger.info(`❌ #299: no project main source found for external-library MODULE '${moduleFile}'`);
                    return null;
                }
            }

            // Try solution-wide redirection first
            if (!resolvedPath && solutionManager && solutionManager.solution) {
                for (const project of projectsOwnerFirst(fromFsPath328)) { // #328 owner-first
                    const redirectionParser = project.getRedirectionParser();
                    const resolved = redirectionParser.findFile(effectiveModuleFile);
                    logger.info(`RedirectionParser.findFile('${effectiveModuleFile}') returned:`, resolved);
                    if (resolved && typeof resolved.path === 'string' && fs.existsSync(resolved.path)) {
                        resolvedPath = String(resolved.path);
                        logger.info(`✅ Resolved MODULE file via redirection: ${resolvedPath}`);
                        
                        // Check immediately if this is a DLL/LIB (before any file operations)
                        const ext = path.extname(resolvedPath).toLowerCase();
                        if (ext === '.dll' || ext === '.lib') {
                            logger.info(`⚠️ Resolved to compiled binary (${ext}), searching for source file instead`);
                            
                            // Try to find the source file in other projects
                            // Strategy: Find the main CLW file for this DLL (e.g., CommonLib.clw for COMMONLIB.DLL)
                            // That file will have a MAP which declares where the procedure is implemented
                            const actualExt = path.extname(resolvedPath);
                            const baseName = path.basename(resolvedPath, actualExt);
                            logger.info(`🔍 Looking for main source file with base name: "${baseName}" (ext: "${ext}", from: "${resolvedPath}")`);
                            logger.info(`📚 Total projects in solution: ${solutionManager.solution.projects.length}`);
                            let sourceFound = false;
                            
                            for (const proj of solutionManager.solution.projects) {
                                logger.info(`   🏗️ Checking project: ${proj.name} at ${proj.path}`);
                                const sourceFiles = proj.sourceFiles || [];
                                
                                // Look for exact match first: CommonLib.clw for COMMONLIB.DLL
                                const mainFile = sourceFiles.find(sf => {
                                    if (!sf || !sf.name) return false;
                                    if (!sf.name.toLowerCase().endsWith('.clw')) return false;
                                    
                                    const sfBase = path.basename(sf.name, path.extname(sf.name)).toLowerCase();
                                    const searchBase = baseName.toLowerCase();
                                    return sfBase === searchBase;
                                });
                                
                                if (mainFile) {
                                    const fullPath = path.join(proj.path, mainFile.relativePath);
                                    if (fs.existsSync(fullPath)) {
                                        logger.info(`   ✅ Found main source file: ${mainFile.name}`);
                                        resolvedPath = fullPath;
                                        sourceFound = true;
                                        break;
                                    }
                                }
                            }
                            
                            if (!sourceFound) {
                                logger.info(`❌ No main source file found for ${baseName}, cannot search in compiled binary`);
                                return null;
                            }
                        }
                        
                        break;
                    }
                }
            }
            
            // Fallback to relative path from current document
            if (!resolvedPath) {
                const currentDir = path.dirname(decodeURIComponent(document.uri.replace('file:///', '')).replace(/\//g, '\\'));
                const relativePath = path.join(currentDir, effectiveModuleFile);
                if (fs.existsSync(relativePath)) {
                    resolvedPath = path.resolve(relativePath);
                    logger.info(`✅ Resolved MODULE file via relative path: ${resolvedPath}`);
                }
            }

            if (!resolvedPath) {
                logger.info(`❌ Could not resolve MODULE file: ${effectiveModuleFile}`);
                return null;
            }
            
            // At this point, resolvedPath points to a source CLW file
            logger.debug(`📖 Loading source file: ${resolvedPath}`);
            
            // Use cache if available, otherwise read from disk
            let content: string;
            if (this.crossFileCache) {
                const cached = await this.crossFileCache.getOrLoadDocument(resolvedPath);
                if (cached) {
                    content = cached.document.getText();
                } else {
                    content = readSourceText(resolvedPath);
                }
            } else {
                content = readSourceText(resolvedPath);
            }
            
            // 🚀 PERFORMANCE: Try fast extraction first - only tokenize the MODULE block we need
            const extracted = this.extractModuleBlockForProcedure(content, procName);
            
            if (extracted) {
                logger.info(`🚀 Fast extraction: Found MODULE block (${extracted.text.length} chars) at lines ${extracted.startLine}-${extracted.endLine}`);
                
                // Check if the extracted block starts with MODULE('xxx.CLW')
                const firstLine = extracted.text.split(/\r?\n/)[0];
                const moduleMatch = firstLine.match(/MODULE\s*\(\s*'([^']+\.CLW)'\s*\)/i);
                
                if (moduleMatch) {
                    // Direct MODULE reference to a CLW file - resolve and search for implementation
                    const clwFile = moduleMatch[1];
                    logger.info(`🎯 Extracted MODULE references CLW file: ${clwFile}`);
                    
                    const solutionManager = SolutionManager.getInstance();
                    if (solutionManager && solutionManager.solution) {
                        for (const proj of projectsOwnerFirst(fromFsPath328)) { // #328 owner-first
                            const redirectionParser = proj.getRedirectionParser();
                            const resolved = redirectionParser.findFile(clwFile);
                            if (resolved && resolved.path && fs.existsSync(resolved.path)) {
                                logger.info(`✅ Resolved CLW file: ${resolved.path}`);
                                // #711 — the open buffer, not disk. #946 — the body the prototype asks for.
                                const impl = this.bodyInModuleSource(procName, resolved.path, declarationSignature);
                                
                                if (impl) {
                                    logger.info(`✅ Found implementation in ${path.basename(resolved.path)} at line ${impl.line}`);
                                    return Location.create(pathToCanonicalUri(resolved.path), procedureNameRange(impl)); // #251
                                }
                                
                                logger.info(`⚠️ Implementation not found in ${path.basename(resolved.path)}`);
                                break;
                            }
                        }
                    }
                    
                    logger.info(`⚠️ Could not resolve or find implementation in ${clwFile}`);
                    return null;
                }
                
                // Otherwise, tokenize the extracted block and look for MAP structure
                const ClarionTokenizer = (await import('../ClarionTokenizer')).ClarionTokenizer;
                const tokenizer = new ClarionTokenizer(extracted.text);
                const moduleTokens = tokenizer.tokenize();
                
                // Adjust line numbers in tokens to match original file
                moduleTokens.forEach(t => {
                    if (typeof t.line === 'number') {
                        t.line += extracted.startLine;
                    }
                });
                
                // Find the MAP in the extracted block
                const DocumentStructure = (await import('../DocumentStructure')).DocumentStructure;
                const docStructure = new DocumentStructure(moduleTokens);
                const mapBlocks = docStructure.getMapBlocks();
                
                if (mapBlocks.length > 0) {
                    // Search in the MAP for the procedure declaration
                    const mapTokens = this.scopeAnalyzer.getMapTokensWithIncludes(
                        mapBlocks[0],
                        { uri: pathToCanonicalUri(resolvedPath), getText: () => extracted.text } as TextDocument, // #251
                        moduleTokens
                    );
                    
                    // Find the procedure in the MAP
                    const procTokens = mapTokens.filter(t =>
                        (t.subType === TokenType.MapProcedure || t.subType === TokenType.Function) &&
                        t.label?.toLowerCase() === procName.toLowerCase()
                    );
                    
                    if (procTokens.length > 0) {
                        const procToken = procTokens[0];
                        logger.info(`✅ Found procedure ${procName} declaration in MAP at line ${procToken.line}`);
                        
                        // Find the MODULE token that contains this procedure
                        const moduleTokenInMap = mapTokens.find(t =>
                            t.value.toUpperCase() === 'MODULE' &&
                            t.referencedFile &&
                            t.line < procToken.line
                        );
                        
                        if (moduleTokenInMap?.referencedFile) {
                            logger.info(`🎯 Procedure is in MODULE('${moduleTokenInMap.referencedFile}')`);
                            logger.info(`📄 MODULE references a CLW file, searching for direct implementation`);
                            
                            // Resolve the CLW file
                            const solutionManager = SolutionManager.getInstance();
                            if (solutionManager && solutionManager.solution) {
                                for (const proj of projectsOwnerFirst(fromFsPath328)) { // #328 owner-first
                                    const redirectionParser = proj.getRedirectionParser();
                                    const resolved = redirectionParser.findFile(moduleTokenInMap.referencedFile);
                                    if (resolved && resolved.path && fs.existsSync(resolved.path)) {
                                        logger.info(`✅ Resolved CLW file: ${resolved.path}`);
                                        // #711 — the open buffer, not disk. #946 — the body the prototype asks for.
                                        const impl = this.bodyInModuleSource(procName, resolved.path, declarationSignature);
                                        
                                        if (impl) {
                                            logger.info(`✅ Found implementation in ${path.basename(resolved.path)} at line ${impl.line}`);
                                            return Location.create(pathToCanonicalUri(resolved.path), procedureNameRange(impl)); // #251
                                        }
                                        
                                        logger.info(`⚠️ Implementation not found in ${path.basename(resolved.path)}`);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                
                // Fast extraction didn't find the implementation - return null instead of falling through
                logger.info(`⚠️ Fast extraction found MAP but no implementation for ${procName}`);
                return null;
            }
            
            // Fallback: Use full tokenization if fast extraction failed
            logger.info(`⚠️ Fast extraction failed, falling back to full tokenization`);
            const fileUri = pathToCanonicalUri(resolvedPath);
            const tokenCache = TokenCache.getInstance();
            const moduleDocument = tokenCache.closedFileDocument(fileUri, content); // #937
            const moduleTokens = tokenCache.getTokens(moduleDocument);
            const moduleLines = () => content.split(/\r?\n/);

            // Find the MAP in this file
            const DocumentStructure = (await import('../DocumentStructure')).DocumentStructure;
            const docStructure = new DocumentStructure(moduleTokens);
            const mapBlocks = docStructure.getMapBlocks();
            
            if (mapBlocks.length === 0) {
                logger.info(`⚠️ No MAP found in ${path.basename(resolvedPath)}, searching for procedure directly`);
                // Fallback: search for procedure implementation directly in this file
                const impl = this.pickBody(procName, moduleTokens, moduleLines, declarationSignature);
                
                if (impl) {
                    logger.info(`✅ Found implementation directly in file at line ${impl.line}`);
                    return Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(impl)); // #251
                }
                
                logger.info(`No implementation found for ${procName}`);
                return null;
            }
            
            // #484 — the file MODULE('x.clw') names is where the implementation lives;
            // look for its column-0 label BEFORE expanding this module's own MAP (which
            // INCLUDEs its callout headers). The expansion below is for the rare
            // delegation shape where the module's MAP re-declares the procedure under
            // yet another MODULE.
            const directImpl = this.pickBody(procName, moduleTokens, moduleLines, declarationSignature);
            if (directImpl) {
                logger.info(`✅ #484: direct implementation in ${path.basename(resolvedPath)} at line ${directImpl.line} — no MAP expansion`);
                return Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(directImpl)); // #251
            }

            logger.info(`📋 Found MAP in ${path.basename(resolvedPath)}, searching for procedure declaration`);
            const mapBlock = mapBlocks[0];

            // Get all tokens from the MAP (including INCLUDEs)
            const mapTokens = this.scopeAnalyzer.getMapTokensWithIncludes(
                mapBlock, 
                { uri: pathToCanonicalUri(resolvedPath), getText: () => content } as TextDocument, // #251
                moduleTokens
            );
            
            logger.info(`📊 Got ${mapTokens.length} tokens from MAP (including INCLUDEs)`);
            
            // Find the procedure declaration in the MAP
            const procDeclarations = mapTokens.filter(t =>
                (t.subType === TokenType.MapProcedure || t.type === TokenType.Function) &&
                (t.label?.toLowerCase() === procName.toLowerCase() || 
                 t.value.toLowerCase() === procName.toLowerCase())
            );
            
            if (procDeclarations.length === 0) {
                logger.info(`⚠️ Procedure ${procName} not declared in MAP of ${path.basename(resolvedPath)}`);
                logger.info(`   Searching for direct implementation in file (may be declared in parent PROGRAM's MODULE block)`);
                
                // Fallback: The procedure might be declared in the parent file's MODULE block
                // but implemented directly in this file
                const impl = this.pickBody(procName, moduleTokens, moduleLines, declarationSignature);
                
                if (impl) {
                    logger.info(`✅ Found direct implementation in file at line ${impl.line}`);
                    return Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(impl)); // #251
                }
                
                return null;
            }
            
            logger.info(`✅ Found procedure ${procName} declaration in MAP at line ${procDeclarations[0].line}`);
            
            // Find which MODULE block contains this procedure declaration
            const moduleBlocks = mapTokens.filter(t =>
                t.type === TokenType.Structure &&
                t.value.toUpperCase() === 'MODULE'
            );
            
            for (const modBlock of moduleBlocks) {
                const isInModule = procDeclarations.some(proc =>
                    proc.line > modBlock.line &&
                    (modBlock.finishesAt === undefined || proc.line < modBlock.finishesAt)
                );
                
                if (isInModule) {
                    // Find the MODULE token with referencedFile
                    const moduleToken = mapTokens.find(t =>
                        t.line === modBlock.line &&
                        t.value.toUpperCase() === 'MODULE' &&
                        t.referencedFile
                    );
                    
                    if (moduleToken && moduleToken.referencedFile) {
                        logger.info(`🎯 Procedure is in MODULE('${moduleToken.referencedFile}')`);
                        
                        // Check if this is a CLW file (direct implementation) or DLL (needs further resolution)
                        const refFile = moduleToken.referencedFile.toLowerCase();
                        if (refFile.endsWith('.clw')) {
                            // This is a source file - look for direct implementation
                            logger.info(`📄 MODULE references a CLW file, searching for direct implementation`);
                            
                            // Resolve the CLW file path using solutionManager
                            if (solutionManager && solutionManager.solution) {
                                for (const proj of projectsOwnerFirst(fromFsPath328)) { // #328 owner-first
                                    const redirectionParser = proj.getRedirectionParser();
                                    const resolved = redirectionParser.findFile(moduleToken.referencedFile);
                                    if (resolved && resolved.path && fs.existsSync(resolved.path)) {
                                        logger.info(`✅ Resolved CLW file: ${resolved.path}`);
                                        // #711 — the open buffer, not disk. #946 — the body the prototype asks for.
                                        const impl = this.bodyInModuleSource(procName, resolved.path, declarationSignature);
                                        
                                        if (impl) {
                                            logger.info(`✅ Found implementation in ${path.basename(resolved.path)} at line ${impl.line}`);
                                            return Location.create(pathToCanonicalUri(resolved.path), procedureNameRange(impl)); // #251
                                        }
                                        
                                        logger.info(`⚠️ Implementation not found in ${path.basename(resolved.path)}`);
                                        break;
                                    }
                                }
                            }
                        } else {
                            // This is a DLL/LIB - recursively resolve
                            return await this.findImplementationInModuleFile(
                                procName,
                                moduleToken.referencedFile,
                                { uri: pathToCanonicalUri(resolvedPath), getText: () => content } as TextDocument, // #251
                                declarationSignature
                            );
                        }
                    }
                }
            }
            
            // If not in a MODULE, look for direct implementation in this file
            const impl = this.pickBody(procName, moduleTokens, moduleLines, declarationSignature);
            if (!impl) {
                logger.info(`No implementation found in MODULE file for ${procName}`);
                return null;
            }
            logger.info(`Found implementation in MODULE file at line ${impl.line}`);
            return Location.create(pathToCanonicalUri(resolvedPath), procedureNameRange(impl)); // #251
            
        } catch (error) {
            logger.error(`Error searching MODULE file: ${error}`);
            return null;
        }
    }
}
