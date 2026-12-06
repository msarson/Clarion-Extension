import * as path from 'path';
import { Event, EventEmitter, ThemeIcon, TreeDataProvider, TreeItem, TreeItemCollapsibleState } from 'vscode';
import { PROJECT_CONTENTS_REQUEST, ProjectContentsParams, ProjectContentsResult } from '../../../common/projectContents';
import { getLanguageClient, isClientReady } from '../LanguageClientManager';
import { SolutionCache } from '../SolutionCache';
import { OPEN_ENTRY_COMMAND, ProjectContentsSource, ProjectContentsTree, ViewNode } from './ProjectContentsTree';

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

/** The Procedures and Classes view (#911): ProjectContentsTree's rows as tree items. */
export class ProjectContentsViewProvider implements TreeDataProvider<ViewNode> {
    private readonly changed = new EventEmitter<ViewNode | undefined>();
    readonly onDidChangeTreeData: Event<ViewNode | undefined> = this.changed.event;
    private readonly tree: ProjectContentsTree;

    constructor(source: ProjectContentsSource = liveProjectContentsSource) {
        this.tree = new ProjectContentsTree(source);
    }

    getTreeItem(node: ViewNode): TreeItem {
        const item = new TreeItem(node.label, COLLAPSIBLE[node.collapsible]);
        item.description = node.description;
        item.tooltip = node.tooltip;
        if (node.icon) item.iconPath = new ThemeIcon(node.icon);
        if (node.projectKey) item.id = `project:${node.projectKey}`;
        if (node.target) {
            item.command = { command: OPEN_ENTRY_COMMAND, title: 'Open', arguments: [node.target.filePath, node.target.line] };
        }
        return item;
    }

    async getChildren(node?: ViewNode): Promise<ViewNode[]> {
        if (!node) return this.tree.roots();
        const before = node.description;
        const rows = await this.tree.children(node);
        // A project's counts are known only once it has answered: repaint its own row. Its rows
        // are kept by then, so the repaint asks the server nothing.
        if (node.kind === 'project' && node.description !== before) setTimeout(() => this.changed.fire(node), 0);
        return rows;
    }

    /** `clarion/projectContentsChanged`: repaint that project's node and nothing else. */
    projectChanged(projectPath: string): void {
        const node = this.tree.projectChanged(projectPath);
        if (node) this.changed.fire(node);
    }

    /**
     * The solution may have changed: start again only if its projects did. Otherwise ask again
     * for the projects still showing the indexing row, which a late solution load can leave behind.
     */
    solutionChanged(): void {
        if (this.tree.solutionChanged()) {
            this.changed.fire(undefined);
            return;
        }
        for (const node of this.tree.unsettled()) this.changed.fire(node);
    }
}
