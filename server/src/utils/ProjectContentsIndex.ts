import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import * as path from 'path';
import { SolutionManager } from '../solution/solutionManager';
import LoggerManager from '../logger';
import { readSourceTextAsync } from './SourceText';
import { toFsPath } from './UriUtils';
import { scanSourceForProcedures } from './StructureDeclarationIndexer';

const logger = LoggerManager.getLogger('ProjectContentsIndex');
logger.setLevel('error');
const perfLogger = LoggerManager.getLogger('ProjectContentsIndex.Perf', 'perf');

/**
 * #909 — what each project implements: the procedures and `Class.Method` bodies in the
 * project's own source files. The data behind the Procedures and Classes view (#858).
 *
 * A separate index from the declaration index (StructureDeclarationIndexer), which reads
 * include files and each PROGRAM's MAP and deliberately not the member modules where the
 * bodies are: its consumers treat what it holds as includable, and thousands of modules
 * would bloat what hover, F12 and diagnostics read. This one reads exactly those modules,
 * and nothing else reads it.
 *
 * - A regex line scan (scanSourceForProcedures in its implementations-only mode), never
 *   the tokenizer.
 * - Lazy: a project is scanned when it is first asked for.
 * - Persisted per project in the OS temp dir, one entry per file keyed by modified time.
 *   The first ask in a session stats every file of the project and reads only those that
 *   changed; later asks are served from memory until a file is invalidated.
 *
 * Bump CACHE_VERSION whenever ImplementationEntry or the scan's semantics change: the
 * modified time says the file did not change, not that the scanner did not.
 */
// The cache file is `{ version, project, files }`, where `files` maps a lower-cased path to
// `{ mtimeMs, entries }` and each entry is an ImplementationEntry.
// v6: a one-line `Inner GROUP(T) END` no longer stays on the scan's stack. Until the next END
// or period line it hid the bodies after its class, and a local class declared in that
// stretch was listed as module-level.
// v7 (#917): the scan counts every terminator that ends a one-line structure (`END.`, `END END`, `. END`).
// v8 (#918): the scan counts the terminators that end a member line too (`X LONG END`, `Run PROCEDURE() END`).
// v9 (#919): the scan counts the terminators that end a line inside a MAP or MODULE (`Helper PROCEDURE() END`); the bodies after such a MAP were dropped as prototypes.
// v10 (#921): the scan leaves an unconditional OMIT block out wherever it is; a procedure body in one was listed.
// v11 (#927): the scan reads a line that continues the one before (`|`) as part of it. A class
// header's `MODULE('x.clw')` attribute on a continuation line opened a MODULE, and the bodies
// after that class were dropped.
const CACHE_VERSION = 11;
/** The cache family: `%TEMP%\clarion-extension-projectcontents` (SourceText lists it as source-derived). */
export const PROJECT_CONTENTS_CACHE_FAMILY = 'projectcontents';
const BATCH_SIZE = 64;

/** One implemented procedure or method: where its `PROCEDURE` line is. */
export interface IndexedEntry {
    name: string;
    filePath: string;
    /** 0-based line number */
    line: number;
}

/**
 * A class and the methods the project implements for it. A class with no method body in the
 * project is not listed.
 *
 * A class declared in a procedure's data section is local to that procedure, and `localTo`
 * names it. Generated procedures each declare classes of the same few names, so a local class
 * is one entry per owning procedure, never merged with its namesakes; a class that is not local
 * is one entry per name, whatever files implement it.
 */
export interface IndexedClass {
    name: string;
    methods: IndexedEntry[];
    /** The procedure whose data section declares the class; absent when it is not local to one. */
    localTo?: IndexedEntry;
    /**
     * #910 — where a local class's CLASS line is (0-based), in its procedure's file. Present
     * exactly when `localTo` is: the scan passes that line. A class that is not local may be
     * declared in a file the project does not own, which this index does not read.
     */
    declaredAt?: { filePath: string; line: number };
}

/** Sorted by name without regard to case; a class's methods likewise. */
export interface IndexedProjectContents {
    procedures: IndexedEntry[];
    classes: IndexedClass[];
}

