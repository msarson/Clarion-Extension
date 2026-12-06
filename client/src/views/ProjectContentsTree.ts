import { ProjectContentsResult } from '../../../common/projectContents';

export const PROJECT_CONTENTS_VIEW_ID = 'clarionProjectContentsView';
export const OPEN_ENTRY_COMMAND = 'clarion.projectContents.open';

export interface ProjectRef { name: string; projectPath: string }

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
    icon?: string;
    target?: { filePath: string; line: number };
}

export class ProjectContentsTree {
    constructor(private readonly source: ProjectContentsSource) {}
    roots(): ViewNode[] { return []; }
    async children(_node: ViewNode): Promise<ViewNode[]> { return []; }
    projectChanged(_projectPath: string): ViewNode | undefined { return undefined; }
    solutionChanged(): boolean { return false; }
}
