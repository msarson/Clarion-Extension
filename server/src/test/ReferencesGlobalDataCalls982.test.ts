/**
 * #982 - Find All References on global data lists the calls of the same name in other files.
 *
 * A variable is never called: beside a global `Clip LONG`, `S = CLIP(S)` is the built-in
 * (Clarion 10 and 12 build it, #963) and a bare `COMMIT` statement beside a global `Commit`
 * is the built-in statement (#974). #925 left such calls out of the list for a parameter, a
 * local, a routine's local and module data; global data was not part of that. Started from a
 * use in another file, the list of a global held the `CLIP(...)` calls of every file; from its
 * declaration or a use, it held the bare `COMMIT` statements.
 */
import * as assert from 'assert';
import * as path from 'path';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { setServerInitialized } from '../serverState';
import { Location } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ClarionTokenizer, Token } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

const SOURCES: Sources = {
    'main.clw': [
        '  PROGRAM',                         // 0
        '  MAP',                             // 1
        "    MODULE('mod.clw')",             // 2
        'Work PROCEDURE()',                  // 3
        '    END',                           // 4
        '  END',                             // 5
        'Clip     LONG',                     // 6
        'Commit   LONG',                     // 7
        'S        STRING(20)',               // 8
        '  CODE',                            // 9
        '  Clip = 1',                        // 10
        '  S = CLIP(S)',                     // 11
        '  Commit = 1',                      // 12
        '  COMMIT',                          // 13
        '  Work()',                          // 14
    ],
    'mod.clw': [
        "  MEMBER('main.clw')",              // 0
        'Work PROCEDURE()',                  // 1
        'T        STRING(20)',               // 2
        '  CODE',                            // 3
        '  Clip = 2',                        // 4
        '  T = CLIP(T)',                     // 5
        '  Commit = 2',                      // 6
        '  COMMIT',                          // 7
        '  IF Clip THEN COMMIT.',            // 8
    ],
};

for (const withSolution of [false, true]) {
    const label = withSolution ? 'with a solution' : 'without a solution';

    suite(`#982 references of global data leave out the calls of its name in every file, ${label}`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => {
            setServerInitialized(true);
            fx = await createReferencesFixture(SOURCES, withSolution ? { App: Object.keys(SOURCES) } : undefined);
        });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        const refs = async (file: string, line: number, word: string) => {
            const character = SOURCES[file][line].indexOf(word) + 1;
            assert.ok(character > 0, `no ${word} on ${file}:${line}`);
            return ((await new ReferencesProvider().provideReferences(fx.open(file), { line, character }, { includeDeclaration: true })) ?? [])
                .map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`).sort();
        };

        const CLIP = ['main.clw:10', 'main.clw:6', 'mod.clw:4', 'mod.clw:8'];
        const COMMIT = ['main.clw:12', 'main.clw:7', 'mod.clw:6'];

        test('the global Clip from its declaration: no CLIP(...) call in either file', async () => {
            assert.deepStrictEqual(await refs('main.clw', 6, 'Clip'), CLIP);
        });

        test('the global Clip from a use in another file: the same list', async () => {
            assert.deepStrictEqual(await refs('mod.clw', 4, 'Clip'), CLIP);
        });

        test('the global Commit: no bare COMMIT statement in either file', async () => {
            assert.deepStrictEqual(await refs('main.clw', 7, 'Commit'), COMMIT);
            assert.deepStrictEqual(await refs('mod.clw', 6, 'Commit'), COMMIT);
        });
    });
}

/**
 * #982 review - the filter is decided from the tokens the search already holds. A file whose
 * hits are all plain data uses (`X = Clip + 1`, `Clip = X`, `IF Clip > 2`) has its text read
 * by no one: a global's hits span the program, and reading (and tokenizing again) every such
 * file nearly doubled the search on a real solution.
 */
suite('#982 a file whose hits are all data uses is not read again for the call filter', () => {
    const SKIP: Sources = {
        'main.clw': [
            '  PROGRAM',
            '  MAP',
            "    MODULE('dat.clw')",
            'Dat PROCEDURE()',
            '    END',
            "    MODULE('cal.clw')",
            'Cal PROCEDURE()',
            '    END',
            '  END',
            'Clip     LONG',                     // 9
            '  CODE',
        ],
        'dat.clw': [
            "  MEMBER('main.clw')",
            'Dat PROCEDURE()',
            'X        LONG',
            '  CODE',
            '  X = Clip + 1',
            '  Clip = X',
            '  IF Clip > 2 THEN X = 1.',
            '  X = Clip',
        ],
        'cal.clw': [
            "  MEMBER('main.clw')",
            'Cal PROCEDURE()',
            'T        STRING(20)',
            '  CODE',
            '  Clip = 1',
            '  T = CLIP(T)',
        ],
    };
    let fx: ReferencesFixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(SKIP, { App: Object.keys(SKIP) });
    });
    suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

    /**
     * The text reads of each file during one request, through both paths a text can be read by
     * (the provider's readFileTextForUri and TokenCache.closedFileDocumentFor). With
     * `withoutFilter` the call filter is stubbed out, which is what the request cost before #982.
     */
    async function readsDuringRequest(withoutFilter: boolean): Promise<{ reads: Map<string, number>; list: string[] }> {
        const cache = TokenCache.getInstance() as any;
        const provider = ReferencesProvider.prototype as any;
        const realDoc = cache.closedFileDocumentFor;
        const realRead = provider.readFileTextForUri;
        const realDrop = provider.dropCallsOfThatName;
        const reads = new Map<string, number>();
        const note = (uri: string) => {
            const name = path.basename(decodeURIComponent(uri)).toLowerCase();
            reads.set(name, (reads.get(name) ?? 0) + 1);
        };
        cache.closedFileDocumentFor = function (uri: string) { note(uri); return realDoc.call(this, uri); };
        provider.readFileTextForUri = function (uri: string) { note(uri); return realRead.call(this, uri); };
        if (withoutFilter) provider.dropCallsOfThatName = (locations: unknown) => locations;
        try {
            const list = ((await new ReferencesProvider().provideReferences(fx.open('main.clw'), { line: 9, character: 1 }, { includeDeclaration: true })) ?? [])
                .map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`).sort();
            return { reads, list };
        } finally {
            cache.closedFileDocumentFor = realDoc;
            provider.readFileTextForUri = realRead;
            provider.dropCallsOfThatName = realDrop;
        }
    }

    test('the filter reads the data-only file no more than the search does; the file with a call it does (control)', async () => {
        const base = await readsDuringRequest(true);
        const real = await readsDuringRequest(false);
        assert.deepStrictEqual(real.list, ['cal.clw:4', 'dat.clw:4', 'dat.clw:5', 'dat.clw:6', 'dat.clw:7', 'main.clw:9'], 'the list');
        assert.strictEqual(real.reads.get('dat.clw') ?? 0, base.reads.get('dat.clw') ?? 0,
            `the filter read dat.clw: ${JSON.stringify([...real.reads])} against ${JSON.stringify([...base.reads])}`);
        assert.ok((real.reads.get('cal.clw') ?? 0) > (base.reads.get('cal.clw') ?? 0),
            `the control was not read by the filter: ${JSON.stringify([...real.reads])} against ${JSON.stringify([...base.reads])}`);
    });
});

