import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token, TokenType } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { TokenHelper } from './TokenHelper';
import { SolutionManager } from '../solution/solutionManager';
import { resolveViaProjectRedirection } from './RedirectionResolution';
import { pathToCanonicalUri } from './UriUtils';
import { makeTimeSlicer } from './cooperativeScan';
import { loadIncludeIndex, saveIncludeIndex, includeIndexFresh } from '../services/IncludeIndexDiskCache'; // #366
import { FileRelationshipGraph } from '../FileRelationshipGraph'; // #558
import LoggerManager from '../logger';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { inactiveIncludeLines, recordedDependencies } from './ConditionalIncludes';
import { resolveMemberHeaderToken } from './MemberHeaderResolver';
import { readSourceTextAsync } from './SourceText'; // #879

/** iv-includes.json format: 2 since #807 (an INCLUDE in a block that does not compile is not listed); 3 since #812 (project defines decide blocks). */
const IV_LIST_VERSION = 4; // #879 — sources decoded as the editor decodes them

const logger = LoggerManager.getLogger('IncludeVerifier');
logger.setLevel('error');
// #366 follow-up: name the residual ~467ms/check cost in isClassIncluded — the
// getMemberParentDocument memo was only part of it. Fires per slow check only.
const perfLogger = LoggerManager.getLogger('IncludeVerifier.Perf', 'perf');

/**
 * Represents a parsed INCLUDE statement
 */
interface IncludeStatement {
    fileName: string;      // e.g., "StringTheory.inc"
    hasOnce: boolean;      // Whether it has ,ONCE modifier
    lineNumber: number;    // Line where INCLUDE was found
}

/**
 * Cache entry for a file's includes
 */
interface IncludeCache {
    includes: IncludeStatement[];
    timestamp: number;
}

/**
 * #937 — the INCLUDE list parsed from a document, kept against the document object itself
 * and the version it had. A MEMBER parent or an including module open in the editor is read
 * as the editor holds it, so a list must not outlive the text it was parsed from: the editor's
 * document changes its version on an edit, and a document made for a file (a closed-file
 * document, or one made of an open file's text) is a new object when the text is. Kept in a
 * WeakMap, the list holds no document and no text alive, and goes when the document does: a
 * closed file's text lives no longer than the closed-file cache keeps it.
 *
 * The invariant this rests on: no document's text changes under the same object and version.
 * TokenCache makes a new entry, and so a new document, whenever it reads a closed file again;
 * an open file is handed out as a new document each ask; and nothing in the server calls
 * TextDocument.update on a document it holds.
 */
interface DocumentIncludes {
    includes: IncludeStatement[];
    timestamp: number;
    version: number;
}

/**
 * Cache entry for a resolved file path (by filename)
 */
interface PathCache {
    resolvedPath: string | null;
    timestamp: number;
}

/**
 * Verifies if a class definition file is accessible via INCLUDE statements
 * in the current file or its MEMBER parent
 */
export class IncludeVerifier {
    private static instance: IncludeVerifier | undefined;
    private includeCache = new Map<string, IncludeCache>(); // `path:<file>` -> the list read from that file
    private documentIncludes = new WeakMap<TextDocument, DocumentIncludes>(); // #937: see DocumentIncludes
    // #344: memoized owner-project key per from-file (findProjectForFile walks
    // projects x sourceFiles - too hot to run per resolveIncludePath call).
    private ownerKeyCache = new Map<string, { key: string; at: number }>();
    // #345: reachable-include-name set per host file (fingerprint-verified + TTL).
    // #366 follow-up: store the in-flight PROMISE, not the resolved set, so two
    // validation passes that overlap (member + parent, the #359 shape) share one
    // ~4.3s BFS build instead of each starting its own (a cache stampede).
    private reachableSetCache = new Map<string, { at: number; fingerprint: string; promise: Promise<Set<string>> }>();
    // #366: resolved MEMBER('...') parent document per host file (uri+version, TTL).
    // getMemberParentDocument runs once per include-check (6x per pass on a generated
    // module) with the SAME document, each re-reading + re-tokenizing the large parent
    // from disk (~660ms x 6 = ~4s, diag_count=0). The parent depends only on the host's
    // MEMBER line, so memoize it — backed by the same TTL + #340 watcher clear.
    private memberParentCache = new Map<string, { at: number; version: number; parent: TextDocument | null; parentOpen: boolean }>();
    private pathCache = new Map<string, PathCache>();       // filename.lower -> PathCache
    // #345 phase 4: 60s expired between validation passes on a slow pass — the
    // reachable-set BFS (reads hundreds of libsrc files) rebuilt per restart
    // AND per minute. The #340 watcher clears these caches on any workspace
    // change; the TTL only backstops out-of-workspace libsrc edits.
    private static readonly CACHE_DURATION = 600000; // 10 minutes
    // #345 phase 4: disk-persisted per-file include lists (mtime-guarded) so a
    // restart's first BFS reads one JSON instead of the include universe.
    private diskIncludeLists: Map<string, { mtime: number; includes: IncludeStatement[] }> | null = null;
    private diskListsDirty = false;
    private diskSaveTimer: ReturnType<typeof setTimeout> | undefined;

    private constructor() {}

