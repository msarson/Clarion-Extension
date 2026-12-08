/**
 * ReferenceCountIndex — #294: one-pass inverted identifier-occurrence index.
 *
 * Answers "how many times does name X appear across the solution" in O(1),
 * replacing the per-lens Find-All-References scans that cost O(lenses × files)
 * (measured: never completed at true solution scale; single scans up to 106s).
 *
 * Deliberately APPROXIMATE: counts comment/string-stripped identifier
 * occurrences by lowercased name via a regex word scan — no tokenization, no
 * scope resolution. The CodeLens displays this count; clicking the lens runs
 * the real (scoped, exact) Find-All-References. Same trade the issue ratified.
 *
 * Persistence mirrors the SDI (#290) / FRG (#307) pattern: per-file counts
 * keyed by mtime in an OS-temp JSON; warm starts are stat-only. Built in the
 * background AFTER the startup chain completes, batched + yielding.
 *
 * #938 — a file the editor has open is answered for from the editor's text, not
 * from disk: every search reads an open file as the editor holds it, so a count
 * taken from the disk copy would prune a name typed and not yet saved. updateFile
 * marks the file open, closeFile hands it back to the disk copy, and while it is
 * open neither the build, the freshness pass nor mayContain reads the file. The
 * cache kept for the next start holds disk counts only.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import LoggerManager from '../logger';
import { readSourceText, readSourceTextAsync } from '../utils/SourceText'; // #879

const logger = LoggerManager.getLogger("ReferenceCountIndex");
logger.setLevel("error");
const perfLogger = LoggerManager.getLogger("ReferenceCountIndex.Perf", "perf");

// 2: #525 — prefixed labels (GLO:Name) are recorded whole as well as by segment.
const DISK_CACHE_VERSION = 3; // #879 — sources decoded as the editor decodes them

interface RefIndexDiskEntry { mtimeMs: number; counts: Record<string, number>; }
interface RefIndexDiskFile {
    version: number;
    files: Record<string, RefIndexDiskEntry>;
}

export interface RefIndexBuildStats { files: number; scanned: number; reusedFromDisk: number; ms: number; uniqueNames: number; }

// Structural keywords that can never be a lens symbol — skipping them keeps the
// map (and its disk cache) small. Conservative: only unambiguous structure /
// flow words; data types are NOT excluded (a class could shadow one in theory).
// #319: exported — the undeclared-variable validator filters its cross-file
// candidates against the same list (the tokenizer emits e.g. DO as a Variable
// token, and hover's KeywordService doesn't carry every structural word).
export const CLARION_STRUCTURAL_WORDS = new Set([
    'if', 'then', 'else', 'elsif', 'end', 'of', 'do', 'loop', 'while', 'until', 'times',
    'case', 'orof', 'to', 'by', 'cycle', 'break', 'return', 'exit', 'goto', 'execute',
    'accept', 'begin', 'code', 'data', 'map', 'module', 'member', 'program', 'include',
    'procedure', 'function', 'routine', 'class', 'interface', 'queue', 'group', 'file',
    'record', 'view', 'window', 'report', 'application', 'and', 'or', 'not', 'xor',
    'true', 'false', 'null', 'self', 'parent', 'omit', 'compile', 'section', 'equate',
    'once', 'name', 'type', 'proc', 'raw', 'pascal', 'c', 'dll', 'link', 'external',
    'static', 'thread', 'private', 'protected', 'virtual', 'derived', 'implements',
]);

// #525 — a Clarion label may carry a prefix joined by a single colon (GLO:Name,
// GBL:Owner, CUS:Name). The scan records the joined name AND each segment: FAR on
// a prefixed global asks for the whole name, field lookups ask for the bare field
// name with the prefix applied separately. A double colon (Menu::MENUBAR1, a
// routine label) is not a prefix and ends the match.
const WORD_RE = /[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z_][A-Za-z0-9_]*)*/g;
// Clarion string literal: single quotes, '' escapes inside.
const STRING_RE = /'(?:[^']|'')*'/g;

export class ReferenceCountIndex {
    private static instance: ReferenceCountIndex;

