/**
 * #935 - the Find All References paths register no closed file in the open-document token map.
 *
 * TokenCache keeps two stores: the open-document map, which `getAllCachedUris()` lists and
 * which hover routing, workspace symbols, the MAP diagnostics, the cross-file resolver and
 * code actions enumerate; and a bounded, date-checked cache for closed files. Five paths of
 * the search made a document for each closed file they judged and asked the cache for its
 * tokens or structure, which put the file in the open-document map: listed from then on,
 * never checked against the file's date again, and with nothing to bound how many collect.
 *
 * Each test searches from an open file over closed ones, checks that the path under test
 * ran on a closed file, that the list is what it was, and that the map holds what it held.
 *
 * Stated remainder, not covered here: the symbol lookup, shared with hover and Go to
 * Definition, loads the file that declares a procedure, a MEMBER module's parent and an
 * INCLUDE inside a MAP into the open-document map itself. The fixtures keep those files
 * open, as they are after a Go to Definition, so the tests measure the search's own paths.
 */
import * as assert from 'assert';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { setServerInitialized } from '../serverState';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

type SearchPath = 'dropDataOfThatName' | 'keepHitsOfDeclaration' | 'findStructureFieldReferences' |
    'keepFieldAccessesOfDeclaration' | 'keepChainHitsOfClassFamily';

const fileOf = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();
const openUris = () => TokenCache.getInstance().getAllCachedUris().map(uri => TokenCache.canonicalKey(uri));

/**
 * One search from `word` on `line` of `doc`: the hits as sorted `file:line`, the files the
 * open-document map gained, and how often `searchPath` ran.
 */
async function search(doc: TextDocument, lines: string[], line: number, word: string, searchPath: SearchPath):
    Promise<{ refs: string[]; gained: string[]; ran: number }> {
    const provider = new ReferencesProvider();
    const spied = provider as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = spied[searchPath];
    let ran = 0;
    spied[searchPath] = function (this: unknown, ...args: unknown[]) {
        ran++;
        return original.apply(this, args);
    };
    const before = openUris();
    const found = await provider.provideReferences(doc, { line, character: lines[line].lastIndexOf(word) + 1 }, { includeDeclaration: true });
    const gained = openUris().filter(uri => !before.includes(uri)).map(fileOf).sort();
    const refs = [...new Set((found ?? []).map(l => `${fileOf(l.uri)}:${l.range.start.line}`))].sort();
    return { refs, gained, ran };
}

