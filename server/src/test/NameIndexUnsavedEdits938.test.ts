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
import { RenameProvider } from '../providers/RenameProvider';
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
            "    MODULE('busy.clw')",                     // 15
            '      Busy PROCEDURE()',                     // 16
            '    END',                                    // 17
            '  END',                                      // 18
            '  CODE',                                     // 19
            '  DoWork()',                                 // 20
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
        // On disk this one does call DoWork and use Bump.
        'busy.clw': edited(idleModule('Busy')),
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

    /**
     * What the server does when a document is closed: its tokens go, and the index is told.
     * Whatever was typed and not saved is gone with it.
     */
    const editorCloses = (rel: string) => {
        TokenCache.getInstance().clearTokens(uriOf(rel));
        ReferenceCountIndex.getInstance().closeFile(uriOf(rel));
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

    /** saved.clw as in (a): opened, a line added and saved, then the call and the use typed. */
    const openSaveEditSaved = () => {
        const firstEdit = files['saved.clw'].replace('Tally ctTally', 'Tally ctTally\r\nSeen  LONG');
        editorHolds('saved.clw', 2, firstEdit);
        saveToDisk('saved.clw', firstEdit);
        editorHolds('saved.clw', 3, edited(firstEdit));
    };

    // Rename is built on the same search: a use it does not find is left with the old name.
    suite('a rename started from another file', () => {
        test('renames the unsaved call in a file saved once and edited again', async () => {
            openSaveEditSaved();
            letTheMemoLapse();
            const doc = TextDocument.create(uriOf('app.clw'), 'clarion', 1, files['app.clw']);
            TokenCache.getInstance().getTokens(doc);
            const edit = await new RenameProvider().provideRename(doc, { line: 4, character: 8 }, 'DoTask');
            const renamed: string[] = [];
            for (const [uri, edits] of Object.entries(edit?.changes ?? {})) {
                for (const e of edits) renamed.push(`${nameOf(uri)}:${e.range.start.line}:${e.range.start.character}`);
            }
            for (const change of edit?.documentChanges ?? []) {
                if (!('textDocument' in change)) continue;
                for (const e of change.edits) renamed.push(`${nameOf(change.textDocument.uri)}:${e.range.start.line}:${e.range.start.character}`);
            }
            assert.ok(renamed.includes('worker.clw:3:0'), `the implementation is renamed: ${renamed.join(', ')}`);
            assert.ok(renamed.includes('saved.clw:8:2'), `the unsaved call is renamed: ${renamed.join(', ')}`);
        });
    });

    // Once the document is closed, the file on disk is what there is to search.
    suite('a file closed without saving', () => {
        test('names typed and thrown away are not listed, and the file is skipped again', async () => {
            editorHolds('steady.clw', 2, edited(files['steady.clw']));
            editorCloses('steady.clw');
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(!found.some(h => h.startsWith('steady.clw:')), `nothing in the closed file: ${found.join(', ')}`);
            const idx = ReferenceCountIndex.getInstance();
            assert.strictEqual(idx.mayContain(uriOf('steady.clw'), 'DoWork'), false, 'the index answers for the disk copy again');
            assert.strictEqual(idx.getCountInFile('DoWork', uriOf('steady.clw')), 0, 'and counts the disk copy');
        });

        test('names deleted and not saved are still on disk, and are listed', async () => {
            editorHolds('busy.clw', 2, idleModule('Busy'));
            editorCloses('busy.clw');
            letTheMemoLapse();
            const procedure = await procedureHits();
            assert.ok(procedure.includes(`busy.clw${CALL}`), `the call on disk: ${procedure.join(', ')}`);
            const member = await memberHits();
            assert.ok(member.includes(`busy.clw${MEMBER_USE}`), `the member use on disk: ${member.join(', ')}`);
        });

        test('while it was still open, the deleted names were not listed', async () => {
            editorHolds('busy.clw', 2, idleModule('Busy'));
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(!found.some(h => h.startsWith('busy.clw:')), `nothing in the edited file: ${found.join(', ')}`);
        });

        // The index's part of a reopen. That the server tells it of the edit after a reopen is
        // pinned under "the server tells the index" below.
        test('closed, opened again and edited: the new unsaved call is found', async () => {
            editorHolds('steady.clw', 5, files['steady.clw'].replace('  RETURN', '  RETURN ! fifth edit'));
            editorCloses('steady.clw');
            editorHolds('steady.clw', 1, files['steady.clw']);
            editorHolds('steady.clw', 2, edited(files['steady.clw']));
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(found.includes(`steady.clw${CALL}`), `found: ${found.join(', ')}`);
        });

        test('saved, edited again, then closed: the saved text is what is searched', async () => {
            const firstEdit = files['saved.clw'].replace('Tally ctTally', 'Tally ctTally\r\nSeen  LONG');
            editorHolds('saved.clw', 2, edited(firstEdit));
            saveToDisk('saved.clw', edited(firstEdit));
            editorHolds('saved.clw', 3, firstEdit);
            editorCloses('saved.clw');
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(found.includes('saved.clw:8:2'), `the saved call: ${found.join(', ')}`);
        });
    });

    // The index asked directly: the way a route that runs no freshness pass first asks it,
    // and the way a reference-count lens does.
    suite('the index asked directly about an open file', () => {
        test('a question about a name the text lacks does not swap in the disk copy', () => {
            openSaveEditSaved();
            letTheMemoLapse();
            const idx = ReferenceCountIndex.getInstance();
            assert.strictEqual(idx.mayContain(uriOf('saved.clw'), 'NoSuchName'), false, 'the text has no such name');
            assert.strictEqual(idx.mayContain(uriOf('saved.clw'), 'DoWork'), true, 'the unsaved call is still known');
            assert.strictEqual(idx.mayContain(uriOf('saved.clw'), 'Bump'), true, 'and the unsaved member use');
        });

        test('the counts are those of the editor\'s text after a freshness pass', async () => {
            openSaveEditSaved();
            letTheMemoLapse();
            const idx = ReferenceCountIndex.getInstance();
            const before = idx.getCount('DoWork');
            await idx.verifyFilesFresh(seedPaths);
            assert.strictEqual(idx.getCountInFile('DoWork', uriOf('saved.clw')), 1, 'one unsaved call in the file');
            assert.strictEqual(idx.getCountInFile('ctTally.Bump', uriOf('saved.clw')), 1, 'one unsaved member use');
            assert.strictEqual(idx.getCount('DoWork'), before, 'the total still counts the unsaved call');
        });

        test('a file rewritten outside the editor while open is searched as the editor holds it', async () => {
            editorHolds('steady.clw', 2, edited(files['steady.clw']));
            saveToDisk('steady.clw', files['steady.clw'].replace('  RETURN', '  RETURN ! touched'));
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(found.includes(`steady.clw${CALL}`), `the editor's text is searched: ${found.join(', ')}`);
        });

        test('a file deleted from disk while open is still answered for from the editor\'s text', () => {
            editorHolds('steady.clw', 2, edited(files['steady.clw']));
            fs.rmSync(path.join(dir, 'steady.clw'));
            letTheMemoLapse();
            const idx = ReferenceCountIndex.getInstance();
            // A look at the disk would fail here, and a failed look answers "may contain".
            assert.strictEqual(idx.mayContain(uriOf('steady.clw'), 'NoSuchName'), false, 'the text has no such name, and the disk is not asked');
            assert.strictEqual(idx.mayContain(uriOf('steady.clw'), 'DoWork'), true, 'the unsaved call is known');
        });

        test('the editor may spell the path otherwise than the project does', async () => {
            // Upper case throughout and the drive's colon encoded, as an editor may send it.
            const spelled = `file:///${path.join(dir, 'saved.clw').replace(/\\/g, '/').toUpperCase().replace(':', '%3A')}`;
            const idx = ReferenceCountIndex.getInstance();
            const firstEdit = files['saved.clw'].replace('Tally ctTally', 'Tally ctTally\r\nSeen  LONG');
            idx.updateFile(spelled, firstEdit);
            saveToDisk('saved.clw', firstEdit);
            idx.updateFile(spelled, edited(firstEdit));
            letTheMemoLapse();
            await idx.verifyFilesFresh(seedPaths);
            assert.strictEqual(idx.mayContain(path.join(dir, 'saved.clw'), 'DoWork'), true, 'asked by the project\'s path: the unsaved call is known');
            assert.strictEqual(idx.mayContain(uriOf('saved.clw'), 'Bump'), true, 'asked by a plain URI: the unsaved member use is known');
        });
    });

    suite('a document and the build of the index', () => {
        /** The cache the build leaves on disk for the next start, as it was written. */
        const persisted = (rel: string): { [name: string]: number } | undefined => {
            const idx = ReferenceCountIndex.getInstance() as unknown as { diskCachePath(list: string[]): string };
            const cache = JSON.parse(fs.readFileSync(idx.diskCachePath(seedPaths), 'utf8')) as { files: { [p: string]: { counts: { [name: string]: number } } } };
            return cache.files[path.join(dir, rel).toLowerCase().replace(/\\/g, '/')]?.counts;
        };

        test('open with unsaved text before the index is built: a search after the build finds the unsaved call', async () => {
            const idx = ReferenceCountIndex.getInstance();
            idx.reset();
            editorHolds('steady.clw', 2, edited(files['steady.clw']));
            await idx.buildInBackground(seedPaths);
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(found.includes(`steady.clw${CALL}`), `found: ${found.join(', ')}`);
            assert.ok(!persisted('steady.clw')?.dowork, 'and what was typed is not in the cache kept for the next start');
        });

        test('edited while the index is being built: the build does not put the disk copy back', async () => {
            const idx = ReferenceCountIndex.getInstance();
            idx.reset();
            // The edit is made from inside the build's own question to the disk about this
            // file: after the file's date has been read, before the build goes on with it. So
            // the build has the date in hand and has not yet stored the file's counts.
            const disk = fs.promises as unknown as { stat: (...args: unknown[]) => Promise<unknown> };
            const realStat = disk.stat;
            let editedDuringBuild = false;
            disk.stat = async (...args: unknown[]) => {
                const answer = await realStat.apply(disk, args);
                if (!editedDuringBuild && /steady\.clw$/i.test(String(args[0]))) {
                    editedDuringBuild = true;
                    assert.strictEqual(idx.isBuilding, true, 'the build is under way');
                    editorHolds('steady.clw', 2, edited(files['steady.clw']));
                }
                return answer;
            };
            try {
                await idx.buildInBackground(seedPaths);
            } finally {
                disk.stat = realStat;
            }
            assert.strictEqual(editedDuringBuild, true, 'the edit was made while the build held the file\'s date');
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(found.includes(`steady.clw${CALL}`), `found: ${found.join(', ')}`);
            assert.ok(!persisted('steady.clw')?.dowork, 'and what was typed is not in the cache kept for the next start');
        });

        test('a rebuild with a document open keeps the editor\'s text, and the cache holds the disk copy\'s names', async () => {
            editorHolds('busy.clw', 2, idleModule('Busy'));
            // The index is not emptied first: a rebuild, as after a change to the solution.
            await ReferenceCountIndex.getInstance().buildInBackground(seedPaths);
            letTheMemoLapse();
            const found = await procedureHits();
            assert.ok(!found.some(h => h.startsWith('busy.clw:')), `the call deleted in the editor is not listed: ${found.join(', ')}`);
            assert.strictEqual(ReferenceCountIndex.getInstance().mayContain(uriOf('busy.clw'), 'DoWork'), false, 'the index answers for the editor\'s text');
            const kept = persisted('busy.clw');
            assert.ok(kept === undefined || kept.dowork === 1, 'the cache has the disk copy\'s count or no entry, never the editor\'s');
        });

        test('closing a file the index was never told is open changes nothing', () => {
            const idx = ReferenceCountIndex.getInstance();
            editorCloses('worker.clw');
            assert.strictEqual(idx.getCountInFile('DoWork', uriOf('worker.clw')), 1, 'its counts are kept');
            // With its date forgotten the index could not say "not here" before the next freshness pass.
            assert.strictEqual(idx.mayContain(uriOf('worker.clw'), 'Bump'), false, 'and so is the date they were read at');
        });
    });

    // The index knows what it is told. server.ts cannot be loaded in a test (it opens the
    // connection as it loads), so its handlers are read as text: each of these pins that an
    // event still reaches the index. What the index does with it is tested above.
    suite('the server tells the index', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'server', 'src', 'server.ts'), 'utf8');
        /**
         * The code of the handler that starts with `opening`, to the line that closes it. Lines
         * that are only a comment are left out: a call that has been commented out is not a call.
         */
        const handler = (opening: string) => {
            const start = src.indexOf(opening);
            assert.ok(start >= 0, `server.ts has ${opening}`);
            const end = src.indexOf('\n});', start);
            assert.ok(end > start, `${opening} is closed`);
            return src.slice(start, end).split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
        };

        test('a call that is commented out is not read as a call', () => {
            const kept = ['    lastProcessedVersions.delete(uri);', '    // lastValidatedVersions.delete(uri);']
                .filter(line => !/^\s*\/\//.test(line)).join('\n');
            assert.match(kept, /lastProcessedVersions\.delete\(uri\)/);
            assert.doesNotMatch(kept, /lastValidatedVersions\.delete\(uri\)/);
            assert.doesNotMatch(handler('documents.onDidClose('), /^\s*\/\//m, 'no comment line is left in a handler\'s text');
        });

        // The manager also raises a change for an open, and that one is dropped as a repeat of
        // text already seen (#359) before it reaches the index: a document opened with unsaved
        // text, as a restored tab is, has to be told to the index from the open itself.
        test('a document that is opened', () => {
            assert.match(handler('documents.onDidOpen('), /ReferenceCountIndex\.getInstance\(\)\.updateFile\(uri, document\.getText\(\)\)/);
        });

        test('a document that is edited', () => {
            assert.match(handler('documents.onDidChangeContent('), /ReferenceCountIndex\.getInstance\(\)\.updateFile\(uri, document\.getText\(\)\)/);
        });

        test('a document that is closed', () => {
            assert.match(handler('documents.onDidClose('), /ReferenceCountIndex\.getInstance\(\)\.closeFile\(uri\)/);
        });

        // A document opened again starts its versions over. The change handler drops a version
        // no higher than the last it handled for that URI, so the last one handled has to be
        // forgotten at the close: otherwise the edits after a reopen never reach the index,
        // nor anything else the handler does.
        test('a close forgets the last version handled, so the edits after a reopen are not dropped', () => {
            assert.match(handler('documents.onDidClose('), /lastProcessedVersions\.delete\(uri\)/);
        });

        // The same cause, in the check that validates a document: it is skipped for a version
        // already validated for that URI. A document closed and opened again at the version it
        // was last validated at (opened, never edited, closed: version 1 both times) would be
        // skipped, and its diagnostics were thrown away when it closed.
        test('a close forgets the last version validated, so a document opened again is validated', () => {
            assert.match(handler('documents.onDidClose('), /lastValidatedVersions\.delete\(uri\)/);
        });

        // The lens resolve awaits between reading the document and telling the index its text.
        // A document closed in between must not be marked open: nothing would ever close it.
        test('the lens resolve tells the index only of a document that is still open', () => {
            const resolve = handler('connection.onCodeLensResolve(');
            assert.doesNotMatch(resolve, /refIndex\.updateFile\(data\.uri, document\.getText\(\)\)/, 'not the document read before the awaits');
            assert.match(resolve, /const (\w+) = documents\.get\(data\.uri\);\s*if \(\1\) \{\s*refIndex\.updateFile\(data\.uri, \1\.getText\(\)\);/,
                'the document is asked for again, and the index told in the same breath');
        });
    });
});

