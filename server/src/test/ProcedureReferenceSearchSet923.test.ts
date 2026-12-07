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
import { ExpExportIndex } from '../services/ExpExportIndex';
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
                // Relative to the project's folder: a file two projects list lies outside one of them.
                const fromDir = path.relative(dir, path.join(root, rel));
                server.sourceFiles.push(new ClarionSourcerFileServer(path.basename(rel), fromDir, server));
                if (!owned.includes(path.join(root, rel))) owned.push(path.join(root, rel));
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
        // `whole` holds the calls and the declarations; the local's declaration and its
        // assignment in a_other.clw are neither.
        for (const name of ['OrphanP', 'BodyP']) {
            const want = whole(SOLUTION, name);
            assert.ok(want.includes('a_other.clw:11') || want.includes('a_other.clw:13'), 'the module with the local also calls the procedure');
            const got = await ask('A/a_other.clw', name);
            assert.deepStrictEqual(got.refs, want, `${name}: Find All References`);
            assert.deepStrictEqual(got.rename, want, `${name}: Rename`);
        }
    });
});

// ── Files searched on reach alone: a hit is listed only when it resolves to the declaration ──

const REACH: Sources = {
    // Prototypes in a header nothing includes: every project is searched for their callers.
    'lib/ghost.inc': ["  MODULE('ghostmod.clw')", 'GhostP PROCEDURE()', 'Gh:C PROCEDURE()', '  END'],
    'lib/ghostmod.clw': ['  MEMBER()', '  MAP', '  END', 'GhostP PROCEDURE()', '  CODE', 'Gh:C PROCEDURE()', '  CODE'],

    // Program A: real callers, and a procedure whose own MAP declares another GhostP.
    'A/a.clw': [
        '  PROGRAM', '  MAP',
        "    MODULE('a_m.clw')", 'AM PROCEDURE()', '    END',
        "    MODULE('a_lm.clw')", 'LM PROCEDURE()', 'AfterLM PROCEDURE()', '    END',
        '  END', '  CODE', '  GhostP()', '  Gh:C()',
    ],
    'A/a_m.clw': ["  MEMBER('a.clw')", '  MAP', '  END', 'AM PROCEDURE()', '  CODE', '  GhostP()', '  Gh:C()'],
    'A/a_lm.clw': [
        "  MEMBER('a.clw')", '  MAP', '  END',
        'LM PROCEDURE()',
        '  MAP',
        'GhostP PROCEDURE()',
        '  END',
        '  CODE',
        '  GhostP()',
        '',
        'AfterLM PROCEDURE()',
        '  CODE',
        '  GhostP()',
    ],

    // Program C declares its own GhostP, in an include only C includes.
    'C/c.clw': [
        '  PROGRAM', '  MAP',
        "    INCLUDE('c_map.inc'),ONCE",
        "    MODULE('c_m.clw')", 'CM PROCEDURE()', '    END',
        '  END', '  CODE', '  GhostP()',
    ],
    'C/c_map.inc': ["    MODULE('c_gmod.clw')", 'GhostP PROCEDURE()', '    END'],
    'C/c_gmod.clw': ["  MEMBER('c.clw')", '  MAP', '  END', 'GhostP PROCEDURE()', '  CODE'],
    'C/c_m.clw': ["  MEMBER('c.clw')", '  MAP', '  END', 'CM PROCEDURE()', '  CODE', '  GhostP()'],

    // Program D: an EQUATE of that name, a module label of that name, a prefixed field Gh:C.
    'D/d.clw': [
        '  PROGRAM', '  MAP',
        "    MODULE('d_m.clw')", 'DM PROCEDURE()', '    END',
        '  END',
        'GhostP  EQUATE(1)',
        'X       LONG',
        'GhQ     QUEUE,PRE(Gh)',
        'C         LONG',
        '        END',
        '  CODE',
        '  X = GhostP',
        '  Gh:C = 1',
    ],
    'D/d_m.clw': [
        "  MEMBER('d.clw')", '  MAP', '  END',
        'GhostP  LONG',
        'DM PROCEDURE()',
        '  CODE',
        '  GhostP = 2',
    ],
    // A routine of that name, and a procedure with a local of that name used three times.
    'D/d_r.clw': ["  MEMBER('d.clw')", '  MAP', '  END', 'DR PROCEDURE()', '  CODE', '  DO GhostP', 'GhostP ROUTINE', '  EXIT'],
    'D/d_l.clw': ["  MEMBER('d.clw')", '  MAP', '  END', 'DL PROCEDURE()', 'GhostP  LONG', '  CODE', '  GhostP = 1', '  GhostP = 2', '  GhostP = 3'],
    // A module of project C that sees no prototype at all: its call is C's, the project
    // that declares a GhostP of its own.
    'C/c_bare.clw': ['  MEMBER()', '  MAP', '  END', 'Bare PROCEDURE()', '  CODE', '  GhostP()'],
};
const REACH_PROJECTS = {
    A: ['A/a.clw', 'A/a_m.clw', 'A/a_lm.clw'],
    C: ['C/c.clw', 'C/c_gmod.clw', 'C/c_m.clw', 'C/c_bare.clw'],
    D: ['D/d.clw', 'D/d_m.clw', 'D/d_r.clw', 'D/d_l.clw'],
};

