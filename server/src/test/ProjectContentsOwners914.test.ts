import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PROJECT_CONTENTS_OWNERS_REQUEST } from '../../../common/projectContents';
import { ProjectContentsIndex } from '../utils/ProjectContentsIndex';
import { ProjectContentsService } from '../solution/ProjectContentsService';
import { SolutionManager } from '../solution/solutionManager';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';

/**
 * #914 — `clarion/projectContentsOwners`: the projects whose source lists hold a file. The view
 * asks it to follow the editor into a project that is not expanded; the client has no source
 * lists of its own to answer from.
 */

const proc = (name: string) => `${name} PROCEDURE()\r\n  CODE\r\n  RETURN\r\n`;
const member = (...names: string[]) => "  MEMBER('app.clw')\r\n" + names.map(proc).join('');

type SmHolder = { instance: SolutionManager | null };

suite('ProjectContentsService: the projects that hold a file (#914)', () => {
    let root: string;
    let appDir: string;
    let libDir: string;
    let genDir: string;
    let app: ClarionProjectServer;
    let lib: ClarionProjectServer;
    let appProject: string;
    let libProject: string;
    let savedSm: SolutionManager | null;
    let clock: number;

    const hold = (projects: ClarionProjectServer[]) => {
        (SolutionManager as unknown as SmHolder).instance = { solution: { projects } } as unknown as SolutionManager;
    };
    const add = (project: ClarionProjectServer, relativePath: string) =>
        project.sourceFiles.push(new ClarionSourcerFileServer(path.basename(relativePath), relativePath, project));
    const newService = () => new ProjectContentsService({
        index: new ProjectContentsIndex(path.join(root, 'cache')),
        findClassDeclarations: () => [],
        now: () => clock,
        setTimer: () => undefined,
        debounceMs: 60_000,
    });
    const ownersOf = (filePath: string) => newService().owners(filePath);
    const same = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'projowners914-'));
        appDir = path.join(root, 'app');
        libDir = path.join(root, 'lib');
        genDir = path.join(root, 'generated');
        for (const dir of [appDir, libDir, genDir, path.join(appDir, 'sub')]) fs.mkdirSync(dir);

        fs.writeFileSync(path.join(appDir, 'main.clw'), member('Main'));
        fs.writeFileSync(path.join(appDir, 'sub', 'deep.clw'), member('Deep'));
        fs.writeFileSync(path.join(appDir, 'shared.clw'), member('Shared'));
        // In neither project's folder: found through the project's search paths, as generated source is.
        fs.writeFileSync(path.join(genDir, 'app001.clw'), member('Browse') + 'Worker.Init PROCEDURE()\r\n  CODE\r\n');
        fs.writeFileSync(path.join(libDir, 'lib.clw'), member('Helper'));
        // The same base name as the app's file, in another folder: another file.
        fs.writeFileSync(path.join(libDir, 'main.clw'), member('Other'));

        app = new ClarionProjectServer('App', 'app', appDir, '{914-A}');
        add(app, 'main.clw');
        add(app, path.join('sub', 'deep.clw'));
        add(app, 'shared.clw');
        add(app, 'app001.clw');
        add(app, 'missing.clw');
        app.getSearchPaths = () => [genDir];
        lib = new ClarionProjectServer('Lib', 'lib', libDir, '{914-B}');
        add(lib, 'lib.clw');
        add(lib, path.join('..', 'app', 'shared.clw'));
        lib.getSearchPaths = () => [];
        appProject = path.join(appDir, 'App.cwproj');
        libProject = path.join(libDir, 'Lib.cwproj');

        savedSm = (SolutionManager as unknown as SmHolder).instance;
        hold([app, lib]);
        clock = 1_000_000;
    });

    teardown(() => {
        (SolutionManager as unknown as SmHolder).instance = savedSm;
        fs.rmSync(root, { recursive: true, force: true });
    });

    // The bug: the view could not learn the project of a file it was showing nowhere yet.
    test('every file a project\'s contents answer lists has that project as an owner', async () => {
        const service = newService();
        const contents = await service.request(appProject);
        assert.strictEqual(contents.status, 'ready');
        const files = new Set<string>();
        for (const p of contents.procedures) files.add(p.filePath);
        for (const c of contents.classes) for (const m of c.methods) files.add(m.filePath);
        assert.strictEqual(files.size, 4, 'main, deep, shared and the generated file');
        for (const file of files) {
            const owners = service.owners(file);
            assert.strictEqual(owners.status, 'ready');
            assert.ok(owners.projectPaths.some(p => same(p, appProject)), `${path.basename(file)} is the app's`);
        }
    });

    test('the project path is the one clarion/projectContents takes', async () => {
        const [owner] = ownersOf(path.join(appDir, 'main.clw')).projectPaths;
        assert.strictEqual(owner, path.join(app.path, app.filename));
        assert.strictEqual((await newService().request(owner)).status, 'ready');
    });

    test('a file reached through redirection, outside the project folder, is the project\'s', () => {
        assert.deepStrictEqual(ownersOf(path.join(genDir, 'app001.clw')), { status: 'ready', projectPaths: [appProject] });
    });

    test('a file in a folder below the project is the project\'s', () => {
        assert.deepStrictEqual(ownersOf(path.join(appDir, 'sub', 'deep.clw')).projectPaths, [appProject]);
    });

    test('a file two projects compile has both, in the solution\'s order', () => {
        assert.deepStrictEqual(ownersOf(path.join(appDir, 'shared.clw')).projectPaths, [appProject, libProject]);
    });

    test('the file is matched whatever its case and slashes, and as a file URI', () => {
        const file = path.join(appDir, 'main.clw');
        assert.deepStrictEqual(ownersOf(file.toUpperCase()).projectPaths, [appProject]);
        assert.deepStrictEqual(ownersOf(file.replace(/\\/g, '/')).projectPaths, [appProject]);
        assert.deepStrictEqual(ownersOf('file:///' + file.replace(/\\/g, '/').replace(/ /g, '%20')).projectPaths, [appProject]);
    });

    test('a file of no project has no owner', () => {
        fs.writeFileSync(path.join(appDir, 'loose.clw'), member('Loose'));
        assert.deepStrictEqual(ownersOf(path.join(appDir, 'loose.clw')), { status: 'ready', projectPaths: [] });
        assert.deepStrictEqual(ownersOf(path.join(root, 'nowhere', 'gone.clw')), { status: 'ready', projectPaths: [] });
        assert.deepStrictEqual(ownersOf(''), { status: 'ready', projectPaths: [] });
    });

    test('a file with the name of a project\'s file, in another folder, is not that project\'s', () => {
        assert.deepStrictEqual(ownersOf(path.join(libDir, 'main.clw')).projectPaths, []);
    });

    test('a source file the project names but that is nowhere on disk has no owner', () => {
        assert.deepStrictEqual(ownersOf(path.join(appDir, 'missing.clw')).projectPaths, []);
    });

    test('with no solution loaded or on its way there is no owner', () => {
        (SolutionManager as unknown as SmHolder).instance = null;
        assert.deepStrictEqual(ownersOf(path.join(appDir, 'main.clw')), { status: 'ready', projectPaths: [] });
    });

    test('while a solution is on its way the answer is indexing, with no owner: not yet known is not none', () => {
        const announced = newService();
        announced.solutionPending();
        assert.deepStrictEqual(announced.owners(path.join(appDir, 'main.clw')), { status: 'indexing', projectPaths: [] });
        const loading = newService();
        loading.loadStarted();
        assert.deepStrictEqual(loading.owners(path.join(appDir, 'main.clw')), { status: 'indexing', projectPaths: [] });
        loading.solutionLoaded();
        assert.deepStrictEqual(loading.owners(path.join(appDir, 'main.clw')), { status: 'ready', projectPaths: [appProject] });
    });

    test('a source file added to a project is its file at once', () => {
        const service = newService();
        const loose = path.join(appDir, 'loose.clw');
        fs.writeFileSync(loose, member('Loose'));
        assert.deepStrictEqual(service.owners(loose).projectPaths, []);
        add(app, 'loose.clw');
        assert.deepStrictEqual(service.owners(loose).projectPaths, [appProject]);
    });

    test('only the source files of that name are looked for on disk', () => {
        const asked: string[] = [];
        for (const file of [...app.sourceFiles, ...lib.sourceFiles]) {
            const resolve = file.getAbsolutePath.bind(file);
            file.getAbsolutePath = () => { asked.push(file.name); return resolve(); };
        }
        ownersOf(path.join(appDir, 'main.clw'));
        assert.deepStrictEqual(asked, ['main.clw']);
    });

    suite('the server forwards the request', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'server', 'src', 'server.ts'), 'utf8');

        test('under the shared name, answered by the service', () => {
            assert.strictEqual(PROJECT_CONTENTS_OWNERS_REQUEST, 'clarion/projectContentsOwners');
            const start = src.indexOf('connection.onRequest(PROJECT_CONTENTS_OWNERS_REQUEST');
            assert.ok(start >= 0, 'server.ts answers PROJECT_CONTENTS_OWNERS_REQUEST');
            assert.match(src.slice(start, start + 400), /\.owners\(params\?\.filePath/);
        });
    });
});
