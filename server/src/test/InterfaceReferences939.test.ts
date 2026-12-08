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
import { DottedAccessResolver } from '../services/DottedAccessResolver';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';

/**
 * #939 — Find All References on a method of an INTERFACE, and on an IMPLEMENTS name.
 *
 *  1. The method search listed a method of the same name declared in any other interface: the
 *     owner of a declaration was not looked at.
 *  2. A call through a reference declared in another file (`SELF.Member.Method`, the member
 *     declared `&Interface` in the class's .inc; a global reference used in a MEMBER module) was
 *     not found: the names of the references were collected file by file.
 *  3. The IMPLEMENTS search read the project's own files only, so a class declared in an .inc
 *     that is reached through the redirection file was not found.
 *
 * As in a real project, only the .clw files are project items here (and one .inc, listed on
 * purpose); every other .inc is found beside the sources or in the `incs` folder the
 * redirection file names. Only the cursor's file is open.
 */
suite('Interface references: owner, references declared elsewhere, include directories (#939)', () => {
    let dir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    let resolvedIn: string[];
    let textRead: string[];
    let restoreSpies: () => void = () => { /* set in setup */ };

    const files: { [rel: string]: string } = {
        'app.clw': [
            '  PROGRAM',
            "  INCLUDE('iGauge.inc'),ONCE",
            '  MAP',
            "    MODULE('worker.clw')",
            '      DoWork PROCEDURE()',
            '    END',
            "    MODULE('twoprocs.clw')",
            '      FirstUse PROCEDURE()',
            '      SecondUse PROCEDURE()',
            '    END',
            "    MODULE('stray.clw')",
            '      StrayOne PROCEDURE()',
            '      StrayTwo PROCEDURE()',
            '    END',
            "    MODULE('idle.clw')",
            '      IdleWork PROCEDURE()',
            '    END',
            "    MODULE('deep.clw')",
            '      DeepUse PROCEDURE()',
            '    END',
            '  END',
            'GloGauge  &IGauge',
            '  CODE',
            '  DoWork()',
        ].join('\r\n'),
        // The interface, and one derived from it.
        'iGauge.inc': [
            'IGauge  INTERFACE',
            'Read      PROCEDURE(),LONG',
            '        END',
            'IDeepGauge INTERFACE(IGauge)',
            'Depth     PROCEDURE(),LONG',
            '        END',
        ].join('\r\n'),
        // Nothing to do with IGauge, and a method of the same name.
        'iMeter.inc': [
            'IMeter  INTERFACE',
            'Read      PROCEDURE(),LONG',
            '        END',
        ].join('\r\n'),
        'ctTank.inc': [
            "  INCLUDE('iGauge.inc'),ONCE",
            "ctTank  CLASS,IMPLEMENTS(IGauge),TYPE,MODULE('ctTank.clw'),LINK('ctTank.clw')",
            'Level     LONG',
            'Check     PROCEDURE(),LONG',
            '        END',
        ].join('\r\n'),
        'ctTank.clw': [
            '  MEMBER()',
            "  INCLUDE('ctTank.inc'),ONCE",
            '  MAP',
            '  END',
            'ctTank.IGauge.Read PROCEDURE()',
            '  CODE',
            '  RETURN SELF.Level',
            'ctTank.Check PROCEDURE()',
            '  CODE',
            '  RETURN SELF.IGauge.Read()',
        ].join('\r\n'),
        // Implements the derived interface: Read is owed under the derived interface's name.
        'ctWell.inc': [
            "  INCLUDE('iGauge.inc'),ONCE",
            "ctWell  CLASS,IMPLEMENTS(IDeepGauge),TYPE,MODULE('ctWell.clw'),LINK('ctWell.clw')",
            'Level     LONG',
            '        END',
        ].join('\r\n'),
        'ctWell.clw': [
            '  MEMBER()',
            "  INCLUDE('ctWell.inc'),ONCE",
            '  MAP',
            '  END',
            'ctWell.IDeepGauge.Read PROCEDURE()',
            '  CODE',
            '  RETURN SELF.Level',
            'ctWell.IDeepGauge.Depth PROCEDURE()',
            '  CODE',
            '  RETURN SELF.Level',
        ].join('\r\n'),
        // The members are declared here; the calls through them are in ctPanel.clw, which
        // names neither interface.
        'ctPanel.inc': [
            "  INCLUDE('iGauge.inc'),ONCE",
            "  INCLUDE('iMeter.inc'),ONCE",
            "ctPanel CLASS,TYPE,MODULE('ctPanel.clw'),LINK('ctPanel.clw')",
            'Gauge     &IGauge',
            'Meter     &IMeter',
            'Show      PROCEDURE()',
            '        END',
        ].join('\r\n'),
        'ctPanel.clw': [
            '  MEMBER()',
            "  INCLUDE('ctPanel.inc'),ONCE",
            '  MAP',
            '  END',
            'ctPanel.Show PROCEDURE()',
            'N     LONG',
            '  CODE',
            '  N = SELF.Gauge.Read()',
            '  N = SELF.Meter.Read()',
        ].join('\r\n'),
        // A member with the same NAME as ctPanel's, of the other interface.
        'ctBoard.inc': [
            "  INCLUDE('iMeter.inc'),ONCE",
            "ctBoard CLASS,TYPE,MODULE('ctBoard.clw'),LINK('ctBoard.clw')",
            'Gauge     &IMeter',
            'Show      PROCEDURE()',
            '        END',
        ].join('\r\n'),
        'ctBoard.clw': [
            '  MEMBER()',
            "  INCLUDE('ctBoard.inc'),ONCE",
            '  MAP',
            '  END',
            'ctBoard.Show PROCEDURE()',
            'N     LONG',
            '  CODE',
            '  N = SELF.Gauge.Read()',
        ].join('\r\n'),
        // The class, its member and the call in one file.
        'local.clw': [
            "  MEMBER('app.clw')",
            '  MAP',
            '  END',
            'ctLocal CLASS,TYPE',
            'Dial      &IGauge',
            'Peek      PROCEDURE(),LONG',
            '        END',
            'ctLocal.Peek PROCEDURE()',
            '  CODE',
            '  RETURN SELF.Dial.Read()',
        ].join('\r\n'),
        // A call through the global reference app.clw declares; the interface is not named here.
        'worker.clw': [
            "  MEMBER('app.clw')",
            '  MAP',
            '  END',
            'DoWork PROCEDURE()',
            'N     LONG',
            '  CODE',
            '  N = GloGauge.Read()',
        ].join('\r\n'),
        // One name, two procedures, two interfaces.
        'twoprocs.clw': [
            "  MEMBER('app.clw')",
            "  INCLUDE('iMeter.inc'),ONCE",
            '  MAP',
            '  END',
            'FirstUse PROCEDURE()',
            'Shp   &IGauge',
            'N     LONG',
            '  CODE',
            '  N = Shp.Read()      ! first',
            'SecondUse PROCEDURE()',
            'Shp   &IMeter',
            'N     LONG',
            '  CODE',
            '  N = Shp.Read()      ! second',
        ].join('\r\n'),
        // The reference is declared in one procedure and written in another, where nothing
        // declares it: a receiver that names no type there.
        'stray.clw': [
            "  MEMBER('app.clw')",
            '  MAP',
            '  END',
            'StrayOne PROCEDURE()',
            'Tmp   &IGauge',
            '  CODE',
            '  RETURN',
            'StrayTwo PROCEDURE()',
            'N     LONG',
            '  CODE',
            '  N = Tmp.Read()',
        ].join('\r\n'),
        // The method's name, behind a receiver that is no reference to the interface.
        'ctReader.inc': [
            "ctReader CLASS,TYPE,MODULE('ctReader.clw'),LINK('ctReader.clw')",
            'Read      PROCEDURE(),LONG',
            '        END',
        ].join('\r\n'),
        'idle.clw': [
            "  MEMBER('app.clw')",
            "  INCLUDE('ctReader.inc'),ONCE",
            '  MAP',
            '  END',
            'IdleWork PROCEDURE()',
            'Rdr   &ctReader',
            'N     LONG',
            '  CODE',
            '  N = Rdr.Read()',
        ].join('\r\n'),
        // A reference to the DERIVED interface, and a call of the method its parent declares.
        'deep.clw': [
            "  MEMBER('app.clw')",
            '  MAP',
            '  END',
            'DeepUse PROCEDURE()',
            'Kid   &IDeepGauge',
            'N     LONG',
            '  CODE',
            '  N = Kid.Read()',
        ].join('\r\n'),
        // The member is declared by the base class; the call is in a class derived from it.
        'ctBase.inc': [
            "  INCLUDE('iGauge.inc'),ONCE",
            "ctBase  CLASS,TYPE,MODULE('ctBase.clw'),LINK('ctBase.clw')",
            'Probe     &IGauge',
            '        END',
        ].join('\r\n'),
        'ctDerived.inc': [
            "  INCLUDE('ctBase.inc'),ONCE",
            "ctDerived CLASS(ctBase),TYPE,MODULE('ctDerived.clw'),LINK('ctDerived.clw')",
            'Sample    PROCEDURE(),LONG',
            '        END',
        ].join('\r\n'),
        'ctDerived.clw': [
            '  MEMBER()',
            "  INCLUDE('ctDerived.inc'),ONCE",
            '  MAP',
            '  END',
            'ctDerived.Sample PROCEDURE()',
            '  CODE',
            '  RETURN SELF.Probe.Read()',
        ].join('\r\n'),
        // Interfaces that name each other as parent, and one that names itself. Not valid
        // source; a search must still end.
        'iLoop.inc': [
            'ILoopA  INTERFACE(ILoopB)',
            'Spin      PROCEDURE()',
            '        END',
            'ILoopB  INTERFACE(ILoopA)',
            'Turn      PROCEDURE()',
            '        END',
            'ISelf   INTERFACE(ISelf)',
            'Hum       PROCEDURE()',
            '        END',
        ].join('\r\n'),
        // An interface whose name holds a colon: the name index cannot say which files lack it.
        'hwProbe.inc': [
            'Hw:IProbe INTERFACE',
            'Poll      PROCEDURE(),LONG',
            '        END',
        ].join('\r\n'),
        // Not a project item and not beside the sources: only the redirection file leads here.
        'incs/ctSpare.inc': [
            "  INCLUDE('iGauge.inc'),ONCE",
            "ctSpare CLASS,IMPLEMENTS(IGauge),TYPE,MODULE('ctSpare.clw'),LINK('ctSpare.clw')",
            'Level     LONG',
            '        END',
        ].join('\r\n'),
    };

    /** The project's items: the sources, and iMeter.inc so that its interface is in the search. */
    const isProjectItem = (rel: string) => /\.clw$/i.test(rel) || rel === 'iMeter.inc';

    const uriOf = (rel: string) => `file:///${path.join(dir, rel).replace(/\\/g, '/')}`;
    const nameOf = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();

    /** `file:line:character` of `word` on the line of `rel` that holds `lineHas`. */
    const at = (rel: string, lineHas: string, word: string): string => {
        const lines = files[rel].split('\r\n');
        const line = lines.findIndex(l => l.includes(lineHas));
        assert.ok(line >= 0, `fixture: no line with "${lineHas}" in ${rel}`);
        const character = lines[line].lastIndexOf(word);
        assert.ok(character >= 0, `fixture: no "${word}" on that line of ${rel}`);
        return `${path.basename(rel).toLowerCase()}:${line}:${character}`;
    };

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs939-'));
        fs.mkdirSync(path.join(dir, 'incs'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .;incs\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-939}');
        const seedPaths: string[] = [];
        for (const [rel, content] of Object.entries(files)) {
            const p = path.join(dir, rel);
            fs.writeFileSync(p, content);
            if (isProjectItem(rel)) project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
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

        // Watch, without changing, the files a receiver is resolved in.
        resolvedIn = [];
        const realResolve = DottedAccessResolver.prototype.resolve;
        DottedAccessResolver.prototype.resolve = function (this: DottedAccessResolver, ...args: Parameters<typeof realResolve>) {
            resolvedIn.push(nameOf(args[2].uri));
            return realResolve.apply(this, args);
        };
        // And the files whose text the search reads without tokenizing them.
        textRead = [];
        const proto = ReferencesProvider.prototype as unknown as { readFileTextForUri(uri: string): string | null };
        const realText = proto.readFileTextForUri;
        proto.readFileTextForUri = function (uri: string) {
            textRead.push(nameOf(uri));
            return realText.call(this, uri);
        };
        restoreSpies = () => {
            DottedAccessResolver.prototype.resolve = realResolve;
            proto.readFileTextForUri = realText;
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

    /** Find All References with the cursor on `word` of the line of `rel` that holds `lineHas`. */
    const hits = async (rel: string, lineHas: string, word: string): Promise<string[]> => {
        const [, line, character] = at(rel, lineHas, word).split(':').map(Number);
        const doc = TextDocument.create(uriOf(rel), 'clarion', 1, files[rel]);
        TokenCache.getInstance().getTokens(doc);
        resolvedIn = [];
        textRead = [];
        const locs = await new ReferencesProvider().provideReferences(doc, { line, character: character + 1 }, { includeDeclaration: true });
        return (locs ?? []).map(l => `${nameOf(l.uri)}:${l.range.start.line}:${l.range.start.character}`).sort();
    };

    /** From the method's declaration in the interface. */
    const fromDeclaration = () => hits('iGauge.inc', 'Read      PROCEDURE', 'Read');
    const listed = (found: string[], hit: string, what: string) =>
        assert.ok(found.includes(hit), `${what} (${hit}) is listed: ${found.join(', ')}`);
    const notListed = (found: string[], hit: string, what: string) =>
        assert.ok(!found.includes(hit), `${what} (${hit}) is not listed: ${found.join(', ')}`);

    suite('1. the owner of a declaration', () => {
        test('a same-named method of an unrelated interface is not listed', async () => {
            const found = await fromDeclaration();
            listed(found, at('iGauge.inc', 'Read      PROCEDURE', 'Read'), 'the declaration');
            listed(found, at('ctTank.clw', 'ctTank.IGauge.Read', 'Read'), 'the implementation');
            notListed(found, at('iMeter.inc', 'Read      PROCEDURE', 'Read'), "the other interface's method");
        });

        test('interfaces that name each other as parent: the search ends, with the declaration', async () => {
            assert.deepStrictEqual(await hits('iLoop.inc', 'Spin      PROCEDURE', 'Spin'), [at('iLoop.inc', 'Spin      PROCEDURE', 'Spin')]);
        });

        test('an interface that names itself as parent: the search ends, with the declaration', async () => {
            assert.deepStrictEqual(await hits('iLoop.inc', 'Hum       PROCEDURE', 'Hum'), [at('iLoop.inc', 'Hum       PROCEDURE', 'Hum')]);
        });

        test('from an implementation under a derived interface: the parent declares it, and is listed', async () => {
            const found = await hits('ctWell.clw', 'ctWell.IDeepGauge.Read', 'Read');
            listed(found, at('iGauge.inc', 'Read      PROCEDURE', 'Read'), "the parent interface's declaration");
            listed(found, at('ctWell.clw', 'ctWell.IDeepGauge.Read', 'Read'), 'the implementation under the cursor');
            notListed(found, at('iMeter.inc', 'Read      PROCEDURE', 'Read'), "the other interface's method");
        });
    });

    suite('2. a call through a reference', () => {
        test('a class member declared in the .inc, called as SELF.Member.Method in the .clw', async () => {
            const found = await fromDeclaration();
            listed(found, at('ctPanel.clw', 'SELF.Gauge.Read', 'Read'), 'the call through the member');
            notListed(found, at('ctPanel.clw', 'SELF.Meter.Read', 'Read'), "a call through the other interface's member");
        });

        test('a member of that name in another class, declared with another interface, is not listed', async () => {
            notListed(await fromDeclaration(), at('ctBoard.clw', 'SELF.Gauge.Read', 'Read'), "the other class's call");
        });

        test('a class member declared and called in one file', async () => {
            listed(await fromDeclaration(), at('local.clw', 'SELF.Dial.Read', 'Read'), 'the call through the member');
        });

        test('a global reference declared in the PROGRAM, called in a MEMBER module', async () => {
            listed(await fromDeclaration(), at('worker.clw', 'GloGauge.Read', 'Read'), 'the call through the global');
        });

        test('one name in two procedures: only the reference to this interface is listed', async () => {
            const found = await fromDeclaration();
            listed(found, at('twoprocs.clw', '! first', 'Read'), 'the call through the reference to this interface');
            notListed(found, at('twoprocs.clw', '! second', 'Read'), 'the call through a reference to another interface');
        });

        test('a receiver that names no type where it is written stays listed, as it was', async () => {
            listed(await fromDeclaration(), at('stray.clw', 'Tmp.Read', 'Read'), 'the call');
        });

        test('a file with the method name and none of the references is not resolved in', async () => {
            const found = await fromDeclaration();
            notListed(found, at('idle.clw', 'Rdr.Read', 'Read'), "another class's method");
            assert.ok(!resolvedIn.includes('idle.clw'), `no receiver is resolved in idle.clw: ${resolvedIn.join(', ')}`);
            assert.ok(!resolvedIn.includes('ctreader.inc'), `nor in ctReader.inc: ${resolvedIn.join(', ')}`);
        });

        test('a member the class inherits: declared in the base class, called in a derived class', async () => {
            listed(await fromDeclaration(), at('ctDerived.clw', 'SELF.Probe.Read', 'Read'), 'the call through the inherited member');
        });

        test('a call matched by name and by the resolver is listed once', async () => {
            const found = await fromDeclaration();
            const call = at('twoprocs.clw', '! first', 'Read');
            assert.strictEqual(found.filter(h => h === call).length, 1, `${call} once: ${found.join(', ')}`);
            assert.strictEqual(new Set(found).size, found.length, `no entry twice: ${found.join(', ')}`);
        });

        // Known limitation: the references looked for are those declared with the interface
        // asked about. A reference to an interface DERIVED from it calls the same method, and
        // is not found. It never was.
        test('a call through a reference to a derived interface is not listed (known limitation)', async () => {
            notListed(await fromDeclaration(), at('deep.clw', 'Kid.Read', 'Read'), 'the call');
        });

        suite('what is read for the names', () => {
            test('the text of a file with the interface name and not the method name, and of no other', async () => {
                await fromDeclaration();
                assert.deepStrictEqual(textRead, ['app.clw']);
            });

            // The read is of the files the index says hold the interface's name. Asked about a
            // name it cannot answer for, it says "may hold" of every file: none is read then,
            // rather than all.
            test('an interface name the index cannot answer for: no file is read for its text alone', async () => {
                const found = await hits('hwProbe.inc', 'Poll      PROCEDURE', 'Poll');
                assert.deepStrictEqual(found, [at('hwProbe.inc', 'Poll      PROCEDURE', 'Poll')]);
                assert.deepStrictEqual(textRead, []);
            });

            test('with no index built, no file is read for its text alone', async () => {
                ReferenceCountIndex.getInstance().reset();
                const found = await fromDeclaration();
                assert.deepStrictEqual(textRead, []);
                listed(found, at('ctPanel.clw', 'SELF.Gauge.Read', 'Read'), 'the call through the member');
                listed(found, at('worker.clw', 'GloGauge.Read', 'Read'), 'the call through the global');
            });
        });

        // SELF.IGauge.Method, the class's own implementation of the interface, is not a call
        // through a reference. It is not listed, and this change leaves that as it is.
        test('SELF.Interface.Method is as it was: not listed', async () => {
            notListed(await fromDeclaration(), at('ctTank.clw', 'SELF.IGauge.Read', 'Read'), 'the call');
        });
    });

    suite('3. the IMPLEMENTS search and the include directories', () => {
        const IMPLEMENTS_HITS = () => [
            at('incs/ctSpare.inc', 'IMPLEMENTS(IGauge)', 'IGauge'),
            at('ctTank.inc', 'IMPLEMENTS(IGauge)', 'IGauge'),
            'igauge.inc:0:0',
        ].sort();

        test('from the interface: an implementor reached only through the redirection file', async () => {
            assert.deepStrictEqual(await hits('iGauge.inc', 'IGauge  INTERFACE', 'IGauge'), IMPLEMENTS_HITS());
        });

        test('from an IMPLEMENTS: the same references', async () => {
            assert.deepStrictEqual(await hits('ctTank.inc', 'IMPLEMENTS(IGauge)', 'IGauge'), IMPLEMENTS_HITS());
        });
    });
});
