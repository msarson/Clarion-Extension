/**
 * #936 - Find All References on a class member reads a closed candidate file sparsely.
 *
 * The member search reads, of a candidate file, the tokens on the lines that hold the member's
 * name and the declaration skeleton around them (labels, procedures, routines, data sections).
 * A sparse read tokenizes those lines only: the code lines that cannot hold a reference are
 * passed over as blank lines are, so line numbers and columns stay what they are.
 *
 * Each test asks the same question twice, with the sparse read on and with it off, and checks
 * three things: the two lists are the same, in the same order; the list is the expected one;
 * and the module was read the way the test says (sparsely, or in full for a stated reason).
 * Where a module is read sparsely, the procedures, routines and column-0 labels of the sparse
 * read are compared with those of the full read, extents included.
 */
import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { TokenCache } from '../TokenCache';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { planSparseLines, sparseReadFails } from '../tokenizer/SparseLines';
import { setServerInitialized } from '../serverState';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

type Files = Record<string, string[]>;
/** What a name search read of a file: `open`, `cached`, `sparse`, or `full:<reason>`. */
interface NameSearchRead { file: string; read: string; tokens: Token[] }

const fileOf = (uri: string) => path.basename(decodeURIComponent(uri)).toLowerCase();
const cacheClass = TokenCache as unknown as { sparseNameSearch?: boolean };
const cache = () => TokenCache.getInstance() as unknown as {
    getTokensForNameSearch?: (uri: string, name: string) => { tokens: Token[]; read: string; reason?: string };
    closedFileCache: Map<string, unknown>;
};

/** Records every name-search read of the token cache until `restore()`. */
function watchReads(): { reads: NameSearchRead[]; restore(): void } {
    const target = cache();
    const original = target.getTokensForNameSearch;
    const reads: NameSearchRead[] = [];
    if (typeof original !== 'function') return { reads, restore: () => undefined };
    target.getTokensForNameSearch = function (this: unknown, uri: string, name: string) {
        const got = original.call(this, uri, name);
        reads.push({ file: fileOf(uri), read: got.reason ? `${got.read}:${got.reason}` : got.read, tokens: got.tokens });
        return got;
    };
    return { reads, restore: () => { delete target.getTokensForNameSearch; } };
}

/**
 * The procedures, routines, CLASS structures and column-0 labels of a token list, with their
 * extents: what the member search reads besides the lines that hold the name.
 */
function skeleton(tokens: Token[]): string[] {
    return tokens
        .filter(t => t.type === TokenType.Procedure || t.subType === TokenType.Routine ||
            (t.type === TokenType.Structure && t.subType === TokenType.Class) || (t.type === TokenType.Label && t.start === 0))
        .map(t => [`${t.line}:${t.start}`, TokenType[t.type], t.value, t.subType === undefined ? '' : TokenType[t.subType],
            t.label ?? '', t.finishesAt ?? '', t.structurePrefix ?? ''].join('|'));
}

const INC = [
    'Meter      CLASS,TYPE',                           // 0
    'Hits         LONG',                               // 1  the member searched for
    'Bump         PROCEDURE()',                        // 2
    'Add          PROCEDURE(LONG pA, LONG pB, LONG pC)', // 3  the method searched for
    '           END',                                  // 4
    'Motor      CLASS,TYPE',                           // 5
    'Hits         LONG',                               // 6  same name, another class
    'Spin         PROCEDURE()',                        // 7
    '           END',                                  // 8
];
/** A member module of four header lines: the body's first line is line 4. */
const moduleOf = (...body: string[]) => ['  MEMBER()', "  INCLUDE('meter.inc'),ONCE", '  MAP', '  END', ...body];

let fx: DiskSolution | undefined;
const savedSwitch = cacheClass.sparseNameSearch;

