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

    // --- An OMIT block inside a MAP or MODULE. ----------------------------------------------
    // The compiler does not read the lines of an unconditional OMIT('terminator') block: the
    // block runs from the directive to the line that holds the terminator, anywhere on it and
    // in the same case, and that whole line is omitted too (the help, OMIT; compiled in
    // test-programs/OneLineEndTest, the mapOmit cases). Read as lines of the MAP, omitted prose
    // that ends in a period or in END would close it, and an omitted prototype be indexed.
    const OMIT = "    OMIT('***')";
    const STARS = '    ***';
    const OTHER = '      Other(LONG),LONG';
    /** The MAP's prototypes are `expected`, none is read as a body, and both scans read on after it. */
    const readsMap = (title: string, declarations: string[], expected: string[]) => {
        test(title, () => {
            assert.deepStrictEqual(prototypes(declarations), expected, 'prototypes of the MAP');
            const bodies = scan(['  PROGRAM', ...declarations, ...CODE_AFTER], true).filter(p => p.line <= declarations.length).map(p => p.name);
            assert.deepStrictEqual(bodies, [], 'no prototype is read as a body');
            for (const [what, after, found] of AFTER) {
                assert.deepStrictEqual(foundAfter(declarations, after, false), found, `default scan, ${what} after it`);
                assert.deepStrictEqual(foundAfter(declarations, after, true), found, `implementations only, ${what} after it`);
            }
        });
    };

    for (const prose of [' This text is prose, and it ends in a period.', ' END of the old notes', ' The last one closes it END END.', ' Old.Notes.END', '    .']) {
        readsMap(`omitted text in a MAP closes nothing: ${flat(prose)}`, ['  MAP', OMIT, prose, STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    }
    readsMap('omitted prototypes are not indexed', ['  MAP', OMIT, '      Old(LONG),LONG', 'Older               PROCEDURE()', STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('an OMIT block inside a MODULE', ['  MAP', MODULE, OMIT, ' Prose that ends in a period.', STARS, PROTO, OTHER, '    END', LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('the block ends at its terminator anywhere on a line, inside a word too',
        ['  MAP', OMIT, ' Prose here.', ' More prose with xx***yy in a word.', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('the terminator is matched in its own case',
        ['  MAP', "    OMIT('EndOmit')", ' Prose with ENDOMIT and endomit.', ' Still omitted prose.', ' EndOmit', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('the whole terminator line is omitted',
        ['  MAP', OMIT, ' Prose.', 'Bogus               PROCEDURE(LONG) *** .', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("OMIT('***') ! *** ends on its own line", ['  MAP', OMIT + ' ! ***', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('a prototype before the directive on its line is read, and the block is omitted',
        ['  MAP', "      Helper(LONG);OMIT('***')", ' Prose.', STARS, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("the rest of the directive's line is omitted",
        ['  MAP', OMIT + ';Gone(LONG)', ' Prose.', STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('a terminator that holds a quote', ['  MAP', "    OMIT('end''s here')", ' Prose.', " The end's here", PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);

    // A conditional block is read as code, as it always was: the condition is not evaluated.
    readsMap("guard: the prototypes of an OMIT('***',_Flag_) block are indexed", ['  MAP', "    OMIT('***',_Flag_)", PROTO, OTHER, STARS, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("guard: the prototypes of a COMPILE('***',_Flag_) block are indexed", ['  MAP', "    COMPILE('***',_Flag_)", PROTO, OTHER, STARS, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('guard: a prototype named like the directive', ['  MAP', 'Omit                PROCEDURE(LONG pValue)', '      Omitted(LONG)', PROTO, LOCAL, END], ['Omit', 'Omitted', 'Helper', 'Local']);
    readsMap("guard: OMIT('***') in a string or a comment opens nothing",
        ['  MAP', "Helper              PROCEDURE(LONG pValue),NAME(';OMIT(''***'')') ! ;OMIT('***')", ' ! Prose.', OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);

    test('an OMIT block outside a MAP is left out too (#921)', () => {
        // Until #921 skipping was for an open MAP or MODULE only, and this test pinned Old as
        // listed at line 5 by both scans.
        const src = [
            '  PROGRAM',
            '  MAP',
            LOCAL,
            END,
            "  OMIT('***')",
            'Old                 PROCEDURE()',
            '  CODE',
            '  ***',
            '  CODE',
            '',
            'Local               PROCEDURE()',
            '  CODE',
        ];
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Local@2', 'Local@10']);
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Local@10']);
    });

    test('an OMIT block in a MAP with no terminator runs to the end of the file', () => {
        // Not source that builds: nothing after the directive is read.
        const src = ['  PROGRAM', '  MAP', LOCAL, OMIT, ' Prose.', PROTO, END, ...CODE_AFTER];
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Local@2']);
        assert.deepStrictEqual(scan(src, true), []);
    });

    // --- #920: a conditional OMIT or COMPILE block inside a MAP or MODULE. ------------------
    // COMPILE('***',_Flag_) leaves its block out when _Flag_ is zero or not defined, and
    // OMIT('***',_Flag_) when it is not zero; the MAP still needs its END (test-programs/
    // OneLineEndTest, mapCompileConditionalFalse, mapOmitConditionalTrue). The scan does not
    // evaluate the condition, so the lines of such a block may be prototypes or may be
    // prose. Since #919 prose ending in a period or in END closed the MAP there. Inside the
    // block the terminators that end a line now count only when the line is written as a
    // prototype is: `Name(...)` or `Label PROCEDURE`, then nothing, attributes after commas,
    // a semicolon or the terminators, or the last line of such a line continued with `|`.
    const CONDITIONAL = ["    OMIT('***',_Flag_)", "    COMPILE('***',_Flag_)", "    COMPILE('***',_Flag_ = 1)"];
    // Prose, and what the default scan indexes of it: a line shaped like a prototype is
    // indexed as one, as it always was.
    const PROSE: [string, string[]][] = [
        [' Prose that ends in a period.', []],
        [' These were moved to the other module END', []],
        [' The last one closes it END END.', []],
        [' Moved.', []],
        [' Removed, see the other module.', []],
        [' Notes (old) moved.', ['Notes']],
        [' Notes (old), moved to the other module.', ['Notes']],
        [' Old PROCEDURE names were moved.', ['Old']],
        [' Old.Notes.END', []],
    ];
    for (const directive of CONDITIONAL) {
        for (const [prose, indexed] of PROSE) {
            readsMap(`${flat(directive)}: ${flat(prose)} closes nothing`,
                ['  MAP', directive, prose, STARS, PROTO, OTHER, LOCAL, END], [...indexed, 'Helper', 'Other', 'Local']);
        }
        readsMap(`${flat(directive)} in a MODULE: prose ending in a period closes nothing`,
            ['  MAP', MODULE, directive, ' Prose that ends in a period.', STARS, PROTO, OTHER, '    END', LOCAL, END], ['Helper', 'Other', 'Local']);
        readsMap(`${flat(directive)} in a MODULE: prose ending in END closes nothing`,
            ['  MAP', MODULE, directive, ' These were moved to the other module END', STARS, PROTO, OTHER, '    END', LOCAL, END], ['Helper', 'Other', 'Local']);
        readsMap(`${flat(directive)}: several lines of prose, each ending in a period`,
            ['  MAP', directive, ' The first line.', ' The second line.', '', ' The third.', STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    }

    // #921 — an unconditional OMIT block inside a conditional block, whose omitted text holds
    // the conditional block's terminator. Compiled on Clarion 10 (test-programs/
    // OneLineEndTest, mapCompileOmitHoldsTerminator): with the condition true the COMPILE
    // block ends at that omitted line, the OMIT block runs on to its `***`, and the
    // prototypes after it are declared; a `+++` line after it is refused. With the condition
    // false the source is refused. The scan does the same: it stops following the
    // conditional block at the omitted line, so the lines after the OMIT block are lines of
    // the MAP, where a prototype can be as little as `Bare.`.
    readsMap("an OMIT block in a conditional block, its omitted text holding that block's terminator",
        ['  MAP', "    COMPILE('+++',_Flag_)", OMIT, ' Prose with +++ in it, ending in a period.', STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    test("after such an OMIT block the conditional block is over: Bare. closes the MAP", () => {
        // Inside a conditional block `Bare.` is read as prose and closes nothing (the LIMIT
        // below). Here it is a line of the MAP: the bodies after it are bodies. A prototype
        // with no parameter list and no keyword is not indexed, as it never was.
        const src = ['  PROGRAM', '  MAP', "    COMPILE('+++',_Flag_)", OMIT, ' Prose with +++ in it.', STARS, LOCAL, '      Bare.', ...CODE_AFTER];
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Local@6', 'Local@12', 'Holder.Run@16']);
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Local@12', 'Holder.Run@16']);
    });

    for (const directive of ["    OMIT('***',_Flag_)", "    COMPILE('***',_Flag_)"]) {
        test(`${flat(directive)}: prose ending in a period, the MAP is read to its END`, () => {
            // The KNOWN LIMIT test of #919, with the values it said the scan should give.
            const src = ['  PROGRAM', '  MAP', directive, ' Prose that ends in a period.', STARS, PROTO, OTHER, LOCAL, END, ...CODE_AFTER];
            assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Helper@5', 'Other@6', 'Local@7', 'Local@13', 'Holder.Run@17']);
            assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Local@13', 'Holder.Run@17']);
        });
    }

    // Where the block ends: at the first line that holds its terminator, anywhere on it
    // (mapCompileSkippedEndsAtDirective). After it a line counts as it does outside a block.
    readsMap('the block ends at its terminator in a comment', ['  MAP', "    COMPILE('***',_Flag_)", ' Prose.', '    ! ***', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('the block ends at its terminator inside a word', ['  MAP', "    COMPILE('***',_Flag_)", ' Prose.', ' More prose with xx***yy in a word.', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('the terminator is matched in its own case',
        ['  MAP', "    COMPILE('EndBlock',_Flag_)", ' Prose with ENDBLOCK and endblock.', ' Still prose.', ' EndBlock', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap('a terminator that holds a quote', ['  MAP', "    COMPILE('end''s here',_Flag_)", ' Prose.', " The end's here", PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsOnAfter('after the block a prototype with no parameter list closes the MAP again',
        ['  MAP', LOCAL, "    COMPILE('***',_Flag_)", ' Prose.', STARS, '      Bare.']);
    readsOnAfter("COMPILE('***',_Flag_) ! *** is a block of one line: the next line counts as outside a block",
        ['  MAP', LOCAL, "    COMPILE('***',_Flag_) ! ***", '      Bare.']);
    readsMap('two blocks, one after the other',
        ['  MAP', "    COMPILE('***',_Flag_)", ' Prose.', STARS, PROTO, "    OMIT('***',_Flag_)", ' More prose.', STARS, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);

    // Nested blocks. A block left out does not read a directive inside it, and ends at its
    // own terminator (mapCompileNestedOuterFalse); a block inside a compiled one leaves its
    // own lines out (mapCompileNestedInnerFalse). The scan follows the outer block.
    readsMap('a block inside a block with another terminator: prose in both closes nothing',
        ['  MAP', "    COMPILE('+++',_Flag_)", ' Outer prose.', "    COMPILE('***',_Other_)", ' Inner prose.', STARS, ' More outer prose.', '    +++', PROTO, OTHER, LOCAL, END],
        ['Helper', 'Other', 'Local']);
    readsMap('a directive that names the terminator of the block it is in ends that block and opens its own',
        ['  MAP', "    COMPILE('***',_Flag_)", ' Prose.', "    COMPILE('***',_Other_)", ' More prose.', STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("an OMIT('***') block inside a conditional block with another terminator",
        ['  MAP', "    COMPILE('+++',_Flag_)", ' Prose.', OMIT, ' Omitted prose.', STARS, ' More prose.', '    +++', PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("an OMIT('***') block inside a conditional block with the same terminator",
        ['  MAP', "    COMPILE('***',_Flag_)", ' Prose.', OMIT, ' Omitted prose.', STARS, PROTO, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("the directive after a prototype on its line: Helper(LONG);COMPILE('***',_Flag_)",
        ['  MAP', "      Helper(LONG);COMPILE('***',_Flag_)", ' Prose.', STARS, OTHER, LOCAL, END], ['Helper', 'Other', 'Local']);

    // --- Guards: a conditional block of prototypes reads as it did (d83241c6). --------------
    for (const directive of CONDITIONAL) {
        const title = flat(directive);
        readsOnAfter(`guard: ${title}, the last prototype of the block closes the MAP`, ['  MAP', LOCAL, directive, PROTO + ' END', STARS]);
        readsOnAfter(`guard: ${title}, the prototype on the terminator line closes the MAP`, ['  MAP', LOCAL, directive, PROTO + ' END ! ***']);
        readsOnAfter(`guard: ${title}, a prototype with no PROCEDURE keyword closes the MAP`, ['  MAP', LOCAL, directive, SHORTHAND + '.', STARS]);
        readsOnAfter(`guard: ${title}, a prototype closes its MODULE and the MAP`, ['  MAP', LOCAL, directive, MODULE, PROTO + ',LONG,PROC END END', STARS]);
        readsOnAfter(`guard: ${title}, END END on a line of its own`, ['  MAP', LOCAL, directive, MODULE, PROTO, '    END END', STARS]);
        readsOnAfter(`guard: ${title}, a one-line MODULE that closes the MAP too`, ['  MAP', LOCAL, directive, MODULE + ' END END', STARS]);
        readsOnAfter(`guard: ${title}, a prototype continued with | whose last line ends in END`,
            ['  MAP', directive, MODULE, PROTO + ', |', '                      LONG,PROC END', STARS, LOCAL, END]);
        readsOnAfter(`guard: ${title}, a parameter list continued with | and closed by END END`,
            ['  MAP', LOCAL, directive, MODULE, 'Helper              PROCEDURE(LONG pValue, |', '                      LONG pOther), |', "                      LONG,NAME('x') END END", STARS]);
        readsOnAfter(`guard: ${title}, two prototypes on a line, the second closes the MAP`, ['  MAP', LOCAL, directive, '      Helper(LONG);Other(LONG),LONG END', STARS]);
        // The attributes a prototype line ends with (test-programs/OneLineEndTest, the
        // mapAttribute and mapReturn cases). VIRTUAL is refused in a MAP; it is written the same.
        for (const tail of [",NAME('END') END", ',LONG,PROC.', ",*STRING,NAME('x'),DLL(1) END", ',?,PASCAL;END', ' END;', '.;',
            ",LONG,PROC,C,RAW,NAME('x'),DLL(dll_mode) END", ',LONG,TYPE END', ',PRIVATE.', ',*? END', ',LONG,PASCAL,DLL(Mode(1)).', ',VIRTUAL END']) {
            readsOnAfter(`guard: ${title}, PROCEDURE(LONG pValue)${tail} closes the MAP`, ['  MAP', LOCAL, directive, PROTO + tail, STARS]);
        }
        readsOnAfter(`guard: ${title}, PROCEDURE with no parameter list and END`, ['  MAP', LOCAL, directive, 'Bare                PROCEDURE END', STARS]);
        readsOnAfter(`guard: ${title}, PROCEDURE with no parameter list, a return type and a period`, ['  MAP', LOCAL, directive, 'Bare                PROCEDURE,LONG.', STARS]);
        for (const line of NO_CLOSE) {
            readsOnAfter(`guard: ${title}, ${flat(line)} closes nothing`, ['  MAP', directive, LOCAL, line, STARS, END]);
        }
    }
    readsMap('guard: a conditional block in a MODULE, its prototypes indexed',
        ['  MAP', MODULE, "    COMPILE('***',_Flag_)", PROTO, OTHER, STARS, '    END', LOCAL, END], ['Helper', 'Other', 'Local']);
    readsMap("guard: COMPILE('***',_Flag_) in a string or a comment opens nothing",
        ['  MAP', "Helper              PROCEDURE(LONG pValue),NAME(';COMPILE(''***'',_Flag_)') ! ;COMPILE('***',_Flag_)", OTHER, LOCAL, '      Bare.'], ['Helper', 'Other', 'Local']);
    readsOnAfter("guard: COMPILE('***') with no condition is not a conditional block", ['  MAP', LOCAL, "    COMPILE('***')", '      Bare.', STARS]);
    readsOnAfter('guard: a conditional block opened before the MAP is not followed', ["  COMPILE('***',_Flag_)", '  MAP', LOCAL, '      Bare.', '  ***']);

    // A prototype needs no parameter list and no comma before its return type (test-programs/
    // OneLineEndTest, the mapBare and mapShorthandNoComma cases), so each of these closes
    // its MAP when the compiler reads it.
    const BARE_CLOSES = ['      Bare.', '      Bare END', '      Bare,LONG END', '      Bare LONG.', 'Bare                PROCEDURE END',
        '      Helper(LONG) LONG END', 'Helper              PROCEDURE(LONG pValue) LONG.'];

    // A block is followed only while the MAP it was opened in is open. Here the MAP's END is
    // inside the block and the block's terminator comes later, or never: a MAP opened after
    // that is outside the block as far as the scan can know, and every line of it counts.
    // Two situations:
    // - no terminator before the second MAP (or none at all). The block was still being
    //   followed there, so the second MAP's line was read as a line of the block: `Bare.`
    //   closed nothing, the MAP stayed open and the implementations-only scan dropped Later
    //   as a prototype (Local@8 alone). These went red.
    // - the terminator between the first MAP's END and the second MAP. The block ended
    //   there by its terminator, so the second MAP was read right all along: a guard.
    // `Bare PROCEDURE END` is written as a prototype is and counts inside a block too, so
    // it closes in either situation and could not go red: a guard only.
    for (const closer of BARE_CLOSES) {
        const SITUATIONS: [string, string[], string[]][] = [
            ['the block never ended', [], ['Local@8', 'Later@14']],
            ['guard: the block ended between the two MAPs', ['  ***'], ['Local@9', 'Later@15']],
        ];
        for (const [situation, terminator, expected] of SITUATIONS) {
            test(`a MAP opened after one that closed inside its conditional block: ${flat(closer)} closes it, ${situation}`, () => {
                const src = [
                    '  PROGRAM',
                    '  MAP',
                    LOCAL,
                    "    COMPILE('***',_Flag_)",
                    PROTO,
                    '  END',
                    '  CODE',
                    ...terminator,
                    '',
                    'Local               PROCEDURE()',
                    '  MAP',
                    closer,
                    '  CODE',
                    '  RETURN',
                    '',
                    'Later               PROCEDURE()',
                    '  CODE',
                    '  Report(1)',
                ];
                assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), expected);
                assert.ok(!scan(src).some(p => p.name === 'Report'), 'Report(1) is a statement, not a prototype');
            });
        }
    }

    // --- Guards: outside a block every line of a MAP counts as it has since #919. -----------
    for (const line of BARE_CLOSES) {
        readsOnAfter(`guard: outside a block ${flat(line)} closes its MAP`, ['  MAP', LOCAL, line]);
        readsOnAfter(`guard: outside a block ${flat(line)} closes its MODULE`, ['  MAP', MODULE, line, LOCAL, END]);
    }

    // --- Limits, inside a conditional block only. ------------------------------------------
    // The words after the name are what tell a prototype from prose, and the scan does not
    // know the types of the program. Pinned as they are, not as they should be.
    // The last one: an attribute's argument nested three levels deep.
    const READ_AS_PROSE = [...BARE_CLOSES.filter(l => !/PROCEDURE END$/.test(l)), 'Helper              PROCEDURE(LONG pValue),DLL(Mode(Sub(Deep(1)))) END'];
    for (const line of READ_AS_PROSE) {
        test(`LIMIT: in a conditional block ${flat(line)} is read as prose and closes nothing`, () => {
            // The compiler closes the MAP here when the block is compiled. The scan leaves it
            // open: what follows is read as lines of the MAP.
            const closed = ['  MAP', LOCAL, "    COMPILE('***',_Flag_)", line, STARS];
            assert.notDeepStrictEqual(foundAfter(closed, CODE_AFTER, true), ['Local+4', 'Holder.Run+8']);
            // With the MAP END after it, which the compiler would refuse, the scan reads on.
            const open = [...closed, END];
            assert.deepStrictEqual(foundAfter(open, CODE_AFTER, false), ['Local+4', 'Holder.Run+8']);
            assert.deepStrictEqual(foundAfter(open, CODE_AFTER, true), ['Local+4', 'Holder.Run+8']);
        });
    }
    for (const prose of [' Notes (old), moved.', ' Old procedure, removed.', ' Gone(see the notes).', ' END of the old notes', ' ...', ' .']) {
        test(`LIMIT: in a conditional block ${flat(prose)} still closes the MAP early`, () => {
            // Written as a prototype is, starting with END, or only periods: the scan cannot
            // tell. A period alone on its line in a block that is compiled must close.
            const src = ['  PROGRAM', '  MAP', "    COMPILE('***',_Flag_)", prose, STARS, PROTO, OTHER, LOCAL, END, ...CODE_AFTER];
            // Should be Local@13, Holder.Run@17.
            assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Helper@5', 'Local@7', 'Local@13', 'Holder.Run@17']);
            assert.ok(!scan(src).some(p => p.name === 'Other'), 'Other is not indexed');
        });
    }

    test('omitted text in a MAP that ends in a period: the MAP is read to its END', () => {
        // What the scan gave before #919 counted the terminators that end a line in a MAP.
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
        assert.deepStrictEqual(scan(src).map(p => `${p.name}@${p.line}`), ['Helper@5', 'Other@6', 'Local@7', 'Local@13', 'Holder.Run@17']);
        assert.deepStrictEqual(scan(src, true).map(p => `${p.name}@${p.line}`), ['Local@13', 'Holder.Run@17']);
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

/**
 * #921. The compiler never reads an unconditional OMIT('terminator') block, wherever it is
 * (test-programs/OneLineEndTest, the omit cases, compiled on Clarion 10 and 12): in a data
 * section it declares nothing and opens nothing, inside a structure it takes its own lines
 * out of the body, in a code section it is not compiled, and a column-0 `Name PROCEDURE` in
 * it starts no procedure. Since #919 scanSourceForProcedures left such a block out while a
 * MAP or MODULE was open, and read it as code everywhere else: an omitted procedure was
 * indexed, an omitted structure header went on the structure stack, and an omitted END or
 * a line of prose ending in a period took a real structure off it.
 */
suite('scanSourceForProcedures: an unconditional OMIT block outside a MAP (#921)', () => {

    const scan = (src: string[], implementationsOnly = false) =>
        scanSourceForProcedures(src.join('\n'), 'C:\\x\\main.clw', { implementationsOnly });
    const found = (src: string[], implementationsOnly = false) => scan(src, implementationsOnly).map(p => `${p.name}@${p.line}`);
    const localClasses = (src: string[]) =>
        scan(src, true).flatMap(p => (p.localClasses ?? []).map(c => `${p.name}: ${c.name}(${c.methods.join(',')})`));

    const OMIT = "  OMIT('***')";
    const STARS = '  ***';
    const MEMBER = "  MEMBER('main.clw')";
    const HEAD = ['  PROGRAM', '  MAP', 'Local               PROCEDURE()', '  END'];
    const LOCAL_BODY = ['Local               PROCEDURE()', '  CODE', '  RETURN'];

    test('a column-0 procedure in an OMIT block in the data section is not indexed', () => {
        const src = [...HEAD, OMIT, 'Old                 PROCEDURE()', '  CODE', 'Old.Run             PROCEDURE()', STARS, '  CODE', '', ...LOCAL_BODY];
        assert.deepStrictEqual(found(src), ['Local@2', 'Local@11']);
        assert.deepStrictEqual(found(src, true), ['Local@11']);
    });

    test('a column-0 procedure in an OMIT block in a code section is not indexed, and the one after the block is', () => {
        // test-programs/OneLineEndTest, omitAcrossProcedures.
        const src = [
            ...HEAD, '  CODE', '',
            'Local               PROCEDURE()', 'Mine                  LONG', '  CODE', OMIT,
            'Helper              PROCEDURE()', 'Theirs                LONG', '  CODE', STARS, '  Mine = 2', '',
            'Helper              PROCEDURE()', '  CODE',
        ];
        assert.deepStrictEqual(found(src), ['Local@2', 'Local@6', 'Helper@16']);
        assert.deepStrictEqual(found(src, true), ['Local@6', 'Helper@16']);
    });

    for (const keyword of ['CLASS', 'CLASS,TYPE', 'INTERFACE']) {
        test(`an omitted ${keyword} header with no END hides no procedure after it`, () => {
            const src = [
                MEMBER, OMIT, `Ghost               ${keyword}`, STARS, '',
                'First               PROCEDURE()', '  CODE', '  RETURN', '',
                'Second              PROCEDURE()', '  CODE', '  IF Count', '  END', '',
                'Third               PROCEDURE()', '  CODE',
            ];
            assert.deepStrictEqual(found(src), ['First@5', 'Second@9', 'Third@14']);
            assert.deepStrictEqual(found(src, true), ['First@5', 'Second@9', 'Third@14']);
        });
    }

    for (const keyword of ['GROUP', 'QUEUE', 'FILE', 'VIEW(Orders)']) {
        test(`an omitted ${keyword} header in a procedure's data section does not hide its local class`, () => {
            const src = [
                MEMBER,
                'First               PROCEDURE()', OMIT, `Ghost                 ${keyword}`, STARS,
                'Worker                CLASS', 'Run                     PROCEDURE()', '                      END',
                '  CODE', '  RETURN', '',
                'Worker.Run          PROCEDURE()', '  CODE',
            ];
            assert.deepStrictEqual(localClasses(src), ['First: Worker(Run)']);
            assert.deepStrictEqual(found(src, true), ['First@1', 'Worker.Run@11']);
        });
    }

    for (const omitted of ['                    END', 'This member was removed.', 'Old                   LONG.', 'Old                   LONG END', '  ..']) {
        test(`inside a class body, omitted text closes nothing: ${omitted.trim()}`, () => {
            // The members after the block are members still: Run is no procedure.
            const src = [
                MEMBER,
                'Holder              CLASS,TYPE', 'Z                     LONG', OMIT, omitted, STARS,
                'Run                   PROCEDURE()', 'Stop                  PROCEDURE()', '                    END', '',
                'Helper              PROCEDURE()', '  CODE',
            ];
            assert.deepStrictEqual(found(src), ['Helper@10']);
            assert.deepStrictEqual(found(src, true), ['Helper@10']);
        });
    }

    test('an omitted structure header inside a class body leaves the class END to the class', () => {
        // test-programs/OneLineEndTest, omitInClassHeader.
        const src = [
            MEMBER,
            'Holder              CLASS,TYPE', 'Z                     LONG', OMIT, 'Inner                 GROUP', STARS,
            'Run                   PROCEDURE()', '                    END', '',
            'Helper              PROCEDURE()', '  CODE', '  RETURN', '',
            'Holder.Run          PROCEDURE()', '  CODE',
        ];
        assert.deepStrictEqual(found(src), ['Helper@9', 'Holder.Run@13']);
        assert.deepStrictEqual(found(src, true), ['Helper@9', 'Holder.Run@13']);
    });

    test('a prototype omitted from a local class is not one of its methods', () => {
        const src = [
            MEMBER,
            'First               PROCEDURE()',
            'Worker                CLASS', 'Run                     PROCEDURE()', OMIT, 'Gone                    PROCEDURE()', STARS, '                      END',
            '  CODE',
        ];
        assert.deepStrictEqual(localClasses(src), ['First: Worker(Run)']);
    });

    test('a class omitted from a data section is not a local class', () => {
        const src = [
            MEMBER,
            'First               PROCEDURE()', OMIT,
            'Old                   CLASS', 'Run                     PROCEDURE()', '                      END', STARS,
            'Worker                CLASS', 'Run                     PROCEDURE()', '                      END',
            '  CODE',
        ];
        assert.deepStrictEqual(localClasses(src), ['First: Worker(Run)']);
    });

    test('the block ends at its terminator anywhere on a line, in its own case, and that whole line is omitted', () => {
        const src = [
            MEMBER, "  OMIT('EndOmit')", 'Prose with ENDOMIT and endomit.',
            'Old                 PROCEDURE()', 'Bogus               PROCEDURE() ! xxEndOmityy',
            'Real                PROCEDURE()', '  CODE',
        ];
        assert.deepStrictEqual(found(src), ['Real@5']);
        assert.deepStrictEqual(found(src, true), ['Real@5']);
    });

    test("the rest of the directive's own line is omitted, and what precedes the directive is read", () => {
        // test-programs/OneLineEndTest, omitCodeRestOfLine and omitCodeBeforeDirective.
        const src = [
            MEMBER,
            'First               PROCEDURE()', '  CODE', "  Count = 5;OMIT('***');Count = 6", 'Old                 PROCEDURE()', STARS, '',
            'Real                PROCEDURE()', '  CODE',
        ];
        assert.deepStrictEqual(found(src), ['First@1', 'Real@7']);
        assert.deepStrictEqual(found(src, true), ['First@1', 'Real@7']);
    });

    test("the directive in mixed case opens a block: oMiT('***')", () => {
        const src = [MEMBER, "  oMiT('***')", 'Old                 PROCEDURE()', STARS, 'Real                PROCEDURE()', '  CODE'];
        assert.deepStrictEqual(found(src), ['Real@4']);
        assert.deepStrictEqual(found(src, true), ['Real@4']);
    });

    test('a block that is never ended runs to the end of the file', () => {
        // Not source that builds (OMIT not terminated): nothing after the directive is read.
        const src = [MEMBER,'First               PROCEDURE()', '  CODE', OMIT, 'Old                 PROCEDURE()', '  CODE'];
        assert.deepStrictEqual(found(src), ['First@1']);
        assert.deepStrictEqual(found(src, true), ['First@1']);
    });

    // --- Guards: what is read as it always was. ---------------------------------------------
    for (const directive of ["  OMIT('***',_Flag_)", "  COMPILE('***',_Flag_)", "  COMPILE('***',_Flag_ = 1)", "  COMPILE('***')"]) {
        test(`guard: ${directive.trim()} is read as code`, () => {
            // The scan cannot evaluate a condition, and COMPILE with none is always compiled.
            const src = [
                MEMBER, directive, 'Either              PROCEDURE()', '  CODE', STARS,
                'Holder              CLASS,TYPE', directive, 'Run                   PROCEDURE()', STARS, '                    END',
                'Real                PROCEDURE()', '  CODE',
            ];
            assert.deepStrictEqual(found(src), ['Either@2', 'Real@10']);
            assert.deepStrictEqual(found(src, true), ['Either@2', 'Real@10']);
        });
    }

    test('guard: Omit as a label, in a string and in a comment opens no block', () => {
        const src = [
            MEMBER,
            'Omit                PROCEDURE()', "Text                  STRING(';OMIT(''***'')')", "Omitted               LONG ! ;OMIT('***')",
            '  CODE', "  Text = 'x;OMIT(' ! OMIT('***')", "  ! OMIT('***')", '  Omitted = 1', '',
            'Real                PROCEDURE()', '  CODE',
        ];
        assert.deepStrictEqual(found(src), ['Omit@1', 'Real@9']);
        assert.deepStrictEqual(found(src, true), ['Omit@1', 'Real@9']);
    });

    test("guard: OMIT('***') ! *** is a block of that line alone", () => {
        // test-programs/OneLineEndTest, omitCodeSameLineTerminator.
        const src = [MEMBER, OMIT + ' ! ***', 'Real                PROCEDURE()', '  CODE'];
        assert.deepStrictEqual(found(src), ['Real@2']);
        assert.deepStrictEqual(found(src, true), ['Real@2']);
    });

    test('guard: a MAP after an OMIT block is read as a MAP', () => {
        const src = ['  PROGRAM', OMIT, 'Prose.', STARS, '  MAP', '      Kept(LONG)', 'Local               PROCEDURE()', '  END', '  CODE', '', ...LOCAL_BODY];
        assert.deepStrictEqual(found(src), ['Kept@5', 'Local@6', 'Local@10']);
        assert.deepStrictEqual(found(src, true), ['Local@10']);
    });
});