suite('A file searched on reach alone lists only what resolves to the declaration (#923)', () => {
    let fx: Fixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(REACH, REACH_PROJECTS);
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    // The declaration, the body and A's calls; in a_lm.clw only the call after the procedure
    // with its own MAP (line 12), not that MAP's prototype (5) or the call under it (8).
    const GHOST = ['a.clw:11', 'a_lm.clw:12', 'a_m.clw:5', 'ghost.inc:1', 'ghostmod.clw:3'];
    const GHC = ['a.clw:12', 'a_m.clw:6', 'ghost.inc:2', 'ghostmod.clw:5'];

    for (const file of ['A/a.clw', 'A/a_m.clw']) {
        test(`GhostP from ${file}: A's callers; not program C's own GhostP, the EQUATE, the module label or a local MAP's GhostP`, async () => {
            const got = await fromCall(fx, REACH, file, 'GhostP');
            assert.deepStrictEqual(got.refs, GHOST, 'Find All References');
            assert.deepStrictEqual(got.rename, GHOST, 'Rename');
        });
        test(`Gh:C from ${file}: A's callers; not the prefixed field Gh:C of program D`, async () => {
            const got = await fromCall(fx, REACH, file, 'Gh:C');
            assert.deepStrictEqual(got.refs, GHC, 'Find All References');
            assert.deepStrictEqual(got.rename, GHC, 'Rename');
        });
    }

    test('guard: program C\'s own GhostP keeps the uses in C\'s project alone', async () => {
        const want = ['c.clw:8', 'c_bare.clw:5', 'c_gmod.clw:3', 'c_m.clw:5', 'c_map.inc:1'];
        for (const file of ['C/c.clw', 'C/c_m.clw']) {
            const got = await fromCall(fx, REACH, file, 'GhostP');
            assert.deepStrictEqual(got.refs, want, file);
            assert.deepStrictEqual(got.rename, want, file);
        }
    });

    /** References from A's call to GhostP, with the lookup at every other file replaced. */
    async function withLookupElsewhere(replacement: () => Promise<null>): Promise<string[]> {
        const doc = fx.open('A/a.clw');
        const provider = new ReferencesProvider();
        const finder = (provider as any).symbolFinder;
        const real = finder.findSymbol.bind(finder);
        finder.findSymbol = (word: string, d: TextDocument, ...rest: unknown[]) => d.uri === doc.uri ? real(word, d, ...rest) : replacement();
        const refs = await provider.provideReferences(doc, { line: REACH['A/a.clw'].indexOf('  GhostP()'), character: 3 }, { includeDeclaration: true });
        return (refs ?? []).map(l => show(l.uri, l.range.start.line)).sort();
    }
    // The request's file, the declaration and the body: no other file's hit is proved.
    const PROVED = ['a.clw:11', 'ghost.inc:1', 'ghostmod.clw:3'];

    test('a hit that resolves to nothing in a file searched on reach alone is not listed', async () => {
        assert.deepStrictEqual(await withLookupElsewhere(async () => null), PROVED);
    });

    test('a hit whose lookup fails in a file searched on reach alone is not listed', async () => {
        assert.deepStrictEqual(await withLookupElsewhere(async () => { throw new Error('lookup failed'); }), PROVED);
    });

    test('a cancelled request stops between the hits of one file', async () => {
        const doc = fx.open('A/a.clw');
        const provider = new ReferencesProvider();
        const finder = (provider as any).symbolFinder;
        const real = finder.findLocalVariable.bind(finder);
        let cancelled = false;
        let lookupsAfterCancel = 0;
        finder.findLocalVariable = (word: string, tokens: unknown, scope: unknown, d: TextDocument, ...rest: unknown[]) => {
            if (/d_l\.clw$/i.test(decodeURIComponent(d.uri))) {
                if (cancelled) lookupsAfterCancel++;
                cancelled = true;
            }
            return real(word, tokens, scope, d, ...rest);
        };
        const token = { get isCancellationRequested() { return cancelled; }, onCancellationRequested: () => ({ dispose() { /* none */ } }) };
        const refs = await provider.provideReferences(doc, { line: REACH['A/a.clw'].indexOf('  GhostP()'), character: 3 },
            { includeDeclaration: true }, token as any);
        assert.strictEqual(refs, null, 'a cancelled search answers nothing');
        assert.strictEqual(lookupsAfterCancel, 0, 'no further hit of the file is looked up once the request is cancelled');
    });
});

