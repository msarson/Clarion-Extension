import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import { Token, TokenType } from '../../ClarionTokenizer';
import { isDataType } from '../../utils/AttributeKeywords';
import { ProcedureSignatureUtils } from '../../utils/ProcedureSignatureUtils';
import { MemberLocatorService } from '../../services/MemberLocatorService';
import { selectBestMemberOverload, overloadAcceptsArgs, OverloadCandidate, logicalLine } from '../../utils/ClassMemberScan';
import { chainTargetClass, extractClassName, nearestClassLabel } from '../../utils/ClassNameUtils';
import { TokenCache } from '../../TokenCache';
import { TokenHelper } from '../../utils/TokenHelper';
import { DocumentStructure } from '../../DocumentStructure';
import { SolutionManager } from '../../solution/solutionManager';
import { CrossFileResolver } from '../../utils/CrossFileResolver';
import { getCrossFileEpoch } from '../../utils/crossFileEpoch';
import { FileEdge, FileRelationshipGraph } from '../../FileRelationshipGraph';
import { pathToCanonicalUri } from '../../utils/UriUtils';
import { classifyIncludedPrototypes, includedSectionLines } from '../../utils/ScopeAnalyzer';
import { fileMayHoldMapStructure, __resetMapStructureAnswersForTest } from '../../utils/MapStructureText';

// #345 phase 4 — cross-pass RVD memos (see the per-pass → module-level note
// inside validateDiscardedReturnValues). Keys carry (docUri, docVersion);
// the epoch guard clears them on any watched cross-file change.
const rvdTypeMemo = new Map<string, Promise<{ typeName: string; isClass: boolean; isReference: boolean } | null>>();
const rvdClassMembersMemo = new Map<string, Promise<Map<string, OverloadCandidate[]> | null>>();
let rvdMemoEpoch = -1;

// #358: per-entry contributing-file mtimes for rvdClassMembersMemo. On a cross-file
// epoch bump we validate each class enumeration against the mtimes of the file(s) that
// actually declared its members instead of wiping the whole map — so a warm re-validation
// no longer re-walks unchanged library classes (StringTheory 1394 members, ErrorClass 184).
// The map is keyed identically to rvdClassMembersMemo (`${rvdDocKey}|${classKey}`):
//   value = Map<lowercased fsPath, mtimeMs>  — empty means only the open doc contributed
//   value = null                              — no reusable provenance → drop on the next bump
// The open doc's own contribution is deliberately excluded: its content is already pinned by
// the rvdDocKey content-hash below, which is the dirty-doc guard (unsaved edits change the
// key, not the disk mtime).
const rvdClassMembersFiles = new Map<string, Map<string, number> | null>();

// #358: the same treatment for the receiver-TYPE memo. resolveVariableType now reports the
// file(s) whose content determined a type (declaring file + any LIKE-alias file) via an
// optional provenance Set; we mtime-validate each entry on an epoch bump instead of clearing
// wholesale — the GlobalErrors 1.3s resolution survives a warm re-validation. Keyed identically
// to rvdTypeMemo (`${rvdDocKey}|${objUpper}`); same value semantics as rvdClassMembersFiles.
const rvdTypeMemoFiles = new Map<string, Map<string, number> | null>();

// ─── #358-cold: persist the resolved memos across restarts ────────────────────
// The warm fix above (per-entry contributing-file mtimes) made re-validation
// cheap WITHIN a session, but a fresh server still paid the full cold walk —
// thisStartup's enumeration alone was ~3.2-6.3s on the real PROGRAM file. The
// entries are pure JSON ({typeName,...} / OverloadCandidate[]) and each already
// carries exactly the provenance the #295 disk-cache envelope validates, so the
// two shipped patterns compose directly: persist per open doc (bucket 'rvdmemo',
// key = doc fs path), signature = the doc's own content hash (the rvdDocKey
// minus uri/version — version resets across sessions), contributing = the union
// of every entry's declaring-file mtimes. Entries with null provenance are not
// persisted (same "can't validate → don't trust" rule as the epoch path).
interface RvdMemoDiskPayload {
    types: Array<{ k: string; v: { typeName: string; isClass: boolean; isReference: boolean } | null; files: [string, number][] }>;
    classes: Array<{ k: string; members: [string, OverloadCandidate[]][] | null; files: [string, number][] }>;
}
const RVD_MEMO_BUCKET = 'rvdmemo';
// #654: part of the persisted signature. The mtime gate proves a memo's INPUTS are unchanged, not
// that the rules that produced it are: an upgraded server otherwise reuses an older build's answer
// for every file not edited since. Bump it whenever how a receiver type or a class's members are
// resolved changes. (2: a local CLASS label is the class itself, not its parent's type.
// 3: #778, a member prototype continued with `|` is read whole.
// 4: #807, an INCLUDE in a COMPILE/OMIT block that does not compile is not followed.
// 5: #812, a block on a project define is decided.)
const RVD_RESOLUTION_RULES = 5;
// One disk-load attempt per doc content (rvdDocKey); bounded for hygiene.
const rvdDiskSeedAttempted = new Set<string>();

/** Seed the in-memory memos from the persisted envelope (first pass per doc content). */
async function seedRvdMemosFromDisk(rvdDocKey: string, openDocPathLower: string, liveSignature: string): Promise<void> {
    if (rvdDiskSeedAttempted.has(rvdDocKey)) return;
    if (rvdDiskSeedAttempted.size > 64) rvdDiskSeedAttempted.clear();
    rvdDiskSeedAttempted.add(rvdDocKey);
    try {
        const env = loadIncludeIndex<RvdMemoDiskPayload>(RVD_MEMO_BUCKET, openDocPathLower);
        if (!env || !(await includeIndexFresh(env, liveSignature))) return;
        let seeded = 0;
        for (const e of env.payload.types) {
            const key = `${rvdDocKey}|${e.k}`;
            if (!rvdTypeMemo.has(key)) {
                rvdTypeMemo.set(key, Promise.resolve(e.v));
                rvdTypeMemoFiles.set(key, new Map(e.files));
                seeded++;
            }
        }
        for (const e of env.payload.classes) {
            const key = `${rvdDocKey}|${e.k}`;
            if (!rvdClassMembersMemo.has(key)) {
                rvdClassMembersMemo.set(key, Promise.resolve(e.members ? new Map(e.members) : null));
                rvdClassMembersFiles.set(key, new Map(e.files));
                seeded++;
            }
        }
        if (seeded > 0) {
            perfLogger.perf("RVD memo disk-seed", { entries: seeded, uri: openDocPathLower });
        }
    } catch { /* best-effort — a failed load just means a cold pass */ }
}

/** Persist this doc's resolved memo entries (await is cheap: promises are settled by pass end). */
async function persistRvdMemos(rvdDocKey: string, openDocPathLower: string, liveSignature: string): Promise<void> {
    try {
        const prefix = `${rvdDocKey}|`;
        const payload: RvdMemoDiskPayload = { types: [], classes: [] };
        const contributing: Record<string, number> = {};
        const collectFiles = (fp: Map<string, number> | null | undefined): [string, number][] | null => {
            if (!fp) return null; // null provenance → not persistable
            const files: [string, number][] = [];
            for (const [p, m] of fp) { files.push([p, m]); contributing[p] = m; }
            return files;
        };
        for (const [key, promise] of rvdTypeMemo) {
            if (!key.startsWith(prefix)) continue;
            const files = collectFiles(rvdTypeMemoFiles.get(key));
            if (!files) continue;
            const v = await promise.catch(() => null);
            payload.types.push({ k: key.slice(prefix.length), v, files });
        }
        for (const [key, promise] of rvdClassMembersMemo) {
            if (!key.startsWith(prefix)) continue;
            const files = collectFiles(rvdClassMembersFiles.get(key));
            if (!files) continue;
            const members = await promise.catch(() => null);
            payload.classes.push({ k: key.slice(prefix.length), members: members ? [...members.entries()] : null, files });
        }
        // Nothing mtime-validatable → nothing worth persisting (and includeIndexFresh
        // would refuse an empty contributing set anyway).
        if (Object.keys(contributing).length === 0) return;
        saveIncludeIndex<RvdMemoDiskPayload>(RVD_MEMO_BUCKET, openDocPathLower, {
            signature: liveSignature,
            contributing,
            payload
        });
    } catch { /* best-effort — a failed save just means the next start is cold */ }
}

/** Test-only: clear the module-level memos + seed tracker (simulates a server restart). */
export function __resetRvdMemosForTest(): void {
    rvdTypeMemo.clear();
    rvdTypeMemoFiles.clear();
    rvdClassMembersMemo.clear();
    rvdClassMembersFiles.clear();
    rvdDiskSeedAttempted.clear();
    graphTaught.clear();
    __resetMapStructureAnswersForTest();
}

import { makeTimeSlicer } from '../../utils/cooperativeScan';
import { loadIncludeIndex, saveIncludeIndex, includeIndexFresh } from '../../services/IncludeIndexDiskCache';
import * as path from 'path';
import * as fs from 'fs';
import LoggerManager from '../../logger';
import { tokensByLine, linesInRanges } from '../../utils/TokenLineIndex';

const logger = LoggerManager.getLogger("ReturnValueDiagnostics");
logger.setLevel("error");