    public static getInstance(): IncludeVerifier {
        if (!IncludeVerifier.instance) {
            IncludeVerifier.instance = new IncludeVerifier();
        }
        return IncludeVerifier.instance;
    }

    private tokenCache = TokenCache.getInstance();

    /**
     * Verifies if a class file is included and accessible in the given document
     * @param classFileName The class definition filename (e.g., "StringTheory.inc")
     * @param document The document to check
     * @returns true if the class file is included, false otherwise
     */
    async isClassIncluded(classFileName: string, document: TextDocument, depth = 0): Promise<boolean> {
        // #366 follow-up: per-step timing to name the residual ~467ms/check cost.
        const startedAt = Date.now();
        const step = { currentInc: 0, currentTrans: 0, parentDoc: 0, parentInc: 0, parentTrans: 0, companion: 0, includers: 0 };
        let foundAt = 'none';
        try {
            logger.debug(`⏱️ [IV] isClassIncluded start: "${classFileName}" in ${document.uri.split('/').pop()}`);

            // Get includes from current file
            const t0 = Date.now();
            const currentIncludes = await this.getIncludesForFile(document);
            step.currentInc = Date.now() - t0;
            logger.debug(`⏱️ [IV] getIncludesForFile (current) took ${step.currentInc}ms → ${currentIncludes.length} includes`);

            // Check if class file is in current file's direct includes
            if (this.hasInclude(classFileName, currentIncludes)) {
                foundAt = 'current-direct';
                return true;
            }

            // Check one level of transitive includes (e.g. MSSQL2DriverClass.Inc → DriverClass.Inc)
            const fromPath = decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
            const tCt = Date.now();
            const currentHit = await this.hasTransitiveInclude(classFileName, currentIncludes, fromPath);
            step.currentTrans = Date.now() - tCt;
            if (currentHit) {
                foundAt = 'current-transitive';
                return true;
            }

            // Not found - check MEMBER parent
            const t1 = Date.now();
            const memberParent = await this.getMemberParentDocument(document);
            step.parentDoc = Date.now() - t1;

            if (memberParent) {
                const t2 = Date.now();
                const parentIncludes = await this.getIncludesForFile(memberParent);
                step.parentInc = Date.now() - t2;

                if (this.hasInclude(classFileName, parentIncludes)) {
                    foundAt = 'parent-direct';
                    return true;
                }

                // Check transitive includes of MEMBER parent
                const parentPath = decodeURIComponent(memberParent.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
                const tPt = Date.now();
                const parentHit = await this.hasTransitiveInclude(classFileName, parentIncludes, parentPath);
                step.parentTrans = Date.now() - tPt;
                if (parentHit) {
                    foundAt = 'parent-transitive';
                    return true;
                }
            }

            // #191 — A definition `.inc` has no MEMBER parent, but it is never
            // compiled alone: it is included into the implementation module(s)
            // that implement its classes. Consult the companion `.clw` named by
            // each CLASS's MODULE() attribute (with same-basename fallback) and
            // check its include chain — the include legitimately lives there in
            // the standard Clarion split-class layout.
            const tCo = Date.now();
            const companionPaths = await this.getCompanionImplementationPaths(document, fromPath);
            for (const clwPath of companionPaths) {
                const clwIncludes = await this.parseIncludesFromFilePath(clwPath);
                if (this.hasInclude(classFileName, clwIncludes)) {
                    foundAt = 'companion-direct';
                    step.companion = Date.now() - tCo;
                    return true;
                }
                if (await this.hasTransitiveInclude(classFileName, clwIncludes, clwPath)) {
                    foundAt = 'companion-transitive';
                    step.companion = Date.now() - tCo;
                    return true;
                }
            }
            step.companion = Date.now() - tCo;

            // #558 — a file with no module header of its own (a template-injected data
            // include, a shared declarations .inc) is never compiled alone either: it is
            // INCLUDEd into modules, and whatever those modules can see, it can see. The
            // routes above look DOWN (its own includes) and SIDEWAYS (#191 companions of
            // the classes it declares) but never UP, so a class the including module's
            // PROGRAM carries was reported missing. Walk the file graph's reverse INCLUDE
            // edges and ask the same question of each includer.
            const tUp = Date.now();
            const includerHit = await this.isIncludedByAnIncluder(classFileName, fromPath, depth);
            step.includers = Date.now() - tUp;
            if (includerHit) {
                foundAt = 'includer';
                return true;
            }

            logger.debug(`⏱️ [IV] ❌ "${classFileName}" not found in any accessible scope`);
            return false;

        } catch (error) {
            logger.error(`Error verifying include: ${error instanceof Error ? error.message : String(error)}`);
            return false; // Fail safe - don't show hover if we can't verify
        } finally {
            const total = Date.now() - startedAt;
            if (total >= 150) {
                perfLogger.perf("isClassIncluded slow", {
                    class: classFileName,
                    ms: total,
                    found_at: foundAt,
                    currentInc_ms: step.currentInc,
                    currentTrans_ms: step.currentTrans,
                    parentDoc_ms: step.parentDoc,
                    parentInc_ms: step.parentInc,
                    parentTrans_ms: step.parentTrans,
                    companion_ms: step.companion,
                    includers_ms: step.includers,
                    uri: document.uri.split('/').pop() ?? ''
                });
            }
        }
    }

    /**
     * #558 — is the class file visible to a file that INCLUDEs this one?
     *
     * Includers come from the file graph, nearest first, up to MAX_INCLUDER_HOPS
     * (an include inside an include). Their PROGRAMs are tried first when the graph
     * knows them (its own MEMBER edge or, #893, one through an INCLUDE'd shim): every
     * generated module of one program shares that answer, and the program's reachable
     * set is the same cache the MEMBER-parent route fills. Then a bounded number of
     * includers are asked directly, through isClassIncluded itself, which also follows
     * a deeper shim chain the graph lookup does not, and stops recursing at
     * MAX_INCLUDER_DEPTH.
     *
     * A bare `MEMBER()` module has no program edge and, compiler-verified, no global
     * scope; it contributes only its own include chain, so the warning stands there.
     */
    private static readonly MAX_INCLUDER_HOPS = 3;
    private static readonly MAX_INCLUDER_HOSTS = 12;
    private static readonly MAX_INCLUDER_DEPTH = 2;
    private async isIncludedByAnIncluder(classFileName: string, fromPath: string, depth: number): Promise<boolean> {
        if (depth >= IncludeVerifier.MAX_INCLUDER_DEPTH) return false;
        const graph = FileRelationshipGraph.getInstance();
        if (!graph.isBuilt) return false;

        const includers: string[] = [];
        const seen = new Set<string>([fromPath.toLowerCase().replace(/\\/g, '/')]);
        let frontier = [fromPath];
        for (let hop = 0; hop < IncludeVerifier.MAX_INCLUDER_HOPS && frontier.length > 0; hop++) {
            const next: string[] = [];
            for (const file of frontier) {
                for (const includer of graph.getIncludingFiles(file)) {
                    if (seen.has(includer)) continue;
                    seen.add(includer);
                    includers.push(includer);
                    next.push(includer);
                }
            }
            frontier = next;
        }
        if (includers.length === 0) return false;

        // Programs the graph knows, deduped: one chain check answers for all their modules.
        const programsTried = new Set<string>();
        for (const includer of includers) {
            // #893: a shim-headed includer's program, too - past MAX_INCLUDER_HOSTS it is not
            // asked one by one, so this check is the only one that sees it.
            const program = graph.getModuleProgram(includer);
            if (!program || programsTried.has(program)) continue;
            programsTried.add(program);
            const programPath = program.replace(/\//g, '\\');
            const includes = await this.parseIncludesFromFilePath(programPath);
            if (this.hasInclude(classFileName, includes)) return true;
            if (await this.hasTransitiveInclude(classFileName, includes, programPath)) return true;
        }

        // The includers themselves — own chain, shim-resolved MEMBER parent, companions.
        for (const includer of includers.slice(0, IncludeVerifier.MAX_INCLUDER_HOSTS)) {
            const includerPath = includer.replace(/\//g, '\\');
            // #937: a closed-file document: the includer is not registered as open, and one
            // open in the editor is read as the editor holds it.
            const includerUri = pathToCanonicalUri(includerPath);
            let includerDoc = this.tokenCache.closedFileDocumentFor(includerUri);
            if (!includerDoc) {
                try {
                    includerDoc = this.tokenCache.closedFileDocument(includerUri, await readSourceTextAsync(includerPath));
                } catch {
                    continue;
                }
            }
            if (await this.isClassIncluded(classFileName, includerDoc, depth + 1)) return true;
        }
        return false;
    }

    /**
     * #191 — Resolves the implementation module(s) for a definition `.inc`.
     *
     * A `.inc` is never compiled standalone; it is included into a `.clw` MODULE
     * that implements its classes, and the dependency includes a class member
     * needs legitimately live in that `.clw`. Each `CLASS,...,MODULE('impl.clw')`
     * declaration names that module; a same-basename `.clw` is tried as a
     * fallback. The returned modules' include chains form part of the `.inc`'s
     * effective include scope.
     *
     * Only applies to `.inc` documents (a `.clw` already has its own includes
     * checked directly). Never returns the document itself.
     */
    private async getCompanionImplementationPaths(document: TextDocument, fromPath: string): Promise<string[]> {
        if (!/\.inc$/i.test(fromPath)) return [];

        const baseDir = path.dirname(fromPath);
        const fromLower = fromPath.toLowerCase();
        const paths = new Set<string>();

        // 1. MODULE('...clw') attributes on this file's CLASS declarations.
        const tokens = this.tokenCache.getTokens(document);
        for (const t of tokens) {
            if (t.referencedFile &&
                t.value?.toUpperCase() === 'MODULE' &&
                /\.clw$/i.test(t.referencedFile)) {
                const resolved = await this.resolveIncludePath(t.referencedFile, baseDir, fromPath);
                if (resolved && resolved.toLowerCase() !== fromLower) paths.add(resolved);
            }
        }

        // 2. Same-basename .clw fallback (e.g. StringTheory.inc -> StringTheory.clw).
        const sameBaseName = path.basename(fromPath).replace(/\.inc$/i, '.clw');
        const resolvedSame = await this.resolveIncludePath(sameBaseName, baseDir, fromPath);
        if (resolvedSame && resolvedSame.toLowerCase() !== fromLower) paths.add(resolvedSame);

        return [...paths];
    }

    /**
     * Checks if a class file is reachable via any transitive include chain.
     *
     * #345: the BFS previously ran PER CLASS CHECKED — a validation pass with
     * six class-typed variables paid six full walks of the include universe
     * (6 × 5.2s measured on the real 40-project solution), and the class-
     * constants code action paid another. The reachable-include-name SET is
     * now computed ONCE per host file and answered by membership; identity is
     * the host's direct-include fingerprint (same discipline as #344's chain
     * index — a path alone is not identity), TTL-bounded for chain-file edits.
     */
    private async hasTransitiveInclude(classFileName: string, directIncludes: IncludeStatement[], baseFilePath: string): Promise<boolean> {
        const set = await this.getReachableIncludeNameSet(directIncludes, baseFilePath);
        return set.has(path.basename(classFileName).toLowerCase());
    }

    /** #345 — every include NAME reachable from the host (direct + transitive), cached. */
    private getReachableIncludeNameSet(directIncludes: IncludeStatement[], baseFilePath: string): Promise<Set<string>> {
        const key = baseFilePath.toLowerCase();
        const fingerprint = directIncludes.map(i => i.fileName.toLowerCase()).sort().join(';');
        const cached = this.reachableSetCache.get(key);
        const now = Date.now();
        if (cached && cached.fingerprint === fingerprint && (now - cached.at) < IncludeVerifier.CACHE_DURATION) {
            return cached.promise;
        }

        // #366: publish the promise SYNCHRONOUSLY (before the first await inside the
        // build) so a concurrent second pass finds it and awaits the same walk.
        const promise = this.loadOrBuildReachableSet(directIncludes, baseFilePath, fingerprint);
        this.reachableSetCache.set(key, { at: now, fingerprint, promise });
        // A rejected build must not be cached as a poisoned entry — drop it so the
        // next call rebuilds (matches the fail-safe posture of isClassIncluded).
        promise.catch(() => {
            const current = this.reachableSetCache.get(key);
            if (current && current.promise === promise) this.reachableSetCache.delete(key);
        });
        return promise;
    }

    // #366 test observability — number of reachable-set BFS builds since process
    // start. A stampede (two concurrent passes) would bump this by 2 for one host.
    private reachableSetBuildCount = 0;
    getReachableSetBuildCount(): number { return this.reachableSetBuildCount; }
    // #366 — number of reachable sets served from the persisted disk cache.
    private reachableSetDiskReuseCount = 0;
    getReachableSetDiskReuseCount(): number { return this.reachableSetDiskReuseCount; }

    /**
     * #366: the reachable-set BFS costs ~2.6s cold and REBUILT every session (in-memory
     * cache only). Persist it to disk (mtime-validated, the #295 IncludeIndexDiskCache
     * pattern): a warm start reuses the derived name set and skips the whole walk.
     * Reuse is gated on the direct-include fingerprint (signature) + every contributing
     * file's mtime. Known limitation (shared with the #295 chain/sibling indexes): a
     * redirection RE-POINT — same include name resolving to a different file with both
     * files' mtimes unchanged — is not detected here; the #340 watcher clears the
     * in-memory cache on any workspace change, and a `.red`/settings edit changes mtimes.
     */
    private async loadOrBuildReachableSet(
        directIncludes: IncludeStatement[],
        baseFilePath: string,
        fingerprint: string
    ): Promise<Set<string>> {
        const disk = loadIncludeIndex<string[]>('reachableset', baseFilePath.toLowerCase());
        if (disk && await includeIndexFresh(disk, fingerprint) && !(await this.anyNowResolves(disk.unresolved, baseFilePath))) {
            this.reachableSetDiskReuseCount++;
            return new Set(disk.payload);
        }
        return this.buildReachableIncludeNameSet(directIncludes, baseFilePath, fingerprint);
    }

    /** #770 — an include that did not resolve when the set was built resolves now. */
    private async anyNowResolves(unresolved: Array<{ fileName: string; baseDir: string }> | undefined, baseFilePath: string): Promise<boolean> {
        for (const u of unresolved ?? []) {
            if (await this.resolveIncludePath(u.fileName, u.baseDir, baseFilePath)) return true;
        }
        return false;
    }

    private async buildReachableIncludeNameSet(
        directIncludes: IncludeStatement[],
        baseFilePath: string,
        fingerprint: string
    ): Promise<Set<string>> {
        this.reachableSetBuildCount++;
        const set = new Set<string>();
        // #366: every chain file walked + its mtime, so a warm start can validate and
        // reuse the persisted set instead of re-walking the include universe.
        const contributing = new Map<string, number>();
        const unresolved: Array<{ fileName: string; baseDir: string }> = [];
        const baseDir = path.dirname(baseFilePath);
        const visited = new Set<string>();
        const queue: Array<{ fileName: string; baseDir: string }> = directIncludes.map(inc => ({ fileName: inc.fileName, baseDir }));
        for (const inc of directIncludes) set.add(inc.fileName.toLowerCase());

        // #366: the per-file awaits below resolve from cache synchronously, so they
        // only drain microtasks — the walk of hundreds of includes ran as one ~4.6s
        // event-loop block (max_blocked_ms=4575 measured). Yield to the loop every
        // 25ms so the walk stays in the background and the UI stays responsive.
        const timeSlice = makeTimeSlicer();

        while (queue.length > 0) {
            await timeSlice();
            const { fileName, baseDir: dir } = queue.shift()!;
            const visitKey = fileName.toLowerCase();
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);

            // #329: the whole chain resolves through the ROOT file's project —
            // redirection follows the compile unit, not each intermediate file.
            const incPath = await this.resolveIncludePath(fileName, dir, baseFilePath);
            if (!incPath) {
                unresolved.push({ fileName, baseDir: dir }); // #770
                continue;
            }
            // #366: record this contributing file + mtime for the disk cache's drift check.
            try { contributing.set(incPath, (await fs.promises.stat(incPath)).mtimeMs); } catch { /* unreadable → skip */ }

            const subIncludes = await this.parseIncludesFromFilePath(incPath);
            const subDir = path.dirname(incPath);
            for (const sub of subIncludes) {
                const subKey = sub.fileName.toLowerCase();
                set.add(subKey);
                if (!visited.has(subKey)) {
                    queue.push({ fileName: sub.fileName, baseDir: subDir });
                }
            }
        }

        // #366: persist so a warm start skips this BFS entirely. Only when anchored to
        // real on-disk files (empty contributing = synthetic/unresolvable → never reused).
        if (contributing.size > 0) {
            saveIncludeIndex<string[]>('reachableset', baseFilePath.toLowerCase(), {
                signature: fingerprint,
                contributing: Object.fromEntries(contributing),
                payload: [...set],
                unresolved,
            });
        }

        return set;
    }

    /**
     * Resolves an include filename to an absolute path using redirection or local directory.
     *
     * #329: `fromFsPath` is the source file whose include chain is being walked
     * (the compile unit) — its owning project's redirection answers FIRST, so
     * one project's answer can't poison another's (same-named per-app
     * includes, Edin's `w_[name]_rc.inc`).
     *
     * #344: the cache partition is the OWNER PROJECT, not the from-file —
     * redirection varies by project, and #329's per-file keying made every
     * document re-resolve the entire include universe from scratch
     * (include_check_avg_ms=12,888 measured on the real 43-project solution).
     */
    private async resolveIncludePath(fileName: string, baseDir: string, fromFsPath: string | null): Promise<string | null> {
        const cacheKey = `${fileName.toLowerCase()}|${this.ownerKeyFor(fromFsPath, baseDir)}`;
        const cached = this.pathCache.get(cacheKey);
        const now = Date.now();
        if (cached && (now - cached.timestamp) < IncludeVerifier.CACHE_DURATION) {
            return cached.resolvedPath;
        }

        // Owner-project-first, solution-order fallback (#328 shared util).
        let resolved: string | null = resolveViaProjectRedirection(fileName, fromFsPath);
        if (!resolved) {
            const candidate = path.resolve(baseDir, fileName);
            if (fs.existsSync(candidate)) resolved = candidate;
        }

        this.pathCache.set(cacheKey, { resolvedPath: resolved, timestamp: now });
        return resolved;
    }

    /**
     * #344 — the owning project's path for a from-file (memoized; the
     * underlying findProjectForFile walks projects × sourceFiles). Falls back
     * to the from-file's directory when no project owns it, preserving the
     * per-copy isolation the #329 pins require in no-solution layouts.
     */
    private ownerKeyFor(fromFsPath: string | null, baseDir: string): string {
        const probe = (fromFsPath ?? baseDir).toLowerCase();
        const cached = this.ownerKeyCache.get(probe);
        const now = Date.now();
        if (cached && now - cached.at < IncludeVerifier.CACHE_DURATION) return cached.key;

        const solutionManager = SolutionManager.getInstance();
        const owner = fromFsPath ? solutionManager?.findProjectForFile?.(fromFsPath) : undefined;
        const key = owner?.path
            ? path.normalize(owner.path).toLowerCase()
            : path.normalize(fromFsPath ? path.dirname(fromFsPath) : baseDir).toLowerCase();
        this.ownerKeyCache.set(probe, { key, at: now });
        return key;
    }

    /**
     * Parses INCLUDE statements directly from a file path using a regex scan.
     * Does not require a TextDocument — used for transitive include resolution.
     */
    private async parseIncludesFromFilePath(filePath: string): Promise<IncludeStatement[]> {
        const cacheKey = `path:${filePath.toLowerCase()}`;
        const cached = this.includeCache.get(cacheKey);
        const now = Date.now();
        if (cached && (now - cached.timestamp) < IncludeVerifier.CACHE_DURATION) {
            return cached.includes;
        }

        // #345 phase 4: disk-persisted include lists — an mtime-matched entry
        // answers without reading the file. On a restart this collapses the
        // reachable-set BFS from "read the include universe" to one JSON load.
        const pathKey = path.normalize(filePath).toLowerCase();
        let mtime: number | null = null;
        try {
            mtime = (await fs.promises.stat(filePath)).mtimeMs;
        } catch {
            // stat failure — fall through to the read (which will also fail
            // and cache the empty list)
        }
        if (mtime !== null) {
            const diskLists = await this.loadDiskIncludeLists();
            const diskEntry = diskLists.get(pathKey);
            if (diskEntry && diskEntry.mtime === mtime) {
                this.includeCache.set(cacheKey, { includes: diskEntry.includes, timestamp: now });
                return diskEntry.includes;
            }
        }

        const includes: IncludeStatement[] = [];
        try {
            IncludeVerifier.fileParseCount++;
            const contents = await readSourceTextAsync(filePath);
            const lines = contents.split('\n');
            const inactive = inactiveIncludeLines(filePath, contents); // #807
            for (let i = 0; i < lines.length; i++) {
                if (inactive.has(i)) continue;
                const commentIdx = lines[i].indexOf('!');
                const effectiveLine = commentIdx >= 0 ? lines[i].substring(0, commentIdx) : lines[i];
                const m = effectiveLine.match(/INCLUDE\s*\(\s*['"]([^'"]+)['"]\s*\)(\s*,\s*ONCE)?/i);
                if (m) {
                    includes.push({ fileName: path.basename(m[1].trim()), hasOnce: !!m[2], lineNumber: i + 1 });
                }
            }
        } catch {
            // File unreadable — return empty
        }

        this.includeCache.set(cacheKey, { includes, timestamp: now });
        // #807: a list whose COMPILE/OMIT decisions were read from another file (a version file) is
        // not kept on disk: its own time alone would not say when it is stale.
        if (mtime !== null && recordedDependencies(filePath).size === 0) {
            const diskLists = await this.loadDiskIncludeLists();
            diskLists.set(pathKey, { mtime, includes });
            this.scheduleDiskListsSave();
        }
        return includes;
    }

    /** #345 phase 4 — lazy one-time load of the persisted include lists. */
    private async loadDiskIncludeLists(): Promise<Map<string, { mtime: number; includes: IncludeStatement[] }>> {
        if (this.diskIncludeLists) return this.diskIncludeLists;
        this.diskIncludeLists = new Map();
        try {
            const raw = await fs.promises.readFile(IncludeVerifier.diskListsPath(), 'utf8');
            const parsed = JSON.parse(raw) as { version: number; entries: Record<string, { mtime: number; includes: IncludeStatement[] }> };
            if (parsed?.version === IV_LIST_VERSION && parsed.entries) {
                for (const [k, v] of Object.entries(parsed.entries)) {
                    this.diskIncludeLists.set(k, v);
                }
            }
        } catch {
            // No cache yet / unreadable — start empty
        }
        return this.diskIncludeLists;
    }

    private scheduleDiskListsSave(): void {
        this.diskListsDirty = true;
        if (this.diskSaveTimer !== undefined) return;
        this.diskSaveTimer = setTimeout(() => {
            this.diskSaveTimer = undefined;
            if (!this.diskListsDirty || !this.diskIncludeLists) return;
            this.diskListsDirty = false;
            const entries: Record<string, { mtime: number; includes: IncludeStatement[] }> = {};
            for (const [k, v] of this.diskIncludeLists) entries[k] = v;
            const payload = JSON.stringify({ version: IV_LIST_VERSION, entries });
            const target = IncludeVerifier.diskListsPath();
            fs.promises.mkdir(path.dirname(target), { recursive: true })
                .then(() => fs.promises.writeFile(target, payload, 'utf8'))
                .catch(() => { /* best effort — rebuilt next session */ });
        }, 2000);
    }

    /** OS temp dir — same convention as the SDI disk cache (never pollutes the solution). */
    private static diskListsPath(): string {
        return path.join(os.tmpdir(), 'clarion-extension-iv', 'iv-includes.json');
    }

    // ── Test observability (#345 phase 4) ────────────────────────────────────
    private static fileParseCount = 0;
    /** Number of full file read+parse operations since process start. */
    public static getFileParseCount(): number { return IncludeVerifier.fileParseCount; }
    /** Force the debounced disk-list save to run now (tests). */
    public async flushDiskIncludeListsForTest(): Promise<void> {
        if (this.diskSaveTimer !== undefined) {
            clearTimeout(this.diskSaveTimer);
            this.diskSaveTimer = undefined;
        }
        if (!this.diskIncludeLists) return;
        this.diskListsDirty = false;
        const entries: Record<string, { mtime: number; includes: IncludeStatement[] }> = {};
        for (const [k, v] of this.diskIncludeLists) entries[k] = v;
        const target = IncludeVerifier.diskListsPath();
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, JSON.stringify({ version: IV_LIST_VERSION, entries }), 'utf8');
    }

    /**
     * Gets all INCLUDE statements for a file (from cache or by parsing)
     * @param document The document to get includes for
     * @returns Array of include statements
     */
    private async getIncludesForFile(document: TextDocument): Promise<IncludeStatement[]> {
        const cached = this.documentIncludes.get(document);
        const now = Date.now();

        // Return cached if still valid: within its time, and of this document as it is (#937).
        if (cached && (now - cached.timestamp) < IncludeVerifier.CACHE_DURATION && cached.version === document.version) {
            logger.info(`Using cached includes for ${document.uri} (${cached.includes.length} includes)`);
            return cached.includes;
        }

        // Parse and cache
        logger.info(`Parsing includes for ${document.uri}`);
        const includes = await this.parseIncludes(document);
        
        this.documentIncludes.set(document, { includes, timestamp: now, version: document.version });

        logger.info(`Cached ${includes.length} includes for ${document.uri}`);
        return includes;
    }

    /**
     * Parses INCLUDE statements from a document
     * Only looks in module scope (outside MAP, before first PROCEDURE)
     * @param document The document to parse
     * @returns Array of include statements
     */
    private async parseIncludes(document: TextDocument): Promise<IncludeStatement[]> {
        const includes: IncludeStatement[] = [];
        const tokens = this.tokenCache.getTokens(document);

        // Find boundaries: first MAP block and first PROCEDURE
        let mapStartLine = Number.MAX_SAFE_INTEGER;
        let mapEndLine = -1;
        let firstProcedureLine = Number.MAX_SAFE_INTEGER;

        // Find MAP block boundaries
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            
            // Find MAP keyword at column 0
            if (token.type === TokenType.Keyword && 
                token.value.toUpperCase() === 'MAP' && 
                token.start === 0) {
                mapStartLine = token.line;
                
                // Find corresponding END
                for (let j = i + 1; j < tokens.length; j++) {
                    const endToken = tokens[j];
                    if (endToken.type === TokenType.Keyword && 
                        endToken.value.toUpperCase() === 'END' && 
                        endToken.start === 0) {
                        mapEndLine = endToken.line;
                        break;
                    }
                }
                break;
            }
        }

        // Find first PROCEDURE at column 0
        for (const token of tokens) {
            if (token.type === TokenType.Label && 
                token.subType === TokenType.Procedure && 
                token.start === 0) {
                firstProcedureLine = token.line;
                break;
            }
        }

        logger.info(`Boundaries: MAP=${mapStartLine}-${mapEndLine}, FirstProc=${firstProcedureLine}`);

        // Scan for INCLUDE statements in module scope
        const lines = document.getText().split('\n');
        // #807: an INCLUDE in a COMPILE/OMIT block decided not to compile is not one the module has
        const inactive = inactiveIncludeLines(decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\'), document.getText());

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (inactive.has(i)) continue;

            // Stop at first PROCEDURE
            if (i >= firstProcedureLine) {
                logger.info(`Stopped at first PROCEDURE at line ${i}`);
                break;
            }

            // Skip if inside MAP block
            if (i >= mapStartLine && i <= mapEndLine) {
                continue;
            }

            // Strip Clarion line comment (!) before matching — commented INCLUDE must not count
            const commentIdx = line.indexOf('!');
            const effectiveLine = commentIdx >= 0 ? line.substring(0, commentIdx) : line;

            // Look for INCLUDE statement
            // Pattern: INCLUDE('filename.ext'),ONCE or INCLUDE('filename.ext')
            const includeMatch = effectiveLine.match(/INCLUDE\s*\(\s*['"]([^'"]+)['"]\s*\)(\s*,\s*ONCE)?/i);
            
            if (includeMatch) {
                const fileName = includeMatch[1].trim(); // Trim whitespace from filename
                const hasOnce = !!includeMatch[2];
                
                includes.push({
                    fileName: path.basename(fileName), // Just filename, ignore path
                    hasOnce,
                    lineNumber: i + 1
                });
                
                logger.info(`Found INCLUDE: ${fileName} at line ${i + 1}${hasOnce ? ' (ONCE)' : ''}`);
            }
        }

        return includes;
    }

