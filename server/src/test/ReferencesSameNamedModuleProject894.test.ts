/**
 * #894: Find All References picked a project for a file with `findProjectForFile(path.basename(p))`.
 * A bare file name skips the exact-path pass, so when two projects each list a file of that name
 * the first project listing one won, and the search ran over the wrong project's files.
 *
 * Projects A and B each have a PROGRAM file named main.clw and MEMBER modules of their own; A is
 * listed first. Each suite reaches one of the three places that made the lookup:
 *   - a procedure prototyped in the PROGRAM's MAP (widened to its project, #602);
 *   - a global used in a MEMBER module (global scope: the declaring project's files);
 *   - a module-level local class before the file graph is built (the own-project fallback).
 * In each, FAR in B listed A's same-named symbols and missed B's own.
 *
 * The real SolutionManager.findProjectForFile is used (not a stand-in), as its exact-path pass is
 * what tells the two main.clw files apart.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';

type Files = { [rel: string]: string };

/** Projects A then B, each from `filesFor('a' | 'b')`, under the real SolutionManager lookup. */
function sameNamedProjects(filesFor: (p: string) => Files, buildGraph: boolean) {
    let root: string;
    let savedSm: SolutionManager | null;
    const docs = new Map<string, TextDocument>();

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'far894-'));
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        docs.clear();
        const paths: string[] = [];
        const projects: ClarionProjectServer[] = [];
        // A first: a lookup by file name alone lands on A's main.clw.
        for (const name of ['A', 'B']) {
            const dir = path.join(root, name);
            fs.mkdirSync(dir, { recursive: true });
            const project = new ClarionProjectServer(name, 'app', dir, `{${name}-894}`);
            for (const [rel, content] of Object.entries(filesFor(name.toLowerCase()))) {
                const p = path.join(dir, rel);
                fs.writeFileSync(p, content);
                paths.push(p);
                const doc = TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, content);
                tc.getTokens(doc);
                docs.set(`${name}/${rel}`, doc);
                project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
            }
            projects.push(project);
        }

        const sm = Object.create(SolutionManager.prototype) as SolutionManager;
        Object.assign(sm, {
            solution: { projects },
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        });
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = sm;

        FileRelationshipGraph.getInstance().reset();
        if (buildGraph) await FileRelationshipGraph.getInstance().buildInBackground(paths);
        ReferenceCountIndex.getInstance().reset();
        await ReferenceCountIndex.getInstance().buildInBackground(paths);
    });

    teardown(() => {
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    /** FAR at a position, as `<project>/<file>:<line>` per hit, sorted. */
    return async (doc: string, line: number, character: number): Promise<string[]> => {
        const refs = await new ReferencesProvider().provideReferences(
            docs.get(doc)!, { line, character }, { includeDeclaration: true });
        return (refs ?? []).map(r => {
            const p = decodeURIComponent(r.uri);
            return `${path.basename(path.dirname(p))}/${path.basename(p).toLowerCase()}:${r.range.start.line}`;
        }).sort();
    };
}

suite('#894 FAR: a PROGRAM-MAP procedure in one of two same-named PROGRAM files', () => {
    const far = sameNamedProjects(p => ({
        'main.clw': [
            '  PROGRAM',                              // 0
            '  MAP',                                  // 1
            `    MODULE('work_${p}.clw')`,            // 2
            'Work PROCEDURE',                         // 3 - the prototype
            '    END',                                // 4
            `    MODULE('use_${p}.clw')`,             // 5
            `Use${p} PROCEDURE`,                      // 6
            '    END',                                // 7
            '  END',                                  // 8
            '  CODE',                                 // 9
            `  Use${p}`,                              // 10
        ].join('\r\n'),
        [`work_${p}.clw`]: [
            "  MEMBER('main.clw')",                   // 0
            'Work PROCEDURE',                         // 1 - its body
            '  CODE',                                 // 2
            '  RETURN',                               // 3
        ].join('\r\n'),
        [`use_${p}.clw`]: [
            "  MEMBER('main.clw')",                   // 0
            `Use${p} PROCEDURE`,                      // 1
            '  CODE',                                 // 2
            '  Work()',                               // 3 - a call
            '  RETURN',                               // 4
        ].join('\r\n'),
    }), true);

    test("FAR from B's prototype lists B's call and body only", async () => {
        assert.deepStrictEqual(await far('B/main.clw', 3, 1), ['B/main.clw:3', 'B/use_b.clw:3', 'B/work_b.clw:1']);
    });

    test("control: FAR from A's prototype lists A's call and body only", async () => {
        assert.deepStrictEqual(await far('A/main.clw', 3, 1), ['A/main.clw:3', 'A/use_a.clw:3', 'A/work_a.clw:1']);
    });
});

suite('#894 FAR: a global used in a MEMBER module of one of two same-named PROGRAM files', () => {
    const far = sameNamedProjects(p => ({
        'main.clw': [
            '  PROGRAM',                              // 0
            'GlobVar   LONG',                         // 1 - the global
            '  MAP',                                  // 2
            `    MODULE('use_${p}.clw')`,             // 3
            `Use${p} PROCEDURE`,                      // 4
            '    END',                                // 5
            '  END',                                  // 6
            '  CODE',                                 // 7
            '  GlobVar = 1',                          // 8
        ].join('\r\n'),
        [`use_${p}.clw`]: [
            "  MEMBER('main.clw')",                   // 0
            `Use${p} PROCEDURE`,                      // 1
            '  CODE',                                 // 2
            '  GlobVar += 1',                         // 3 - a use
            '  RETURN',                               // 4
        ].join('\r\n'),
    }), true);

    test("FAR from B's use lists B's global and uses only", async () => {
        assert.deepStrictEqual(await far('B/use_b.clw', 3, 4), ['B/main.clw:1', 'B/main.clw:8', 'B/use_b.clw:3']);
    });

    test("control: FAR from A's use lists A's global and uses only", async () => {
        assert.deepStrictEqual(await far('A/use_a.clw', 3, 4), ['A/main.clw:1', 'A/main.clw:8', 'A/use_a.clw:3']);
    });
});

suite('#894 FAR: a local class in one of two same-named PROGRAM files, before the file graph is built', () => {
    const far = sameNamedProjects(p => ({
        'main.clw': [
            '  PROGRAM',                              // 0
            '  MAP',                                  // 1
            `    MODULE('use_${p}.clw')`,             // 2
            `Use${p} PROCEDURE`,                      // 3
            '    END',                                // 4
            '  END',                                  // 5
            'Obj  CLASS',                             // 6
            'Run    PROCEDURE',                       // 7 - the method
            '     END',                               // 8
            '  CODE',                                 // 9
            '  Obj.Run()',                            // 10
            'Obj.Run PROCEDURE',                      // 11
            '  CODE',                                 // 12
        ].join('\r\n'),
        [`use_${p}.clw`]: [
            "  MEMBER('main.clw')",                   // 0
            `Use${p} PROCEDURE`,                      // 1
            '  CODE',                                 // 2
            '  Obj.Run()',                            // 3 - a call
            '  RETURN',                               // 4
        ].join('\r\n'),
    }), false);

    test("FAR from B's call lists B's method, body and calls only", async () => {
        assert.deepStrictEqual(await far('B/main.clw', 10, 7),
            ['B/main.clw:10', 'B/main.clw:11', 'B/main.clw:7', 'B/use_b.clw:3']);
    });

    test("control: FAR from A's call lists A's method, body and calls only", async () => {
        assert.deepStrictEqual(await far('A/main.clw', 10, 7),
            ['A/main.clw:10', 'A/main.clw:11', 'A/main.clw:7', 'A/use_a.clw:3']);
    });
});
