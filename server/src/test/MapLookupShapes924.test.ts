/**
 * #924 - the MAP lookup behind Find All References and Rename, on three more shapes. Every
 * prototype here is written as library map files write them, `Name(params)` indented in a
 * MODULE block of a .clw file a MAP includes, so the symbol lookup places none of them.
 *
 *  - Two overloads of one name: pinned as it answers today. Both prototypes and every call
 *    of either are one list, whichever call or prototype the request starts from; the
 *    complete answer would be a list for each overload.
 *  - Two MEMBER modules whose own MAPs each include a header that prototypes the same name
 *    (compiled on Clarion 10: it builds, and each module calls its own): each module's call
 *    is listed with its own header's prototype and nothing of the other's.
 *  - A request already cancelled does not go on to the later stages of the lookup.
 */
import * as assert from 'assert';
import { setServerInitialized } from '../serverState';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { askReferencesAndRename, createReferencesFixture, Sources } from './support/referencesFixture';

/** The second overload and its calls are indented one space further, so each line can be asked for by its start. */
const OVERLOADS: Sources = {
    'host.clw': ['  PROGRAM', '  MAP', "    INCLUDE('libmap.clw'),ONCE", "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', '  CODE', '  LibO(1)', '   LibO(1,2)'],
    'libmap.clw': ["  MODULE('x.dll')", "    LibO(long),name('LibO1')", "     LibO(long,long),name('LibO2')", '  END'],
    'member.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', '  LibO(3)', '   LibO(3,4)'],
};

const TWO_MODULES: Sources = {
    'host.clw': ['  PROGRAM', '  MAP', "    MODULE('m1.clw')", 'Helper1 PROCEDURE()', '    END', "    MODULE('m2.clw')", 'Helper2 PROCEDURE()', '    END', '  END', '  CODE', '  Helper1()', '  Helper2()'],
    'm1.clw': ["  MEMBER('host.clw')", '  MAP', "    INCLUDE('mapa.clw'),ONCE", '  END', 'Helper1 PROCEDURE()', '  CODE', '  LibM(1)'],
    'm2.clw': ["  MEMBER('host.clw')", '  MAP', "    INCLUDE('mapb.clw'),ONCE", '  END', 'Helper2 PROCEDURE()', '  CODE', '  LibM(2)'],
    'mapa.clw': ["  MODULE('a.dll')", "    LibM(long),name('LibMA')", '  END'],
    'mapb.clw': ["  MODULE('b.dll')", "    LibM(long),name('LibMB')", '  END'],
};

for (const solution of [true, false]) {
    const mode = solution ? 'with a solution loaded' : 'with no solution';
    const check = (sources: Sources, files: string[], file: string, start: string, want: string[]) => async () => {
        setServerInitialized(true);
        const fx = await createReferencesFixture(sources, solution ? { P: files } : undefined);
        try {
            const got = await askReferencesAndRename(fx, sources, file, start);
            assert.deepStrictEqual(got.refs, want, 'Find All References');
            assert.deepStrictEqual(got.rename, want, 'Rename');
        } finally {
            await fx.dispose();
            setServerInitialized(false);
        }
    };

    suite(`Two overloads prototyped in a .clw file a MAP includes, ${mode} (#924)`, () => {
        const both = ['host.clw:8', 'host.clw:9', 'libmap.clw:1', 'libmap.clw:2', 'member.clw:5', 'member.clw:6'];
        const from: Array<[string, string, string]> = [
            ['a call of the first in the program', 'host.clw', '  LibO'], ['a call of the second in the program', 'host.clw', '   LibO'],
            ['a call of the first in a MEMBER module', 'member.clw', '  LibO'], ['a call of the second in a MEMBER module', 'member.clw', '   LibO'],
            ['the first prototype', 'libmap.clw', '    LibO'], ['the second prototype', 'libmap.clw', '     LibO'],
        ];
        for (const [where, file, start] of from) {
            test(`today, from ${where}: both overloads in one list`, check(OVERLOADS, ['host.clw', 'member.clw'], file, start, both));
        }
    });

    suite(`Two MEMBER modules whose MAPs each prototype the same name, ${mode} (#924)`, () => {
        const files = ['host.clw', 'm1.clw', 'm2.clw'];
        const first = ['m1.clw:6', 'mapa.clw:1'];
        const second = ['m2.clw:6', 'mapb.clw:1'];
        test("from the first module's call: its own prototype and call", check(TWO_MODULES, files, 'm1.clw', '  LibM', first));
        test("from the second module's call: its own prototype and call", check(TWO_MODULES, files, 'm2.clw', '  LibM', second));
        test("from the first module's prototype: that prototype and that module's call", check(TWO_MODULES, files, 'mapa.clw', '    LibM', first));
        test("from the second module's prototype: that prototype and that module's call", check(TWO_MODULES, files, 'mapb.clw', '    LibM', second));
    });
}

suite('A cancelled request and the MAP lookup (#924)', () => {
    test('the lookup stops after its first stage', async () => {
        setServerInitialized(true);
        const fx = await createReferencesFixture(OVERLOADS);
        const later: Array<[{ [name: string]: (...args: unknown[]) => unknown }, string]> = [
            [CrossFileResolver.prototype as never, 'findMapDeclarationInMemberFile'],
            [MapProcedureResolver.prototype as never, 'findDeclarationInMapIncludes'],
        ];
        const originals = later.map(([proto, name]) => proto[name]);
        let entered = 0;
        later.forEach(([proto, name], i) => { proto[name] = function (this: unknown, ...args: unknown[]) { entered++; return originals[i].apply(this, args); }; });
        try {
            const cancelled = { isCancellationRequested: true, onCancellationRequested: () => ({ dispose() { /* nothing held */ } }) };
            const doc = fx.open('member.clw');
            await new ReferencesProvider().provideReferences(doc, { line: 5, character: 4 }, { includeDeclaration: true }, cancelled as never);
            assert.strictEqual(entered, 0, 'later stages entered');
        } finally {
            later.forEach(([proto, name], i) => { proto[name] = originals[i]; });
            await fx.dispose();
            setServerInitialized(false);
        }
    });
});
