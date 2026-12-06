import * as path from 'path';
import { Disposable, Event, EventEmitter, ThemeIcon, TreeDataProvider, TreeItem, TreeItemCollapsibleState } from 'vscode';
import { PROJECT_CONTENTS_REQUEST, ProjectContentsParams, ProjectContentsResult } from '../../../common/projectContents';
import { getLanguageClient, isClientReady } from '../LanguageClientManager';
import { SolutionCache } from '../SolutionCache';
import { itemOf, ProjectContentsSource, ProjectContentsTree, ViewNode } from './ProjectContentsTree';

/** The open solution's projects, and the server's `clarion/projectContents` (#910). */
export const liveProjectContentsSource: ProjectContentsSource = {
    projects: () => (SolutionCache.getInstance().getSolutionInfo()?.projects ?? [])
        .map(p => ({ name: p.name, projectPath: path.join(p.path, p.filename) })),
    fetch: async (projectPath: string) => {
        const client = getLanguageClient();
        if (!client || !isClientReady()) return { status: 'indexing', procedures: [], classes: [] };
        const params: ProjectContentsParams = { projectPath };
        return client.sendRequest<ProjectContentsResult>(PROJECT_CONTENTS_REQUEST, params);
    }
};

const COLLAPSIBLE = {
    none: TreeItemCollapsibleState.None,
    collapsed: TreeItemCollapsibleState.Collapsed,
    expanded: TreeItemCollapsibleState.Expanded
};

/**
 * The Procedures and Classes view (#911): ProjectContentsTree's rows as tree items. What a row
 * shows and what the view asks for are decided in ProjectContentsTree, where they are tested.
 */
export class ProjectContentsViewProvider implements TreeDataProvider<ViewNode>, Disposable {
    private readonly changed = new EventEmitter<ViewNode | undefined>();
    readonly onDidChangeTreeData: Event<ViewNode | undefined> = this.changed.event;
    private readonly tree: ProjectContentsTree;
    private readonly repaints = new Set<ReturnType<typeof setTimeout>>();
    private disposed = false;

    constructor(source: ProjectContentsSource = liveProjectContentsSource) {
        this.tree = new ProjectContentsTree(source);
    }

    getTreeItem(node: ViewNode): TreeItem {
        const shown = itemOf(node);
        const item = new TreeItem(shown.label, COLLAPSIBLE[shown.collapsible]);
        item.description = shown.description;
        item.tooltip = shown.tooltip;
        item.id = shown.id;
        item.command = shown.command;
        if (shown.icon) item.iconPath = new ThemeIcon(shown.icon);
        return item;
    }

    async getChildren(node?: ViewNode): Promise<ViewNode[]> {
        if (!node) return this.tree.roots();
        const before = node.description;
        const rows = await this.tree.children(node);
        // A project's counts are known only once it has answered: repaint its own row. Its rows
        // are kept by then, so the repaint asks the server nothing.
        if (node.kind === 'project' && node.description !== before) this.repaintSoon(node);
        return rows;
    }

    /** After the editor has taken the rows it is waiting for, not while it is asking. */
    private repaintSoon(node: ViewNode): void {
        if (this.disposed) return;
        const timer = setTimeout(() => {
            this.repaints.delete(timer);
            this.changed.fire(node);
        }, 0);
        this.repaints.add(timer);
    }

    /** `clarion/projectContentsChanged`: repaint that project's node and nothing else. */
    projectChanged(projectPath: string): void {
        if (this.disposed) return;
        const node = this.tree.projectChanged(projectPath);
        if (node) this.changed.fire(node);
    }

    /**
     * The Solution View repainted. Start again only if the solution's projects changed;
     * otherwise ask again for the projects the tree names (those still indexing, and a failed
     * one once), which a late solution load can leave behind.
     */
    solutionChanged(): void {
        if (this.disposed) return;
        if (this.tree.solutionChanged()) {
            this.changed.fire(undefined);
            return;
        }
        for (const node of this.tree.toAskAgain()) this.changed.fire(node);
    }

    dispose(): void {
        this.disposed = true;
        for (const timer of this.repaints) clearTimeout(timer);
        this.repaints.clear();
        this.changed.dispose();
    }
}
