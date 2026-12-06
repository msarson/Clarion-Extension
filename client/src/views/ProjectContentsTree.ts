import { ProjectContentsClass, ProjectContentsEntry, ProjectContentsProcedure, ProjectContentsResult } from '../../../common/projectContents';

/**
 * The rows of the Procedures and Classes view (#911), free of the editor's API so they can be
 * tested as plain data. ProjectContentsViewProvider turns each row into a TreeItem.
 */
export const PROJECT_CONTENTS_VIEW_ID = 'clarionProjectContentsView';
/** Arguments: the file path and the 0-based line. */
export const OPEN_ENTRY_COMMAND = 'clarion.projectContents.open';

export const INDEXING_LABEL = 'Still indexing the solution…';
export const EMPTY_LABEL = 'No procedures or classes';
export const FAILED_LABEL = 'Could not list this project';

export interface ProjectRef {
    name: string;
    /** The project file's full path, as `clarion/projectContents` takes it. */
    projectPath: string;
}

/** Where the view gets its data: the open solution's projects, and the #910 request. */
export interface ProjectContentsSource {
    projects(): ProjectRef[];
    fetch(projectPath: string): Promise<ProjectContentsResult>;
    /**
     * The project files of the projects whose source lists hold this file (#914), each spelled
     * as `fetch` takes it: an empty list for a file no project holds, and nothing at all when
     * the source cannot say yet. A source that does not answer this follows expanded projects only.
     */
    ownersOf?(filePath: string): Promise<string[] | undefined>;
}

export interface ViewNode {
    kind: 'project' | 'group' | 'class' | 'procedure' | 'method' | 'message';
    label: string;
    collapsible: 'none' | 'collapsed' | 'expanded';
    description?: string;
    tooltip?: string;
    /** A codicon id. */
    icon?: string;
    /** What a click opens; rows that open nothing have none. */
    target?: { filePath: string; line: number };
    /** A project row's stable identity (its normalised path). */
    projectKey?: string;
    /** Rows already known; a project's are fetched instead. */
    children?: ViewNode[];
}

interface ProjectState {
    node: ViewNode;
    projectPath: string;
    /** Set once the project has been expanded, so a change notice knows there is something to redo. */
    opened: boolean;
    /** The rows of a `ready` answer; an indexing or failed answer is never kept. */
    rows?: ViewNode[];
    /** What the last answer was when it was not kept. */
    waiting?: 'indexing' | 'failed';
    /** A failed project has had its one retry from a repaint. */
    retried?: boolean;
    inFlight?: Promise<ViewNode[]>;
    /** Bumped by a change notice, so an answer already on its way is not kept. */
    generation: number;
}

/** One spelling per project: the server's path and the client's can differ in case and slashes. */
const keyOf = (projectPath: string) => projectPath.replace(/\\/g, '/').toLowerCase();
const baseName = (filePath: string) => filePath.replace(/^.*[\\/]/, '');
const count = (n: number, noun: string, plural: string) => `${n} ${n === 1 ? noun : plural}`;
const message = (label: string): ViewNode => ({ kind: 'message', label, collapsible: 'none' });

function entryNode(kind: 'class' | 'procedure' | 'method', icon: string, entry: ProjectContentsEntry, children?: ViewNode[]): ViewNode {
    return {
        kind,
        label: entry.name,
        icon,
        collapsible: children?.length ? 'collapsed' : 'none',
        description: baseName(entry.filePath),
        tooltip: `${entry.filePath}, line ${entry.line + 1}`,
        target: { filePath: entry.filePath, line: entry.line },
        children
    };
}

const classNode = (cls: ProjectContentsClass) =>
    entryNode('class', 'symbol-class', cls, cls.methods.map(m => entryNode('method', 'symbol-method', m)));
/** A procedure expands to the classes declared in it; a click still opens the procedure's own line. */
const procedureNode = (procedure: ProjectContentsProcedure) =>
    entryNode('procedure', 'symbol-function', procedure, procedure.classes?.map(classNode));
const group = (label: string, children: ViewNode[]): ViewNode => ({ kind: 'group', label, collapsible: 'expanded', children });

/**
 * "1 class, 2 procedures"; a kind the project lacks is left out. Classes declared in a procedure
 * are not counted: they are that procedure's rows, not the project's.
 */
export function countsText(result: ProjectContentsResult): string | undefined {
    const parts: string[] = [];
    if (result.classes.length) parts.push(count(result.classes.length, 'class', 'classes'));
    if (result.procedures.length) parts.push(count(result.procedures.length, 'procedure', 'procedures'));
    return parts.length ? parts.join(', ') : undefined;
}

/**
 * A project's rows: two groups when it has both kinds, the entries alone when it has one. Only
 * module-level classes make a Classes group; a project whose classes are all declared in its
 * procedures shows just the procedures.
 */