/**
 * #982 review 2 - the token pre-check (mayBeUsedAsProcedure) must answer true wherever the
 * text test (usedAsProcedure) does, or a call is kept as a data use. Each row is a line of
 * code holding the name Foo; the line after it is a plain statement. A `|` continuation with a
 * comment after it is one LineContinuation token whose value is the rest of the line.
 */
suite('#982 the token pre-check is a superset of the text test', () => {
    const SHAPES: Array<[string, boolean?]> = [
        ['  Foo', true],
        ['  Foo;', true],
        ['  X = 1; Foo', true],
        ['  Foo ! a comment', true],
        ['  IF X THEN Foo.', true],
        ['  IF X THEN Foo ELSE X = 1.', true], // ELSE may follow a bare call on its line (#983)
        ['  IF X THEN X = 1 ELSE Foo.', true],
        ['  IF X THEN Foo ; X = 1.', true],
        ['  Foo(1)', true],
        ['  Foo (1)', true],
        ['  START(Foo)', true],
        ['  START( Foo )', true],
        // A `|` continues the statement: a call only with its argument list on the next line (#983).
        ['  Foo |\r\n    (1)', true],
        ['  Foo | ! a comment\r\n    (1)', true],
        ['  Foo|!a comment\r\n    (1)', true],
        ['  Foo |\r\n    = 5'],
        ['  Foo.', true],
        ['  Foo .', true],                  // a space before the terminating period (#983)
        ['Lbl Foo', true],                  // a column-0 label before the call (#983)
        ['Lbl  Foo;', true],
        ['  Foo = 1'],
        ['  X = Foo'],
        ['  X = Foo &|'],
        ['  Foo &|'],
        ["  Foo 'a|b'"],
        ['  Foo.Field = 1'],
        ['  IF Foo THEN X = 1.'],
    ];
    const provider = new ReferencesProvider() as any;
    const mayBe = (ReferencesProvider as any).mayBeUsedAsProcedure as (tokens: Token[], loc: Location) => boolean;

    for (const [shape, called] of SHAPES) {
        test(`${JSON.stringify(shape)}${called ? ' (a call)' : ''}`, () => {
            const lines = ['  PROGRAM', '  MAP', '  END', 'Foo LONG', 'X   LONG', '  CODE', shape, '  X = 2'];
            const doc = TextDocument.create('file:///c:/t982/superset.clw', 'clarion', 1, lines.join('\r\n'));
            const tokens = new ClarionTokenizer(doc.getText()).tokenize();
            const character = shape.indexOf('Foo');
            const loc = Location.create(doc.uri, { start: { line: 6, character }, end: { line: 6, character: character + 3 } });
            const used = provider.usedAsProcedure(doc, loc) as boolean;
            assert.strictEqual(used, called === true, 'the text test (the row is not the shape it claims)');
            if (used) assert.ok(mayBe(tokens, loc), 'the token pre-check says no call where the text test says call');
        });
    }
});
