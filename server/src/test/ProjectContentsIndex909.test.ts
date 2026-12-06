import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { scanSourceForProcedures } from '../utils/StructureDeclarationIndexer';
import { PROJECT_CONTENTS_CACHE_FAMILY, ProjectContentsIndex, scanSourceForImplementations } from '../utils/ProjectContentsIndex';
import { invalidateCachesOnEncodingChange } from '../utils/SourceText';
import { SolutionManager } from '../solution/solutionManager';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';

/**
 * #909 — the project contents index: the procedures and `Class.Method` bodies implemented
 * in a project's own source files, from a regex line scan cached per file by modified time.
 */

const MODULE_SOURCE = [
    "  MEMBER('app.clw')",
    '',
    '  MAP',
    "    MODULE('other.clw')",
    'OtherProc         PROCEDURE(LONG id)',          // prototype at column 0, inside MODULE
    '      Shorthand(STRING s),LONG',                // shorthand prototype
    '    END',
    'LocalHelper       PROCEDURE(),LONG',            // prototype at column 0, inside MAP
    '  END',
    '',
    'Worker            CLASS,TYPE',
    'Init                PROCEDURE(),BYTE',          // CLASS member prototype
    'Kill                PROCEDURE()',
    '                  END',
    '',
    'BrowseCustomers   PROCEDURE',                   // line 15: a global procedure
    'Counter             LONG',
    '  CODE',
    '  RETURN',
    '',
    'Worker.Init       PROCEDURE()',                 // line 20: a method body
    '  CODE',
    '  RETURN 0',
    '',
    'worker.Kill       PROCEDURE()',                 // line 24: same class, other case
    '  CODE',
    '',
    'LocalHelper       FUNCTION()',                  // line 27: FUNCTION is a procedure too
    '  CODE',
    '  RETURN 1',
].join('\r\n');

suite('scanSourceForProcedures: implementations only (#909)', () => {

    test('lists procedure and method bodies, not MAP, MODULE or CLASS member prototypes', () => {
        const found = scanSourceForProcedures(MODULE_SOURCE, 'C:\\x\\m.clw', { implementationsOnly: true });
        assert.deepStrictEqual(
            found.map(p => `${p.name}@${p.line}:${p.kind}`),
            ['BrowseCustomers@15:procedure', 'Worker.Init@20:method', 'worker.Kill@24:method', 'LocalHelper@27:procedure']
        );
    });

    test('the default scan still lists the prototypes (the declaration index reads them)', () => {
        const names = scanSourceForProcedures(MODULE_SOURCE, 'C:\\x\\m.clw').map(p => p.name);
        for (const proto of ['OtherProc', 'Shorthand', 'LocalHelper']) {
            assert.ok(names.includes(proto), `${proto} prototype is still listed by default`);
        }
    });

    test('a labelled MAP and a period-closed MAP still hide their prototypes', () => {
        const src = [
            '  PROGRAM',
            'Globals MAP',
            'First     PROCEDURE()',
            '        .',
            '  CODE',
            '',
            'First   PROCEDURE()',
            '  CODE',
        ].join('\n');
        const found = scanSourceForProcedures(src, 'C:\\x\\p.clw', { implementationsOnly: true });
        assert.deepStrictEqual(found.map(p => `${p.name}@${p.line}`), ['First@6']);
    });
});

suite('scanSourceForImplementations (#909)', () => {

    test('splits a dotted label into class and method', () => {
        const found = scanSourceForImplementations(MODULE_SOURCE);
        assert.deepStrictEqual(found, [
            { name: 'BrowseCustomers', line: 15 },
            { name: 'Init', line: 20, className: 'Worker' },
            { name: 'Kill', line: 24, className: 'worker' },
            { name: 'LocalHelper', line: 27 },
        ]);
    });

    test('a three-part label keeps the interface with the method', () => {
        const found = scanSourceForImplementations('Worker.IRunner.Run PROCEDURE()\n  CODE\n');
        assert.deepStrictEqual(found, [{ name: 'IRunner.Run', line: 0, className: 'Worker' }]);
    });

    test('a method written with SELF as its first parameter belongs to that class', () => {
        const src = [
            'Reset   PROCEDURE(Worker SELF, LONG force)',
            '  CODE',
            'Plain   PROCEDURE(Worker w)',
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'Reset', line: 0, className: 'Worker' },
            { name: 'Plain', line: 2 },
        ]);
    });
});