/** One implementation found in a file, as cached: the file's path is the cache key. */
export interface ImplementationEntry {
    /** The procedure's name, or the method's name without its class. */
    name: string;
    /** 0-based line number */
    line: number;
    /** Set for a method: the class it implements. */
    className?: string;
    /** Set for a method of a class local to a procedure: that procedure's line in the same file. */
    localTo?: number;
    /** Set with `localTo`: the line of that class's CLASS declaration in the same file. */
    classLine?: number;
}

interface CachedFile {
    mtimeMs: number;
    entries: ImplementationEntry[];
}

interface CacheFile {
    version: number;
    project: string;
    files: Record<string, CachedFile>;
}

interface ProjectState {
    /** The key as the caller gave it. */
    key: string;
    /** The project's files, absolute, in project order. */
    files: string[];
    fileSet: Set<string>;
    /** Lower-cased path → its scan. */
    byFile: Map<string, CachedFile>;
    /** Files to check again on the next ask (lower-cased). */
    dirty: Set<string>;
    /** False until the first build has loaded the disk cache and checked every file. */
    loaded: boolean;
    contents: IndexedProjectContents | null;
}

// `Name PROCEDURE(Class SELF, ...)`: a method implemented without the class in its label.
const SELF_PARAMETER = /^\(\s*([A-Za-z_][\w:]*)\s+SELF\s*[,)]/i;

/**
 * The procedure and method bodies of one source text. A dotted label is a method of the
 * class before its first dot (`Class.Interface.Method` keeps `Interface.Method` as the
 * method); so is a procedure whose first parameter is named SELF.
 *
 * A method belongs to a class local to a procedure when a procedure above it in the file
 * declares a class of that name in its data section: the nearest such procedure. The help
 * (CLASS, Local Derived Methods) has the methods follow their procedure directly; the
 * compiler (Clarion 10) also accepts them after a later procedure and binds them the same
 * way, so no procedure in between ends the search. Two procedures may declare the same class
 * name only when each one's methods come before the next declaration, which is what makes
 * the nearest one the owner.
 *
 * A module-level class may share a local class's name (the compiler warns and builds). A
 * body then goes to the local class only for a method that class declares, one body per
 * prototype in file order; any other body of that name is the module-level class's. A body
 * for a parent's method that the local class does not declare again does not compile.
 *
 * An interface method (`Class.Interface.Method`) is not declared in the class body. It goes
 * to the local class when that class's declaration says IMPLEMENTS(Interface), and otherwise
 * to the module-level class: the compiler binds it so, and refuses the program when both
 * classes implement the interface or when only the local class's parent does. All of this
 * is compiled in test-programs/LocalClassTest (Clarion 10).
 *
 * Limit: only prototypes written in the class body itself are seen. A local class whose
 * method prototypes come from an INCLUDE inside its body declares nothing as far as this
 * scan can tell, so its bodies read as not local.
 */
export function scanSourceForImplementations(source: string): ImplementationEntry[] {
    const entries: ImplementationEntry[] = [];
    // Class name (lower-cased) → the nearest procedure above that declares it, and how many
    // bodies each of the class's methods (lower-cased) is still owed, and its interfaces.
    const owners = new Map<string, { line: number; classLine: number; owed: Map<string, number>; interfaces: Set<string> }>();
    for (const p of scanSourceForProcedures(source, '', { implementationsOnly: true })) {
        const dot = p.name.indexOf('.');
        const className = dot > 0 ? p.name.substring(0, dot) : SELF_PARAMETER.exec(p.signature)?.[1];
        if (className === undefined) {
            for (const local of p.localClasses ?? []) {
                const owed = new Map<string, number>();
                for (const method of local.methods) owed.set(method.toLowerCase(), (owed.get(method.toLowerCase()) ?? 0) + 1);
                owners.set(local.name.toLowerCase(), { line: p.line, classLine: local.line, owed, interfaces: new Set(local.implements.map(i => i.toLowerCase())) });
            }
            entries.push({ name: p.name, line: p.line });
            continue;
        }
        const entry: ImplementationEntry = { name: dot > 0 ? p.name.substring(dot + 1) : p.name, line: p.line, className };
        const owner = owners.get(className.toLowerCase());
        if (owner) {
            const method = entry.name.toLowerCase();
            const owed = owner.owed.get(method) ?? 0;
            const interfaceEnd = method.indexOf('.');
            const local = interfaceEnd > 0 ? owner.interfaces.has(method.substring(0, interfaceEnd)) : owed > 0;
            if (local) {
                entry.localTo = owner.line;
                entry.classLine = owner.classLine;
                if (interfaceEnd <= 0) owner.owed.set(method, owed - 1);
            }
        }
        entries.push(entry);
    }
    return entries;
}

