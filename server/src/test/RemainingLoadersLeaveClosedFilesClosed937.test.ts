import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { HoverFormatter } from '../providers/hover/HoverFormatter';
import { VariableHoverResolver } from '../providers/hover/VariableHoverResolver';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { SignatureHelpProvider } from '../providers/SignatureHelpProvider';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { IncludeVerifier } from '../utils/IncludeVerifier';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { SolutionManager } from '../solution/solutionManager';
import { setServerInitialized } from '../serverState';
import { serverSettings } from '../serverSettings';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — the lookups that still made a plain document for a file the editor does not have
 * open, and so left it in the open-document map (the one getAllCachedUris lists, never checked
 * against the file's date and never bounded): the interface named in IMPLEMENTS, a call whose
 * prototype is in a file the MAP INCLUDEs, a label of the equates file, a procedure with only
 * a body, a LIKE of a global, the missing-include check and signature help. Each answers what
 * it answered, and registers nothing.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        "  INCLUDE('widget.inc'),ONCE",
        '  MAP',
        "    MODULE('modtwo.clw')",
        'Second PROCEDURE(LONG pValue),LONG',
        '    END',
        '  END',
        'BaseCount    LONG',
        'CopyCount    LIKE(BaseCount)',
        'ChainCount   LIKE(CopyCount)',
        '  CODE',
        '  Second(1)',
    ],
    'protos.inc': [
        "    MODULE('helper.clw')",
        'Helper PROCEDURE(LONG pValue),LONG',
        'Helper PROCEDURE(STRING pText, LONG pWidth),LONG',
        '    END',
    ],
    'widget.inc': [
        "Widget       CLASS,TYPE,MODULE('widget.clw')",
        'Spin           PROCEDURE()',
        '             END',
    ],
    'gadget.inc': [
        "Gadget       CLASS,TYPE,MODULE('gadget.clw')",
        'Turn           PROCEDURE()',
        '             END',
    ],
    'gizmo.inc': [
        "Gizmo        CLASS,TYPE,MODULE('gizmo.clw')",
        'Push           PROCEDURE()',
        '             END',
    ],
    'outer.inc': [
        "  INCLUDE('inner.inc'),ONCE",
    ],
    'inner.inc': [
        'IShape       INTERFACE',
        'Area           PROCEDURE(),LONG',
        '             END',
    ],
    'parts.inc': [
        'Part   &Gadget',
        'Extra  &Gizmo',
    ],
    'equates.clw': [
        'TopLevel     EQUATE(3)',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        "    INCLUDE('protos.inc')",
        '  END',
        'First PROCEDURE()',
        'Got    LONG',
        'Spare  &Widget',
        'Odd    &Gizmo',
        'Round  CLASS,IMPLEMENTS(IShape)',
        '       END',
        '  CODE',
        "  Got = Helper('two', 2)",
        '  Got = ChainCount',
        '  Lonely()',
        '  Got = Second(',
    ],
    'modtwo.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Second PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
    ],
    'modthree.clw': [
        "  MEMBER('prog.clw')",
        "  INCLUDE('outer.inc'),ONCE",
        '  MAP',
        '  END',
        'Third PROCEDURE()',
        'Oval   CLASS,IMPLEMENTS(IShape)',
        '       END',
        '  CODE',
    ],
    'modfour.clw': [
        "  MEMBER('prog.clw')",
        "  INCLUDE('gadget.inc'),ONCE",
        "  INCLUDE('parts.inc'),ONCE",
        '  MAP',
        '  END',
        'Fourth PROCEDURE()',
        '  CODE',
    ],
    'lonely.inc': [
        'Lonely PROCEDURE()',
        '  CODE',
    ],
    'helper.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Helper PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
        'Helper PROCEDURE(STRING pText, LONG pWidth)',
        '  CODE',
        '  RETURN 0',
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw', 'modthree.clw', 'modfour.clw', 'helper.clw'] };