suite('ProjectContentsIndex (#909)', () => {
    let root: string;
    let cacheDir: string;
    let fileA: string;
    let fileB: string;

    const proc = (name: string) => `${name} PROCEDURE()\r\n  CODE\r\n  RETURN\r\n`;
    /** Rewrites a file and moves its modified time on, whatever the file system's resolution. */
    const rewrite = (file: string, content: string) => {
        const before = fs.statSync(file).mtimeMs;
        fs.writeFileSync(file, content);
        const later = new Date(before + 5000);
        fs.utimesSync(file, later, later);
    };

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'projcontents909-'));
        cacheDir = path.join(root, 'cache');
        fileA = path.join(root, 'a.clw');
        fileB = path.join(root, 'b.clw');
        fs.writeFileSync(fileA, MODULE_SOURCE);
        fs.writeFileSync(fileB, "  MEMBER('app.clw')\r\n" + proc('alpha') + proc('Zeta') + 'Report.Print PROCEDURE()\r\n  CODE\r\n');
    });

    teardown(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('lists procedures and classes with their methods, sorted by name without regard to case', async () => {
        const index = new ProjectContentsIndex(cacheDir);
        const contents = await index.getContentsForFiles('P', [fileA, fileB]);

        assert.deepStrictEqual(contents.procedures, [
            { name: 'alpha', filePath: fileB, line: 1 },
            { name: 'BrowseCustomers', filePath: fileA, line: 15 },
            { name: 'LocalHelper', filePath: fileA, line: 27 },
            { name: 'Zeta', filePath: fileB, line: 4 },
        ]);
        assert.deepStrictEqual(contents.classes, [
            { name: 'Report', methods: [{ name: 'Print', filePath: fileB, line: 7 }] },
            {
                name: 'Worker', methods: [
                    { name: 'Init', filePath: fileA, line: 20 },
                    { name: 'Kill', filePath: fileA, line: 24 },
                ]
            },
        ]);
        assert.strictEqual(index.lastBuildStats?.scanned, 2, 'both files read on a cold start');
    });

    test('a second ask in the same session reads nothing', async () => {
        const index = new ProjectContentsIndex(cacheDir);
        const first = await index.getContentsForFiles('P', [fileA, fileB]);
        index.lastBuildStats = null;
        const second = await index.getContentsForFiles('P', [fileA, fileB]);
        assert.deepStrictEqual(second, first);
        assert.strictEqual(index.lastBuildStats, null, 'served from memory: no build ran');
    });

    test('a new session reuses the disk cache for unchanged files: none is scanned again', async () => {
        const first = await new ProjectContentsIndex(cacheDir).getContentsForFiles('P', [fileA, fileB]);

        const next = new ProjectContentsIndex(cacheDir);
        const again = await next.getContentsForFiles('P', [fileA, fileB]);
        assert.deepStrictEqual(again, first);
        assert.deepStrictEqual(
            { scanned: next.lastBuildStats?.scanned, reused: next.lastBuildStats?.reusedFromDisk },
            { scanned: 0, reused: 2 }
        );
    });

    test('a file changed between sessions is scanned again, and only that file', async () => {
        await new ProjectContentsIndex(cacheDir).getContentsForFiles('P', [fileA, fileB]);
        rewrite(fileB, "  MEMBER('app.clw')\r\n" + proc('Renamed'));

        const next = new ProjectContentsIndex(cacheDir);
        const contents = await next.getContentsForFiles('P', [fileA, fileB]);
        assert.deepStrictEqual(contents.procedures.map(p => p.name), ['BrowseCustomers', 'LocalHelper', 'Renamed']);
        assert.deepStrictEqual(contents.classes.map(c => c.name), ['Worker']);
        assert.deepStrictEqual(
            { scanned: next.lastBuildStats?.scanned, reused: next.lastBuildStats?.reusedFromDisk },
            { scanned: 1, reused: 1 }
        );
    });

    test('invalidating one file re-reads that file alone and names the projects holding it', async () => {
        const index = new ProjectContentsIndex(cacheDir);
        await index.getContentsForFiles('P', [fileA, fileB]);
        await index.getContentsForFiles('Q', [fileA]);
        rewrite(fileB, "  MEMBER('app.clw')\r\n" + proc('Added') + proc('alpha'));

        // Without the invalidation the session keeps its answer.
        assert.ok(!(await index.getContentsForFiles('P', [fileA, fileB])).procedures.some(p => p.name === 'Added'));

        assert.deepStrictEqual(index.invalidateFile(fileB.toUpperCase()), ['P'], 'only P holds b.clw; the path matches without regard to case');
        const contents = await index.getContentsForFiles('P', [fileA, fileB]);
        assert.deepStrictEqual(contents.procedures.map(p => p.name), ['Added', 'alpha', 'BrowseCustomers', 'LocalHelper']);
        assert.deepStrictEqual(
            { scanned: index.lastBuildStats?.scanned, files: index.lastBuildStats?.files },
            { scanned: 1, files: 1 }
        );

        // The refreshed entry reached the disk cache: a new session scans nothing.
        const next = new ProjectContentsIndex(cacheDir);
        assert.deepStrictEqual(await next.getContentsForFiles('P', [fileA, fileB]), contents);
        assert.strictEqual(next.lastBuildStats?.scanned, 0);
    });

    test('invalidating a file no loaded project holds names no project', async () => {
        const index = new ProjectContentsIndex(cacheDir);
        await index.getContentsForFiles('P', [fileA]);
        assert.deepStrictEqual(index.invalidateFile(fileB), []);
    });

    test('a deleted file drops out of the list', async () => {
        const index = new ProjectContentsIndex(cacheDir);
        await index.getContentsForFiles('P', [fileA, fileB]);
        fs.rmSync(fileB);
        index.invalidateFile(fileB);
        const contents = await index.getContentsForFiles('P', [fileA, fileB]);
        assert.deepStrictEqual(contents.classes.map(c => c.name), ['Worker']);
    });

    test('concurrent asks for one project share one build', async () => {
        const index = new ProjectContentsIndex(cacheDir);
        const [one, two] = await Promise.all([
            index.getContentsForFiles('P', [fileA, fileB]),
            index.getContentsForFiles('P', [fileA, fileB]),
        ]);
        assert.strictEqual(one, two);
    });

    test('its cache is cleared with the other source-derived caches when the source encoding changes', () => {
        // The names it holds were decoded from source text, and a modified time cannot tell
        // that the encoding changed.
        const family = path.join(root, `clarion-extension-${PROJECT_CONTENTS_CACHE_FAMILY}`);
        fs.mkdirSync(family);
        invalidateCachesOnEncodingChange(root, 'windows1252');
        assert.strictEqual(invalidateCachesOnEncodingChange(root, 'windows1251'), true);
        assert.ok(!fs.existsSync(family));
    });

    suite('by project', () => {
        let savedSm: SolutionManager | null;
        let project: ClarionProjectServer;

        setup(() => {
            savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
            // The project lists a.clw only; b.clw sits in the same folder but is not its source.
            project = new ClarionProjectServer('App', 'app', root, '{909-A}');
            project.sourceFiles.push(new ClarionSourcerFileServer('a.clw', 'a.clw', project));
            const sibling = new ClarionProjectServer('Other', 'app', root, '{909-B}');
            sibling.sourceFiles.push(new ClarionSourcerFileServer('b.clw', 'b.clw', sibling));
            (SolutionManager as unknown as { instance: SolutionManager | null }).instance = {
                solution: { projects: [project, sibling] },
            } as unknown as SolutionManager;
        });

        teardown(() => {
            (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        });

        test('lists what the project\'s own source files implement, not a file outside it', async () => {
            const index = new ProjectContentsIndex(cacheDir);
            const contents = await index.getProjectContents(path.join(root, 'App.cwproj'));
            assert.ok(contents);
            assert.deepStrictEqual(contents.procedures.map(p => p.name), ['BrowseCustomers', 'LocalHelper']);
            assert.deepStrictEqual(contents.classes.map(c => c.name), ['Worker']);
        });

        test('two projects in one folder are told apart by their project file', async () => {
            const index = new ProjectContentsIndex(cacheDir);
            const other = await index.getProjectContents(path.join(root, 'other.cwproj').toUpperCase());
            assert.ok(other);
            assert.deepStrictEqual(other.procedures.map(p => p.name), ['alpha', 'Zeta']);
        });

        test('an unknown project answers null', async () => {
            const index = new ProjectContentsIndex(cacheDir);
            assert.strictEqual(await index.getProjectContents(path.join(root, 'Nope.cwproj')), null);
        });

        test('with no solution loaded the answer is null', async () => {
            (SolutionManager as unknown as { instance: SolutionManager | null }).instance = null;
            assert.strictEqual(await new ProjectContentsIndex(cacheDir).getProjectContents(path.join(root, 'App.cwproj')), null);
        });

        test('a source file added to the project is picked up after the project is invalidated', async () => {
            const index = new ProjectContentsIndex(cacheDir);
            const cwproj = path.join(root, 'App.cwproj');
            await index.getProjectContents(cwproj);
            project.sourceFiles.push(new ClarionSourcerFileServer('b.clw', 'b.clw', project));
            index.invalidateProject(cwproj);
            const contents = await index.getProjectContents(cwproj);
            assert.ok(contents);
            assert.deepStrictEqual(contents.classes.map(c => c.name), ['Report', 'Worker']);
            assert.strictEqual(index.lastBuildStats?.scanned, 1, 'a.clw comes back from the disk cache');
        });
    });
});