/** One search from `word` on `line` of the open `file`, with the sparse read on or off. */
async function ask(files: Files, file: string, line: number, word: string, sparse: boolean, alsoOpen: string[] = []):
    Promise<{ refs: string[]; reads: NameSearchRead[] }> {
    TokenCache.getInstance().clearAllTokens();
    cacheClass.sparseNameSearch = sparse;
    for (const other of alsoOpen) fx!.open(other);
    const doc = fx!.open(file);
    const watch = watchReads();
    try {
        const found = await new ReferencesProvider().provideReferences(
            doc, { line, character: files[file][line].lastIndexOf(word) + 1 }, { includeDeclaration: true });
        return { refs: (found ?? []).map(l => `${fileOf(l.uri)}:${l.range.start.line}:${l.range.start.character}`), reads: watch.reads };
    } finally {
        watch.restore();
    }
}

/**
 * The search with the sparse read off, then on. Checks the two lists against each other and
 * against `expected` (sorted `file:line`), that the full run read nothing sparsely, and that
 * each module in `readAs` was read as stated; a module read sparsely has its skeleton compared
 * with the full read's. Returns the sparse run's reads.
 */
async function sameAnswer(files: Files, from: { file: string; line: number; word: string }, expected: string[],
    readAs: Record<string, string | RegExp>, alsoOpen: string[] = []): Promise<NameSearchRead[]> {
    fx = createDiskSolution(files);
    const full = await ask(files, from.file, from.line, from.word, false, alsoOpen);
    const sparse = await ask(files, from.file, from.line, from.word, true, alsoOpen);

    assert.deepStrictEqual(sparse.refs, full.refs, 'the sparse answer is the full answer, in the same order');
    const lines = [...new Set(full.refs.map(r => r.slice(0, r.lastIndexOf(':'))))].sort();
    assert.deepStrictEqual(lines, [...expected].sort(), 'the answer');
    assert.deepStrictEqual(full.reads.filter(r => r.read === 'sparse').map(r => r.file), [], 'read sparsely with the sparse read off');

    for (const [file, how] of Object.entries(readAs)) {
        const read = sparse.reads.filter(r => r.file === file).pop();
        const got = read?.read ?? 'not read by the name search';
        if (typeof how === 'string') assert.strictEqual(got, how, `how ${file} was read`);
        else assert.ok(how.test(got), `how ${file} was read: ${got}`);
        if (read?.read === 'sparse') {
            const whole = TokenCache.getInstance().getTokensForClosedFile(fx.uriOf(file));
            assert.ok(read.tokens.length < whole.length, `${file}: the sparse read holds fewer tokens than the full one`);
            assert.deepStrictEqual(skeleton(read.tokens), skeleton(whole), `${file}: procedures, routines and labels of the sparse read`);
        }
    }
    return sparse.reads;
}

const FROM_HITS = { file: 'meter.inc', line: 1, word: 'Hits' };
const FROM_ADD = { file: 'meter.inc', line: 3, word: 'Add' };

function commonSetup(): void {
    setServerInitialized(true);
    TokenCache.getInstance().clearAllTokens();
}
function commonTeardown(): void {
    fx?.dispose();
    fx = undefined;
    TokenCache.getInstance().clearAllTokens();
    if (savedSwitch === undefined) delete cacheClass.sparseNameSearch;
    else cacheClass.sparseNameSearch = savedSwitch;
}