    /** normalized path (lowercase, forward slashes) → nameLower → occurrence count */
    private perFile = new Map<string, Map<string, number>>();
    private totals = new Map<string, number>();
    /** on-disk mtime each file's counts were scanned at — #315 stale-prune guard */
    private fileMtimes = new Map<string, number>();
    /**
     * when each file's mtime was last confirmed by the BATCHED pass
     * (verifyFilesFresh). An open file has no entry: its date is not looked at
     * (#938). The TTL only needs to span
     * one FAR pass (verify runs at each search's start) — kept short so a
     * regen right after a search is re-detected almost immediately. The sync
     * stat path deliberately never writes here: memoizing it would let a
     * regen inside the window be silently pruned (the #315 regen pins).
     */
    private verifiedAt = new Map<string, number>();
    private static readonly VERIFY_TTL_MS = 5_000;
    /**
     * #938 — the files the editor has open, by the same key as perFile. Their counts are
     * those of the editor's text and are not replaced from disk while they are here. The
     * value says whether the index has the file from a build: one it knows only from the
     * editor is forgotten when it is closed.
     */
    private openFiles = new Map<string, boolean>();

    private _built = false;
    private _building = false;
    private _lastBuildStats: RefIndexBuildStats | undefined;

    private constructor() { /* singleton */ }

    public static getInstance(): ReferenceCountIndex {
        if (!ReferenceCountIndex.instance) {
            ReferenceCountIndex.instance = new ReferenceCountIndex();
        }
        return ReferenceCountIndex.instance;
    }

    public get isBuilt(): boolean { return this._built; }
    public get isBuilding(): boolean { return this._building; }
    public get lastBuildStats(): RefIndexBuildStats | undefined { return this._lastBuildStats; }

    /**
     * O(1)-ish approximate occurrence count for a symbol name. Returns
     * undefined when the index isn't built (callers fall back to the scan path).
     *
     * Plain names count solution-wide. Dotted lens symbols (`ThisGPF.Initialize`)
     * count their LAST segment only in files where the QUALIFIER also occurs —
     * #315: the solution-wide bare-name total answered "3372 references" for a
     * ubiquitous member name like `initialize`; qualifier co-occurrence keeps
     * the estimate anchored to files that actually deal with that class.
     */
    public getCount(symbolName: string): number | undefined {
        if (!this._built) return undefined;
        const parts = symbolName.toLowerCase().split('.').filter(Boolean);
        const short = parts.pop();
        if (!short) return undefined;
        const qualifier = parts.pop();
        if (!qualifier) return this.totals.get(short) ?? 0;

        let sum = 0;
        for (const counts of this.perFile.values()) {
            if ((counts.get(qualifier) ?? 0) === 0) continue;
            sum += counts.get(short) ?? 0;
        }
        return sum;
    }

    /**
     * #315 follow-up — occurrence count of a symbol's last segment within ONE
     * file. Used for lenses on locally-declared classes (module/procedure
     * scope): the class is invisible outside its declaring file, so counting
     * anywhere else (CapeSoft GPF Reporter generates an identical ThisGPF into
     * every app) inflates the estimate across applications. Returns undefined
     * when unbuilt or the file isn't indexed (caller may sync the live buffer
     * via updateFile and retry).
     */
    public getCountInFile(symbolName: string, fsPathOrUri: string): number | undefined {
        if (!this._built) return undefined;
        const short = symbolName.split('.').pop()?.toLowerCase() ?? '';
        if (!short) return undefined;
        const counts = this.perFile.get(this.toIndexPath(fsPathOrUri));
        if (!counts) return undefined;
        return counts.get(short) ?? 0;
    }

    /**
     * #315 follow-up — occurrence count of a symbol's last segment across a
     * SET of files, deduplicated. Used for lenses on classes declared at
     * global scope in a PROGRAM CLW: visible app-wide, so the estimate covers
     * the program file + its MEMBER modules (per the file-relationship graph)
     * while still excluding other applications. Returns undefined when
     * unbuilt or when NONE of the listed files is indexed.
     */
    public getCountInFiles(symbolName: string, fsPathsOrUris: string[]): number | undefined {
        if (!this._built) return undefined;
        const short = symbolName.split('.').pop()?.toLowerCase() ?? '';
        if (!short) return undefined;
        let sum = 0;
        let anyKnown = false;
        const seen = new Set<string>();
        for (const f of fsPathsOrUris) {
            const p = this.toIndexPath(f);
            if (seen.has(p)) continue;
            seen.add(p);
            const counts = this.perFile.get(p);
            if (!counts) continue;
            anyKnown = true;
            sum += counts.get(short) ?? 0;
        }
        return anyKnown ? sum : undefined;
    }