suite('#935 - Find All References registers no closed file: a procedure', () => {
    let fx: ReferencesFixture | undefined;
    setup(() => setServerInitialized(true));
    teardown(async () => {
        await fx?.dispose();
        fx = undefined;
    });

    test('data of that name is told apart in a closed module (dropDataOfThatName)', async () => {
        const sources: Sources = {
            'prog.clw': [
                '  PROGRAM',                               // 0
                '  MAP',                                   // 1
                'Tally PROCEDURE()',                       // 2
                "    MODULE('modone.clw')",                // 3
                'First PROCEDURE()',                       // 4
                '    END',                                 // 5
                "    MODULE('modtwo.clw')",                // 6
                'Second PROCEDURE()',                      // 7
                '    END',                                 // 8
                '  END',                                   // 9
                '  CODE',                                  // 10
                '  Tally()',                               // 11
                '',                                        // 12
                'Tally PROCEDURE()',                       // 13
                '  CODE',                                  // 14
            ],
            'modone.clw': [
                "  MEMBER('prog.clw')",                    // 0
                '  MAP',                                   // 1
                '  END',                                   // 2
                'First PROCEDURE()',                       // 3
                'Tally  LONG',                             // 4  a local spelled like the procedure
                '  CODE',                                  // 5
                '  Tally = 1',                             // 6  the local
                '  Tally()',                               // 7  the procedure
            ],
            'modtwo.clw': [
                "  MEMBER('prog.clw')",                    // 0
                '  MAP',                                   // 1
                '  END',                                   // 2
                'Second PROCEDURE()',                      // 3
                '  CODE',                                  // 4
                '  Tally()',                               // 5
            ],
        };
        fx = await createReferencesFixture(sources, { App: ['prog.clw', 'modone.clw', 'modtwo.clw'] });
        const got = await search(fx.open('prog.clw'), sources['prog.clw'], 2, 'Tally', 'dropDataOfThatName');

        assert.ok(got.ran >= 2, `the path ran on the closed modules (ran ${got.ran} times)`);
        assert.deepStrictEqual(got.refs, ['modone.clw:7', 'modtwo.clw:5', 'prog.clw:11', 'prog.clw:13', 'prog.clw:2']);
        assert.deepStrictEqual(got.gained, [], 'files the search left in the open-document map');
    });

    test('the hits of a program searched on reach alone are checked in its closed files (keepHitsOfDeclaration)', async () => {
        const sources: Sources = {
            'shared.inc': ["  MODULE('sharedmod.clw')", 'SharedP PROCEDURE()', '  END'],
            'sharedmod.clw': ['  MEMBER()', '  MAP', '  END', 'SharedP PROCEDURE()', '  CODE'],
            'a.clw': ['  PROGRAM', '  MAP', "    INCLUDE('shared.inc'),ONCE", "    MODULE('a_m.clw')", 'AM PROCEDURE()', '    END', '  END', '  CODE', '  SharedP()'],
            'a_m.clw': ["  MEMBER('a.clw')", '  MAP', '  END', 'AM PROCEDURE()', '  CODE', '  SharedP()'],
            'e.clw': [
                '  PROGRAM', '  MAP', "    INCLUDE('shared.inc'),ONCE",
                "    MODULE('e_m.clw')", 'EM PROCEDURE()', '    END',
                "    MODULE('e_own.clw')", 'EO PROCEDURE()', '    END',
                '  END', '  CODE', '  SharedP()',
            ],
            'e_m.clw': ["  MEMBER('e.clw')", '  MAP', '  END', 'EM PROCEDURE()', '  CODE', '  SharedP()'],
            // A universal member module: this SharedP is its own.
            'e_own.clw': ['  MEMBER()', '  MAP', 'EO PROCEDURE()', 'SharedP PROCEDURE()', '  END', 'EO PROCEDURE()', '  CODE', '  SharedP()', '', 'SharedP PROCEDURE()', '  CODE'],
        };
        fx = await createReferencesFixture(sources, { A: ['a.clw', 'a_m.clw'], E: ['e.clw', 'e_m.clw', 'e_own.clw'] });
        // The header that declares the procedure is open: the symbol lookup loads it otherwise.
        fx.open('shared.inc');
        const got = await search(fx.open('a.clw'), sources['a.clw'], 8, 'SharedP', 'keepHitsOfDeclaration');

        assert.ok(got.ran >= 1, `the path ran on a closed file (ran ${got.ran} times)`);
        assert.deepStrictEqual(got.refs, ['a.clw:8', 'a_m.clw:5', 'e.clw:11', 'e_m.clw:5', 'shared.inc:1', 'sharedmod.clw:3']);
        assert.deepStrictEqual(got.gained, [], 'files the search left in the open-document map');
    });
});

