import * as path from 'path';
import {
    ProjectContentsClass,
    ProjectContentsEntry,
    ProjectContentsOwnersResult,
    ProjectContentsProcedure,
    ProjectContentsResult,
} from '../../../common/projectContents';
import { IndexedEntry, IndexedProjectContents, ProjectContentsIndex } from '../utils/ProjectContentsIndex';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { toFsPath } from '../utils/UriUtils';
import { SolutionManager } from './solutionManager';

/** The part of the project contents index the service uses. */
export interface ProjectContentsSource {
    getProjectContents(projectPath: string): Promise<IndexedProjectContents | null>;
    invalidateFile(filePath: string): string[];
    invalidateProject(projectPath: string): void;
    clear(): void;
    /** #914 — the project files of the projects that hold this file; an index without it knows none. */
    ownersOf?(filePath: string): string[];
}

export interface ProjectContentsServiceOptions {
    index?: ProjectContentsSource;
    /** Where the declaration index has a class of this name for the project, if it does. */
    findClassDeclarations?: (className: string, projectPath: string) => { filePath: string; line: number }[];
    /** The clock, for the tests. */
    now?: () => number;
    /** Runs `fn` once after `ms`, for the tests; the default is a timeout that does not hold the process open. */
    setTimer?: (fn: () => void, ms: number) => void;
    /** How long a burst of changes is gathered before the lists are compared. */
    debounceMs?: number;
}

/** A project some client asked about: what to call it in a notice, and what it was last told. */
interface Asked {
    /** The path as the client last sent it: the notice carries the same string. */
    projectPath: string;
    /** The last answer, serialized; null after an `indexing` answer, so any real answer is news. */
    served: string | null;
}

// A regeneration saves hundreds of files, and a save in the editor also arrives as a watcher
// event: one comparison per burst.
const DEFAULT_DEBOUNCE_MS = 300;
// A list is built again when the index was cleared under it; this many times, then `indexing`.
const MAX_BUILDS_PER_REQUEST = 3;
// How long an announced solution is waited for when no load begins. The server gives an
// announced solution the same minute before it stops deferring diagnostics for it.
const ANNOUNCEMENT_LIMIT_MS = 60_000;

const empty = (status: ProjectContentsResult['status']): ProjectContentsResult => ({ status, procedures: [], classes: [] });
const copy = (e: IndexedEntry): ProjectContentsEntry => ({ name: e.name, filePath: e.filePath, line: e.line });
const place = (e: { filePath: string; line: number }) => `${e.filePath.toLowerCase()}|${e.line}`;

/** The part of the declaration index the class lookup uses. */
export type ClassDeclarationSource = Pick<StructureDeclarationIndexer, 'find' | 'isIndexed'>;

/**
 * The CLASS declarations of this name in the index built for the project's own folder: the
 * files its redirection reaches. `find` answers from any other project's index when this
 * folder has none, and that is another project's class, so no index means no declaration.
 */
export function classDeclarationsIn(indexer: ClassDeclarationSource, className: string, projectDir: string): { filePath: string; line: number }[] {
    if (!indexer.isIndexed(projectDir)) return [];
    return indexer.find(className, projectDir)
        .filter(d => d.structureType === 'CLASS')
        .map(d => ({ filePath: d.filePath, line: d.line }));
}

function declaredClasses(className: string, projectPath: string): { filePath: string; line: number }[] {
    // The index is keyed by the folder as the solution spells it, so take it from the project.
    // Both sides normalized and lower-cased: the client's spelling of the path is not the solution's.
    const wanted = path.normalize(toFsPath(projectPath)).toLowerCase();
    const project = SolutionManager.getInstance()?.solution?.projects
        ?.find(p => path.normalize(path.join(p.path, p.filename)).toLowerCase() === wanted);
    return project ? classDeclarationsIn(StructureDeclarationIndexer.getInstance(), className, project.path) : [];
}