    /**
     * #315 — safe-prune probe for FAR candidate files: false ONLY when the file
     * is indexed and provably contains zero occurrences of `name`. Unknown
     * files, stoplist names (never counted), and the unbuilt state answer true.
     * The word scan is a superset of tokenized identifiers (both strip strings
     * and ! comments), so a zero here means no reference can match in the file.
     */
    public mayContain(fsPathOrUri: string, name: string): boolean {
        if (!this._built) return true;
        const nameLower = name.toLowerCase();
        if (CLARION_STRUCTURAL_WORDS.has(nameLower)) return true;
        const filePath = this.toIndexPath(fsPathOrUri);
        const counts = this.perFile.get(filePath);
        if (!counts) return true;
        if ((counts.get(nameLower) ?? 0) > 0) return true;
        // #938: an open file is searched as the editor holds it, and these are that text's
        // counts. The disk copy is not asked.
        if (this.openFiles.has(filePath)) return false;

        // Zero count → prune ONLY if the on-disk file still matches the scan.
        // Clarion app generation rewrites CLW files with no editor event; a
        // stale entry must not silently drop references from FAR results.
        const recorded = this.fileMtimes.get(filePath);
        if (recorded === undefined) return true;
        // #315: a recent verification (verifyFilesFresh batch at FAR start, or a
        // prior stat here) means no re-stat — the per-file SYNC stat cost 9.8s
        // over 2,963 cold pruned files in ONE call on Mark's VM (~3.3ms/stat).
        const verified = this.verifiedAt.get(filePath);
        if (verified !== undefined && Date.now() - verified < ReferenceCountIndex.VERIFY_TTL_MS) return false;
        try {
            const mtimeMs = fs.statSync(filePath).mtimeMs;
            if (mtimeMs === recorded) return false;
            // Regenerated since the scan — self-heal the entry, answer fresh.
            this.setFileCounts(filePath, ReferenceCountIndex.scanContent(readSourceText(filePath)));
            this.fileMtimes.set(filePath, mtimeMs);
            this.verifiedAt.set(filePath, Date.now());
            return (this.perFile.get(filePath)?.get(nameLower) ?? 0) > 0;
        } catch {
            return true; // can't verify — never prune blind
        }
    }

    /**
     * #315 — batched ASYNC freshness pass over candidate files, called once at
     * the start of a FAR search. Stats run 32-wide in parallel (~hundreds of ms
     * cold for thousands of files vs ~10s of serial sync stats inside
     * mayContain); regenerated files are re-scanned so subsequent mayContain
     * answers are both fast (TTL-verified, no stat) and fresh.
     */
    public async verifyFilesFresh(fsPathsOrUris: string[]): Promise<void> {
        if (!this._built) return;
        const now = Date.now();
        const paths = fsPathsOrUris
            .map(f => this.toIndexPath(f))
            .filter(p => this.perFile.has(p))
            .filter(p => !this.openFiles.has(p)) // #938: the editor's text, not the disk copy
            .filter(p => {
                const v = this.verifiedAt.get(p);
                return v === undefined || now - v >= ReferenceCountIndex.VERIFY_TTL_MS;
            });
        const BATCH = 32;
        for (let i = 0; i < paths.length; i += BATCH) {
            await Promise.all(paths.slice(i, i + BATCH).map(async p => {
                try {
                    const mtimeMs = (await fs.promises.stat(p)).mtimeMs;
                    if (this.fileMtimes.get(p) !== mtimeMs) {
                        const content = await readSourceTextAsync(p);
                        if (this.openFiles.has(p)) return; // opened while the disk was read
                        this.setFileCounts(p, ReferenceCountIndex.scanContent(content));
                        this.fileMtimes.set(p, mtimeMs);
                    }
                    if (this.openFiles.has(p)) return;
                    this.verifiedAt.set(p, Date.now());
                } catch {
                    this.verifiedAt.delete(p); // unreadable — mayContain answers true
                }
            }));
        }
    }

