/**
 * #923 - Find All References and Rename on a procedure hold the call under the cursor and
 * every caller, whatever file declares the procedure and whoever owns that file.
 *
 * The search set of a procedure was built from its declaration alone: the declaring file, its
 * MODULE targets, the files that include it, and the project of ONE program that includes it.
 * That left out the file the request came from, and other callers, when
 *   - the declaring include belongs to no project and nothing includes it (a library header
 *     the procedure index answers for): the list was the declaration alone;
 *   - two programs include the same library header: only the first program's project was
 *     searched, so a call in the second listed the first's callers and not itself;
 *   - no solution is loaded: the MEMBER modules of the program were not searched.
 *
 * Unlike the #922 fixture, the projects here own their .clw files and nothing else, and the
 * file graph is built, as in a loaded solution. A name with a colon answers as the plain name
 * beside it.
 *
 * Guards: a procedure of the same name in another project, a MEMBER module's own MAP
 * procedure, and a local variable spelled like the procedure are not listed with it.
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

/** `file:line` of every line that calls the procedure (`  Name()`) or declares it (`Name PROCEDURE()`). */
function whole(sources: Sources, name: string, only?: (file: string) => boolean): string[] {
    const found: string[] = [];
    for (const [file, lines] of Object.entries(sources)) {
        if (only && !only(file)) continue;
        lines.forEach((text, i) => {
            if (text === `  ${name}()` || text === `${name} PROCEDURE()`) found.push(`${path.basename(file).toLowerCase()}:${i}`);
        });
    }
    return found.sort();
}

const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;

interface Fixture {
    root: string;
    open(file: string): TextDocument;
    dispose(): Promise<void>;
}

/**
 * Writes the sources under a temporary folder (keys are relative paths). With `projects`, a
 * solution whose projects own exactly the .clw files listed for them, and a built file graph;
 * without, no solution. Every folder is on the search path either way.
 */
