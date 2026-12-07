/**
 * #925 - Find All References and Rename on a procedure do not list data of the same name.
 *
 * The search of the project that declares a procedure matched the name alone, so a local
 * variable spelled like the procedure, in another module, was listed with it and rename
 * would have edited it.
 *
 * Settled by compiling (Clarion 10.0.12567), not by the help: data and a procedure of one
 * name coexist at every level (a parameter, a procedure's local, a routine's local, module
 * data), and the compiler tells them apart by how the name is used:
 *   - `Name(...)`, or `Name` alone as a statement, is the procedure, even beside a local of
 *     that name (`Name(1)` there fails with "No matching prototype available"; `Name` alone
 *     with no such procedure fails with "Unknown procedure label");
 *   - anywhere else (`Name = 1`, `X = Name`) it is the data (with no data of that name,
 *     both fail with "Unknown identifier").
 * The argument of `START(Name)` beside data of that name is the procedure too (it compiles
 * there, and fails with no such procedure). Known limit: any other pass by name beside data
 * of that name is read as the data (`ADDRESS(Name)` there is "ADDRESS parameter ambiguous").
 * Not asked here either: the list of the module data itself, and a call in a
 * procedure whose ROUTINE declares data of that name (the lookup at the cursor answers the
 * routine's data there).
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
type Answer = { refs: string[]; rename: string[] | string };
const holder = SolutionManager as unknown as { instance: SolutionManager | null };
const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;

interface Fixture {
    open(file: string): TextDocument;
    dispose(): Promise<void>;
}

/** The sources under a temporary folder; with `projects`, a solution that owns them and a built file graph. */
async function createFixture(sources: Sources, projects?: Record<string, string[]>): Promise<Fixture> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-925-'));
    for (const [rel, lines] of Object.entries(sources)) fs.writeFileSync(path.join(root, rel), lines.join('\r\n'));
    const savedSm = holder.instance;
    const savedLibsrc = serverSettings.libsrcPaths;
    const indexer = StructureDeclarationIndexer.getInstance();
    TokenCache.getInstance().clearAllTokens();
    evictIncludeChainIndexes();
    FileRelationshipGraph.getInstance().reset();
    ReferenceCountIndex.getInstance().reset();
    indexer.clearCache();
    serverSettings.libsrcPaths = [root];
    holder.instance = null;

    if (projects) {
        const servers: ClarionProjectServer[] = [];
        const owned: string[] = [];
        for (const [name, files] of Object.entries(projects)) {
            const server = new ClarionProjectServer(name, 'app', root, `{${name}-925}`);
            for (const file of files) {
                server.sourceFiles.push(new ClarionSourcerFileServer(file, file, server));
                owned.push(path.join(root, file));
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
    await indexer.buildIndex(root);

    return {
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

/** References and rename edits, as sorted `file:line`, asked at the first line of `file` that reads `text`. */
async function askAt(fx: Fixture, sources: Sources, file: string, text: string): Promise<Answer> {
    const line = sources[file].indexOf(text);
    assert.ok(line >= 0, `no line "${text}" in ${file}`);
    const position = { line, character: text.length - text.trimStart().length + 1 };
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

/** `file:line` of every line that is a use of the procedure Tally: its prototype, its body, a call. */
function usesOfTally(sources: Sources): string[] {
    const found: string[] = [];
    for (const [file, lines] of Object.entries(sources)) {
        lines.forEach((text, i) => {
            if (text === '  Tally()' || text === '  Tally' || text === '  START(Tally)' || text === 'Tally PROCEDURE()') found.push(`${file}:${i}`);
        });
    }
    return found.sort();
}

const program = (withBoth: boolean): string[] => [
    '  PROGRAM',
    '  MAP',
    "    MODULE('shadow.clw')",
    'Shadow PROCEDURE()',
    'After PROCEDURE()',
    '    END',
    "    MODULE('rtn.clw')",
    'Rtn PROCEDURE()',
    '    END',
    "    MODULE('modlevel.clw')",
    'ModLevel PROCEDURE()',
    '    END',
    "    MODULE('param.clw')",
    'Param PROCEDURE(LONG Tally)',
    '    END',
    ...(withBoth ? ["    MODULE('both.clw')", 'Both PROCEDURE()', '    END'] : []),
    'Tally PROCEDURE()',
    '  END',
    '  CODE',
    '  Tally()',
    '',
    'Tally PROCEDURE()',
    '  CODE',
];
/** Compiled as written (with the body of each procedure the MAP names). */
const SHADOWED: Sources = {
    'prog.clw': program(true),
    // The fixture of the issue: a local of that name, and a later procedure that calls.
    'shadow.clw': ["  MEMBER('prog.clw')", 'Shadow PROCEDURE()', 'Tally LONG', '  CODE', '  Tally = 1', '', 'After PROCEDURE()', '  CODE', '  Tally()'],
    // A routine's local: the procedure's own code calls, the routine holds the data.
    'rtn.clw': ["  MEMBER('prog.clw')", 'Rtn PROCEDURE()', '  CODE', '  Tally()', '  DO R', 'R ROUTINE', '  DATA', 'Tally LONG', '  CODE', '  Tally = 1'],
    // Module data.
    'modlevel.clw': ["  MEMBER('prog.clw')", 'Tally LONG', 'ModLevel PROCEDURE()', 'X LONG', '  CODE', '  Tally = 1', '  X = Tally'],
    // A parameter.
    'param.clw': ["  MEMBER('prog.clw')", 'Param PROCEDURE(LONG Tally)', '  CODE', '  Tally = 1'],
    // The data and calls of the procedure side by side: the calls are the procedure's.
    'both.clw': ["  MEMBER('prog.clw')", 'Both PROCEDURE()', 'Tally LONG', '  CODE', '  Tally = 2', '  Tally()', '  Tally', '  START(Tally)'],
};
const ALL = Object.keys(SHADOWED);

suite('A procedure and data of the same name, with a solution loaded (#925)', () => {
    let fx: Fixture;
    const want = usesOfTally(SHADOWED);
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(SHADOWED, { P: ALL });
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    test('the fixture holds what the tests rely on', () => {
        assert.deepStrictEqual(want, ['both.clw:5', 'both.clw:6', 'both.clw:7', 'prog.clw:18', 'prog.clw:21', 'prog.clw:23', 'rtn.clw:3', 'shadow.clw:8']);
    });

    const FROM: Array<[string, string, string]> = [
        ['prog.clw', '  Tally()', 'the call in the program'],
        ['prog.clw', 'Tally PROCEDURE()', 'the prototype'],
        ['shadow.clw', '  Tally()', 'a call in the module that holds the local'],
    ];
    for (const [file, text, from] of FROM) {
        test(`asked from ${from}: the prototype, the body and the calls; no local, routine, module or parameter data of that name`, async () => {
            const got = await askAt(fx, SHADOWED, file, text);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });
    }

    test('guard: the local variable keeps its declaration and its use, and nothing of the procedure', async () => {
        const got = await askAt(fx, SHADOWED, 'shadow.clw', '  Tally = 1');
        assert.deepStrictEqual(got.refs, ['shadow.clw:2', 'shadow.clw:4'], 'Find All References');
        assert.deepStrictEqual(got.rename, ['shadow.clw:2', 'shadow.clw:4'], 'Rename');
    });

    test('guard: the routine\'s local keeps its declaration and its use', async () => {
        const got = await askAt(fx, SHADOWED, 'rtn.clw', '  Tally = 1');
        assert.deepStrictEqual(got.refs, ['rtn.clw:7', 'rtn.clw:9'], 'Find All References');
        assert.deepStrictEqual(got.rename, ['rtn.clw:7', 'rtn.clw:9'], 'Rename');
    });

    test('guard: the parameter keeps its declaration and its use', async () => {
        const got = await askAt(fx, SHADOWED, 'param.clw', '  Tally = 1');
        assert.deepStrictEqual(got.refs, ['param.clw:1', 'param.clw:3'], 'Find All References');
        assert.deepStrictEqual(got.rename, ['param.clw:1', 'param.clw:3'], 'Rename');
    });
});

// ── The statement forms of a call, scopes that do not leak, and a class member ──────────────

/** A source as [line, is a use of the procedure Tally] pairs. */
type Marked = Array<[string, boolean]>;
const D = false, P = true;
const MARKED: Record<string, Marked> = {
    'prog.clw': [
        ['  PROGRAM', D], ['  MAP', D],
        ["    MODULE('forms.clw')", D], ['Forms PROCEDURE()', D], ['    END', D],
        ["    MODULE('datas.clw')", D], ['Datas PROCEDURE()', D], ['DatasDim PROCEDURE()', D], ['DatasProp PROCEDURE()', D], ['    END', D],
        ["    MODULE('scopes.clw')", D], ['ScA PROCEDURE()', D], ['ScB PROCEDURE()', D], ['ScR PROCEDURE()', D], ['    END', D],
        ["    MODULE('cls.clw')", D], ['UseCls PROCEDURE()', D], ['    END', D],
        ['Tally PROCEDURE()', P], ['  END', D], ['  CODE', D], ['  Tally()', P], ['', D], ['Tally PROCEDURE()', P], ['  CODE', D],
    ],
    // Each statement form compiled beside the local, with the procedure (builds) and without
    // it ("Unknown procedure label").
    'forms.clw': [
        ["  MEMBER('prog.clw')", D], ['Forms PROCEDURE()', D], ['Tally LONG', D], ['C LONG', D], ['  CODE', D],
        ['  Tally = 1', D],
        ['  IF C THEN Tally', P], ['  END', D],
        ['  IF C THEN Tally.', P],
        ['  IF C', D], ['    C = 1', D], ['  ELSE Tally', P], ['  END', D],
        ['  Tally; C = 1', P],
        ['  Tally ; C = 2', P],
        ['  C = 1; Tally', P],
        ['  CASE C', D], ['  OF 1; Tally', P], ['  END', D],
        ['  Tally |', P], ['    ()', D],
        ['  Tally ! a call', P],
        ['  C = Tally', D],
        ['  C = Tally; C = 2', D],
        ['  IF Tally THEN C = 1.', D],
    ],
    // Data in the forms that only data takes.
    'datas.clw': [
        ["  MEMBER('prog.clw')", D],
        ['Datas PROCEDURE()', D], ['Tally GROUP', D], ['F LONG', D], ['  END', D], ['  CODE', D], ['  Tally.F = 1', D],
        ['DatasDim PROCEDURE()', D], ['Tally LONG,DIM(2)', D], ['  CODE', D], ['  Tally[1] = 1', D],
        ['DatasProp PROCEDURE()', D], ['Tally LONG', D], ['  CODE', D], ["  Tally{PROP:Text} = 'x'", D],
    ],
    // A local in one procedure, a routine's data: neither hides a use elsewhere in the file.
    // `ADDRESS(Tally)` is the procedure only where no data of that name is in scope.
    'scopes.clw': [
        ["  MEMBER('prog.clw')", D],
        ['ScA PROCEDURE()', D], ['Tally LONG', D], ['  CODE', D], ['  Tally = 1', D],
        ['ScB PROCEDURE()', D], ['A LONG', D], ['  CODE', D], ['  A = ADDRESS(Tally)', P],
        ['ScR PROCEDURE()', D], ['A LONG', D], ['  CODE', D], ['  A = ADDRESS(Tally) ! own code', P], ['  DO R1', D], ['  DO R2', D],
        ['R1 ROUTINE', D], ['  DATA', D], ['Tally LONG', D], ['  CODE', D], ['  Tally = 2', D],
        ['R2 ROUTINE', D], ['  DATA', D], ['B LONG', D], ['  CODE', D], ['  B = ADDRESS(Tally)', P],
    ],
    // Module data and a class member of that name.
    'cls.clw': [
        ["  MEMBER('prog.clw')", D],
        ['Tally LONG', D],
        ['Holder CLASS', D], ['Tally LONG', D], ['Bump PROCEDURE()', D], ['  END', D],
        ['UseCls PROCEDURE()', D], ['  CODE', D], ['  Tally = 1', D], ['  Holder.Tally = 2', D], ['  Tally()', P],
        ['Holder.Bump PROCEDURE()', D], ['  CODE', D], ['  SELF.Tally = 3', D], ['  Tally()', P],
    ],
};
const FORMS: Sources = Object.fromEntries(Object.entries(MARKED).map(([file, lines]) => [file, lines.map(l => l[0])]));
const FORMS_USES = Object.entries(MARKED).flatMap(([file, lines]) => lines.flatMap((l, i) => l[1] ? [`${file}:${i}`] : [])).sort();
const lineOf = (file: string, text: string) => `${file}:${FORMS[file].indexOf(text)}`;

suite('A call of a procedure beside data of the same name, in every statement form (#925)', () => {
    let fx: Fixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(FORMS, { P: Object.keys(FORMS) });
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    for (const [text, from] of [['  Tally()', 'the call in the program'], ['Tally PROCEDURE()', 'the prototype']]) {
        test(`asked from ${from}: a call after THEN, ELSE or \`;\`, or ended by \`;\`, \`.\`, \`|\` or a comment, is listed; data is not`, async () => {
            const got = await askAt(fx, FORMS, 'prog.clw', text);
            assert.deepStrictEqual(got.refs, FORMS_USES, 'Find All References');
            assert.deepStrictEqual(got.rename, FORMS_USES, 'Rename');
        });
    }

    test('a request started on the local lists the data and none of the procedure\'s calls beside it', async () => {
        const want = ['Tally LONG', '  Tally = 1', '  C = Tally', '  C = Tally; C = 2', '  IF Tally THEN C = 1.'].map(t => lineOf('forms.clw', t)).sort();
        const got = await askAt(fx, FORMS, 'forms.clw', '  Tally = 1');
        assert.deepStrictEqual(got.refs, want, 'Find All References');
        assert.deepStrictEqual(got.rename, want, 'Rename');
    });

    test('a request started on the module data: in its file, the data, and neither the procedure\'s calls nor an access of the class member', async () => {
        // Checked in the data's own file only, and by line: the search of module data also
        // runs over the sibling modules, and it lists the class member's declaration (line 3).
        // Neither is this issue's.
        const got = await askAt(fx, FORMS, 'cls.clw', '  Tally = 1');
        for (const [what, list] of [['Find All References', got.refs], ['Rename', got.rename as string[]]] as Array<[string, string[]]>) {
            const here = list.filter(l => l.startsWith('cls.clw:'));
            for (const line of [1, 8]) assert.ok(here.includes(`cls.clw:${line}`), `${what}: the data at line ${line}`);
            for (const line of [9, 10, 13, 14]) assert.ok(!here.includes(`cls.clw:${line}`), `${what}: line ${line} is not the module data`);
        }
    });
});

// ── Data alone on a line is still data: a continued line, a split assignment ────────────────

const SPLIT: Sources = {
    'prog.clw': [
        '  PROGRAM', '  MAP', "    MODULE('split.clw')", 'Split PROCEDURE()', 'QUse PROCEDURE()', '    END',
        'Tally PROCEDURE()', '  END', '  CODE', '  Tally()', '', 'Tally PROCEDURE()', '  CODE',
    ],
    'split.clw': [
        "  MEMBER('prog.clw')",
        'Split PROCEDURE()',
        'Tally LONG',
        '  CODE',
        '  Tally |',            // 4: an assignment split over two lines
        '    = 5',
        '  Tally()',            // 6: the procedure
        'QUse PROCEDURE()',
        'Tally QUEUE',          // 8
        'F LONG',
        '  END',
        'Other GROUP',
        'F LONG',
        '  END',
        'C LONG',
        '  CODE',
        '  FREE(Tally)',        // 16
        '  ADD( |',
        '    Tally |',          // 18: alone on a continued line
        '    )',
        '  IF C THEN Other = |',
        '    Tally.',           // 21: alone, before the terminating period
        '  Tally.F = 1',        // 22
        '  Tally = Other',      // 23
    ],
};

suite('Data alone on a line beside a procedure of the same name (#925)', () => {
    let fx: Fixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(SPLIT, { P: Object.keys(SPLIT) });
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    test('the procedure: its prototype, body and calls; not the split assignment or the queue on a continued line', async () => {
        const want = ['prog.clw:11', 'prog.clw:6', 'prog.clw:9', 'split.clw:6'];
        const got = await askAt(fx, SPLIT, 'prog.clw', '  Tally()');
        assert.deepStrictEqual(got.refs, want, 'Find All References');
        assert.deepStrictEqual(got.rename, want, 'Rename');
    });

    test('a local QUEUE keeps every use: alone on a continued line, before a terminating period, as a receiver', async () => {
        const want = ['split.clw:16', 'split.clw:18', 'split.clw:21', 'split.clw:22', 'split.clw:23', 'split.clw:8'];
        const got = await askAt(fx, SPLIT, 'split.clw', '  Tally = Other');
        assert.deepStrictEqual(got.refs, want, 'Find All References');
        assert.deepStrictEqual(got.rename, want, 'Rename');
    });

    test('a local keeps the assignment split over two lines, and not the call beside it', async () => {
        const want = ['split.clw:2', 'split.clw:4'];
        const got = await askAt(fx, SPLIT, 'split.clw', '  Tally |');
        assert.deepStrictEqual(got.refs, want, 'Find All References');
        assert.deepStrictEqual(got.rename, want, 'Rename');
    });
});

// Without a solution the modules are searched on reach alone (#923), where a hit is listed
// only when it resolves to the declaration: a call beside data of that name is not listed
// there (both.clw is left out), which loses a use and never lists the data.
const LOOSE: Sources = { ...SHADOWED, 'prog.clw': program(false) };
delete LOOSE['both.clw'];

suite('A procedure and data of the same name, with no solution loaded (#925)', () => {
    let fx: Fixture;
    const want = usesOfTally(LOOSE);
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createFixture(LOOSE);
    });
    suiteTeardown(async () => {
        await fx.dispose();
        setServerInitialized(false);
    });

    for (const [file, text, from] of [['prog.clw', '  Tally()', 'the call in the program'], ['shadow.clw', '  Tally()', 'a call in the module that holds the local']]) {
        test(`asked from ${from}: the prototype, the body and the calls; no data of that name`, async () => {
            const got = await askAt(fx, LOOSE, file, text);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        });
    }
});
