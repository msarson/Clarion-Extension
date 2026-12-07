import * as assert from 'assert';
import { scanSourceForDeclarations } from '../utils/StructureDeclarationIndexer';

/**
 * #921. The compiler never reads an unconditional OMIT('terminator') block
 * (test-programs/OneLineEndTest, the omit cases, compiled on Clarion 10 and 12): what is in it
 * is not declared, a structure header in it opens nothing, and an END or a period in it
 * closes nothing. scanSourceForDeclarations read the block as code: a line of prose such as
 * `This file is old` was indexed as a FILE named This, an omitted header with no END made
 * members of the declarations after it, and an omitted END inside a class body made global
 * types of the members after it.
 */
suite('scanSourceForDeclarations: an unconditional OMIT block (#921)', () => {

    const found = (src: string[]) =>
        scanSourceForDeclarations(src.join('\n'), 'C:\\x\\main.clw').map(d => `${d.name} ${d.structureType}`);

    const OMIT = "  OMIT('***')";
    const STARS = '  ***';
    const END = '                    END';
    const REAL = ['Real                GROUP', 'X                     LONG', END];

    test('prose in an OMIT block is no declaration: This file is old', () => {
        // The source of the issue. Outside the block the compiler reads it as a FILE too
        // (omitDataProseNoOmit: Invalid FILE attribute).
        assert.deepStrictEqual(found(['  PROGRAM', '  MAP', '  END', OMIT, 'This file is old', STARS, '  CODE']), []);
    });

    for (const directive of ["OMIT('***')", "  omit('***')", "  oMiT('***')", "  OMIT( '***' )"]) {
        test(`the directive written ${directive.trim()}${directive.startsWith(' ') ? '' : ' at column 0'}`, () => {
            assert.deepStrictEqual(found(['  PROGRAM', directive, 'This file is old', STARS, ...REAL]), ['Real GROUP']);
        });
    }

    for (const keyword of ['GROUP', 'QUEUE', 'CLASS', 'INTERFACE', 'FILE', 'VIEW', 'RECORD']) {
        test(`an omitted ${keyword} is not indexed, and the declaration after the block is`, () => {
            assert.deepStrictEqual(found(['  PROGRAM', OMIT, `Ghost               ${keyword}`, 'Y                     LONG', END, STARS, ...REAL]), ['Real GROUP']);
        });
    }

    test('an omitted EQUATE is not indexed, and an omitted ITEMIZE gives its prefix to nothing after it', () => {
        const src = ['  PROGRAM', OMIT, 'Old                 EQUATE(1)', 'Colors              ITEMIZE,PRE(Clr)', 'Red                   EQUATE', STARS, 'Later               EQUATE(2)'];
        assert.deepStrictEqual(found(src), ['Later EQUATE']);
    });

    for (const header of ['CLASS,TYPE', 'CLASS', 'GROUP,TYPE', 'QUEUE,TYPE']) {
        test(`an omitted ${header} header with no END makes no members of the declarations after it`, () => {
            // test-programs/OneLineEndTest, omitDataHeader: the header opens nothing.
            const src = [
                '  PROGRAM', OMIT, `Ghost               ${header}`, STARS,
                'Settings            GROUP', 'X                     LONG', END,
                'After               QUEUE', 'Y                     LONG', END,
            ];
            assert.deepStrictEqual(found(src), ['Settings GROUP', 'After QUEUE']);
        });
    }

    for (const omitted of [END, 'This member was removed.', 'Old                   LONG.', 'Old                   LONG END', '  ..']) {
        test(`inside a class body, omitted text closes nothing: ${omitted.trim()}`, () => {
            // The GROUP after the block is still a member of the class, not a global type.
            const src = [
                'Holder              CLASS,TYPE', 'Z                     LONG', OMIT, omitted, STARS,
                'Settings              GROUP', 'X                       LONG', '                      END',
                'Run                   PROCEDURE()', END,
                'After               GROUP', 'Y                     LONG', END,
            ];
            assert.deepStrictEqual(found(src), ['Holder CLASS', 'After GROUP']);
        });
    }

    test('an omitted structure header inside a TYPE structure leaves its END to that structure', () => {
        // test-programs/OneLineEndTest, omitInClassHeader.
        const src = [
            'AddressType         GROUP,TYPE', 'Street                STRING(40)', OMIT, 'Inner                 GROUP', STARS, END,
            'Settings            GROUP', 'X                     LONG', END,
        ];
        assert.deepStrictEqual(found(src), ['AddressType GROUP', 'Settings GROUP']);
    });

    test('the block ends at its terminator anywhere on a line, in its own case, and that whole line is omitted', () => {
        const src = [
            '  PROGRAM', "  OMIT('EndOmit')", 'Prose with ENDOMIT and endomit.',
            'Old                 GROUP', 'Bogus               QUEUE ! xxEndOmityy', ...REAL,
        ];
        assert.deepStrictEqual(found(src), ['Real GROUP']);
    });

    test('what precedes the directive on its line is read, and the block is omitted', () => {
        const src = ['  PROGRAM', "Kept                EQUATE(1);OMIT('***')", 'Old                 EQUATE(2)', STARS, 'Later               EQUATE(3)'];
        assert.deepStrictEqual(found(src), ['Kept EQUATE', 'Later EQUATE']);
    });

    test('a block that is never ended runs to the end of the file', () => {
        // Not source that builds (OMIT not terminated): nothing after the directive is read.
        assert.deepStrictEqual(found(['  PROGRAM', 'First               EQUATE(1)', OMIT, 'Old                 GROUP', END]), ['First EQUATE']);
    });

    // --- Guards: what is read as it always was. ---------------------------------------------
    for (const directive of ["  OMIT('***',_Flag_)", "  COMPILE('***',_Flag_)", "  COMPILE('***',_Flag_ = 1)", "  COMPILE('***')"]) {
        test(`guard: the declarations of a ${directive.trim()} block are indexed`, () => {
            // The scan cannot evaluate a condition, and COMPILE with none is always compiled.
            const src = ['  PROGRAM', directive, 'Either              GROUP', 'Y                     LONG', END, 'Flag                EQUATE(1)', STARS, ...REAL];
            assert.deepStrictEqual(found(src), ['Either GROUP', 'Flag EQUATE', 'Real GROUP']);
        });
    }

    test('guard: Omit in a label, in a string and in a comment opens no block', () => {
        const src = [
            '  PROGRAM',
            'Omitted             GROUP', "Text                  STRING(';OMIT(''***'')')", "Note                  STRING('x;OMIT(') ! OMIT('***')", END,
            "OmitFlag            EQUATE(1) ! ;OMIT('***')", "  ! OMIT('***')", ...REAL,
        ];
        assert.deepStrictEqual(found(src), ['Omitted GROUP', 'OmitFlag EQUATE', 'Real GROUP']);
    });

    test('LIMIT: prose in a conditional block is still read as code', () => {
        // Should be nothing when _Flag_ is not zero, which the scan cannot know.
        assert.deepStrictEqual(found(['  PROGRAM', "  OMIT('***',_Flag_)", 'This file is old', STARS, ...REAL]), ['This FILE', 'Real GROUP']);
    });

    test('LIMIT: an OMIT directive inside a conditional block is taken as read', () => {
        // When the compiler leaves the COMPILE block out it never reads the directive, and
        // needs no terminator for it: the scan skips to the end of the file.
        const src = ['  PROGRAM', "  COMPILE('+++',_Flag_)", OMIT, 'Old                 GROUP', END, '  +++', ...REAL];
        assert.deepStrictEqual(found(src), []);
    });

    test("guard: OMIT('***') ! *** is a block of that line alone", () => {
        assert.deepStrictEqual(found(['  PROGRAM', OMIT + ' ! ***', ...REAL]), ['Real GROUP']);
    });
});
