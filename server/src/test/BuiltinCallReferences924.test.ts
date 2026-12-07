/**
 * #924 - Find All References and Rename at a call of a built-in that nothing declares answer
 * at once.
 *
 *     host.clw     PROGRAM / MAP ... END / CODE / Disable(1)
 *
 * Nothing places a declaration for such a call, so the request went on to the project-wide
 * hunt for a procedure of that name: every source of the solution read twice, to list nothing.
 *
 * Guards: a procedure the program declares under a built-in's name is still found and listed,
 * from its calls, its prototype and its implementation; so is one a procedure's own MAP
 * declares, and a method of that name called on an object.
 */
import * as assert from 'assert';
import { setServerInitialized } from '../serverState';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { askReferencesAndRename, createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

/** Runs `body` and returns how many times the project-wide hunt was entered meanwhile. */
async function huntsDuring(body: () => Promise<unknown>): Promise<number> {
    const proto = ReferencesProvider.prototype as unknown as { findProcedureReferences: (...args: unknown[]) => unknown };
    const original = proto.findProcedureReferences;
    let entered = 0;
    proto.findProcedureReferences = function (this: unknown, ...args: unknown[]) { entered++; return original.apply(this, args); };
    try { await body(); } finally { proto.findProcedureReferences = original; }
    return entered;
}

const MEMBER = (call: string) => ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', call];

/** Nothing declares Disable: both calls are of the built-in. */
const UNDECLARED: Sources = {
    'host.clw': ['  PROGRAM', '  MAP', "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', '  CODE', '  Disable(1)', '  Helper()'],
    'member.clw': MEMBER('  Disable(2)'),
};

/** The program MAP declares Disable, and the program implements it. */
const DECLARED: Sources = {
    'host.clw': [
        '  PROGRAM',
        '  MAP',
        'Disable PROCEDURE(LONG pWhat)',
        "    MODULE('member.clw')",
        'Helper PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
        '  Disable(1)',
        'Disable PROCEDURE(LONG pWhat)',
        '  CODE',
    ],
    'member.clw': MEMBER('  Disable(2)'),
};

/** A file the program MAP includes prototypes Disable, with the keyword. */
const INCLUDED: Sources = {
    'host.clw': ['  PROGRAM', '  MAP', "    INCLUDE('libmap.clw'),ONCE", "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', '  CODE', '  Disable(1)'],
    'libmap.clw': ["  MODULE('x.dll')", "Disable PROCEDURE(long),name('LibDisable')", '  END'],
    'member.clw': MEMBER('  Disable(2)'),
};

/**
 * A file the program MAP includes prototypes Disable without the keyword, as library map
 * files are written; its body is in a module of its own.
 */
const INCLUDED_KEYWORDLESS: Sources = {
    'host.clw': ['  PROGRAM', '  MAP', "    INCLUDE('libmap.clw'),ONCE", "    MODULE('member.clw')", 'Helper PROCEDURE()', '    END', '  END', '  CODE', '  Disable(1)'],
    'libmap.clw': ["  MODULE('impl.clw')", '    Disable(LONG)', '  END'],
    'impl.clw': ["  MEMBER('host.clw')", 'Disable PROCEDURE(LONG pWhat)', '  CODE'],
    'member.clw': MEMBER('  Disable(2)'),
};

/** A class has a method named Disable. */
const METHOD: Sources = {
    'host.clw': [
        '  PROGRAM',
        '  MAP',
        '  END',
        'Thing CLASS',
        'Disable PROCEDURE()',
        '  END',
        'obj Thing',
        '  CODE',
        '  obj.Disable()',
        'Thing.Disable PROCEDURE()',
        '  CODE',
    ],
};

/** A procedure's own MAP declares Disable. */
const LOCAL: Sources = {
    'host.clw': [
        '  PROGRAM',
        '  MAP',
        'Worker PROCEDURE()',
        '  END',
        '  CODE',
        'Worker PROCEDURE()',
        '  MAP',
        'Disable PROCEDURE(LONG pWhat)',
        '  END',
        '  CODE',
        '  Disable(1)',
        'Disable PROCEDURE(LONG pWhat)',
        '  CODE',
    ],
};

/** A procedure's own MAP declares Disable in a module of its own; the hunt is what answers for it with no solution. */
const LOCAL_MODULE: Sources = {
    'host.clw': [
        '  PROGRAM',
        '  MAP',
        'Worker PROCEDURE()',
        '  END',
        '  CODE',
        'Worker PROCEDURE()',
        '  MAP',
        "    MODULE('localmod.clw')",
        'Disable PROCEDURE(LONG pWhat)',
        '    END',
        '  END',
        '  CODE',
        '  Disable(1)',
    ],
    'localmod.clw': ["  MEMBER('host.clw')", 'Disable PROCEDURE(LONG pWhat)', '  CODE', '  Disable(2)'],
};

for (const solution of [true, false]) {
    const projects = (files: string[]) => solution ? { P: files } : undefined;
    const mode = solution ? 'with a solution loaded' : 'with no solution';

    suite(`A call of a built-in that nothing declares, ${mode} (#924)`, () => {
        let fx: ReferencesFixture;
        suiteSetup(async () => { setServerInitialized(true); fx = await createReferencesFixture(UNDECLARED, projects(['host.clw', 'member.clw'])); });
        suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

        for (const file of ['host.clw', 'member.clw']) {
            test(`from ${file}: nothing listed, and no hunt through the project`, async () => {
                let got: unknown;
                const hunts = await huntsDuring(async () => { got = await askReferencesAndRename(fx, UNDECLARED, file, '  Disable'); });
                assert.deepStrictEqual(got, { refs: [], rename: 'refused' }); // nothing to rename, as before
                assert.strictEqual(hunts, 0, 'hunts entered');
            });
        }

        test('guard: a call of a procedure nothing declares, not a built-in, is still hunted for', async () => {
            const sources: Sources = { ...UNDECLARED, 'member.clw': MEMBER('  Nowhere(2)') };
            const other = await createReferencesFixture(sources, projects(['host.clw', 'member.clw']));
            try {
                const hunts = await huntsDuring(() => askReferencesAndRename(other, sources, 'member.clw', '  Nowhere'));
                assert.ok(hunts > 0, 'hunts entered');
            } finally {
                await other.dispose();
            }
        });
    });

    suite(`A procedure declared under a built-in's name, ${mode} (#924)`, () => {
        const cases: Array<[string, Sources, string[], Array<[string, string, string]>, string[]]> = [
            ['in the program MAP', DECLARED, ['host.clw', 'member.clw'],
                [['the call in the program', 'host.clw', '  Disable'], ['the call in a MEMBER module', 'member.clw', '  Disable'], ['the prototype', 'host.clw', 'Disable']],
                ['host.clw:2', 'host.clw:8', 'host.clw:9', 'member.clw:5']],
            ['in a file the program MAP includes', INCLUDED, ['host.clw', 'member.clw'],
                [['the call in the program', 'host.clw', '  Disable'], ['the call in a MEMBER module', 'member.clw', '  Disable'], ['the prototype', 'libmap.clw', 'Disable']],
                ['host.clw:8', 'libmap.clw:1', 'member.clw:5']],
            ['without the keyword, in a file the program MAP includes', INCLUDED_KEYWORDLESS, ['host.clw', 'member.clw', 'impl.clw'],
                [['the call in the program', 'host.clw', '  Disable'], ['the call in a MEMBER module', 'member.clw', '  Disable'],
                    ['the prototype', 'libmap.clw', '    Disable'], ['the body', 'impl.clw', 'Disable']],
                ['host.clw:8', 'impl.clw:1', 'libmap.clw:1', 'member.clw:5']],
            ["in a procedure's own MAP", LOCAL, ['host.clw'],
                [['the call', 'host.clw', '  Disable']],
                ['host.clw:10', 'host.clw:11', 'host.clw:7']],
            ["in a procedure's own MAP, implemented in a module of its own", LOCAL_MODULE, ['host.clw', 'localmod.clw'],
                [['the call in the procedure', 'host.clw', '  Disable'], ['the prototype', 'host.clw', 'Disable'],
                    ['the call in the module', 'localmod.clw', '  Disable'], ['the implementation', 'localmod.clw', 'Disable']],
                ['host.clw:12', 'host.clw:8', 'localmod.clw:1', 'localmod.clw:3']],
            ['as a method, called on an object', METHOD, ['host.clw'],
                [['the call', 'host.clw', '  obj.Disable']],
                ['host.clw:4', 'host.clw:8', 'host.clw:9']],
        ];
        for (const [declared, sources, files, from, want] of cases) {
            for (const [where, file, start] of from) {
                test(`${declared}, from ${where}: its own list`, async () => {
                    const fx = await createReferencesFixture(sources, projects(files));
                    try {
                        setServerInitialized(true);
                        const got = await askReferencesAndRename(fx, sources, file, start);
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
