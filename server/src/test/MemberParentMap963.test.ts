/**
 * #963 review - hover asks whether the MEMBER parent's MAP declares a procedure before giving a
 * built-in's card; the parent is resolved once and its tokens come from TokenCache, so repeated
 * hovers neither resolve it again nor tokenize it again. A parent not found is not remembered.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { toFsPath } from '../utils/UriUtils';
import { HoverProvider } from '../providers/HoverProvider';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, Sources } from './support/referencesFixture';

suite('#963 review - the MEMBER parent is resolved and read once, not on every hover', () => {
    const MODULES: Sources = {
        'main.clw': [
            '  PROGRAM',
            '  MAP',
            "    MODULE('modB.clw')",
            'Clip PROCEDURE(STRING pText, LONG pWidth),STRING',
            'CallerB PROCEDURE()',
            '    END',
            '  END',
            '  CODE',
            '  CallerB()',
        ],
        'modB.clw': [
            "  MEMBER('main.clw')",
            'CallerB PROCEDURE',
            'T        STRING(20)',
            '  CODE',
            "  T = Clip('a', 2)",
            '  T = UPPER(T)',
            'Clip PROCEDURE(STRING pText, LONG pWidth)',
            '  CODE',
            "  RETURN 'x'",
        ],
        'modC.clw': [
            "  MEMBER('late.clw')",
            'CallerC PROCEDURE',
            '  CODE',
            "  Clip('a', 2)",
        ],
    };
    let fx: ReferencesFixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(MODULES);
    });
    suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const newResolver = () => (new HoverProvider() as any).procedureResolver;

    test("repeated hovers' checks resolve the parent once and do not tokenize it again", async () => {
        const resolver = newResolver();
        const doc = fx.open('modB.clw');
        let resolves = 0;
        const resolveFile = resolver.crossFileResolver.resolveFile.bind(resolver.crossFileResolver);
        resolver.crossFileResolver.resolveFile = async (...a: unknown[]) => { resolves++; return resolveFile(...a); };
        assert.strictEqual(await resolver.memberParentMapDeclares('Clip', doc, MODULES['modB.clw'][4]), true, 'the parent MAP declares Clip');

        let tokenized = 0;
        const tokenize = ClarionTokenizer.prototype.tokenize;
        ClarionTokenizer.prototype.tokenize = function (this: ClarionTokenizer) { tokenized++; return tokenize.call(this); };
        try {
            for (const [word, line, declared] of [['UPPER', 5, false], ['Clip', 4, true], ['UPPER', 5, false]] as Array<[string, number, boolean]>) {
                assert.strictEqual(await resolver.memberParentMapDeclares(word, doc, MODULES['modB.clw'][line]), declared, word);
            }
        } finally {
            ClarionTokenizer.prototype.tokenize = tokenize;
        }
        assert.deepStrictEqual({ resolves, tokenized }, { resolves: 1, tokenized: 0 });
    });

    test('a parent not found yet is looked for again: once it exists its MAP answers', async () => {
        const resolver = newResolver();
        const doc = fx.open('modC.clw');
        assert.strictEqual(await resolver.memberParentMapDeclares('Clip', doc, MODULES['modC.clw'][3]), false, 'no parent yet');
        const late = path.join(path.dirname(toFsPath(doc.uri)), 'late.clw');
        fs.writeFileSync(late, ['  PROGRAM', '  MAP', "    MODULE('modC.clw')", 'Clip PROCEDURE(STRING pText, LONG pWidth),STRING',
            'CallerC PROCEDURE()', '    END', '  END', '  CODE'].join('\r\n'));
        try {
            assert.strictEqual(await resolver.memberParentMapDeclares('Clip', doc, MODULES['modC.clw'][3]), true, 'the parent, written since');
        } finally {
            fs.unlinkSync(late);
        }
    });
});