// ── A project that declares the name for itself ─────────────────────────────────────────────

const GHOST_LIB: Sources = {
    'lib/ghost.inc': ["  MODULE('ghostmod.clw')", 'GhostP PROCEDURE()', '  END'],
    'lib/ghostmod.clw': ['  MEMBER()', '  MAP', '  END', 'GhostP PROCEDURE()', '  CODE'],
    'A/a.clw': ['  PROGRAM', '  MAP', '  END', '  CODE', '  GhostP()'],
};
/** Program C with its own GhostP, declared with `keyword`, and a module that sees no prototype. */
const ownerC = (keyword: string): Sources => ({
    'C/c.clw': ['  PROGRAM', '  MAP', "    INCLUDE('c_map.inc'),ONCE", '  END', '  CODE', '  GhostP()'],
    'C/c_map.inc': ["    MODULE('c_gmod.clw')", `GhostP ${keyword}()`, '    END'],
    'C/c_gmod.clw': ["  MEMBER('c.clw')", '  MAP', '  END', `GhostP ${keyword}()`, '  CODE'],
    'C/c_bare.clw': ['  MEMBER()', '  MAP', '  END', 'Bare PROCEDURE()', '  CODE', '  GhostP()'],
});
/** The library procedure's uses in program A, its prototype and its body. */
const GHOST_OF_A = ['a.clw:4', 'ghost.inc:1', 'ghostmod.clw:3'];

