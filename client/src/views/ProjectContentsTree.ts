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
    /** The project files whose source lists hold this file (#914); a source without lists has none. */
    ownersOf?(filePath: string): string[];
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
        if (generation === state.generation) {
            state.waiting = undefined;
            state.retried = false; // an answer earns a later failure its one retry
            state.rows = rows;
            state.node.description = countsText(result);
        }
        return rows;
    }

    async locate(_filePath: string, _line: number): Promise<ViewNode | undefined> { return undefined; }
    parentOf(_node: ViewNode): ViewNode | undefined { return undefined; }

    /**
     * `clarion/projectContentsChanged`: forget that project's rows and return its node, which is
     * the only one to repaint. A project nobody expanded has nothing to redo.
     */
    projectChanged(projectPath: string): ViewNode | undefined {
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

export class EditorFollower {
    constructor(_tree: ProjectContentsTree, _host: FollowHost, _delayMs = 250,
        _setTimer: (run: () => void, ms: number) => unknown = setTimeout,
        _clearTimer: (handle: unknown) => void = h => clearTimeout(h as ReturnType<typeof setTimeout>)) {}
    moved(_filePath: string | undefined, _line: number): void {}
    dispose(): void {}
}
