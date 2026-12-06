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

/**
 * A class declared in a procedure's data section. Its methods are implemented in the same
 * module after the procedure (CLASS, "Local Derived Methods", in the Language Reference).
 * Compiled on Clarion 10 to settle what the help leaves open: two procedures may each
 * declare a class of the same name when each one's methods follow it; a method body binds
 * to the nearest procedure above it that declares the class, even past another procedure;
 * and the `Name PROCEDURE(Class SELF)` form is accepted for a local class too.
 */
const LOCAL_CLASS_SOURCE = [
    "  MEMBER('app.clw')",
    '',
    'Shared       CLASS,TYPE',                      // line 2: module-level
    'Run            PROCEDURE(),VIRTUAL',
    '             END',
    '',
    'First        PROCEDURE()',                     // line 6
    'ThisWindow     CLASS(Shared)',
    'Run              PROCEDURE(),VIRTUAL',
    '               END',
    '  CODE',
    '',
    'ThisWindow.Run PROCEDURE()',                   // line 12: First's
    '  CODE',
    '',
    'Second       PROCEDURE()',                     // line 15
    'thiswindow     CLASS(Shared)',
    'Run              PROCEDURE(),VIRTUAL',
    'Init             PROCEDURE()',
    '               END',
    '  CODE',
    '',
    'ThisWindow.Run PROCEDURE()',                   // line 22: Second's
    '  CODE',
    '',
    'Third        PROCEDURE()',                     // line 25: declares no class
    '  CODE',
    '',
    'Init         PROCEDURE(ThisWindow SELF)',      // line 28: Second's, past Third
    '  CODE',
    '',
    'Shared.Run   PROCEDURE()',                     // line 31: the module-level class
    '  CODE',
].join('\r\n');

suite('scanSourceForImplementations: classes local to a procedure (#909)', () => {

    test('a method of a class declared in a procedure\'s data section names that procedure', () => {
        assert.deepStrictEqual(scanSourceForImplementations(LOCAL_CLASS_SOURCE), [
            { name: 'First', line: 6 },
            { name: 'Run', line: 12, className: 'ThisWindow', localTo: 6 },
            { name: 'Second', line: 15 },
            { name: 'Run', line: 22, className: 'ThisWindow', localTo: 15 },
            { name: 'Third', line: 25 },
            { name: 'Init', line: 28, className: 'ThisWindow', localTo: 15 },
            { name: 'Run', line: 31, className: 'Shared' },
        ]);
    });

    test('a class declared after CODE, or in a method\'s data section, makes no procedure its owner', () => {
        const src = [
            'Outer        PROCEDURE()',
            '  CODE',
            'Late           CLASS',                 // not in the data section
            'Go               PROCEDURE()',
            '               END',
            '',
            'Shared.Run   PROCEDURE()',
            'Inner          CLASS',                 // a method's data section
            'Go               PROCEDURE()',
            '               END',
            '  CODE',
            '',
            'Late.Go      PROCEDURE()',
            '  CODE',
            'Inner.Go     PROCEDURE()',
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'Outer', line: 0 },
            { name: 'Run', line: 6, className: 'Shared' },
            { name: 'Go', line: 12, className: 'Late' },
            { name: 'Go', line: 14, className: 'Inner' },
        ]);
    });

    test('a field named Code in the data section does not end it', () => {
        const src = [
            'Outer        PROCEDURE()',
            'Code           LONG',
            'Loc            CLASS',
            'Go               PROCEDURE()',
            '               END',
            '  CODE',
            'Loc.Go       PROCEDURE()',
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src)[1], { name: 'Go', line: 6, className: 'Loc', localTo: 0 });
    });

    test('the default scan carries no local-class information (the declaration index caches it)', () => {
        for (const p of scanSourceForProcedures(LOCAL_CLASS_SOURCE, 'C:\\x\\m.clw')) {
            assert.ok(!('localClasses' in p), p.name);
        }
    });
});

suite('ProjectContentsIndex: classes local to a procedure (#909)', () => {
    let root: string;
    let cacheDir: string;

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'projcontents909l-'));
        cacheDir = path.join(root, 'cache');
    });
    teardown(() => fs.rmSync(root, { recursive: true, force: true }));

    test('same-named local classes stay one entry per owning procedure; a module-level class is not local', async () => {
        const file = path.join(root, 'm.clw');
        fs.writeFileSync(file, LOCAL_CLASS_SOURCE);
        const contents = await new ProjectContentsIndex(cacheDir).getContentsForFiles('P', [file]);

        assert.deepStrictEqual(contents.procedures.map(p => p.name), ['First', 'Second', 'Third']);
        assert.deepStrictEqual(contents.classes, [
            { name: 'Shared', methods: [{ name: 'Run', filePath: file, line: 31 }] },
            {
                name: 'ThisWindow',
                localTo: { name: 'First', filePath: file, line: 6 },
                methods: [{ name: 'Run', filePath: file, line: 12 }]
            },
            {
                name: 'ThisWindow',
                localTo: { name: 'Second', filePath: file, line: 15 },
                methods: [{ name: 'Init', filePath: file, line: 28 }, { name: 'Run', filePath: file, line: 22 }]
            },
        ]);
    });

    test('two files with a same-named procedure and local class give two entries; a module-level class in two files gives one', async () => {
        const body = (extra: string) => [
            "  MEMBER('app.clw')",
            'Main         PROCEDURE()',
            'Loc            CLASS',
            'Go               PROCEDURE()',
            '               END',
            '  CODE',
            'Loc.Go       PROCEDURE()',
            '  CODE',
            `Shared.${extra} PROCEDURE()`,
            '  CODE',
        ].join('\r\n');
        const one = path.join(root, 'one.clw');
        const two = path.join(root, 'two.clw');
        fs.writeFileSync(one, body('Open'));
        fs.writeFileSync(two, body('Close'));
        const contents = await new ProjectContentsIndex(cacheDir).getContentsForFiles('P', [one, two]);

        assert.deepStrictEqual(contents.classes, [
            { name: 'Loc', localTo: { name: 'Main', filePath: one, line: 1 }, methods: [{ name: 'Go', filePath: one, line: 6 }] },
            { name: 'Loc', localTo: { name: 'Main', filePath: two, line: 1 }, methods: [{ name: 'Go', filePath: two, line: 6 }] },
            { name: 'Shared', methods: [{ name: 'Close', filePath: two, line: 8 }, { name: 'Open', filePath: one, line: 8 }] },
        ]);
    });

    test('a cache written by another version of the scan is not reused', async () => {
        const file = path.join(root, 'm.clw');
        fs.writeFileSync(file, LOCAL_CLASS_SOURCE);
        await new ProjectContentsIndex(cacheDir).getContentsForFiles('P', [file]);
        const cacheFile = path.join(cacheDir, fs.readdirSync(cacheDir)[0]);
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        assert.strictEqual(cached.version, 2, 'the entry shape changed with the local-class owner');
        fs.writeFileSync(cacheFile, JSON.stringify({ ...cached, version: 1 }));

        const next = new ProjectContentsIndex(cacheDir);
        await next.getContentsForFiles('P', [file]);
        assert.strictEqual(next.lastBuildStats?.scanned, 1);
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
