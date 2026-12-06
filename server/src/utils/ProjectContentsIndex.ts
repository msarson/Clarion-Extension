/** #909 — stub: the API the red tests are written against. */
export interface ProjectContentsEntry { name: string; filePath: string; line: number }
export interface ProjectContentsClass { name: string; methods: ProjectContentsEntry[] }
export interface ProjectContents { procedures: ProjectContentsEntry[]; classes: ProjectContentsClass[] }
export interface ImplementationEntry { name: string; line: number; className?: string }

export function scanSourceForImplementations(_source: string): ImplementationEntry[] {
    return [];
}

export class ProjectContentsIndex {
    public lastBuildStats: { files: number; scanned: number; reusedFromDisk: number; ms: number } | null = null;
    constructor(_cacheDir?: string) {}
    static getInstance(): ProjectContentsIndex { return new ProjectContentsIndex(); }
    async getContentsForFiles(_projectKey: string, _files: string[]): Promise<ProjectContents> {
        return { procedures: [], classes: [] };
    }
    async getProjectContents(_projectPath: string): Promise<ProjectContents | null> {
        return { procedures: [], classes: [] };
    }
    invalidateFile(_filePath: string): string[] { return []; }
    invalidateProject(_projectPath: string): void {}
    clear(): void {}
}
