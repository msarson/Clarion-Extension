/**
 * #963 review - hover asks whether the MEMBER parent's MAP declares a procedure before giving a
 * built-in's card; the parent is resolved and tokenized once, not on every hover.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { HoverProvider } from '../providers/HoverProvider';
import { TokenCache } from '../TokenCache';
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
    };
    let fx: ReferencesFixture;
    suiteSetup(async () => {
        setServerInitialized(true);
        fx = await createReferencesFixture(MODULES);
    });
    suiteTeardown(async () => { await fx.dispose(); setServerInitialized(false); });

    test('three hovers' + "' checks resolve the parent once and tokenize it once", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const resolver = (new HoverProvider() as any).procedureResolver;
        const doc = fx.open('modB.clw');
        const counts = { resolve: 0, parentTokens: 0 };
        const resolveFile = resolver.crossFileResolver.resolveFile.bind(resolver.crossFileResolver);
        resolver.crossFileResolver.resolveFile = async (...a: unknown[]) => { counts.resolve++; return resolveFile(...a); };
        const cache = TokenCache.getInstance();
        const getTokens = cache.getTokens;
        cache.getTokens = function (this: TokenCache, d: TextDocument) {
            if (/main\.clw$/i.test(d.uri)) counts.parentTokens++;
            return getTokens.call(this, d);
        } as typeof cache.getTokens;
        try {
            for (const [word, line] of [['Clip', 4], ['UPPER', 5], ['Clip', 4]] as Array<[string, number]>) {
                await resolver.memberParentMapDeclares(word, doc, MODULES['modB.clw'][line]);
            }
            assert.strictEqual(await resolver.memberParentMapDeclares('Clip', doc, MODULES['modB.clw'][4]), true, 'the parent MAP declares Clip');
            assert.strictEqual(await resolver.memberParentMapDeclares('UPPER', doc, MODULES['modB.clw'][5]), false);
        } finally {
            cache.getTokens = getTokens;
        }
        assert.deepStrictEqual(counts, { resolve: 1, parentTokens: 1 });
    });
});