suite('#936 - a member search reads a closed module sparsely: the answer is the full read\'s', function () {
    this.timeout(15000);
    setup(commonSetup);
    teardown(commonTeardown);

    /** A method of another class without the name, then the hit near the end of the last method. */
    const LAST_PROCEDURE = [
        'Motor.Spin PROCEDURE()',                      // 4
        '  CODE',                                      // 5
        '  x# = 1',                                    // 6
        '  IF x# = 1',                                 // 7
        '    y# = 2',                                  // 8
        '  END',                                       // 9
        'Meter.Bump PROCEDURE()',                      // 10
        '  CODE',                                      // 11
        '  LOOP 3 TIMES',                              // 12
        '    y# += 1',                                 // 13
        '  END',                                       // 14
        '  SELF.Hits += 1',                            // 15  the hit
        '  y# = 0',                                    // 16
    ];

    test('a hit in the last lines of the last procedure, after a method of another class', async () => {
        const files = { 'meter.inc': INC, 'mod.clw': moduleOf(...LAST_PROCEDURE) };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:15'], { 'mod.clw': 'sparse' });
    });

    const ENDINGS: Record<string, string[]> = {
        'blank lines': ['', '   ', ''],
        'comment-only lines': ['  ! a closing remark', '! and one in column 0'],
        'a continued statement': ['  y# = 1 + |', '    2'],
        'a continued statement and blank lines': ['  y# = 1 + |', '', '    2', ''],
        'an OMIT block closed on the last line': ["  OMIT('***')", '  y# = 5', '***'],
        'an OMIT block that is never closed': ["  OMIT('***')", '  y# = 5', '  y# = 6'],
    };
    for (const [name, ending] of Object.entries(ENDINGS)) {
        test(`the last procedure ends where the full read ends it: a file ending in ${name}`, async () => {
            const files = { 'meter.inc': INC, 'mod.clw': moduleOf(...LAST_PROCEDURE, ...ending) };
            await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:15'], { 'mod.clw': 'sparse' });
        });
    }

    test('the arguments of a call continued over lines are counted', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                '  SELF.Add(1, |',                             // 7  the call
                '    2, 3)',                                   // 8
                '  x# = 3',                                    // 9
                'Meter.Add PROCEDURE(LONG pA, LONG pB, LONG pC)', // 10
                '  CODE',                                      // 11
                '  x# = pA',                                   // 12
            ),
        };
        await sameAnswer(files, FROM_ADD, ['meter.inc:3', 'mod.clw:10', 'mod.clw:7'], { 'mod.clw': 'sparse' });
    });

    test('the name on a continuation line of a statement whose first line lacks it', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                '  x# = CHOOSE(x# = 1, |',                     // 7
                '      |',                                     // 8  a line holding only `|` carries it on (#954: a blank line would end it)
                '    SELF.Hits, 0)',                           // 9  the hit
                '  y# = 2',                                    // 10
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:9'], { 'mod.clw': 'sparse' });
    });

    test('a hit followed by a parenthesis that never closes: the module is read in full', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                '  SELF.Add(1, 2, 3',                          // 7  the call, its parenthesis left open
                '  x# = 3',                                    // 8
                'Meter.Add PROCEDURE(LONG pA, LONG pB, LONG pC)', // 9
                '  CODE',                                      // 10
                '  x# = pA',                                   // 11
            ),
        };
        // The full read counts on to the end of the file and finds three arguments: the call is kept.
        await sameAnswer(files, FROM_ADD, ['meter.inc:3', 'mod.clw:7', 'mod.clw:9'], { 'mod.clw': 'full:parens' });
    });

    test('OMIT and COMPILE blocks in code are read whole', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                "  OMIT('***')",                               // 7
                '  IF x# = 1',                                 // 8   never closed: the block is not compiled
                '    SELF.Hits = 5',                           // 9
                '  ***',                                       // 10
                "  COMPILE('+++', Trace)",                     // 11
                '  IF x# = 2',                                 // 12
                '    y# = 6',                                  // 13
                '  END',                                       // 14
                '  +++',                                       // 15
                '  SELF.Hits = 7',                             // 16
                '  y# = 8',                                    // 17
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:16', 'mod.clw:9'], { 'mod.clw': 'sparse' });
    });

    test('an OMIT block that opens in a data section and closes in code', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                'Tmp   LONG',                                  // 5
                "  OMIT('***')",                               // 6
                'Old   LONG',                                  // 7
                '  CODE',                                      // 8
                '  SELF.Hits = 1',                             // 9
                '  ***',                                       // 10
                '  CODE',                                      // 11
                '  x# = 1',                                    // 12
                '  SELF.Hits = 2',                             // 13
                '  y# = 3',                                    // 14
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:13', 'mod.clw:9'], { 'mod.clw': 'sparse' });
    });

    test('a structure left open where code begins: the module is read in full', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                'Tmp   LONG',                                  // 5
                "  OMIT('***')",                               // 6
                'Old   GROUP',                                 // 7   its END is not in the data section
                'Part    LONG',                                // 8
                '  CODE',                                      // 9
                '  SELF.Hits = 1',                             // 10
                '  ***',                                       // 11
                '  CODE',                                      // 12
                '  x# = 1',                                    // 13
                '  SELF.Hits = 2',                             // 14
                '  y# = 3',                                    // 15
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:10', 'mod.clw:14'], { 'mod.clw': /^full:structure/ });
    });

    test('SELF.x inside a ROUTINE of a method, with a DATA section of its own and without', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  DO Tally',                                  // 6
                '  DO Plain',                                  // 7
                '  x# = 1',                                    // 8
                'Tally ROUTINE',                               // 9
                '  DATA',                                      // 10
                'M   Motor',                                   // 11
                'N   &Meter',                                  // 12
                '  CODE',                                      // 13
                '  y# = 2',                                    // 14
                '  SELF.Hits += 1',                            // 15  a hit
                '  M.Hits = 2',                                // 16  Motor.Hits
                '  N.Hits = 3',                                // 17  a hit
                'Plain ROUTINE',                               // 18
                '  z# = 1',                                    // 19
                '  SELF.Hits += 2',                            // 20  a hit
                '  z# = 2',                                    // 21
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:15', 'mod.clw:17', 'mod.clw:20'], { 'mod.clw': 'sparse' });
    });

    test('a CLASS and a MAP in a procedure\'s data', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'UseIt PROCEDURE',                             // 4
                'Loc     CLASS',                               // 5
                'Hits      LONG',                              // 6   Loc.Hits
                '        END',                                 // 7
                '  MAP',                                       // 8
                'Helper    PROCEDURE()',                       // 9
                '  END',                                       // 10
                'G       Meter',                               // 11
                '  CODE',                                      // 12
                '  x# = 1',                                    // 13
                '  Loc.Hits = 1',                              // 14  Loc.Hits
                '  G.Hits = 2',                                // 15  a hit
                '  Helper()',                                  // 16
                'Helper PROCEDURE()',                          // 17
                '  CODE',                                      // 18
                '  x# = 2',                                    // 19
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:15'], { 'mod.clw': 'sparse' });
    });

    test('variables labelled CODE and DATA do not start a section', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'UseIt PROCEDURE',                             // 4
                'Code    LONG',                                // 5
                'Data    LONG',                                // 6
                'G       Meter',                               // 7
                '  CODE',                                      // 8
                '  Code = 1',                                  // 9
                '  Data = 2',                                  // 10
                '  G.Hits = Code',                             // 11  a hit
                '  x# = Data',                                 // 12
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:11'], { 'mod.clw': 'sparse' });
    });

    test('the name in a string, in a comment and inside a longer name is no reference', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                "  MESSAGE('Hits so far')",                    // 7
                '  ! SELF.Hits is counted elsewhere',          // 8
                '  SELF.HitsTotal = 1',                        // 9
                '  SELF.BigHits = 2',                          // 10
                '  y# = 2',                                    // 11
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1'], { 'mod.clw': 'sparse' });
    });

    test('SELF.x counts in a method of the class and not in a method of another class', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Motor.Spin PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                '  SELF.Hits = 1',                             // 7   Motor.Hits
                '  y# = 1',                                    // 8
                'Meter.Bump PROCEDURE()',                      // 9
                '  CODE',                                      // 10
                '  x# = 2',                                    // 11
                '  SELF.Hits = 2',                             // 12  a hit
                '  y# = 2',                                    // 13
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:12'], { 'mod.clw': 'sparse' });
    });

    test('var.x with the variable declared in column 0, in the module and in the procedure', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'ModMeter  Meter',                             // 4
                'UseIt PROCEDURE',                             // 5
                'Loc       Meter',                             // 6
                'Oth       Motor',                             // 7
                '  CODE',                                      // 8
                '  x# = 1',                                    // 9
                '  ModMeter.Hits = 1',                         // 10  a hit
                '  Loc.Hits = 2',                              // 11  a hit
                '  Oth.Hits = 3',                              // 12  Motor.Hits
                '  y# = 1',                                    // 13
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:10', 'mod.clw:11'], { 'mod.clw': 'sparse' });
    });

    test('a column-0 label between an IF and its END, and structures that hold the name', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  IF x# = 1',                                 // 6
                'Retry',                                       // 7   a label in code that is passed over
                '    y# = 2',                                  // 8
                '  END',                                       // 9
                '  IF SELF.Hits = 2',                          // 10  a hit; its END is passed over
                'Again',                                       // 11
                '    y# = 3',                                  // 12
                '  END',                                       // 13
                '  LOOP',                                      // 14
                '    z# = 1',                                  // 15
                '  UNTIL SELF.Hits > 3',                       // 16  a hit; its LOOP is passed over
                '  y# = 4',                                    // 17
                'Meter.Add PROCEDURE(LONG pA, LONG pB, LONG pC)', // 18
                '  CODE',                                      // 19
                '  SELF.Hits = 9',                             // 20  a hit
                '  x# = pA',                                   // 21
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:10', 'mod.clw:16', 'mod.clw:20'], { 'mod.clw': 'sparse' });
    });

    test('the name at the start of a line, after a dot: the module is read in full', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Meter.Bump PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  x# = 1',                                    // 6
                '  x# = SELF |',                               // 7
                '    .Hits',                                   // 8   a hit (#940): what the member hangs off is on the line above
                '  y# = 2',                                    // 9
                '  SELF.Hits = 3',                             // 10  a hit
                '  y# = 4',                                    // 11
            ),
        };
        // Line 8 is a reference (#940), found in the full read this shape asks for.
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:8', 'mod.clw:10'], { 'mod.clw': 'full:leading_dot' });
    });

    test('a last line that gives no token: the module is read in full', async () => {
        const files = { 'meter.inc': INC, 'mod.clw': moduleOf(...LAST_PROCEDURE, '  `') };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:15'], { 'mod.clw': 'full:last_line' });
    });

    test('an IF that is never closed in an earlier procedure, then column-0 labels with the member\'s name', async () => {
        const files = {
            'meter.inc': INC,
            'mod.clw': moduleOf(
                'Motor.Spin PROCEDURE()',                      // 4
                '  CODE',                                      // 5
                '  IF x# = 1',                                 // 6   never closed: open for the rest of a full read
                '    y# = 2',                                  // 7
                'UseIt PROCEDURE',                             // 8
                'Hits    LONG',                                // 9   a variable with the member's name
                'Loc     CLASS',                               // 10
                'Hits      LONG',                              // 11  Loc.Hits
                '        END',                                 // 12
                'G       Meter',                               // 13
                '  CODE',                                      // 14
                '  x# = 1',                                    // 15
                '  Hits = 2',                                  // 16  the variable
                '  Loc.Hits = 3',                              // 17  Loc.Hits
                '  G.Hits = 4',                                // 18  a hit
                '  y# = 5',                                    // 19
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:18'], { 'mod.clw': 'sparse' });
    });

    test('a hit that goes to the chain check: the module is read sparsely, then in full for the check', async () => {
        const inc = [
            'Meter      CLASS,TYPE',                       // 0
            'Hits         LONG',                           // 1  the member searched for
            '           END',                              // 2
            'Motor      CLASS,TYPE',                       // 3
            'Hits         LONG',                           // 4
            '           END',                              // 5
            'Frame      CLASS,TYPE',                       // 6
            'Inner        &Motor',                         // 7
            'Dial         &Meter',                         // 8
            'Work         PROCEDURE()',                    // 9
            '           END',                              // 10
        ];
        const files = {
            'meter.inc': inc,
            'mod.clw': moduleOf(
                'Frame.Work PROCEDURE()',                  // 4
                '  CODE',                                  // 5
                '  x# = 1',                                // 6
                '  SELF.Inner.Hits = 2',                   // 7   Motor.Hits
                '  SELF.Dial.Hits = 4',                    // 8   a hit
                '  y# = 1',                                // 9
            ),
        };
        await sameAnswer(files, FROM_HITS, ['meter.inc:1', 'mod.clw:8'], { 'mod.clw': 'sparse' });
    });
});

