/**
 * #922 - navigation reaches a procedure whose name holds a colon.
 *
 * One program and one MEMBER module call a plain procedure and a colon-named one side by side,
 * in each arrangement a prototype and a body can take: prototyped in the program's own MAP, in
 * a MODULE block of that MAP, in a file the MAP INCLUDEs, in a library include nobody includes
 * (a MODULE block, reached through the procedure index), and a body nothing prototypes in an
 * include on the search path. Go to Definition, hover, Go to Implementation, Find All
 * References and Rename are asked at each call. The colon name must answer what the plain name
 * beside it answers, and the five must name the same declaration.
 *
 * A colon is legal in any label (help: Declaration and Statement Labels); #912 built the
 * prototype and body forms used here on Clarion 10.
 *
 * The fixture's project owns every file in its folder, so the reference search reaches each
 * caller. A declaring include that no project owns is a different search set, for a plain name
 * as much as a colon one, and is not what these tests are about.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TokenCache } from '../TokenCache';
import { serverSettings } from '../serverSettings';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { setServerInitialized } from '../serverState';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

/** [arrangement, plain name, colon name]. */
const PAIRS: Array<[string, string, string]> = [
    ['prototype in the program\'s own MAP', 'OwnP', 'Own:C'],
    ['prototype in a MODULE block of the MAP', 'ModP', 'Mod:C'],
    ['prototype in a file the MAP INCLUDEs', 'IncP', 'Inc:C'],
    ['MODULE prototype in a library include nobody includes', 'LibP', 'Lib:C'],
    ['body nothing prototypes, in an include on the search path', 'BodyP', 'Body:C'],
];
const CALLS = PAIRS.flatMap(([, plain, colon]) => [plain, colon]);

/** Data that shares its exact name with a procedure body in guards.inc, and a word nothing declares. */
const DATA_USES = ['Glo:Var = 1', "Cus:Name = 'x'", 'Que:Fld = 1'];

/** The other shapes a procedure is named in, and a string slice, whose colon joins two words. */
const SHAPES = ['  START(Own:C)', '  Own:C', "  Buf[First:OwnP()] = ''"];

const FILES: Record<string, string[]> = {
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
        'Glo:Var   LONG',
        'CusRec    GROUP,PRE(Cus)',
        'Name        STRING(20)',
        '          END',
        '  CODE',
        ...CALLS.map(c => `  ${c}()`),
        '',
        'OwnP PROCEDURE()',
        '  CODE',
        'Own:C PROCEDURE()',
        '  CODE',
    ],
    'mapinc.inc': ["    MODULE('incmod.clw')", 'IncP PROCEDURE()', 'Inc:C PROCEDURE()', '    END'],
    'incmod.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'IncP PROCEDURE()', '  CODE', 'Inc:C PROCEDURE()', '  CODE'],
    'mod.clw': ["  MEMBER('prog.clw')", '  MAP', '  END', 'ModP PROCEDURE()', '  CODE', 'Mod:C PROCEDURE()', '  CODE'],
    'lib.inc': ["  MODULE('libmod.clw')", 'LibP PROCEDURE()', 'Lib:C PROCEDURE()', '  END'],
    'libmod.clw': ['  MEMBER()', '  MAP', '  END', 'LibP PROCEDURE()', '  CODE', 'Lib:C PROCEDURE()', '  CODE'],
    'bodies.inc': ['BodyP PROCEDURE()', '  CODE', 'Body:C PROCEDURE()', '  CODE'],
    // Procedures spelled exactly like the data the callers use. Nothing includes this file, so
    // only the procedure index knows them, and nothing proves a caller cannot reach it.
    'guards.inc': ['Glo:Var PROCEDURE()', '  CODE', 'Cus:Name PROCEDURE()', '  CODE', 'Que:Fld PROCEDURE()', '  CODE'],
    'caller.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'ModQ      QUEUE,PRE(Que)',
        'Fld         LONG',
        '          END',
        'Caller PROCEDURE()',
        '  CODE',
        ...CALLS.map(c => `  ${c}()`),
        ...DATA_USES.map(u => `  ${u}`),
        '  No:Such()',
        ...SHAPES,
    ],
};

