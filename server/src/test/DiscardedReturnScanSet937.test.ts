import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver/node';
import { serverSettings } from '../serverSettings';
import { TokenCache } from '../TokenCache';
import { DiagnosticProvider } from '../providers/DiagnosticProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { MemberLocatorService } from '../services/MemberLocatorService';
import * as returnValueDiagnostics from '../providers/diagnostics/ReturnValueDiagnostics';
import { __lastCrossFileFilesScannedForTest, __resetRvdMemosForTest } from '../providers/diagnostics/ReturnValueDiagnostics';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/**
 * #937 — the discarded-return check found the prototype of a plain call by scanning the files
 * the open-document map happened to hold: a call to a procedure of the PROGRAM's MAP warned only
 * once a hover, a Go to Definition or another check had read the PROGRAM. The pass now reads the
 * files that can declare the call: the document's PROGRAM and what the two INCLUDE, by the file
 * graph, through the closed-file cache. What it warns no longer depends on what was looked at,
 * and reading registers nothing.
 */
const SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        "  INCLUDE('shapes.inc'),ONCE",
        '  MAP',
        "    INCLUDE('protos.inc')",
        "    MODULE('modone.clw')",
        'First PROCEDURE()',
        '    END',
        "    MODULE('modtwo.clw')",
        'Second PROCEDURE(LONG pValue),LONG',
        '    END',
        '  END',
        'GlobalCount  LONG',
        '  CODE',
        '  First()',
    ],
    'protos.inc': [
        "    MODULE('helper.clw')",
        'Helper PROCEDURE(LONG pValue),LONG',
        '    END',
    ],
    'shapes.inc': [
        'Square       CLASS,TYPE',
        'Side           LONG',
        '             END',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        'Got  LONG',
        '  CODE',
        '  Got = Second(1)',
        '  Got = Helper(2)',
        '  Second(5)',
        '  Helper(6)',
    ],
    'modtwo.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        'Inner PROCEDURE(),LONG',
        '  END',
        'Second PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
        'Inner PROCEDURE()',
        '  CODE',
        '  RETURN 1',
    ],
    'helper.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Helper PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
    ],
};
const PROJECTS = { App: ['prog.clw', 'modone.clw', 'modtwo.clw', 'helper.clw'] };

/** The cap on the files one pass reads; `undefined` restores it. Absent before the fix. */
const setDeclaringFileCap = (cap: number | undefined) =>
    (returnValueDiagnostics as unknown as { __setDeclaringFileCapForTest?: (cap: number | undefined) => void }).__setDeclaringFileCapForTest?.(cap);

const cache = () => TokenCache.getInstance();
const cachedNames = () => cache().getAllCachedUris().map(u => path.basename(decodeURIComponent(u)).toLowerCase()).sort();

async function warned(doc: TextDocument, getOpenText?: (fsPath: string) => string | null): Promise<string[]> {
    const diags = await DiagnosticProvider.validateDiscardedReturnValues(cache().getTokens(doc), doc, new MemberLocatorService(), getOpenText);
    return diags
        .map(d => /^Return value of '([^']+)' is discarded/.exec(String(d.message)))
        .filter((m): m is RegExpExecArray => m !== null)
        .map(m => `${m[1]}`)
        .sort();
}

const at = (file: string, on: string, word: string) => {
    const line = SOURCES[file].findIndex(text => text.includes(on));
    return { line, character: SOURCES[file][line].indexOf(word, SOURCES[file][line].indexOf(on)) + 1 };
};