// #158 Phase B Priority 1 — per-call-site perf instrumentation for
// validateDiscardedReturnValues. Set level to "perf" to emit; flip to
// "error" at final commit.
// #158 — level set to "error" post-investigation. Flip to "perf" for
// future investigations (single-character toggle).
// "perf" → the completion breakdown (dotcall loop vs crossfile scan, unique member resolutions)
// always emits, even in a release VSIX — one line per validation, needed to diagnose slow-solution
// reports.
const perfLogger = LoggerManager.getLogger("ReturnValueDiagnostics.Perf", "perf");

// ─── #358 RVD memo mtime validation (shared by class-members + receiver-type) ──

/** #358: cheap mtime read (ms) for a declaring file; null if unstatable. */
function rvdStatMtimeMs(fsPath: string): number | null {
    try { return fs.statSync(fsPath).mtimeMs; } catch { return null; }
}

/**
 * #358: fingerprint a set of contributing fs paths by mtime, excluding the open document
 * (already pinned by rvdDocKey — the dirty-doc guard). Returns null when any path is missing
 * or unstatable — such an entry can't be mtime-validated and is dropped on the next epoch
 * bump rather than trusted. An empty map means every contribution came from the open doc.
 */
function rvdFingerprintPaths(
    paths: Iterable<string | undefined>,
    openDocPathLower: string
): Map<string, number> | null {
    const fp = new Map<string, number>();
    for (const p of paths) {
        if (!p) return null;
        const pl = p.toLowerCase();
        if (pl === openDocPathLower) continue; // open doc → pinned by rvdDocKey
        if (!fp.has(pl)) {
            const m = rvdStatMtimeMs(p);
            if (m === null) return null;
            fp.set(pl, m);
        }
    }
    return fp;
}

/** #358: drop entries from a memo + its files map whose contributing files changed on disk. */
function rvdRevalidateMemoByMtime(
    memo: Map<string, unknown>,
    filesMap: Map<string, Map<string, number> | null>
): void {
    for (const key of [...memo.keys()]) {
        const fp = filesMap.get(key);
        let fresh = !!fp; // null / unrecorded provenance → re-resolve
        if (fp) {
            for (const [p, mtime] of fp) {
                if (rvdStatMtimeMs(p) !== mtime) { fresh = false; break; }
            }
        }
        if (!fresh) {
            memo.delete(key);
            filesMap.delete(key);
        }
    }
}

// ─── Private helpers ─────────────────────────────────────────────────────────

/**
 * #715 item 2 — a hash of the document's declarations: every line outside a procedure's CODE
 * section (module data, MAPs, classes, procedure headers and their data), plus each ROUTINE's
 * header and DATA section, which sit inside their procedure's CODE section. A receiver's type and
 * a class's members are read only from there (and from other files, which the epoch and mtime
 * checks cover), so two versions with the same declarations share the RVD memos, whatever
 * changed in their code - including lines added or removed there.
 */
function rvdDeclarationsHash(tokens: Token[], docLines: string[]): { hash: number; length: number } {
    const inCode = new Uint8Array(docLines.length);
    for (const t of tokens) {
        if (!t.executionMarker || t.type === TokenType.Routine || !TokenHelper.isProcedureOrFunction(t)) continue;
        if (t.subType === TokenType.MethodDeclaration || t.subType === TokenType.InterfaceMethod) continue;
        const end = Math.min(t.finishesAt ?? docLines.length - 1, docLines.length - 1);
        for (let l = t.executionMarker.line + 1; l <= end; l++) inCode[l] = 1;
    }
    for (const t of tokens) {
        if (t.type !== TokenType.Routine && t.subType !== TokenType.Routine) continue;
        const end = Math.min(t.executionMarker?.line ?? t.line, docLines.length - 1);
        for (let l = t.line; l <= end; l++) inCode[l] = 0;
    }
    let hash = 5381, length = 0;
    for (let l = 0; l < docLines.length; l++) {
        if (inCode[l]) continue;
        const line = docLines[l];
        for (let i = 0; i < line.length; i++) hash = ((hash * 33) ^ line.charCodeAt(i)) >>> 0;
        hash = ((hash * 33) ^ 10) >>> 0;
        length += line.length + 1;
    }
    return { hash, length };
}

/**
 * #775 — what a procedure declaration says about its return, read across `|` continuation
 * lines: `RegisterEXE (LONG addr, |` / `*FRM_EXEInit dat),NAME('_RegisterEXE')` returns nothing.
 * Reading the first line only missed the `)` that closes the parameters, and the `LONG` of
 * `LONG addr` was taken as the return type.
 *
 * `hasParams` is true when a parameter list closes; `proc` when PROC or DERIVED is present;
 * `returnType` is the first data type outside any parentheses (after the parameters, or among
 * the attributes of a declaration with none), or null.
 */
function declarationReturn(tokens: Token[], i: number): { hasParams: boolean; proc: boolean; returnType: string | null } {
    let line = tokens[i].line;
    let depth = 0;
    let hasParams = false;
    let inAttributes = false;   // past the first top-level comma: a later `(` opens an attribute's arguments
    let proc = false;
    let returnType: string | null = null;
    for (let k = i + 1; k < tokens.length; k++) {
        const t = tokens[k];
        if (t.line !== line) {
            if (tokens[k - 1].type !== TokenType.LineContinuation) break;
            line = t.line;
        }
        if (t.type === TokenType.LineContinuation) continue;
        const upper = t.value.toUpperCase();
        if (upper === 'PROC' || upper === 'DERIVED') proc = true;
        if (t.value === '(') { if (depth++ === 0 && !inAttributes) hasParams = true; }
        else if (t.value === ')') depth--;
        else if (t.value === ',' && depth === 0) inAttributes = true;
        else if (depth === 0 && !returnType && (t.type === TokenType.Type || t.type === TokenType.Label) && isDataType(t.value)) {
            returnType = t.value;
        }
    }
    return { hasParams, proc, returnType };
}

function getCodeBlockRanges(
    tokens: Token[]
): { start: number; end: number; selfClassName: string | null }[] {
    const ranges: { start: number; end: number; selfClassName: string | null }[] = [];

    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (!TokenHelper.isProcedureOrFunction(t) && t.type !== TokenType.Routine) continue;
        if (!t.executionMarker) continue;

        const sub = t.subType;
        if (sub === TokenType.MethodDeclaration || sub === TokenType.InterfaceMethod) continue;

        const codeStart = t.executionMarker.line + 1;
        const procEnd = t.finishesAt ?? tokens[tokens.length - 1].line;

        // #308: the tokenizer splits `MyClass.DoWork PROCEDURE` into
        // Label("MyClass") + Variable("DoWork"), so the old col-0 Label
        // scan-back never saw a dot and derived null — silently skipping every
        // SELF/PARENT dot-call site. The PROCEDURE token itself carries the
        // full dotted name in `label` (MethodImplementation subtype); the class
        // is its first segment (covers 3-part Class.Interface.Method too).
        let selfClassName: string | null = null;
        if (sub === TokenType.MethodImplementation && t.label) {
            const dotIdx = t.label.indexOf('.');
            if (dotIdx > 0) selfClassName = t.label.substring(0, dotIdx);
        }

        ranges.push({ start: codeStart, end: procEnd, selfClassName });
    }

    // #778: the PROGRAM's own CODE belongs to no procedure, so the loop above never adds it. It
    // runs to the line before the first procedure or routine that follows it.
    const claimed = new Set(tokens.filter(t => t.executionMarker).map(t => t.executionMarker!.line));
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.type !== TokenType.ExecutionMarker || t.value.toUpperCase() !== 'CODE' || claimed.has(t.line)) continue;
        let end = tokens[tokens.length - 1].line;
        for (let k = i + 1; k < tokens.length; k++) {
            const n = tokens[k];
            // An implementation, not a call: `Later(1, 2)` is a Function token too.
            if (n.type === TokenType.Routine ||
                (n.type === TokenType.Procedure && (n.subType === TokenType.GlobalProcedure || n.subType === TokenType.MethodImplementation))) {
                end = n.line - 1;
                break;
            }
        }
        if (end > t.line) ranges.push({ start: t.line + 1, end, selfClassName: null });
    }

    return ranges;
}

function isNonProcReturnMethod(typeStr: string): boolean {
    const upper = typeStr.toUpperCase();
    if (!upper.startsWith('PROCEDURE') && !upper.startsWith('FUNCTION')) return false;
    if (/\bPROC\b/.test(upper)) return false;

    let afterParen = upper;
    const parenIdx = upper.indexOf('(');
    if (parenIdx !== -1) {
        let depth = 0;
        for (let i = parenIdx; i < upper.length; i++) {
            if (upper[i] === '(') depth++;
            else if (upper[i] === ')') {
                depth--;
                if (depth === 0) { afterParen = upper.substring(i + 1); break; }
            }
        }
    } else {
        afterParen = upper.substring(upper.indexOf('PROCEDURE') + 9).trimStart().substring(
            upper.indexOf('FUNCTION') !== -1 ? 8 : 0
        );
    }

    return /\b(LONG|SHORT|BYTE|SIGNED|UNSIGNED|STRING|CSTRING|PSTRING|REAL|DECIMAL|DATE|TIME|SREAL|BLOB|QUEUE|GROUP|CLASS|BOOL|ANY|BFILE|FILE)\b/.test(afterParen);
}

/**
 * #294 visibility — what one cross-file plain-call scan covered: the files whose tokens it read,
 * the files it passed over on their text without tokenizing them (#937), and whether the cap left
 * a declaring file unread (#937). Counted per pass and handed back, since passes overlap.
 */
