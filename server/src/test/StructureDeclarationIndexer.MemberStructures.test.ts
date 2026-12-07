import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { scanSourceForDeclarations, StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { StructureFieldResolver } from '../providers/hover/StructureFieldResolver';
import { TokenHelper } from '../utils/TokenHelper';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { serverSettings } from '../serverSettings';
import { HoverFormatter } from '../providers/hover/HoverFormatter';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { TokenCache } from '../TokenCache';

// A GROUP declared inside a CLASS body, or any structure nested in a `,TYPE` structure, is
// a member of its owner: it is reached through that owner, never by its bare name. The
// type scan indexed such members as global types, so an undeclared `Settings.` completed
// with some library class's `Settings` member fields, and the hover type walk then passed
// its SDI gate and reported the first column-0 `Settings` label in the include chain -
// a plain STRING field of a FILE record - as a TYPE with every later label as a "field".

const FAKE_FILE = 'test://members.inc';
const names = (src: string) => scanSourceForDeclarations(src, FAKE_FILE).map(r => r.name);

suite('StructureDeclarationIndexer - member structures are not global types', () => {

    test('a GROUP member of a CLASS body is not indexed; the CLASS is', () => {
        const n = names([
            'SomeWidgetClass   CLASS,TYPE,MODULE(\'widget.clw\')',
            'Settings            GROUP(SettingsType)',
            '                    END',
            'Init                PROCEDURE',
            '                  END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['SomeWidgetClass']);
    });

    test('a GROUP nested in a GROUP,TYPE or QUEUE,TYPE is not indexed; the type is', () => {
        const n = names([
            'AddressType   GROUP,TYPE',
            'Street          STRING(40)',
            'Settings        GROUP',
            'Flags             LONG',
            '                END',
            '              END',
            'ItemQueueType QUEUE,TYPE',
            'Options         GROUP(OptionsType).',
            '              END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['AddressType', 'ItemQueueType']);
    });

    test('a GROUP nested in a plain global GROUP is still indexed (unchanged)', () => {
        const n = names([
            'Globals       GROUP',
            'Settings        GROUP',
            'Flags             LONG',
            '                END',
            '              END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['Globals', 'Settings']);
    });

    test('COMPILE/OMIT alternative CLASS headers share one body; later types still index', () => {
        const n = names([
            '   COMPILE(\'***\', _LibExternal_)',
            'RendererClass   CLASS,MODULE(\'runtime\'),EXTERNAL,DLL(1),TYPE',
            '   ***',
            '   OMIT(\'***\', _LibExternal_)',
            'RendererClass   CLASS,MODULE(\'render.clw\'),LINK(\'render.clw\'),TYPE',
            '   ***',
            'Options           GROUP(OptionsType)',
            '                  END',
            'Draw              PROCEDURE',
            '                END',
            'PainterClass    CLASS(RendererClass),TYPE',
            'Draw              PROCEDURE,DERIVED',
            '                END',
            'PaletteType     GROUP,TYPE',
            'Color             LONG',
            '                END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['RendererClass', 'RendererClass', 'PainterClass', 'PaletteType']);
    });

    test('a structure closed on its own line does not swallow the types after it', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP(SettingsType) END',
            'Limits          GROUP(LimitType),PRE(LIM).',
            'Run             PROCEDURE',
            '              END',
            'AfterType     GROUP,TYPE',
            'Value           LONG',
            '              END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('a string that is the last thing on a multi-line header does not close it', () => {
        // #916. Closing either GROUP on its header would let its own END close the class, and
        // the member after it would be indexed as a global type. The close test is anchored to
        // the end of the line, where a string always leaves its closing quote, so this holds
        // with or without the string blanking in sameLineCloses (checked by removing it).
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP,NAME(\'x END\')',
            'Flags             LONG',
            '                END',
            'Limits          GROUP,PRE(LIM),NAME(\'x.\')',
            'Count             LONG',
            '                END',
            'Extra           GROUP(ExtraType) END',
            'Run             PROCEDURE',
            '              END',
            'AfterType     GROUP,TYPE',
            'Value           LONG',
            '              END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('END before a trailing comment closes the structure on its line', () => {
        // #916. Left open, a member GROUP takes the class's END and the type after the class
        // reads as a member of it.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP(SettingsType) END ! one line',
            'Named           GROUP(SettingsType),NAME(\'a!b\') END !another',
            'Limits          GROUP(LimitType),PRE(LIM). ! and the period form',
            'Run             PROCEDURE',
            '              END',
            'AfterType     GROUP,TYPE',
            'Value           LONG',
            '              END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('END or a period inside a trailing comment does not close the structure', () => {
        // #916. Each header is multi-line and its own END closes it. Read as a close, the
        // comment would let that END close the class, and Extra would be indexed as global.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP(SettingsType) ! END',
            'Flags             LONG',
            '                END',
            'Limits          GROUP(LimitType) ! closed further down.',
            'Count             LONG',
            '                END',
            'Extra           GROUP(ExtraType) END',
            'Run             PROCEDURE',
            '              END',
            'AfterType     GROUP,TYPE',
            'Value           LONG',
            '              END',
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('an unterminated CLASS does not hide the next CLASS header', () => {
        assert.deepStrictEqual(names('FirstClass  CLASS\nOptions     GROUP\nSecondClass CLASS'), ['FirstClass', 'SecondClass']);
    });
});

// #917. The compiler counts every terminator in the run that ends a structure header line:
// a period or the word END, with spaces or semicolons between (test-programs/OneLineEndTest).
// The scan counted trailing periods, and END only as the last word, so `END.`, `END END` and
// `. END` read as one close: as the last member of a class they left the class open, and a
// type declared after it was taken for a member and not indexed.
suite('StructureDeclarationIndexer - several terminators after a one-line structure (#917)', () => {

    const afterType = ['AfterType     GROUP,TYPE', 'Value           LONG', '              END'];

    // Each of these is two closes to the compiler.
    const TWO_CLOSES = [
        ' END.', ' END END', '. END', ' end.', ' End  eNd', ' END .', '.\tEND',
        ' END;END', ' END;.', '.;END', '.;.', ' END ; END', ' END;;END',
        ' END. ! closes the class too', ' END END !END', ",NAME('END') END.", ',PRE(MyEND) END END',
    ];
    for (const tail of TWO_CLOSES) {
        test(`GROUP(SettingsType)${tail} as the last member closes the class`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                'Run             PROCEDURE',
                `Settings        GROUP(SettingsType)${tail}`,
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    test('three terminators close three structures: END END.', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Run             PROCEDURE',
            'Outer           GROUP',
            'Settings          GROUP(SettingsType) END END.',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('two terminators inside a nested GROUP leave the class open for its own END', () => {
        // Guard: Extra is still a member, so it is not indexed.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Outer           GROUP',
            'Settings          GROUP(SettingsType) END END',
            'Extra           GROUP(ExtraType) END',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('a semicolon after the terminator: END; and .; close once', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP(SettingsType) END;',
            'Limits          GROUP(LimitType).;',
            'Corner          GROUP(LimitType) END ; ! note',
            'Run             PROCEDURE',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('a header that ends in just .; closes once', () => {
        // Read as no close, Limits takes the class END and AfterType is lost as a member; read
        // as two, the class closes early and Extra is indexed.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Limits          GROUP(LimitType).;',
            'Extra           GROUP(ExtraType) END',
            'Run             PROCEDURE',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('.END with no space counts as two closes (the compiler refuses the line)', () => {
        // A pin, not a requirement. The compiler does not read `.END` as two terminators: it
        // refuses the line itself (test-programs/OneLineEndTest/README.md), so no source that
        // builds depends on this count. It is here so a change to it is seen.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Run             PROCEDURE',
            'Settings        GROUP(SettingsType).END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    // Guards: one close, and no more. Counted as two, the line would close the class and the
    // member after it would be indexed as a global type. `OVER(Rec.Buffer) END` has a period
    // before the run: the run must not start early. `DIM(2).` has nothing before its run that
    // reads as a terminator, so it fails only if the period form itself breaks. Neither shape
    // was compiled (OVER and DIM on a member GROUP are assumed); only the count is asserted.
    const ONE_CLOSE = [
        ',PRE(Inn) end', ';END', 'END', ' END ! one. END', ' END ! END END.',
        ",NAME('END') END", ",NAME('END.') END", ",NAME('END END').", ',PRE(MyEND) END', ',PRE(MyEND).',
        ',OVER(Rec.Buffer) END', ',DIM(2).',
    ];
    for (const tail of ONE_CLOSE) {
        test(`guard: GROUP(EndType)${tail} closes once`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                `Settings        GROUP(EndType)${tail}`,
                'Extra           GROUP(ExtraType) END',
                'Run             PROCEDURE',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    // Guards: no close at all. Each header is multi-line and its own END closes it. Read as a
    // close, the header would let that END close the class, and Extra would be indexed.
    // The first two hold END or a period before a closing parenthesis, where no run can start.
    // `GROUP(END)` is not known to compile (END is a reserved word); `OVER(Rec.EndDate)` was
    // not compiled either. Only the count is asserted.
    const NO_CLOSE = [
        'Settings        GROUP(END)',
        'Settings        GROUP,OVER(Rec.EndDate)',
        'Backend         GROUP',
        'Weekend         GROUP,PRE(MyEND)',
        'Settings        GROUP(EndType)',
        'Settings        GROUP(EndType),PRE(MyEND)',
        "Settings        GROUP,NAME('END')",
        "Settings        GROUP,NAME('END END.')",
        "Settings        GROUP,NAME('x. END')",
        'Settings        GROUP(SettingsType) ! END END.',
        'Settings        GROUP(SettingsType),PRE(MyEND) ! END;END',
    ];
    for (const header of NO_CLOSE) {
        test(`guard: ${header.replace(/\s+/g, ' ')} stays open`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                header,
                'Flags             LONG',
                '                END',
                'Extra           GROUP(ExtraType) END',
                'Run             PROCEDURE',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }
});

suite('TokenHelper.findTypeDeclarationLabel', () => {
    const tokens = (src: string) => new ClarionTokenizer(src).tokenize();

    test('skips a same-named data field and finds the structure that declares the type', () => {
        const t = tokens([
            'Orders       FILE,DRIVER(\'TOPSPEED\'),PRE(ORD)',
            'Record         RECORD,PRE()',
            'Settings         STRING(200)',
            '               END',
            '             END',
            'Settings     GROUP,TYPE',
            'Flags          LONG',
            '             END',
        ].join('\n'));
        assert.strictEqual(TokenHelper.findTypeDeclarationLabel(t, 'settings')?.line, 5);
    });

    test('an EQUATE counts as a declaration; a label that only names data returns nothing', () => {
        const t = tokens('Limit     EQUATE(10)\nCounter   LONG');
        assert.strictEqual(TokenHelper.findTypeDeclarationLabel(t, 'Limit')?.line, 0);
        assert.strictEqual(TokenHelper.findTypeDeclarationLabel(t, 'Counter'), undefined);
    });
});

suite('HoverProvider - resolveTypeNameHover skips a same-named data field', () => {
    let tmpDir: string;
    let savedLibsrc: string[] = [];
    let savedRed = '';
    const indexer = StructureDeclarationIndexer.getInstance();

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hover-type-field-'));
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        indexer.clearCache();
    });
    teardown(() => {
        serverSettings.libsrcPaths = savedLibsrc;
        serverSettings.redirectionFile = savedRed;
        indexer.clearCache();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('the walk passes a FILE field labelled like the type and reports the real GROUP,TYPE', async () => {
        // First include: a FILE whose record has a plain field labelled Settings.
        fs.writeFileSync(path.join(tmpDir, 'data.inc'), [
            'Orders       FILE,DRIVER(\'TOPSPEED\'),PRE(ORD)',
            'Record         RECORD,PRE()',
            'Settings         STRING(200)',
            'Notes            STRING(40)',
            '               END',
            '             END',
        ].join('\n'));
        // Second include: the real type.
        fs.writeFileSync(path.join(tmpDir, 'types.inc'), 'Settings     GROUP,TYPE\nFlags          LONG\n             END\n');
        const docPath = path.join(tmpDir, 'host.clw');
        fs.writeFileSync(docPath, `  PROGRAM\n  INCLUDE('data.inc')\n  INCLUDE('types.inc')\n`);
        // Put the SDI in the state a solution build leaves it in: it knows the type, so the
        // #361 gate lets the walk run.
        serverSettings.redirectionFile = 'test.red';   // getOrBuildIndex returns an empty index without one
        serverSettings.libsrcPaths = [tmpDir];
        await indexer.getOrBuildIndex(tmpDir);
        assert.ok(indexer.find('Settings', tmpDir).length > 0, 'precondition: the SDI knows Settings');

        const doc = TextDocument.create('file:///' + docPath.replace(/\\/g, '/'), 'clarion', 1, fs.readFileSync(docPath, 'utf8'));
        // Only the formatter's location link is used on this path; the other resolvers are not.
        const formatter = new HoverFormatter(new ScopeAnalyzer(TokenCache.getInstance(), undefined as never));
        const resolver = new StructureFieldResolver(formatter, undefined as never, undefined as never);
        const hover = await resolver.resolveTypeNameHover('Settings', doc);
        const md = hover ? String((hover.contents as { value: string }).value) : '';
        assert.ok(/GROUP Type/.test(md) && /types\.inc/.test(md), 'expected the GROUP in types.inc, got: ' + md);
        assert.ok(!/data\.inc/.test(md), 'the FILE field in data.inc must not be reported as the type');
    });
});