suite('Discarded-return check reads the files that can declare a call (#937)', () => {
    let fx: ReferencesFixture;
    let root: string;

    setup(async () => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
        fx = await createReferencesFixture(SOURCES, PROJECTS);
        root = '';
    });

    teardown(async () => {
        setDeclaringFileCap(undefined);
        await fx.dispose();
    });

    const open = (file: string) => {
        const doc = fx.open(file);
        root = path.dirname(decodeURIComponent(doc.uri.replace(/^file:\/\/\//i, '')));
        return doc;
    };

    test('the first pass warns a call declared in the closed PROGRAM and one declared in a file its MAP includes', async () => {
        const doc = open('modone.clw');
        assert.deepStrictEqual(await warned(doc), ['Helper', 'Second']);
    });

    test('the pass registers no file', async () => {
        const doc = open('modone.clw');
        await warned(doc);
        assert.deepStrictEqual(cachedNames(), ['modone.clw']);
    });

    test('the warnings are the same after a hover and after a Go to Definition read other files', async () => {
        const doc = open('modone.clw');
        const fresh = await warned(doc);
        await new HoverProvider().provideHover(doc, at('modone.clw', 'Got = Second(1)', 'Second'));
        const afterHover = await warned(doc);
        await new DefinitionProvider().provideDefinition(doc, at('modone.clw', 'Got = Helper(2)', 'Helper'));
        const afterDefinition = await warned(doc);
        assert.deepStrictEqual({ fresh, afterHover, afterDefinition }, {
            fresh: ['Helper', 'Second'], afterHover: ['Helper', 'Second'], afterDefinition: ['Helper', 'Second'],
        });
    });

    test('the pass reads the PROGRAM and the file its MAP includes, whatever else is held', async () => {
        const doc = open('modone.clw');
        await warned(doc);
        const fresh = __lastCrossFileFilesScannedForTest();
        open('modtwo.clw'); // a sibling module: its MAP is its own
        await new HoverProvider().provideHover(doc, at('modone.clw', 'Got = Second(1)', 'Second'));
        await warned(doc);
        // The class header the PROGRAM includes holds no MAP: it is not tokenized.
        assert.deepStrictEqual({ fresh, after: __lastCrossFileFilesScannedForTest() }, { fresh: 2, after: 2 });
    });

    test('a declaring file open in the editor is read from the editor', async () => {
        const doc = open('modone.clw');
        const edited = SOURCES['prog.clw'].join('\r\n').replace('Second PROCEDURE(LONG pValue),LONG', 'Second PROCEDURE(LONG pValue),LONG,PROC');
        cache().getTokens(TextDocument.create(`file:///${path.join(root, 'prog.clw').replace(/\\/g, '/')}`, 'clarion', 2, edited));
        assert.deepStrictEqual(await warned(doc), ['Helper']);
    });

    test('a declaring file the editor holds but the token cache does not is read from the editor', async () => {
        const doc = open('modone.clw');
        const edited = SOURCES['protos.inc'].join('\r\n').replace('),LONG', '),LONG,PROC');
        const openText = (fsPath: string) => path.basename(fsPath).toLowerCase() === 'protos.inc' ? edited : null;
        assert.deepStrictEqual(await warned(doc, openText), ['Second']);
    });

    test('a closed declaring file changed on disk is read again, with no watched-file event', async () => {
        const doc = open('modone.clw');
        assert.deepStrictEqual(await warned(doc), ['Helper', 'Second']);
        const file = path.join(root, 'protos.inc');
        fs.writeFileSync(file, SOURCES['protos.inc'].join('\r\n').replace('),LONG', '),LONG,PROC'));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(file, later, later);
        // The cache trusts a date it has looked at for a short while; with no watched-file
        // event the change is seen once that has passed.
        const realNow = Date.now;
        Date.now = () => realNow() + 60_000;
        try {
            assert.deepStrictEqual(await warned(doc), ['Second']);
        } finally {
            Date.now = realNow;
        }
    });

    test('the files read are capped, the PROGRAM first', async () => {
        const doc = open('modone.clw');
        setDeclaringFileCap(1);
        assert.deepStrictEqual(await warned(doc), ['Second']);
        assert.strictEqual(__lastCrossFileFilesScannedForTest(), 1);
    });
});

/**
 * The cap is on the files a pass tokenizes. A declaring file the pass does not have to
 * tokenize (one open in the editor) is still read when it is queued behind a file the cap
 * left unread.
 */
const CAPPED_SOURCES: Sources = {
    'prog.clw': [
        '  PROGRAM',
        '  MAP',
        "    INCLUDE('early.inc')",
        "    INCLUDE('late.inc')",
        "    MODULE('modone.clw')",
        'First PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
        '  First()',
    ],
    'early.inc': [
        "    MODULE('helper.clw')",
        'Early PROCEDURE(LONG pValue),LONG',
        '    END',
    ],
    'late.inc': [
        "    MODULE('helper.clw')",
        'Late PROCEDURE(LONG pValue),LONG',
        '    END',
    ],
    'modone.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'First PROCEDURE()',
        '  CODE',
        '  Early(1)',
        '  Late(2)',
    ],
    'helper.clw': [
        "  MEMBER('prog.clw')",
        '  MAP',
        '  END',
        'Early PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
        'Late PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN pValue',
    ],
};

suite('Discarded-return check: the cap leaves out files it would tokenize, no others (#937)', () => {
    let fx: ReferencesFixture;

    setup(async () => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
        fx = await createReferencesFixture(CAPPED_SOURCES, { App: ['prog.clw', 'modone.clw', 'helper.clw'] });
    });

    teardown(async () => {
        setDeclaringFileCap(undefined);
        await fx.dispose();
    });

    test('control: with no cap, both included declarations warn', async () => {
        const doc = fx.open('modone.clw');
        assert.deepStrictEqual(await warned(doc), ['Early', 'Late']);
    });

    test('control: capped at the PROGRAM, neither closed include is read', async () => {
        const doc = fx.open('modone.clw');
        setDeclaringFileCap(1);
        assert.deepStrictEqual(await warned(doc), []);
    });

    test('a declaring file open in the editor, queued behind a file the cap left unread, still warns', async () => {
        const doc = fx.open('modone.clw');
        fx.open('late.inc');
        setDeclaringFileCap(1);
        assert.deepStrictEqual(await warned(doc), ['Late']);
    });
});