suite('#936 - the sparse read is for closed files the cache does not hold, and leaves nothing behind', function () {
    this.timeout(15000);
    setup(commonSetup);
    teardown(commonTeardown);

    const MODULE = moduleOf(
        'Motor.Spin PROCEDURE()',                      // 4
        '  CODE',                                      // 5
        '  x# = 1',                                    // 6
        '  SELF.Hits = 1',                             // 7   Motor.Hits
        '  y# = 1',                                    // 8
        'Meter.Bump PROCEDURE()',                      // 9
        '  CODE',                                      // 10
        '  x# = 2',                                    // 11  passed over by a sparse read
        '  SELF.Hits = 2',                             // 12  a hit
        '  y# = 2',                                    // 13
    );
    const FILES = { 'meter.inc': INC, 'mod.clw': MODULE };

    test('a module that is open is read from the editor', async () => {
        await sameAnswer(FILES, FROM_HITS, ['meter.inc:1', 'mod.clw:12'], { 'mod.clw': 'open' }, ['mod.clw']);
    });

    test('after a search the shared caches hold nothing sparse, and the next reader gets every token', async () => {
        const reads = await sameAnswer(FILES, FROM_HITS, ['meter.inc:1', 'mod.clw:12'], { 'mod.clw': 'sparse' });
        // sameAnswer has since read the module in full, for its comparison: search once more.
        const again = await ask(FILES, 'meter.inc', 1, 'Hits', true);
        const read = again.reads.filter(r => r.file === 'mod.clw').pop();
        assert.strictEqual(read?.read, 'sparse', 'how mod.clw was read');
        assert.ok(reads.length > 0);

        const uri = fx!.uriOf('mod.clw');
        const tokenCache = TokenCache.getInstance();
        assert.ok(!read!.tokens.some(t => t.line === 11), 'the sparse read passed over a code line without the name');
        assert.ok(!cache().closedFileCache.has(TokenCache.canonicalKey(uri)), 'the closed-file cache holds no entry for the module');
        assert.strictEqual(tokenCache.getTokensByUri(uri), null, 'the open-document map holds no entry for the module');
        assert.ok(!tokenCache.getAllCachedUris().map(fileOf).includes('mod.clw'), 'the module is not listed as open');

        const whole = tokenCache.getTokensForClosedFile(uri);
        assert.notStrictEqual(whole, read!.tokens, 'the next reader does not get the sparse tokens');
        assert.ok(whole.some(t => t.line === 11), 'the next reader sees the tokens of every line');
        assert.strictEqual(tokenCache.getTokensForClosedFile(uri), whole, 'and the full read is the one that is kept');
    });

    test('a module the closed-file cache holds is read from it', async () => {
        fx = createDiskSolution(FILES);
        const uri = fx.uriOf('mod.clw');
        const tokenCache = TokenCache.getInstance();
        const held = tokenCache.getTokensForClosedFile(uri);
        const got = cache().getTokensForNameSearch?.(uri, 'Hits');
        assert.strictEqual(got?.read, 'cached');
        assert.strictEqual(got?.tokens, held);
    });

    test('a name that is not a plain identifier is searched in a full read', async () => {
        fx = createDiskSolution(FILES);
        const got = cache().getTokensForNameSearch?.(fx.uriOf('mod.clw'), 'Hi.ts');
        assert.strictEqual(got && `${got.read}:${got.reason}`, 'full:name');
        assert.ok(got!.tokens.some(t => t.line === 11), 'every line is read');
    });

    test('a file in which nothing can be passed over is read in full and kept', async () => {
        fx = createDiskSolution({ 'meter.inc': INC, 'mod.clw': moduleOf('Meter.Bump PROCEDURE()', '  CODE', '  SELF.Hits = 1') });
        const uri = fx.uriOf('mod.clw');
        const got = cache().getTokensForNameSearch?.(uri, 'Hits');
        assert.strictEqual(got && `${got.read}:${got.reason}`, 'full:nothing_skipped');
        assert.ok(cache().closedFileCache.has(TokenCache.canonicalKey(uri)), 'kept as any full read of a closed file is');
    });

    test('the lines of a file are not planned when it is known beforehand that it is read in full', async () => {
        fx = createDiskSolution(FILES);
        const uri = fx.uriOf('mod.clw');
        let sparseLines: { planSparseLines: (...args: unknown[]) => unknown } | undefined;
        try { sparseLines = require('../tokenizer/SparseLines'); } catch { sparseLines = undefined; }
        assert.ok(sparseLines && cache().getTokensForNameSearch, 'the sparse read exists');
        const original = sparseLines.planSparseLines;
        let planned = 0;
        sparseLines.planSparseLines = (...args: unknown[]) => { planned++; return original(...args); };
        try {
            const search = (name: string) => cache().getTokensForNameSearch!(uri, name).read;
            assert.strictEqual(search('Hi.ts'), 'full');                // not a plain name
            cacheClass.sparseNameSearch = false;
            TokenCache.getInstance().clearAllTokens();
            assert.strictEqual(search('Hits'), 'full');                 // switched off
            cacheClass.sparseNameSearch = true;
            assert.strictEqual(search('Hits'), 'cached');               // held since the read above
            TokenCache.getInstance().clearAllTokens();
            fx.open('mod.clw');
            assert.strictEqual(search('Hits'), 'open');                 // open in the editor
            assert.strictEqual(planned, 0, 'plans made for files read in full for a reason known beforehand');
            TokenCache.getInstance().clearAllTokens();
            assert.strictEqual(search('Hits'), 'sparse');
            assert.strictEqual(planned, 1, 'plans made for the sparse read');
        } finally {
            sparseLines.planSparseLines = original;
        }
    });
});