/**
 * #910 — answers `clarion/projectContents` from the project contents index (#909) and says when
 * a project's list changed (`clarion/projectContentsChanged`). It holds no connection: the
 * server forwards the request and its events here and sends what `onChanged` names.
 *
 * Only a project some client has asked about is ever compared or announced, and a notice goes
 * out only when the answer differs from the last one given: an entry added, removed, renamed or
 * moved to another line or file.
 *
 * The lists come from files on disk, so an unsaved edit shows after its save. A source file
 * created on disk joins a project's list when its project file names it (the project file
 * pass), not before. A build configuration change is not followed: the list is what the
 * project's files implement, whatever the configuration. A CLASS declaration that moves within
 * a file no project lists (an include) is picked up at the next comparison, not by itself.
 */
export class ProjectContentsService {
    private static instance: ProjectContentsService;

    /** `clarion/projectContentsChanged`: called with the project path the client asked with. */
    public onChanged?: (projectPath: string) => void;

    private readonly index: ProjectContentsSource;
    private readonly findClassDeclarations: NonNullable<ProjectContentsServiceOptions['findClassDeclarations']>;
    private readonly debounceMs: number;

    private readonly now: () => number;
    private readonly setTimer: (fn: () => void, ms: number) => void;

    /**
     * Keyed by the project file's path, lower-cased. An entry lives until a comparison finds
     * the solution no longer holds its project; a client that asks again is followed again.
     */
    private asked: Map<string, Asked> = new Map();
    /** The loads running now: two `clarion/updatePaths` can overlap, and the wait ends with the last. */
    private loads = 0;
    /** When a solution was announced that no load has begun for yet. */
    private announcedAt: number | undefined;
    /** Moves on whenever the index is cleared or a project forgotten: an answer built before is dropped. */
    private generation = 0;
    /** The projects to compare in the next pass. */
    private due: Set<string> = new Set();
    /** Projects a pass gave up on while an announced solution was awaited; see comparePass. */
    private held: Set<string> = new Set();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private pass: Promise<void> = Promise.resolve();

    constructor(options: ProjectContentsServiceOptions = {}) {
        this.index = options.index ?? ProjectContentsIndex.getInstance();
        this.findClassDeclarations = options.findClassDeclarations ?? declaredClasses;
        this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
        // A monotonic clock: a change of the system time must not lengthen or cut the wait.
        this.now = options.now ?? (() => performance.now());
        this.setTimer = options.setTimer ?? ((fn, ms) => { setTimeout(fn, ms).unref?.(); });
    }

    /** A solution is on its way: nothing can be listed, and nothing is compared, until it lands. */
    private get pending(): boolean {
        if (this.loads > 0) return true;
        return this.announcedAt !== undefined && this.now() - this.announcedAt < ANNOUNCEMENT_LIMIT_MS;
    }

    public static getInstance(): ProjectContentsService {
        if (!ProjectContentsService.instance) ProjectContentsService.instance = new ProjectContentsService();
        return ProjectContentsService.instance;
    }

    /**
     * `clarion/projectContents`. `indexing` while a solution is loading; `unknownProject` when
     * none is loaded or on its way (a folder opened without a solution), or it has no such
     * project; otherwise the lists.
     */
    async request(projectPath: string): Promise<ProjectContentsResult> {
        const key = toFsPath(projectPath).toLowerCase();
        for (let build = 0; build < MAX_BUILDS_PER_REQUEST && !this.pending; build++) {
            const generation = this.generation;
            const contents = await this.index.getProjectContents(projectPath);
            if (generation !== this.generation || this.pending) continue;
            const result = this.shape(contents, projectPath);
            this.asked.set(key, { projectPath, served: JSON.stringify(result) });
            return result;
        }
        this.asked.set(key, { projectPath, served: null });
        // A load announces every asked project when it lands; otherwise the index kept being
        // cleared under this one, and the next pass says when it has an answer.
        if (!this.pending) this.schedule([key]);
        return empty('indexing');
    }