async function createFixture(sources: Sources, projects?: Record<string, string[]>): Promise<Fixture> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refset-923-'));
    const dirs = new Set<string>();
    for (const [rel, lines] of Object.entries(sources)) {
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
    holder.instance = null;

    if (projects) {
        const servers: ClarionProjectServer[] = [];
        const owned: string[] = [];
        for (const [name, files] of Object.entries(projects)) {
            const dir = path.join(root, path.dirname(files[0]));
            const server = new ClarionProjectServer(name, 'app', dir, `{${name}-923}`);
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
        await FileRelationshipGraph.getInstance().buildInBackground(owned);
        await ReferenceCountIndex.getInstance().buildInBackground(owned);
    }
    for (const dir of dirs) await indexer.buildIndex(dir);

    return {
        root,
        open(file: string) {
            const doc = TextDocument.create(`file:///${path.join(root, file).replace(/\\/g, '/')}`, 'clarion', 1, sources[file].join('\r\n'));
            TokenCache.getInstance().getTokens(doc);
            return doc;
        },
        async dispose() {
            await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
            holder.instance = savedSm;
            serverSettings.libsrcPaths = savedLibsrc;
            FileRelationshipGraph.getInstance().reset();
            ReferenceCountIndex.getInstance().reset();
            indexer.clearCache();
            evictIncludeChainIndexes();
            TokenCache.getInstance().clearAllTokens();
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
        },
    };
}

/** References and rename edits, as sorted `file:line`, from the call `  Name()` in a file. */
async function fromCall(fx: Fixture, sources: Sources, file: string, name: string): Promise<{ refs: string[]; rename: string[] | string }> {
    const line = sources[file].indexOf(`  ${name}()`);
    assert.ok(line >= 0, `no call of ${name} in ${file}`);
    const position = { line, character: 3 };
    const doc = fx.open(file);
    const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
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
    return { refs: (refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(), rename };
}

// ── A loaded solution: two programs, library headers no project owns ─────────────────────────

/** Called by both programs: declared in a header both MAPs include, and in headers nothing includes. */
const SHARED = ['SharedP', 'Shared:C', 'OrphanP', 'Orphan:C', 'BodyP', 'Body:C'];
/** Program A's own arrangements. */
const A_ONLY = ['OwnP', 'ModP', 'IncP'];

const SOLUTION: Sources = {
    // A header two programs include: MODULE prototypes, the bodies in a library module.
    'lib/shared.inc': ["  MODULE('sharedmod.clw')", 'SharedP PROCEDURE()', 'Shared:C PROCEDURE()', '  END'],
    'lib/sharedmod.clw': ['  MEMBER()', '  MAP', '  END', 'SharedP PROCEDURE()', '  CODE', 'Shared:C PROCEDURE()', '  CODE'],
    // A header nothing includes: only the procedure index knows it.
    'lib/orphan.inc': ["  MODULE('orphanmod.clw')", 'OrphanP PROCEDURE()', 'Orphan:C PROCEDURE()', '  END'],
    'lib/orphanmod.clw': ['  MEMBER()', '  MAP', '  END', 'OrphanP PROCEDURE()', '  CODE', 'Orphan:C PROCEDURE()', '  CODE'],
    // Bodies nothing prototypes, in an include nothing includes.
    'lib/bodies.inc': ['BodyP PROCEDURE()', '  CODE', 'Body:C PROCEDURE()', '  CODE'],
    // A body only the index knows, whose name program B also declares for itself.
    'lib/twin.inc': ['TwinP PROCEDURE()', '  CODE'],

    'A/a.clw': [
        '  PROGRAM',
        '  MAP',
        'OwnP PROCEDURE()',
        "    MODULE('a_mod.clw')",
        'ModP PROCEDURE()',
        '    END',
        "    MODULE('a_caller.clw')",
        'CallerA PROCEDURE()',
        '    END',
        "    MODULE('a_other.clw')",
        'OtherA PROCEDURE()',
        '    END',
        "    INCLUDE('a_map.inc'),ONCE",
        "    INCLUDE('shared.inc'),ONCE",
        '  END',
        '  CODE',
        ...[...A_ONLY, ...SHARED, 'TwinP'].map(n => `  ${n}()`),
        '',
        'OwnP PROCEDURE()',
        '  CODE',
    ],
    'A/a_map.inc': ["    MODULE('a_incmod.clw')", 'IncP PROCEDURE()', '    END'],
    'A/a_incmod.clw': ["  MEMBER('a.clw')", '  MAP', '  END', 'IncP PROCEDURE()', '  CODE'],
    'A/a_mod.clw': ["  MEMBER('a.clw')", '  MAP', '  END', 'ModP PROCEDURE()', '  CODE'],
    'A/a_caller.clw': [
        "  MEMBER('a.clw')",
        '  MAP',
        'LocalP PROCEDURE()',
        '  END',
        'CallerA PROCEDURE()',
        '  CODE',
        ...[...A_ONLY, ...SHARED, 'TwinP', 'LocalP'].map(n => `  ${n}()`),
        '',
        'LocalP PROCEDURE()',
        '  CODE',
    ],
    'A/a_other.clw': [
        "  MEMBER('a.clw')",
        '  MAP',
        'LocalP PROCEDURE()',
        '  END',
        'OtherA PROCEDURE()',
        '  CODE',
        ...[...A_ONLY, ...SHARED, 'LocalP'].map(n => `  ${n}()`),
        '',
        'LocalP PROCEDURE()',
        '  CODE',
        '',
        // Locals spelled like the procedures only the index knows: not uses of them.
        'ShadowA PROCEDURE()',
        'OrphanP  LONG',
        'BodyP    LONG',
        '  CODE',
        '  OrphanP = 1',
        '  BodyP = 1',
    ],

    'B/b.clw': [
        '  PROGRAM',
        '  MAP',
        'OwnP PROCEDURE()',
        'TwinP PROCEDURE()',
        "    MODULE('b_caller.clw')",
        'CallerB PROCEDURE()',
        '    END',
        "    INCLUDE('shared.inc'),ONCE",
        '  END',
        '  CODE',
        ...['OwnP', 'TwinP', ...SHARED].map(n => `  ${n}()`),
        '',
        'OwnP PROCEDURE()',
        '  CODE',
        'TwinP PROCEDURE()',
        '  CODE',
    ],
    'B/b_caller.clw': [
        "  MEMBER('b.clw')",
        '  MAP',
        '  END',
        'CallerB PROCEDURE()',
        '  CODE',
        ...['OwnP', 'TwinP', ...SHARED].map(n => `  ${n}()`),
    ],
};
const PROJECTS = {
    A: ['A/a.clw', 'A/a_incmod.clw', 'A/a_mod.clw', 'A/a_caller.clw', 'A/a_other.clw'],
    B: ['B/b.clw', 'B/b_caller.clw'],
};
const inA = (file: string) => !file.startsWith('B/');
const inB = (file: string) => !file.startsWith('A/');

suite('The reference search set of a procedure, with a solution loaded (#923)', () => {
    let fx: Fixture;
    const memo = new Map<string, Promise<{ refs: string[]; rename: string[] | string }>>();
    const ask = (file: string, name: string) => {
        const key = `${file}|${name}`;
        if (!memo.has(key)) memo.set(key, fromCall(fx, SOLUTION, file, name));
        return memo.get(key)!;
    };

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(SOLUTION, PROJECTS);
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    const CALLERS: Array<[string, string]> = [
        ['A/a.clw', 'program A'], ['A/a_caller.clw', 'a MEMBER module of A'],
        ['B/b.clw', 'program B'], ['B/b_caller.clw', 'a MEMBER module of B'],
    ];

    for (const name of SHARED) {
        const kind = name.startsWith('Shared') ? 'prototyped in a header both programs include'
            : name.startsWith('Orphan') ? 'prototyped in a header nothing includes'
            : 'a body nothing prototypes, in an include nothing includes';
        for (const [file, from] of CALLERS) {
            test(`${name}, ${kind}, called from ${from}: every call in both programs, the declaration and the body`, async () => {
                const want = whole(SOLUTION, name);
                const got = await ask(file, name);
                assert.deepStrictEqual(got.refs, want, 'Find All References');
                assert.deepStrictEqual(got.rename, want, 'Rename');
            });
        }
    }

    for (const name of A_ONLY) {
        for (const [file, from] of CALLERS.slice(0, 2)) {
            test(`guard: ${name}, declared by program A, called from ${from}: A's uses and none of B's`, async () => {
                const want = whole(SOLUTION, name, inA);
                const got = await ask(file, name);
                assert.deepStrictEqual(got.refs, want, 'Find All References');
                assert.deepStrictEqual(got.rename, want, 'Rename');
            });
        }
    }

    test('guard: a procedure of the same name in program B is B\'s own (#483)', async () => {
        const want = whole(SOLUTION, 'OwnP', inB);
        for (const file of ['B/b.clw', 'B/b_caller.clw']) {
            const got = await ask(file, 'OwnP');
            assert.deepStrictEqual(got.refs, want, file);
            assert.deepStrictEqual(got.rename, want, file);
        }
    });

    test('a body only the index knows, called from A: A\'s calls, and nothing of the procedure B declares under that name', async () => {
        const want = whole(SOLUTION, 'TwinP', file => file.startsWith('A/') || file === 'lib/twin.inc');
        for (const file of ['A/a.clw', 'A/a_caller.clw']) {
            const got = await ask(file, 'TwinP');
            assert.deepStrictEqual(got.refs, want, file);
            assert.deepStrictEqual(got.rename, want, file);
        }
    });

    test('guard: the procedure B declares under that name keeps B\'s uses alone', async () => {
        const want = whole(SOLUTION, 'TwinP', file => file.startsWith('B/'));
        for (const file of ['B/b.clw', 'B/b_caller.clw']) {
            const got = await ask(file, 'TwinP');
            assert.deepStrictEqual(got.refs, want, file);
            assert.deepStrictEqual(got.rename, want, file);
        }
    });

    test('guard: a procedure of a MEMBER module\'s own MAP stays in that module', async () => {
        for (const file of ['A/a_caller.clw', 'A/a_other.clw']) {
            const want = whole(SOLUTION, 'LocalP', f => f === file);
            const got = await ask(file, 'LocalP');
            assert.deepStrictEqual(got.refs, want, file);
            assert.deepStrictEqual(got.rename, want, file);
        }
    });

    test('a local variable spelled like the procedure is not listed with it', async () => {
        const shadow = SOLUTION['A/a_other.clw'];
        for (const name of ['OrphanP', 'BodyP']) {
            const locals = [shadow.findIndex(l => l.startsWith(`${name} `) && l.endsWith('LONG')), shadow.indexOf(`  ${name} = 1`)]
                .map(i => `a_other.clw:${i}`);
            const got = await ask('A/a_caller.clw', name);
            assert.ok(got.refs.length > 1, `${name}: the search reaches the callers: ${JSON.stringify(got.refs)}`);
            for (const local of locals) {
                assert.ok(!got.refs.includes(local), `${name}: ${local} is the local, not the procedure: ${JSON.stringify(got.refs)}`);
            }
        }
    });
});

// ── No solution loaded ──────────────────────────────────────────────────────────────────────

const NAMES = ['OwnP', 'Own:C', 'ModP', 'Mod:C', 'IncP', 'Inc:C', 'BodyP', 'Body:C'];
const LOOSE: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        'OwnP PROCEDURE()',
        'Own:C PROCEDURE()',
        "    MODULE('mod.clw')",
        'ModP PROCEDURE()',
        'Mod:C PROCEDURE()',
        '    END',
        "    MODULE('caller.clw')",
        'Caller PROCEDURE()',
        '    END',
        "    INCLUDE('mapinc.inc'),ONCE",
        '  END',
        '  CODE',
        ...NAMES.map(n => `  ${n}()`),
        '',
        'OwnP PROCEDURE()',
        '  CODE',
        'Own:C PROCEDURE()',
        '  CODE',
    ],
    'mapinc.inc': ["    MODULE('incmod.clw')", 'IncP PROCEDURE()', 'Inc:C PROCEDURE()', '    END'],
    'incmod.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'IncP PROCEDURE()', '  CODE', 'Inc:C PROCEDURE()', '  CODE'],
    'mod.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'ModP PROCEDURE()', '  CODE', 'Mod:C PROCEDURE()', '  CODE'],
    'bodies.inc': ['BodyP PROCEDURE()', '  CODE', 'Body:C PROCEDURE()', '  CODE'],
    'orphan.inc': ["  MODULE('orphanmod.clw')", 'OrphanP PROCEDURE()', '  END'],
    'orphanmod.clw': ['  MEMBER()', '  MAP', '  END', 'OrphanP PROCEDURE()', '  CODE'],
    'caller.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        'LocalP PROCEDURE()',
        '  END',
        'Caller PROCEDURE()',
        '  CODE',
        ...[...NAMES, 'OrphanP', 'LocalP'].map(n => `  ${n}()`),
        '',
        'LocalP PROCEDURE()',
        '  CODE',
    ],
    // A module of the program that its MAP does not name.
    'other.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        'LocalP PROCEDURE()',
        '  END',
        'Other PROCEDURE()',
        '  CODE',
        ...[...NAMES, 'LocalP'].map(n => `  ${n}()`),
        '',
        'LocalP PROCEDURE()',
        '  CODE',
        '',
        'Shadow PROCEDURE()',
        'BodyP    LONG',
        '  CODE',
        '  BodyP = 1',
    ],
};

