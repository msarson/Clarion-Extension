/**
 * #926 - a procedure declared by a PROGRAM that no project of the loaded solution owns is
 * searched for in that program's own files, not in every project.
 *
 * A source folder often holds a program whose project file is not part of the loaded solution.
 * Its MAP is that program's alone: a module of another program reaches a procedure of that name
 * only through a declaration of its own, which is another procedure. Since #923 the search fell
 * to every project of the solution for such a declaration, because nothing owns or includes the
 * declaring file: thousands of files read for a list that never left the program.
 *
 * The lists are pinned (Find All References and Rename), and so is the set of files searched:
 * the tests wrap ReferencesProvider.getFilesToSearch and read what it returns.
 *
 * Guards: a program a project owns, a header programs include, and a header nothing includes
 * (still every project) search what they searched before.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { serverSettings } from '../serverSettings';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { evictIncludeChainIndexes } from '../services/SymbolFinderService';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';

type Sources = Record<string, string[]>;
const holder = SolutionManager as unknown as { instance: SolutionManager | null };

const SOURCES: Sources = {
    // A program no project owns, with a module of its own.
    'X/x.clw': [
        '  PROGRAM',
        '  MAP',
        'LoneP PROCEDURE()',
        'Lone:C PROCEDURE()',
        "    MODULE('x_mod.clw')",
        'ModX PROCEDURE()',
        '    END',
        '  END',
        'LoneG   LONG',
        '  CODE',
        '  LoneP()',
        '  Lone:C()',
        '  ModX()',
        '  LoneG = 1',
        '',
        'LoneP PROCEDURE()',
        '  CODE',
        'Lone:C PROCEDURE()',
        '  CODE',
    ],
    'X/x_mod.clw': ["  MEMBER('x.clw')", '  MAP', '  END', 'ModX PROCEDURE()', '  CODE', '  LoneP()', '  Lone:C()', '  LoneG = 1'],

    // Headers no project owns: one both loaded programs include, one nothing includes.
    'lib/shared.inc': ["  MODULE('sharedmod.clw')", 'SharedP PROCEDURE()', '  END'],
    'lib/sharedmod.clw': ['  MEMBER()', '  MAP', '  END', 'SharedP PROCEDURE()', '  CODE'],
    'lib/orphan.inc': ["  MODULE('orphanmod.clw')", 'OrphanP PROCEDURE()', '  END'],
    'lib/orphanmod.clw': ['  MEMBER()', '  MAP', '  END', 'OrphanP PROCEDURE()', '  CODE'],
    // A body nothing prototypes, in an include nothing includes.
    'lib/bodies.inc': ['BodyP PROCEDURE()', '  CODE'],

    // Program A, owned by project A: its own procedures of the same names.
    'A/a.clw': [
        '  PROGRAM',
        '  MAP',
        'LoneP PROCEDURE()',
        'Lone:C PROCEDURE()',
        "    MODULE('a_m.clw')",
        'AM PROCEDURE()',
        '    END',
        "    INCLUDE('shared.inc'),ONCE",
        '  END',
        'LoneG   LONG',
        '  CODE',
        '  LoneP()',
        '  Lone:C()',
        '  SharedP()',
        '  OrphanP()',
        '  BodyP()',
        '  LoneG = 1',
        '',
        'LoneP PROCEDURE()',
        '  CODE',
        'Lone:C PROCEDURE()',
        '  CODE',
    ],
    'A/a_m.clw': ["  MEMBER('a.clw')", '  MAP', '  END', 'AM PROCEDURE()', '  CODE', '  LoneP()', '  Lone:C()', '  SharedP()', '  OrphanP()', '  BodyP()', '  LoneG = 1'],

    // Program B, owned by project B: declares neither name, and a module that uses them anyway.
    'B/b.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('b_m.clw')",
        'BM PROCEDURE()',
        '    END',
        "    INCLUDE('shared.inc'),ONCE",
        '  END',
        '  CODE',
        '  SharedP()',
        '  OrphanP()',
    ],
    'B/b_m.clw': ["  MEMBER('b.clw')", '  MAP', '  END', 'BM PROCEDURE()', '  CODE', '  LoneP()', '  Lone:C()', '  SharedP()', '  OrphanP()', '  BodyP()', '  LoneG = 1'],
};
const PROJECTS: Record<string, string[]> = { A: ['A/a.clw', 'A/a_m.clw'], B: ['B/b.clw', 'B/b_m.clw'] };

/** `file:line` of every line that calls the procedure or declares it, in the files chosen. */
function whole(name: string, only: (file: string) => boolean): string[] {
    const found: string[] = [];
    for (const [file, lines] of Object.entries(SOURCES)) {
        if (!only(file)) continue;
        lines.forEach((text, i) => {
            if (text === `  ${name}()` || text === `${name} PROCEDURE()`) found.push(`${path.basename(file)}:${i}`);
        });
    }
    return found.sort();
}
const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
const inX = (file: string) => file.startsWith('X/');
const inA = (file: string) => file.startsWith('A/');

