/**
 * #924 - one library procedure prototyped in two headers, each included by a different
 * program: what Find All References and Rename list today. A pin, not a wanted answer.
 *
 *     liba.clw / libb.inc   MODULE('lib.dll') / <indent>LibProc(LONG),NAME('LibProc') / END
 *     one.clw               PROGRAM / MAP / INCLUDE('liba.clw'),ONCE / END / CODE / LibProc(1)
 *     two.clw               PROGRAM / MAP / INCLUDE('libb.inc'),ONCE / END / CODE / LibProc(2)
 *
 * With a solution loaded, each program's list holds the prototype in the header it includes and its own call. The
 * other header's prototype and the other program's call are left out: a call is kept only
 * when it resolves to the declaration the request started from (#923), and the other
 * program's call resolves to the other header.
 *
 * Compiled on Clarion 10: both programs build and import the same export of the library, a
 * program with no library fails on that one external name, and a program that includes both
 * headers is refused (`Indistinguishable new prototype`). So the two prototypes are one
 * procedure, and one list of all four lines would be the complete answer.
 */
import * as assert from 'assert';
import { setServerInitialized } from '../serverState';
import { askReferencesAndRename, createReferencesFixture, Sources } from './support/referencesFixture';

const HEADER = ["  MODULE('lib.dll')", "    LibProc(LONG),NAME('LibProc')", '  END'];
const program = (header: string, argument: number) => ['  PROGRAM', '  MAP', `    INCLUDE('${header}'),ONCE`, '  END', '  CODE', `  LibProc(${argument})`];

for (const [first, second] of [['liba.clw', 'libb.inc'], ['liba.clw', 'libb.clw'], ['liba.inc', 'libb.inc']]) {
    const sources: Sources = { 'one.clw': program(first, 1), 'two.clw': program(second, 2), [first]: HEADER, [second]: HEADER };
    const ofFirst = [`${first}:1`, 'one.clw:5'];
    const ofSecond = [`${second}:1`, 'two.clw:5'];

    for (const solution of [true, false]) {
        suite(`One procedure prototyped in ${first} and ${second}, a program for each, ${solution ? 'with a solution loaded' : 'with no solution'} (#924)`, () => {
            const from: Array<[string, string, string, string[]]> = [
                ['the call in the first program', 'one.clw', '  LibProc', ofFirst],
                ['the call in the second program', 'two.clw', '  LibProc', ofSecond],
                ['the prototype in the first header', first, '    LibProc', ofFirst],
                ['the prototype in the second header', second, '    LibProc', ofSecond],
            ];
            for (const [where, file, start, own] of from) {
                // With no solution the list is not always the cursor's own: the procedure index
                // holds a prototype of each .inc header under the one name, and which of them
                // answers varies from run to run. Pinned there as one program's pair or the
                // other's, never both.
                test(`today, from ${where}: ${solution ? 'that header and that program only' : "one program's pair, not both"}`, async () => {
                    setServerInitialized(true);
                    const fx = await createReferencesFixture(sources, solution ? { P1: ['one.clw'], P2: ['two.clw'] } : undefined);
                    try {
                        const got = await askReferencesAndRename(fx, sources, file, start);
                        const pairs = solution ? [own] : [ofFirst, ofSecond];
                        const isPair = (list: unknown) => pairs.some(pair => JSON.stringify(pair) === JSON.stringify(list));
                        assert.ok(isPair(got.refs), `Find All References: ${JSON.stringify(got.refs)}`);
                        assert.ok(isPair(got.rename), `Rename: ${JSON.stringify(got.rename)}`);
                    } finally {
                        await fx.dispose();
                        setServerInitialized(false);
                    }
                });
            }
        });
    }
}