interface CrossFileCounts { scanned: number; skipped: number; capped: boolean }

/**
 * The counts of the pass that returned last, for the test hooks: any pass, one that stopped
 * early as stale included.
 */
let lastCrossFileCounts: CrossFileCounts = { scanned: 0, skipped: 0, capped: false };

/** #662 — test hook: the file count of the last cross-file plain-call scan. */
export function __lastCrossFileFilesScannedForTest(): number {
    return lastCrossFileCounts.scanned;
}

/**
 * #937 — the most files one cross-file pass reads. Half the closed-file cache's bound, so the
 * files of one pass are all still held when the next pass asks for them.
 */
const DECLARING_FILE_CAP = 256;
let declaringFileCap = DECLARING_FILE_CAP;

/**
 * #944 — the code of the notice a pass leaves when the cap left a declaring file unread. The
 * check's severity setting may lower it to a Hint, never raise it above Information.
 */
export const RVD_SCAN_CAPPED_CODE = 'rvd-scan-capped';

/** #937 — test hook: the cap on the files one pass reads; `undefined` restores it. */
export function __setDeclaringFileCapForTest(cap: number | undefined): void {
    declaringFileCap = cap ?? DECLARING_FILE_CAP;
}

/** #937 — test hook: how many files the last scan passed over without tokenizing them. */
export function __lastCrossFileFilesSkippedForTest(): number {
    return lastCrossFileCounts.skipped;
}

/** #937 — a file the cross-file pass is to look at, and how it was reached. */
interface DeclaringFile {
    /** The file graph's spelling of the path. */
    path: string;
    /** Reached by an INCLUDE inside a MAP: MAP content whatever it holds (#593). */
    inMap: boolean;
    /** The SECTION that INCLUDE named, if any. */
    section?: string;
}

/**
 * #937 — the files `filePath` INCLUDEs, from the file graph's edges, each told apart by the
 * INCLUDE that names it in `tokens`: inside a MAP of this file or not, and under which SECTION.
 * With no tokens (a file passed over on its text holds no MAP) every include is outside one.
 *
 * #944 — each edge stands for one INCLUDE of the tokens, and a file may be included twice, inside
 * a MAP and outside it, or under two SECTIONs. An edge is its INCLUDE of the same line and file
 * name. The graph is rescanned after the tokens on an edit, and a line may have moved in between:
 * an edge whose line holds no INCLUDE of its file takes the next INCLUDE of that name no edge has
 * taken, in order, and when none is left the one nearest its line. An edge whose file the tokens
 * do not include at all is outside a MAP.
 */
function includesOf(graph: FileRelationshipGraph, filePath: string, tokens: Token[] | null): DeclaringFile[] {
    const edges = graph.getForwardEdges(filePath).filter(e => e.type === 'INCLUDE');
    if (edges.length === 0) return [];
    interface Include { line: number; file: string; inMap: boolean; section?: string; taken: boolean }
    const includes: Include[] = [];
    if (tokens) {
        const maps = tokens.filter(t => t.type === TokenType.Structure && t.finishesAt !== undefined && t.value.toUpperCase() === 'MAP');
        // With no MAP in the file no INCLUDE is inside one: nothing to tell apart.
        for (let i = 0; maps.length > 0 && i + 2 < tokens.length; i++) {
            const t = tokens[i];
            // The INCLUDEs ScopeAnalyzer.getMapTokensWithIncludes takes for a MAP's own.
            if (t.inactiveByCondition || t.value.toUpperCase() !== 'INCLUDE') continue;
            if (tokens[i + 1].value !== '(' || tokens[i + 2].type !== TokenType.String) continue;
            const inMap = maps.some(m => t.line > m.line && t.line < m.finishesAt!);
            const file = path.basename(tokens[i + 2].value.replace(/^'|'$/g, '').replace(/\\/g, '/')).toLowerCase();
            const section = inMap && tokens[i + 3]?.value === ',' && tokens[i + 4]?.type === TokenType.String
                ? tokens[i + 4].value.replace(/^'|'$/g, '')
                : undefined;
            includes.push({ line: t.line, file, inMap, section, taken: false });
        }
    }
    const baseOf = (edge: FileEdge) => path.basename(edge.toFile.replace(/\\/g, '/')).toLowerCase();
    const matched = new Map<FileEdge, Include>();
    if (includes.length > 0) {
        for (const edge of edges) {
            const base = baseOf(edge);
            const own = includes.find(x => !x.taken && x.line === edge.fromLine && x.file === base);
            if (own) { own.taken = true; matched.set(edge, own); }
        }
        for (const edge of edges) {
            if (matched.has(edge)) continue;
            const base = baseOf(edge);
            const named = includes.filter(x => x.file === base);
            if (named.length === 0) continue;
            const line = edge.fromLine ?? 0;
            const next = named.find(x => !x.taken)
                ?? named.reduce((a, b) => Math.abs(b.line - line) < Math.abs(a.line - line) ? b : a);
            next.taken = true;
            matched.set(edge, next);
        }
    }
    return edges.map(edge => {
        const include = matched.get(edge);
        return { path: edge.toFile, inMap: include?.inMap ?? false, section: include?.section };
    });
}

/**
 * #944 — the documents the file graph has been asked to learn, each with the graph it was asked
 * of, and the asking itself: a pass that arrives while another is teaching waits for that one.
 */
const graphTaught = new Map<string, Promise<void>>();

/**
 * #944 — has the file graph learn a document it does not know, so the pass reads the files that
 * can declare its calls on the first pass and not only once something else has taught the graph:
 * the first edit (server.ts, onDidChangeContent) for a file no project lists, a document link
 * request with no solution. Both are the calls those make.
 *
 * Asked once for a document and a graph: a document the graph still does not know afterwards (no
 * file on disk, nothing to record) is not offered again on every pass. Not asked, and not
 * counted as asked, while a solution's graph is being built: an update is refused then, and the
 * documents are checked again when the build ends.
 *
 * With no solution the graph is built around one document, by the request that is about it
 * (document links, hover, completion), and a build reads every library source folder. The pass
 * builds it only when none is built. A graph built around another document is left where it is:
 * this document's pass scans the open-document map until a request builds the graph around it.
 */
function teachGraphTheDocument(graph: FileRelationshipGraph, document: TextDocument, documentPath: string): Promise<void> | undefined {
    const hasSolution = !!SolutionManager.getInstance()?.solution;
    if (hasSolution ? !graph.isBuilt || graph.isBuilding : graph.isBuilt) return undefined;
    const built = hasSolution ? graph.buildEndTime?.getTime() ?? 0 : 'no-solution';
    const key = `${documentPath.toLowerCase()}|${graph.generation}|${built}`;
    const asked = graphTaught.get(key);
    if (asked) return asked;
    if (graphTaught.size >= 1024) graphTaught.clear();
    // The document stays unknown when this fails: the pass scans what the open-document map holds.
    const asking = (async () => {
        try {
            if (hasSolution) await graph.updateFile(document.uri);
            else graph.ensureNoSolutionGraphForDocument(document);
        } catch { /* as above */ }
    })();
    graphTaught.set(key, asking);
    return asking;
}