suite('#936 - when the tokens of a sparse read cannot stand for the full read\'s', () => {
    const LINES = ['Meter.Bump PROCEDURE()', '  CODE', '  x# = 1', '  SELF.Hits = 2', '  y# = 3'];

    test('a plan that passes over a line and tokens that hold: no reason', () => {
        const plan = planSparseLines(LINES, 'Hits');
        assert.ok(plan.skipped > 0, 'a line is passed over');
        const tokens = new ClarionTokenizer(LINES.join('\n'), 2, false, false, plan).tokenize();
        assert.strictEqual(sparseReadFails(tokens, plan), undefined);
    });

    test('no token at all: no_tokens', () => {
        assert.strictEqual(sparseReadFails([], planSparseLines(LINES, 'Hits')), 'no_tokens');
    });

    test('no token on the file\'s last line: last_line', () => {
        const plan = planSparseLines(LINES, 'Hits');
        const tokens = new ClarionTokenizer(LINES.join('\n'), 2, false, false, plan).tokenize();
        assert.strictEqual(plan.lastLine, 4);
        assert.strictEqual(sparseReadFails(tokens.filter(t => t.line !== plan.lastLine), plan), 'last_line');
    });
});

suite('#936 - a read that is not sparse builds the structure it built before', () => {
    /** Every token of a file with what the structure pass gave it, as one hash. */
    function structureHash(file: string): { tokens: number; hash: string } {
        const text = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'test-programs', file), 'utf8');
        const tokens = new ClarionTokenizer(text).tokenize();
        const lines = tokens.map(t => [t.line, t.start, TokenType[t.type], t.value, t.subType === undefined ? '' : TokenType[t.subType],
            t.label ?? '', t.finishesAt ?? '', t.parent ? `${t.parent.line}:${t.parent.start}` : '', t.structurePrefix ?? '',
            t.executionMarker?.line ?? '', t.children?.length ?? ''].join('|'));
        return { tokens: tokens.length, hash: crypto.createHash('md5').update(lines.join('\n')).digest('hex') };
    }

    // Recorded from the build before the sparse read was added.
    const BEFORE: Record<string, { tokens: number; hash: string }> = {
        'kanban-far-test.clw': { tokens: 1395, hash: '1e3d5dbe1eb636fb8fcf9d98ca47e40f' },
        'period-terminator-test.clw': { tokens: 175, hash: 'b886e0c8b473e5e328e282f2fa3c9c79' },
        'unreachable-code/test-all-scenarios.clw': { tokens: 228, hash: 'eb9dc15b102af4d39249f285fd4b54e7' },
    };
    for (const [file, before] of Object.entries(BEFORE)) {
        test(`${file}: tokens, extents, parents and labels are unchanged`, () => {
            assert.deepStrictEqual(structureHash(file), before);
        });
    }
});
