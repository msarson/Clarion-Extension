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

/**
 * #938 — Find All References asks the name index which candidate files can hold the name (#315),
 * after a freshness pass that re-reads any file whose date on disk is not the one the index
 * recorded. The index also follows an open document as it is edited (#294). A file that is
 * open is searched as the editor holds it, so the index must answer for that text: a name
 * typed into an open file and not yet saved has to be found by a search started elsewhere.
 *
 * The fixture is on disk. Each test opens a second file with text the disk copy lacks, the
 * way the server does on an edit (the tokens of the buffer, and updateFile on the index),
 * lets the freshness pass's memo lapse, then searches from another file.
 */
suite('The name index answers for an open file\'s unsaved text (#938)', () => {
    let dir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    let seedPaths: string[] = [];
    const realNow = Date.now;

    /** A module that, on disk, neither calls DoWork nor uses the class's Bump. */
    const idleModule = (procedure: string) => [
        "  MEMBER('app.clw')",                        // 0
        "  INCLUDE('ctTally.inc'),ONCE",              // 1
        '  MAP',                                      // 2
        '  END',                                      // 3
        `${procedure} PROCEDURE()`,                   // 4
        'Tally ctTally',                              // 5
        '  CODE',                                     // 6
        '  RETURN',                                   // 7
    ].join('\r\n');
    /** The same module as the editor holds it: a call and a member use typed, not saved. */
    const edited = (text: string) => text.replace('  RETURN', '  DoWork()\r\n  Tally.Bump()');

    const files: { [rel: string]: string } = {
        'app.clw': [
            '  PROGRAM',                                  // 0
            "  INCLUDE('ctTally.inc'),ONCE",              // 1
            '  MAP',                                      // 2
            "    MODULE('worker.clw')",                   // 3
            '      DoWork PROCEDURE()',                   // 4
            '    END',                                    // 5
            "    MODULE('saved.clw')",                    // 6
            '      SavedOnce PROCEDURE()',                // 7
            '    END',                                    // 8
            "    MODULE('added.clw')",                    // 9
            '      AddedLater PROCEDURE()',               // 10
            '    END',                                    // 11
            "    MODULE('steady.clw')",                   // 12
            '      Steady PROCEDURE()',                   // 13
            '    END',                                    // 14
            '  END',                                      // 15
            '  CODE',                                     // 16
            '  DoWork()',                                 // 17
        ].join('\r\n'),
        'ctTally.inc': [
            "ctTally CLASS,TYPE,MODULE('ctTally.clw'),LINK('ctTally.clw')", // 0
            'Bump      PROCEDURE()',                      // 1
            'Count     LONG',                             // 2
            '        END',                                // 3
        ].join('\r\n'),
        'ctTally.clw': [
            '  MEMBER()',                                 // 0
            "  INCLUDE('ctTally.inc'),ONCE",              // 1
            '  MAP',                                      // 2
            '  END',                                      // 3
            'ctTally.Bump PROCEDURE()',                   // 4
            '  CODE',                                     // 5
            '  SELF.Count += 1',                          // 6
        ].join('\r\n'),
        'worker.clw': [
            "  MEMBER('app.clw')",                        // 0
            '  MAP',                                      // 1
            '  END',                                      // 2
            'DoWork PROCEDURE()',                         // 3
            '  CODE',                                     // 4
            '  RETURN',                                   // 5
        ].join('\r\n'),
        'saved.clw': idleModule('SavedOnce'),
        'added.clw': idleModule('AddedLater'),
        'steady.clw': idleModule('Steady'),
    };

    const uriOf = (rel: string) => `file:///${path.join(dir, rel).replace(/\\/g, '/')}`;
    const nameOf = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();

    /** Builds the fixture; `unindexed` names a project file the name index is built without. */
    const build = async (unindexed?: string) => {
        const idx = ReferenceCountIndex.getInstance();
        idx.reset();
        await idx.buildInBackground(seedPaths.filter(p => !unindexed || path.basename(p).toLowerCase() !== unindexed.toLowerCase()));
    };

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nameidx-unsaved-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-NAMEIDX}');
        seedPaths = [];
        for (const [rel, content] of Object.entries(files)) {
            const p = path.join(dir, rel);
            fs.writeFileSync(p, content);
            project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
            seedPaths.push(p);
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
        await build();
        StructureDeclarationIndexer.getInstance().clearCache();
        await StructureDeclarationIndexer.getInstance().buildIndex(dir);
        tc.clearAllTokens();
    });

    teardown(() => {
        Date.now = realNow;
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

    /** What the server does when an open document's text changes: its tokens, and the index. */
    const editorHolds = (rel: string, version: number, text: string): TextDocument => {
        const doc = TextDocument.create(uriOf(rel), 'clarion', version, text);
        const tc = TokenCache.getInstance();
        tc.clearTokens(doc.uri);
        tc.getTokens(doc);
        ReferenceCountIndex.getInstance().updateFile(doc.uri, text);
        return doc;
    };

    /** The file is written with `text` and its date moves on: a save, as the disk sees it. */
    const saveToDisk = (rel: string, text: string) => {
        const p = path.join(dir, rel);
        fs.writeFileSync(p, text);
        const later = new Date(realNow() + 60_000);
        fs.utimesSync(p, later, later);
    };

    /** The clock moves past the freshness pass's memo (5 s) without the test waiting for it. */
    const letTheMemoLapse = () => { Date.now = () => realNow() + 6_000; };

    /** Find All References from a file that is open and unchanged. */
    const hits = async (rel: string, line: number, character: number): Promise<string[]> => {
        const doc = TextDocument.create(uriOf(rel), 'clarion', 1, files[rel]);
        TokenCache.getInstance().getTokens(doc);
        const locs = await new ReferencesProvider().provideReferences(doc, { line, character }, { includeDeclaration: true });
        return (locs ?? []).map(l => `${nameOf(l.uri)}:${l.range.start.line}:${l.range.start.character}`).sort();
    };

    // The searches: the procedure from its MAP prototype, the method from its declaration.
    const procedureHits = () => hits('app.clw', 4, 8);
    const memberHits = () => hits('ctTally.inc', 1, 2);
    // Where the unsaved call and the unsaved member use sit in an edited module.
    const CALL = ':7:2';
    const MEMBER_USE = ':8:8';

    suite('the fixture itself', () => {
        test('with the edits saved and nothing open, both searches find them', async () => {
            saveToDisk('steady.clw', edited(files['steady.clw']));
            assert.ok((await procedureHits()).includes(`steady.clw${CALL}`), 'the call');
            assert.ok((await memberHits()).includes(`steady.clw${MEMBER_USE}`), 'the member use');
        });
    });

    // (c) The control: the index recorded this file's date at the build and it has not moved.
    suite('a file indexed at the build and not saved since', () => {
        setup(() => {
            editorHolds('steady.clw', 2, edited(files['steady.clw']));
            letTheMemoLapse();
        });

        test('a procedure search from another file finds the unsaved call', async () => {
            const found = await procedureHits();
            assert.ok(found.includes(`steady.clw${CALL}`), `found: ${found.join(', ')}`);
        });

        test('a member search from another file finds the unsaved use', async () => {
            const found = await memberHits();
            assert.ok(found.includes(`steady.clw${MEMBER_USE}`), `found: ${found.join(', ')}`);
        });
    });

    // (a) Saved once since the build, so the date the index recorded is no longer the file's.
    suite('a file indexed at the build, saved, then edited again without saving', () => {
        const openSaveEdit = () => {
            const firstEdit = files['saved.clw'].replace('Tally ctTally', 'Tally ctTally\r\nSeen  LONG');
            editorHolds('saved.clw', 2, firstEdit);
            saveToDisk('saved.clw', firstEdit);
            editorHolds('saved.clw', 3, edited(firstEdit));
        };
        // One line was added above the code, so the unsaved lines sit one lower.
        const CALL_A = ':8:2';
        const MEMBER_USE_A = ':9:8';

        test('a procedure search from another file finds the unsaved call', async () => {
            openSaveEdit();
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(found.includes(`saved.clw${CALL_A}`), `found: ${found.join(', ')}`);
        });

        test('a member search from another file finds the unsaved use', async () => {
            openSaveEdit();
            letTheMemoLapse();
            const found = await memberHits();
            assert.ok(found.includes(`saved.clw${MEMBER_USE_A}`), `found: ${found.join(', ')}`);
        });

        test('a search within the memo\'s lifetime of the edit finds the unsaved call', async () => {
            openSaveEdit();
            const found = await procedureHits();
            assert.ok(found.includes(`saved.clw${CALL_A}`), `found: ${found.join(', ')}`);
        });
    });

    // (b) A project file the index was built without: it knows the file only from the editor.
    suite('a file the index was built without, open in the editor', () => {
        setup(async () => {
            await build('added.clw');
            editorHolds('added.clw', 2, edited(files['added.clw']));
            letTheMemoLapse();
        });

        test('a procedure search from another file finds the unsaved call', async () => {
            const found = await procedureHits();
            assert.ok(found.includes(`added.clw${CALL}`), `found: ${found.join(', ')}`);
        });

        test('a member search from another file finds the unsaved use', async () => {
            const found = await memberHits();
            assert.ok(found.includes(`added.clw${MEMBER_USE}`), `found: ${found.join(', ')}`);
        });
    });
});