suite('A project that declares a procedure of that name for itself (#923)', () => {
    let fx: Fixture | undefined;
    setup(() => setServerInitialized(true));
    teardown(async () => {
        await fx?.dispose();
        fx = undefined;
        setServerInitialized(false);
    });

    for (const keyword of ['PROCEDURE', 'FUNCTION']) {
        test(`declared with ${keyword}: a module of it that sees no prototype is not listed with the library procedure`, async () => {
            const sources = { ...GHOST_LIB, ...ownerC(keyword) };
            fx = await createFixture(sources, { A: ['A/a.clw'], C: ['C/c.clw', 'C/c_gmod.clw', 'C/c_bare.clw'] });
            const got = await fromCall(fx, sources, 'A/a.clw', 'GhostP');
            assert.deepStrictEqual(got.refs, GHOST_OF_A, 'Find All References');
            assert.deepStrictEqual(got.rename, GHOST_OF_A, 'Rename');
        });
    }

    for (const keyword of ['PROCEDURE', 'FUNCTION']) {
        test(`declared with ${keyword} in the program's own MAP, the body in the program file: the same`, async () => {
            const sources: Sources = {
                ...GHOST_LIB,
                'C/c.clw': ['  PROGRAM', '  MAP', `GhostP ${keyword}()`, '  END', '  CODE', '  GhostP()', '', `GhostP ${keyword}()`, '  CODE'],
                'C/c_bare.clw': ['  MEMBER()', '  MAP', '  END', 'Bare PROCEDURE()', '  CODE', '  GhostP()'],
            };
            fx = await createFixture(sources, { A: ['A/a.clw'], C: ['C/c.clw', 'C/c_bare.clw'] });
            const got = await fromCall(fx, sources, 'A/a.clw', 'GhostP');
            assert.deepStrictEqual(got.refs, GHOST_OF_A, 'Find All References');
            assert.deepStrictEqual(got.rename, GHOST_OF_A, 'Rename');
        });
    }

    test('the order of the project\'s files does not matter: the module that sees no prototype listed first', async () => {
        const sources = { ...GHOST_LIB, ...ownerC('PROCEDURE') };
        fx = await createFixture(sources, { A: ['A/a.clw'], C: ['C/c_bare.clw', 'C/c.clw', 'C/c_gmod.clw'] });
        const got = await fromCall(fx, sources, 'A/a.clw', 'GhostP');
        assert.deepStrictEqual(got.refs, GHOST_OF_A, 'Find All References');
        assert.deepStrictEqual(got.rename, GHOST_OF_A, 'Rename');
    });

    test('asked from that module itself: its own call stays, with the library procedure\'s uses', async () => {
        // The request's file is exempt: the lookup at the cursor answered the library
        // procedure, so its occurrence is listed; program C's own GhostP is not.
        const sources = { ...GHOST_LIB, ...ownerC('PROCEDURE') };
        fx = await createFixture(sources, { A: ['A/a.clw'], C: ['C/c.clw', 'C/c_gmod.clw', 'C/c_bare.clw'] });
        const want = [...GHOST_OF_A, 'c_bare.clw:5'].sort();
        const got = await fromCall(fx, sources, 'C/c_bare.clw', 'GhostP');
        assert.deepStrictEqual(got.refs, want, 'Find All References');
        assert.deepStrictEqual(got.rename, want, 'Rename');
    });

    // #928 - a source file two projects list: a module that sees no prototype, compiled into
    // program A and into program C, which declares a GhostP of its own. In A's build its
    // call is the library procedure's, so it is listed, whichever project is found first.
    for (const order of [['A', 'C'], ['C', 'A']]) {
        test(`a module listed by a project that declares the name and by one that does not is listed, projects in the order ${order.join(', ')} (#928)`, async () => {
            const sources: Sources = {
                ...GHOST_LIB, ...ownerC('PROCEDURE'),
                'S/common.clw': ['  MEMBER()', '  MAP', '  END', 'Common PROCEDURE()', '  CODE', '  GhostP()'],
            };
            const lists: Record<string, string[]> = {
                A: ['A/a.clw', 'S/common.clw'],
                C: ['C/c.clw', 'C/c_gmod.clw', 'C/c_bare.clw', 'S/common.clw'],
            };
            fx = await createFixture(sources, Object.fromEntries(order.map(name => [name, lists[name]])));
            // c_bare.clw, which only C lists, stays out.
            const want = [...GHOST_OF_A, 'common.clw:5'].sort();
            const got = await fromCall(fx, sources, 'A/a.clw', 'GhostP');
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });
    }

    test('guard: a module listed by two projects that both declare the name is not listed (#928)', async () => {
        const sources: Sources = {
            ...GHOST_LIB, ...ownerC('PROCEDURE'),
            'D/d.clw': ['  PROGRAM', '  MAP', 'GhostP PROCEDURE()', '  END', '  CODE', '  GhostP()', '', 'GhostP PROCEDURE()', '  CODE'],
            'S/common.clw': ['  MEMBER()', '  MAP', '  END', 'Common PROCEDURE()', '  CODE', '  GhostP()'],
        };
        fx = await createFixture(sources, {
            A: ['A/a.clw'],
            C: ['C/c.clw', 'C/c_gmod.clw', 'C/c_bare.clw', 'S/common.clw'],
            D: ['D/d.clw', 'S/common.clw'],
        });
        const got = await fromCall(fx, sources, 'A/a.clw', 'GhostP');
        assert.deepStrictEqual(got.refs, GHOST_OF_A, 'Find All References');
        assert.deepStrictEqual(got.rename, GHOST_OF_A, 'Rename');
    });

    // #928 - the file that shows a project declares the name is itself listed by two
    // projects: a module of program P1, whose MAP declares a GhostP, that P2's project lists
    // too. That is evidence for P1, which alone lists p1.clw, and none for P2: P2's own
    // program calls the library procedure.
    for (const order of [['P1', 'P2'], ['P2', 'P1']]) {
        test(`a module of a program that declares the name, listed by a second project too, does not make the second one declare it, projects in the order ${order.join(', ')} (#928)`, async () => {
            const sources: Sources = {
                ...GHOST_LIB,
                'P1/p1.clw': [
                    '  PROGRAM', '  MAP', 'GhostP PROCEDURE()', "    MODULE('s.clw')", 'SProc PROCEDURE()', '    END', '  END',
                    '  CODE', '  GhostP()', '', 'GhostP PROCEDURE()', '  CODE',
                ],
                'S/s.clw': ["  MEMBER('p1.clw')", '  MAP', '  END', 'SProc PROCEDURE()', '  CODE', '  GhostP()'],
                'P2/p2.clw': ['  PROGRAM', '  MAP', '  END', '  CODE', '  GhostP()'],
            };
            const lists: Record<string, string[]> = { P1: ['P1/p1.clw', 'S/s.clw'], P2: ['P2/p2.clw', 'S/s.clw'] };
            fx = await createFixture(sources, { A: ['A/a.clw'], ...Object.fromEntries(order.map(name => [name, lists[name]])) });
            // P1's calls, in p1.clw and in the shared module, are P1's own GhostP.
            const want = [...GHOST_OF_A, 'p2.clw:4'].sort();
            const got = await fromCall(fx, sources, 'A/a.clw', 'GhostP');
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });
    }

    // #928 - programs A and E both include the header, so E's calls are real uses. A module
    // of E that sees the program's MAP cannot declare the same name and signature again (the
    // compiler refuses it: "Indistinguishable new prototype"), so that shape is not tested.
    // Two shapes compile (Clarion 10.0.12567): a universal member module, which does not see
    // the program's MAP, with a procedure of that name in its own MAP; and a module that
    // adds an overload.
    const REDECLARED: Sources = {
        'lib/shared.inc': ["  MODULE('sharedmod.clw')", 'SharedP PROCEDURE()', '  END'],
        'lib/sharedmod.clw': ['  MEMBER()', '  MAP', '  END', 'SharedP PROCEDURE()', '  CODE'],
        'A/a.clw': ['  PROGRAM', '  MAP', "    INCLUDE('shared.inc'),ONCE", "    MODULE('a_m.clw')", 'AM PROCEDURE()', '    END', '  END', '  CODE', '  SharedP()'],
        'A/a_m.clw': ["  MEMBER('a.clw')", '  MAP', '  END', 'AM PROCEDURE()', '  CODE', '  SharedP()'],
        'E/e.clw': [
            '  PROGRAM', '  MAP', "    INCLUDE('shared.inc'),ONCE",
            "    MODULE('e_m.clw')", 'EM PROCEDURE()', '    END',
            "    MODULE('e_own.clw')", 'EO PROCEDURE()', '    END',
            "    MODULE('e_ovl.clw')", 'EV PROCEDURE()', '    END',
            '  END', '  CODE', '  SharedP()',
        ],
        'E/e_m.clw': ["  MEMBER('e.clw')", '  MAP', '  END', 'EM PROCEDURE()', '  CODE', '  SharedP()'],
        // A universal member module: this SharedP is its own.
        'E/e_own.clw': ['  MEMBER()', '  MAP', 'EO PROCEDURE()', 'SharedP PROCEDURE()', '  END', 'EO PROCEDURE()', '  CODE', '  SharedP()', '', 'SharedP PROCEDURE()', '  CODE'],
        // An overload beside the library procedure: the call with no argument is the library's.
        'E/e_ovl.clw': ["  MEMBER('e.clw')", '  MAP', 'SharedP PROCEDURE(LONG pA)', '  END', 'EV PROCEDURE()', '  CODE', '  SharedP(1)', '  SharedP()', '', 'SharedP PROCEDURE(LONG pA)', '  CODE'],
    };
    const REDECLARED_PROJECTS = { E: ['E/e.clw', 'E/e_m.clw', 'E/e_own.clw', 'E/e_ovl.clw'], A: ['A/a.clw', 'A/a_m.clw'] };
    /** The library procedure: its prototype, its body, and the calls in A and E that see it. */
    const LIBRARY_SHAREDP = ['a.clw:8', 'a_m.clw:5', 'e.clw:14', 'e_m.clw:5', 'e_ovl.clw:7', 'shared.inc:1', 'sharedmod.clw:3'];

    for (const file of ['A/a.clw', 'E/e.clw', 'E/e_m.clw']) {
        test(`a universal member module that declares the name in its own MAP is not listed with the library procedure, asked from ${file} (#928)`, async () => {
            fx = await createFixture(REDECLARED, REDECLARED_PROJECTS);
            const got = await fromCall(fx, REDECLARED, file, 'SharedP');
            assert.deepStrictEqual(got.refs, LIBRARY_SHAREDP, 'Find All References');
            assert.deepStrictEqual(got.rename, LIBRARY_SHAREDP, 'Rename');
        });
        test(`the same with the other program's project first, asked from ${file}: the module's program keeps its calls (#928)`, async () => {
            // The module's project is then searched on reach alone; a module's own MAP
            // declares for the module, not for its project.
            fx = await createFixture(REDECLARED, { A: REDECLARED_PROJECTS.A, E: REDECLARED_PROJECTS.E });
            const got = await fromCall(fx, REDECLARED, file, 'SharedP');
            assert.deepStrictEqual(got.refs, LIBRARY_SHAREDP, 'Find All References');
            assert.deepStrictEqual(got.rename, LIBRARY_SHAREDP, 'Rename');
        });
    }

    test('guard: that module\'s own procedure keeps its prototype, its call and its body (#928)', async () => {
        fx = await createFixture(REDECLARED, REDECLARED_PROJECTS);
        const own = ['e_own.clw:3', 'e_own.clw:7', 'e_own.clw:9'];
        const got = await fromCall(fx, REDECLARED, 'E/e_own.clw', 'SharedP');
        assert.deepStrictEqual(got.refs, own, 'Find All References');
        assert.deepStrictEqual(got.rename, own, 'Rename');
    });
});

