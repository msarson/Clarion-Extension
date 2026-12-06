import * as path from 'path';
import {
    ProjectContentsClass,
    ProjectContentsEntry,
    ProjectContentsProcedure,
    ProjectContentsResult,
} from '../../../common/projectContents';
import { IndexedEntry, IndexedProjectContents, ProjectContentsIndex } from '../utils/ProjectContentsIndex';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { toFsPath } from '../utils/UriUtils';

/** The part of the project contents index the service uses. */
export interface ProjectContentsSource {
    getProjectContents(projectPath: string): Promise<IndexedProjectContents | null>;
    invalidateFile(filePath: string): string[];
    invalidateProject(projectPath: string): void;
    clear(): void;
}

export interface ProjectContentsServiceOptions {
    index?: ProjectContentsSource;
    /** Where the declaration index has a class of this name for the project, if it does. */
    findClassDeclarations?: (className: string, projectPath: string) => { filePath: string; line: number }[];
    /** The clock, for the tests. */
    now?: () => number;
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

const empty = (status: ProjectContentsResult['status']): ProjectContentsResult => ({ status, procedures: [], classes: [] });
const copy = (e: IndexedEntry): ProjectContentsEntry => ({ name: e.name, filePath: e.filePath, line: e.line });
const place = (e: { filePath: string; line: number }) => `${e.filePath.toLowerCase()}|${e.line}`;

/** The part of the declaration index the class lookup uses. */
export type ClassDeclarationSource = Pick<StructureDeclarationIndexer, 'find' | 'isIndexed'>;

export function classDeclarationsIn(indexer: ClassDeclarationSource, className: string, projectDir: string): { filePath: string; line: number }[] {
    return indexer.find(className, projectDir);
}

function declaredClasses(className: string, projectPath: string): { filePath: string; line: number }[] {
    return classDeclarationsIn(StructureDeclarationIndexer.getInstance(), className, path.dirname(toFsPath(projectPath)));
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

    /** Keyed by the project file's path, lower-cased. */
    private asked: Map<string, Asked> = new Map();
    /** A solution is on its way: nothing can be listed, and nothing is compared, until it lands. */
    private pending = false;
    /** Moves on whenever the index is cleared or a project forgotten: an answer built before is dropped. */
    private generation = 0;
    /** The projects to compare in the next pass. */
    private due: Set<string> = new Set();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private pass: Promise<void> = Promise.resolve();

    constructor(options: ProjectContentsServiceOptions = {}) {
        this.index = options.index ?? ProjectContentsIndex.getInstance();
        this.findClassDeclarations = options.findClassDeclarations ?? declaredClasses;
        this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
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

    /** A solution is on its way (`clarion/solutionPending`, or a `clarion/updatePaths` begun). */
    solutionPending(): void {
        this.pending = true;
    }

    loadStarted(): void {}

    /** The load ended, with a solution or without one: every asked project is compared. */
    solutionLoaded(): void {
        this.pending = false;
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

    private async comparePass(): Promise<void> {
        const keys = [...this.due];
        this.due.clear();
        for (const key of keys) {
            // While a solution loads there is nothing to compare; its landing schedules them all.
            if (this.pending) return;
            const before = this.asked.get(key);
            if (!before) continue;
            const generation = this.generation;
            let contents: IndexedProjectContents | null;
            try {
                contents = await this.index.getProjectContents(before.projectPath);
            } catch {
                continue;
            }
            // Cleared while it was built: whatever cleared it scheduled this project again.
            if (generation !== this.generation || this.pending) continue;
            const asked = this.asked.get(key);
            if (!asked) continue;
            const served = JSON.stringify(this.shape(contents, asked.projectPath));
            if (served === asked.served) continue;
            asked.served = served;
            this.onChanged?.(asked.projectPath);
        }
    }

    /**
     * The index's lists in the served shape: a class local to a procedure goes under that
     * procedure, at its CLASS line; the others are located at their declaration when the
     * declaration index has one, otherwise at their first listed method body.
     */
    private shape(contents: IndexedProjectContents | null, projectPath: string): ProjectContentsResult {
        if (!contents) return empty('unknownProject');
        const procedures: ProjectContentsProcedure[] = contents.procedures.map(copy);
        const procedureAt = new Map(procedures.map(p => [place(p), p]));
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
            const at = this.findClassDeclarations(cls.name, projectPath)[0] ?? methods[0];
            classes.push({ name: cls.name, filePath: at.filePath, line: at.line, methods });
        }
        return { status: 'ready', procedures, classes };
    }
}
