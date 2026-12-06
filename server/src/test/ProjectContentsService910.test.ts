import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectContentsIndex, IndexedProjectContents } from '../utils/ProjectContentsIndex';
import { ProjectContentsService, ProjectContentsSource } from '../solution/ProjectContentsService';
import { SolutionManager } from '../solution/solutionManager';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';

/**
 * #910 — the `clarion/projectContents` request and the `clarion/projectContentsChanged`
 * notification, through the service the server forwards both to.
 */

const proc = (name: string) => `${name} PROCEDURE()\r\n  CODE\r\n  RETURN\r\n`;

// line 0  MEMBER
// line 1  Zeta PROCEDURE
// line 4  alpha PROCEDURE
// line 7  Worker.Kill
// line 9  Worker.Init
const A_SOURCE = "  MEMBER('app.clw')\r\n" + proc('Zeta') + proc('alpha')
    + 'Worker.Kill PROCEDURE()\r\n  CODE\r\n'
    + 'Worker.Init PROCEDURE()\r\n  CODE\r\n';

// line 0  MEMBER
// line 1  Browse PROCEDURE
// line 2  ThisWindow CLASS
// line 3    Init PROCEDURE
// line 4    END
// line 5    CODE
// line 7  ThisWindow.Init
// line 9  Report.Print          (no class of that name in Browse: module-level)
const LOCAL_SOURCE = "  MEMBER('app.clw')\r\n"
    + 'Browse PROCEDURE()\r\n'
    + 'ThisWindow CLASS\r\n'
    + 'Init PROCEDURE()\r\n'
    + '  END\r\n'
    + '  CODE\r\n'
    + '  RETURN\r\n'
    + 'ThisWindow.Init PROCEDURE()\r\n  CODE\r\n'
    + 'Report.Print PROCEDURE()\r\n  CODE\r\n';

type SmHolder = { instance: SolutionManager | null };

