import * as assert from 'assert';
import { scanSourceForDeclarations, scanSourceForProcedures } from '../utils/StructureDeclarationIndexer';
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

    test('.END with no space closes nothing (the compiler refuses the line)', () => {
        // A pin, not a requirement. The compiler does not read `.END` as two terminators: it
        // refuses the line itself (test-programs/OneLineEndTest/README.md), so no source that
        // builds depends on this count. Since #918 END glued to a period is the end of a name
        // (`SELF.End`), so the GROUP and the class stay open and Helper reads as a member.
        const found = names(closedByLastMember('.END'));
        assert.ok(!found.has('Helper'), 'the class is still open');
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

/**
 * #918. A member line, a field or a prototype, can end in the same run of terminators as a
 * structure header, and the compiler counts it the same way (test-programs/OneLineEndTest):
 * `X LONG END` closes the GROUP it is the last field of, `Run PROCEDURE() END` the class,
 * `X LONG END.` both. So does the last line of a header continued with `|`. The scanners
 * counted only the periods that end a member line, so the structure stayed open: a GROUP
 * took the class's END, the class stayed open, and the procedures after it were dropped as
 * member prototypes.
 */
suite('scanSourceForProcedures: a member line that also closes a structure (#918)', () => {

    const scan = (src: string[], implementationsOnly = false) =>
        scanSourceForProcedures(src.join('\n'), 'C:\\x\\holder.clw', { implementationsOnly });
    const names = (src: string[]) => new Set(scan(src).map(p => p.name));
    const listed = (src: string[]) => scan(src, true).map(p => `${p.name}@${p.line}`);
    const flat = (line: string) => line.replace(/\s+/g, ' ');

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

    // The last field of a GROUP inside a class closes the GROUP, and only the GROUP.
    const ONE_CLOSE_FIELDS = [
        'X                       LONG END',
        'X                       LONG end',
        'X                       LONG;END',
        'X                       LONG ; END',
        'X                       LONG.;',
        'X                       LONG END;',
        'X                       LONG END ! the last field. END',
        "X                       LONG,NAME('END') END",
        "X                       STRING(20),NAME('x.') END",
        'X\tLONG\tEND',
        'R                       REAL(1.5) END',
        'T                       LIKE(Rec.Trend) END',
        'Backend                 LONG END',
    ];
    for (const field of ONE_CLOSE_FIELDS) {
        const src = [
            'Holder              CLASS,TYPE',
            'Inner                 GROUP',
            field,
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ];
        test(`${flat(field)} closes its GROUP and not the class`, () => {
            const found = names(src);
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
            assert.ok(!found.has('Run'), 'Run is a member prototype: the class is still open after the field');
        });
        test(`${flat(field)} closes its GROUP, implementations only`, () => {
            assert.deepStrictEqual(listed(src), ['Helper@6', 'Holder.Run@10']);
        });
    }

    // The last prototype closes the class or interface: there is no END line after it.
    const CLOSING_PROTOTYPES = [
        'Run                   PROCEDURE() END',
        'Run                   PROCEDURE(),VIRTUAL END',
        'Run                   PROCEDURE(LONG pEnd),LONG END',
        'Run                   PROCEDURE();END',
        'Run                   PROCEDURE() END;',
        'Run                   FUNCTION(),LONG end',
        'Run                   PROCEDURE(LONG pEnd) END ! END',
    ];
    for (const prototype of CLOSING_PROTOTYPES) {
        for (const header of ['Holder              CLASS,TYPE', 'IRunner             INTERFACE']) {
            const src = [header, prototype, ...after];
            const title = `${flat(prototype)} closes its ${header.includes('CLASS') ? 'class' : 'interface'}`;
            test(title, () => {
                const found = names(src);
                assert.ok(found.has('Helper'), 'global procedure after the structure');
                assert.ok(found.has('Holder.Run'), 'method implementation after the structure');
                assert.ok(!found.has('Run'), 'Run is a member prototype');
            });
            test(`${title}, implementations only`, () => {
                assert.deepStrictEqual(listed(src), ['Helper@3', 'Holder.Run@7']);
            });
        }
    }

    test('Z LONG END as the last field closes the class', () => {
        const src = ['Holder              CLASS,TYPE', 'Run                   PROCEDURE()', 'Z                     LONG END', ...after];
        const found = names(src);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.deepStrictEqual(listed(src), ['Helper@4', 'Holder.Run@8']);
    });

    // Two closes: the GROUP and the class, which has no END of its own.
    const TWO_CLOSE_FIELDS = [
        'X                       LONG END.',
        'X                       LONG END END',
        'X                       LONG. END',
        'X                       LONG END;END',
        'X                       LONG.;.',
        'X                       LONG.;END',
        "X                       LONG,NAME('END') END END ! END",
    ];
    for (const field of TWO_CLOSE_FIELDS) {
        const src = [
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            'Inner                 GROUP',
            field,
            ...after
        ];
        test(`${flat(field)} as the last line closes the GROUP and the class`, () => {
            const found = names(src);
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
            assert.ok(!found.has('Run'), 'Run is a member prototype');
        });
        test(`${flat(field)} as the last line, implementations only`, () => {
            assert.deepStrictEqual(listed(src), ['Helper@5', 'Holder.Run@9']);
        });
    }

    test('a header continued with | is closed by END on its last line', () => {
        const src = [
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType), |',
            '                        PRE(Inn) END',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ];
        const found = names(src);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.deepStrictEqual(listed(src), ['Helper@6', 'Holder.Run@10']);
    });

    test('a header continued with | and closed by END. on its last line closes the class too', () => {
        const src = [
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            'Inner                 GROUP(PointType), |',
            '                        PRE(Inn) END.',
            ...after
        ];
        const found = names(src);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.deepStrictEqual(listed(src), ['Helper@5', 'Holder.Run@9']);
    });

    test('a field continued with | whose last line ends in END closes its GROUP', () => {
        const src = [
            'Holder              CLASS,TYPE',
            'Inner                 GROUP',
            'X                       LONG, |',
            "                          NAME('x') END",
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ];
        const found = names(src);
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.deepStrictEqual(listed(src), ['Helper@7', 'Holder.Run@11']);
    });

    test('a class local to a procedure closed by END after its last prototype keeps its methods and its owner', () => {
        const src = [
            'First               PROCEDURE()',              // line 0
            'Loc                   CLASS',                  // line 1: local to First
            'Z                       LONG',
            'Run                     PROCEDURE() END',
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

    test('a GROUP closed by END after its last field does not hide a later procedure\'s local class', () => {
        // Outside a class the left-open GROUP dropped no procedure, but it kept the stack from
        // emptying, so a CLASS in a later data section was not read as local to its procedure.
        const src = [
            'First               PROCEDURE()',              // line 0
            'Rec                   GROUP',
            'Y                       LONG;END',
            '  CODE',
            '',
            'Second              PROCEDURE()',              // line 5
            'Loc                   CLASS',                  // line 6: local to Second
            'Run                     PROCEDURE()',
            '                      END',
            '  CODE',
            '',
            'Loc.Run             PROCEDURE()',              // line 11
            '  CODE',
        ].join('\n');
        assert.deepStrictEqual(scanSourceForImplementations(src), [
            { name: 'First', line: 0 },
            { name: 'Second', line: 5 },
            { name: 'Run', line: 11, className: 'Loc', localTo: 5, classLine: 6 },
        ]);
    });

    test('X LONG.END with no space closes nothing (the compiler refuses the line)', () => {
        // A pin, not a requirement, as for a header: no source that builds depends on it.
        // END glued to a period is the end of a name, so the GROUP and the class stay open.
        const found = names([
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            'Inner                 GROUP',
            'X                       LONG.END',
            ...after
        ]);
        assert.ok(!found.has('Helper'), 'the class is still open');
        assert.ok(!found.has('Run'), 'Run is a member prototype');
    });

    // Guards: a field that closes nothing. The GROUP's own END closes it. Read as a close,
    // the field would let that END close the class, and Run would read as a global procedure.
    // LIKE and OVER of a dotted name were not compiled; only the count is asserted.
    const OPEN_FIELDS = [
        'X                       LONG',
        'Backend                 LONG',
        'Weekend                 &Backend',
        'T                       LIKE(Rec.Trend)',
        'X                       LONG,OVER(Rec.EndDate)',
        "X                       LONG,NAME('END')",
        "X                       STRING(20),NAME('x END')",
        "X                       STRING(20),NAME('END.')",
        'X                       LONG ! END',
        'X                       LONG ! closed further down.',
        'X                       LONG ! END;END.',
        'R                       REAL(1.5)',
        'X                       LONG,DIM(2)',
    ];
    for (const field of OPEN_FIELDS) {
        test(`guard: ${flat(field)} closes nothing`, () => {
            const found = names([
                'Holder              CLASS,TYPE',
                'Inner                 GROUP',
                field,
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

    // Guards: a prototype that closes nothing. Read as a close, it would end the class, and
    // Stop after it would read as a global procedure.
    const OPEN_PROTOTYPES = [
        'Run                   PROCEDURE()',
        'Run                   PROCEDURE(LONG pEnd)',
        'Send                  PROCEDURE(LONG pEnd),LONG',
        'Run                   PROCEDURE(),LONG',
        'Run                   PROCEDURE(<LONG pEnd>),STRING,VIRTUAL',
        'Run                   PROCEDURE(REAL pRate=1.5),REAL',
        "Run                   PROCEDURE(),NAME('END')",
        'Run                   PROCEDURE() ! END',
        'Run                   PROCEDURE(),LONG ! returns at the END.',
        'AtEnd                 PROCEDURE',
        'Append                FUNCTION(STRING pEnd),BYTE,PROC',
    ];
    for (const prototype of OPEN_PROTOTYPES) {
        test(`guard: ${flat(prototype)} closes nothing`, () => {
            const found = names([
                'Holder              CLASS,TYPE',
                prototype,
                'Stop                  PROCEDURE()',
                '                    END',
                ...after
            ]);
            assert.ok(!found.has('Stop'), 'Stop is still inside the class');
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        });
    }

    test('guard: a | continuation with no terminator closes nothing', () => {
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP(PointType), |',
            '                        PRE(Inn)',
            'X                       LONG, |',
            "                          NAME('END')",
            '                      END',
            'Run                   PROCEDURE(LONG pEnd), |',
            '                        LONG',
            'Stop                  PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run') && !found.has('Stop'), 'Run and Stop are still inside the class');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });

    test('guard: a period after a field or a continuation line still closes once', () => {
        const found = names([
            'Holder              CLASS,TYPE',
            'Inner                 GROUP',
            'X                       LONG.',
            'Outer                 GROUP(PointType), |',
            '                        PRE(Out).',
            'Run                   PROCEDURE()',
            '                    END',
            ...after
        ]);
        assert.ok(!found.has('Run'), 'Run is a member prototype');
        assert.ok(found.has('Helper'), 'global procedure after the class');
        assert.ok(found.has('Holder.Run'), 'method implementation after the class');
    });
});

/**
 * #918 review. END is a terminator only as a word of its own. Glued to a period, a colon or
 * a word character it is the end of a name: `SELF.End`, `Loc:End`, `Rec.End`. A member line
 * does not end that way, but a code line does, and it reaches the member count whenever a
 * structure is still on the stack. (The compiler refuses `.END` with no space after a header
 * or a field: test-programs/OneLineEndTest.)
 */
suite('scanSourceForProcedures: END glued to a name is not a terminator (#918)', () => {

    const names = (src: string[]) =>
        new Set(scanSourceForProcedures(src.join('\n'), 'C:\\x\\holder.clw').map(p => p.name));
    const after = ['', 'Helper              PROCEDURE(LONG pValue)', '  CODE', '  RETURN'];

    // Each line is read with the class open. Read as a close, it would end the class, and
    // Stop after it would read as a global procedure.
    const NAMES_ENDING_IN_END = [
        '  x = SELF.End',
        '  RETURN Rec.End',
        '  Total = Loc:End',
        '  Total = Rec.Sub.End',
        '  x = SELF.End ! END',
        // Guards: these two end in `)`, so no run starts and they passed on the old pattern too.
        'Finish                LIKE(Rec.End),PRE(Fin:End)',
        'Last                  LONG,OVER(Loc:End)',
    ];
    for (const line of NAMES_ENDING_IN_END) {
        test(`${line.trim().replace(/\s+/g, ' ')} closes nothing`, () => {
            const found = names([
                'Holder              CLASS,TYPE',
                'Run                   PROCEDURE()',
                line,
                'Stop                  PROCEDURE()',
                '                    END',
                ...after
            ]);
            assert.ok(!found.has('Stop'), 'Stop is still inside the class');
            assert.ok(found.has('Helper'), 'global procedure after the class');
        });
    }

    // Guards: END as a word of its own still closes, whatever stands before it.
    const STILL_CLOSES = [
        'Z                     LONG. END',
        'Z                     LONG END.',
        'Z                     LONG;END',
        'Z                     LONG(1)END',
        'Z                     LONG,NAME(\'z\')END',
        'Z                     LONG .;END',
    ];
    for (const line of STILL_CLOSES) {
        test(`guard: ${line.replace(/\s+/g, ' ')} still closes the class`, () => {
            const found = names(['Holder              CLASS,TYPE', 'Run                   PROCEDURE()', line, ...after]);
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(!found.has('Run'), 'Run is a member prototype');
        });
    }
});

/**
 * #918 review. A JOIN in a VIEW is a structure of its own with no label: its END, on the
 * JOIN line or later, closes the JOIN and not the VIEW (test-programs/OneLineEndTest). The
 * scanners do not put a JOIN on their stack, so a JOIN's END pops the VIEW and the VIEW's own
 * END finds nothing to pop. A VIEW is never inside another structure (the compiler refuses
 * one in a CLASS or a GROUP), so the stack is empty either way once the VIEW is done: what
 * follows the VIEW is read the same. These pin that.
 */
suite('scanSourceForProcedures: a VIEW with a JOIN (#918)', () => {

    const JOIN = '                        JOIN(CUS:CusKey, ORD:CusID)';
    const INNER = '                          JOIN(REG:RegKey, CUS:RegionID)';
    const JOINS: [string, string[]][] = [
        ['a one-line JOIN END', [JOIN + ' END']],
        ['a one-line JOIN closed by a period', [JOIN + '.']],
        ['a one-line JOIN with a PROJECT', [JOIN + ';PROJECT(CUS:Name);END']],
        ['a multi-line JOIN', [JOIN, '                          PROJECT(CUS:Name)', '                        END']],
        ['a JOIN whose last PROJECT ends in END', [JOIN, '                          PROJECT(CUS:Name) END']],
        ['a nested JOIN', [JOIN, INNER, '                          END', '                        END']],
        ['a nested one-line JOIN END', [JOIN, INNER + ' END', '                        END']],
        ['a nested JOIN END END', [JOIN, INNER + ' END END']],
        ['two one-line JOINs', [JOIN + ' END', JOIN + ' END']],
    ];

    for (const [title, join] of JOINS) {
        test(`${title}: a class after the VIEW in a data section is still local`, () => {
            const classLine = 4 + join.length;
            const src = [
                'First               PROCEDURE()',              // line 0
                'OrdView               VIEW(Orders)',
                '                        PROJECT(ORD:ID)',
                ...join,
                '                      END',
                'Loc                   CLASS',                  // classLine: local to First
                'Run                     PROCEDURE()',
                '                      END',
                '  CODE',
                '',
                'Loc.Run             PROCEDURE()',              // classLine + 5
                '  CODE',
                '',
                'Second              PROCEDURE()',              // classLine + 8
                '  CODE',
            ].join('\n');
            assert.deepStrictEqual(scanSourceForImplementations(src), [
                { name: 'First', line: 0 },
                { name: 'Run', line: classLine + 5, className: 'Loc', localTo: 0, classLine },
                { name: 'Second', line: classLine + 8 },
            ]);
        });

        test(`${title}: a class and a procedure after the VIEW at module level`, () => {
            const found = new Set(scanSourceForProcedures([
                'OrdView             VIEW(Orders)',
                '                      PROJECT(ORD:ID)',
                ...join,
                '                    END',
                'Holder              CLASS,TYPE',
                'Run                   PROCEDURE()',
                '                    END',
                '',
                'Helper              PROCEDURE(LONG pValue)',
                '  CODE',
                '',
                'Holder.Run          PROCEDURE()',
                '  CODE',
            ].join('\n'), 'C:\\x\\holder.clw').map(p => p.name));
            assert.ok(!found.has('Run'), 'Run is a member prototype');
            assert.ok(found.has('Helper'), 'global procedure after the class');
            assert.ok(found.has('Holder.Run'), 'method implementation after the class');
        });
    }
});

/**
 * #918 review. What a code line does when a structure is still on the stack. This is not a
 * compiler-checked rule: source that builds never has a structure open in a code section,
 * so the stack is already wrong when these lines are reached, and a terminator that ends
 * one of them takes an entry off it. That is recovery, as a period ending such a line always
 * was. Pinned so a change to it is seen.
 */
suite('scanSourceForProcedures: code lines met with a stale structure stack (#918)', () => {

    // A class that is never closed, alone (one entry left on the stack) or with a GROUP in
    // it that is not closed either (two). Later is found once every entry is gone.
    const names = (code: string[], depth: number) => new Set(scanSourceForProcedures([
        'Holder              CLASS,TYPE',
        ...(depth === 2 ? ['Inner                 GROUP'] : []),
        'X                       LONG',
        'Helper              PROCEDURE()',
        '  CODE',
        ...code,
        '',
        'Later               PROCEDURE()',
        '  CODE',
    ].join('\n'), 'C:\\x\\holder.clw').map(p => p.name));

    const POPS: [string[], number][] = [
        [['  IF a THEN b END'], 1],
        [['  LOOP WHILE x; y END'], 1],
        [['  IF a THEN b.'], 1],
        [['  CASE x; OF 1; y; END END'], 2],
        [['  IF a THEN b END', '  LOOP WHILE x; y END'], 2],
        [['  x = y + 1', '  RETURN'], 0],
    ];
    for (const [code, pops] of POPS) {
        test(`${code.map(l => l.trim()).join(' / ')} takes ${pops} off the stack`, () => {
            for (const depth of [1, 2]) {
                const found = names(code, depth);
                assert.ok(!found.has('Helper'), 'Helper is read as a member: the class was open');
                assert.strictEqual(found.has('Later'), pops >= depth, `Later, with ${depth} left open`);
            }
        });
    }
});

/**
 * #919. A MAP and a MODULE are closed by the run of terminators that ends a prototype line,
 * as a class is by the run that ends a member line (test-programs/OneLineEndTest, compiled on
 * Clarion 10 and 12): `Helper PROCEDURE(LONG pValue) END` as the last prototype of a MODULE
 * closes the MODULE, `END END` the MODULE and the MAP. scanSourceForProcedures keeps MAP and
 * MODULE on a depth counter of its own, which went down only on a line that starts with END
 * or is a single period. A MAP closed any other way stayed open until the next line of code
 * that starts with END: the implementations-only scan dropped the procedure bodies before it
 * as prototypes, the default scan read each indented `Name(...)` statement as a prototype,
 * and a class declared after the MAP lost its END to the counter and stayed open.
 */
suite('scanSourceForProcedures: a prototype line that also closes its MAP or MODULE (#919)', () => {

    const scan = (src: string[], implementationsOnly = false) =>
        scanSourceForProcedures(src.join('\n'), 'C:\\x\\main.clw', { implementationsOnly });
    const flat = (line: string) => line.trim().replace(/\s+/g, ' ');

    const MODULE = "    MODULE('helpers.clw')";
    const PROTO = 'Helper              PROCEDURE(LONG pValue)';
    const SHORTHAND = '      Helper(LONG),LONG';
    const LOCAL = 'Local               PROCEDURE()';
    const END = '  END';

    // What follows the MAP: statements, or a class and then statements. Offsets are from the
    // first line after the MAP.
    const CODE_AFTER = [
        'Count               LONG',
        '  CODE',
        '  Local()',
        '',
        'Local               PROCEDURE()',
        '  CODE',
        '  Report(Count)',
        '',
        'Holder.Run          PROCEDURE()',
        '  CODE',
        '  RETURN',
    ];
    const CLASS_AFTER = [
        'Holder              CLASS,TYPE',
        'Run                   PROCEDURE()',
        '                    END',
        ...CODE_AFTER,
    ];
    const AFTER: [string, string[], string[]][] = [
        ['code', CODE_AFTER, ['Local+4', 'Holder.Run+8']],
        ['a class', CLASS_AFTER, ['Local+7', 'Holder.Run+11']],
    ];
    /** What the scan finds after the declarations, as `name+offset`. */
    const foundAfter = (declarations: string[], after: string[], implementationsOnly: boolean) => {
        const first = 1 + declarations.length;
        return scan(['  PROGRAM', ...declarations, ...after], implementationsOnly)
            .filter(p => p.line >= first).map(p => `${p.name}+${p.line - first}`);
    };
    /** Both scans read what follows `declarations` as they would after a MAP closed by END. */
    const readsOnAfter = (title: string, declarations: string[]) => {
        for (const [what, after, expected] of AFTER) {
            test(`${title}: ${what} after it`, () => {
                assert.deepStrictEqual(foundAfter(declarations, after, false), expected, 'default scan');
                assert.deepStrictEqual(foundAfter(declarations, after, true), expected, 'implementations only');
            });
        }
    };
    const prototypes = (declarations: string[]) =>
        scan(['  PROGRAM', ...declarations, ...CODE_AFTER]).filter(p => p.line <= declarations.length).map(p => p.name);

    // One close: the last prototype of a MODULE closes the MODULE, and the MAP END follows.
    const ONE_CLOSE = [
        PROTO + ' END', PROTO + '.', PROTO + ';END', PROTO + ',LONG,PROC END', PROTO + ' end ! note',
        PROTO + ",NAME('END') END", PROTO + ' END;', PROTO + '.;', SHORTHAND + ' END', SHORTHAND + '.',
    ];
    for (const line of ONE_CLOSE) {
        readsOnAfter(`${flat(line)} closes its MODULE`, ['  MAP', MODULE, line, LOCAL, END]);
        // In a MAP with no MODULE the same line closes the MAP.
        readsOnAfter(`${flat(line)} closes its MAP`, ['  MAP', LOCAL, line]);
    }

    // Two closes: the MODULE and the MAP, which has no END of its own.
    const TWO_CLOSES = [
        [PROTO + ' END END'], [PROTO + ' END.'], [PROTO + ' END;END'], [SHORTHAND + ' END END'],
        [PROTO, '    END END'], [PROTO, '    END.'], [PROTO, '    ..'], [PROTO, '    . .'],
        [PROTO + ', |', '                      LONG,PROC END END'],
    ];
    for (const lines of TWO_CLOSES) {
        readsOnAfter(`${lines.map(flat).join(' / ')} closes its MODULE and the MAP`, ['  MAP', LOCAL, MODULE, ...lines]);
    }

    readsOnAfter('a prototype continued with | whose last line ends in END closes its MODULE',
        ['  MAP', MODULE, PROTO + ', |', '                      LONG,PROC END', LOCAL, END]);

    // A MODULE that opens and closes on one line.
    readsOnAfter("MODULE('helpers.clw') END", ['  MAP', MODULE + ' END', LOCAL, END]);
    readsOnAfter("MODULE('helpers.clw').", ['  MAP', MODULE + '.', LOCAL, END]);
    readsOnAfter("MODULE('helpers.clw') END END closes the MAP too", ['  MAP', LOCAL, MODULE + ' END END']);
    readsOnAfter("MODULE('helpers.clw');Helper(LONG);END", ['  MAP', MODULE + ';Helper(LONG);END', LOCAL, END]);

    test('the prototypes of a MODULE closed on its last prototype, and the one after it, are still indexed', () => {
        assert.deepStrictEqual(prototypes(['  MAP', MODULE, PROTO + ' END', LOCAL, END]), ['Helper', 'Local']);
        assert.deepStrictEqual(prototypes(['  MAP', MODULE, SHORTHAND + ' END', '      Other(LONG)', END]), ['Helper', 'Other']);
        assert.deepStrictEqual(prototypes(['  MAP', LOCAL, MODULE, PROTO + ' END END']), ['Local', 'Helper']);
    });

    test('a second MODULE after one closed on its last prototype is read as a MODULE', () => {
        const declarations = ['  MAP', MODULE, PROTO + ' END', "    MODULE('more.clw')", '      Other(LONG),LONG', '    END', LOCAL, END];
        assert.deepStrictEqual(prototypes(declarations), ['Helper', 'Other', 'Local']);
        for (const [, after, expected] of AFTER) {
            assert.deepStrictEqual(foundAfter(declarations, after, false), expected);
            assert.deepStrictEqual(foundAfter(declarations, after, true), expected);
        }
    });

    test('a MAP in a method closed on its last prototype: the procedures after the method are found', () => {
        const src = [
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            '                    END',
            '',
            'Holder.Run          PROCEDURE()',
            '  MAP',
            'Inner                 PROCEDURE() END',
            '  CODE',
            '  Inner()',
            '',
            'Inner               PROCEDURE()',
            '  CODE',
            '  RETURN',
            '',
            'Later               PROCEDURE()',
            '  CODE',
        ];
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Holder.Run@4', 'Inner@6', 'Inner@10', 'Later@14']);
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Holder.Run@4', 'Inner@10', 'Later@14']);
    });

    // --- Guards: lines that close nothing, and MAPs closed the usual way. -----------------

    // The text of each ends in the letters END, a period or a closing parenthesis, and the
    // compiler closes nothing for it: the MAP or MODULE needs its own END.
    const NO_CLOSE = [
        'Helper              PROCEDURE(LONG pEnd)', 'Helper              PROCEDURE(LONG pValue),BackEnd',
        "Helper              PROCEDURE(LONG pValue),NAME('END')", "Helper              PROCEDURE(LONG pValue),NAME('x.')",
        'Helper              PROCEDURE(LONG pValue),DLL(1)', 'Helper              PROCEDURE(LONG pValue) ! END',
        'Helper              PROCEDURE(LONG pValue) ! closes nothing.', 'Append              PROCEDURE(LONG pValue)',
        'Loc:End             PROCEDURE(LONG pValue)', '      Send(LONG),LONG', '      Helper(LONG pEnd)',
        "      Helper(LONG),LONG,NAME('END')", '      Helper(LONG) ! END',
        // Review: an INCLUDE, a real-number default, attributes that end the line, a comment line.
        "    INCLUDE('x.inc'),ONCE", 'Calc                PROCEDURE(REAL r=1.5)', 'Helper              PROCEDURE(LONG pValue),RAW',
        'Helper              PROCEDURE(LONG pValue),PASCAL', '      Helper(LONG),LONG,RAW,PASCAL', '    ! the last one. END',
    ];
    for (const line of NO_CLOSE) {
        readsOnAfter(`guard: ${flat(line)} closes nothing, in a MODULE`, ['  MAP', MODULE, line, '    END', LOCAL, END]);
        readsOnAfter(`guard: ${flat(line)} closes nothing, in a MAP`, ['  MAP', LOCAL, line, END]);
    }

    readsOnAfter('guard: a prototype continued with |, its MODULE closed by END on its own line',
        ['  MAP', MODULE, PROTO + ', |', '                      LONG,PROC', '    END', LOCAL, END]);
    readsOnAfter('guard: two MODULEs, each closed by END on its own line',
        ['  MAP', MODULE, PROTO, '    END', "    MODULE('more.clw')", '      Other(LONG),LONG', '    END', LOCAL, END]);
    readsOnAfter("guard: a MODULE whose name holds a period, MODULE('a.dll'), closed by END on its own line",
        ['  MAP', "    MODULE('a.dll')", PROTO, '    END', LOCAL, END]);
    readsOnAfter('guard: a comment line between two prototypes of a MODULE',
        ['  MAP', MODULE, PROTO, '    ! Helper is the last one. END', '      Other(LONG),LONG', '    END', LOCAL, END]);
    readsOnAfter('guard: a MODULE and its MAP closed by a period each', ['  MAP', LOCAL, MODULE, PROTO, '    .', '  .']);
    readsOnAfter('guard: MAP END on one line', ['  MAP END']);
    readsOnAfter('guard: MAP. on one line', ['  MAP.']);
    readsOnAfter('guard: MAP;Local();END on one line', ['  MAP;Local();END']);

    test('guard: a MAP in a method, closed by END on its own line', () => {
        const src = [
            'Holder              CLASS,TYPE',
            'Run                   PROCEDURE()',
            '                    END',
            '',
            'Holder.Run          PROCEDURE()',
            '  MAP',
            'Inner                 PROCEDURE()',
            '  END',
            '  CODE',
            '  Inner()',
            '',
            'Inner               PROCEDURE()',
            '  CODE',
            '  RETURN',
            '',
            'Later               PROCEDURE()',
            '  CODE',
        ];
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Holder.Run@4', 'Inner@6', 'Inner@11', 'Later@15']);
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Holder.Run@4', 'Inner@11', 'Later@15']);
    });

    test('KNOWN LIMIT: omitted text in a MAP that ends in a period closes the MAP early', () => {
        // The scanner does not skip OMIT blocks. The compiler does: this MAP builds, and it
        // needs its END (test-programs/OneLineEndTest, mapOmitProse). The scanner reads the
        // omitted line as a line of the MAP and takes its period as a terminator, so the MAP
        // is closed three lines early. Until #919 that line closed nothing, and this source
        // was read correctly: Other was indexed and the implementations-only scan left the
        // two prototypes out. Pinned as it is, not as it should be; not fixed here.
        const src = [
            '  PROGRAM',
            '  MAP',
            "    OMIT('***')",
            ' This text is prose, and it ends in a period.',
            '    ***',
            PROTO,
            '      Other(LONG),LONG',
            LOCAL,
            END,
            ...CODE_AFTER,
        ];
        // Should be Helper@5, Other@6, Local@7, Local@13, Holder.Run@17.
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Helper@5', 'Local@7', 'Local@13', 'Holder.Run@17']);
        // Should be Local@13, Holder.Run@17.
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Helper@5', 'Local@7', 'Local@13', 'Holder.Run@17']);
    });

    test('guard: more terminators than there is to close leave the depth at zero', () => {
        // Not source that builds. A depth below zero would keep the next MAP from being read
        // as one, and its prototype with no PROCEDURE keyword would not be indexed.
        const found = scan([
            '  PROGRAM',
            '  MAP',
            PROTO + ' END END END',
            '  MAP',
            '      Second(LONG),LONG',
            '  END',
            '  CODE',
        ]).map(p => p.name);
        assert.deepStrictEqual(found, ['Helper', 'Second']);
    });
});

/**
 * #919. scanSourceForDeclarations does not track MAP or MODULE. A MAP cannot be inside a
 * structure it keeps on its stack, so the stack is empty there and a prototype line that
 * closes its MAP takes nothing off it: the declarations after the MAP are indexed.
 */
suite('scanSourceForDeclarations: a prototype line that also closes its MAP or MODULE (#919)', () => {

    const MAPS: string[][] = [
        ['  MAP', "    MODULE('helpers.clw')", 'Helper              PROCEDURE(LONG pValue) END', 'Local               PROCEDURE()', '  END'],
        ['  MAP', 'Local               PROCEDURE()', "    MODULE('helpers.clw')", 'Helper              PROCEDURE(LONG pValue) END END'],
        ['  MAP', 'Local               PROCEDURE()', "    MODULE('helpers.clw')", '      Helper(LONG),LONG END.'],
        ['  MAP', 'Local               PROCEDURE()', 'Helper              PROCEDURE(LONG pValue).'],
        ['  MAP', "    MODULE('helpers.clw') END", 'Local               PROCEDURE()', '  END'],
        ['  MAP END'],
    ];
    for (const map of MAPS) {
        test(`${map.map(l => l.trim().replace(/\s+/g, ' ')).join(' / ')}: the declarations after it`, () => {
            const found = scanSourceForDeclarations([
                '  PROGRAM',
                ...map,
                'Holder              CLASS,TYPE',
                'Inner                 GROUP',
                'X                       LONG',
                '                      END',
                'Run                   PROCEDURE()',
                '                    END',
                'Rec                 GROUP,PRE(Rec)',
                'Y                     LONG',
                '                    END',
            ].join('\n'), 'C:\\x\\main.clw').map(d => `${d.name} ${d.structureType}`);
            assert.deepStrictEqual(found, ['Holder CLASS', 'Rec GROUP']);
        });
    }
});
