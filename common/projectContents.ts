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
 * otherwise its first method implementation. A class declared in a procedure (see
 * {@link ProjectContentsProcedure.classes}) has the CLASS line inside that procedure.
 */
export interface ProjectContentsClass extends ProjectContentsEntry {
    /** Sorted by name. */
    methods: ProjectContentsEntry[];
}

export interface ProjectContentsProcedure extends ProjectContentsEntry {
    /**
     * The classes declared in this procedure's data section, sorted by name, case-insensitive,
     * each with its methods sorted by name. Absent or empty when the procedure declares none.
     * A generated app declares its window manager class in every procedure, which is why these
     * are listed under their procedure and not with the module-level classes.
     */
    classes?: ProjectContentsClass[];
}

export interface ProjectContentsResult {
    /** `indexing` (with empty lists) until the solution is loaded and the scan can run. */
    status: 'ready' | 'indexing' | 'unknownProject';
    /** Sorted by name, case-insensitive. */
    procedures: ProjectContentsProcedure[];
    /** Module-level classes only, sorted by name; a procedure's own classes are on the procedure. */
    classes: ProjectContentsClass[];
}