    /**
     * Checks if a class filename is in the list of includes
     * @param classFileName The class file to look for
     * @param includes The list of includes to search
     * @returns true if found, false otherwise
     */
    private hasInclude(classFileName: string, includes: IncludeStatement[]): boolean {
        const searchName = path.basename(classFileName).toLowerCase();
        
        for (const include of includes) {
            if (include.fileName.toLowerCase() === searchName) {
                logger.info(`Matched: ${classFileName} with ${include.fileName} at line ${include.lineNumber}`);
                return true;
            }
        }
        
        return false;
    }

    /**
     * Gets the MEMBER parent document if it exists
     * @param document The current document
     * @returns The parent document or null if no MEMBER found
     */
    private async getMemberParentDocument(document: TextDocument): Promise<TextDocument | null> {
        // #366: memoize per (uri, version) — this is called once per include-check
        // (6x per pass), always with the same document, and the compute below does a
        // fresh disk read + tokenize of the (large) MEMBER parent each time.
        const key = document.uri.toLowerCase();
        const cached = this.memberParentCache.get(key);
        if (cached && cached.version === document.version &&
            Date.now() - cached.at < IncludeVerifier.CACHE_DURATION &&
            this.heldParentIsCurrent(cached)) {
            return cached.parent;
        }
        const parent = await this.computeMemberParentDocument(document);
        this.memberParentCache.set(key, {
            at: Date.now(), version: document.version, parent,
            parentOpen: parent !== null && this.tokenCache.getDocumentText(parent.uri) !== null
        });
        return parent;
    }