    /** Build (or rebuild) over the given project files. Batched + yielding. */
    public async buildInBackground(projectFiles: string[]): Promise<void> {
        if (this._building) return;
        this._building = true;
        const buildStart = Date.now();
        // #938: an open file keeps the counts of the editor's text through a rebuild.
        const openCounts: [string, Map<string, number>][] = [];
        for (const p of this.openFiles.keys()) {
            const counts = this.perFile.get(p);
            if (counts) openCounts.push([p, counts]);
            this.openFiles.set(p, false); // from this build only if its list holds the file
        }
        this.perFile.clear();
        this.totals.clear();
        this.fileMtimes.clear();
        for (const [p, counts] of openCounts) this.setFileCounts(p, counts);

        const diskCache = this.loadDiskCache(projectFiles);
        const freshEntries: Record<string, RefIndexDiskEntry> = {};
        let scanned = 0;
        let reusedFromDisk = 0;

        const BATCH = 32;
        const files = projectFiles.map(f => this.normalizePath(f));
        for (let i = 0; i < files.length; i += BATCH) {
            const batch = files.slice(i, i + BATCH);
            await Promise.all(batch.map(async filePath => {
                let mtimeMs: number | undefined;
                try { mtimeMs = (await fs.promises.stat(filePath)).mtimeMs; } catch { return; }

                // The disk copy's counts: reused when the file's date is the cached one, else scanned.
                let counts: Map<string, number>;
                const cached = diskCache?.files[filePath];
                if (cached && cached.mtimeMs === mtimeMs) {
                    reusedFromDisk++;
                    freshEntries[filePath] = cached;
                    counts = new Map(Object.entries(cached.counts));
                } else {
                    try {
                        const content = await readSourceTextAsync(filePath);
                        counts = ReferenceCountIndex.scanContent(content);
                        scanned++;
                        freshEntries[filePath] = { mtimeMs, counts: Object.fromEntries(counts) };
                    } catch { return; /* unreadable — skip */ }
                }
                // #938: they go to the cache for the next start either way. For a file the
                // editor has open (asked here, after the disk was read: an edit may have
                // arrived meanwhile) the index keeps the counts of the editor's text.
                if (this.openFiles.has(filePath)) {
                    this.openFiles.set(filePath, true);
                    return;
                }
                this.setFileCounts(filePath, counts);
                this.fileMtimes.set(filePath, mtimeMs);
            }));
            // Yield between batches so this never competes with interactive work.
            await new Promise<void>(resolve => setImmediate(resolve));
        }

        this._built = true;
        this._building = false;
        this._lastBuildStats = {
            files: files.length,
            scanned,
            reusedFromDisk,
            ms: Date.now() - buildStart,
            uniqueNames: this.totals.size
        };
        await this.saveDiskCache(projectFiles, freshEntries);
        perfLogger.perf("RefIndex build complete", {
            ms: this._lastBuildStats.ms,
            files: files.length,
            scanned,
            reused_from_disk: reusedFromDisk,
            unique_names: this.totals.size
        });
    }

    /**
     * The editor's text of an open file: scanned, the totals adjusted by the difference, and
     * the file marked open (#938). Recorded before the index is built too: a document open
     * at startup, with or without unsaved text, would otherwise be read from disk by the build.
     */
    public updateFile(fsPathOrUri: string, content: string): void {
        const p = this.toIndexPath(fsPathOrUri);
        // Counts already here for a file not yet open can only have come from a build.
        if (!this.openFiles.has(p)) this.openFiles.set(p, this.perFile.has(p));
        this.setFileCounts(p, ReferenceCountIndex.scanContent(content));
    }

