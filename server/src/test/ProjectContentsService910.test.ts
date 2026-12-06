import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectContentsIndex, IndexedProjectContents } from '../utils/ProjectContentsIndex';
import { classDeclarationsIn, ClassDeclarationSource, ProjectContentsService, ProjectContentsSource } from '../solution/ProjectContentsService';
import { SolutionManager } from '../solution/solutionManager';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { StructureDeclarationIndexer, StructureIndex } from '../utils/StructureDeclarationIndexer';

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
    let declared: Map<string, { filePath: string; line: number }[]>;
    let clock: number;
    let timers: (() => void)[];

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
            findClassDeclarations: (name) => declared.get(name.toLowerCase()) ?? [],
            now: () => clock,
            setTimer: fn => { timers.push(fn); },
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
        clock = 1_000_000;
        timers = [];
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
            declared.set('worker', [{ filePath: inc, line: 12 }]);
            const result = await newService().request(cwproj);
            assert.strictEqual(result.classes[0].filePath, inc);
            assert.strictEqual(result.classes[0].line, 12);
            assert.strictEqual(result.classes[0].methods[0].filePath, fileA, 'the methods keep their own places');
        });

        test('a class declared in a procedure is listed under that procedure, at its CLASS line, and not with the module-level classes', async () => {
            rewrite(fileA, LOCAL_SOURCE);
            // A module-level namesake in the declaration index is another class: not this one's place.
            declared.set('thiswindow', [{ filePath: path.join(root, 'abc.inc'), line: 99 }]);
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

        // line 1  Browse PROCEDURE, line 2 its ThisWindow CLASS (Init only), line 7 ThisWindow.Init
        // line 9  ThisWindow.Kill: Browse's class declares no Kill, so it is the module-level ThisWindow's
        const NAMESAKE_SOURCE = "  MEMBER('app.clw')\r\n"
            + 'Browse PROCEDURE()\r\n'
            + 'ThisWindow CLASS\r\n'
            + 'Init PROCEDURE()\r\n'
            + '  END\r\n'
            + '  CODE\r\n'
            + '  RETURN\r\n'
            + 'ThisWindow.Init PROCEDURE()\r\n  CODE\r\n'
            + 'ThisWindow.Kill PROCEDURE()\r\n  CODE\r\n';

        test('a module-level class is not located at a namesake declared in a procedure, even when that one comes first', async () => {
            rewrite(fileA, NAMESAKE_SOURCE);
            const inc = path.join(root, 'abwindow.inc');
            declared.set('thiswindow', [{ filePath: fileA, line: 2 }, { filePath: inc, line: 40 }]);
            const result = await newService().request(cwproj);
            assert.deepStrictEqual(result.classes, [{
                name: 'ThisWindow', filePath: inc, line: 40,
                methods: [{ name: 'Kill', filePath: fileA, line: 9 }],
            }]);
            assert.deepStrictEqual(result.procedures[0].classes?.map(c => [c.name, c.line]), [['ThisWindow', 2]]);
        });

        test('with only a procedure\'s namesake declared, a module-level class falls back to its first method body', async () => {
            rewrite(fileA, NAMESAKE_SOURCE);
            declared.set('thiswindow', [{ filePath: fileA, line: 2 }]);
            const result = await newService().request(cwproj);
            assert.deepStrictEqual(result.classes.map(c => [c.name, c.filePath, c.line]), [['ThisWindow', fileA, 9]]);
        });

        test('a class declared in a project source file above its first procedure is module-level: that declaration is used', async () => {
            declared.set('worker', [{ filePath: fileA, line: 0 }]);
            const result = await newService().request(cwproj);
            assert.deepStrictEqual(result.classes.map(c => [c.filePath, c.line]), [[fileA, 0]]);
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

    suite('class declarations from the declaration index', () => {
        const otherProjects = { name: 'Worker', filePath: 'D:\\other\\worker.inc', line: 3, structureType: 'CLASS' };
        const indexer = (indexed: boolean, found: object[]): ClassDeclarationSource => ({
            isIndexed: () => indexed,
            // As the real index does: with no index under the key it answers from any other project's.
            find: () => found,
        } as unknown as ClassDeclarationSource);

        test('a project with no index of its own has no declaration: another project\'s class of that name is not its class', () => {
            assert.deepStrictEqual(classDeclarationsIn(indexer(false, [otherProjects]), 'Worker', 'D:\\app'), []);
        });

        test('from the project\'s own index, the CLASS declarations and nothing else of that name', () => {
            const queue = { name: 'Worker', filePath: 'D:\\app\\q.inc', line: 1, structureType: 'QUEUE' };
            const cls = { name: 'Worker', filePath: 'D:\\app\\worker.inc', line: 7, structureType: 'CLASS' };
            assert.deepStrictEqual(classDeclarationsIn(indexer(true, [queue, cls]), 'Worker', 'D:\\app'),
                [{ filePath: 'D:\\app\\worker.inc', line: 7 }]);
        });
    });

    suite('a solution on its way', () => {
        test('two loads overlap: the first one ending does not end the wait', async () => {
            const service = newService();
            service.loadStarted();
            service.loadStarted();
            assert.strictEqual((await service.request(cwproj)).status, 'indexing');
            service.solutionLoaded();
            await service.flush();
            assert.strictEqual((await service.request(cwproj)).status, 'indexing', 'the second load is still running');
            assert.deepStrictEqual(notified, []);
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            assert.strictEqual((await service.request(cwproj)).status, 'ready');
        });

        test('the announcement and the load it announces are one wait', async () => {
            const service = newService();
            service.solutionPending();
            service.loadStarted();
            service.solutionLoaded();
            assert.strictEqual((await service.request(cwproj)).status, 'ready');
        });

        test('an announcement no load follows stops answering indexing after a minute', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            const service = newService();
            service.solutionPending();
            clock += 59_000;
            assert.strictEqual((await service.request(cwproj)).status, 'indexing');
            clock += 2_000;
            assert.strictEqual((await service.request(cwproj)).status, 'unknownProject');
        });

        test('a project told indexing is told when the announcement lapses: the view must not wait for ever', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            const service = newService();
            service.solutionPending();
            assert.strictEqual((await service.request(cwproj)).status, 'indexing');
            assert.strictEqual(timers.length, 1, 'one timer for the announcement');
            clock += 61_000;
            timers[0]();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            assert.strictEqual((await service.request(cwproj)).status, 'unknownProject');
        });

        test('the lapse timer of an announcement a load took up does nothing', async () => {
            const service = newService();
            service.solutionPending();
            await service.request(cwproj);
            service.loadStarted();
            timers[0]();
            await service.flush();
            assert.deepStrictEqual(notified, [], 'the load is still running');
            assert.strictEqual((await service.request(cwproj)).status, 'indexing');
        });

        test('a load that comes after that still announces the project', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            const service = newService();
            service.solutionPending();
            clock += 61_000;
            assert.strictEqual((await service.request(cwproj)).status, 'unknownProject');
            service.loadStarted();
            assert.strictEqual((await service.request(cwproj)).status, 'indexing');
            loadSolution();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });
    });

    suite('a project the solution no longer holds', () => {
        const dropProject = () => {
            (SolutionManager as unknown as SmHolder).instance = { solution: { projects: [] } } as unknown as SolutionManager;
        };

        test('is announced once, and not on the load after that', async () => {
            const service = newService();
            await service.request(cwproj);
            dropProject();
            service.loadStarted();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            service.loadStarted();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
        });

        test('is forgotten: nothing is announced for it when a later load brings it back, until it is asked about again', async () => {
            const service = newService();
            await service.request(cwproj);
            dropProject();
            service.reset();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj]);
            loadSolution();
            service.loadStarted();
            service.solutionLoaded();
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj], 'no second notice');
            assert.strictEqual((await service.request(cwproj)).status, 'ready');
            rewrite(fileA, A_SOURCE + proc('Added'));
            service.fileChanged(fileA);
            await service.flush();
            assert.deepStrictEqual(notified, [cwproj, cwproj], 'asked again, so followed again');
        });

        // Forgetting one project moves the generation on. A pass reads the generation afresh
        // for each project it builds, so the others due in the same pass are still compared.
        for (const goneFirst of [true, false]) {
            test(`does not cost another project due in the same pass its notice (the vanished one ${goneFirst ? 'first' : 'last'})`, async () => {
                const otherDir = path.join(root, 'lib');
                fs.mkdirSync(otherDir);
                const otherFile = path.join(otherDir, 'b.clw');
                fs.writeFileSync(otherFile, A_SOURCE);
                const other = new ClarionProjectServer('Lib', 'lib', otherDir, '{910-B}');
                other.sourceFiles.push(new ClarionSourcerFileServer('b.clw', 'b.clw', other));
                const otherCwproj = path.join(otherDir, 'Lib.cwproj');
                const hold = (projects: ClarionProjectServer[]) => {
                    (SolutionManager as unknown as SmHolder).instance = { solution: { projects } } as unknown as SolutionManager;
                };
                hold([project, other]);
                const service = newService();
                const order = goneFirst ? [cwproj, otherCwproj] : [otherCwproj, cwproj];
                for (const asked of order) assert.strictEqual((await service.request(asked)).status, 'ready');
                // One pass: the first project is gone, the other's list has changed.
                hold([other]);
                rewrite(otherFile, A_SOURCE + proc('Added'));
                service.projectFilesChanged();
                await service.flush();
                assert.deepStrictEqual(notified, order);
            });
        }
    });

    suite('the change notification', () => {
        test('a project answered indexing is announced when the solution has loaded, and then answers ready', async () => {
            (SolutionManager as unknown as SmHolder).instance = null;
            const service = newService();
            service.solutionPending();
            await service.request(cwproj);
            service.loadStarted();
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
            declared.set('worker', [{ filePath: path.join(root, 'worker.inc'), line: 12 }]);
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
            service.loadStarted();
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
            const started = load.indexOf('service.loadStarted()');
            assert.ok(started >= 0 && started < load.indexOf('try {'), 'the load is counted before it begins');
            assert.match(load, /\} finally \{[^}]*service\.solutionLoaded\(\)/);
        });

        test('each solution rebuild after a project edit: the source lists changed, nothing else', () => {
            const rebuilds = between("connection.onRequest('clarion/getSolutionTree'", 'connection.onShutdown(')
                .split('globalSolution = await buildClarionSolution();').slice(1);
            assert.strictEqual(rebuilds.length, 3, 'remove a source file, add one, add a module with a procedure');
            for (const after of rebuilds) assert.match(after.slice(0, 120), /service\.projectFilesChanged\(\)/);
        });

        test('the declaration index becoming ready', () => {
            assert.match(between('sdiPipelineReady = true;', 'await buildFileRelationshipGraph()'), /service\.declarationIndexReady\(\)/);
        });

        test('a source encoding change', () => {
            assert.match(between("connection.onNotification('clarion/updateSourceEncoding'", "connection.onNotification('clarion/updateDiagnosticSettings'"),
                /service\.reset\(\)/);
        });
    });

    suite('the default class lookup', () => {
        type IndexHolder = { indexes: Map<string, StructureIndex> };
        let key: string;
        let before: StructureIndex | undefined;

        setup(() => {
            // The declaration index's own key for the project's folder, holding one class.
            key = path.normalize(root);
            const inc = path.join(root, 'worker.inc');
            const indexes = (StructureDeclarationIndexer.getInstance() as unknown as IndexHolder).indexes;
            before = indexes.get(key);
            indexes.set(key, {
                byName: new Map([['worker', [{
                    name: 'Worker', filePath: inc, line: 12, structureType: 'CLASS', isType: true, lineContent: 'Worker CLASS,TYPE',
                }]]]),
                lastIndexed: 0,
                projectPath: key,
            });
        });

        teardown(() => {
            // Whatever the singleton held under this key before the suite is put back.
            const indexes = (StructureDeclarationIndexer.getInstance() as unknown as IndexHolder).indexes;
            if (before) indexes.set(key, before);
            else indexes.delete(key);
        });

        const defaultLookup = () => new ProjectContentsService({ index: new ProjectContentsIndex(cacheDir), debounceMs: 60_000 });
        const placeOfWorker = async (projectPath: string) => {
            const result = await defaultLookup().request(projectPath);
            assert.strictEqual(result.status, 'ready');
            return [path.basename(result.classes[0].filePath), result.classes[0].line];
        };

        test('finds the class in the project folder\'s own index', async () => {
            assert.deepStrictEqual(await placeOfWorker(cwproj), ['worker.inc', 12]);
        });

        test('the project path with forward slashes and the other drive-letter case is the same project', async () => {
            const drive = cwproj[0] === cwproj[0].toUpperCase() ? cwproj[0].toLowerCase() : cwproj[0].toUpperCase();
            assert.deepStrictEqual(await placeOfWorker((drive + cwproj.slice(1)).replace(/\\/g, '/')), ['worker.inc', 12]);
        });

        test('a solution that spells the project folder with forward slashes still matches', async () => {
            const slashed = new ClarionProjectServer('App', 'app', root.replace(/\\/g, '/'), '{910-A}');
            slashed.sourceFiles.push(new ClarionSourcerFileServer('a.clw', 'a.clw', slashed));
            project = slashed;
            loadSolution();
            assert.deepStrictEqual(await placeOfWorker(cwproj), ['worker.inc', 12]);
        });
    });

    suite('a clear while a list is being built', () => {
        test('a request in flight when its project is forgotten is built again, not answered from before', async () => {
            const waiting: ((c: IndexedProjectContents | null) => void)[] = [];
            const index: ProjectContentsSource = {
                getProjectContents: () => new Promise(resolve => waiting.push(resolve)),
                invalidateFile: () => [],
                invalidateProject: () => undefined,
                clear: () => undefined,
            };
            const tick = () => new Promise(resolve => setImmediate(resolve));
            const service = newService(index);
            const first = service.request(cwproj);
            await tick();
            waiting[0]({ procedures: [{ name: 'Old', filePath: 'x.clw', line: 0 }], classes: [] });
            await first;

            service.declarationIndexReady();
            const pass = service.flush();
            await tick();
            assert.strictEqual(waiting.length, 2, 'the pass is building');
            const answer = service.request(cwproj);
            await tick();
            assert.strictEqual(waiting.length, 3, 'so is the request');

            waiting[1](null); // the pass finds the project gone and forgets it
            await pass;
            waiting[2]({ procedures: [{ name: 'Old', filePath: 'x.clw', line: 0 }], classes: [] });
            await tick();
            assert.strictEqual(waiting.length, 4, 'the request builds again');
            waiting[3](null);
            assert.strictEqual((await answer).status, 'unknownProject');
        });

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