// ── A module-callout include (#322), asked from a module no project owns ────────────────────

const CALLOUT_NAMES = ['ApIt', 'Ap:It'];
const calloutMember = (proc: string) => ["  MEMBER('prog.clw')", '  MAP', "    INCLUDE('callout.inc'),ONCE", '  END', `${proc} PROCEDURE()`, '  CODE', ...CALLOUT_NAMES.map(n => `  ${n}()`)];
const CALLOUT: Sources = {
    'prog.clw': ['  PROGRAM', '  MAP', '  END', '  CODE', '  RETURN'],
    'callout.inc': ["  MODULE('implmod.clw')", ...CALLOUT_NAMES.map(n => `${n} PROCEDURE()`), '  END'],
    'implmod.clw': ["  MEMBER('prog.clw')", '  MAP', "    INCLUDE('callout.inc'),ONCE", '  END', ...CALLOUT_NAMES.flatMap(n => [`${n} PROCEDURE()`, '  CODE'])],
    'consumer.clw': calloutMember('Caller'),
    'loose.clw': calloutMember('Loose'),
};

suite('A procedure of a module-callout include, asked from a module no project owns (#923)', () => {
    let fx: Fixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(CALLOUT, { P: ['prog.clw', 'implmod.clw', 'consumer.clw'] });
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    for (const name of CALLOUT_NAMES) {
        test(`${name} from the unowned module: its own call, the including module's call, the prototype and the body`, async () => {
            const want = whole(CALLOUT, name);
            const got = await fromCall(fx, CALLOUT, 'loose.clw', name);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });
        test(`${name} from a module of the project: the modules the project and the graph know`, async () => {
            const want = whole(CALLOUT, name, f => f !== 'loose.clw');
            const got = await fromCall(fx, CALLOUT, 'consumer.clw', name);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });
    }
});