    /**
     * #938 — the editor closed the file: whatever it held and did not save is gone, and the
     * disk copy is what a search reads again. The date the counts were read at is forgotten,
     * so the file is not skipped on them (mayContain answers true for a file with no date)
     * and the next freshness pass reads the disk copy. A file the index knows only from the
     * editor is forgotten whole, as it was before it was opened. Nothing is read here. A
     * file that was never marked open is left as it is.
     */
    public closeFile(fsPathOrUri: string): void {
        const p = this.toIndexPath(fsPathOrUri);
        const fromBuild = this.openFiles.get(p);
        if (fromBuild === undefined) return;
        this.openFiles.delete(p);
        this.fileMtimes.delete(p);
        this.verifiedAt.delete(p);
        if (!fromBuild) {
            this.setFileCounts(p, new Map());
            this.perFile.delete(p);
        }
    }

    /** Accepts a file:/// URI (incl. %3A drive-colon encodings) or an fs path. */
    private toIndexPath(fsPathOrUri: string): string {
        return this.normalizePath(
            fsPathOrUri.startsWith('file:')
                ? decodeURIComponent(fsPathOrUri.replace(/^file:\/\/\/?/i, ''))
                : fsPathOrUri
        );
    }

    public reset(): void {
        this.perFile.clear();
        this.totals.clear();
        this.fileMtimes.clear();
        this.verifiedAt.clear();
        this.openFiles.clear();
        this._built = false;
        this._building = false;
        this._lastBuildStats = undefined;
    }

    /** Replace a file's counts, adjusting the global totals by the delta. */
    private setFileCounts(filePath: string, counts: Map<string, number>): void {
        const old = this.perFile.get(filePath);
        if (old) {
            for (const [name, n] of old) {
                const t = (this.totals.get(name) ?? 0) - n;
                if (t <= 0) this.totals.delete(name); else this.totals.set(name, t);
            }
        }
        this.perFile.set(filePath, counts);
        for (const [name, n] of counts) {
            this.totals.set(name, (this.totals.get(name) ?? 0) + n);
        }
    }

    /** Comment/string-stripped identifier occurrence scan. Exported for tests. */
    public static scanContent(content: string): Map<string, number> {
        const counts = new Map<string, number>();
        for (let line of content.split(/\r?\n/)) {
            // Strings first ('' escapes handled by the regex), then line comments.
            line = line.replace(STRING_RE, ' ');
            const bang = line.indexOf('!');
            if (bang !== -1) line = line.substring(0, bang);

            WORD_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = WORD_RE.exec(line)) !== null) {
                const word = m[0].toLowerCase();
                if (word.includes(':')) {
                    counts.set(word, (counts.get(word) ?? 0) + 1);
                    for (const part of word.split(':')) {
                        if (CLARION_STRUCTURAL_WORDS.has(part)) continue;
                        counts.set(part, (counts.get(part) ?? 0) + 1);
                    }
                    continue;
                }
                if (CLARION_STRUCTURAL_WORDS.has(word)) continue;
                counts.set(word, (counts.get(word) ?? 0) + 1);
            }
        }
        return counts;
    }

    // ── Persistence (SDI/#290 pattern) ─────────────────────────────────────────

    private normalizePath(p: string): string {
        return p.toLowerCase().replace(/\\/g, '/');
    }

    private diskCachePath(projectFiles: string[]): string {
        const key = projectFiles.map(f => this.normalizePath(f)).sort().join(';');
        const hash = crypto.createHash('md5').update(key).digest('hex').slice(0, 16);
        return path.join(os.tmpdir(), 'clarion-extension-refindex', `refidx-${hash}.json`);
    }

    private loadDiskCache(projectFiles: string[]): RefIndexDiskFile | null {
        try {
            const raw = fs.readFileSync(this.diskCachePath(projectFiles), 'utf8');
            const parsed = JSON.parse(raw) as RefIndexDiskFile;
            if (parsed?.version !== DISK_CACHE_VERSION || typeof parsed.files !== 'object') return null;
            return parsed;
        } catch {
            return null;
        }
    }

    private async saveDiskCache(projectFiles: string[], files: Record<string, RefIndexDiskEntry>): Promise<void> {
        try {
            const file = this.diskCachePath(projectFiles);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            await fs.promises.writeFile(file, JSON.stringify({ version: DISK_CACHE_VERSION, files } satisfies RefIndexDiskFile));
        } catch (err) {
            logger.debug(`[RefIndex] disk cache save failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}