    /**
     * `clarion/projectContentsOwners` (#914): the projects that hold a file, so the view can
     * follow the editor into a project it has not listed yet. `indexing` while a solution is
     * on its way, as for the lists themselves: the projects are not known until it lands, and
     * the client must not take that for a file no project holds.
     *
     * Read from the solution each time and never kept here: one ask resolves only the source
     * files of that name, and the client remembers the answer until a notice or another
     * solution tells it to forget.
     */
    owners(filePath: string): ProjectContentsOwnersResult {
        if (this.pending) return { status: 'indexing', projectPaths: [] };
        return { status: 'ready', projectPaths: this.index.ownersOf?.(filePath) ?? [] };
    }

    /**
     * `clarion/solutionPending`: the client has a solution configured and will load it. The
     * load itself is `loadStarted` ... `solutionLoaded`; this covers the time before it.
     *
     * The client does not always follow it with a load: a remembered solution whose Clarion
     * version is missing or no longer registered waits for the user to pick one, and a
     * solution with a setting missing is not loaded at all. So the announcement is believed
     * for a minute and no longer. When the minute passes with no load begun, the projects
     * told `indexing` in it are compared, so a view showing them learns the answer.
     */
    solutionPending(): void {
        const announced = this.announcedAt = this.now();
        // Just past the limit, if this is still the announcement waited for and no load took
        // it up: it has lapsed, and every asked project is compared, the held ones included.
        // The timer is unref'd, so it never keeps the server alive, and it is never cleared:
        // one that a later announcement or a load has superseded finds on firing that the
        // announcement it was set for is no longer the one waited for, and does nothing.
        this.setTimer(() => {
            if (this.announcedAt !== announced || this.loads > 0) return;
            this.announcedAt = undefined;
            this.schedule(this.asked.keys());
        }, ANNOUNCEMENT_LIMIT_MS + 50);
    }

    /** A `clarion/updatePaths` began: the announced load, if one was announced. */
    loadStarted(): void {
        this.loads++;
        this.announcedAt = undefined;
    }

    /**
     * A load ended, with a solution or without one. When it was the last one running, the
     * index is dropped and every asked project is compared.
     */
    solutionLoaded(): void {
        if (this.loads > 0) this.loads--;
        if (this.loads > 0) return;
        this.reset();
    }

    /**
     * Everything the index holds may be wrong (a new solution, another Clarion install, another
     * source encoding): forget it, and compare every asked project against a fresh build.
     */
    reset(): void {
        this.generation++;
        this.index.clear();
        this.schedule(this.asked.keys());
    }

    /** A source file was saved, or changed on disk: the projects that list it are compared. */
    fileChanged(pathOrUri: string): void {
        this.schedule(this.index.invalidateFile(pathOrUri).map(project => toFsPath(project).toLowerCase()));
    }

    /**
     * A project file changed and the projects' source lists were read again. The notification
     * does not say which project, so every asked one reads its list again.
     */
    projectFilesChanged(): void {
        this.generation++;
        for (const asked of this.asked.values()) this.index.invalidateProject(asked.projectPath);
        this.schedule(this.asked.keys());
    }

    /** The declaration index was built: a class may now be located at its declaration. */
    declarationIndexReady(): void {
        this.schedule(this.asked.keys());
    }

    /** Runs the comparison that is waiting, without its delay, and resolves when none is left. */
    async flush(): Promise<void> {
        do {
            if (this.timer) {
                clearTimeout(this.timer);
                this.timer = undefined;
            }
            if (this.due.size) this.queuePass();
            await this.pass;
        } while (this.timer || this.due.size);
    }