suite('The reference search set of a procedure, with no solution loaded (#923)', () => {
    let fx: Fixture;
    const memo = new Map<string, Promise<{ refs: string[]; rename: string[] | string }>>();
    const ask = (file: string, name: string) => {
        const key = `${file}|${name}`;
        if (!memo.has(key)) memo.set(key, fromCall(fx, LOOSE, file, name));
        return memo.get(key)!;
    };

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(LOOSE);
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    for (const name of NAMES) {
        for (const [file, from] of [['prog.clw', 'the program'], ['caller.clw', 'a MEMBER module']]) {
            test(`${name} called from ${from}: every call in the program and its modules, the declaration and the body`, async () => {
                const want = whole(LOOSE, name);
                const got = await ask(file, name);
                assert.deepStrictEqual(got.refs, want, 'Find All References');
                assert.deepStrictEqual(got.rename, want, 'Rename');
            });
        }
    }

    test('guard: a procedure of a MEMBER module\'s own MAP stays in that module', async () => {
        const want = whole(LOOSE, 'LocalP', f => f === 'caller.clw');
        const got = await ask('caller.clw', 'LocalP');
        assert.deepStrictEqual(got.refs, want);
        assert.deepStrictEqual(got.rename, want);
    });

    test('guard: a prototype in a header nothing includes resolves to nothing, and rename is refused', async () => {
        const got = await ask('caller.clw', 'OrphanP');
        assert.deepStrictEqual(got, { refs: [], rename: 'refused' });
    });

    test('a local variable spelled like the procedure is not listed with it', async () => {
        const shadow = LOOSE['other.clw'];
        const locals = [shadow.indexOf('BodyP    LONG'), shadow.indexOf('  BodyP = 1')].map(i => `other.clw:${i}`);
        const got = await ask('caller.clw', 'BodyP');
        assert.ok(got.refs.length > 1, `the search reaches the callers: ${JSON.stringify(got.refs)}`);
        for (const local of locals) assert.ok(!got.refs.includes(local), `${local} is the local: ${JSON.stringify(got.refs)}`);
    });
});