async function validateCrossFilePlainCalls(
    currentTokens: Token[],
    document: TextDocument,
    docLines: string[],
    codeRanges: { start: number; end: number }[],
    counts: CrossFileCounts,
    getOpenDocumentContent?: (absPath: string) => string | null,
    isStale?: () => boolean
): Promise<Diagnostic[]> {
    const cache = TokenCache.getInstance();
    const currentUri = document.uri;

    const localMapNames = new Set<string>();
    for (const t of currentTokens) {
        if (t.subType === TokenType.MapProcedure) {
            const name = (t.label ?? t.value.split('(')[0].trim()).toUpperCase();
            if (name) localMapNames.add(name);
        }
    }

    const warnableProcs = new Map<string, string>(); // nameUpper → returnType
    const excluded = new Set<string>();

    // #937 — the files looked at are the ones that can declare the call: the document's PROGRAM
    // and what the two INCLUDE, followed through the file graph. The pass used to scan the files
    // the open-document map held that the document could reach (#662), so a call warned only once
    // a hover, a Go to Definition or another check had read its declaring file there, and the
    // warnings of one file changed with what had been looked at. A module of the same PROGRAM is
    // not read: the MAP of a MEMBER module is that module's own.
    //
    // Of those files only the ones that can hold a prototype are tokenized:
    //  - a file a MAP includes is MAP content whatever it holds. Its keyword-less prototypes are
    //    classified here by the function the MAP walk uses (#593), under the SECTION the INCLUDE
    //    names, so they warn on the first pass and not only once a hover has marked them;
    //  - any other file is tokenized only when its text can hold a MAP or a MODULE block
    //    (MapStructureText). A class header or an equates file is passed over, and the files it
    //    includes are still followed, from the graph.
    //
    // A document the graph does not know is first offered to it (#944, teachGraphTheDocument).
    // With no file graph for it even then (a document with no file on disk, a graph being
    // built) no file is looked for: the scope stays every file the open-document map holds.
    //
    // #162 V1 read EVERY unopened project source file here: with file resolution fixed (#293)
    // that tokenized the whole solution per validated document. This reads within the include
    // closure of one PROGRAM, capped (DECLARING_FILE_CAP). NOTE (no silent caps): the
    // "validateDiscardedReturnValues complete" perf line carries crossfile_files_scanned (files
    // whose tokens were read), crossfile_files_skipped and crossfile_scan_capped.
    const graph = FileRelationshipGraph.getInstance();
    const uriToPath = (u: string) => decodeURIComponent(u.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
    const currentPath = uriToPath(currentUri);
    let graphKnowsDocument = graph.isKnown(currentPath);
    if (!graphKnowsDocument) {
        // #944 — nothing is awaited for a document the graph knows.
        await teachGraphTheDocument(graph, document, currentPath);
        if (isStale?.()) return [];
        graphKnowsDocument = graph.isKnown(currentPath);
    }

    /** The prototypes of one file: every MapProcedure token, or those on the lines of `lines`. */
    const collect = (otherTokens: Token[], lines?: { lo: number; hi: number }): void => {
        for (let i = 0; i < otherTokens.length; i++) {
            const t = otherTokens[i];
            if (t.subType !== TokenType.MapProcedure) continue;
            if (lines && (t.line <= lines.lo || t.line >= lines.hi)) continue;

            const name = (t.label ?? t.value.split('(')[0].trim()).toUpperCase();
            if (!name || excluded.has(name) || localMapNames.has(name)) continue;

            // The parameter list is skipped whether the declaration uses the PROCEDURE keyword
            // or the shorthand form (`PQClear(Long pResult),Raw,C,...`), so a parameter type is
            // never mistaken for a return type; #775: across `|` continuation lines too.
            const { proc, returnType } = declarationReturn(otherTokens, i);
            if (proc || !returnType) {
                excluded.add(name);
                warnableProcs.delete(name);
                continue;
            }
            if (!excluded.has(name)) {
                warnableProcs.set(name, returnType);
            }
        }
    };

    /**
     * The tokens of a file the editor holds: the open-document map's entry, then the open buffer
     * of a file whose entry an edit has just cleared (tokenized as an open document, which it
     * is). Undefined for a file that is not open.
     */
    const openTokens = (uri: string, fsPath: string): Token[] | undefined => {
        const held = cache.getTokensByUri(uri);
        if (held) return held;
        const liveText = getOpenDocumentContent?.(fsPath);
        if (liveText === null || liveText === undefined) return undefined;
        return CrossFileResolver.loadExternalFileTokens(cache, uri, fsPath, () => liveText)?.tokens ?? [];
    };

    // A cold pass tokenizes each closed file it reads: let requests in between files (#297).
    const timeSlice = makeTimeSlicer();

    if (!graphKnowsDocument) {
        for (const uri of cache.getAllCachedUris()) {
            if (uri.toLowerCase() === currentUri.toLowerCase()) continue;
            await timeSlice();
            if (isStale?.()) return [];
            const otherTokens = cache.getTokensByUri(uri);
            if (!otherTokens || otherTokens.length === 0) continue;
            counts.scanned++;
            collect(otherTokens);
        }
    } else {
        const key = (p: string) => p.replace(/\\/g, '/').toLowerCase();
        const documentKey = key(currentPath);
        const followed = new Set<string>([documentKey]);   // files whose INCLUDEs are queued
        const handled = new Set<string>();                  // file, and file + how a MAP included it
        const tokenized = new Set<string>();                // files whose tokens were read
        const queue: DeclaringFile[] = [];
        // The PROGRAM first, then what the document includes, then what those include.
        const program = graph.getModuleProgram(currentPath);
        if (program) queue.push({ path: program, inMap: false });
        queue.push(...includesOf(graph, currentPath, currentTokens));

        while (queue.length > 0) {
            const file = queue.shift()!;
            const fileKey = key(file.path);
            if (fileKey === documentKey) continue;
            const how = file.inMap ? `${fileKey}|map|${(file.section ?? '').toUpperCase()}` : fileKey;
            if (handled.has(how)) continue;
            handled.add(how);

            await timeSlice();
            if (isStale?.()) return [];

            const uri = pathToCanonicalUri(file.path);
            const fsPath = file.path.replace(/\//g, '\\');
            let otherTokens = openTokens(uri, fsPath);
            if (!otherTokens) {
                // A closed file. Outside a MAP, its text says whether it is worth tokenizing.
                if (!file.inMap && fileMayHoldMapStructure(fsPath) === false) {
                    counts.skipped++;
                    if (!followed.has(fileKey)) {
                        followed.add(fileKey);
                        queue.push(...includesOf(graph, file.path, null));
                    }
                    continue;
                }
                if (!tokenized.has(fileKey) && tokenized.size >= declaringFileCap) {
                    // Not read. The files behind it are still looked at: one open in the
                    // editor, or one its text passes over, costs no tokenize.
                    counts.capped = true;
                    continue;
                }
                // #937 — the date-checked closed-file cache, which registers nothing. Read
                // with its structure, as hover and Go to Definition read the same files (the
                // PROGRAM, what a MAP includes): one tokenize serves both, and the prototype
                // marks set below stay on the array those lookups are answered with.
                otherTokens = cache.getTokensForClosedFile(uri, true);
            }
            if (otherTokens.length === 0) continue;
            tokenized.add(fileKey);
            counts.scanned = tokenized.size;

            if (file.inMap) {
                // Marks the shared token array, as the MAP walk does: the same marks whichever
                // of the two reaches the file first, and none added by a second visit.
                classifyIncludedPrototypes(otherTokens, file.section);
                const lines = includedSectionLines(otherTokens, file.section);
                if (lines) collect(otherTokens, file.section ? lines : undefined);
            } else {
                collect(otherTokens);
            }
            if (!followed.has(fileKey)) {
                followed.add(fileKey);
                queue.push(...includesOf(graph, file.path, otherTokens));
            }
        }
    }

    const diagnostics: Diagnostic[] = [];
    // #944 — no silent caps: a pass that left a declaring file unread says so, once, on the
    // first line. Made on every capped pass (the scan is never memoised).
    if (counts.capped) {
        diagnostics.push({
            severity: DiagnosticSeverity.Information,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            message: `The discarded return value check read ${declaringFileCap} of the files that can declare a procedure; calls declared in the others are not checked.`,
            code: RVD_SCAN_CAPPED_CODE,
            source: 'clarion'
        });
    }
    if (warnableProcs.size === 0) return diagnostics;

    const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_:]*\s*[+\-*/&|]?=/;

    const inCode = linesInRanges(codeRanges, docLines.length); // #711
    for (let lineIdx = 0; lineIdx < docLines.length; lineIdx++) {
        if (!inCode[lineIdx]) continue;

        const rawLine = docLines[lineIdx];
        // CRLF: `docLines` comes from a plain split('\n'), so a CRLF file leaves
        // a trailing '\r' on every line. `.` never matches '\r' and `$` (no /m)
        // demands the literal string end, so on a line ending in a trailing
        // comment `!.*$` never matches at all — the comment silently survives
        // into `stripped`. Dropping the `$` fixes it: `.` already stops at any
        // line terminator, so `!.*` strips to end-of-line either way.
        const stripped = rawLine.replace(/!.*/, '').trim();
        if (!stripped) continue;

        if (ASSIGN_RE.test(stripped)) continue;
        if (/^[A-Za-z_][A-Za-z0-9_]*\./.test(stripped)) continue;

        const identMatch = stripped.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
        if (!identMatch) continue;

        const callName = identMatch[1];
        if (!warnableProcs.has(callName.toUpperCase())) continue;

        const afterIdent = stripped.substring(callName.length).trimStart();
        if (afterIdent !== '') {
            if (!afterIdent.startsWith('(')) continue;
            let depth = 0, closeIdx = -1;
            for (let ci = 0; ci < afterIdent.length; ci++) {
                if (afterIdent[ci] === '(') depth++;
                else if (afterIdent[ci] === ')') {
                    depth--;
                    if (depth === 0) { closeIdx = ci; break; }
                }
            }
            if (closeIdx === -1) continue;
            if (afterIdent.substring(closeIdx + 1).trim()) continue;
        }

        const colStart = rawLine.search(/\S/);
        diagnostics.push({
            severity: DiagnosticSeverity.Warning,
            range: {
                start: { line: lineIdx, character: colStart >= 0 ? colStart : 0 },
                end: { line: lineIdx, character: colStart + stripped.length }
            },
            message: `Return value of '${callName}' is discarded. Capture the return value or add the PROC attribute to the declaration to suppress this warning.`,
            source: 'clarion'
        });
    }

    return diagnostics;
}

// ─── Exported validation functions ───────────────────────────────────────────

/**
 * #163 — true when `token` is nested (at any depth) inside a MAP or CLASS structure,
 * per the DocumentStructure parent index. Replaces the bespoke running
 * `inMapOrClass`/`mapClassDepth` scan that distinguished procedure DECLARATIONS
 * (inside MAP/CLASS) from IMPLEMENTATIONS (top-level / Class.Method impls, which sit
 * after the CLASS END and so have no MAP/CLASS ancestor).
 */
function isInsideMapOrClass(structure: DocumentStructure, token: Token): boolean {
    let parent = structure.getParent(token);
    while (parent) {
        if (parent.type === TokenType.Structure &&
            (parent.value.toUpperCase() === 'MAP' || parent.value.toUpperCase() === 'CLASS')) {
            return true;
        }
        parent = structure.getParent(parent);
    }
    return false;
}

export function validateReturnStatements(tokens: Token[], document: TextDocument, documentStructure?: DocumentStructure): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const docLines = document.getText().split('\n');

    // #163 — consume the shared parent-index substrate for MAP/CLASS scope membership.
    // #258: production callers (DiagnosticProvider) pass the CACHED structure — this
    // previously re-processed the shared token array on every validation cycle. The
    // build-from-passed-tokens fallback remains for direct callers (tests).
    let structure = documentStructure;
    if (!structure) {
        structure = new DocumentStructure(tokens);
        structure.process();
    }

    const byLine = tokensByLine(tokens); // #711 — was a whole-document filter/find per procedure
    const declarationsWithReturnTypes: Array<{
        name: string;
        returnType: string;
        line: number;
        signature: string;
    }> = [];
    // A MAP or CLASS prototype that returns a value (no PROC or DERIVED), read across its `|`
    // continuation lines (#853: the `)` closing its parameters was looked for on the first line
    // only, so a continued prototype was never recorded and its procedure never checked).
    // With or without a parameter list: `Foo PROCEDURE,LONG` declares a return too (the old walk
    // took the first `(` for the parameters, so it recorded `Foo PROCEDURE,NAME('x'),LONG` but not that).
    const recordPrototype = (j: number, name: string, line: number): void => {
        const ret = declarationReturn(tokens, j);
        if (ret.proc || !ret.returnType) return;
        declarationsWithReturnTypes.push({ name, returnType: ret.returnType, line, signature: logicalLine(docLines, tokens[j].line) });
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];

        if (token.type === TokenType.Structure && token.value.toUpperCase() === 'MAP') {
            // #711 — the structure pass knows where the MAP ends. The END-in-column-0 scan below
            // missed the usual indented `  END`, so this loop ran over the whole rest of the file.
            let mapEndLine = token.finishesAt ?? -1;
            for (let j = i + 1; mapEndLine === -1 && j < tokens.length; j++) {
                if (tokens[j].value.toUpperCase() === 'END' && tokens[j].start === 0) {
                    mapEndLine = tokens[j].line;
                    break;
                }
            }

            for (let j = i + 1; j < tokens.length && (mapEndLine === -1 || tokens[j].line < mapEndLine); j++) {
                if ((TokenHelper.isProcedureOrFunction(tokens[j]) || tokens[j].type === TokenType.Routine) &&
                    (tokens[j].value.toUpperCase() === 'PROCEDURE' || tokens[j].value.toUpperCase() === 'FUNCTION')) {

                    const procNameToken = (byLine.get(tokens[j].line) ?? []).find(t =>
                        t.start === 0 && t.type === TokenType.Label
                    );
                    if (!procNameToken) continue;
                    recordPrototype(j, procNameToken.value, procNameToken.line);
                }
            }
        }

        if (token.type === TokenType.Structure && token.value.toUpperCase() === 'CLASS') {
            const classNameToken = (byLine.get(token.line) ?? []).find(t =>
                t.type === TokenType.Label
            );
            if (!classNameToken) continue;

            const className = classNameToken.value;
            let classEndLine: number = token.finishesAt ?? -1;
            if (classEndLine === -1) {
                for (let j = i + 1; j < tokens.length; j++) {
                    if (tokens[j].value.toUpperCase() === 'END' && tokens[j].start === 0) {
                        classEndLine = tokens[j].line;
                        break;
                    }
                }
            }

            for (let j = i + 1; j < tokens.length && (classEndLine === -1 || tokens[j].line < classEndLine); j++) {
                if ((TokenHelper.isProcedureOrFunction(tokens[j]) || tokens[j].type === TokenType.Routine) &&
                    (tokens[j].value.toUpperCase() === 'PROCEDURE' || tokens[j].value.toUpperCase() === 'FUNCTION')) {

                    const methodNameToken = (byLine.get(tokens[j].line) ?? []).find(t =>
                        t.start === 0 && t.type === TokenType.Label
                    );
                    if (!methodNameToken) continue;
                    recordPrototype(j, className + '.' + methodNameToken.value, methodNameToken.line);
                }
            }
        }
    }

    // #711 — the implementations (PROCEDUREs outside MAP/CLASS), by full name, in document order,
    // found once. Walking every token for every declaration was quadratic.
    const implementationsByName = new Map<string, number[]>();
    if (declarationsWithReturnTypes.length > 0) {
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (!((TokenHelper.isProcedureOrFunction(token) || token.type === TokenType.Routine) &&
                (token.value.toUpperCase() === 'PROCEDURE' || token.value.toUpperCase() === 'FUNCTION'))) continue;

            // #163 — skip DECLARATIONs (nested in MAP/CLASS); only IMPLEMENTATIONs
            // reach the RETURN-statement analysis below. Was: inMapOrClass/mapClassDepth.
            if (isInsideMapOrClass(structure, token)) continue;

            let fullName = '';
            if (i > 0 && (tokens[i - 1].type === TokenType.Label || tokens[i - 1].type === TokenType.Variable)) {
                fullName = tokens[i - 1].value;
                if (i > 2 && tokens[i - 2].value === '.' && tokens[i - 3].type === TokenType.Label) {
                    fullName = tokens[i - 3].value + '.' + fullName;
                } else if (i > 1 && tokens[i - 2].type === TokenType.Label) {
                    const line = docLines[token.line];
                    const cName = tokens[i - 2].value;
                    const mName = tokens[i - 1].value;
                    if (line.includes(cName + '.' + mName)) {
                        fullName = cName + '.' + mName;
                    }
                }
            }
            const key = fullName.toLowerCase();
            const list = implementationsByName.get(key);
            if (list) list.push(i); else implementationsByName.set(key, [i]);
        }
    }

    for (const decl of declarationsWithReturnTypes) {
        for (const i of implementationsByName.get(decl.name.toLowerCase()) ?? []) {
            const token = tokens[i];
            {
                {
                    const implLine = logicalLine(docLines, token.line); // #853: a continued header whole
                    const declParams = ProcedureSignatureUtils.extractParameterTypes(decl.signature);
                    // #793: an overloaded procedure (several implementations of one name) must carry its types.
                    const implParams = ProcedureSignatureUtils.extractImplementationParameterTypes(implLine, (implementationsByName.get(decl.name.toLowerCase())?.length ?? 0) > 1);
                    if (!ProcedureSignatureUtils.parametersMatch(declParams, implParams)) continue;

                    let codeLineStart = -1;
                    for (let j = i + 1; j < tokens.length; j++) {
                        if ((tokens[j].type === TokenType.Keyword ||
                             tokens[j].type === TokenType.Label ||
                             tokens[j].type === TokenType.ExecutionMarker) &&
                            tokens[j].value.toUpperCase() === 'CODE') {
                            codeLineStart = tokens[j].line;
                            break;
                        }
                        if ((TokenHelper.isProcedureOrFunction(tokens[j]) || tokens[j].type === TokenType.Routine) &&
                            (tokens[j].value.toUpperCase() === 'PROCEDURE' || tokens[j].value.toUpperCase() === 'FUNCTION')) {
                            break;
                        }
                    }

                    if (codeLineStart === -1) continue;

                    let procedureEndLine = tokens[tokens.length - 1].line;
                    for (let j = i + 1; j < tokens.length; j++) {
                        if (j !== i && tokens[j].type === TokenType.Label) {
                            if (j + 1 < tokens.length &&
                                (TokenHelper.isProcedureOrFunction(tokens[j + 1]) || tokens[j + 1].type === TokenType.Routine) &&
                                (tokens[j + 1].value.toUpperCase() === 'PROCEDURE' || tokens[j + 1].value.toUpperCase() === 'FUNCTION')) {
                                procedureEndLine = tokens[j].line - 1;
                                break;
                            }
                        }
                    }

                    const returnStatements: { line: number; hasValue: boolean }[] = [];
                    for (let j = i + 1; j < tokens.length; j++) {
                        if (tokens[j].line > procedureEndLine) break;
                        if (tokens[j].line < codeLineStart) continue;
                        if (tokens[j].type === TokenType.Keyword && tokens[j].value.toUpperCase() === 'RETURN') {
                            let hasValue = false;
                            for (let k = j + 1; k < tokens.length && tokens[k].line === tokens[j].line; k++) {
                                if (tokens[k].type !== TokenType.Operator &&
                                    tokens[k].value !== '(' &&
                                    tokens[k].value !== ')' &&
                                    tokens[k].value !== ',' &&
                                    tokens[k].value !== '.' &&
                                    tokens[k].type !== TokenType.Comment) {
                                    hasValue = true;
                                    break;
                                }
                            }
                            returnStatements.push({ line: tokens[j].line, hasValue });
                        }
                    }

                    const implToken = i > 0 ? tokens[i - 1] : token;

                    if (returnStatements.length === 0) {
                        diagnostics.push({
                            severity: DiagnosticSeverity.Error,
                            range: {
                                start: { line: implToken.line, character: implToken.start },
                                end: { line: implToken.line, character: implToken.start + implToken.value.length }
                            },
                            message: `Procedure '${decl.name}' returns ${decl.returnType} but has no RETURN statement`,
                            source: 'clarion'
                        });
                    } else if (returnStatements.every(r => !r.hasValue)) {
                        diagnostics.push({
                            severity: DiagnosticSeverity.Error,
                            range: {
                                start: { line: implToken.line, character: implToken.start },
                                end: { line: implToken.line, character: implToken.start + implToken.value.length }
                            },
                            message: `Procedure '${decl.name}' returns ${decl.returnType} but all RETURN statements are empty`,
                            source: 'clarion'
                        });
                    }

                    break;
                }
            }
        }
    }

    return diagnostics;
}

