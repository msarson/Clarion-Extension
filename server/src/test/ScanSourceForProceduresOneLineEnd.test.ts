import * as assert from 'assert';
import { scanSourceForProcedures } from '../utils/StructureDeclarationIndexer';
import { scanSourceForImplementations } from '../utils/ProjectContentsIndex';

/**
 * A structure inside a CLASS can open and close on its own line with END as well as with a
 * period: `Inner GROUP(PointType) END`. scanSourceForProcedures counted only the period
 * form, so the GROUP stayed on its structure stack and the CLASS's own END popped the GROUP
 * instead. The CLASS then stayed open until the next line that starts with END or ends with
 * a period, and every procedure before that line was read as a member prototype and dropped
 * from the procedure index. In code that line is often the END of an IF, LOOP or CASE, so the
 * loss reaches as far as the first such statement. The period form is covered in
 * ScanSourceForProcedures362.test.ts.
 */
suite('scanSourceForProcedures: a structure closed by END on the same line', () => {

    function names(src: string[]): Set<string> {
        return new Set(scanSourceForProcedures(src.join('\n'), 'C:\\x\\holder.clw').map(p => p.name));
    }

    const after = [
        '',
        'Helper              PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN',
        '',
        'Holder.Run          PROCEDURE()',
        '  CODE',
        '  RETURN'
    ];

    test('procedures after the class are indexed', () => {
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('a procedure with structured code right after the class is indexed', () => {
        // The usual shape: the first statement END after the class (here the IF's) closed the
        // left-open class, so only the procedures before it were lost. Later stays found
        // either way; Helper was the one dropped.
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) END',
            'Run                   PROCEDURE()',
            '                    END',
            '',
            'Helper              PROCEDURE(LONG pValue)',
            '  CODE',
            '  IF pValue = 0',
            '    RETURN',
            '  END',
            '',
            'Later               PROCEDURE()',
            '  CODE',
        ]);
        assert.ok(found.has('Helper'), 'the procedure before the first statement END');
        assert.ok(found.has('Later'), 'a procedure after it');
    });

    test('members after the one-line structure are still inside the class', () => {
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) END',
            'Run                   PROCEDURE()',
            'Stop                  PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is a member prototype, not a global procedure');
        assert.ok(!found.has('Stop'), 'Stop is a member prototype, not a global procedure');
        assert.ok(found.has('Helper'), 'global procedure after the class');
    });

    test('lower-case end, extra attributes, QUEUE, semicolon, no space, several in a row', () => {
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType),PRE(Inn) end',
            'Items                 QUEUE(ItemType) END',
            'Origin                GROUP(PointType);END',
            'Corner                GROUP(PointType)END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
    });

    test('a one-line structure in a class body indented with a tab', () => {
        const found = names([
            'Holder\tCLASS,TYPE',
            '\tInner\tGROUP(PointType)\tEND',
            'Run\tPROCEDURE()',
            '\tEND',
            ...after
        ]);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('END and a period inside a string do not close a structure', () => {
        // Guard against closing too early: a multi-line GROUP whose NAME holds END or a period
        // stays open after its header, and its own END closes it. (A string is never the last
        // token of a structure header, so this passes with or without the string blanking.)
        const found = names([
            'Holder              CLASS,TYPE',
            "Inner                 GROUP,NAME('END')",
            'X                       LONG',
            '                      END',
            "Outer                 GROUP,NAME('x.')",
            'Y                       LONG',
            '                      END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is still inside the class: the GROUPs did not close it early');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('a string that is the last thing on a multi-line header does not close it', () => {
        // #916. The string ends the header line, with END or a period as its last character.
        // Closing either GROUP on its header would let its own END close the class, and Run
        // would read as a global procedure. What keeps this right is that the close test is
        // anchored to the end of the line, where a string always leaves its closing quote:
        // the test fails if the anchor goes, and passes with or without the string blanking
        // in sameLineCloses (checked by removing each).
        const found = names([
            'Holder              CLASS,TYPE',
            "Inner                 GROUP,NAME('x END')",
            'X                       LONG',
            '                      END',
            "Outer                 GROUP,PRE(Out),NAME('x.')",
            'Y                       LONG',
            '                      END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is still inside the class: the GROUPs did not close it early');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('END before a trailing comment closes the structure on its line', () => {
        // #916. The comment is stripped before the count, so END is still the last word. Left
        // open, the GROUP takes the class's END and the procedures after the class are lost.
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) END ! one line',
            "Named                 GROUP(PointType),NAME('a!b') END !another",
            'Dotted                GROUP(PointType). ! and the period form',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('END or a period inside a trailing comment does not close the structure', () => {
        // #916. The header is multi-line and its own END closes it. Read as a close, the
        // comment would let that END close the class, and Run would read as a global procedure.
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) ! END',
            'X                       LONG',
            '                      END',
            'Outer                 GROUP(PointType) ! closed further down.',
            'Y                       LONG',
            '                      END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is still inside the class: the comments closed nothing');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test("a one-line structure with NAME('END') closes once, not twice", () => {
        const found = names([
            'Holder              CLASS,TYPE',
            "Inner                 GROUP(PointType),NAME('END') END",
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is still inside the class');
        assert.ok(found.has('Helper'), 'global procedure after the class');
    });

    test('a one-line CLASS or INTERFACE at the top level', () => {
        // No nesting needed: the class itself stayed open, and the procedures after it dropped.
        const found = names([
            'Holder              CLASS(Base),TYPE END',
            'IRunner             INTERFACE END',
            ...after
        ]);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('a label ending in END is not a close', () => {
        // Guard: only the text after the label and keyword is checked for END, so a structure
        // named Backend stays open until its own END.
        const found = names([
            'Holder              CLASS,TYPE',
            'Backend               GROUP',
            'X                       LONG',
            '                      END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is still inside the class');
        assert.ok(found.has('Helper'), 'global procedure after the class');
    });
});

/**
 * The implementations-only scan (#909, the project contents index) shares the structure
 * stack, so the same left-open structure hid what it lists after the class too, up to the
 * next END or period line.
 */
suite('scanSourceForProcedures: a one-line structure closed by END, implementations only', () => {

    test('procedure and method bodies after the class are listed', () => {
        const found = scanSourceForProcedures([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) END',
            'Run                   PROCEDURE()',
            '                    END',
            '',
            'Helper              PROCEDURE(LONG pValue)',   // line 5
            '  CODE',
            '  RETURN',
            '',
            'Holder.Run          PROCEDURE()',              // line 9
            '  CODE',
            '  RETURN'
        ].join('\n'), 'C:\\x\\holder.clw', { implementationsOnly: true });
        assert.deepStrictEqual(found.map(p => `${p.name}@${p.line}`), ['Helper@5', 'Holder.Run@9']);
    });

    test('a class local to a procedure keeps its methods and its owner', () => {
        const src = [
            'First               PROCEDURE()',              // line 0
            'Loc                   CLASS',                  // line 1: local to First
            'Inner                   GROUP(PointType) END',
            'Run                     PROCEDURE()',
            '                      END',
            '  CODE',
            '',
            'Loc.Run             PROCEDURE()',              // line 7
            '  CODE',
            '',
            'Second              PROCEDURE()',              // line 10
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'First', line: 0 },
            { name: 'Run', line: 7, className: 'Loc', localTo: 0, classLine: 1 },
            { name: 'Second', line: 10 },
        ]);
    });

    test('a one-line QUEUE in one procedure\'s data does not hide a later procedure\'s local class', () => {
        // Outside a class the left-open QUEUE dropped no procedure, but it kept the stack from
        // emptying, so a CLASS in a later data section was not read as local to its procedure.
        // Only while no line starting with END or ending with a period came between: First's
        // code has none, as in a procedure of plain assignments.
        const src = [
            'First               PROCEDURE()',              // line 0
            'Items                 QUEUE(ItemType) END',
            '  CODE',
            '',
            'Second              PROCEDURE()',              // line 4
            'Loc                   CLASS',                  // line 5: local to Second
            'Run                     PROCEDURE()',
            '                      END',
            '  CODE',
            '',
            'Loc.Run             PROCEDURE()',              // line 10
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'First', line: 0 },
            { name: 'Second', line: 4 },
            { name: 'Run', line: 10, className: 'Loc', localTo: 4, classLine: 5 },
        ]);
    });

    test('a one-line local class: its interface method names its procedure, and a later local class too', () => {
        const src = [
            'Owner               PROCEDURE()',              // line 0
            'Loc                   CLASS(Base),IMPLEMENTS(IWorker) END',
            '  CODE',
            '',
            'Loc.IWorker.Work    PROCEDURE()',              // line 4
            '  CODE',
            '',
            'Other               PROCEDURE()',              // line 7
            'Pad                   CLASS',                  // line 8: local to Other
            'Run                     PROCEDURE()',
            '                      END',
            '  CODE',
            '',
            'Pad.Run             PROCEDURE()',              // line 13
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'Owner', line: 0 },
            { name: 'IWorker.Work', line: 4, className: 'Loc', localTo: 0, classLine: 1 },
            { name: 'Other', line: 7 },
            { name: 'Run', line: 13, className: 'Pad', localTo: 7, classLine: 8 },
        ]);
    });
});

/**
 * #917. After a structure header the compiler counts every terminator in the run that ends
 * the line: a period or the word END, with spaces or semicolons between them
 * (test-programs/OneLineEndTest). `END.`, `END END` and `. END` are two closes. The scanners
 * counted trailing periods, and END only as the last word, so they read one: with such a line
 * as the last member of a class the class stayed open, and the procedures after it were
 * dropped as member prototypes.
 */
suite('scanSourceForProcedures: several terminators after a one-line structure (#917)', () => {

    const scan = (src: string[], implementationsOnly = false) =>
        scanSourceForProcedures(src.join('\n'), 'C:\\x\\holder.clw', { implementationsOnly });
    const names = (src: string[]) => new Set(scan(src).map(p => p.name));

    const after = [
        '',
        'Helper              PROCEDURE(LONG pValue)',
        '  CODE',
        '  RETURN',
        '',
        'Holder.Run          PROCEDURE()',
        '  CODE',
        '  RETURN'
    ];
    // The class has no END of its own: the last member line closes its GROUP and the class.
    const closedByLastMember = (tail: string) => [
        'Holder              CLASS,TYPE',
        'Run                   PROCEDURE()',
        `Inner                 GROUP(PointType)${tail}`,
        ...after
    ];

    // Each of these is two closes to the compiler.
    const TWO_CLOSES = [
        ' END.', ' END END', '. END', ' end.', ' End  eNd', ' END .', '.\tEND',
        ' END;END', ' END;.', '.;END', '.;.', ' END ; END', ' END;;END',
        ' END. ! closes the class too', ' END END !END', ",NAME('END') END.", ',PRE(MyEND) END END',
    ];

    for (const tail of TWO_CLOSES) {
        test(`GROUP(PointType)${tail} as the last member closes the class`, () => {
            const found = names(closedByLastMember(tail));
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
            assert.ok(!found.has('Run'), 'Run is a member prototype');
        });

        test(`GROUP(PointType)${tail} as the last member, implementations only`, () => {
            const found = scan(closedByLastMember(tail), true);
            assert.deepStrictEqual(found.map(p => `${p.name}@${p.line}`), ['Helper@4', 'Holder.Run@8']);
        });
    }

    test('three terminators close three structures: END END.', () => {
        const src = [
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            'Outer                 GROUP',
            'Inner                   GROUP(PointType) END END.',
            ...after
        ];
        const found = names(src);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Helper@5', 'Holder.Run@9']);
    });

    test('two terminators inside a nested GROUP leave the class open for its own END', () => {
        // Guard: END END here closes Inner and Outer, and Stop is still a member.
        const found = names([
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            'Outer                 GROUP',
            'Inner                   GROUP(PointType) END END',
            'Stop                  PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Stop'), 'Stop is a member prototype');
        assert.ok(found.has('Helper'), 'global procedure after the class');
    });

    test('a semicolon after the terminator: END; and .; close once', () => {
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType) END;',
            'Origin                GROUP(PointType).;',
            'Corner                GROUP(PointType) END ; ! note',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('a class local to a procedure closed by END. keeps its methods and its owner', () => {
        const src = [
            'First               PROCEDURE()',              // line 0
            'Loc                   CLASS',                  // line 1: local to First
            'Run                     PROCEDURE()',
            'Inner                   GROUP(PointType) END.',
            '  CODE',
            '',
            'Loc.Run             PROCEDURE()',              // line 6
            '  CODE',
            '',
            'Second              PROCEDURE()',              // line 9
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'First', line: 0 },
            { name: 'Run', line: 6, className: 'Loc', localTo: 0, classLine: 1 },
            { name: 'Second', line: 9 },
        ]);
    });

    test('.END with no space counts as two closes (the compiler refuses the line)', () => {
        // A pin, not a requirement. The compiler does not read `.END` as two terminators: it
        // refuses the line itself (test-programs/OneLineEndTest/README.md), so no source that
        // builds depends on this count. It is here so a change to it is seen.
        const found = names(closedByLastMember('.END'));
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
    });

    // Guards: one close, and no more. Counted as two, the line would close the class and Run
    // would read as a global procedure. `OVER(Rec.Buffer) END` has a period before the run:
    // the run must not start early. `DIM(2).` has nothing before its run that reads as a
    // terminator, so it fails only if the period form itself breaks. Neither shape was
    // compiled (OVER and DIM on a member GROUP are assumed); only the count is asserted.
    const ONE_CLOSE = [
        ',PRE(Inn) end', ';END', 'END', ' END ! one. END', ' END ! END END.',
        ",NAME('END') END", ",NAME('END.') END", ",NAME('END END').", ',PRE(MyEND) END', ',PRE(MyEND).',
        ',OVER(Rec.Buffer) END', ',DIM(2).',
    ];
    for (const tail of ONE_CLOSE) {
        test(`guard: GROUP(EndType)${tail} closes once`, () => {
            const found = names([
                'Holder              CLASS,TYPE',
                `Inner                 GROUP(EndType)${tail}`,
                'Run                   PROCEDURE()',
                '                    END',
                ...after
            ]);
            assert.ok(!found.has('Run'), 'Run is still inside the class');
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        });
    }

    // Guards: no close at all. Each header is multi-line and its own END closes it. Read as a
    // close, the header would let that END close the class, and Run would read as global.
    // The last two hold END or a period before a closing parenthesis, where no run can start.
    // `GROUP(END)` is not known to compile (END is a reserved word); `OVER(Rec.EndDate)` was
    // not compiled either. Only the count is asserted.
    const NO_CLOSE = [
        'Inner                 GROUP(END)',
        'Inner                 GROUP,OVER(Rec.EndDate)',
        'Backend               GROUP',
        'Weekend               GROUP,PRE(MyEND)',
        'Inner                 GROUP(EndType)',
        'Inner                 GROUP(EndType),PRE(MyEND)',
        "Inner                 GROUP,NAME('END')",
        "Inner                 GROUP,NAME('END END.')",
        "Inner                 GROUP,NAME('x. END')",
        'Inner                 GROUP(PointType) ! END END.',
        'Inner                 GROUP(PointType),PRE(MyEND) ! END;END',
    ];
    for (const header of NO_CLOSE) {
        test(`guard: ${header.replace(/\s+/g, ' ')} stays open`, () => {
            const found = names([
                'Holder              CLASS,TYPE',
                header,
                'X                       LONG',
                '                      END',
                'Run                   PROCEDURE()',
                '                    END',
                ...after
            ]);
            assert.ok(!found.has('Run'), 'Run is still inside the class');
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        });
    }
});
