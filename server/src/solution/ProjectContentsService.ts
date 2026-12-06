import { ProjectContentsResult } from '../../../common/projectContents';
import { IndexedProjectContents } from '../utils/ProjectContentsIndex';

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
    findClassDeclaration?: (className: string, projectPath: string) => { filePath: string; line: number } | undefined;
    /** How long a burst of changes is gathered before the lists are compared. */
    debounceMs?: number;
}

/** #910 — answers `clarion/projectContents` and says when a project's list changed. */
export class ProjectContentsService {
    /** `clarion/projectContentsChanged`: called with the project path the client asked with. */
    public onChanged?: (projectPath: string) => void;

    constructor(_options: ProjectContentsServiceOptions = {}) {}

    async request(_projectPath: string): Promise<ProjectContentsResult> {
        return { status: 'unknownProject', procedures: [], classes: [] };
    }

    solutionPending(): void {}
    solutionLoaded(): void {}
    reset(): void {}
    fileChanged(_pathOrUri: string): void {}
    projectFilesChanged(): void {}
    declarationIndexReady(): void {}
    async flush(): Promise<void> {}
}