/**
 * #938 — a search for a procedure a DLL exports gathers the projects that use the DLL, and
 * asks the index about each of their files while it gathers: before any freshness pass. A
 * question about a name the open file lacks made the index stat the file, find a date it had
 * not recorded, and read the disk copy over the editor's text.
 */
suite('The name index answers for an open file\'s unsaved text: a DLL\'s users (#938)', () => {
    let root: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    const realNow = Date.now;

    const LIBRARY_MAIN = [
        '  PROGRAM',                                  // 0
        '  MAP',                                      // 1
        "    MODULE('parts_toollib.clw')",            // 2
        'Fetch       PROCEDURE(LONG pMode)',          // 3
        'Spare       PROCEDURE()',                    // 4
        '    END',                                    // 5
        '  END',                                      // 6
        '  CODE',                                     // 7
        '  RETURN',                                   // 8
    ].join('\r\n');
    const LIBRARY_MEMBER = [
        "  MEMBER('toollib.clw')",                    // 0
        '  MAP',                                      // 1
        '  END',                                      // 2
        'Fetch  PROCEDURE(LONG pMode)',               // 3
        '  CODE',                                     // 4
        '  RETURN',                                   // 5
        'Spare  PROCEDURE()',                         // 6
        '  CODE',                                     // 7
        '  RETURN',                                   // 8
    ].join('\r\n');
    const LIBRARY_EXP = [
        "  LIBRARY 'TOOLLIB' GUI",
        '',
        '  EXPORTS',
        '    FETCH@FRl',
        '    SPARE@F',
        '',
    ].join('\r\n');
    /** The user of the DLL on disk: it declares and calls nothing of the library's. */
    const USER_ON_DISK = [
        '  PROGRAM',                                  // 0
        '  MAP',                                      // 1
        '  END',                                      // 2
        '  CODE',                                     // 3
        '  RETURN',                                   // 4
    ].join('\r\n');
    /** The same program as the editor holds it: the DLL's procedure declared and called. */
    const USER_EDITED = [
        '  PROGRAM',                                  // 0
        '  MAP',                                      // 1
        "    MODULE('TOOLLIB.DLL')",                  // 2
        'Fetch     PROCEDURE(LONG pMode),DLL',        // 3
        '    END',                                    // 4
        '  END',                                      // 5
        '  CODE',                                     // 6
        '  Fetch(2)',                                 // 7
        '  RETURN',                                   // 8
    ].join('\r\n');

    const uriOf = (fsPath: string) => `file:///${fsPath.replace(/\\/g, '/')}`;
    let userPath: string;
    let memberPath: string;

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        TokenCache.getInstance().clearAllTokens();
        ExpExportIndex.getInstance().reset();
        FileRelationshipGraph.getInstance().reset();

        root = fs.mkdtempSync(path.join(os.tmpdir(), 'nameidx-unsaved-dll-'));
        const userDir = path.join(root, 'Desk');
        const libDir = path.join(root, 'ToolLib');
        for (const d of [userDir, libDir]) {
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n*.exp = .\r\n');
        }
        userPath = path.join(userDir, 'desk.clw');
        memberPath = path.join(libDir, 'parts_toollib.clw');
        fs.writeFileSync(userPath, USER_ON_DISK);
        fs.writeFileSync(path.join(libDir, 'toollib.clw'), LIBRARY_MAIN);
        fs.writeFileSync(memberPath, LIBRARY_MEMBER);
        fs.writeFileSync(path.join(libDir, 'ToolLib.exp'), LIBRARY_EXP);

        const user = new ClarionProjectServer('Desk', 'app', userDir, '{DESK-938}');
        user.sourceFiles.push(new ClarionSourcerFileServer('desk.clw', 'desk.clw', user));
        user.projectReferences.push({ name: 'ToolLib', project: 'ToolLib.cwproj' });
        const library = new ClarionProjectServer('ToolLib', 'app', libDir, '{TOOLLIB-938}');
        library.sourceFiles.push(new ClarionSourcerFileServer('toollib.clw', 'toollib.clw', library));
        library.sourceFiles.push(new ClarionSourcerFileServer('parts_toollib.clw', 'parts_toollib.clw', library));

        const projects = [user, library];
        const findProjectForFile = (fp: string) => {
            const norm = path.normalize(fp).toLowerCase();
            const byPath = projects.find(p => norm.startsWith(path.normalize(p.path).toLowerCase() + path.sep));
            if (byPath) return byPath;
            const base = path.basename(norm);
            return projects.find(p => p.sourceFiles.some(sf => sf.name.toLowerCase() === base));
        };
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = {
            solution: { projects },
            findProjectForFile,
            getProjectPathForFile: (fp: string) => findProjectForFile(fp)?.path ?? path.dirname(fp),
        } as unknown as SolutionManager;

        ReferenceCountIndex.getInstance().reset();
        await ReferenceCountIndex.getInstance().buildInBackground([userPath, path.join(libDir, 'toollib.clw'), memberPath]);
    });

    teardown(() => {
        Date.now = realNow;
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        serverSettings.redirectionFile = savedRed;
        serverSettings.libsrcPaths = savedLibsrc;
        ExpExportIndex.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        FileRelationshipGraph.getInstance().reset();
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    const editorHolds = (version: number, text: string) => {
        const doc = TextDocument.create(uriOf(userPath), 'clarion', version, text);
        TokenCache.getInstance().clearTokens(doc.uri);
        TokenCache.getInstance().getTokens(doc);
        ReferenceCountIndex.getInstance().updateFile(doc.uri, text);
    };

    /** Find All References from the library's implementation of the procedure on `line`. */
    const hits = async (line: number): Promise<string[]> => {
        const doc = TextDocument.create(uriOf(memberPath), 'clarion', 1, LIBRARY_MEMBER);
        const locs = await new ReferencesProvider().provideReferences(doc, { line, character: 1 }, { includeDeclaration: true });
        return (locs ?? []).map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`).sort();
    };

    test('the fixture: an unsaved declaration and call in a file not saved since the build are found', async () => {
        editorHolds(2, USER_EDITED);
        Date.now = () => realNow() + 6_000;
        const found = await hits(3);
        assert.ok(found.includes('desk.clw:3') && found.includes('desk.clw:7'), `found: ${found.join(', ')}`);
    });

    test('after a search for another exported name, the unsaved declaration and call are still found', async () => {
        // Opened, a line added and saved, then the declaration and the call typed.
        const firstEdit = `${USER_ON_DISK}\r\n! a note`;
        editorHolds(2, firstEdit);
        fs.writeFileSync(userPath, firstEdit);
        const later = new Date(realNow() + 60_000);
        fs.utimesSync(userPath, later, later);
        editorHolds(3, USER_EDITED);
        Date.now = () => realNow() + 6_000;

        // The other procedure: the open file has no such name, so the index is asked about a
        // name with a count of zero before any freshness pass has run.
        await hits(6);
        const found = await hits(3);
        assert.ok(found.includes('desk.clw:3') && found.includes('desk.clw:7'), `found: ${found.join(', ')}`);
    });
});
