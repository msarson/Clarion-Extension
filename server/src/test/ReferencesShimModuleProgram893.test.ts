import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { ExpExportIndex } from '../services/ExpExportIndex';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';
import { buildMultiFileFixture, teardownMultiFileFixture, MultiFileFixture } from './helpers/MultiFileFARFixture';

/**
 * #893 - module -> program lookups in Find All References, for a module headed by an INCLUDEd
 * shim (`INCLUDE('member.clw')`, the shim holding `MEMBER('app1.clw')`). browse.clw and
 * start.clw are shim-headed; other.clw and start2.clw are the same modules with their own
 * MEMBER, the controls. Each of browse/other declares a module-local MAP procedure and a
 * module-level class of the same names, so a search that leaks out of the program shows up as
 * an extra hit.
 */
suite('#893 References from a module headed by an INCLUDEd MEMBER shim', () => {
    let dir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    const docs = new Map<string, TextDocument>();

    // The module shape, with its own header: a module-local MAP procedure (Helper), a MAP INCLUDE
    // of a callout .inc, module data (`own`) that the sibling module uses (and the sibling's data
    // used here), and a module-level class without MODULE (Loc).
    const moduleBody = (header: string, proc: string, own: string, sibling: string, start: string): string => [
        header,                                       // 0
        '  MAP',                                      // 1
        'Helper   PROCEDURE()',                       // 2
        "    INCLUDE('startproc.inc')",               // 3
        '  END',                                      // 4
        `${own}  LONG`,                               // 5
        'Loc      CLASS',                             // 6
        'Run        PROCEDURE()',                     // 7
        '         END',                               // 8
        `${proc} PROCEDURE()`,                        // 9
        '  CODE',                                     // 10
        '  Helper()',                                 // 11
        `  ${own} = 1`,                               // 12
        `  ${sibling} = 1`,                           // 13
        '  Loc.Run()',                                // 14
        `  ${start}()`,                               // 15
        'Helper PROCEDURE()',                         // 16
        '  CODE',                                     // 17
        'Loc.Run PROCEDURE()',                        // 18
        '  CODE',                                     // 19
    ].join('\r\n');

    const files: { [rel: string]: string } = {
        'app1.clw': [
            '  PROGRAM',                                  // 0
            '  MAP',                                      // 1
            "    MODULE('browse.clw')",                   // 2
            '      Browse PROCEDURE()',                   // 3
            '    END',                                    // 4
            "    MODULE('other.clw')",                    // 5
            '      Other PROCEDURE()',                    // 6
            '    END',                                    // 7
            '  END',                                      // 8
            '  CODE',                                     // 9
            '  Browse()',                                 // 10
        ].join('\r\n'),
        // The shim: the only file with a MEMBER statement for the shim-headed modules.
        'member.clw': "  MEMBER('app1.clw')",
        // A module-callout .inc, INCLUDEd in both modules' MAPs.
        'startproc.inc': [
            "  MODULE('start.clw')",                      // 0
            'StartProc PROCEDURE()',                      // 1
            '  END',                                      // 2
            "  MODULE('start2.clw')",                     // 3
            'StartTwo  PROCEDURE()',                      // 4
            '  END',                                      // 5
        ].join('\r\n'),
        'browse.clw': moduleBody("  INCLUDE('member.clw')", 'Browse', 'BShared', 'OShared', 'StartProc'),
        'other.clw': moduleBody("  MEMBER('app1.clw')", 'Other ', 'OShared', 'BShared', 'StartTwo'),
        'start.clw': [
            "  INCLUDE('member.clw')",                    // 0
            '  MAP',                                      // 1
            '  END',                                      // 2
            'StartProc PROCEDURE()',                      // 3
            '  CODE',                                     // 4
        ].join('\r\n'),
        'start2.clw': [
            "  MEMBER('app1.clw')",                       // 0
            '  MAP',                                      // 1
            '  END',                                      // 2
            'StartTwo PROCEDURE()',                       // 3
            '  CODE',                                     // 4
        ].join('\r\n'),
        // A universal member module (bare MEMBER()) in the same project: no module of app1, and
        // its own Loc class and Helper procedure are unrelated to the modules' ones.
        'util.clw': [
            '  MEMBER()',                                 // 0
            '  MAP',                                      // 1
            'Helper   PROCEDURE()',                       // 2
            '  END',                                      // 3
            'Loc      CLASS',                             // 4
            'Run        PROCEDURE()',                     // 5
            '         END',                               // 6
            'Util PROCEDURE()',                           // 7
            '  CODE',                                     // 8
            '  Helper()',                                 // 9
            '  Loc.Run()',                                // 10
            'Helper PROCEDURE()',                         // 11
            '  CODE',                                     // 12
            'Loc.Run PROCEDURE()',                        // 13
            '  CODE',                                     // 14
        ].join('\r\n'),
    };

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs-shim893-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app1', 'app', dir, '{APP1-SHIM893}');
        const seedPaths: string[] = [];
        for (const [rel, content] of Object.entries(files)) {
            const p = path.join(dir, rel);
            fs.writeFileSync(p, content);
            if (rel.endsWith('.clw') && rel !== 'member.clw') project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
            seedPaths.push(p);
            const doc = TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, content);
            tc.getTokens(doc);
            docs.set(rel, doc);
        }
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = {
            solution: { projects: [project] },
            findProjectForFile: () => project,
            getProjectPathForFile: () => dir,
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        } as unknown as SolutionManager;
        FileRelationshipGraph.getInstance().reset();
        await FileRelationshipGraph.getInstance().buildInBackground(seedPaths);
        ReferenceCountIndex.getInstance().reset();
        await ReferenceCountIndex.getInstance().buildInBackground(seedPaths);
        StructureDeclarationIndexer.getInstance().clearCache();
        await StructureDeclarationIndexer.getInstance().buildIndex(dir);
    });

    teardown(() => {
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        ExpExportIndex.getInstance().reset();
        StructureDeclarationIndexer.getInstance().clearCache();
        serverSettings.libsrcPaths = savedLibsrc;
        serverSettings.redirectionFile = savedRed;
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    const hits = async (file: string, line: number, word: string): Promise<string[]> => {
        const text = files[file].split('\r\n')[line];
        const character = text.indexOf(word) + 1;
        const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
        return [...new Set((locs ?? []).map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`))].sort();
    };

    // isMemberFile, #602 branch: a MAP procedure of a MEMBER module is that module's own; only a
    // PROGRAM's MAP widens to the project. Without the shim the module read as a PROGRAM module
    // and the search took the same-named Helper of other.clw and util.clw too.
    test('isMemberFile: a MAP procedure of the shim-headed module stays in that module', async () => {
        const BROWSE = ['browse.clw:11', 'browse.clw:16', 'browse.clw:2'];
        assert.deepStrictEqual(await hits('browse.clw', 2, 'Helper'), BROWSE, 'from the MAP prototype');
        assert.deepStrictEqual(await hits('browse.clw', 11, 'Helper'), BROWSE, 'from the call');
        assert.deepStrictEqual(await hits('browse.clw', 16, 'Helper'), BROWSE, 'from the implementation');
    });

    test('control: a MAP procedure of a module with its own MEMBER stays in that module', async () => {
        assert.deepStrictEqual(await hits('other.clw', 2, 'Helper'), ['other.clw:11', 'other.clw:16', 'other.clw:2']);
    });

    // isMemberFile + the cross-MEMBER module-data lookup (#118): module data is searched in the
    // program's other modules. Without the shim neither the module nor its program was found, so
    // the search stopped at the declaring file and missed other.clw's use.
    test('module data of the shim-headed module is searched in its program\'s other modules', async () => {
        assert.deepStrictEqual(await hits('browse.clw', 5, 'BShared'), ['browse.clw:12', 'browse.clw:5', 'other.clw:13']);
    });

    test('control: module data of a module with its own MEMBER reaches the shim-headed module', async () => {
        assert.deepStrictEqual(await hits('other.clw', 5, 'OShared'), ['browse.clw:13', 'other.clw:12', 'other.clw:5']);
    });

    // getLocalClassSearchFiles: a module-level class without MODULE is searched in the program's
    // family. Without the shim the family was empty and the search fell back to the whole
    // project, taking util.clw's unrelated Loc.Run. (browse.clw and other.clw find each other's
    // Loc.Run in both shapes: that is the family widening itself, not this issue.)
    test('getLocalClassSearchFiles: a module-level class of the shim-headed module is searched in its program', async () => {
        const FAMILY = ['browse.clw:14', 'browse.clw:18', 'browse.clw:7', 'other.clw:14', 'other.clw:18', 'other.clw:7'];
        assert.deepStrictEqual(await hits('other.clw', 14, 'Run'), FAMILY, 'control: the module with its own MEMBER');
        assert.deepStrictEqual(await hits('browse.clw', 14, 'Run'), FAMILY, 'the shim-headed module');
    });

    // Not a red: the MAP-INCLUDE walk for a declaration in a MEMBER file (isMemberFile's first
    // caller) is not what finds the callout .inc here - it is found the same with that walk off.
    // Pinned so the isMemberFile change keeps it.
    test('control: a procedure in a shim-headed module finds its callout .inc and its callers', async () => {
        const START = ['browse.clw:15', 'start.clw:3', 'startproc.inc:1'];
        assert.deepStrictEqual(await hits('start.clw', 3, 'StartProc'), START, 'from the implementation');
        assert.deepStrictEqual(await hits('browse.clw', 15, 'StartProc'), START, 'from the call');
        assert.deepStrictEqual(await hits('start2.clw', 3, 'StartTwo'), ['other.clw:15', 'start2.clw:3', 'startproc.inc:4'], 'control');
    });
});

/**
 * #893, getLocalClassSearchFiles' #315 fallback: when the MEMBER edges resolved to a different
 * copy of the program file than the one open, the family is taken from the MEMBER edges whose
 * target has the program's basename. A shim-headed module has no MEMBER edge of its own - the
 * shim has it - so the family held the shim and not the module that INCLUDEs it, and a call of
 * the program's local class in that module was never searched.
 */
suite('#893 References: the #315 basename fallback reaches a module headed by an INCLUDEd shim', () => {
    let dir: string;
    let fixture: MultiFileFixture;

    setup(() => {
        setServerInitialized(true);
        const filesMap: { [rel: string]: string } = {
            'app1.clw': [
                '  PROGRAM',                                  // 0
                '  MAP',                                      // 1
                '  END',                                      // 2
                'ThisGPF   CLASS',                            // 3
                'Initialize  PROCEDURE()',                    // 4
                '          END',                              // 5
                '  CODE',                                     // 6
                'ThisGPF.Initialize PROCEDURE()',             // 7
                '  CODE',                                     // 8
            ].join('\n'),
            'member.clw': "  MEMBER('app1.clw')",
            'browse.clw': [
                "  INCLUDE('member.clw')",                    // 0
                'Browse PROCEDURE',                           // 1
                '  CODE',                                     // 2
                '  ThisGPF.Initialize()',                     // 3
            ].join('\n'),
            'other.clw': [
                "  MEMBER('app1.clw')",                       // 0
                'Other PROCEDURE',                            // 1
                '  CODE',                                     // 2
                '  ThisGPF.Initialize()',                     // 3
            ].join('\n'),
        };
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs-shim893-basename-'));
        for (const [rel, content] of Object.entries(filesMap)) {
            fs.writeFileSync(path.join(dir, rel), content);
        }
        fixture = buildMultiFileFixture({ files: filesMap, projectRoot: dir });
        // The MEMBER edges resolved to another copy of app1.clw, as the #315 test seeds them.
        const otherCopy = 'C:\\SomeOtherCopy\\app1.clw';
        FileRelationshipGraph.getInstance().seedEdgesForTest([
            { type: 'MEMBER', fromFile: path.join(dir, 'member.clw'), toFile: otherCopy, fromLine: 0 },
            { type: 'MEMBER', fromFile: path.join(dir, 'other.clw'), toFile: otherCopy, fromLine: 0 },
            { type: 'INCLUDE', fromFile: path.join(dir, 'browse.clw'), toFile: path.join(dir, 'member.clw'), fromLine: 0 },
        ]);
    });

    teardown(() => {
        FileRelationshipGraph.getInstance().reset();
        teardownMultiFileFixture();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    test('from the implementation in the open program copy, the call in the shim-headed module is found', async () => {
        const locs = await new ReferencesProvider().provideReferences(
            fixture.documents['app1.clw'], { line: 7, character: 10 }, { includeDeclaration: true });
        const got = [...new Set((locs ?? []).map(l =>
            `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`))].sort();
        assert.deepStrictEqual(got, ['app1.clw:4', 'app1.clw:7', 'browse.clw:3', 'other.clw:3']);
    });
});

/**
 * #893, getNoSolutionConnectedFiles (no solution loaded): not a red. Its walk asks
 * getProgramFile of each file it reaches, which is undefined for a shim-headed module, but it
 * also follows the module's forward edges - the INCLUDE of the shim - and the shim's own MEMBER
 * edge then names the PROGRAM and its modules. Pinned as a control.
 */
suite('#893 References with no solution: a shim-headed module reaches its program\'s modules', () => {
    let dir: string;
    let savedSm: SolutionManager | null;
    const docs = new Map<string, TextDocument>();
    const files: { [rel: string]: string } = {
        'app1.clw': [
            '  PROGRAM',                                  // 0
            '  MAP',                                      // 1
            "    MODULE('browse.clw')",                   // 2
            '      Browse PROCEDURE()',                   // 3
            '    END',                                    // 4
            '  END',                                      // 5
            '  CODE',                                     // 6
            '  Browse()',                                 // 7
        ].join('\r\n'),
        'member.clw': "  MEMBER('app1.clw')",
        'browse.clw': [
            "  INCLUDE('member.clw')",                    // 0
            '  MAP',                                      // 1
            '  END',                                      // 2
            'Browse PROCEDURE()',                         // 3
            '  CODE',                                     // 4
        ].join('\r\n'),
        'other.clw': [
            "  MEMBER('app1.clw')",                       // 0
            '  MAP',                                      // 1
            '  END',                                      // 2
            'Other PROCEDURE()',                          // 3
            '  CODE',                                     // 4
            '  Browse()',                                 // 5
        ].join('\r\n'),
    };

    setup(() => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = null;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs-shim893-nosln-'));
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        docs.clear();
        for (const [rel, content] of Object.entries(files)) {
            const p = path.join(dir, rel);
            fs.writeFileSync(p, content);
            const doc = TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, content);
            tc.getTokens(doc);
            docs.set(rel, doc);
        }
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
    });

    teardown(() => {
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    test('control: from the implementation in the shim-headed module, every call is found', async () => {
        const locs = await new ReferencesProvider().provideReferences(
            docs.get('browse.clw')!, { line: 3, character: 2 }, { includeDeclaration: true });
        const got = [...new Set((locs ?? []).map(l =>
            `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`))].sort();
        assert.deepStrictEqual(got, ['app1.clw:3', 'app1.clw:7', 'browse.clw:3', 'other.clw:5']);
    });
});
