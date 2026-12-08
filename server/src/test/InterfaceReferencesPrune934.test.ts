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
 * #934 — Find All References on an interface method, or on an IMPLEMENTS name, read the
 * tokens of every project file. The other routes first ask the name index which files can
 * hold the name (#315); these two did not, so a search that can match in a handful of files
 * tokenized the whole solution.
 *
 * The fixture is on disk and only the cursor's file is open, so a file's tokens are read
 * through the closed-file cache: the test watches which files are asked for. The result
 * lists are the ones the unpruned search returns, and must not change.
 *
 * #939 — a file that holds the interface name and not the method name is not tokenized, but
 * its text is read for the references to the interface it declares. That read is watched too.
 */
suite('Interface references ask the name index before reading a file (#934)', () => {
    let dir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    let seedPaths: string[] = [];
    let tokenized: Set<string>;
    let textRead: Set<string>;
    let freshnessPasses: number;
    let restoreSpies: () => void = () => { /* set in setup */ };

    const files: { [rel: string]: string } = {
        'app.clw': [
            '  PROGRAM',                                  // 0
            '  MAP',                                      // 1
            "    MODULE('caller.clw')",                   // 2
            '      UseShape PROCEDURE()',                 // 3
            '    END',                                    // 4
            "    MODULE('holder.clw')",                   // 5
            '      HoldShape PROCEDURE()',                // 6
            '    END',                                    // 7
            "    MODULE('plain.clw')",                    // 8
            '      PlainWork PROCEDURE()',                // 9
            '    END',                                    // 10
            '  END',                                      // 11
            '  CODE',                                     // 12
            '  UseShape()',                               // 13
        ].join('\r\n'),
        'iShape.inc': [
            'IShape  INTERFACE',                          // 0
            'Area      PROCEDURE(),LONG',                 // 1
            '        END',                                // 2
        ].join('\r\n'),
        'ctBox.inc': [
            "  INCLUDE('iShape.inc'),ONCE",                                              // 0
            "ctBox   CLASS,IMPLEMENTS(IShape),TYPE,MODULE('ctBox.clw'),LINK('ctBox.clw')", // 1
            'Side      LONG',                                                           // 2
            '        END',                                                              // 3
        ].join('\r\n'),
        'ctBox.clw': [
            '  MEMBER()',                                 // 0
            "  INCLUDE('ctBox.inc'),ONCE",                // 1
            '  MAP',                                      // 2
            '  END',                                      // 3
            'ctBox.IShape.Area PROCEDURE()',              // 4
            '  CODE',                                     // 5
            '  RETURN SELF.Side * SELF.Side',             // 6
        ].join('\r\n'),
        // Declares the reference and calls through it: both names.
        'caller.clw': [
            "  MEMBER('app.clw')",                        // 0
            "  INCLUDE('ctBox.inc'),ONCE",                // 1
            '  MAP',                                      // 2
            '  END',                                      // 3
            'UseShape PROCEDURE()',                       // 4
            'Shp   &IShape',                              // 5
            'N     LONG',                                 // 6
            '  CODE',                                     // 7
            '  N = Shp.Area()',                           // 8
        ].join('\r\n'),
        // The interface's name and not the method's: nothing here can be a reference to the method.
        'holder.clw': [
            "  MEMBER('app.clw')",                        // 0
            "  INCLUDE('iShape.inc'),ONCE",               // 1
            '  MAP',                                      // 2
            '  END',                                      // 3
            'HoldShape PROCEDURE()',                      // 4
            'Kept  &IShape',                              // 5
            '  CODE',                                     // 6
            '  RETURN',                                   // 7
        ].join('\r\n'),
        // Neither name.
        'plain.clw': [
            "  MEMBER('app.clw')",                        // 0
            '  MAP',                                      // 1
            '  END',                                      // 2
            'PlainWork PROCEDURE()',                      // 3
            'Total LONG',                                 // 4
            '  CODE',                                     // 5
            '  Total += 1',                               // 6
        ].join('\r\n'),
        // A class that, on disk, has nothing to do with the interface.
        'ctBall.inc': [
            'ctBall  CLASS,TYPE',                         // 0
            'Radius    LONG',                             // 1
            '        END',                                // 2
        ].join('\r\n'),
        // The method's name and not the interface's: a file the search reads and finds nothing
        // in, since a method of that name in another interface is another method (#939).
        'iSolid.inc': [
            'ISolid  INTERFACE',                          // 0
            'Area      PROCEDURE(),LONG',                 // 1
            '        END',                                // 2
        ].join('\r\n'),
    };

    const uriOf = (rel: string) => `file:///${path.join(dir, rel).replace(/\\/g, '/')}`;
    const nameOf = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs934-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-934}');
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
        ReferenceCountIndex.getInstance().reset();
        await ReferenceCountIndex.getInstance().buildInBackground(seedPaths);
        StructureDeclarationIndexer.getInstance().clearCache();
        await StructureDeclarationIndexer.getInstance().buildIndex(dir);
        tc.clearAllTokens();

        // Watch, without changing, which files have their tokens read and how often the
        // candidates' dates are checked.
        tokenized = new Set<string>();
        freshnessPasses = 0;
        const idx = ReferenceCountIndex.getInstance();
        const realTokens = tc.getTokensForClosedFile;
        const realVerify = idx.verifyFilesFresh;
        tc.getTokensForClosedFile = function (this: TokenCache, uri: string) {
            tokenized.add(nameOf(uri));
            return realTokens.call(this, uri);
        };
        idx.verifyFilesFresh = function (this: ReferenceCountIndex, list: string[]) {
            freshnessPasses++;
            return realVerify.call(this, list);
        };
        textRead = new Set<string>();
        const proto = ReferencesProvider.prototype as unknown as { readFileTextForUri(uri: string): string | null };
        const realText = proto.readFileTextForUri;
        proto.readFileTextForUri = function (uri: string) {
            textRead.add(nameOf(uri));
            return realText.call(this, uri);
        };
        restoreSpies = () => {
            proto.readFileTextForUri = realText;
            tc.getTokensForClosedFile = realTokens;
            idx.verifyFilesFresh = realVerify;
        };
    });

    teardown(() => {
        restoreSpies();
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

    /**
     * Find All References with only the cursor's file open; every other file is read from disk.
     * `buffer` is the editor's text when it differs from the file: an edit not yet saved.
     */
    const hits = async (rel: string, line: number, character: number, buffer?: string): Promise<string[]> => {
        const doc = TextDocument.create(uriOf(rel), 'clarion', 1, buffer ?? fs.readFileSync(path.join(dir, rel), 'utf8'));
        TokenCache.getInstance().getTokens(doc);
        tokenized.clear();
        textRead.clear();
        freshnessPasses = 0;
        const locs = await new ReferencesProvider().provideReferences(doc, { line, character }, { includeDeclaration: true });
        return (locs ?? []).map(l => `${nameOf(l.uri)}:${l.range.start.line}:${l.range.start.character}`).sort();
    };

    // The declaration, the implementation and the call through a reference.
    const METHOD_HITS = ['caller.clw:8:10', 'ctbox.clw:4:13', 'ishape.inc:1:0'];
    // The interface's own line and the class that implements it.
    const IMPLEMENTS_HITS = ['ctbox.inc:1:25', 'ishape.inc:0:0'];

    suite('an interface method', () => {
        test('from its declaration: every reference, and no file lacking the method name is read', async () => {
            assert.deepStrictEqual(await hits('iShape.inc', 1, 2), METHOD_HITS);
            assert.ok(!tokenized.has('plain.clw'), 'a file holding neither name is not read');
            assert.ok(!tokenized.has('holder.clw'), 'a file holding only the interface name is not tokenized');
            assert.ok(!tokenized.has('ctbox.inc'), 'nor is the implementing class when it does not name the method');
            assert.ok(tokenized.has('isolid.inc'), 'a file holding the method name is still read');
            assert.deepStrictEqual([...textRead].sort(), ['ctbox.inc', 'holder.clw'],
                'the text of the files holding the interface name without the method name is read, and of no other');
            assert.ok(!textRead.has('plain.clw') && !tokenized.has('plain.clw'), 'a file holding neither name is not read in any way');
            assert.strictEqual(freshnessPasses, 1, 'the candidates are checked for freshness once');
        });

        test('from an implementation: the same references, the same files left alone', async () => {
            assert.deepStrictEqual(await hits('ctBox.clw', 4, 14), METHOD_HITS);
            assert.ok(!tokenized.has('plain.clw'), 'a file holding neither name is not read');
            assert.ok(!tokenized.has('holder.clw'), 'a file holding only the interface name is not tokenized');
        });

        test('a file rewritten since the index was built is not skipped on the old answer', async () => {
            const p = path.join(dir, 'plain.clw');
            fs.writeFileSync(p, files['plain.clw']
                .replace('Total LONG', 'Total LONG\r\nShp2  &IShape')
                .replace('Total += 1', 'Total = Shp2.Area()'));
            const later = new Date(Date.now() + 60_000);
            fs.utimesSync(p, later, later);
            const found = await hits('iShape.inc', 1, 2);
            assert.ok(found.some(h => h.startsWith('plain.clw:')), `the new call is found: ${found.join(', ')}`);
        });

        test('with no index built, every file is read and the references are the same', async () => {
            ReferenceCountIndex.getInstance().reset();
            assert.deepStrictEqual(await hits('iShape.inc', 1, 2), METHOD_HITS);
            assert.ok(tokenized.has('plain.clw'), 'nothing is skipped without an index');
            assert.deepStrictEqual([...textRead], [], 'and no file is read for its text alone');
        });

        // The index answers for the file on disk. The cursor's file is searched as the editor
        // holds it, so what the index says about it must not decide whether it is read.
        test('names typed into the cursor\'s file and not yet saved are found', async () => {
            const unsaved = [
                "  MEMBER('app.clw')",                    // 0
                '  MAP',                                  // 1
                '  END',                                  // 2
                'PlainWork PROCEDURE()',                  // 3
                'Total LONG',                             // 4
                'Shp2  &IShape',                          // 5
                '  CODE',                                 // 6
                '  Total = Shp2.Area()',                  // 7
                'ctCube.IShape.Area PROCEDURE()',         // 8
                '  CODE',                                 // 9
                '  RETURN 0',                             // 10
            ].join('\r\n');
            const found = await hits('plain.clw', 8, 15, unsaved);
            assert.ok(found.includes('plain.clw:8:14'), `the unsaved implementation under the cursor: ${found.join(', ')}`);
            assert.ok(found.includes('plain.clw:7:15'), `the unsaved call through a reference: ${found.join(', ')}`);
            for (const hit of METHOD_HITS) assert.ok(found.includes(hit), `${hit} is still found: ${found.join(', ')}`);
        });

        test('a name spelled in another case finds the same references and skips the same files', async () => {
            const shouted = files['ctBox.clw'].replace('ctBox.IShape.Area PROCEDURE()', 'CTBOX.ISHAPE.AREA PROCEDURE()');
            assert.deepStrictEqual(await hits('ctBox.clw', 4, 14, shouted), METHOD_HITS);
            assert.ok(!tokenized.has('plain.clw'), 'a file holding neither name is not read');
            assert.ok(!tokenized.has('holder.clw'), 'a file holding only the interface name is not tokenized');
            assert.ok(tokenized.has('caller.clw'), 'the caller, which spells both names in mixed case, is read');
        });

        test('a file the index does not know is read', async () => {
            const idx = ReferenceCountIndex.getInstance();
            idx.reset();
            await idx.buildInBackground(seedPaths.filter(p => !/plain\.clw$/i.test(p)));
            assert.deepStrictEqual(await hits('iShape.inc', 1, 2), METHOD_HITS);
            assert.ok(tokenized.has('plain.clw'), 'an unindexed file is never skipped');
        });
    });

    suite('an IMPLEMENTS name', () => {
        test('every reference, and no file lacking the interface name is read', async () => {
            assert.deepStrictEqual(await hits('ctBox.inc', 1, 27), IMPLEMENTS_HITS);
            assert.ok(!tokenized.has('plain.clw'), 'a file holding neither name is not read');
            assert.ok(!tokenized.has('isolid.inc'), 'a file holding only the method name is not read');
            assert.ok(tokenized.has('holder.clw'), 'a file holding the interface name is still read');
            assert.strictEqual(freshnessPasses, 1, 'the candidates are checked for freshness once');
        });

        test('an IMPLEMENTS typed into the cursor\'s file and not yet saved is found', async () => {
            const unsaved = files['ctBall.inc'].replace('ctBall  CLASS,TYPE', 'ctBall  CLASS,IMPLEMENTS(IShape),TYPE');
            assert.deepStrictEqual(await hits('ctBall.inc', 0, 27, unsaved), ['ctball.inc:0:25', ...IMPLEMENTS_HITS]);
        });

        test('from the interface\'s own line: the same references', async () => {
            assert.deepStrictEqual(await hits('iShape.inc', 0, 2), IMPLEMENTS_HITS);
            assert.ok(!tokenized.has('plain.clw'), 'a file holding neither name is not read');
        });

        test('with no index built, every file is read and the references are the same', async () => {
            ReferenceCountIndex.getInstance().reset();
            assert.deepStrictEqual(await hits('ctBox.inc', 1, 27), IMPLEMENTS_HITS);
            assert.ok(tokenized.has('plain.clw'), 'nothing is skipped without an index');
        });
    });
});