suite('A procedure of a program no project owns is searched for in that program (#926)', () => {
    let root: string;
    let restore: () => Promise<void>;
    /** The folders (X, A, B, lib) of the files the last reference search read, sorted. */
    let searchedFolders: string[] = [];
    let searched: string[] = [];

    const open = (file: string): TextDocument => {
        const doc = TextDocument.create(`file:///${path.join(root, file).replace(/\\/g, '/')}`, 'clarion', 1, SOURCES[file].join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        return doc;
    };

    /** References (with the files searched for them) and rename edits from the call `  Name()` in a file. */
    async function fromCall(file: string, name: string, text: string = `  ${name}()`): Promise<{ refs: string[]; rename: string[] | string; folders: string[]; files: string[] }> {
        const line = SOURCES[file].indexOf(text);
        assert.ok(line >= 0, `no use of ${name} in ${file}`);
        const position = { line, character: 3 };
        const doc = open(file);
        searched = []; searchedFolders = [];
        const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
        const folders = searchedFolders, files = searched;
        let rename: string[] | string;
        try {
            const renamer = new RenameProvider();
            await renamer.prepareRename(doc, position);
            const edit = await renamer.provideRename(doc, position, 'Renamed');
            const edits: string[] = [];
            for (const [uri, list] of Object.entries(edit?.changes ?? {})) for (const e of list) edits.push(show(uri, e.range.start.line));
            for (const change of (edit?.documentChanges ?? []) as any[]) {
                for (const e of change.edits ?? []) edits.push(show(change.textDocument.uri, e.range.start.line));
            }
            rename = edits.sort();
        } catch {
            rename = 'refused';
        }
        return { refs: (refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(), rename, folders, files };
    }

    suiteSetup(async () => {
        setServerInitialized(true);
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'refset-926-'));
        const dirs = new Set<string>();
        for (const [rel, lines] of Object.entries(SOURCES)) {
            const full = path.join(root, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            dirs.add(path.dirname(full));
            fs.writeFileSync(full, lines.join('\r\n'));
        }
        const savedSm = holder.instance;
        const savedLibsrc = serverSettings.libsrcPaths;
        const indexer = StructureDeclarationIndexer.getInstance();
        TokenCache.getInstance().clearAllTokens();
        evictIncludeChainIndexes();
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        indexer.clearCache();
        serverSettings.libsrcPaths = [...dirs];

        const servers: ClarionProjectServer[] = [];
        const owned: string[] = [];
        for (const [name, files] of Object.entries(PROJECTS)) {
            const server = new ClarionProjectServer(name, 'app', path.join(root, path.dirname(files[0])), `{${name}-926}`);
            for (const rel of files) {
                const base = path.basename(rel);
                server.sourceFiles.push(new ClarionSourcerFileServer(base, base, server));
                owned.push(path.join(root, rel));
            }
            servers.push(server);
        }
        const ownerOf = (filePath: string) => {
            const wanted = path.normalize(filePath).toLowerCase();
            return servers.find(p => p.sourceFiles.some(sf => path.join(p.path, sf.relativePath).toLowerCase() === wanted));
        };
        holder.instance = {
            solution: { projects: servers },
            findProjectForFile: ownerOf,
            getProjectPathForFile: (filePath: string) => ownerOf(filePath)?.path ?? path.dirname(filePath),
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        } as unknown as SolutionManager;
        // As in a loaded solution: the file graph and the reference index know the projects' files.
        await FileRelationshipGraph.getInstance().buildInBackground(owned);
        await ReferenceCountIndex.getInstance().buildInBackground(owned);
        for (const dir of dirs) await indexer.buildIndex(dir);

        const proto = ReferencesProvider.prototype as unknown as { getFilesToSearch: (...args: unknown[]) => string[] };
        const original = proto.getFilesToSearch;
        proto.getFilesToSearch = function (this: unknown, ...args: unknown[]): string[] {
            const files = original.apply(this, args);
            const rootKey = root.replace(/\\/g, '/').toLowerCase() + '/';
            searched = files.map(uri => decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\\/g, '/').toLowerCase().replace(rootKey, '')).sort();
            searchedFolders = [...new Set(searched.map(f => f.split('/')[0]))].sort();
            return files;
        };

        restore = async () => {
            proto.getFilesToSearch = original;
            await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
            holder.instance = savedSm;
            serverSettings.libsrcPaths = savedLibsrc;
            FileRelationshipGraph.getInstance().reset();
            ReferenceCountIndex.getInstance().reset();
            indexer.clearCache();
            evictIncludeChainIndexes();
            TokenCache.getInstance().clearAllTokens();
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
        };
    });
    suiteTeardown(async () => {
        await restore();
        setServerInitialized(false);
    });

    for (const name of ['LoneP', 'Lone:C']) {
        test(`${name}, called in the program that declares it: the program's own files are searched, no project's`, async () => {
            const got = await fromCall('X/x.clw', name);
            assert.deepStrictEqual(got.folders, ['x'], `searched: ${got.files.join(', ')}`);
        });

        test(`${name}, called in the program that declares it: the program's uses, and no other program's`, async () => {
            const want = whole(name, inX);
            const got = await fromCall('X/x.clw', name);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });

        test(`${name}, called in a module of that program: the same list, the same files`, async () => {
            const want = whole(name, inX);
            const got = await fromCall('X/x_mod.clw', name);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
            assert.deepStrictEqual(got.folders, ['x'], `searched: ${got.files.join(', ')}`);
        });

        test(`guard: ${name} of a program a project owns: that project's files and uses`, async () => {
            const want = whole(name, inA);
            for (const file of ['A/a.clw', 'A/a_m.clw']) {
                const got = await fromCall(file, name);
                assert.deepStrictEqual(got.refs, want, `${file}: Find All References`);
                assert.deepStrictEqual(got.rename, want, `${file}: Rename`);
                assert.deepStrictEqual(got.files, ['a/a.clw', 'a/a_m.clw'], `${file}: searched`);
            }
        });
    }

    test('guard: a procedure of a header two programs include is searched for in both projects', async () => {
        const want = whole('SharedP', () => true);
        for (const file of ['A/a.clw', 'B/b_m.clw']) {
            const got = await fromCall(file, 'SharedP');
            assert.deepStrictEqual(got.refs, want, `${file}: Find All References`);
            assert.deepStrictEqual(got.rename, want, `${file}: Rename`);
            for (const owned of ['a/a.clw', 'a/a_m.clw', 'b/b.clw', 'b/b_m.clw']) assert.ok(got.files.includes(owned), `${file}: ${owned} searched`);
        }
    });

    test('guard: a body nothing prototypes, in an include nothing includes, is still searched for in every project', async () => {
        const want = whole('BodyP', () => true);
        for (const file of ['A/a_m.clw', 'B/b_m.clw']) {
            const got = await fromCall(file, 'BodyP');
            assert.deepStrictEqual(got.refs, want, `${file}: Find All References`);
            assert.deepStrictEqual(got.rename, want, `${file}: Rename`);
            for (const owned of ['a/a.clw', 'a/a_m.clw', 'b/b.clw', 'b/b_m.clw']) assert.ok(got.files.includes(owned), `${file}: ${owned} searched`);
        }
    });

    test('guard: global data of the program no project owns, asked from its module, is searched for as before', async () => {
        const got = await fromCall('X/x_mod.clw', 'LoneG', '  LoneG = 1');
        // Pinned as it is, not as it should be: data is outside this change, and the list still
        // holds the data of that name in the loaded programs (lines of a.clw, a_m.clw, b_m.clw).
        const today = ['a.clw:16', 'a.clw:9', 'a_m.clw:10', 'b_m.clw:10', 'x.clw:13', 'x.clw:8', 'x_mod.clw:7'];
        assert.deepStrictEqual(got.refs, today, 'Find All References');
        assert.deepStrictEqual(got.rename, today, 'Rename');
        assert.deepStrictEqual(got.files, ['a/a.clw', 'a/a_m.clw', 'b/b.clw', 'b/b_m.clw', 'lib/sharedmod.clw', 'x/x.clw', 'x/x_mod.clw'], 'searched');
    });

    test('guard: a procedure of a header nothing includes is still searched for in every project', async () => {
        const want = whole('OrphanP', () => true);
        for (const file of ['A/a.clw', 'B/b_m.clw']) {
            const got = await fromCall(file, 'OrphanP');
            assert.deepStrictEqual(got.refs, want, `${file}: Find All References`);
            assert.deepStrictEqual(got.rename, want, `${file}: Rename`);
            for (const owned of ['a/a.clw', 'a/a_m.clw', 'b/b.clw', 'b/b_m.clw']) assert.ok(got.files.includes(owned), `${file}: ${owned} searched`);
        }
    });
});
