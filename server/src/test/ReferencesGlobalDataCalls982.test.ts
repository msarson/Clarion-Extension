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

    test('the data-only file is never read for its text; the file with a call is (control)', async () => {
        const cache = TokenCache.getInstance() as any;
        const provider = ReferencesProvider.prototype as any;
        const realDoc = cache.closedFileDocumentFor;
        const realRead = provider.readFileTextForUri;
        const read: string[] = [];
        const note = (uri: string) => read.push(path.basename(decodeURIComponent(uri)).toLowerCase());
        cache.closedFileDocumentFor = function (uri: string) { note(uri); return realDoc.call(this, uri); };
        provider.readFileTextForUri = function (uri: string) { note(uri); return realRead.call(this, uri); };
        let got: string[];
        try {
            got = ((await new ReferencesProvider().provideReferences(fx.open('main.clw'), { line: 9, character: 1 }, { includeDeclaration: true })) ?? [])
                .map(l => `${path.basename(decodeURIComponent(l.uri)).toLowerCase()}:${l.range.start.line}`).sort();
        } finally {
            cache.closedFileDocumentFor = realDoc;
            provider.readFileTextForUri = realRead;
        }
        assert.deepStrictEqual(got, ['cal.clw:4', 'dat.clw:4', 'dat.clw:5', 'dat.clw:6', 'dat.clw:7', 'main.clw:9'], 'the list');
        assert.ok(!read.includes('dat.clw'), `dat.clw was read: ${JSON.stringify(read)}`);
        assert.ok(read.includes('cal.clw'), `the control was not read: ${JSON.stringify(read)}`);
    });
});