function isImplementationEntry(value: unknown): value is ImplementationEntry {
    const e = value as ImplementationEntry | null;
    return typeof e === 'object' && e !== null
        && typeof e.name === 'string' && typeof e.line === 'number'
        && (e.className === undefined || typeof e.className === 'string')
        && (e.localTo === undefined || typeof e.localTo === 'number')
        && (e.classLine === undefined || typeof e.classLine === 'number');
}

/** A cache entry as written by saveDiskCache; anything else is dropped so its file is scanned again. */
function isCachedFile(value: unknown): value is CachedFile {
    const f = value as CachedFile | null;
    return typeof f === 'object' && f !== null
        && typeof f.mtimeMs === 'number' && Array.isArray(f.entries) && f.entries.every(isImplementationEntry);
}

function byName<T extends { name: string }>(items: T[]): T[] {
    return items
        .map(item => ({ item, key: item.name.toLowerCase() }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map(k => k.item);
}

export class ProjectContentsIndex {
    private static instance: ProjectContentsIndex;
    private projects: Map<string, ProjectState> = new Map();
    private pending: Map<string, Promise<IndexedProjectContents>> = new Map();

    /** Stats of the most recent build (for the perf line, the measurements and the tests). */
    public lastBuildStats: { files: number; scanned: number; reusedFromDisk: number; ms: number } | null = null;

    constructor(private readonly cacheDir: string = path.join(os.tmpdir(), `clarion-extension-${PROJECT_CONTENTS_CACHE_FAMILY}`)) {}

    public static getInstance(): ProjectContentsIndex {
        if (!ProjectContentsIndex.instance) {
            ProjectContentsIndex.instance = new ProjectContentsIndex();
        }
        return ProjectContentsIndex.instance;
    }

    /** The key a project is held under: its project file's path. */
    private static projectFileOf(project: { path: string; filename: string }): string {
        return path.join(project.path, project.filename);
    }

    /**
     * What a project implements. `projectPath` is its project file (the `.cwproj`), since
     * several projects can share one folder. Null when no solution is loaded or the solution
     * has no such project. The project's source list is read on the first ask and again
     * after invalidateProject.
     */
    async getProjectContents(projectPath: string): Promise<IndexedProjectContents | null> {
        const wanted = toFsPath(projectPath).toLowerCase();
        const project = SolutionManager.getInstance()?.solution?.projects
            ?.find(p => ProjectContentsIndex.projectFileOf(p).toLowerCase() === wanted);
        if (!project) return null;
        const key = ProjectContentsIndex.projectFileOf(project);
        if (this.projects.has(key.toLowerCase())) return this.getContentsForFiles(key, []);

        const files: string[] = [];
        const seen = new Set<string>();
        for (const sourceFile of project.sourceFiles ?? []) {
            const absolute = sourceFile.getAbsolutePath();
            if (!absolute || seen.has(absolute.toLowerCase())) continue;
            seen.add(absolute.toLowerCase());
            files.push(absolute);
        }
        return this.getContentsForFiles(key, files);
    }

    /**
     * #914 — the projects of the loaded solution whose source lists hold this file, as their
     * project files' paths (what getProjectContents takes), in the solution's order. None when
     * no solution is loaded.
     *
     * A source file is where getProjectContents finds it: `getAbsolutePath`, which follows the
     * project's redirection, so a generated file outside the project folder is still its
     * project's. That costs an existence check or more per file, so only the source files of
     * the asked file's own name are resolved: wherever one is found, it keeps its name.
     */
    ownersOf(filePath: string): string[] {
        const wanted = path.normalize(toFsPath(filePath)).toLowerCase();
        const name = path.basename(wanted);
        if (!name) return [];
        const owners: string[] = [];
        for (const project of SolutionManager.getInstance()?.solution?.projects ?? []) {
            const holds = (project.sourceFiles ?? []).some(sourceFile => {
                const named = [sourceFile.name, sourceFile.relativePath].some(n => !!n && path.basename(n).toLowerCase() === name);
                if (!named) return false;
                const absolute = sourceFile.getAbsolutePath();
                return !!absolute && path.normalize(absolute).toLowerCase() === wanted;
            });
            if (holds) owners.push(ProjectContentsIndex.projectFileOf(project));
        }
        return owners;
    }

    /**
     * What the given files implement, held under `projectKey`. The file list is taken on the
     * first ask for a key and kept until invalidateProject; a later ask with nothing
     * invalidated is answered from memory, and concurrent asks share one build.
     */
    async getContentsForFiles(projectKey: string, files: string[]): Promise<IndexedProjectContents> {
        const k = projectKey.toLowerCase();
        const inFlight = this.pending.get(k);
        if (inFlight) return inFlight;

        let state = this.projects.get(k);
        if (state?.loaded && state.dirty.size === 0 && state.contents) return state.contents;
        if (!state) {
            state = {
                key: projectKey,
                files: [...files],
                fileSet: new Set(files.map(f => f.toLowerCase())),
                byFile: new Map(),
                dirty: new Set(),
                loaded: false,
                contents: null
            };
            this.projects.set(k, state);
        }

        const building = state;
        const build: Promise<IndexedProjectContents> = this.build(building).finally(() => {
            if (this.pending.get(k) === build) this.pending.delete(k);
        });
        this.pending.set(k, build);
        return build;
    }

    /**
     * A file changed: every loaded project that holds it checks it again on its next ask.
     * Returns the keys of those projects (their project files), so the caller can tell
     * which lists may have moved.
     */
    invalidateFile(filePath: string): string[] {
        const file = toFsPath(filePath).toLowerCase();
        const affected: string[] = [];
        for (const state of this.projects.values()) {
            if (!state.fileSet.has(file)) continue;
            state.dirty.add(file);
            affected.push(state.key);
        }
        return affected;
    }

    /** A project's source list changed: forget it, so the next ask reads the list again. */
    invalidateProject(projectPath: string): void {
        const k = toFsPath(projectPath).toLowerCase();
        this.projects.delete(k);
        this.pending.delete(k);
    }

    /** Forget every project (a new solution). The disk cache stays. */
    clear(): void {
        this.projects.clear();
        this.pending.clear();
    }

    private async build(state: ProjectState): Promise<IndexedProjectContents> {
        const start = Date.now();
        const first = !state.loaded;
        const disk = first ? await this.loadDiskCache(state.key) : null;
        // Taken before the first await below: a file invalidated while this pass runs stays
        // dirty for the next one.
        const toCheck = first ? state.files : state.files.filter(f => state.dirty.has(f.toLowerCase()));
        state.dirty.clear();

        let scanned = 0;
        let reusedFromDisk = 0;
        let changed = false;
        for (let i = 0; i < toCheck.length; i += BATCH_SIZE) {
            await Promise.all(toCheck.slice(i, i + BATCH_SIZE).map(async file => {
                const fileKey = file.toLowerCase();
                const stat = await fs.promises.stat(file).catch(() => null);
                if (!stat) {
                    if (state.byFile.delete(fileKey)) changed = true;
                    return;
                }
                const known = state.byFile.get(fileKey) ?? disk?.files[fileKey];
                if (known && known.mtimeMs === stat.mtimeMs) {
                    if (!state.byFile.has(fileKey)) { state.byFile.set(fileKey, known); reusedFromDisk++; }
                    return;
                }
                let entries: ImplementationEntry[] = [];
                try {
                    entries = scanSourceForImplementations(await readSourceTextAsync(file));
                } catch { /* unreadable: listed as implementing nothing */ }
                scanned++;
                changed = true;
                state.byFile.set(fileKey, { mtimeMs: stat.mtimeMs, entries });
            }));
            // Yield between batches to keep the event loop responsive.
            await new Promise<void>(resolve => setImmediate(resolve));
        }

        const stale = first && (!disk || Object.keys(disk.files).length !== state.byFile.size);
        if (changed || stale) await this.saveDiskCache(state);

        state.contents = this.compose(state);
        state.loaded = true;
        const ms = Date.now() - start;
        this.lastBuildStats = { files: toCheck.length, scanned, reusedFromDisk, ms };
        perfLogger.perf('ProjectContents build complete', {
            ms,
            files: toCheck.length,
            scanned,
            reused_from_disk: reusedFromDisk,
            first: String(first),
            procedures: state.contents.procedures.length,
            classes: state.contents.classes.length,
            project: path.basename(state.key)
        });
        return state.contents;
    }

    private compose(state: ProjectState): IndexedProjectContents {
        const procedures: IndexedEntry[] = [];
        const classes = new Map<string, IndexedClass>();
        for (const filePath of state.files) {
            const entries = state.byFile.get(filePath.toLowerCase())?.entries ?? [];
            const procedureAt = new Map<number, ImplementationEntry>();
            for (const entry of entries) if (entry.className === undefined) procedureAt.set(entry.line, entry);
            for (const entry of entries) {
                const item: IndexedEntry = { name: entry.name, filePath, line: entry.line };
                if (entry.className === undefined) { procedures.push(item); continue; }
                // Clarion labels are case-insensitive: one class, in its first spelling. A class
                // local to a procedure is its own entry, apart from every namesake.
                const owner = entry.localTo === undefined ? undefined : procedureAt.get(entry.localTo);
                const classKey = owner
                    ? `${entry.className.toLowerCase()}|${filePath.toLowerCase()}|${owner.line}`
                    : entry.className.toLowerCase();
                let cls = classes.get(classKey);
                if (!cls) {
                    cls = { name: entry.className, methods: [] };
                    if (owner) {
                        cls.localTo = { name: owner.name, filePath, line: owner.line };
                        // Written together with localTo by the scan; the owner's own line if a cache entry lacks it.
                        cls.declaredAt = { filePath, line: entry.classLine ?? owner.line };
                    }
                    classes.set(classKey, cls);
                }
                cls.methods.push(item);
            }
        }
        const sortedClasses = byName([...classes.values()]);
        for (const cls of sortedClasses) cls.methods = byName(cls.methods);
        return { procedures: byName(procedures), classes: sortedClasses };
    }

    private diskCachePath(projectKey: string): string {
        const hash = crypto.createHash('md5').update(projectKey.toLowerCase()).digest('hex').slice(0, 16);
        return path.join(this.cacheDir, `pc-${hash}.json`);
    }

    private async loadDiskCache(projectKey: string): Promise<CacheFile | null> {
        try {
            const parsed = JSON.parse(await fs.promises.readFile(this.diskCachePath(projectKey), 'utf8')) as CacheFile;
            if (parsed?.version !== CACHE_VERSION || typeof parsed.files !== 'object' || parsed.files === null) return null;
            // A damaged entry would otherwise be served for as long as its file's time matches.
            for (const [file, cached] of Object.entries(parsed.files)) {
                if (!isCachedFile(cached)) delete parsed.files[file];
            }
            return parsed;
        } catch {
            return null; // missing or corrupt: a full scan
        }
    }

    private async saveDiskCache(state: ProjectState): Promise<void> {
        try {
            const file = this.diskCachePath(state.key);
            await fs.promises.mkdir(path.dirname(file), { recursive: true });
            const payload: CacheFile = { version: CACHE_VERSION, project: state.key, files: Object.fromEntries(state.byFile) };
            await fs.promises.writeFile(file, JSON.stringify(payload));
        } catch (err) {
            // A failed save only means the next session scans cold.
            logger.debug(`disk cache save failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
}
