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

    test('.END with no space closes nothing (the compiler refuses the line)', () => {
        // A pin, not a requirement. The compiler does not read `.END` as two terminators: it
        // refuses the line itself (test-programs/OneLineEndTest/README.md), so no source that
        // builds depends on this count. Since #918 END glued to a period is the end of a name
        // (`SELF.End`), so the GROUP and the class stay open and AfterType is taken for a member.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Run             PROCEDURE',
            'Settings        GROUP(SettingsType).END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass']);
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

// #918. A member line, a field or a prototype, can end in the same run of terminators, and
// the compiler counts it as it does after a header (test-programs/OneLineEndTest): `X LONG END`
// closes the GROUP it is the last field of, `Run PROCEDURE END` the class. So does the last
// line of a header continued with `|`. The scan counted only the periods that end a member
// line, so the structure stayed open, and a type declared after it was taken for a member
// and not indexed.
suite('StructureDeclarationIndexer - a member line that also closes a structure (#918)', () => {

    const afterType = ['AfterType     GROUP,TYPE', 'Value           LONG', '              END'];
    const flat = (line: string) => line.replace(/\s+/g, ' ');

    // The last field of a GROUP inside a class closes the GROUP, and only the GROUP: Extra
    // after it is still a member, and the class END closes the class.
    const ONE_CLOSE_FIELDS = [
        'Flags             LONG END',
        'Flags             LONG end',
        'Flags             LONG;END',
        'Flags             LONG ; END',
        'Flags             LONG.;',
        'Flags             LONG END;',
        'Flags             LONG END ! the last field. END',
        "Flags             LONG,NAME('END') END",
        "Flags             STRING(20),NAME('x.') END",
        'Flags\tLONG\tEND',
        'Rate              REAL(1.5) END',
        'Trend             LIKE(Rec.Trend) END',
        'Backend           LONG END',
    ];
    for (const field of ONE_CLOSE_FIELDS) {
        test(`${flat(field)} closes its GROUP and not the class`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                'Settings        GROUP',
                field,
                'Extra           GROUP(ExtraType) END',
                'Run             PROCEDURE',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    // The last prototype closes the class or interface: there is no END line after it.
    const CLOSING_PROTOTYPES = [
        'Run             PROCEDURE END',
        'Run             PROCEDURE() END',
        'Run             PROCEDURE(),VIRTUAL END',
        'Run             PROCEDURE(LONG pEnd),LONG END',
        'Run             PROCEDURE();END',
        'Run             PROCEDURE() END;',
        'Run             FUNCTION(),LONG end',
        'Run             PROCEDURE(LONG pEnd) END ! END',
    ];
    for (const prototype of CLOSING_PROTOTYPES) {
        test(`${flat(prototype)} closes its class`, () => {
            const n = names(['HolderClass   CLASS,TYPE', 'Flags           LONG', prototype, ...afterType].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    test('END after the last field closes a class, and after the last field of a GROUP,TYPE the type', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Run             PROCEDURE',
            'Flags           LONG END',
            'RecType       GROUP,TYPE',
            'Total           LONG;END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'RecType', 'AfterType']);
    });

    test('a GROUP nested in a GROUP,TYPE after a field that closes nothing is still a member', () => {
        // Inner is inside RecType, so it is not indexed. `Flags LONG END` closes Inner and
        // `Count LONG;END` closes RecType: left open, RecType would take AfterType as a member.
        const n = names([
            'RecType       GROUP,TYPE',
            'Total           LONG',
            'Inner           GROUP',
            'Flags             LONG END',
            'Count           LONG;END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['RecType', 'AfterType']);
    });

    // Two closes: the GROUP and the class, which has no END of its own.
    const TWO_CLOSE_FIELDS = [
        'Flags             LONG END.',
        'Flags             LONG END END',
        'Flags             LONG. END',
        'Flags             LONG END;END',
        'Flags             LONG.;.',
        'Flags             LONG.;END',
        "Flags             LONG,NAME('END') END END ! END",
    ];
    for (const field of TWO_CLOSE_FIELDS) {
        test(`${flat(field)} as the last line closes the GROUP and the class`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                'Run             PROCEDURE',
                'Settings        GROUP',
                field,
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    test('a header continued with | is closed by END on its last line', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP(SettingsType), |',
            '                  PRE(Set) END',
            'Extra           GROUP(ExtraType) END',
            'Run             PROCEDURE',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('a header continued with | and closed by END. on its last line closes the class too', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Run             PROCEDURE',
            'Settings        GROUP(SettingsType), |',
            '                  PRE(Set) END.',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('a field continued with | whose last line ends in END closes its GROUP', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP',
            'Flags             LONG, |',
            "                    NAME('x') END",
            'Extra           GROUP(ExtraType) END',
            'Run             PROCEDURE',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('Flags LONG.END with no space closes nothing (the compiler refuses the line)', () => {
        // A pin, not a requirement, as for a header: no source that builds depends on it.
        // END glued to a period is the end of a name, so the GROUP and the class stay open
        // and AfterType is taken for a member.
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Run             PROCEDURE',
            'Settings        GROUP',
            'Flags             LONG.END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass']);
    });

    // Guards: a field that closes nothing. The GROUP's own END closes it. Read as a close,
    // the field would let that END close the class, and Extra would be indexed as a global
    // type. LIKE and OVER of a dotted name were not compiled; only the count is asserted.
    const OPEN_FIELDS = [
        'Flags             LONG',
        'Backend           LONG',
        'Weekend           &Backend',
        'Trend             LIKE(Rec.Trend)',
        'Flags             LONG,OVER(Rec.EndDate)',
        "Flags             LONG,NAME('END')",
        "Flags             STRING(20),NAME('x END')",
        "Flags             STRING(20),NAME('END.')",
        'Flags             LONG ! END',
        'Flags             LONG ! closed further down.',
        'Flags             LONG ! END;END.',
        'Rate              REAL(1.5)',
        'Flags             LONG,DIM(2)',
    ];
    for (const field of OPEN_FIELDS) {
        test(`guard: ${flat(field)} closes nothing`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                'Settings        GROUP',
                field,
                '                END',
                'Extra           GROUP(ExtraType) END',
                'Run             PROCEDURE',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    // Guards: a prototype that closes nothing. Read as a close, it would end the class, and
    // Extra after it would be indexed as a global type.
    const OPEN_PROTOTYPES = [
        'Run             PROCEDURE',
        'Run             PROCEDURE(LONG pEnd)',
        'Send            PROCEDURE(LONG pEnd),LONG',
        'Run             PROCEDURE(),LONG',
        'Run             PROCEDURE(<LONG pEnd>),STRING,VIRTUAL',
        'Run             PROCEDURE(REAL pRate=1.5),REAL',
        "Run             PROCEDURE(),NAME('END')",
        'Run             PROCEDURE() ! END',
        'Run             PROCEDURE(),LONG ! returns at the END.',
        'AtEnd           PROCEDURE',
        'Append          FUNCTION(STRING pEnd),BYTE,PROC',
    ];
    for (const prototype of OPEN_PROTOTYPES) {
        test(`guard: ${flat(prototype)} closes nothing`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                prototype,
                'Extra           GROUP(ExtraType) END',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    test('guard: a | continuation with no terminator closes nothing', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP(SettingsType), |',
            '                  PRE(Set)',
            'Flags             LONG, |',
            "                    NAME('END')",
            '                END',
            'Run             PROCEDURE(LONG pEnd), |',
            '                  LONG',
            'Extra           GROUP(ExtraType) END',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });

    test('guard: a period after a field or a continuation line still closes once', () => {
        const n = names([
            'HolderClass   CLASS,TYPE',
            'Settings        GROUP',
            'Flags             LONG.',
            'Limits          GROUP(LimitType), |',
            '                  PRE(Lim).',
            'Extra           GROUP(ExtraType) END',
            'Run             PROCEDURE',
            '              END',
            ...afterType,
        ].join('\n'));
        assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
    });
});

// #918 review. END glued to a period, a colon or a word character is the end of a name, not
// a terminator; a JOIN's END; and what a code line does to a stale stack. The reasons are
// with the same suites in ScanSourceForProceduresOneLineEnd.test.ts.
suite('StructureDeclarationIndexer - END glued to a name, JOIN, and a stale stack (#918)', () => {

    const afterType = ['AfterType     GROUP,TYPE', 'Value           LONG', '              END'];

    // Read as a close, the line would end the class, and Extra would be indexed.
    const NAMES_ENDING_IN_END = [
        '  x = SELF.End',
        '  RETURN Rec.End',
        '  Total = Loc:End',
        '  Total = Rec.Sub.End',
        '  x = SELF.End ! END',
        // Guards: these two end in `)`, so no run starts and they passed on the old pattern too.
        'Finish          LIKE(Rec.End),PRE(Fin:End)',
        'Last            LONG,OVER(Loc:End)',
    ];
    for (const line of NAMES_ENDING_IN_END) {
        test(`${line.trim().replace(/\s+/g, ' ')} closes nothing`, () => {
            const n = names([
                'HolderClass   CLASS,TYPE',
                'Run             PROCEDURE',
                line,
                'Extra           GROUP(ExtraType) END',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    const STILL_CLOSES = [
        'Flags           LONG. END',
        'Flags           LONG END.',
        'Flags           LONG;END',
        'Flags           LONG(1)END',
        "Flags           LONG,NAME('z')END",
        'Flags           LONG .;END',
    ];
    for (const line of STILL_CLOSES) {
        test(`guard: ${line.replace(/\s+/g, ' ')} still closes the class`, () => {
            const n = names(['HolderClass   CLASS,TYPE', 'Run             PROCEDURE', line, ...afterType].join('\n'));
            assert.deepStrictEqual(n, ['HolderClass', 'AfterType']);
        });
    }

    const JOIN = '                  JOIN(CUS:CusKey, ORD:CusID)';
    const INNER = '                    JOIN(REG:RegKey, CUS:RegionID)';
    const JOINS: [string, string[]][] = [
        ['a one-line JOIN END', [JOIN + ' END']],
        ['a one-line JOIN closed by a period', [JOIN + '.']],
        ['a one-line JOIN with a PROJECT', [JOIN + ';PROJECT(CUS:Name);END']],
        ['a multi-line JOIN', [JOIN, '                    PROJECT(CUS:Name)', '                  END']],
        ['a JOIN whose last PROJECT ends in END', [JOIN, '                    PROJECT(CUS:Name) END']],
        ['a nested JOIN', [JOIN, INNER, '                    END', '                  END']],
        ['a nested one-line JOIN END', [JOIN, INNER + ' END', '                  END']],
        ['a nested JOIN END END', [JOIN, INNER + ' END END']],
        ['two one-line JOINs', [JOIN + ' END', JOIN + ' END']],
    ];
    for (const [title, join] of JOINS) {
        test(`${title}: the types after the VIEW are indexed, and a member is not`, () => {
            const n = names([
                'OrdView       VIEW(Orders)',
                '                PROJECT(ORD:ID)',
                ...join,
                '              END',
                'HolderClass   CLASS,TYPE',
                'Extra           GROUP(ExtraType) END',
                '              END',
                ...afterType,
            ].join('\n'));
            assert.deepStrictEqual(n, ['OrdView', 'HolderClass', 'AfterType']);
        });
    }

    // Not a compiler-checked rule: the stack is already wrong when a code line is read with
    // a structure on it, and a terminator that ends the line takes an entry off. Recovery,
    // as a period ending such a line always was. AfterType is indexed once every entry is gone.
    const POPS: [string[], number][] = [
        [['  IF a THEN b END'], 1],
        [['  LOOP WHILE x; y END'], 1],
        [['  IF a THEN b.'], 1],
        [['  CASE x; OF 1; y; END END'], 2],
        [['  IF a THEN b END', '  LOOP WHILE x; y END'], 2],
        [['  x = y + 1', '  RETURN'], 0],
    ];
    for (const [code, pops] of POPS) {
        test(`stale stack: ${code.map(l => l.trim()).join(' / ')} takes ${pops} off it`, () => {
            for (const depth of [1, 2]) {
                const n = names([
                    'HolderClass   CLASS,TYPE',
                    ...(depth === 2 ? ['Settings        GROUP'] : []),
                    'Flags             LONG',
                    ...code,
                    ...afterType,
                ].join('\n'));
                assert.deepStrictEqual(n, pops >= depth ? ['HolderClass', 'AfterType'] : ['HolderClass'], `with ${depth} left open`);
            }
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