suite('ProjectContentsService (#910)', () => {
    let root: string;
    let cacheDir: string;
    let fileA: string;
    let cwproj: string;
    let project: ClarionProjectServer;
    let savedSm: SolutionManager | null;
    let notified: string[];
    let declared: Map<string, { filePath: string; line: number }>;

    /** Rewrites a file and moves its modified time on, whatever the file system's resolution. */
    const rewrite = (file: string, content: string) => {
        const before = fs.existsSync(file) ? fs.statSync(file).mtimeMs : Date.now();
        fs.writeFileSync(file, content);
        const later = new Date(before + 5000);
        fs.utimesSync(file, later, later);
    };

    const loadSolution = () => {
        (SolutionManager as unknown as SmHolder).instance = {
            solution: { projects: [project] },
        } as unknown as SolutionManager;
    };

    const newService = (index: ProjectContentsSource = new ProjectContentsIndex(cacheDir)) => {
        const service = new ProjectContentsService({
            index,
            findClassDeclaration: (name) => declared.get(name.toLowerCase()),
            // Long enough that only flush() runs a pass.
            debounceMs: 60_000,
        });
        service.onChanged = p => notified.push(p);
        return service;
    };

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'projcontents910-'));
        cacheDir = path.join(root, 'cache');
        fileA = path.join(root, 'a.clw');
        cwproj = path.join(root, 'App.cwproj');
        fs.writeFileSync(fileA, A_SOURCE);
        project = new ClarionProjectServer('App', 'app', root, '{910-A}');
        project.sourceFiles.push(new ClarionSourcerFileServer('a.clw', 'a.clw', project));
        savedSm = (SolutionManager as unknown as SmHolder).instance;
        loadSolution();
        notified = [];
        declared = new Map();
    });

    teardown(() => {
        (SolutionManager as unknown as SmHolder).instance = savedSm;
        fs.rmSync(root, { recursive: true, force: true });
    });

    suite('the request', () => {
        test('ready: procedures sorted by name, a class with its methods sorted, located at its first method body', async () => {
            const result = await newService().request(cwproj);
            assert.deepStrictEqual(result, {
                status: 'ready',
                procedures: [
                    { name: 'alpha', filePath: fileA, line: 4 },
                    { name: 'Zeta', filePath: fileA, line: 1 },
                ],
                classes: [{
                    name: 'Worker', filePath: fileA, line: 9,
                    methods: [
                        { name: 'Init', filePath: fileA, line: 9 },
                        { name: 'Kill', filePath: fileA, line: 7 },
                    ],
                }],
            });
        });

        test('a class the declaration index knows is located at its CLASS declaration', async () => {
            const inc = path.join(root, 'worker.inc');
            declared.set('worker', { filePath: inc, line: 12 });
            const result = await newService().request(cwproj);
            assert.strictEqual(result.classes[0].filePath, inc);
            assert.strictEqual(result.classes[0].line, 12);
            assert.strictEqual(result.classes[0].methods[0].filePath, fileA, 'the methods keep their own places');
        });

        test('a class declared in a procedure is listed under that procedure, at its CLASS line, and not with the module-level classes', async () => {
            rewrite(fileA, LOCAL_SOURCE);
            // A module-level namesake in the declaration index is another class: not this one's place.
            declared.set('thiswindow', { filePath: path.join(root, 'abc.inc'), line: 99 });
            const result = await newService().request(cwproj);
            assert.deepStrictEqual(result.procedures, [{
                name: 'Browse', filePath: fileA, line: 1,
                classes: [{
                    name: 'ThisWindow', filePath: fileA, line: 2,
                    methods: [{ name: 'Init', filePath: fileA, line: 7 }],
                }],
            }]);
            assert.deepStrictEqual(result.classes, [{
                name: 'Report', filePath: fileA, line: 9,
                methods: [{ name: 'Print', filePath: fileA, line: 9 }],
            }]);
        });

        test('a procedure with no class of its own carries no classes member', async () => {
            const result = await newService().request(cwproj);
            assert.ok(result.procedures.every(p => !('classes' in p)));
        });

        test('a project the solution does not hold answers unknownProject', async () => {
            assert.deepStrictEqual(await newService().request(path.join(root, 'Nope.cwproj')),
                { status: 'unknownProject', procedures: [], classes: [] });
        });

        test('with no solution pending or loaded the answer is unknownProject', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            assert.strictEqual((await newService().request(cwproj)).status, 'unknownProject');
        });

        test('while the solution is loading the answer is indexing, with empty lists', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            const service = newService();
            service.solutionPending();
            assert.deepStrictEqual(await service.request(cwproj), { status: 'indexing', procedures: [], classes: [] });
        });

        test('a project path that differs only in case, or comes as a file URI, is the same project', async () => {
            const service = newService();
            assert.strictEqual((await service.request(cwproj.toUpperCase())).status, 'ready');
            const uri = 'file:///' + cwproj.replace(/\\/g, '/').replace(/ /g, '%20');
            assert.strictEqual((await service.request(uri)).status, 'ready');
        });
    });

    suite('the change notification', () => {
        test('a project answered indexing is announced when the solution has loaded, and then answers ready', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            const service = newService();
            service.solutionPending();
            await service.request(cwproj);
            loadSolution();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            assert.strictEqual((await service.request(cwproj)).status, 'ready');
        });

        test('a save that adds a procedure is announced', async () => {
            const service = newService();
            await service.request(cwproj);
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            assert.ok((await service.request(cwproj)).procedures.some(p => p.name === 'Added'));
        });

        test('a save that moves nothing in the list is not announced', async () => {
            const service = newService();
            await service.request(cwproj);
            rewrite(fileA, A_SOURCE + '! a remark at the end\r\n');
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, []);
        });

        test('a save that moves a procedure to another line is announced: the view opens it by line', async () => {
            const service = newService();
            await service.request(cwproj);
            rewrite(fileA, A_SOURCE.replace('Zeta PROCEDURE', '! pushed down\r\nZeta PROCEDURE'));
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });

        test('a file changed on disk, given as a URI, is announced like a save', async () => {
            const service = newService();
            await service.request(cwproj);
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged('file:///' + fileA.replace(/\\/g, '/'));
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });

        test('a save and the watcher event for the same file make one notice', async () => {
            const service = newService();
            await service.request(cwproj);
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged(fileA);
            service.fileChanged('file:///' + fileA.replace(/\\/g, '/'));
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });

        test('a project nobody asked for is not announced', async () => {
            const service = newService();
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, []);
        });

        test('a file of no project is not announced', async () => {
            const service = newService();
            await service.request(cwproj);
            service.fileChanged(path.join(root, 'elsewhere.clw'));
            await service.flush();
            assert.deepStrictEqual(notified, []);
        });

        test('the notice carries the path the client asked with', async () => {
            const service = newService();
            const asked = cwproj.toUpperCase();
            await service.request(asked);
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, [asked]);
        });

        test('a project file change that adds a source file is announced', async () => {
            const service = newService();
            await service.request(cwproj);
            fs.writeFileSync(path.join(root, 'b.clw'), "  MEMBER('app.clw')\r\n" + proc('FromB'));
            project.sourceFiles.push(new ClarionSourcerFileServer('b.clw', 'b.clw', project));
            service.projectFilesChanged();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            assert.ok((await service.request(cwproj)).procedures.some(p => p.name === 'FromB'));
        });

        test('a project file change that leaves the list alone is not announced', async () => {
            const service = newService();
            await service.request(cwproj);
            service.projectFilesChanged();
            await service.flush();
            assert.deepStrictEqual(notified, []);
        });

        test('a solution rebuild that changes the list is announced', async () => {
            const service = newService();
            await service.request(cwproj);
            fs.writeFileSync(path.join(root, 'b.clw'), "  MEMBER('app.clw')\r\n" + proc('FromB'));
            const rebuilt = new ClarionProjectServer('App', 'app', root, '{910-A}');
            rebuilt.sourceFiles.push(new ClarionSourcerFileServer('a.clw', 'a.clw', rebuilt));
            rebuilt.sourceFiles.push(new ClarionSourcerFileServer('b.clw', 'b.clw', rebuilt));
            project = rebuilt;
            loadSolution();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });

        test('a solution rebuild that leaves the list alone is not announced', async () => {
            const service = newService();
            await service.request(cwproj);
            loadSolution();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, []);
        });

        test('a solution rebuild that drops the project is announced, and it then answers unknownProject', async () => {
            const service = newService();
            await service.request(cwproj);
            (SolutionManager as unknown as SmHolder).instance = { solution: { projects: [] } } as unknown as SolutionManager;
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            assert.strictEqual((await service.request(cwproj)).status, 'unknownProject');
        });

        test('the declaration index becoming ready is announced when it moves a class to its declaration', async () => {
            const service = newService();
            await service.request(cwproj);
            declared.set('worker', { filePath: path.join(root, 'worker.inc'), line: 12 });
            service.declarationIndexReady();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });

        test('the declaration index becoming ready is not announced when no class moves', async () => {
            const service = newService();
            await service.request(cwproj);
            service.declarationIndexReady();
            await service.flush();
            assert.deepStrictEqual(notified, []);
        });

        test('nothing is announced while the solution is loading; the load announces it', async () => {
            const service = newService();
            await service.request(cwproj);
            (SolutionManager as unknown as SmHolder).instance = null;
            service.solutionPending();
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, []);
            loadSolution();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });
    });

    // The server only forwards: these pin that each event still reaches the service. What the
    // service does with it is tested above.
    suite('the server forwards its events', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'server', 'src', 'server.ts'), 'utf8');
        const between = (from: string, to: string) => {
            const start = src.indexOf(from);
            assert.ok(start >= 0, `server.ts has ${from}`);
            const end = src.indexOf(to, start + from.length);
            assert.ok(end > start, `server.ts has ${to} after ${from}`);
            return src.slice(start, end);
        };

        test('the request is answered by the service', () => {
            assert.match(between('connection.onRequest(PROJECT_CONTENTS_REQUEST', 'connection.onDidChangeWatchedFiles('), /\.request\(params\?\.projectPath/);
        });

        test('the notice is sent under the shared name', () => {
            assert.match(between('async function projectContentsService()', 'connection.onRequest(PROJECT_CONTENTS_REQUEST'),
                /sendNotification\(PROJECT_CONTENTS_CHANGED, params\)/);
        });

        test('a save', () => {
            assert.match(between('documents.onDidSave(', 'documents.onDidClose('), /service\.fileChanged\(uri\)/);
        });

        test('a watched-file change', () => {
            assert.match(between('connection.onDidChangeWatchedFiles(', 'function '), /service\.fileChanged\(change\.uri\)/);
        });

        test('a project file change, after the source lists are read again', () => {
            const pass = between('const projectConstantsCoalescer', "connection.onNotification('clarion/updateSourceEncoding'");
            assert.ok(pass.indexOf('service.projectFilesChanged()') > pass.indexOf("rebuildFileRelationshipGraph('constants-change', true)"));
        });

        test('a solution load: pending when it starts, loaded on every way out', () => {
            assert.match(between("connection.onNotification('clarion/solutionPending'", "connection.onNotification('clarion/updatePaths'"),
                /service\.solutionPending\(\)/);
            const load = between("connection.onNotification('clarion/updatePaths'", 'async function rebuildFileRelationshipGraph');
            assert.ok(load.indexOf('service.solutionPending()') < load.indexOf('try {'), 'pending before the load begins');
            assert.match(load, /\} finally \{[^}]*service\.solutionLoaded\(\)/);
        });

        test('each solution rebuild after a project edit', () => {
            const rebuilds = between("connection.onRequest('clarion/getSolutionTree'", 'connection.onShutdown(')
                .split('globalSolution = await buildClarionSolution();').slice(1);
            assert.strictEqual(rebuilds.length, 3, 'remove a source file, add one, add a module with a procedure');
            for (const after of rebuilds) assert.match(after.slice(0, 120), /service\.solutionLoaded\(\)/);
        });

        test('the declaration index becoming ready', () => {
            assert.match(between('sdiPipelineReady = true;', 'await buildFileRelationshipGraph()'), /service\.declarationIndexReady\(\)/);
        });

        test('a source encoding change', () => {
            assert.match(between("connection.onNotification('clarion/updateSourceEncoding'", "connection.onNotification('clarion/updateDiagnosticSettings'"),
                /service\.reset\(\)/);
        });
    });

    suite('a clear while a list is being built', () => {
        const contentsOf = (name: string): IndexedProjectContents =>
            ({ procedures: [{ name, filePath: 'x.clw', line: 0 }], classes: [] });

        test('the answer built before the clear is dropped and the list is built again', async () => {
            const waiting: ((c: IndexedProjectContents) => void)[] = [];
            let cleared = 0;
            const index: ProjectContentsSource = {
                getProjectContents: () => new Promise(resolve => waiting.push(resolve)),
                invalidateFile: () => [],
                invalidateProject: () => undefined,
                clear: () => { cleared++; },
            };
            const service = newService(index);
            const answer = service.request(cwproj);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(waiting.length, 1);

            service.reset();
            assert.strictEqual(cleared, 1, 'reset clears the index');
            waiting[0](contentsOf('BeforeTheClear'));
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(waiting.length, 2, 'asked again after the clear');
            waiting[1](contentsOf('AfterTheClear'));

            assert.deepStrictEqual((await answer).procedures.map(p => p.name), ['AfterTheClear']);
        });
    });
});