export function validateDiscardedReturnValuesForPlainCalls(
    tokens: Token[],
    document: TextDocument
): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const docLines = document.getText().split('\n');

    const warnableProcs = new Map<string, string>();
    const excluded = new Set<string>();

    const byLine = tokensByLine(tokens); // #711 — was a whole-document filter/find per procedure
    const hasSubType = tokens.some(t => t.subType === TokenType.MapProcedure);

    if (hasSubType) {
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (t.subType !== TokenType.MapProcedure) continue;

            const name = (t.label ?? t.value.split('(')[0].trim()).toUpperCase();
            if (!name || excluded.has(name)) continue;

            // See validateCrossFilePlainCalls: the parameter list is skipped, across `|` lines (#775).
            const { proc, returnType } = declarationReturn(tokens, i);
            if (proc || !returnType) {
                excluded.add(name);
                warnableProcs.delete(name);
                continue;
            }
            if (!excluded.has(name)) warnableProcs.set(name, returnType);
        }
    }

    // Also collect GlobalProcedure subtypes defined in this file.
    // The MAP/CLASS passes above only find declarations; a procedure with a body
    // (GlobalProcedure) that is never declared in a MAP is missed by those paths.
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (!TokenHelper.isProcedureOrFunction(t) || t.subType !== TokenType.GlobalProcedure) continue;

        const name = (t.label ?? '').toUpperCase();
        if (!name || excluded.has(name)) continue;

        // The return type follows the parameter list, which may continue onto later lines (#775).
        const { hasParams, proc, returnType } = declarationReturn(tokens, i);
        if (proc) {
            excluded.add(name);
            warnableProcs.delete(name);
            continue;
        }
        if (!hasParams || !returnType) continue;
        if (!excluded.has(name)) warnableProcs.set(name, returnType);
    }

    if (warnableProcs.size === 0) return diagnostics;

    interface PlainCodeRange { start: number; end: number; }
    const codeRanges: PlainCodeRange[] = [];

    if (tokens.some(t => t.executionMarker)) {
        for (const r of getCodeBlockRanges(tokens)) {
            codeRanges.push({ start: r.start, end: r.end });
        }
    } else {
        let nonExecDepth = 0;
        let codeStart = -1;
        for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            const val = t.value.toUpperCase();

            if (t.type === TokenType.Structure && (val === 'MAP' || val === 'CLASS' || val === 'INTERFACE')) {
                if (codeStart !== -1) {
                    codeRanges.push({ start: codeStart, end: t.line - 1 });
                    codeStart = -1;
                }
                nonExecDepth++;
            }
            if (t.type === TokenType.EndStatement && nonExecDepth > 0) nonExecDepth--;
            if (nonExecDepth > 0) continue;

            if (t.type === TokenType.ExecutionMarker && val === 'CODE') {
                codeStart = t.line + 1;
                continue;
            }

            if (codeStart !== -1 &&
                (TokenHelper.isProcedureOrFunction(t) || t.type === TokenType.Routine) &&
                (val === 'PROCEDURE' || val === 'FUNCTION' || val === 'ROUTINE') &&
                t.line > codeStart) {
                const labelOnLine = (byLine.get(t.line) ?? []).find(l =>
                    l.start === 0 && l.type === TokenType.Label
                );
                if (labelOnLine) {
                    codeRanges.push({ start: codeStart, end: t.line - 1 });
                    codeStart = -1;
                }
            }
        }
        if (codeStart !== -1) {
            codeRanges.push({ start: codeStart, end: tokens[tokens.length - 1]?.line ?? 0 });
        }
    }

    if (codeRanges.length === 0) return diagnostics;

    const ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_:]*\s*[+\-*/&|]?=/;

    const inCode = linesInRanges(codeRanges, docLines.length); // #711
    for (let lineIdx = 0; lineIdx < docLines.length; lineIdx++) {
        if (!inCode[lineIdx]) continue;

        const rawLine = docLines[lineIdx];
        const stripped = rawLine.replace(/!.*/, '').trim(); // CRLF-safe — see comment above the first occurrence
        if (!stripped) continue;

        if (ASSIGN_RE.test(stripped)) continue;
        if (/^[A-Za-z_][A-Za-z0-9_]*\./.test(stripped)) continue;

        const identMatch = stripped.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
        if (!identMatch) continue;

        const callName = identMatch[1];
        if (!warnableProcs.has(callName.toUpperCase())) continue;

        const afterIdent = stripped.substring(callName.length).trimStart();
        if (afterIdent !== '') {
            if (!afterIdent.startsWith('(')) continue;
            let depth = 0, closeIdx = -1;
            for (let ci = 0; ci < afterIdent.length; ci++) {
                if (afterIdent[ci] === '(') depth++;
                else if (afterIdent[ci] === ')') {
                    depth--;
                    if (depth === 0) { closeIdx = ci; break; }
                }
            }
            if (closeIdx === -1) continue;
            if (afterIdent.substring(closeIdx + 1).trim()) continue;
        }

        const colStart = rawLine.search(/\S/);
        diagnostics.push({
            severity: DiagnosticSeverity.Warning,
            range: {
                start: { line: lineIdx, character: colStart >= 0 ? colStart : 0 },
                end: { line: lineIdx, character: colStart + stripped.length }
            },
            message: `Return value of '${callName}' is discarded. Capture the return value or add the PROC attribute to the declaration to suppress this warning.`,
            source: 'clarion'
        });
    }

    logger.info(`🔍 [RVD] validateDiscardedReturnValuesForPlainCalls produced ${diagnostics.length} diags uri=${document.uri}`);
    return diagnostics;
}

