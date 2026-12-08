import * as assert from 'assert';
import * as path from 'path';
import { CodeAction, Diagnostic, Range } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { IntroduceEquateCodeActionProvider, EquateScope } from '../providers/IntroduceEquateCodeActionProvider';
import { MapDeclarationCodeActionProvider } from '../providers/MapDeclarationCodeActionProvider';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #941 — the two quick fixes that read another file: Introduce EQUATE (the PROGRAM a MEMBER
 * module names) and the MAP declaration fixes (the parent file, and every file that declares
 * the procedure). Each made a plain document from the saved file and tokenized it, which left a
 * file the editor does not have open in the open-document map, and for a file that is open
 * replaced what the editor holds with the saved file and placed the edit by the saved file's
 * lines. A closed file is read through the closed-file cache and registers nothing; an open
 * one is read as the editor holds it.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    MODULE('modone.clw')",
        'First PROCEDURE(LONG pValue)',
        '    END',
        '  END',
        'GlobalCount  LONG',
        '  CODE',
        '  First(1)',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE(LONG pValue, LONG pMore)',
        '  CODE',
        "  MESSAGE('hello')",
        'Second PROCEDURE(STRING pText)',
        '  CODE',
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw'] };
/** The PROGRAM with two lines typed under its first and not saved: every line below is two down. */
const EDITED_PROGRAM = [SOURCES['prog.clw'][0], '! typed', '! not saved', ...SOURCES['prog.clw'].slice(1)].join('\r\n');

const cache = () => TokenCache.getInstance();
const name = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();
const openMap = () => cache().getAllCachedUris().map(name).sort();
/** Every edit of an action as `file:line:character "text"`, sorted. */
const edits = (action: CodeAction | undefined): string[] => {
    const out: string[] = [];
    for (const [uri, list] of Object.entries(action?.edit?.changes ?? {})) {
        for (const e of list) out.push(`${name(uri)}:${e.range.start.line}:${e.range.start.character} ${JSON.stringify(e.newText)}`);
    }
    return out.sort();
};

suite('The quick fixes that read another file leave a closed one out of the open-document map (#941)', () => {
    let fx: ReferencesFixture;
    let root: string;

    setup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        root = '';
    });
    teardown(async () => { await fx.dispose(); });

    const uriOf = (file: string) => `file:///${path.join(root, file).replace(/\\/g, '/')}`;
    const open = (file: string) => {
        const doc = fx.open(file);
        root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        return doc;
    };
    /** The PROGRAM as the editor holds it with an edit that is not saved. */
    const openEditedProgram = () => {
        const doc = TextDocument.create(uriOf('prog.clw'), 'clarion', 2, EDITED_PROGRAM);
        cache().getTokens(doc);
        return doc;
    };
    const globalScope = (doc: TextDocument) => {
        const line = SOURCES['modone.clw'].findIndex(l => l.includes("'hello'"));
        const character = SOURCES['modone.clw'][line].indexOf("'hello'") + 1;
        const actions = new IntroduceEquateCodeActionProvider().provideCodeActions(doc, Range.create(line, character, line, character));
        const scopes = (actions[0]?.command?.arguments?.[3] ?? []) as EquateScope[];
        const found = scopes.find(s => s.uri !== undefined);
        return found ? `${found.label} at ${name(found.uri!)}:${found.insertLine}` : null;
    };
    const mapFixes = (doc: TextDocument, code: string, data: unknown) => {
        const diagnostic: Diagnostic = { source: 'clarion', code, data, message: '', range: Range.create(0, 0, 0, 0) };
        return new MapDeclarationCodeActionProvider().provideCodeActions(doc, diagnostic.range, { diagnostics: [diagnostic] });
    };

    test('Introduce EQUATE from a MEMBER module, the PROGRAM closed: the same global scope, nothing registered', () => {
        const doc = open('modone.clw');
        assert.strictEqual(globalScope(doc), 'Global (in prog.clw) at prog.clw:7');
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('Introduce EQUATE, the PROGRAM open with an unsaved edit: placed by the editor\'s text, which is kept', () => {
        const doc = open('modone.clw');
        openEditedProgram();
        const held = cache().getTokensByUri(uriOf('prog.clw'));
        assert.strictEqual(globalScope(doc), 'Global (in prog.clw) at prog.clw:9');
        assert.strictEqual(cache().getTokensByUri(uriOf('prog.clw')), held, 'the open PROGRAM keeps its tokens');
        assert.strictEqual(cache().getDocumentText(uriOf('prog.clw')), EDITED_PROGRAM, 'and the text the editor holds');
        assert.deepStrictEqual(openMap(), ['modone.clw', 'prog.clw']);
    });

    test('Add the missing declaration, the parent closed: the same edit, nothing registered', () => {
        const doc = open('modone.clw');
        const actions = mapFixes(doc, 'missing-map-declaration', { procName: 'Second', parentFileUri: uriOf('prog.clw'), implLine: 6, currentFileUri: doc.uri });
        assert.deepStrictEqual(edits(actions[0]), ['prog.clw:4:0 "Second PROCEDURE(STRING pText)\\n"']);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('Add the missing declaration, the parent open with an unsaved edit: placed by the editor\'s text, which is kept', () => {
        const doc = open('modone.clw');
        openEditedProgram();
        const held = cache().getTokensByUri(uriOf('prog.clw'));
        const actions = mapFixes(doc, 'missing-map-declaration', { procName: 'Second', parentFileUri: uriOf('prog.clw'), implLine: 6, currentFileUri: doc.uri });
        assert.deepStrictEqual(edits(actions[0]), ['prog.clw:6:0 "Second PROCEDURE(STRING pText)\\n"']);
        assert.strictEqual(cache().getTokensByUri(uriOf('prog.clw')), held, 'the open parent keeps its tokens');
        assert.strictEqual(cache().getDocumentText(uriOf('prog.clw')), EDITED_PROGRAM, 'and the text the editor holds');
        assert.deepStrictEqual(openMap(), ['modone.clw', 'prog.clw']);
    });

    test('Update all declarations from the module, the declaring file closed: the same edits, nothing registered', () => {
        const doc = open('modone.clw');
        const actions = mapFixes(doc, 'map-signature-mismatch', { procName: 'First', parentFileUri: uriOf('prog.clw'), declLine: 3, implLine: 3, currentFileUri: doc.uri });
        assert.deepStrictEqual(actions.map(edits), [
            ['prog.clw:3:15 "(LONG pValue, LONG pMore)"'],
            ['modone.clw:3:15 "(LONG pValue)"'],
        ]);
        assert.deepStrictEqual(openMap(), ['modone.clw']);
    });

    test('Update all declarations from the declaring file, open with an unsaved edit, the module closed: the same edits, nothing registered', () => {
        open('modone.clw');
        cache().clearTokens(uriOf('modone.clw'));
        const program = openEditedProgram();
        const held = cache().getTokensByUri(uriOf('prog.clw'));
        const actions = mapFixes(program, 'map-impl-signature-mismatch', { procName: 'First', clwFileUri: uriOf('modone.clw'), implLine: 3, declLine: 5, currentFileUri: program.uri });
        assert.deepStrictEqual(actions.map(edits), [
            ['modone.clw:3:15 "(LONG pValue)"'],
            ['prog.clw:5:15 "(LONG pValue, LONG pMore)"'],
        ]);
        assert.strictEqual(cache().getTokensByUri(uriOf('prog.clw')), held, 'the open declaring file keeps its tokens');
        assert.deepStrictEqual(openMap(), ['prog.clw']);
    });
});