export function projectRows(result: ProjectContentsResult): ViewNode[] {
    const classes = result.classes.map(classNode);
    const procedures = result.procedures.map(procedureNode);
    if (classes.length && procedures.length) return [group('Classes', classes), group('Procedures', procedures)];
    if (classes.length || procedures.length) return [...classes, ...procedures];
    return [message(EMPTY_LABEL)];
}

/** A row as the editor shows it; ProjectContentsViewProvider copies this onto a TreeItem. */
export interface ViewItem {
    label: string;
    collapsible: ViewNode['collapsible'];
    description?: string;
    tooltip?: string;
    icon?: string;
    id?: string;
    command?: { command: string; title: string; arguments: [string, number] };
}

export function itemOf(node: ViewNode): ViewItem {
    return {
        label: node.label,
        collapsible: node.collapsible,
        description: node.description,
        tooltip: node.tooltip,
        icon: node.icon,
        id: node.projectKey ? `project:${node.projectKey}` : undefined,
        command: node.target && { command: OPEN_ENTRY_COMMAND, title: 'Open', arguments: [node.target.filePath, node.target.line] }
    };
}

/** What opening an entry needs from the editor. */
export interface EntryOpener {
    open(filePath: string, line: number): PromiseLike<unknown>;
    showError(text: string): void;
}

export async function openEntry(filePath: string, line: number, editor: EntryOpener): Promise<void> {
    try {
        await editor.open(filePath, line);
    } catch {
        // The file can be gone since the list was made (deleted, or on a drive no longer there).
        editor.showError(`Could not open ${filePath}`);
    }
}

export class ProjectContentsTree {
    private states = new Map<string, ProjectState>();
    /** Kept beside the rows, not on them: a row stays plain data. */
    private parents = new WeakMap<ViewNode, ViewNode>();
    private drawn = new WeakMap<ViewNode, string | undefined>();
    /**
     * The projects the source said hold each file (#914), by the file's normalised path. A
     * cursor resting where no expanded project has a row looks its file up on every move, and
     * the source's answer is a request to the server. A file no project holds is not kept: it
     * can join a project nobody has expanded, and no notice says so.
     */
    private owners = new Map<string, string[]>();
    /** Moves on whenever the owners are forgotten: an answer asked for before is not kept. */
    private ownersAge = 0;
    /** Moves on when the solution's projects change: a lookup begun before finds nothing. */
    private solutionAge = 0;

    constructor(private readonly source: ProjectContentsSource) {}

    /** The solution's projects, sorted by name. Nothing is fetched until one is expanded. */
    roots(): ViewNode[] {
        const next = new Map<string, ProjectState>();
        for (const ref of this.source.projects()) {
            const key = keyOf(ref.projectPath);
            if (next.has(key)) continue; // the same project, spelled twice
            const state: ProjectState = this.states.get(key) ?? {
                node: { kind: 'project', label: ref.name, collapsible: 'collapsed', projectKey: key, tooltip: ref.projectPath },
                projectPath: ref.projectPath,
                opened: false,
                generation: 0
            };
            state.node.label = ref.name; // a project renamed in place keeps its rows
            next.set(key, state);
        }
        this.states = next;
        return [...next.values()]
            .map(s => s.node)
            .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
    }

    async children(node: ViewNode): Promise<ViewNode[]> {
        if (node.kind !== 'project') return node.children ?? [];
        const state = node.projectKey ? this.states.get(node.projectKey) : undefined;
        if (!state) return [];
        state.opened = true;
        if (state.rows) return state.rows;
        if (!state.inFlight) {
            const generation = state.generation;
            const asking: Promise<ViewNode[]> = this.ask(state, generation).finally(() => {
                if (state.inFlight === asking) state.inFlight = undefined;
            });
            state.inFlight = asking;
        }
        return state.inFlight;
    }

    private async ask(state: ProjectState, generation: number): Promise<ViewNode[]> {
        let result: ProjectContentsResult;
        try {
            result = await this.source.fetch(state.projectPath);
        } catch {
            if (generation === state.generation) state.waiting = 'failed';
            return [message(FAILED_LABEL)];
        }
        if (result.status === 'indexing') {
            if (generation === state.generation) state.waiting = 'indexing';
            return [message(INDEXING_LABEL)];
        }
        // A project the server does not know has nothing to list: the same row as an empty one.
        const rows = projectRows(result);
        this.adopt(state.node, rows);
        if (generation === state.generation) {
            state.waiting = undefined;
            state.retried = false; // an answer earns a later failure its one retry
            state.rows = rows;
            state.node.description = countsText(result);
        }
        return rows;
    }

