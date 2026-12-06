/**
 * The procedures and classes a project's source files implement (#858): the contract between
 * the server request (#910) and the Procedures and Classes view (#911).
 */

/** Request: params {@link ProjectContentsParams}, result {@link ProjectContentsResult}. */
export const PROJECT_CONTENTS_REQUEST = 'clarion/projectContents';

/**
 * Notification, params {@link ProjectContentsParams}: a project's list changed. Sent when its
 * scan finishes after an `indexing` answer, or one of its files is saved or changed on disk;
 * not sent when nothing in the list moved.
 */
export const PROJECT_CONTENTS_CHANGED = 'clarion/projectContentsChanged';

export interface ProjectContentsParams {
    /** The project file's full path: the project's `path` and `filename` from `clarion/getSolutionTree`, joined. */
    projectPath: string;
}

export interface ProjectContentsEntry {
    name: string;
    filePath: string;
    /** 0-based, as the declaration index records it. */
    line: number;
}

/**
 * A class's own `filePath`/`line` is its CLASS declaration when the declaration index has one,
 * otherwise its first method implementation.
 */
export interface ProjectContentsClass extends ProjectContentsEntry {
    /** Sorted by name. */
    methods: ProjectContentsEntry[];
}

export interface ProjectContentsResult {
    /** `indexing` (with empty lists) until the solution is loaded and the scan can run. */
    status: 'ready' | 'indexing' | 'unknownProject';
    /** Sorted by name, case-insensitive. */
    procedures: ProjectContentsEntry[];
    /** Sorted by name. */
    classes: ProjectContentsClass[];
}