suite('#935 - Find All References registers no closed file: a field', () => {
    let fx: DiskSolution | undefined;
    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
    });
    teardown(() => {
        fx?.dispose();
        fx = undefined;
    });

    test('a structure\'s own field is searched in closed modules (findStructureFieldReferences)', async function () {
        this.timeout(10000);
        const inc = [
            'Gauge      CLASS,TYPE',                       // 0
            'Hits         LONG',                           // 1  Gauge.Hits
            'Grp          GROUP',                          // 2
            'Hits           LONG',                         // 3  Grp.Hits
            '             END',                            // 4
            'Bump         PROCEDURE()',                    // 5
            '           END',                              // 6
        ];
        const own = [
            '  MEMBER()',                                  // 0
            "  INCLUDE('gauge.inc'),ONCE",                 // 1
            '  MAP',                                       // 2
            '  END',                                       // 3
            'Gauge.Bump PROCEDURE()',                      // 4
            '  CODE',                                      // 5
            '  SELF.Hits = 1',                             // 6  Gauge.Hits
            '  SELF.Grp.Hits = 2',                         // 7  Grp.Hits
        ];
        const user = [
            '  MEMBER()',                                  // 0
            "  INCLUDE('gauge.inc'),ONCE",                 // 1
            '  MAP',                                       // 2
            '  END',                                       // 3
            'UseIt PROCEDURE',                             // 4
            'G          Gauge',                            // 5
            '  CODE',                                      // 6
            '  G.Grp.Hits = 3',                            // 7  Grp.Hits, through an object
            '  G.Hits = 4',                                // 8  Gauge.Hits
        ];
        fx = createDiskSolution({ 'gauge.inc': inc, 'gauge.clw': own, 'user.clw': user });
        const got = await search(fx.open('gauge.inc'), inc, 3, 'Hits', 'findStructureFieldReferences');

        assert.ok(got.ran >= 1, `the path ran (ran ${got.ran} times)`);
        assert.deepStrictEqual(got.refs, ['gauge.clw:7', 'gauge.inc:3', 'user.clw:7']);
        assert.deepStrictEqual(got.gained, [], 'files the search left in the open-document map');
    });

    test('a TYPE structure\'s field keeps the accesses that reach it, in closed modules (keepFieldAccessesOfDeclaration)', async function () {
        this.timeout(10000);
        const inc = [
            'FaultType  GROUP,TYPE',                       // 0
            'Reason       STRING(128)',                    // 1  FaultType.Reason
            '           END',                              // 2
            'PairType   QUEUE,TYPE',                       // 3
            'Reason       CSTRING(64)',                    // 4  PairType.Reason
            '           END',                              // 5
            'Holder     CLASS,TYPE',                       // 6
            'Fault        GROUP(FaultType)',               // 7
            '             END',                            // 8
            'Pairs        &PairType',                      // 9
            'Run          PROCEDURE()',                    // 10
            '           END',                              // 11
        ];
        const own = [
            '  MEMBER()',                                  // 0
            "  INCLUDE('holder.inc'),ONCE",                // 1
            '  MAP',                                       // 2
            '  END',                                       // 3
            'Holder.Run PROCEDURE()',                      // 4
            'Txt        STRING(128)',                      // 5
            '  CODE',                                      // 6
            "  SELF.Fault.Reason = 'a'",                   // 7  FaultType.Reason
            '  Txt = SELF.Pairs.Reason',                   // 8  PairType.Reason
        ];
        const user = [
            '  MEMBER()',                                  // 0
            "  INCLUDE('holder.inc'),ONCE",                // 1
            '  MAP',                                       // 2
            '  END',                                       // 3
            'UseIt PROCEDURE',                             // 4
            'H          Holder',                           // 5
            'Txt        STRING(128)',                      // 6
            '  CODE',                                      // 7
            "  H.Fault.Reason = 'c'",                      // 8  FaultType.Reason
            '  Txt = H.Pairs.Reason',                      // 9  PairType.Reason
        ];
        fx = createDiskSolution({ 'holder.inc': inc, 'holder.clw': own, 'user.clw': user });
        const got = await search(fx.open('holder.inc'), inc, 1, 'Reason', 'keepFieldAccessesOfDeclaration');

        assert.ok(got.ran >= 1, `the path ran (ran ${got.ran} times)`);
        assert.deepStrictEqual(got.refs, ['holder.clw:7', 'holder.inc:1', 'user.clw:8']);
        assert.deepStrictEqual(got.gained, [], 'files the search left in the open-document map');
    });

    test('a class member reached through SELF.Field is type-checked in a closed module (keepChainHitsOfClassFamily)', async function () {
        this.timeout(10000);
        const inc = [
            'Meter      CLASS,TYPE',                       // 0
            'Hits         LONG',                           // 1  the target
            '           END',                              // 2
            'Motor      CLASS,TYPE',                       // 3
            'Hits         LONG',                           // 4  same name, other class
            '           END',                              // 5
            'Frame      CLASS,TYPE',                       // 6
            'Inner        &Motor',                         // 7
            'Dial         &Meter',                         // 8
            'Work         PROCEDURE()',                    // 9
            '           END',                              // 10
        ];
        const own = [
            '  MEMBER()',                                  // 0
            "  INCLUDE('frame.inc'),ONCE",                 // 1
            '  MAP',                                       // 2
            '  END',                                       // 3
            'Frame.Work PROCEDURE()',                      // 4
            '  CODE',                                      // 5
            '  SELF.Inner.Hits = 2',                       // 6  Motor.Hits
            '  SELF.Dial.Hits = 4',                        // 7  Meter.Hits
        ];
        fx = createDiskSolution({ 'frame.inc': inc, 'frame.clw': own });
        const got = await search(fx.open('frame.inc'), inc, 1, 'Hits', 'keepChainHitsOfClassFamily');

        assert.ok(got.ran >= 1, `the path ran on the closed module (ran ${got.ran} times)`);
        assert.deepStrictEqual(got.refs, ['frame.clw:7', 'frame.inc:1']);
        assert.deepStrictEqual(got.gained, [], 'files the search left in the open-document map');
    });
});
