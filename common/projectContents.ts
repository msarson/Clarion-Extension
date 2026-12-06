/**
 * The procedures and classes a project's source files implement (#858): the contract between
 * the server request (#910) and the Procedures and Classes view (#911).
 */

/** Request: params {@link ProjectContentsParams}, result {@link ProjectContentsResult}. */
export const PROJECT_CONTENTS_REQUEST = 'clarion/projectContents';

/**
 * Notification, params {@link ProjectContentsParams}: a project's list changed. Sent for a
 * project that was asked about, with the path it was asked with, when the answer would differ
 * from the last one given: after an `indexing` answer once the solution has loaded, and after a
 * file of the project is saved or changed on disk, a project file changes, the solution is
 * loaded again, or the declaration index is built (a class moves to its declaration). Not sent
 * when nothing in the list moved.
 */
export const PROJECT_CONTENTS_CHANGED = 'clarion/projectContentsChanged';

/**
 * Request (#914): the projects whose source lists hold a file. Params
 * {@link ProjectContentsOwnersParams}, result {@link ProjectContentsOwnersResult}. The client has
 * no source lists to answer from: `clarion/getSolutionTree` gives it projects without their files.
 */
export const PROJECT_CONTENTS_OWNERS_REQUEST = 'clarion/projectContentsOwners';

export interface ProjectContentsOwnersParams {
    /** A source file's full path, or its file URI. */
    filePath: string;
}

export interface ProjectContentsOwnersResult {
    /**
     * `indexing` (with no project) while a solution is on its way: who holds the file is not
     * known yet, which is not the same as nobody. Otherwise `ready`, also when no solution is
     * loaded at all.
     */
    status: 'ready' | 'indexing';
    /**
     * Each one as `clarion/projectContents` takes it ({@link ProjectContentsParams.projectPath}),
     * in the solution's order. Empty for a file no project holds.
     */
    projectPaths: string[];
}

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
 * otherwise the first of its method implementations in name order (`methods[0]`), which need
 * not be the first in any file.
 *
 * For a class declared in a procedure (see {@link ProjectContentsProcedure.classes}) they are
 * its CLASS line, in the file that declares it: normally the procedure's own file.
 */
export interface ProjectContentsClass extends ProjectContentsEntry {
    /**
     * The method bodies bound to this class, sorted by name, case-insensitive. Each has its own
     * `filePath` and `line`: a method is listed wherever in the project it is implemented, which
     * need not be the file that declares the class.
     */
    methods: ProjectContentsEntry[];
}

export interface ProjectContentsProcedure extends ProjectContentsEntry {
    /**
     * The classes declared in this procedure's data section, sorted by name, case-insensitive,
     * each with its methods sorted the same way. Absent or empty when the procedure declares none.
     * Two procedures may each declare a class of the same name, and a local class may share its
     * name with a module-level one: they are separate classes, each listed where it is declared.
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
    /** Module-level classes only, sorted by name, case-insensitive; a procedure's own classes are on the procedure. */
    classes: ProjectContentsClass[];
}