export async function validateDiscardedReturnValues(
    tokens: Token[],
    document: TextDocument,
    memberLocator: MemberLocatorService,
    getOpenDocumentContent?: (absPath: string) => string | null,
    isStale?: () => boolean
): Promise<Diagnostic[]> {
    const fnStart = Date.now();
    const diagnostics: Diagnostic[] = [];
    const docLines = document.getText().split('\n');
    const codeRanges = getCodeBlockRanges(tokens);
    if (codeRanges.length === 0) {
        perfLogger.perf("validateDiscardedReturnValues early-exit (no code ranges)", {
            ms: Date.now() - fnStart,
            uri: document.uri
        });
        return diagnostics;
    }

    // Receiver AND method names can legally contain ':' (e.g. `My:StringTheory`,
    // `My:My:Method` — see the tokenizer's own Label pattern), so both groups
    // must allow it, or a colon-named local/member silently falls out of this
    // whole diagnostic.
    //
    // Group 1 captures the WHOLE receiver chain (one or more "segment." runs),
    // not just the first segment — a call reached through an intermediate field,
    // e.g. a QUEUE holding a reference to a CLASS instance (`RecordQ.Item.Recalculate(...)`),
    // used to parse as objectName="RecordQ", methodName="Item", leaving ".Recalculate(...)"
    // as unconsumed text that failed the "anything after the closing paren?" guard
    // below and silently skipped the entire line. See the chain walk after the root
    // class is resolved, which mirrors ChainedPropertyResolver.resolveFinalClassName's
    // hover-side handling of the same shape.
    const DOTCALL_PREFIX = /^((?:[A-Za-z_][A-Za-z0-9_:]*\.)+)([A-Za-z_][A-Za-z0-9_:]*)/;

    // #158 Phase B Priority 1 — per-call-site memoization. Pre-#158 this loop
    // called `memberLocator.findMemberInClass` / `resolveDotAccess` once PER
    // line for every dot-access call site. On hot files (StringTheory.clw,
    // 72k tokens, hundreds of repeated `obj.method` patterns), that meant
    // hundreds of full cross-file include-chain walks. Most call sites
    // resolve to the same (objUpper, methodName.toUpper(), paramCount,
    // selfContext) tuple — so cache the promise per tuple and reuse.
    //
    // Cache key includes `selfContext` (range.selfClassName for SELF/PARENT)
    // because the receiver-class context can differ per code-range within
    // the same file (e.g., two CLASSes each with their own SELF references).
    const memberCache = new Map<string, Promise<{ type: string } | null>>();
    let dotCallSites = 0;
    let cacheHits = 0;

    // #305 — the #158 tuple memo only collapses REPEATS of the same method; distinct
    // methods on the same receiver each still paid a full multi-tier cross-file walk
    // (16s for 22 sites / 14 unique tuples on a generated report module — inherited
    // members miss every include-chain tier before the parent-chain tier hits).
    // Receivers repeat far more than (receiver, method) tuples, so:
    //   1. resolve each receiver's TYPE once (typeMemo), and
    //   2. enumerate each unique receiver CLASS's members (incl. ancestors) once
    //      (classMembersMemo, one inheritance-chain walk), answering every method
    //      lookup from the enumeration.
    // `callerClass=className` disables the access filter — parity with
    // findMemberInClass, which never filtered. A class that can't be enumerated
    // (interface receivers, GROUP/QUEUE types, unresolvable) falls back to the
    // #158 per-site path so decisions never regress.
    //
    // #345 phase 4: the memos were per-PASS — GlobalErrors re-resolved (2.5s)
    // and ErrorClass re-enumerated (184 members) on every one of the 4 startup
    // passes (cache_hits=0 measured on every pass). Module-level now, keyed by
    // (docUri, docVersion) with the #340 watcher epoch clearing everything on
    // any cross-file change.
    const rvdEpochNow = getCrossFileEpoch();
    if (rvdEpochNow !== rvdMemoEpoch || rvdTypeMemo.size > 500 || rvdTypeMemoFiles.size > 500 ||
        rvdClassMembersMemo.size > 500 || rvdClassMembersFiles.size > 500) {
        // #358: both memos are gated by their DECLARING files (recorded as contributing-file
        // mtimes), not the open doc — on an epoch bump validate each entry against those mtimes
        // instead of wiping wholesale. Library classes (StringTheory 1394 members) and stable
        // receiver types (GlobalErrors, ~1.3s to resolve) whose files never changed survive the
        // bump — the "warm was cold in disguise" cost this issue is about. The >500 ceiling
        // hard-resets each memo+files pair together; that also reaps any fingerprint orphaned
        // when an in-flight resolution's entry was dropped mid-build below.
        if (rvdTypeMemo.size > 500 || rvdTypeMemoFiles.size > 500) {
            rvdTypeMemo.clear();
            rvdTypeMemoFiles.clear();
        } else if (rvdEpochNow !== rvdMemoEpoch) {
            rvdRevalidateMemoByMtime(rvdTypeMemo, rvdTypeMemoFiles);
        }
        if (rvdClassMembersMemo.size > 500 || rvdClassMembersFiles.size > 500) {
            rvdClassMembersMemo.clear();
            rvdClassMembersFiles.clear();
        } else if (rvdEpochNow !== rvdMemoEpoch) {
            rvdRevalidateMemoByMtime(rvdClassMembersMemo, rvdClassMembersFiles);
        }
        rvdMemoEpoch = rvdEpochNow;
    }
    // Content is part of the identity (the #340/#344 lesson) — different text (test fixtures,
    // unsaved flows) must never share memos. #715 item 2: but only the DECLARATIONS - what a
    // receiver's type and a class's members are read from. Keyed by version, every edit re-resolved
    // every receiver (2.2 s a pass on a 61k-line module); an edit to code alone now reuses them.
    const { hash: rvdHash, length: declLength } = rvdDeclarationsHash(tokens, docLines);
    const rvdDocKey = `${document.uri.toLowerCase()}|decl|${declLength}|${rvdHash}`;
    // #358: the open doc's own FS path, so class members enumerated from live tokens are
    // excluded from the mtime fingerprint (their validity is pinned by rvdDocKey above).
    const openDocPathLower = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\').toLowerCase();
    // #358-cold: on the first pass for this doc content, seed the memos from the
    // persisted envelope — a restart then skips the multi-second cold enumeration
    // (thisStartup ~3.2s measured) instead of re-walking the include universe.
    const rvdDiskSignature = `${RVD_RESOLUTION_RULES}|decl|${declLength}|${rvdHash}`;
    await seedRvdMemosFromDisk(rvdDocKey, openDocPathLower, rvdDiskSignature);
    const typeMemo = {
        get: (k: string) => rvdTypeMemo.get(`${rvdDocKey}|${k}`),
        set: (k: string, v: Promise<{ typeName: string; isClass: boolean; isReference: boolean } | null>) =>
            rvdTypeMemo.set(`${rvdDocKey}|${k}`, v),
    };
    const classMembersMemo = {
        get: (k: string) => rvdClassMembersMemo.get(`${rvdDocKey}|${k}`),
        set: (k: string, v: Promise<Map<string, OverloadCandidate[]> | null>) =>
            rvdClassMembersMemo.set(`${rvdDocKey}|${k}`, v),
    };
    let enumResolvedSites = 0;
    let fallbackSites = 0;
    // #358 observability: module-level memo hit/miss per pass. A warm re-validation whose
    // memos survived the epoch bump shows *_misses=0 (nothing re-resolved / re-enumerated);
    // a cold pass shows misses>0. This makes the fix self-evident in one perf line, without
    // eyeballing dotcall_loop deltas that TokenCache warmth confounds.
    let typeMemoHits = 0, typeMemoMisses = 0;
    let classMemoHits = 0, classMemoMisses = 0;

    const countParamsInSignature = (line: string): number => {
        const match = line.match(/(?:PROCEDURE|FUNCTION)\s*\(([^)]*)\)/i); // #247
        if (!match) return 0;
        const paramList = match[1].trim();
        if (!paramList) return 0;
        let depth = 0, count = 0;
        for (const char of paramList) {
            if (char === '(') depth++;
            else if (char === ')') depth--;
            else if (char === ',' && depth === 0) count++;
        }
        return count + 1;
    };

    const getClassMembers = (className: string): Promise<Map<string, OverloadCandidate[]> | null> => {
        const classKey = className.toLowerCase();
        const fullKey = `${rvdDocKey}|${classKey}`; // #358: aligns with classMembersMemo's stored key
        let promise = classMembersMemo.get(classKey);
        if (promise) classMemoHits++; else classMemoMisses++;
        if (!promise) {
            promise = (async () => {
                try {
                    const enumStart = Date.now();
                    const items = await memberLocator.enumerateMembersInClass(className, document, className);
                    const enumMs = Date.now() - enumStart;
                    if (enumMs >= 250) {
                        perfLogger.perf("RVD slow class enumeration", {
                            class: className, ms: enumMs, members: items?.length ?? 0
                        });
                    }
                    if (!items || items.length === 0) {
                        rvdClassMembersFiles.set(fullKey, null); // #358: no provenance → drop on next bump
                        return null;
                    }
                    // #358: record the declaring-file mtimes so this entry survives an epoch bump
                    // when those files are unchanged (excludes the open doc, pinned by rvdDocKey).
                    rvdClassMembersFiles.set(fullKey, rvdFingerprintPaths(items.map(it => it.file), openDocPathLower));
                    const byName = new Map<string, OverloadCandidate[]>();
                    for (const item of items) {
                        const nameKey = item.name.toLowerCase();
                        let list = byName.get(nameKey);
                        if (!list) { list = []; byName.set(nameKey, list); }
                        list.push({
                            type: item.type,
                            line: item.line,
                            paramCount: countParamsInSignature(item.signature),
                            signature: item.signature
                        });
                    }
                    return byName;
                } catch {
                    rvdClassMembersFiles.set(fullKey, null); // #358: enumeration failure → drop on next bump
                    return null; // enumeration failure → per-site fallback, never a dead validator
                }
            })();
            classMembersMemo.set(classKey, promise);
        }
        return promise;
    };

    // #297: this loop measured 3.9s on a 5k-token generated module (dotcall_loop_ms=3876,
    // essentially one sync stretch) and scales with document size — on the 20k-token gl1.clw
    // it pinned the LSP loop long enough to starve an in-memory tree request past its 15s
    // timeout. Yield on a time budget so interactive requests interleave.
    const timeSlice = makeTimeSlicer();

    // #711 — the first range covering each line (what `codeRanges.find` returned), built once.
    const rangeOfLine: (typeof codeRanges[number] | undefined)[] = new Array(docLines.length);
    for (const r of codeRanges) {
        for (let l = Math.max(0, r.start); l <= r.end && l < docLines.length; l++) {
            if (!rangeOfLine[l]) rangeOfLine[l] = r;
        }
    }

    for (let lineIdx = 0; lineIdx < docLines.length; lineIdx++) {
        await timeSlice();
        // The document changed under this pass. The caller's stale-version guard discards
        // this pass's answer regardless, so stop here rather than finish the walk: a cold
        // pass on a large module runs for seconds, and while the user types each superseded
        // pass would otherwise keep running beside the live one, sharing the single thread
        // with interactive requests (a member-completion walk measured 24 ms alone and
        // 2.5 s with two abandoned passes still resolving receivers next to it).
        if (isStale?.()) {
            perfLogger.perf("validateDiscardedReturnValues aborted (document changed)", {
                ms: Date.now() - fnStart,
                line: lineIdx,
                lines: docLines.length,
                uri: document.uri
            });
            return [];
        }
        const range = rangeOfLine[lineIdx]; // #711 — was a search of every range per line
        if (!range) continue;

        const rawLine = docLines[lineIdx];
        const stripped = rawLine.replace(/!.*/, '').trim(); // CRLF-safe — see comment above the first occurrence
        if (!stripped) continue;

        const prefixMatch = stripped.match(DOTCALL_PREFIX);
        if (!prefixMatch) continue;

        // prefixMatch[1] is the chain-with-trailing-dot ("RecordQ.Item." or just "St.");
        // drop the trailing dot and split to get every segment before the method name.
        const chainSegments = prefixMatch[1].slice(0, -1).split('.');
        const objectName = chainSegments[0];
        const intermediateSegments = chainSegments.slice(1); // [] for a plain object.method call
        const methodName = prefixMatch[2];
        const afterMatch = stripped.substring(prefixMatch[0].length).trimStart();

        let argsStr = '';
        if (afterMatch === '') {
            // no-paren call
        } else if (afterMatch.startsWith('(')) {
            let depth = 0;
            let closeIdx = -1;
            for (let i = 0; i < afterMatch.length; i++) {
                if (afterMatch[i] === '(') depth++;
                else if (afterMatch[i] === ')') {
                    depth--;
                    if (depth === 0) { closeIdx = i; break; }
                }
            }
            if (closeIdx === -1) continue;
            const afterClose = afterMatch.substring(closeIdx + 1).trim();
            if (afterClose) continue;
            argsStr = afterMatch.substring(1, closeIdx);
        } else {
            continue;
        }

        let paramCount = 0;
        if (argsStr.trim()) {
            paramCount = 1;
            let depth = 0;
            for (const ch of argsStr) {
                if (ch === '(' || ch === '[') depth++;
                else if (ch === ')' || ch === ']') depth--;
                else if (ch === ',' && depth === 0) paramCount++;
            }
        }

        dotCallSites++;

        const objUpper = objectName.toUpperCase();
        const isSelfOrParent = objUpper === 'SELF' || objUpper === 'PARENT';
        if (isSelfOrParent && !range.selfClassName) continue;

        // #305: receiver class — from the code range for SELF/PARENT, else one
        // memoized type resolution per receiver name.
        let className: string | null;
        if (isSelfOrParent) {
            className = range.selfClassName!;
        } else {
            let typePromise = typeMemo.get(objUpper);
            if (typePromise) typeMemoHits++; else typeMemoMisses++;
            if (!typePromise) {
                // #310 follow-up: name slow receiver-type resolutions — the 8.5s→6.6s
                // shortfall means the cost split (type resolution vs enumeration vs
                // guard-skipped SDI) is not what the aggregate line suggests.
                const typeStart = Date.now();
                const typeFullKey = `${rvdDocKey}|${objUpper}`; // #358: aligns with typeMemo's stored key
                // #358: capture the file(s) whose content determined this type so the memo
                // survives an unrelated epoch bump (GlobalErrors ~1.3s otherwise re-resolves).
                const typeProvenance = new Set<string>();
                // #654: a CLASS label this document declares is the class itself, as hover and Go
                // to Definition read it (#611, MemberLocatorService.resolveReceiverClass) - not a
                // variable of its parent's type (#642), which lost every method the local class
                // declares itself. Read from the open document only, so no provenance to record.
                const ownLabel = nearestClassLabel(tokens, objectName, lineIdx);
                typePromise = ownLabel
                    ? Promise.resolve({ typeName: ownLabel.value, isClass: true, isReference: false })
                    : memberLocator.resolveVariableType(objectName, tokens, document, undefined, typeProvenance);
                typePromise.then((info) => {
                    rvdTypeMemoFiles.set(typeFullKey, info
                        ? rvdFingerprintPaths(typeProvenance, openDocPathLower)
                        : null); // #358: unresolved type → no provenance → drop on next bump
                    const typeMs = Date.now() - typeStart;
                    if (typeMs >= 250) {
                        perfLogger.perf("RVD slow receiver-type resolution", { object: objectName, ms: typeMs });
                    }
                }).catch(() => { rvdTypeMemoFiles.set(typeFullKey, null); });
                typeMemo.set(objUpper, typePromise);
            }
            const typeInfo = await typePromise;
            if (!typeInfo) {
                logger.debug(`🔍 Line ${lineIdx + 1}: receiver type unresolved for ${objectName}.${methodName}`);
                continue; // parity: resolveDotAccess skipped on a type miss
            }
            className = typeInfo.typeName;
        }

        // Chain walk: for `RecordQ.Item.Recalculate`, intermediateSegments=["Item"] sits
        // between the resolved root class (RecordQ's QUEUE type) and the final method —
        // walk each one to the class that actually owns the final member. Uncached
        // (unlike the root/type and class-member memos above): only chains deeper than
        // the common object.method case pay this, and findMemberInClass already handles
        // CLASS/QUEUE/GROUP intermediate fields (proven by ChainedPropertyResolver's
        // identical hover-side walk).
        let chainBroken = false;
        for (const segmentName of intermediateSegments) {
            const segMemberInfo = await memberLocator.findMemberInClass(className, segmentName, document);
            if (!segMemberInfo) {
                logger.debug(`🔍 Line ${lineIdx + 1}: chain segment "${segmentName}" not found in "${className}" (${objectName}.${methodName})`);
                chainBroken = true;
                break;
            }
            const nextClass = chainTargetClass(segMemberInfo);
            if (!nextClass) {
                logger.debug(`🔍 Line ${lineIdx + 1}: chain segment "${segmentName}" type "${segMemberInfo.type}" is not navigable`);
                chainBroken = true;
                break;
            }
            className = nextClass;
        }
        if (chainBroken) continue;

        let typeStr: string | null = null;
        const members = await getClassMembers(className);
        if (members) {
            enumResolvedSites++;
            const candidates = members.get(methodName.toLowerCase());
            // Class known, member absent → the tiered path also resolved null here.
            if (!candidates || candidates.length === 0) continue;
            // #621 — an overloaded name is only a discarded return when EVERY overload the call
            // could bind to returns a value. `selectBestMemberOverload` discriminates on argument
            // COUNT, so where two overloads accept the same count it picks one arbitrarily:
            // VitTokenize declares `JoinToks(LONG pStart=1, LONG pEnd=0),STRING` and
            // `JoinToks(StringTheory st, LONG pStart=1, LONG pEnd=0)` — both accept one argument,
            // and `self.tk.JoinToks(pOut)` was reported against the STRING one though it binds to
            // the second, which returns nothing. Only the argument's TYPE separates those, so
            // rather than guess, stay silent when any viable overload returns nothing. A warning
            // should prefer a false negative to a false positive; a name whose overloads ALL
            // return a value (StringTheory's ten `Instring` prototypes) still warns.
            const viable = candidates.filter(c => overloadAcceptsArgs(c, paramCount));
            if (viable.length > 0 && viable.some(c => !isNonProcReturnMethod(c.type ?? ''))) continue;
            const best = selectBestMemberOverload(candidates, paramCount);
            if (!best) continue;
            typeStr = best.type;
        } else {
            // Class not enumerable — #158 per-site tiered path (interface receivers,
            // GROUP/QUEUE types), memoized per (obj|method|paramCount|selfContext).
            fallbackSites++;
            const selfContext = isSelfOrParent ? (range.selfClassName ?? '') : '';
            // Keyed by the resolved (possibly chain-walked) class, not objUpper: two
            // chains can share a root name but end at different classes (e.g.
            // Holder.RefA.Foo vs Holder.RefB.Foo), and objUpper alone would collide them.
            const cacheKey = `${className.toUpperCase()}|${methodName.toUpperCase()}|${paramCount}|${selfContext}`;

            let memberInfoPromise = memberCache.get(cacheKey);
            if (!memberInfoPromise) {
                if (isSelfOrParent) {
                    memberInfoPromise = memberLocator.findMemberInClass(range.selfClassName!, methodName, document, paramCount);
                } else {
                    memberInfoPromise = memberLocator.resolveDotAccess(objectName, methodName, document, paramCount);
                }
                memberCache.set(cacheKey, memberInfoPromise);
            } else {
                cacheHits++;
            }
            const memberInfo = await memberInfoPromise;

            if (!memberInfo) {
                logger.debug(`🔍 Line ${lineIdx + 1}: no memberInfo resolved for ${objectName}.${methodName}`);
                continue;
            }
            typeStr = memberInfo.type ?? '';
        }

        logger.debug(`🔍 Line ${lineIdx + 1}: ${objectName}.${methodName} → type="${typeStr}" isNonProc=${isNonProcReturnMethod(typeStr ?? '')}`);
        if (!isNonProcReturnMethod(typeStr ?? '')) continue;

        const colStart = rawLine.search(/\S/);
        diagnostics.push({
            severity: DiagnosticSeverity.Warning,
            range: {
                start: { line: lineIdx, character: colStart >= 0 ? colStart : 0 },
                end: { line: lineIdx, character: colStart + stripped.length }
            },
            message: `Return value of '${prefixMatch[0]}' is discarded. Capture the return value or add the PROC attribute to the declaration to suppress this warning.`,
            source: 'clarion'
        });
    }

    const dotCallMs = Date.now() - fnStart;

    const crossFileStart = Date.now();
    // Counted for this pass alone: a pass is asynchronous, and another may run in between.
    const crossFileCounts: CrossFileCounts = { scanned: 0, skipped: 0, capped: false };
    const crossFileDiags = await validateCrossFilePlainCalls(tokens, document, docLines, codeRanges, crossFileCounts, getOpenDocumentContent, isStale);
    lastCrossFileCounts = crossFileCounts;
    diagnostics.push(...crossFileDiags);
    const crossFileMs = Date.now() - crossFileStart;

    // #358-cold: something new was resolved this pass — persist the doc's memo
    // entries so the next session's first pass seeds from disk instead of
    // re-enumerating. Awaiting is cheap: every promise is settled by pass end.
    if (typeMemoMisses + classMemoMisses > 0) {
        await persistRvdMemos(rvdDocKey, openDocPathLower, rvdDiskSignature);
    }

    perfLogger.perf("validateDiscardedReturnValues complete", {
        total_ms: Date.now() - fnStart,
        dotcall_loop_ms: dotCallMs,
        crossfile_ms: crossFileMs,
        crossfile_files_scanned: crossFileCounts.scanned,
        crossfile_files_skipped: crossFileCounts.skipped,
        crossfile_scan_capped: crossFileCounts.capped ? 1 : 0,
        dotcall_sites: dotCallSites,
        enum_classes: rvdClassMembersMemo.size,
        enum_resolved_sites: enumResolvedSites,
        fallback_sites: fallbackSites,
        cache_hits: cacheHits,
        cache_unique_keys: memberCache.size,
        // #358: module-level memo reuse this pass — *_misses=0 on a warm re-validation whose
        // memos survived the epoch bump; misses>0 cold. The direct proof of the #358 fix.
        type_memo_hits: typeMemoHits,
        type_memo_misses: typeMemoMisses,
        class_memo_hits: classMemoHits,
        class_memo_misses: classMemoMisses,
        diag_count: diagnostics.length,
        uri: document.uri
    });

    return diagnostics;
}