/** `file:line` of the nth line (0-based) of a file that reads exactly `text`. */
function at(file: string, text: string, nth = 0): string {
    let seen = 0;
    for (let i = 0; i < FILES[file].length; i++) {
        if (FILES[file][i] === text && seen++ === nth) return `${file}:${i}`;
    }
    throw new Error(`no line "${text}" (#${nth}) in ${file}`);
}

/** Every indented line of a source file that names the procedure: its uses, not its declarations. */
function uses(name: string): string[] {
    const word = new RegExp(`(^|\\W)${name}([^\\w:]|$)`);
    const found: string[] = [];
    for (const [file, lines] of Object.entries(FILES)) {
        lines.forEach((text, i) => { if (/^\s/.test(text) && word.test(text)) found.push(`${file}:${i}`); });
    }
    return found;
}

interface Answers { f12: string[]; hover: string[] | null; impl: string[]; refs: string[]; rename: string[] | 'refused' }

suite('A procedure whose name holds a colon, through the five navigation features (#922)', () => {
    let fx: DiskSolution;
    const docs = new Map<string, TextDocument>();
    const memo = new Map<string, Promise<Answers>>();

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = createDiskSolution(FILES);
        await StructureDeclarationIndexer.getInstance().buildIndex(fx.root);
        for (const file of ['prog.clw', 'caller.clw']) docs.set(file, fx.open(file));
    });
    suiteTeardown(async () => {
        await (StructureDeclarationIndexer.getInstance() as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        fx.dispose();
        setServerInitialized(false);
    });

    const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
    const shown = (locations: Array<{ file: string; line: number }>) => locations.map(l => `${path.basename(l.file)}:${l.line}`);

    /** The five answers for the word starting at `column` of a line, the cursor `offset` characters in. */
    function ask(file: string, lineText: string, word: string, offset = 1): Promise<Answers> {
        const key = `${file}|${lineText}|${word}|${offset}`;
        let pending = memo.get(key);
        if (!pending) {
            pending = (async () => {
                const doc = docs.get(file)!;
                const line = FILES[file].indexOf(lineText);
                assert.ok(line >= 0, `no line "${lineText}" in ${file}`);
                const position = { line, character: lineText.indexOf(word) + offset };
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const hover = await new HoverProvider().provideHover(doc, position);
                const impl = await new ImplementationProvider().provideImplementation(doc, position);
                const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
                let rename: Answers['rename'];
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
                return {
                    f12: shown(definitionLocations(def)),
                    hover: hover ? shown(hoverLocations(hover)) : null,
                    impl: shown(definitionLocations(impl)),
                    refs: (refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(),
                    rename,
                };
            })();
            memo.set(key, pending);
        }
        return pending;
    }
    const call = (file: string, name: string, offset = 1) => ask(file, `  ${name}()`, name, offset);

    /** What every feature must answer for a procedure, by arrangement. */
    function expected(name: string): Answers {
        const proto = `${name} PROCEDURE()`;
        const calls = uses(name);
        const whole = (prototype: string, body: string): Answers => ({
            f12: [prototype], hover: [prototype, body], impl: [body],
            refs: [...calls, prototype, body].sort(), rename: [...calls, prototype, body].sort(),
        });
        switch (name.slice(0, 3)) {
            case 'Own': return whole(at('prog.clw', proto, 0), at('prog.clw', proto, 1));
            case 'Mod': return whole(at('prog.clw', proto), at('mod.clw', proto));
            case 'Inc': return whole(at('mapinc.inc', proto), at('incmod.clw', proto));
            case 'Lib': return whole(at('lib.inc', proto), at('libmod.clw', proto));
            default: {
                // A body nothing prototypes: Go to Definition opens it, and since #929 the card
                // is built from it and Go to Implementation opens it too.
                const body = at('bodies.inc', proto);
                return { f12: [body], hover: [body], impl: [body], refs: [...calls, body].sort(), rename: [...calls, body].sort() };
            }
        }
    }

    const FEATURES: Array<[keyof Answers, string]> = [
        ['f12', 'Go to Definition'], ['hover', 'hover'], ['impl', 'Go to Implementation'],
        ['refs', 'Find All References'], ['rename', 'Rename'],
    ];

    for (const [arrangement, plain, colon] of PAIRS) {
        for (const file of ['prog.clw', 'caller.clw']) {
            const from = file === 'prog.clw' ? 'the program' : 'a MEMBER module';
            for (const [feature, label] of FEATURES) {
                test(`guard: ${label}, ${arrangement}, plain name called from ${from}`, async () => {
                    assert.deepStrictEqual((await call(file, plain))[feature], expected(plain)[feature]);
                });
                test(`${label}, ${arrangement}, colon name called from ${from}`, async () => {
                    assert.deepStrictEqual((await call(file, colon))[feature], expected(colon)[feature]);
                });
            }
            test(`${arrangement}, colon name called from ${from}: the five name one declaration`, async () => {
                const a = await call(file, colon);
                const detail = JSON.stringify(a);
                assert.strictEqual(a.f12.length, 1, `Go to Definition names one declaration: ${detail}`);
                const declaration = a.f12[0];
                if (a.hover) assert.ok(a.hover.includes(declaration), `the card links it: ${detail}`);
                assert.ok(a.refs.includes(declaration), `references list it: ${detail}`);
                assert.ok(a.refs.includes(at(file, `  ${colon}()`)), `references list the call under the cursor: ${detail}`);
                assert.notStrictEqual(a.rename, 'refused', detail);
                assert.deepStrictEqual(a.rename, a.refs, `rename edits what references list, all of it: ${detail}`);
                if (a.hover && a.hover.length > 1) {
                    assert.deepStrictEqual(a.impl, [a.hover[1]], `Go to Implementation opens the body the card links: ${detail}`);
                }
            });
        }
    }

    test('a body in another file, known to the procedure index alone: the card shows its signature (#929)', async () => {
        for (const name of ['BodyP', 'Body:C']) {
            const doc = docs.get('caller.clw')!;
            const line = FILES['caller.clw'].indexOf(`  ${name}()`);
            const hover = await new HoverProvider().provideHover(doc, { line, character: 3 }) as any;
            assert.ok(String(hover?.contents?.value).includes('```clarion\n' + `${name} PROCEDURE()` + '\n```'), `${name}: ${hover?.contents?.value}`);
            assert.deepStrictEqual((await call('caller.clw', name)).impl, [at('bodies.inc', `${name} PROCEDURE()`)]);
        }
    });

    test('Go to Implementation with the cursor after the colon', async () => {
        for (const [, , colon] of PAIRS) {
            const a = await call('caller.clw', colon, colon.length - 1);
            assert.deepStrictEqual(a.impl, expected(colon).impl, colon);
        }
    });

    test('START(Name) and a bare statement name the colon procedure in every feature', async () => {
        const want = expected('Own:C');
        for (const shape of SHAPES.slice(0, 2)) {
            assert.deepStrictEqual(await ask('caller.clw', shape, 'Own:C'), want, shape);
        }
    });

    test('from the prototype line: Go to Implementation and hover answer as for the plain name', async () => {
        // The first `Name PROCEDURE()` line of prog.clw is the MAP prototype; indexOf finds it.
        const plain = await ask('prog.clw', 'OwnP PROCEDURE()', 'OwnP');
        const colon = await ask('prog.clw', 'Own:C PROCEDURE()', 'Own:C');
        assert.deepStrictEqual(plain.impl, expected('OwnP').impl, 'the plain name it must match');
        assert.deepStrictEqual(colon.impl, expected('Own:C').impl);
        assert.deepStrictEqual(colon.hover?.length, plain.hover?.length, `hover: plain ${JSON.stringify(plain.hover)}, colon ${JSON.stringify(colon.hover)}`);
        const inModule = await ask('prog.clw', 'Mod:C PROCEDURE()', 'Mod:C');
        assert.deepStrictEqual(inModule.impl, expected('Mod:C').impl, 'in a MODULE block');
    });

    test('guard: the word after the colon of a string slice is still its own word', async () => {
        const a = await ask('caller.clw', SHAPES[2], 'OwnP');
        assert.deepStrictEqual(a.impl, expected('OwnP').impl);
    });

    // Guards: data that shares its exact name with an indexed procedure keeps today's answer
    // in every feature, and a colon word nothing declares stays empty.

    const use = (text: string) => ask('caller.clw', `  ${text}`, text.split(' ')[0]);

    test('guard: a global variable spelled like an indexed procedure', async () => {
        const decl = at('prog.clw', 'Glo:Var   LONG');
        const uses = [decl, at('caller.clw', '  Glo:Var = 1')].sort();
        const a = await use(DATA_USES[0]);
        assert.deepStrictEqual(a.f12, [decl]);
        assert.deepStrictEqual(a.hover, [decl]);
        assert.deepStrictEqual(a.impl, []);
        assert.deepStrictEqual(a.refs, uses);
        assert.deepStrictEqual(a.rename, uses);
    });

    test('guard: a prefixed field spelled like an indexed procedure', async () => {
        const decl = at('prog.clw', 'Name        STRING(20)');
        const uses = [decl, at('caller.clw', "  Cus:Name = 'x'")].sort();
        const a = await use(DATA_USES[1]);
        assert.deepStrictEqual(a.f12, [decl]);
        assert.deepStrictEqual(a.hover, [decl]);
        assert.deepStrictEqual(a.impl, []);
        assert.deepStrictEqual(a.refs, uses);
        assert.deepStrictEqual(a.rename, uses);
    });

    test('guard: a module queue field spelled like an indexed procedure', async () => {
        const decl = at('caller.clw', 'Fld         LONG');
        const uses = [decl, at('caller.clw', '  Que:Fld = 1')].sort();
        const a = await use(DATA_USES[2]);
        assert.deepStrictEqual(a.f12, [decl]);
        assert.deepStrictEqual(a.hover, [decl]);
        assert.deepStrictEqual(a.impl, []);
        assert.deepStrictEqual(a.refs, uses);
        assert.deepStrictEqual(a.rename, uses);
    });

    test('guard: a colon word nothing declares stays empty, and rename is refused', async () => {
        const a = await ask('caller.clw', '  No:Such()', 'No:Such');
        assert.deepStrictEqual(a, { f12: [], hover: null, impl: [], refs: [], rename: 'refused' });
    });
});