/**
 * #944 — a pass the cap stops short says so: one Information diagnostic on the first line,
 * behind the check's own switch. The user's severity for the check lowers it to a Hint but
 * never raises it above Information.
 */
suite('Discarded-return check: a capped pass leaves a notice (#944)', () => {
    let fx: ReferencesFixture;
    let savedSeverities: Record<string, string | undefined>;
    let savedCheck: boolean | undefined;

    const notice = (cap: number) => `The discarded return value check read ${cap} of the files that can declare a procedure; calls declared in the others are not checked.`;
    const all = (doc: TextDocument) =>
        DiagnosticProvider.validateDiscardedReturnValues(cache().getTokens(doc), doc, new MemberLocatorService());
    const isWarning = (d: Diagnostic) => /^Return value of /.test(String(d.message));
    const notices = (diags: Diagnostic[]) => diags.filter(d => !isWarning(d));

    setup(async () => {
        setServerInitialized(true);
        __resetRvdMemosForTest();
        savedSeverities = { ...serverSettings.diagnostics.severities };
        savedCheck = serverSettings.diagnostics.checks.discardedReturnValues;
        fx = await createReferencesFixture(CAPPED_SOURCES, { App: ['prog.clw', 'modone.clw', 'helper.clw'] });
    });

    teardown(async () => {
        setDeclaringFileCap(undefined);
        for (const k of Object.keys(serverSettings.diagnostics.severities)) delete serverSettings.diagnostics.severities[k];
        Object.assign(serverSettings.diagnostics.severities, savedSeverities);
        if (savedCheck === undefined) delete serverSettings.diagnostics.checks.discardedReturnValues;
        else serverSettings.diagnostics.checks.discardedReturnValues = savedCheck;
        await fx.dispose();
    });

    test('capped: exactly one Information diagnostic on line 0 with the wording', async () => {
        const doc = fx.open('modone.clw');
        setDeclaringFileCap(1);
        const found = notices(await all(doc));
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0].severity, DiagnosticSeverity.Information);
        assert.strictEqual(found[0].range.start.line, 0);
        assert.strictEqual(found[0].message, notice(1));
    });

    test('not capped: no notice', async () => {
        const doc = fx.open('modone.clw');
        assert.deepStrictEqual(notices(await all(doc)), []);
    });

    test('check turned off: nothing at all', async () => {
        const doc = fx.open('modone.clw');
        setDeclaringFileCap(1);
        serverSettings.diagnostics.checks.discardedReturnValues = false;
        assert.deepStrictEqual(await all(doc), []);
    });

    test('a second pass, memos warm, gives the same notice', async () => {
        const doc = fx.open('modone.clw');
        setDeclaringFileCap(1);
        const first = notices(await all(doc));
        const second = notices(await all(doc));
        assert.strictEqual(second.length, 1);
        assert.deepStrictEqual(second, first);
    });

    test('severity "error" raises the warnings, not the notice; "hint" lowers the notice', async () => {
        const doc = fx.open('modone.clw');
        fx.open('late.inc');
        setDeclaringFileCap(1);
        serverSettings.diagnostics.severities.discardedReturnValues = 'error';
        const raised = await all(doc);
        const warnings = raised.filter(isWarning);
        assert.ok(warnings.length > 0);
        assert.ok(warnings.every(d => d.severity === DiagnosticSeverity.Error));
        assert.deepStrictEqual(notices(raised).map(d => d.severity), [DiagnosticSeverity.Information]);

        serverSettings.diagnostics.severities.discardedReturnValues = 'hint';
        assert.deepStrictEqual(notices(await all(doc)).map(d => d.severity), [DiagnosticSeverity.Hint]);
    });
});