const cache = () => TokenCache.getInstance();
const openMap = () => cache().getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()).sort();
/** A card with its links cut down to the file name, the folder being a temporary one. */
const card = (hover: unknown): string | null => {
    const contents = (hover as { contents?: { value?: string } } | null)?.contents;
    return contents?.value === undefined ? null : contents.value.replace(/\(file:\/\/\/[^)]*\/([^/)]+)\)/g, '($1)');
};
const targets = (found: unknown): string => {
    const list = Array.isArray(found) ? found : found ? [found] : [];
    return list.map((l: any) => `${path.basename(decodeURIComponent(l.uri ?? l.targetUri)).toLowerCase()}:${(l.range ?? l.targetSelectionRange).start.line}`).join(', ');
};
const at = (file: string, on: string, word: string) => {
    const line = SOURCES[file].findIndex(text => text.includes(on));
    assert.ok(line >= 0, on);
    return { line, character: SOURCES[file][line].indexOf(word, SOURCES[file][line].indexOf(on)) + 1 };
};
const text = (file: string) => SOURCES[file].join('\r\n');

suite('The remaining lookups into a closed file leave it out of the open-document map (#937)', () => {
    let fx: ReferencesFixture;
    let root: string;
    let savedRedirectionFile: string;

    setup(async () => {
        setServerInitialized(true);
        savedRedirectionFile = serverSettings.redirectionFile;
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        IncludeVerifier.getInstance().clearCache();
        root = '';
    });
    teardown(async () => {
        serverSettings.redirectionFile = savedRedirectionFile;
        IncludeVerifier.getInstance().clearCache();
        await fx.dispose();
    });

    const open = (file: string) => {
        const doc = fx.open(file);
        root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        return doc;
    };
    /** The file as the editor holds it with an edit that is not saved. */
    const openEdited = (file: string, edited: string) => {
        const doc = TextDocument.create(`file:///${path.join(root, file).replace(/\\/g, '/')}`, 'clarion', 2, edited);
        cache().getTokens(doc);
        return doc;
    };
    const missingIncludes = async (doc: TextDocument) => {
        (SolutionManager.getInstance() as unknown as { getProjectCwprojForFile: () => null }).getProjectCwprojForFile = () => null;
        // The check waits for the structure index, which is built where a redirection file is configured.
        fs.writeFileSync(path.join(root, 'test.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        serverSettings.redirectionFile = 'test.red';
        await StructureDeclarationIndexer.getInstance().getOrBuildIndex(root);
        return (await DiagnosticProvider.validateMissingIncludes(cache().getTokens(doc), doc)).map(d => String(d.message)).sort();
    };
    const signatures = async (doc: TextDocument) => {
        const line = SOURCES['modone.clw'].findIndex(l => l.includes('Second('));
        const help = await new SignatureHelpProvider().provideSignatureHelp(doc, { line, character: SOURCES['modone.clw'][line].length });
        return (help?.signatures ?? []).map(s => s.label);
    };

    const INTERFACE_WALKED = '```clarion\nIShape INTERFACE\n  Area\nEND\n```\n\n*Interface — defines a contract implemented by classes.*\n\n' +
        '**1 class implements this interface in this file:**\n- `Oval` — [modthree.clw:6](modthree.clw#L6)';
    const INTERFACE_INDEXED = '```clarion\nIShape INTERFACE\n  Area\nEND\n```\n\n*Interface — defines a contract implemented by classes.*\n\n' +
        '**1 class implements this interface in this file:**\n- `Round` — [modone.clw:9](modone.clw#L9)';

    test('hover on the interface in IMPLEMENTS, found in an INCLUDE of an INCLUDE: the same card, nothing registered', async () => {
        const doc = open('modthree.clw');
        const hover = await new HoverProvider().provideHover(doc, at('modthree.clw', 'Oval   CLASS', 'IShape'));
        assert.strictEqual(card(hover), INTERFACE_WALKED);
        assert.deepStrictEqual(openMap(), ['modthree.clw']);
    });

    test('hover on the interface in IMPLEMENTS, found by the structure index: the same card, nothing registered', async () => {
        // The index is built on demand only where a redirection file is configured.
        serverSettings.redirectionFile = 'test.red';
        const doc = open('modone.clw');
        const hover = await new HoverProvider().provideHover(doc, at('modone.clw', 'Round  CLASS', 'IShape'));
        assert.strictEqual(card(hover), INTERFACE_INDEXED);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('Go to Definition on that interface: the same target, nothing registered', async () => {
        const doc = open('modthree.clw');
        const found = await new DefinitionProvider().provideDefinition(doc, at('modthree.clw', 'Oval   CLASS', 'IShape'));
        assert.strictEqual(targets(found), 'inner.inc:0');
        assert.deepStrictEqual(openMap(), ['modthree.clw']);
    });

    test('hover on a call whose prototype is one of two in a file the MAP INCLUDEs: the same card, nothing registered', async () => {
        const doc = open('modone.clw');
        const hover = await new HoverProvider().provideHover(doc, at('modone.clw', "Helper('two', 2)", 'Helper'));
        assert.strictEqual(card(hover), '**Helper** (Procedure)\n\n```clarion\nHelper PROCEDURE(STRING pText, LONG pWidth),LONG\n```\n[protos.inc:3](protos.inc#L3) → [helper.clw:7](helper.clw#L7)');
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('hover on a label of the equates file, with no cross-file cache: the same card, nothing registered', async () => {
        const doc = open('modone.clw');
        const equatesPath = path.join(root, 'equates.clw');
        (SolutionManager.getInstance() as unknown as { getEquatesPath: () => string }).getEquatesPath = () => equatesPath;
        const scope = new ScopeAnalyzer(cache(), SolutionManager.getInstance());
        const resolver = new VariableHoverResolver(new HoverFormatter(scope), scope, cache());
        const hover = await resolver.findInIncludesAndEquates('TopLevel', cache().getTokens(doc), doc);
        assert.strictEqual(card(hover), '**TopLevel** — `EQUATE`\n\n🌍 Global constant\n\n**TopLevel** = `3`\n\n```clarion\nTopLevel     EQUATE(3)\n```\n[equates.clw:1](equates.clw#L1)');
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('a procedure with only a body, in a file on the search path: the same card and target, nothing registered', async () => {
        const doc = open('modone.clw');
        const position = at('modone.clw', 'Lonely()', 'Lonely');
        const hover = await new HoverProvider().provideHover(doc, position);
        const implementation = await new ImplementationProvider().provideImplementation(doc, position);
        assert.strictEqual(card(hover), '**Lonely** (Procedure)\n\n```clarion\nLonely PROCEDURE()\n```\n[lonely.inc:1](lonely.inc#L1)');
        assert.strictEqual(targets(implementation), 'lonely.inc:0');
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('what a LIKE of a LIKE declared in a closed file is: the same answer, nothing registered', async () => {
        open('modone.clw');
        const scope = new ScopeAnalyzer(cache(), SolutionManager.getInstance());
        const resolver = new VariableHoverResolver(new HoverFormatter(scope), scope, cache());
        const line = SOURCES['prog.clw'].findIndex(l => l.startsWith('ChainCount'));
        const like = await resolver.likeFor(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`, line);
        assert.deepStrictEqual(like, { written: 'LIKE(CopyCount)', resolved: 'LONG' });
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('the missing-include check of a MEMBER module reads its PROGRAM: the same warnings, nothing registered', async () => {
        const doc = open('modone.clw');
        const messages = await missingIncludes(doc);
        assert.deepStrictEqual(messages, ["'Gizmo' is defined in 'gizmo.inc' which is not included."]);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('the missing-include check of an included file reads the module that includes it: the same warnings, nothing registered', async () => {
        const doc = open('parts.inc');
        const messages = await missingIncludes(doc);
        assert.deepStrictEqual(messages, ["'Gizmo' is defined in 'gizmo.inc' which is not included."]);
        assert.deepStrictEqual(openMap(), ['parts.inc']);
    });

    test('the missing-include check reads a PROGRAM open with an unsaved edit as the editor holds it', async () => {
        const doc = open('modone.clw');
        openEdited('prog.clw', text('prog.clw').replace("  INCLUDE('widget.inc'),ONCE", '  ! not included'));
        const messages = await missingIncludes(doc);
        assert.deepStrictEqual(messages, ["'Gizmo' is defined in 'gizmo.inc' which is not included.", "'Widget' is defined in 'widget.inc' which is not included."]);
        assert.deepStrictEqual(openMap(), ['modone.clw', 'prog.clw']);
        assert.strictEqual(cache().getDocumentText(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`)?.includes('! not included'), true, 'the editor\'s text is kept');
    });

    test('the missing-include check reads an including module open with an unsaved edit as the editor holds it', async () => {
        const doc = open('parts.inc');
        openEdited('modfour.clw', text('modfour.clw').replace("  INCLUDE('gadget.inc'),ONCE", '  ! not included'));
        const messages = await missingIncludes(doc);
        assert.deepStrictEqual(messages, ["'Gadget' is defined in 'gadget.inc' which is not included.", "'Gizmo' is defined in 'gizmo.inc' which is not included."]);
        assert.deepStrictEqual(openMap(), ['modfour.clw', 'parts.inc']);
        assert.strictEqual(cache().getDocumentText(`file:///${path.join(root, 'modfour.clw').replace(/\\/g, '/')}`)?.includes('! not included'), true, 'the editor\'s text is kept');
    });

    test('the missing-include check run again sees an edit made in the open PROGRAM, the module unchanged', async () => {
        const doc = open('modone.clw');
        const withoutInclude = text('prog.clw').replace("  INCLUDE('widget.inc'),ONCE", '  ! not included');
        openEdited('prog.clw', withoutInclude);
        assert.deepStrictEqual(await missingIncludes(doc), [
            "'Gizmo' is defined in 'gizmo.inc' which is not included.",
            "'Widget' is defined in 'widget.inc' which is not included.",
        ]);
        // The INCLUDE is typed into the PROGRAM's buffer; nothing is saved and the module is as it was.
        cache().getTokens(TextDocument.create(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`, 'clarion', 3,
            withoutInclude.replace('  ! not included', "  INCLUDE('widget.inc'),ONCE")));
        assert.deepStrictEqual(await missingIncludes(doc), ["'Gizmo' is defined in 'gizmo.inc' which is not included."]);
    });

    test('the missing-include check run again sees an edit made in the open including module', async () => {
        const doc = open('parts.inc');
        const withoutInclude = text('modfour.clw').replace("  INCLUDE('gadget.inc'),ONCE", '  ! not included');
        openEdited('modfour.clw', withoutInclude);
        assert.deepStrictEqual(await missingIncludes(doc), [
            "'Gadget' is defined in 'gadget.inc' which is not included.",
            "'Gizmo' is defined in 'gizmo.inc' which is not included.",
        ]);
        cache().getTokens(TextDocument.create(`file:///${path.join(root, 'modfour.clw').replace(/\\/g, '/')}`, 'clarion', 3,
            withoutInclude.replace('  ! not included', "  INCLUDE('gadget.inc'),ONCE")));
        assert.deepStrictEqual(await missingIncludes(doc), ["'Gizmo' is defined in 'gizmo.inc' which is not included."]);
    });

    test('a class asked about again sees an edit made in the open PROGRAM, with the parent memo held', async () => {
        const doc = open('modone.clw');
        const verifier = IncludeVerifier.getInstance();
        const withoutInclude = text('prog.clw').replace("  INCLUDE('widget.inc'),ONCE", '  ! not included');
        openEdited('prog.clw', withoutInclude);
        assert.strictEqual(await verifier.isClassIncluded('widget.inc', doc), false);
        cache().getTokens(TextDocument.create(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`, 'clarion', 3,
            withoutInclude.replace('  ! not included', "  INCLUDE('widget.inc'),ONCE")));
        assert.strictEqual(await verifier.isClassIncluded('widget.inc', doc), true);
    });

    test('the missing-include check keeps no text of the documents it read', async () => {
        const doc = open('modone.clw');
        await missingIncludes(doc);
        // What the verifier keeps by name: lists read from file paths. A list parsed from a
        // document is kept against the document itself, so it pins neither the document nor
        // its text once the closed-file cache has let the file go.
        const kept = (IncludeVerifier.getInstance() as unknown as { includeCache: Map<string, Record<string, unknown>> }).includeCache;
        const holdingText = [...kept].filter(([, entry]) => Object.values(entry).some(v => typeof v === 'string')).map(([key]) => path.basename(key));
        assert.deepStrictEqual(holdingText, []);
        assert.deepStrictEqual([...kept.keys()].filter(key => !key.startsWith('path:')), []);
    });

    test('a document\'s INCLUDE list is parsed once for the document at a version, again at another version, again after a clear', async () => {
        const doc = open('modone.clw');
        const verifier = IncludeVerifier.getInstance() as unknown as {
            parseIncludes: (document: TextDocument) => Promise<unknown[]>;
            getIncludesForFile: (document: TextDocument) => Promise<unknown[]>;
            clearCache: () => void;
        };
        const parse = verifier.parseIncludes;
        let parses = 0;
        verifier.parseIncludes = function (this: unknown, document: TextDocument) {
            if (document === doc) parses++;
            return parse.call(this, document);
        };
        try {
            const first = await verifier.getIncludesForFile(doc);
            assert.strictEqual(await verifier.getIncludesForFile(doc), first, 'the same list is answered');
            assert.strictEqual(parses, 1, 'the same document at the same version is parsed once');

            // The same object with another version: the list held is of a text it no longer has.
            TextDocument.update(doc, [{ text: doc.getText() }], doc.version + 1);
            await verifier.getIncludesForFile(doc);
            assert.strictEqual(parses, 2, 'a new version is parsed again');
            await verifier.getIncludesForFile(doc);
            assert.strictEqual(parses, 2, 'and once only');

            verifier.clearCache();
            await verifier.getIncludesForFile(doc);
            assert.strictEqual(parses, 3, 'a full clear drops the lists kept against documents');
        } finally {
            // The stub shadows the method on the instance; removing it gives the method back.
            delete (verifier as { parseIncludes?: unknown }).parseIncludes;
        }
    });

    test('signature help for a procedure of the PROGRAM\'s MAP: the same signature, nothing registered', async () => {
        const doc = open('modone.clw');
        const labels = await signatures(doc);
        assert.deepStrictEqual(labels, ['Second(LONG pValue)']);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('signature help sees the closed PROGRAM changed on disk, with no watched-file event', async () => {
        const doc = open('modone.clw');
        const before = await signatures(doc);
        const file = path.join(root, 'prog.clw');
        fs.writeFileSync(file, text('prog.clw').replace('Second PROCEDURE(LONG pValue),LONG', 'Second PROCEDURE(LONG pValue, LONG pMore),LONG'));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(file, later, later);
        // The cache trusts a date it has looked at for a short while; with no watched-file
        // event the change is seen once that has passed.
        const realNow = Date.now;
        Date.now = () => realNow() + 60_000;
        try {
            const after = await signatures(doc);
            assert.deepStrictEqual(before, ['Second(LONG pValue)']);
            assert.deepStrictEqual(after, ['Second(LONG pValue, LONG pMore)']);
            assert.deepStrictEqual(openMap(), ['modone.clw']);
        } finally {
            Date.now = realNow;
        }
    });
});