    /**
     * #937 — whether a memoized parent document still stands for its file. A parent open in the
     * editor is read as the editor holds it, so its document is kept only while the editor's
     * text is the document's, and a parent opened or closed since is read again. A closed
     * parent keeps the #366 memo as it was: for CACHE_DURATION, or until a watched-file change
     * of any workspace file (the parent's included), which clears every cache here
     * (server.ts onDidChangeWatchedFiles, #340) as a drift found by the structure index does.
     */
    private heldParentIsCurrent(held: { parent: TextDocument | null; parentOpen: boolean }): boolean {
        if (!held.parent) return true;
        const live = this.tokenCache.getDocumentText(held.parent.uri);
        if ((live !== null) !== held.parentOpen) return false;
        return live === null || live === held.parent.getText();
    }

    private async computeMemberParentDocument(document: TextDocument): Promise<TextDocument | null> {
        try {
            const tokens = this.tokenCache.getTokens(document);
            const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
            const currentFileDir = path.dirname(currentFilePath);

            // #337: module header lookup — no line cap (comment banners are legal).
            // Falls through to a one-INCLUDE-hop scan (e.g. INCLUDE('member.clw')) when this
            // file has no literal MEMBER(...) of its own — see findMemberHeaderTokenWithFallback.
            const memberToken = await this.findMemberHeaderTokenWithFallback(tokens, currentFileDir, currentFilePath);

            if (!memberToken || !memberToken.referencedFile) {
                logger.debug(`⏱️ [IV] getMemberParentDocument: no MEMBER token in ${document.uri.split('/').pop()}`);
                return null;
            }

            // MEMBER/PROGRAM references conventionally omit the file extension (e.g.
            // MEMBER('TargetProgram')) — the Clarion compiler infers .clw. resolveViaProjectRedirection's
            // redirection lookup matches by extension mask (e.g. the `*.clw = ...` line in a .red
            // file), so an extension-less name never matches any rule and silently fails to resolve;
            // the local-directory fallback below fails the same way (fs.existsSync on a path with no
            // extension never finds the real "Name.clw" file). Same fix already applied in
            // MemberLocatorService.normalizeMemberFilename() for hover/F12/completion.
            const memberFileName = this.normalizeMemberFilename(memberToken.referencedFile);
            logger.debug(`⏱️ [IV] getMemberParentDocument: resolving "${memberFileName}"`);

            // Resolve path: try redirection parser first, then local directory fallback
            let resolvedPath: string | null = null;

            // #328: owner-project-first redirection
            resolvedPath = resolveViaProjectRedirection(memberFileName, currentFilePath);
            if (!resolvedPath) {
                const candidate = path.resolve(currentFileDir, memberFileName);
                if (fs.existsSync(candidate)) resolvedPath = candidate;
            }

            if (!resolvedPath) {
                logger.debug(`⏱️ [IV] getMemberParentDocument: MEMBER file not found: ${memberToken.referencedFile}`);
                return null;
            }

            // Read and create document
            // #937: a closed-file document: the parent is not registered as open, and one open
            // in the editor is read as the editor holds it.
            const t0 = Date.now();
            const parentUri = pathToCanonicalUri(resolvedPath);
            const parentDoc = this.tokenCache.closedFileDocumentFor(parentUri)
                ?? this.tokenCache.closedFileDocument(parentUri, await readSourceTextAsync(resolvedPath));
            logger.debug(`⏱️ [IV] readFile "${path.basename(resolvedPath)}" took ${Date.now() - t0}ms (${parentDoc.getText().length} chars)`);

            // Check for empty member (has MEMBER or CODE keyword)
            const t1 = Date.now();
            const parentTokens = this.tokenCache.getTokens(parentDoc);
            logger.debug(`⏱️ [IV] tokenize parent "${path.basename(resolvedPath)}" took ${Date.now() - t1}ms (${parentTokens.length} tokens)`);
            const hasEmptyMemberMarker = parentTokens.some(t =>
                t.start === 0 && 
                t.type === TokenType.Keyword &&
                (t.value.toUpperCase() === 'MEMBER' || t.value.toUpperCase() === 'CODE')
            );

            if (hasEmptyMemberMarker) {
                logger.debug(`⏱️ [IV] MEMBER parent has empty member marker - skipping include scan`);
                return null;
            }

            return parentDoc;

        } catch (error) {
            logger.error(`Error getting MEMBER parent: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    }

    /**
     * The module's MEMBER token, following a first-statement INCLUDE shim (MemberHeaderResolver).
     * Without it, isClassIncluded()'s "MEMBER parent" check never fires for a module whose MEMBER
     * sits in a shim, and an include reachable only through the PROGRAM's chain is reported missing.
     */
    private async findMemberHeaderTokenWithFallback(
        tokens: Token[],
        _fromDir: string,
        fromFile: string
    ): Promise<Token | undefined> {
        return resolveMemberHeaderToken(tokens, fromFile);
    }

    /** See TokenHelper.normalizeMemberFilename — kept as a thin delegate for existing call sites. */
    private normalizeMemberFilename(name: string): string {
        return TokenHelper.normalizeMemberFilename(name);
    }

    /**
     * Clears the include cache for a specific document or all documents
     * @param uri Optional document URI to clear, or clears all if not provided
     */
    clearCache(uri?: string): void {
        if (uri) {
            // The document's own INCLUDE list needs no clearing: it is kept against the
            // document and its version (#937), and an edit changes the version.
            this.memberParentCache.delete(uri.toLowerCase()); // #366
            logger.info(`Cleared include cache for ${uri}`);
        } else {
            this.includeCache.clear();
            this.documentIncludes = new WeakMap();
            // #329: path resolutions are redirection-dependent — drop them on a
            // full clear (solution reload) alongside the include cache.
            this.pathCache.clear();
            this.ownerKeyCache.clear(); // #344
            this.reachableSetCache.clear(); // #345
            this.memberParentCache.clear(); // #366
            logger.info('Cleared all include caches');
        }
    }
}