// ── A DLL-exported procedure (#330), asked from a module outside the export family ──────────

const RED = ['[Common]', '*.clw = .', '*.inc = .', '*.exp = .'];
const EXPORTED: Sources = {
    'Dll/Clarion110.red': RED,
    'Dll/dll.clw': ['  PROGRAM', '  MAP', "    MODULE('dll_fetch.clw')", 'Fetch PROCEDURE(LONG pMode)', '    END', '  END', '  CODE', '  RETURN'],
    'Dll/dll_fetch.clw': ["  MEMBER('dll.clw')", '  MAP', '  END', 'Fetch PROCEDURE(LONG pMode)', '  CODE', '  RETURN'],
    'Dll/Dll.exp': ["  LIBRARY 'DLL' GUI", '', '  EXPORTS', '    FETCH@FRl'],
    'AP/Clarion110.red': RED,
    'AP/ap.clw': ['  PROGRAM', '  MAP', "    MODULE('DLL.DLL')", 'Fetch PROCEDURE(LONG pMode),DLL', '    END', '  END', '  CODE', '  Fetch(1)'],
    // A module of AP's program that AP's project does not list.
    'AP/stray.clw': ["  MEMBER('ap.clw')", '  MAP', '  END', 'Stray PROCEDURE()', '  CODE', '  Fetch(2)'],
};