    /** The project row a row sits under; a project row is its own. */
    projectOf(node: ViewNode): ViewNode | undefined {
        let at: ViewNode | undefined = node;
        while (at && at.kind !== 'project') at = this.parents.get(at);
        return at;
    }

    /** The editor has drawn this project row, with the counts it has now. */
    drew(project: ViewNode): void {
        this.drawn.set(project, project.description);
    }

    /**
     * True when a project row shows other counts than it has. Counts arrive with the project's
     * first answer, which following the editor can fetch without the row being drawn again.
     */
    stale(project: ViewNode): boolean {
        return project.description !== this.drawn.get(project);
    }

    /** The row above this one; a project row has none. */
    parentOf(node: ViewNode): ViewNode | undefined {
        return this.parents.get(node);
    }

    private adopt(parent: ViewNode, rows: ViewNode[]): void {
        for (const row of rows) {
            this.parents.set(row, parent);
            if (row.children) this.adopt(row, row.children);
        }
    }

    /**
     * The row for a place in a file (#914): the nearest procedure, method or module-level class
     * at or above the line. The contract gives each entry a start and no end, so a class declared
     * in a procedure is not a candidate: its CLASS line sits in the procedure's data section,
     * with the procedure's own code below it, and would claim that code.
     *
     * Looked for first in the projects already expanded, which costs nothing. Failing that, if no
     * expanded project lists the file, the first project by name that does is fetched, exactly as
     * expanding it would. One file gives the same entries to every project that compiles it, so
     * an expanded owner that found nothing settles it. A file no project lists, and a line above
     * a file's first entry, find nothing.
     *
     * Which projects list a file is the source's to say. An answer that names a project is kept
     * until a change notice or a solution with other projects; "none" is asked again each time.
     *
     * A change notice for the project while it is fetched drops the answer on its way. The
     * project is then fetched once more, since nothing brings the follower back for this move.
     *
     * Nothing is found before the view has listed its projects: that is roots()'s to do, and
     * doing it here would hide a solution's arrival from solutionChanged().
     */
    async locate(filePath: string, line: number): Promise<ViewNode | undefined> {
        if (!this.states.size) return undefined;
        const file = keyOf(filePath);
        const shown = this.inExpanded(file, line);
        if (shown) return shown;

        let holders = this.owners.get(file);
        if (!holders) {
            if (!this.source.ownersOf) return undefined;
            const solution = this.solutionAge;
            const age = this.ownersAge;
            try {
                holders = await this.source.ownersOf(filePath);
            } catch {
                return undefined; // asked again at the next move
            }
            // The answer is for the solution it was asked of, and the source may not know yet.
            if (solution !== this.solutionAge || !holders) return undefined;
            // A notice during the ask may have changed who holds the file. This answer still
            // serves this lookup, where the worst it can do is fetch a project without the file.
            if (age === this.ownersAge && holders.length) this.owners.set(file, holders);
            // A project expanded while the source was asked has rows now.
            const since = this.inExpanded(file, line);
            if (since) return since;
        }

        const owners = holders
            .map(owner => this.states.get(keyOf(owner)))
            .filter((state): state is ProjectState => !!state)
            .sort((a, b) => a.node.label.localeCompare(b.node.label, undefined, { sensitivity: 'base' }));
        const owner = owners[0];
        if (!owner || owners.some(state => state.rows)) return undefined;
        const key = owner.node.projectKey!;
        const solution = this.solutionAge;
        const generation = owner.generation;
        await this.children(owner.node);
        // A change notice for this project overtook its answer: once more, and only once.
        const overtaken = !owner.rows && owner.generation !== generation;
        if (overtaken && solution === this.solutionAge && this.states.get(key) === owner) await this.children(owner.node);
        // Only kept rows are the ones the view will be given: an indexing answer has none, and
        // a solution that changed meanwhile has dropped this project's state altogether.
        if (this.states.get(key) !== owner || !owner.rows) return undefined;
        return this.nearest(owner.rows, file, line, undefined);
    }

    /** The nearest row in the projects that have rows now. */
    private inExpanded(file: string, line: number): ViewNode | undefined {
        let best: ViewNode | undefined;
        for (const state of this.states.values()) {
            if (state.rows) best = this.nearest(state.rows, file, line, best);
        }
        return best;
    }

    /** A project's source list may have changed, or the projects themselves. */
    private forgetOwners(): void {
        this.owners.clear();
        this.ownersAge++;
    }

    private nearest(rows: ViewNode[], file: string, line: number, best: ViewNode | undefined): ViewNode | undefined {
        for (const row of rows) {
            const local = row.kind === 'class' && this.parents.get(row)?.kind === 'procedure';
            if (!local && row.target && row.target.line <= line && keyOf(row.target.filePath) === file) {
                // A later start wins; on the same line the first found stays, which is the outer row.
                if (!best?.target || row.target.line > best.target.line) best = row;
            }
            if (row.children) best = this.nearest(row.children, file, line, best);
        }
        return best;
    }