/**
 * No solution loaded, and a procedure declared in an include that nothing includes: the
 * colon name gives what the plain name beside it gives, and nothing is refused. Since #923
 * that is the declaration and the call the rename started from; before, the search covered
 * the declaring file alone, for any name.
 */
suite('A colon-named procedure in an include nothing includes answers as a plain name (#922)', () => {
    let dir: string;
    let savedLibsrc: string[] = [];
    const indexer = StructureDeclarationIndexer.getInstance();

    const LIB = ['Fn:Co PROCEDURE()', '  CODE', 'FnPlain PROCEDURE()', '  CODE'];
    const HOST = ['  PROGRAM', '  MAP', '  END', '  CODE', '  Fn:Co()', '  FnPlain()'];
    const host = () => TextDocument.create('file:///' + path.join(dir, 'host.clw').replace(/\\/g, '/'), 'clarion', 1, HOST.join('\r\n'));

    suiteSetup(async () => {
        setServerInitialized(true);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colon-rename-922-'));
        fs.writeFileSync(path.join(dir, 'lib.inc'), LIB.join('\r\n'));
        fs.writeFileSync(path.join(dir, 'host.clw'), HOST.join('\r\n'));
        savedLibsrc = serverSettings.libsrcPaths;
        serverSettings.libsrcPaths = [dir];
        indexer.clearCache();
        await indexer.buildIndex(dir);
    });
    suiteTeardown(async () => {
        await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        serverSettings.libsrcPaths = savedLibsrc;
        indexer.clearCache();
        TokenCache.getInstance().clearAllTokens();
        setServerInitialized(false);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    async function rename(name: string): Promise<string[] | string> {
        const position = { line: HOST.indexOf(`  ${name}()`), character: 3 };
        try {
            const renamer = new RenameProvider();
            await renamer.prepareRename(host(), position);
            const edit = await renamer.provideRename(host(), position, 'Renamed');
            const edits: string[] = [];
            for (const change of (edit?.documentChanges ?? []) as any[]) {
                for (const e of change.edits ?? []) edits.push(`${path.basename(decodeURIComponent(change.textDocument.uri)).toLowerCase()}:${e.range.start.line}`);
            }
            return edits.sort();
        } catch (e: any) {
            return `refused: ${e.message}`;
        }
    }

    test('rename of the colon name gives what the plain name gives: the call and the declaration (#923)', async () => {
        assert.deepStrictEqual(await rename('Fn:Co'), ['host.clw:4', 'lib.inc:0']);
    });

    test('guard: Go to Definition still opens the body', async () => {
        const def = await new DefinitionProvider().provideDefinition(host(), { line: 4, character: 3 });
        assert.deepStrictEqual(definitionLocations(def).map(l => `${path.basename(l.file)}:${l.line}`), ['lib.inc:0']);
    });

    test('the plain name beside it: the call and the declaration (#923)', async () => {
        assert.deepStrictEqual(await rename('FnPlain'), ['host.clw:5', 'lib.inc:2']);
    });
});

/**
 * No solution loaded, and code that builds: the program's MAP includes the prototypes, a MEMBER
 * module calls the procedure too. Before the procedure index answered for a colon name, Find
 * All References from the program's call listed the prototype, the body and both calls. The
 * index answer must not narrow that to the files the declaration alone leads to.
 */
suite('References to a colon-named procedure with no solution loaded keep every call (#922)', () => {
    let dir: string;
    let savedLibsrc: string[] = [];
    const indexer = StructureDeclarationIndexer.getInstance();

    const SOURCES: Record<string, string[]> = {
        'lib.inc': ["  MODULE('libmod.clw')", 'Lib:C PROCEDURE()', 'LibP PROCEDURE()', '  END'],
        'libmod.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Lib:C PROCEDURE()', '  CODE', 'LibP PROCEDURE()', '  CODE'],
        'host.clw': ['  PROGRAM', '  MAP', "    INCLUDE('lib.inc'),ONCE", "    MODULE('caller.clw')", 'Caller PROCEDURE', '    END', '  END', '  CODE', '  Lib:C()', '  LibP()'],
        'caller.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Caller PROCEDURE', '  CODE', '  Lib:C()', '  LibP()'],
    };
    const WHOLE = ['caller.clw:5', 'host.clw:8', 'lib.inc:1', 'libmod.clw:3'];
    const open = (file: string) => TextDocument.create('file:///' + path.join(dir, file).replace(/\\/g, '/'), 'clarion', 1, SOURCES[file].join('\r\n'));
    const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;

    suiteSetup(async () => {
        setServerInitialized(true);
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colon-refs-922-'));
        for (const [name, lines] of Object.entries(SOURCES)) fs.writeFileSync(path.join(dir, name), lines.join('\r\n'));
        savedLibsrc = serverSettings.libsrcPaths;
        serverSettings.libsrcPaths = [dir];
        indexer.clearCache();
        await indexer.buildIndex(dir);
    });
    suiteTeardown(async () => {
        await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        serverSettings.libsrcPaths = savedLibsrc;
        indexer.clearCache();
        TokenCache.getInstance().clearAllTokens();
        setServerInitialized(false);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    test('from the program\'s call: the prototype, the body and both calls', async () => {
        const position = { line: SOURCES['host.clw'].indexOf('  Lib:C()'), character: 3 };
        const refs = await new ReferencesProvider().provideReferences(open('host.clw'), position, { includeDeclaration: true });
        assert.deepStrictEqual((refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(), WHOLE);
    });

    test('rename from the program\'s call edits all four', async () => {
        const position = { line: SOURCES['host.clw'].indexOf('  Lib:C()'), character: 3 };
        const edit = await new RenameProvider().provideRename(open('host.clw'), position, 'Renamed');
        const edits: string[] = [];
        for (const change of (edit?.documentChanges ?? []) as any[]) {
            for (const e of change.edits ?? []) edits.push(show(change.textDocument.uri, e.range.start.line));
        }
        assert.deepStrictEqual(edits.sort(), WHOLE);
    });

    test('rename from the MEMBER module\'s call edits all four, for the plain name too (#923)', async () => {
        // The prototype's include, its MODULE target, the program that includes it and the
        // MEMBER module the rename started from.
        const edited = async (name: string) => {
            const position = { line: SOURCES['caller.clw'].indexOf(`  ${name}()`), character: 3 };
            const edit = await new RenameProvider().provideRename(open('caller.clw'), position, 'Renamed');
            const edits: string[] = [];
            for (const change of (edit?.documentChanges ?? []) as any[]) {
                for (const e of change.edits ?? []) edits.push(show(change.textDocument.uri, e.range.start.line));
            }
            return edits.sort();
        };
        assert.deepStrictEqual(await edited('LibP'), ['caller.clw:6', 'host.clw:9', 'lib.inc:2', 'libmod.clw:5'], 'the plain name');
        assert.deepStrictEqual(await edited('Lib:C'), WHOLE);
    });
});

/**
 * Guard. The symbol lookup retries a colon word without its prefix (`Fn:Co` as `Co`) before
 * the procedure index is asked. Where the calling procedure has a local, a parameter or a
 * routine-local named `Co`, the call `Fn:Co()` must still be the procedure in every feature.
 *
 * Go to Definition, hover, references and rename answered this way before the change; only
 * Go to Implementation differs, which opened nothing for any colon name.
 */
suite('guard: a call to Fn:Co where the caller declares a Co (#922)', () => {
    const SOURCE = [
        '  PROGRAM',                              // 0
        '  MAP',                                  // 1
        'Fn:Co PROCEDURE()',                      // 2  prototype
        'WithLocal PROCEDURE()',                  // 3
        'WithParam PROCEDURE(LONG Co)',           // 4
        'WithRoutine PROCEDURE()',                // 5
        '  END',                                  // 6
        '  CODE',                                 // 7
        '',                                       // 8
        'Fn:Co PROCEDURE()',                      // 9  body
        '  CODE',                                 // 10
        '',                                       // 11
        'WithLocal PROCEDURE()',                  // 12
        'Co  LONG',                               // 13
        '  CODE',                                 // 14
        '  Fn:Co()',                              // 15
        '',                                       // 16
        'WithParam PROCEDURE(LONG Co)',           // 17
        '  CODE',                                 // 18
        '  Fn:Co()',                              // 19
        '',                                       // 20
        'WithRoutine PROCEDURE()',                // 21
        '  CODE',                                 // 22
        '  DO Work',                              // 23
        'Work ROUTINE',                           // 24
        '  DATA',                                 // 25
        'Co  LONG',                               // 26
        '  CODE',                                 // 27
        '  Fn:Co()',                              // 28
    ];
    const PROCEDURE = { f12: [2], hover: [2, 9], impl: [9], refs: [2, 9, 15, 19, 28], rename: [2, 9, 15, 19, 28] };
    let fx: DiskSolution;
    let doc: TextDocument;

    suiteSetup(async () => {
        setServerInitialized(true);
        fx = createDiskSolution({ 'prog.clw': SOURCE });
        await StructureDeclarationIndexer.getInstance().buildIndex(fx.root);
        doc = fx.open('prog.clw');
    });
    suiteTeardown(async () => {
        await (StructureDeclarationIndexer.getInstance() as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        fx.dispose();
        setServerInitialized(false);
    });

    async function five(line: number, character: number) {
        const position = { line, character };
        const def = await new DefinitionProvider().provideDefinition(doc, position);
        const hover = await new HoverProvider().provideHover(doc, position);
        const impl = await new ImplementationProvider().provideImplementation(doc, position);
        const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
        let rename: number[] | 'refused';
        try {
            const renamer = new RenameProvider();
            await renamer.prepareRename(doc, position);
            const edit = await renamer.provideRename(doc, position, 'Renamed');
            rename = [];
            for (const change of (edit?.documentChanges ?? []) as any[]) for (const e of change.edits ?? []) rename.push(e.range.start.line);
            rename.sort((a, b) => a - b);
        } catch {
            rename = 'refused';
        }
        return {
            f12: definitionLocations(def).map(l => l.line),
            hover: hover ? hoverLocations(hover).map(l => l.line) : null,
            impl: definitionLocations(impl).map(l => l.line),
            refs: (refs ?? []).map(l => l.range.start.line).sort((a, b) => a - b),
            rename,
        };
    }

    for (const [where, line] of [['a local Co', 15], ['a parameter Co', 19], ['a routine-local Co', 28]] as Array<[string, number]>) {
        test(`${where}, cursor before the colon`, async () => {
            assert.deepStrictEqual(await five(line, 3), PROCEDURE);
        });
        test(`${where}, cursor after the colon`, async () => {
            assert.deepStrictEqual(await five(line, 6), PROCEDURE);
        });
    }
});
