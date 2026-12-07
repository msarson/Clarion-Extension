/**
 * #925 - a procedure's prototype stays in its list when data of the same name is declared in
 * the file that holds the prototype.
 *
 * Data and a procedure of one name coexist (compiled for #925). In a file that declares such
 * data, a hit of the procedure search is kept when the name is used as only a procedure can
 * be, or when it is the label of a PROCEDURE line. These pin the prototype line in each
 * place a prototype is written, beside global data of a program and module data of a MEMBER
 * module, in the three ways it is written: with the keyword at column 0, with the keyword
 * and indented, and without the keyword.
 *
 * From the call, the prototype and the body: the prototype, the body and every call. From
 * the data: its declaration and its uses, and no line of the procedure.
 */
import * as assert from 'assert';
import { setServerInitialized } from '../serverState';
import { askReferencesAndRename, createReferencesFixture, Sources } from './support/referencesFixture';

const BODY = 'Tally PROCEDURE(LONG pX)';
const PROTOTYPES: Array<[string, string]> = [
    ['with the keyword, at column 0', BODY],
    ['with the keyword, indented', '    Tally PROCEDURE(LONG pX)'],
    ['without the keyword', '    Tally(LONG)'],
];

/** Where the prototype is written: the sources, the files of the project, the file of the prototype, of the data and of the body. */
const PLACES: Array<[string, (prototype: string) => Sources, string, string, string]> = [
    ['in the program MAP, beside global data', prototype => ({
        'host.clw': ['  PROGRAM', '  MAP', prototype, "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', 'Tally LONG', '  CODE', '  Tally(1)', '  Tally = 2', BODY, '  CODE'],
        'member.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', '  Tally(3)'],
    }), 'host.clw', 'host.clw', 'host.clw'],
    ['in a MODULE block of the program MAP, beside global data', prototype => ({
        'host.clw': ['  PROGRAM', '  MAP', "    MODULE('member.clw')", prototype, 'Helper PROCEDURE()', '    END', '  END', 'Tally LONG', '  CODE', '  Tally(1)', '  Tally = 2'],
        'member.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', '  Tally(3)', BODY, '  CODE'],
    }), 'host.clw', 'host.clw', 'member.clw'],
    ["in a MEMBER module's MAP, beside module data", prototype => ({
        'host.clw': ['  PROGRAM', '  MAP', "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', '  CODE', '  Helper()'],
        'member.clw': ["  MEMBER('host.clw')", '  MAP', prototype, '  END', 'Tally LONG', 'Helper PROCEDURE()', '  CODE', '  Tally(3)', '  Tally = 4', BODY, '  CODE'],
    }), 'member.clw', 'member.clw', 'member.clw'],
];

/** `file:line` of every line the predicate holds for, sorted. */
function linesWhere(sources: Sources, holds: (text: string) => boolean): string[] {
    const found: string[] = [];
    for (const [file, lines] of Object.entries(sources)) lines.forEach((text, i) => { if (holds(text)) found.push(`${file}:${i}`); });
    return found.sort();
}

for (const solution of [true, false]) {
    for (const [place, sourcesFor, prototypeFile, dataFile, bodyFile] of PLACES) {
        suite(`A prototype ${place}, ${solution ? 'with a solution loaded' : 'with no solution'} (#925)`, () => {
            for (const [written, prototype] of PROTOTYPES) {
                const sources = sourcesFor(prototype);
                const ofProcedure = linesWhere(sources, text => text === prototype || text === BODY || /^  Tally\(/.test(text));
                const ofData = linesWhere(sources, text => text === 'Tally LONG' || /^  Tally = /.test(text));
                // The prototype is the first line of its file that reads so; a body spelled the same comes after it.
                const from: Array<[string, string, string, number, string[]]> = [
                    ['a call', prototypeFile, '  Tally(', 3, ofProcedure],
                    ['the prototype', prototypeFile, prototype, prototype.length - prototype.trimStart().length + 1, ofProcedure],
                    ['the data', dataFile, 'Tally LONG', 1, ofData],
                ];
                if (!(prototype === BODY && bodyFile === prototypeFile)) from.push(['the body', bodyFile, BODY, 1, ofProcedure]);
                for (const [where, file, start, character, want] of from) {
                    test(`${written}, from ${where}: ${want === ofData ? 'the data alone' : 'the prototype, the body and every call'}`, async () => {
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
                    });
                }
            }
        });
    }
}