    /**
     * `clarion/projectContentsChanged`: forget that project's rows and return its node, which is
     * the only one to repaint. A project nobody expanded has nothing to redo.
     *
     * Whatever project it names, a notice can mean a source file joined or left a project, so
     * which projects hold which file (#914) is asked afresh.
     */
    projectChanged(projectPath: string): ViewNode | undefined {
        this.forgetOwners();
        const state = this.states.get(keyOf(projectPath));
        if (!state?.opened) return undefined;
        state.rows = undefined;
        state.inFlight = undefined;
        state.waiting = undefined;
        state.retried = false;
        state.generation++;
        return state.node;
    }

    /**
     * The projects worth asking again when the Solution View repaints, in case no change notice
     * comes for them: every one showing the indexing row, and one showing a failure once only.
     * The Solution View repaints often, so a project that keeps failing must not be asked each
     * time; its own change notice, or a different solution, gives it another try.
     */
    toAskAgain(): ViewNode[] {
        const again: ViewNode[] = [];
        for (const state of this.states.values()) {
            if (!state.opened || state.rows || state.inFlight) continue;
            if (state.waiting === 'failed') {
                if (state.retried) continue;
                state.retried = true;
            } else if (state.waiting !== 'indexing') {
                continue;
            }
            again.push(state.node);
        }
        return again;
    }

    /**
     * True, with everything forgotten, when the solution's projects are no longer the ones listed
     * last; false leaves what was fetched alone (the Solution View repaints for many reasons).
     */
    solutionChanged(): boolean {
        const now = [...new Set(this.source.projects().map(p => keyOf(p.projectPath)))].sort();
        const before = [...this.states.keys()].sort();
        if (now.length === before.length && now.every((key, i) => key === before[i])) return false;
        this.states = new Map();
        this.forgetOwners();
        this.solutionAge++;
        return true;
    }
}

/** What following the editor needs from the view (#914). */
export interface FollowHost {
    visible(): boolean;
    enabled(): boolean;
    selected(): ViewNode | undefined;
    reveal(node: ViewNode): PromiseLike<unknown>;
}

/**
 * Follows the editor (#914): after a pause, reveals the row the cursor is in. Nothing is looked
 * up while the view is hidden or the setting is off, so a hidden view never asks the server.
 */
export class EditorFollower {
    private timer: unknown;
    private latest = 0;
    private disposed = false;

    constructor(
        private readonly tree: ProjectContentsTree,
        private readonly host: FollowHost,
        private readonly delayMs = 250,
        private readonly setTimer: (run: () => void, ms: number) => unknown = setTimeout,
        private readonly clearTimer: (handle: unknown) => void = h => clearTimeout(h as ReturnType<typeof setTimeout>)
    ) {}

    /** The active editor or its cursor moved; no file path means there is nothing to follow. */
    moved(filePath: string | undefined, line: number): void {
        if (this.timer !== undefined) this.clearTimer(this.timer);
        this.timer = undefined;
        this.latest++; // a lookup already on its way is for a place the cursor has left
        if (this.disposed || !filePath) return;
        this.timer = this.setTimer(() => {
            this.timer = undefined;
            void this.follow(filePath, line);
        }, this.delayMs);
    }

    private async follow(filePath: string, line: number): Promise<void> {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (!(await this.followOnce(filePath, line))) return;
        }
    }

    /** True when the reveal failed and is worth one more try. */
    private async followOnce(filePath: string, line: number): Promise<boolean> {
        if (this.disposed || !this.host.enabled() || !this.host.visible()) return false;
        // The cursor is where the selected row opens: the user has just clicked that row, or is
        // on its first line. Leave it selected. Looking it up could pick another row for the
        // same place: the procedure around a class declared in it, or the same file's row in a
        // second project that compiles it.
        const selected = this.host.selected();
        if (selected?.target && selected.target.line === line && keyOf(selected.target.filePath) === keyOf(filePath)) return false;
        const mine = ++this.latest;
        let node: ViewNode | undefined;
        try {
            node = await this.tree.locate(filePath, line);
        } catch {
            return false;
        }
        if (!node || this.disposed || mine !== this.latest || !this.host.visible()) return false;
        if (node === this.host.selected()) return false;
        try {
            await this.host.reveal(node);
            return false;
        } catch {
            // The row can be gone by now: a change notice, or a repaint, replaced the project's
            // rows while the editor was walking down to it. Looked up again, it is a current row.
            return mine === this.latest;
        }
    }

    dispose(): void {
        this.disposed = true;
        if (this.timer !== undefined) this.clearTimer(this.timer);
        this.timer = undefined;
    }
}
