/**
 * #925 - a procedure and data of the same name in the file that holds the procedure's
 * prototype: module data of a MEMBER module, or global data of a program, beside a prototype
 * in that file's MAP or in a MODULE block of it. Data and a procedure of one name coexist
 * (compiled for #925).
 *
 * Prototype written without the keyword (`Name(params)`, indented): no label at column 0
 * declares the procedure, so the lookup at the cursor answers the data wherever the cursor
 * is. A request on a call, on the prototype or on the body's label is the procedure's: the
 * prototype, the body and every call, and none of the data. A request on the data's
 * declaration or on a use of it is the data's.
 *
 * Pinned as they answer, not wanted:
 *  - the data's list also holds the label of the procedure's body;
 *  - known limit: with the prototype written with the keyword, at column 0, the data and
 *    the procedure are one list from every position, as before #925.
 *
 * The keyword form indented is not tested: the compiler rejects it in a MAP.
 */
import * as assert from 'assert';
import { setServerInitialized } from '../serverState';
import { askReferencesAndRename, createReferencesFixture, Sources } from './support/referencesFixture';

const BODY = 'Tally PROCEDURE(LONG pX)';
const KEYWORDLESS = '    Tally(LONG)';
const DATA = ['Tally LONG', 'Count LONG'];
const USES = ['  Tally(1)', '  Tally = 2', '  Count = Tally'];

/** Where the prototype is written: the sources, and the file that holds the prototype, the data and the calls. */
const PLACES: Array<[string, (prototype: string) => Sources, string]> = [
    ['in the program MAP, beside global data', prototype => ({
        'host.clw': ['  PROGRAM', '  MAP', prototype, "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', ...DATA, '  CODE', ...USES, BODY, '  CODE'],
        'member.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', '  Tally(3)'],
    }), 'host.clw'],
    ['in a MODULE block of the program MAP, beside global data', prototype => ({
        'host.clw': ['  PROGRAM', '  MAP', "    MODULE('member.clw')", prototype, 'Helper PROCEDURE()', '    END', '  END', ...DATA, '  CODE', ...USES],
        'member.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', '  Tally(3)', BODY, '  CODE'],
    }), 'host.clw'],
    ["in a MEMBER module's MAP, beside module data", prototype => ({
        'host.clw': ['  PROGRAM', '  MAP', "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', '  CODE', '  Helper()'],
        'member.clw': ["  MEMBER('host.clw')", '  MAP', prototype, '  END', ...DATA, 'Helper PROCEDURE()', '  CODE', ...USES, BODY, '  CODE'],
    }), 'member.clw'],
];

/** `file:line` of every line the predicate holds for, sorted. */
function linesWhere(sources: Sources, holds: (text: string) => boolean): string[] {
    const found: string[] = [];
    for (const [file, lines] of Object.entries(sources)) lines.forEach((text, i) => { if (holds(text)) found.push(`${file}:${i}`); });
    return found.sort();
}
const isCall = (text: string) => /^  Tally\(/.test(text);
const isDataLine = (text: string) => text === 'Tally LONG' || text === '  Tally = 2' || text === '  Count = Tally';

for (const solution of [true, false]) {
    const mode = solution ? 'with a solution loaded' : 'with no solution';
    const check = (sources: Sources, file: string, start: string, character: number, want: string[]) => async () => {
        setServerInitialized(true);
        const fx = await createReferencesFixture(sources, solution ? { P: ['host.clw', 'member.clw'] } : undefined);
        try {
            const got = await askReferencesAndRename(fx, sources, file, start, character);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        } finally {
            await fx.dispose();
            setServerInitialized(false);
        }
    };

    for (const [place, sourcesFor, file] of PLACES) {
        suite(`A prototype without the keyword ${place}, ${mode} (#925)`, () => {
            const sources = sourcesFor(KEYWORDLESS);
            const bodyFile = Object.keys(sources).find(name => sources[name].includes(BODY))!;
            const ofProcedure = linesWhere(sources, text => text === KEYWORDLESS || text === BODY || isCall(text));
            // Pinned: the body's label is listed with the data.
            const ofData = linesWhere(sources, text => isDataLine(text) || text === BODY);

            test('from a call: the prototype, the body and every call', check(sources, file, '  Tally(', 3, ofProcedure));
            test('from the prototype: the prototype, the body and every call', check(sources, file, KEYWORDLESS, 5, ofProcedure));
            test("from the body's label: the prototype, the body and every call", check(sources, bodyFile, BODY, 1, ofProcedure));
            test("guard, from the data's declaration: the data, as before", check(sources, file, 'Tally LONG', 1, ofData));
            test('guard, from an assignment to the data: the data, as before', check(sources, file, '  Tally = 2', 3, ofData));
            test('guard, from a read of the data: the data, as before', check(sources, file, '  Count = Tally', 11, ofData));
        });

        suite(`Known limit: a prototype with the keyword ${place}, ${mode} (#925)`, () => {
            const sources = sourcesFor(BODY);
            const merged = linesWhere(sources, text => text === BODY || isCall(text) || isDataLine(text));
            const from: Array<[string, string, number]> = [
                ['a call', '  Tally(', 3], ['the prototype', BODY, 1], ["the data's declaration", 'Tally LONG', 1],
                ['an assignment to the data', '  Tally = 2', 3], ['a read of the data', '  Count = Tally', 11],
            ];
            for (const [where, start, character] of from) {
                test(`today, from ${where}: the data and the procedure in one list`, check(sources, file, start, character, merged));
            }
        });
    }
}
