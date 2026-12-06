import { ProjectContentsClass, ProjectContentsEntry, ProjectContentsResult } from '../../../common/projectContents';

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
const procedureNode = (procedure: ProjectContentsEntry) => entryNode('procedure', 'symbol-function', procedure);
const group = (label: string, children: ViewNode[]): ViewNode => ({ kind: 'group', label, collapsible: 'expanded', children });

/** "1 class, 2 procedures"; a kind the project lacks is left out. */
export function countsText(result: ProjectContentsResult): string | undefined {
    const parts: string[] = [];
    if (result.classes.length) parts.push(count(result.classes.length, 'class', 'classes'));
    if (result.procedures.length) parts.push(count(result.procedures.length, 'procedure', 'procedures'));
    return parts.length ? parts.join(', ') : undefined;
}

/** A project's rows: two groups when it has both kinds, the entries alone when it has one. */
export function projectRows(result: ProjectContentsResult): ViewNode[] {
    const classes = result.classes.map(classNode);
    const procedures = result.procedures.map(procedureNode);
    if (classes.length && procedures.length) return [group('Classes', classes), group('Procedures', procedures)];
    if (classes.length || procedures.length) return [...classes, ...procedures];
    return [message(EMPTY_LABEL)];
}

export class ProjectContentsTree {
    private states = new Map<string, ProjectState>();

    constructor(private readonly source: ProjectContentsSource) {}

    /** The solution's projects, sorted by name. Nothing is fetched until one is expanded. */
    roots(): ViewNode[] {
        const next = new Map<string, ProjectState>();
        for (const ref of this.source.projects()) {
            const key = keyOf(ref.projectPath);
            const state = this.states.get(key) ?? {
                node: { kind: 'project', label: ref.name, collapsible: 'collapsed', projectKey: key, tooltip: ref.projectPath },
                projectPath: ref.projectPath,
                opened: false,
                generation: 0
            };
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
            return [message(FAILED_LABEL)];
        }
        if (result.status === 'indexing') return [message(INDEXING_LABEL)];
        // A project the server does not know has nothing to list: the same row as an empty one.
        const rows = projectRows(result);
        if (generation === state.generation) {
            state.rows = rows;
            state.node.description = countsText(result);
        }
        return rows;
    }

    /**
     * `clarion/projectContentsChanged`: forget that project's rows and return its node, which is
     * the only one to repaint. A project nobody expanded has nothing to redo.
     */
    projectChanged(projectPath: string): ViewNode | undefined {
        const state = this.states.get(keyOf(projectPath));
        if (!state?.opened) return undefined;
        state.rows = undefined;
        state.inFlight = undefined;
        state.generation++;
        return state.node;
    }

    /**
     * Expanded projects showing the indexing row or a failure: the ones worth asking again when
     * the solution finishes loading, in case no change notice comes for them.
     */
    unsettled(): ViewNode[] {
        return [...this.states.values()].filter(s => s.opened && !s.rows && !s.inFlight).map(s => s.node);
    }

    /**
     * True, with everything forgotten, when the solution's projects are no longer the ones listed
     * last; false leaves what was fetched alone (the Solution View repaints for many reasons).
     */
    solutionChanged(): boolean {
        const now = this.source.projects().map(p => keyOf(p.projectPath)).sort();
        const before = [...this.states.keys()].sort();
        if (now.length === before.length && now.every((key, i) => key === before[i])) return false;
        this.states = new Map();
        return true;
    }
}