    private schedule(keys: Iterable<string>): void {
        for (const key of keys) this.due.add(key);
        if (this.due.size === 0) return;
        for (const key of this.held) this.due.add(key);
        this.held.clear();
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.queuePass();
        }, this.debounceMs);
        this.timer.unref?.();
    }

    /** Passes never overlap: each starts when the one before has finished. */
    private queuePass(): void {
        this.pass = this.pass.then(() => this.comparePass()).catch(() => undefined);
    }

    /**
     * Compares each due project's fresh answer with the last one given.
     *
     * A pass that finds a solution on its way abandons its keys, the ones it has not reached
     * included. That loses nothing while a load runs: `solutionLoaded` schedules every asked
     * project when the last load ends, whatever was due before, which is also why
     * `declarationIndexReady`, a save or a project file change arriving during a load need no
     * memory of their own. An announcement no load follows has no such end, so the keys
     * abandoned for it are held and join the next pass that is scheduled.
     */
    private async comparePass(): Promise<void> {
        const keys = [...this.due];
        this.due.clear();
        for (let i = 0; i < keys.length; i++) {
            if (this.pending) {
                if (this.loads === 0) for (const key of keys.slice(i)) this.held.add(key);
                return;
            }
            const key = keys[i];
            const before = this.asked.get(key);
            if (!before) continue;
            // Read afresh for each project: a bump this pass made itself, forgetting an
            // earlier project, is behind this build and does not discard it.
            const generation = this.generation;
            let contents: IndexedProjectContents | null;
            try {
                contents = await this.index.getProjectContents(before.projectPath);
            } catch {
                continue;
            }
            // Cleared while it was built: whatever cleared it scheduled this project again. A
            // load that began meanwhile will schedule it when it ends.
            if (generation !== this.generation || this.pending) continue;
            const asked = this.asked.get(key);
            if (!asked) continue;
            const served = JSON.stringify(this.shape(contents, asked.projectPath));
            // The solution no longer holds the project: said once, to a view still showing it,
            // and then forgotten. Nothing more is sent for it unless it is asked about again.
            // The generation moves on, so a request that was building this project meanwhile
            // builds it again and cannot put the entry back with what it read before.
            if (!contents) {
                this.asked.delete(key);
                this.generation++;
            }
            if (served === asked.served) continue;
            asked.served = served;
            this.onChanged?.(asked.projectPath);
        }
    }

    /**
     * The index's lists in the served shape: a class local to a procedure goes under that
     * procedure, at its CLASS line; the others are located at their declaration when the
     * declaration index has one outside any procedure, otherwise at the first of their method
     * bodies in name order.
     *
     * In a source file, data declared before the first PROCEDURE statement belongs to the
     * module and anything declared after it to a procedure (the help's MEMBER page). So a
     * declaration in one of this project's files, below that file's first body, is some
     * procedure's own class of the same name and not this one.
     */
    private shape(contents: IndexedProjectContents | null, projectPath: string): ProjectContentsResult {
        if (!contents) return empty('unknownProject');
        const procedures: ProjectContentsProcedure[] = contents.procedures.map(copy);
        const procedureAt = new Map(procedures.map(p => [place(p), p]));
        const firstBody = new Map<string, number>();
        const body = (e: IndexedEntry) => {
            const file = e.filePath.toLowerCase();
            const first = firstBody.get(file);
            if (first === undefined || e.line < first) firstBody.set(file, e.line);
        };
        contents.procedures.forEach(body);
        for (const cls of contents.classes) cls.methods.forEach(body);
        const outsideAnyProcedure = (d: { filePath: string; line: number }) => {
            const first = firstBody.get(d.filePath.toLowerCase());
            return first === undefined || d.line < first;
        };
        const classes: ProjectContentsClass[] = [];
        // Both lists arrive sorted by name, so the classes stay sorted wherever they are put.
        for (const cls of contents.classes) {
            const methods = cls.methods.map(copy);
            if (cls.localTo) {
                const at = cls.declaredAt ?? cls.localTo;
                const local: ProjectContentsClass = { name: cls.name, filePath: at.filePath, line: at.line, methods };
                const owner = procedureAt.get(place(cls.localTo));
                if (owner) (owner.classes ??= []).push(local);
                else classes.push(local);
                continue;
            }
            const at = this.findClassDeclarations(cls.name, projectPath).find(outsideAnyProcedure) ?? methods[0];
            classes.push({ name: cls.name, filePath: at.filePath, line: at.line, methods });
        }
        return { status: 'ready', procedures, classes };
    }
}