suite('A DLL-exported procedure asked from a module outside the export family (#923)', () => {
    let fx: Fixture;
    let savedRed: string;
    suiteSetup(async () => {
        setServerInitialized(true);
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        ExpExportIndex.getInstance().reset();
        fx = await createFixture(EXPORTED, { Dll: ['Dll/dll.clw', 'Dll/dll_fetch.clw'], AP: ['AP/ap.clw'] });
        const ap = holder.instance!.solution!.projects.find(p => p.name === 'AP')!;
        ap.projectReferences.push({ name: 'Dll', project: 'Dll.cwproj' } as any);
    });
    suiteTeardown(async () => {
        await fx.dispose();
        serverSettings.redirectionFile = savedRed;
        ExpExportIndex.getInstance().reset();
        setServerInitialized(false);
    });

    test('the family and the call the request came from', async () => {
        const doc = fx.open('AP/stray.clw');
        const refs = await new ReferencesProvider().provideReferences(doc, { line: 5, character: 3 }, { includeDeclaration: true });
        assert.deepStrictEqual((refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(),
            ['ap.clw:3', 'ap.clw:7', 'dll.clw:3', 'dll_fetch.clw:3', 'stray.clw:5']);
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
        // Asked from the module that holds the local: its call is listed, the local's
        // declaration and assignment are not.
        const want = whole(LOOSE, 'BodyP');
        const got = await ask('other.clw', 'BodyP');
        assert.deepStrictEqual(got.refs, want, 'Find All References');
        assert.deepStrictEqual(got.rename, want, 'Rename');
    });
});
