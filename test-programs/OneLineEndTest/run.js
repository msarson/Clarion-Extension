#!/usr/bin/env node
/**
 * #916 — a structure that opens and closes on one line: `Inner GROUP(PointType) END`,
 * `Holder CLASS,TYPE END`, `IRunner INTERFACE END`, and `END.` after a one-line header. The
 * two source scanners in server/src/utils/StructureDeclarationIndexer.ts count how many
 * structures such a line closes (sameLineCloses); this asks the compiler what it counts.
 * #917 — the run of terminators that ends such a line: three of them, a semicolon between.
 * #918 — the same run after a member (a field, a prototype) and on a `|` continuation line.
 * #919 — the same run after a prototype in a MAP or a MODULE, and after their headers.
 * #920 — what a line of a MAP can be, and a conditional OMIT or COMPILE block inside one.
 * #921 — an unconditional OMIT block outside a MAP: data, structure body, code, two procedures.
 *
 * Builds one small program per case with MSBuild and the Clarion targets, one at a time, and
 * prints what built against what this file expects. Exit 0 when every case matches.
 *
 *   node test-programs/OneLineEndTest/run.js --clarion=<Clarion install root>
 *
 * Run it with Node directly or from PowerShell, not through Git Bash (it rewrites `/t:build`).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const CLARION = arg('clarion');
if (!CLARION || !fs.existsSync(path.join(CLARION, 'bin', 'SoftVelocity.Build.Clarion.targets'))) {
    console.error('usage: node run.js --clarion=<Clarion install root>   (the folder holding bin\\SoftVelocity.Build.Clarion.targets)');
    process.exit(2);
}
const MSBUILD = 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\MSBuild.exe';

const types = ['PointType GROUP,TYPE', 'X          LONG', 'Y          LONG', '         END',
    'ItemType QUEUE,TYPE', 'N          LONG', '         END'];
const helper = (statement = '') => ['Helper   PROCEDURE()', '  CODE', ...(statement ? [statement] : []), ''];
const RUN = 'Run        PROCEDURE()';
const END = '         END';

// A PROGRAM with a class Holder whose body is `body`, a method Holder.Run and a procedure
// Helper after it. A class left open, or closed too early, breaks what follows it.
const inClass = (body, { classEnd = true, helperStatement = '' } = {}) => [
    '  PROGRAM', '  MAP', 'Helper PROCEDURE()', '  END', ...types,
    'Holder   CLASS', ...body, ...(classEnd ? [END] : []),
    '  CODE', '  Holder.Run()', '  Helper()', '',
    'Holder.Run PROCEDURE()', '  CODE', '', ...helper(helperStatement)];
// A PROGRAM with `declarations` at the top level and a procedure Helper after them.
const topLevel = (declarations, bodies = []) => [
    '  PROGRAM', '  MAP', 'Helper PROCEDURE()', '  END', ...types, ...declarations,
    '  CODE', '  Helper()', '', ...bodies, ...helper()];
const inner = rest => `Inner      GROUP${rest}`;
const FIELD = 'X            LONG';                 // a field of the GROUP `inner('')` opens
const CONTINUED = '             PRE(Inn)';          // the second line of a header continued with `|`
// #918 — a PROGRAM with three files and a VIEW over Orders whose body is `body`, then a
// variable and the CODE. A VIEW left open, or closed too early, breaks what follows it.
const file = (name, pre, fields) => [`${name} FILE,DRIVER('TOPSPEED'),PRE(${pre}),CREATE`,
    `${pre}Key   KEY(${pre}:ID),NOCASE,OPT`, 'Record   RECORD,PRE()', 'ID         LONG', ...fields, END, END];
const withFiles = declarations => [
    '  PROGRAM', "  PRAGMA('link(ClaTPS.lib)')", '  MAP', 'Helper PROCEDURE()', '  END',
    ...file('Region', 'REG', ['Title      STRING(20)']),
    ...file('Customer', 'CUS', ['RegionID   LONG', 'Name       STRING(30)']),
    ...file('Orders', 'ORD', ['CusID      LONG']),
    ...declarations, 'Count    LONG', '  CODE', '  Helper()', '', ...helper()];
const inView = (body, { viewEnd = true } = {}) => withFiles(
    ['OrdView  VIEW(Orders)', '           PROJECT(ORD:ID)', ...body, ...(viewEnd ? [END] : [])]);
const VIEW_MEMBER = ['OrdView    VIEW(Orders)', '             PROJECT(ORD:ID)', '           END'];
const JOIN = '           JOIN(CUS:CUSKey, ORD:CusID)';
const INNER_JOIN = '             JOIN(REG:REGKey, CUS:RegionID)';
// #919 — a PROGRAM whose MAP holds `mapLines` (the MAP's own END is among them, or left out),
// with a variable and the CODE after it. Local is implemented in the program file; Helper in
// the program file ('main'), in the MODULE's source file helpers.clw ('module'), or nowhere
// (null). A MAP or a MODULE left open, or closed too early, breaks what follows it: the
// variable is read as a prototype, or Local is looked for in the wrong source file.
const MODULE = "    MODULE('helpers.clw')";
const PROTO = 'Helper      PROCEDURE(LONG pValue)';
const SHORTHAND = '      Helper(LONG),LONG';             // the form with no PROCEDURE keyword: indented, or it is refused
const LOCAL = 'Local       PROCEDURE()';
const helperBody = returns => ['Helper   PROCEDURE(LONG pValue)', '  CODE', ...(returns ? ['  RETURN pValue'] : []), ''];
const inMap = (mapLines, { helper = 'main', returns = false } = {}) => ({
    main: ['  PROGRAM', '  MAP', ...mapLines, 'Count    LONG', '  CODE',
        ...(helper ? [returns ? '  Count = Helper(1)' : '  Helper(1)'] : []), '  Local()', '',
        'Local    PROCEDURE()', '  CODE', '', ...(helper === 'main' ? helperBody(returns) : [])],
    files: { 'helpers.clw': ["  MEMBER('main.clw')", '  MAP', '  END', '', ...(helper === 'module' ? helperBody(returns) : [])] },
});
const inModule = (mapLines, options = {}) => inMap(mapLines, { helper: 'module', ...options });
// #920 — the same program with `_Yes_ EQUATE(1)` before its MAP, for a condition that is true.
const withYes = source => ({ ...source, main: [source.main[0], '_Yes_    EQUATE(1)', ...source.main.slice(1)] });
// #920 — a PROGRAM whose MAP holds a prototype of Local and then `mapLines`, which declare
// Bare with no parameter list. Bare is implemented and called.
const bareMap = (mapLines, { returns = false } = {}) => [
    '  PROGRAM', '  MAP', LOCAL, ...mapLines, 'Count    LONG', '  CODE',
    returns ? '  Count = Bare()' : '  Bare()', '  Local()', '',
    'Local    PROCEDURE()', '  CODE', '',
    'Bare     PROCEDURE', '  CODE', ...(returns ? ['  RETURN 1'] : []), ''];
// #920 — a PROGRAM whose MAP holds a prototype of Local and a MODULE of an external library
// with `moduleLines`, closed by END. Its prototypes are never called.
const extMap = moduleLines => ({ main: [
    '  PROGRAM', '  MAP', LOCAL, "    MODULE('ext.lib')", ...moduleLines, '    END', '  END', 'Count    LONG', '  CODE', '  Local()', '',
    'Local    PROCEDURE()', '  CODE', ''], files: {} });
// #921 — a PROGRAM with `data` in its global data section, `code` in its code section and
// `after` between its code and the procedure Helper. Count is declared after `data`, so a
// structure `data` leaves open takes it.
const OMIT = "  OMIT('***')";
const STARS = '  ***';
const program = (data = [], code = [], after = []) => [
    '  PROGRAM', '  MAP', 'Helper PROCEDURE()', 'Local  PROCEDURE()', '  END', ...data, 'Count    LONG',
    '  CODE', ...code, '  Helper()', '',
    ...(after.length ? after : ['Local    PROCEDURE()', '  CODE', '']), ...helper()];
// #921 — Local, whose code holds an OMIT block with a column-0 `Helper PROCEDURE()`, a
// variable of its own and code, then `afterBlock`; the Helper that is compiled comes after.
const twoProcedures = (afterBlock, { helperAfter = true } = {}) => [
    '  PROGRAM', '  MAP', 'Helper PROCEDURE()', 'Local  PROCEDURE()', '  END', 'Count    LONG',
    '  CODE', '  Helper()', '  Local()', '',
    'Local    PROCEDURE()', 'Mine       LONG', '  CODE', '  Mine = 1', OMIT,
    'Helper   PROCEDURE()', 'Theirs     LONG', '  CODE', '  NoSuchVar = 1', STARS, ...afterBlock, '',
    ...(helperAfter ? helper() : [])];
const bareProgram = declarations => ['  PROGRAM', ...declarations, 'Count    LONG', '  CODE', '  Count = 1', ''];
const base = ['Base     CLASS,TYPE', 'Go         PROCEDURE(),VIRTUAL', END];
const baseGo = ['Base.Go PROCEDURE()', '  CODE', ''];

// [name, what it asks, builds?, source]
const CASES = [
    // References and controls.
    ['multiLine', 'reference: a GROUP in a class closed by END on its own line', true, inClass([inner('(PointType)'), '           END', RUN])],
    ['undeclared', 'control: an unknown variable must fail', false, inClass([inner('(PointType)'), '           END', RUN], { helperStatement: '  NoSuchVar = 1' })],
    ['periodSameLine', 'reference: GROUP(PointType). closes on its line', true, inClass([inner('(PointType).'), RUN])],
    ['memberOrder', 'reference: a GROUP declared after the methods', true, inClass([RUN, inner('(PointType)'), '           END'])],

    // GROUP(Type) END inside a CLASS: END closes the GROUP and only the GROUP.
    ['endSameLine', 'GROUP(PointType) END in a class, then a method and the class END', true, inClass([inner('(PointType) END'), RUN])],
    ['endSameLineNoClassEnd', '... without the class END: the one-line END did not close the class', false, inClass([inner('(PointType) END'), RUN], { classEnd: false })],
    ['endSameLineExtraEnd', '... with one END too many', false, inClass([inner('(PointType) END'), RUN, END])],
    ['endLowerCase', 'GROUP(PointType),PRE(Inn) end', true, inClass([inner('(PointType),PRE(Inn) end'), RUN])],
    ['endAfterSemicolon', 'GROUP(PointType);END', true, inClass([inner('(PointType);END'), RUN])],
    ['endNoSpace', 'GROUP(PointType)END', true, inClass([inner('(PointType)END'), RUN])],
    ['endThenComment', 'GROUP(PointType) END ! note', true, inClass([inner('(PointType) END ! note'), RUN])],
    ['endAfterNameString', "GROUP(PointType),NAME('END') END", true, inClass([inner("(PointType),NAME('END') END"), RUN])],
    ['queueEndInProcedure', 'QUEUE(ItemType) END and GROUP(PointType) END in a procedure\'s data section', true, [
        '  PROGRAM', '  MAP', 'Helper PROCEDURE()', '  END', ...types, '  CODE', '  Helper()', '',
        'Helper   PROCEDURE()', 'Items      QUEUE(ItemType) END', 'Spot       GROUP(PointType) END', 'Count      LONG',
        '  CODE', '  Count = RECORDS(Items) + Spot.X', '']],
    ['queueInClass', 'a QUEUE is not a legal member of a class at all (multi-line)', false, inClass(['Items      QUEUE(ItemType)', '           END', RUN])],
    ['queueEndInClass', '... nor on one line', false, inClass(['Items      QUEUE(ItemType) END', RUN])],

    // What must NOT close: END in a comment, END or a period ending a string.
    ['commentEnd', 'GROUP(PointType) ! END, then a field and the GROUP\'s own END', true, inClass([inner('(PointType) ! END'), 'Z            LONG', '           END', RUN])],
    ['commentEndNoOwnEnd', '... without its own END: the comment closed nothing', false, inClass([inner('(PointType) ! END'), RUN])],
    ['stringEnd', "GROUP,NAME('x END') as the last thing on the header, then a field and END", true, inClass([inner(",NAME('x END')"), 'Z            LONG', '           END', RUN])],
    ['stringEndNoOwnEnd', '... without its own END: the string closed nothing', false, inClass([inner(",NAME('x END')"), 'Z            LONG', RUN])],
    ['stringPeriod', "GROUP,NAME('x.') as the last thing on the header, then a field and END", true, inClass([inner(",NAME('x.')"), 'Z            LONG', '           END', RUN])],
    ['stringPeriodNoOwnEnd', '... without its own END: the string closed nothing', false, inClass([inner(",NAME('x.')"), 'Z            LONG', RUN])],

    // END. after a one-line header: one close or two?
    ['endDotThenClassEnd', 'GROUP(PointType) END. then a method and the class END (END. closes one)', false, inClass([inner('(PointType) END.'), RUN])],
    ['endDotIsClassEnd', 'GROUP(PointType) END. as the last member, no class END (END. closes two)', true, inClass([RUN, inner('(PointType) END.')], { classEnd: false })],
    ['endEndIsClassEnd', 'GROUP(PointType) END END as the last member, no class END', true, inClass([RUN, inner('(PointType) END END')], { classEnd: false })],
    ['endEndThenClassEnd', 'GROUP(PointType) END END then a method and the class END', false, inClass([inner('(PointType) END END'), RUN])],
    ['dotDotIsClassEnd', 'reference: GROUP(PointType).. as the last member, no class END', true, inClass([RUN, inner('(PointType)..')], { classEnd: false })],
    ['dotEndIsClassEnd', 'GROUP(PointType). END as the last member, no class END', true, inClass([RUN, inner('(PointType). END')], { classEnd: false })],

    // #917 — the run of terminators: three of them, no space between, a semicolon between.
    ['threeIsClassEnd', 'GROUP(PointType) END END. inside a GROUP, as the last member, no class END (three closes)', true, inClass([RUN, 'Outer      GROUP', inner('(PointType) END END.')], { classEnd: false })],
    ['threeThenClassEnd', '... followed by the class END: one END too many', false, inClass([RUN, 'Outer      GROUP', inner('(PointType) END END.')])],
    ['twoInsideGroupNoClassEnd', 'control: GROUP(PointType) END END inside a GROUP, no class END (two closes are one short)', false, inClass([RUN, 'Outer      GROUP', inner('(PointType) END END')], { classEnd: false })],
    ['dotEndNoSpace', 'GROUP(PointType).END with no space is not two terminators: the line itself is refused', false, inClass([RUN, inner('(PointType).END')], { classEnd: false })],
    ['endSemiEndIsClassEnd', 'GROUP(PointType) END;END as the last member, no class END', true, inClass([RUN, inner('(PointType) END;END')], { classEnd: false })],
    ['endSemiEndThenClassEnd', '... followed by a method and the class END', false, inClass([inner('(PointType) END;END'), RUN])],
    ['endSemiDotIsClassEnd', 'GROUP(PointType) END;. as the last member, no class END', true, inClass([RUN, inner('(PointType) END;.')], { classEnd: false })],
    ['endSemiDotThenClassEnd', '... followed by a method and the class END', false, inClass([inner('(PointType) END;.'), RUN])],
    ['dotSemiEndIsClassEnd', 'GROUP(PointType).;END as the last member, no class END', true, inClass([RUN, inner('(PointType).;END')], { classEnd: false })],
    ['dotSemiEndThenClassEnd', '... followed by a method and the class END', false, inClass([inner('(PointType).;END'), RUN])],
    ['dotSemiDotIsClassEnd', 'GROUP(PointType).;. as the last member, no class END', true, inClass([RUN, inner('(PointType).;.')], { classEnd: false })],
    ['dotSemiDotThenClassEnd', '... followed by a method and the class END', false, inClass([inner('(PointType).;.'), RUN])],
    ['endThenSemicolon', 'GROUP(PointType) END; then a method and the class END (a trailing semicolon)', true, inClass([inner('(PointType) END;'), RUN])],
    ['endThenSemicolonNoClassEnd', '... without the class END', false, inClass([inner('(PointType) END;'), RUN], { classEnd: false })],
    ['dotThenSemicolon', 'GROUP(PointType).; then a method and the class END', true, inClass([inner('(PointType).;'), RUN])],
    ['endSemiSemiEndIsClassEnd', 'GROUP(PointType) END;;END as the last member, no class END (an empty statement between)', true, inClass([RUN, inner('(PointType) END;;END')], { classEnd: false })],

    // #918 — a MEMBER line (a field, a prototype) that also closes: the same run, after a member.
    ['fieldDot', 'reference: X LONG. as the last field of a GROUP in a class, then a method and the class END', true, inClass([inner(''), FIELD + '.', RUN])],
    ['fieldEnd', 'X LONG END as the last field of a GROUP in a class, then a method and the class END', true, inClass([inner(''), FIELD + ' END', RUN])],
    ['fieldEndNoClassEnd', '... without the class END: END closed the GROUP only', false, inClass([inner(''), FIELD + ' END', RUN], { classEnd: false })],
    ['fieldEndExtraEnd', '... with the GROUP\'s own END after it: one END too many', false, inClass([inner(''), FIELD + ' END', '           END', RUN])],
    ['fieldEndLowerCase', 'X LONG end ! note', true, inClass([inner(''), FIELD + ' end ! note', RUN])],
    ['fieldCommentEnd', 'X LONG ! END closes nothing: the GROUP needs its own END', true, inClass([inner(''), FIELD + ' ! END', '           END', RUN])],
    ['fieldCommentEndNoOwnEnd', '... without its own END', false, inClass([inner(''), FIELD + ' ! END', RUN])],
    ['fieldNameEnd', "X LONG,NAME('END') closes nothing: the GROUP needs its own END", true, inClass([inner(''), FIELD + ",NAME('END')", '           END', RUN])],
    ['fieldNameEndNoOwnEnd', '... without its own END', false, inClass([inner(''), FIELD + ",NAME('END')", RUN])],
    ['protoEnd', 'Run PROCEDURE() END as the last prototype of a class, no class END', true, inClass(['Z          LONG', RUN + ' END'], { classEnd: false })],
    ['protoEndThenClassEnd', '... followed by the class END: one END too many', false, inClass(['Z          LONG', RUN + ' END'])],
    ['protoAttributeEnd', 'Run PROCEDURE(),VIRTUAL END as the last prototype, no class END', true, inClass(['Z          LONG', RUN + ',VIRTUAL END'], { classEnd: false })],
    ['protoDot', 'reference: Run PROCEDURE(). as the last prototype, no class END', true, inClass(['Z          LONG', RUN + '.'], { classEnd: false })],
    ['classFieldEnd', 'Z LONG END as the last field of a class, no class END', true, inClass([RUN, 'Z          LONG END'], { classEnd: false })],
    ['fieldSemiEnd', 'X LONG;END then a method and the class END', true, inClass([inner(''), FIELD + ';END', RUN])],
    ['fieldSemiEndNoClassEnd', '... without the class END', false, inClass([inner(''), FIELD + ';END', RUN], { classEnd: false })],
    ['fieldDotSemi', 'X LONG.; then a method and the class END', true, inClass([inner(''), FIELD + '.;', RUN])],
    ['fieldDotSemiNoClassEnd', '... without the class END', false, inClass([inner(''), FIELD + '.;', RUN], { classEnd: false })],
    ['fieldEndDotIsClassEnd', 'X LONG END. as the last field of a GROUP, the last member, no class END (two closes)', true, inClass([RUN, inner(''), FIELD + ' END.'], { classEnd: false })],
    ['fieldEndDotThenClassEnd', '... followed by a method and the class END', false, inClass([inner(''), FIELD + ' END.', RUN])],
    ['fieldEndEndIsClassEnd', 'X LONG END END as the last field of a GROUP, the last member, no class END (two closes)', true, inClass([RUN, inner(''), FIELD + ' END END'], { classEnd: false })],
    ['fieldEndEndThenClassEnd', '... followed by a method and the class END', false, inClass([inner(''), FIELD + ' END END', RUN])],
    ['fieldDotEndNoSpace', 'X LONG.END with no space: refused, as after a header', false, inClass([RUN, inner(''), FIELD + '.END'], { classEnd: false })],
    ['interfaceProtoEnd', 'Work PROCEDURE() END as the last prototype of an INTERFACE, then a class that implements it', true, topLevel(['IRunner  INTERFACE', 'Work       PROCEDURE() END', 'Worker   CLASS,IMPLEMENTS(IRunner)', END], ['Worker.IRunner.Work PROCEDURE()', '  CODE', ''])],
    ['interfaceProtoEndExtraEnd', '... followed by one END too many', false, topLevel(['IRunner  INTERFACE', 'Work       PROCEDURE() END', END])],
    ['topGroupFieldEnd', 'Y LONG;END as the last field of a top-level GROUP, then a variable', true, topLevel(['Rec      GROUP', 'Y          LONG;END', 'Count    LONG'])],
    ['topGroupFieldEndExtraEnd', '... followed by one END too many', false, topLevel(['Rec      GROUP', 'Y          LONG;END', END, 'Count    LONG'])],

    // #918 — a header continued with `|`: the terminator on the continuation line.
    ['continuedEnd', 'GROUP(PointType), | then PRE(Inn) END, a method and the class END', true, inClass([inner('(PointType), |'), CONTINUED + ' END', RUN])],
    ['continuedEndNoClassEnd', '... without the class END', false, inClass([inner('(PointType), |'), CONTINUED + ' END', RUN], { classEnd: false })],
    ['continuedDot', 'GROUP(PointType), | then PRE(Inn). and a method and the class END', true, inClass([inner('(PointType), |'), CONTINUED + '.', RUN])],
    ['continuedDotNoClassEnd', '... without the class END', false, inClass([inner('(PointType), |'), CONTINUED + '.', RUN], { classEnd: false })],
    ['continuedEndDotIsClassEnd', 'GROUP(PointType), | then PRE(Inn) END. as the last member, no class END (two closes)', true, inClass([RUN, inner('(PointType), |'), CONTINUED + ' END.'], { classEnd: false })],
    ['continuedOpen', 'control: GROUP(PointType), | then PRE(Inn) closes nothing: the GROUP needs its own END', false, inClass([inner('(PointType), |'), CONTINUED, RUN])],
    ['continuedFieldEnd', 'a field continued with | whose continuation line ends in END', true, inClass([inner(''), FIELD + ', |', "               NAME('x') END", RUN])],
    ['continuedFieldEndNoClassEnd', '... without the class END', false, inClass([inner(''), FIELD + ', |', "               NAME('x') END", RUN], { classEnd: false })],

    // #918 — a JOIN in a VIEW: a structure of its own, with no label. What does its END close?
    ['joinMultiLine', 'reference: a JOIN closed by END on its own line, then the VIEW END', true, inView([JOIN, '             PROJECT(CUS:Name)', '           END'])],
    ['joinMultiLineNoViewEnd', '... without the VIEW END: the JOIN\'s END did not close the VIEW', false, inView([JOIN, '             PROJECT(CUS:Name)', '           END'], { viewEnd: false })],
    ['joinNoOwnEnd', 'control: a JOIN with no END of its own, then the VIEW END', false, inView([JOIN, '             PROJECT(CUS:Name)'])],
    ['joinEnd', 'JOIN(...) END on one line, then the VIEW END', true, inView([JOIN + ' END'])],
    ['joinEndNoViewEnd', '... without the VIEW END: END closed the JOIN only', false, inView([JOIN + ' END'], { viewEnd: false })],
    ['joinEndExtraEnd', '... with one END too many', false, inView([JOIN + ' END', '           END'])],
    ['joinDot', 'JOIN(...). on one line, then the VIEW END', true, inView([JOIN + '.'])],
    ['joinDotNoViewEnd', '... without the VIEW END', false, inView([JOIN + '.'], { viewEnd: false })],
    ['joinAttributeEnd', 'JOIN(...),INNER END on one line, then the VIEW END', true, inView([JOIN + ',INNER END'])],
    ['joinProjectEnd', 'JOIN(...);PROJECT(CUS:Name);END on one line, then the VIEW END', true, inView([JOIN + ';PROJECT(CUS:Name);END'])],
    ['joinEndEndIsViewEnd', 'JOIN(...) END END as the last line, no VIEW END (two closes)', true, inView([JOIN + ' END END'], { viewEnd: false })],
    ['joinEndEndThenViewEnd', '... followed by the VIEW END: one END too many', false, inView([JOIN + ' END END'])],
    ['joinEndDotIsViewEnd', 'JOIN(...) END. as the last line, no VIEW END (two closes)', true, inView([JOIN + ' END.'], { viewEnd: false })],
    ['joinMemberEnd', 'PROJECT(CUS:Name) END as the last line of a JOIN closes the JOIN, then the VIEW END', true, inView([JOIN, '             PROJECT(CUS:Name) END'])],
    ['joinMemberEndNoViewEnd', '... without the VIEW END', false, inView([JOIN, '             PROJECT(CUS:Name) END'], { viewEnd: false })],
    ['viewMemberEnd', 'PROJECT(ORD:CusID) END as the last line of a VIEW with no JOIN closes the VIEW', true, inView(['           PROJECT(ORD:CusID) END'], { viewEnd: false })],
    ['viewMemberEndThenViewEnd', '... followed by the VIEW END: one END too many', false, inView(['           PROJECT(ORD:CusID) END'])],
    ['nestedJoin', 'reference: a JOIN nested in a JOIN, each closed by its own END, then the VIEW END', true, inView([JOIN, INNER_JOIN, '             END', '           END'])],
    ['nestedJoinOneEndShort', '... with one END fewer', false, inView([JOIN, INNER_JOIN, '             END'])],
    ['nestedJoinEnd', 'a nested JOIN(...) END on one line, then the outer JOIN\'s END and the VIEW END', true, inView([JOIN, INNER_JOIN + ' END', '           END'])],
    ['nestedJoinEndOneEndShort', '... with one END fewer: END closed the inner JOIN only', false, inView([JOIN, INNER_JOIN + ' END'])],
    ['nestedJoinEndExtraEnd', '... with one END too many', false, inView([JOIN, INNER_JOIN + ' END', '           END', '           END'])],
    ['nestedJoinEndEnd', 'a nested JOIN(...) END END closes both JOINs, then the VIEW END', true, inView([JOIN, INNER_JOIN + ' END END'])],
    ['nestedJoinEndEndNoViewEnd', '... without the VIEW END', false, inView([JOIN, INNER_JOIN + ' END END'], { viewEnd: false })],
    ['nestedJoinThreeIsViewEnd', 'a nested JOIN(...) END END. closes both JOINs and the VIEW (three closes)', true, inView([JOIN, INNER_JOIN + ' END END.'], { viewEnd: false })],
    ['viewAtTopLevel', 'reference: a VIEW with only a PROJECT, at the top level', true, withFiles(['OrdView  VIEW(Orders)', '           PROJECT(ORD:ID)', END])],
    ['viewInClass', 'a VIEW is not a legal member of a class', false, withFiles(['Holder   CLASS', 'OrdView    VIEW(Orders)', '             PROJECT(ORD:ID)', '           END', END])],
    ['viewInGroup', '... nor of a GROUP', false, withFiles(['Rec      GROUP', 'OrdView    VIEW(Orders)', '             PROJECT(ORD:ID)', '           END', END])],
    ['viewInQueue', '... nor of a QUEUE', false, withFiles(['Items    QUEUE', ...VIEW_MEMBER, END])],
    ['viewInInterface', '... nor of an INTERFACE', false, withFiles(['IRunner  INTERFACE', ...VIEW_MEMBER, END])],
    ['viewInRecord', '... nor of a FILE\'s RECORD', false, withFiles(["Extra    FILE,DRIVER('TOPSPEED'),PRE(EXT),CREATE", 'Record     RECORD,PRE()', 'ID           LONG', ...VIEW_MEMBER, END, END])],
    ['viewInFile', '... nor of a FILE, before its RECORD', false, withFiles(["Extra    FILE,DRIVER('TOPSPEED'),PRE(EXT),CREATE", ...VIEW_MEMBER, 'Record     RECORD,PRE()', 'ID           LONG', END, END])],
    ['viewInView', '... nor of another VIEW', false, withFiles(['Outer    VIEW(Customer)', '           PROJECT(CUS:ID)', ...VIEW_MEMBER, END])],

    // #919 — a prototype that also closes its MODULE or its MAP: the same run, after a prototype.
    ['mapMultiLine', 'reference: a MAP with two prototypes, closed by END on its own line', true, inMap([LOCAL, PROTO, END])],
    ['moduleMultiLine', 'reference: a MODULE in a MAP, each closed by END on its own line, then a prototype of the MAP', true, inModule([MODULE, PROTO, '    END', LOCAL, END])],
    ['moduleOpen', 'control: a MODULE with no END of its own takes the MAP\'s', false, inModule([MODULE, PROTO, LOCAL, END])],
    ['moduleProtoEnd', 'Helper PROCEDURE(LONG pValue) END as the last prototype of a MODULE, then a prototype of the MAP and the MAP END', true, inModule([MODULE, PROTO + ' END', LOCAL, END])],
    ['moduleProtoEndNoMapEnd', '... without the MAP END: END closed the MODULE only', false, inModule([MODULE, PROTO + ' END', LOCAL])],
    ['moduleProtoEndExtraEnd', '... with the MODULE\'s own END after it: one END too many', false, inModule([MODULE, PROTO + ' END', '    END', LOCAL, END])],
    ['moduleProtoDot', 'Helper PROCEDURE(LONG pValue). as the last prototype of a MODULE', true, inModule([MODULE, PROTO + '.', LOCAL, END])],
    ['moduleProtoDotNoMapEnd', '... without the MAP END', false, inModule([MODULE, PROTO + '.', LOCAL])],
    ['moduleProtoSemiEnd', 'Helper PROCEDURE(LONG pValue);END as the last prototype of a MODULE', true, inModule([MODULE, PROTO + ';END', LOCAL, END])],
    ['moduleProtoSemiEndNoMapEnd', '... without the MAP END', false, inModule([MODULE, PROTO + ';END', LOCAL])],
    ['moduleProtoAttributeEnd', 'Helper PROCEDURE(LONG pValue),LONG,PROC END as the last prototype of a MODULE', true, inModule([MODULE, PROTO + ',LONG,PROC END', LOCAL, END], { returns: true })],
    ['moduleProtoEndEndIsMapEnd', 'Helper PROCEDURE(LONG pValue) END END as the last line of a MODULE and its MAP, no MAP END (two closes)', true, inModule([LOCAL, MODULE, PROTO + ' END END'])],
    ['moduleProtoEndEndThenMapEnd', '... followed by the MAP END: one END too many', false, inModule([LOCAL, MODULE, PROTO + ' END END', END])],
    ['moduleProtoEndDotIsMapEnd', 'Helper PROCEDURE(LONG pValue) END. as the last line of a MODULE and its MAP, no MAP END (two closes)', true, inModule([LOCAL, MODULE, PROTO + ' END.'])],
    ['moduleProtoEndDotThenMapEnd', '... followed by the MAP END: one END too many', false, inModule([LOCAL, MODULE, PROTO + ' END.', END])],
    ['mapShorthandMultiLine', 'reference: Helper(LONG),LONG, the prototype with no PROCEDURE keyword, indented, then the MAP END', true, inMap([LOCAL, SHORTHAND, END], { returns: true })],
    ['mapShorthandColumnZero', 'control: the same at column 0 is refused', false, inMap([LOCAL, SHORTHAND.trim(), END], { returns: true })],
    ['mapKeywordIndented', 'control: Helper PROCEDURE(LONG pValue) indented is refused', false, inMap([LOCAL, '    ' + PROTO, END])],
    ['moduleShorthandEnd','Helper(LONG),LONG END as the last prototype of a MODULE', true, inModule([MODULE, SHORTHAND + ' END', LOCAL, END], { returns: true })],
    ['moduleShorthandEndNoMapEnd', '... without the MAP END', false, inModule([MODULE, SHORTHAND + ' END', LOCAL], { returns: true })],
    ['moduleShorthandEndEndIsMapEnd', 'Helper(LONG),LONG END END as the last line of a MODULE and its MAP, no MAP END', true, inModule([LOCAL, MODULE, SHORTHAND + ' END END'], { returns: true })],
    ['moduleProtoCommentEnd', 'Helper PROCEDURE(LONG pValue) ! END closes nothing: the MODULE needs its own END', true, inModule([MODULE, PROTO + ' ! END', '    END', LOCAL, END])],
    ['moduleProtoCommentEndNoOwnEnd', '... without its own END', false, inModule([MODULE, PROTO + ' ! END', LOCAL, END])],
    ['moduleProtoContinuedEnd', 'a prototype continued with | whose continuation line ends in END closes the MODULE', true, inModule([MODULE, PROTO + ', |', '              LONG,PROC END', LOCAL, END], { returns: true })],
    ['moduleProtoContinuedEndNoMapEnd', '... without the MAP END', false, inModule([MODULE, PROTO + ', |', '              LONG,PROC END', LOCAL], { returns: true })],
    ['moduleOwnLineEndEnd', 'END END on a line of its own closes the MODULE and the MAP', true, inModule([LOCAL, MODULE, PROTO, '    END END'])],
    ['moduleOwnLineEndEndThenMapEnd', '... followed by the MAP END: one END too many', false, inModule([LOCAL, MODULE, PROTO, '    END END', END])],
    ['moduleOwnLineDotDot', '.. on a line of its own closes the MODULE and the MAP', true, inModule([LOCAL, MODULE, PROTO, '    ..'])],
    ['moduleOwnLineEndDot', 'END. on a line of its own closes the MODULE and the MAP', true, inModule([LOCAL, MODULE, PROTO, '    END.'])],
    ['mapProtoEnd', 'Helper PROCEDURE(LONG pValue) END as the last prototype of a MAP with no MODULE, no MAP END', true, inMap([LOCAL, PROTO + ' END'])],
    ['mapProtoEndThenMapEnd', '... followed by the MAP END: one END too many', false, inMap([LOCAL, PROTO + ' END', END])],
    ['mapProtoDot', 'Helper PROCEDURE(LONG pValue). as the last prototype of a MAP, no MAP END', true, inMap([LOCAL, PROTO + '.'])],
    ['mapProtoDotThenMapEnd', '... followed by the MAP END', false, inMap([LOCAL, PROTO + '.', END])],
    ['mapProtoSemiEnd', 'Helper PROCEDURE(LONG pValue);END as the last prototype of a MAP, no MAP END', true, inMap([LOCAL, PROTO + ';END'])],
    ['mapProtoSemiEndThenMapEnd', '... followed by the MAP END', false, inMap([LOCAL, PROTO + ';END', END])],
    ['mapProtoEndEnd', 'Helper PROCEDURE(LONG pValue) END END in a MAP with no MODULE (one structure, two terminators)', false, inMap([LOCAL, PROTO + ' END END'])],
    ['mapProtoEndDot', 'Helper PROCEDURE(LONG pValue) END. in a MAP with no MODULE (one structure, two terminators)', false, inMap([LOCAL, PROTO + ' END.'])],
    ['mapProtoDotEndNoSpace', 'Helper PROCEDURE(LONG pValue).END with no space: refused, as after a field', false, inMap([LOCAL, PROTO + '.END'])],
    ['mapShorthandEnd', 'Helper(LONG),LONG END as the last prototype of a MAP, no MAP END', true, inMap([LOCAL, SHORTHAND + ' END'], { returns: true })],
    ['mapShorthandEndThenMapEnd', '... followed by the MAP END', false, inMap([LOCAL, SHORTHAND + ' END', END], { returns: true })],
    ['mapShorthandDot', 'Helper(LONG),LONG. as the last prototype of a MAP, no MAP END', true, inMap([LOCAL, SHORTHAND + '.'], { returns: true })],
    ['mapProtoCommentEnd', 'Helper PROCEDURE(LONG pValue) ! END closes nothing: the MAP needs its own END', true, inMap([LOCAL, PROTO + ' ! END', END])],
    ['mapProtoCommentEndNoOwnEnd', '... without its own END', false, inMap([LOCAL, PROTO + ' ! END'])],
    ['mapProtoNameEnd', "Helper PROCEDURE(LONG pValue),NAME('END') closes nothing: the MAP needs its own END", true, inMap([LOCAL, PROTO + ",NAME('END')", END])],
    ['mapProtoNameEndNoOwnEnd', '... without its own END', false, inMap([LOCAL, PROTO + ",NAME('END')"])],
    ['mapProtoNameEndThenEnd', "Helper PROCEDURE(LONG pValue),NAME('END') END closes the MAP once", true, inMap([LOCAL, PROTO + ",NAME('END') END"])],

    ['mapOmitProse', 'an OMIT block in a MAP whose omitted text is prose ending in a period, then two prototypes and the MAP END', true, inMap(["    OMIT('***')", ' This text is prose, and it ends in a period.', '    ***', PROTO, LOCAL, END])],
    ['mapOmitProseNoMapEnd', '... without the MAP END: the omitted period closed nothing', false, inMap(["    OMIT('***')", ' This text is prose, and it ends in a period.', '    ***', PROTO, LOCAL])],
    ['mapOmitTerminatorInWord', 'the OMIT block ends at its terminator anywhere on a line, inside a word too: the prototype after that line is declared', true, inMap(["    OMIT('***')", ' Prose here.', ' More prose with xx***yy in a word.', PROTO, LOCAL, END])],
    ['mapOmitCaseSensitive', "OMIT('EndOmit') is not ended by ENDOMIT or endomit: the prose after that line is still omitted", true, inMap(["    OMIT('EndOmit')", ' Prose with ENDOMIT and endomit.', ' Still omitted prose.', ' EndOmit', PROTO, LOCAL, END])],
    ['mapOmitTerminatorLineOmitted', 'the whole terminator line is omitted, whatever else it holds', true, inMap(["    OMIT('***')", ' Prose.', 'Bogus       PROCEDURE(LONG) *** .', PROTO, LOCAL, END])],
    ['mapOmitSameLineTerminator', "OMIT('***') ! *** ends on its own line: the prototype on the next line is declared", true, inMap(["    OMIT('***') ! ***", PROTO, LOCAL, END])],
    ['mapOmitThenCode', "control: OMIT('***');Helper(LONG) on one line: the rest of the directive's line is omitted, Helper is not declared", false, inMap(["    OMIT('***');Helper(LONG)", ' Prose.', '    ***', LOCAL, END])],
    ['mapCodeThenOmit', "Helper(LONG);OMIT('***') on one line: the prototype before the directive is declared and the block is omitted", true, inMap(["      Helper(LONG);OMIT('***')", ' Prose.', '    ***', LOCAL, END])],
    ['mapOmitQuotedTerminator', "OMIT('end''s here') ends at the line that holds end's here", true, inMap(["    OMIT('end''s here')", ' Prose.', " The end's here", PROTO, LOCAL, END])],
    ['mapOmitConditionalFalse', "OMIT('***',_NoSuchSwitch_) omits nothing: the prototype inside the block is declared", true, inMap(["    OMIT('***',_NoSuchSwitch_)", PROTO, '    ***', LOCAL, END])],
    ['mapCompileConditionalFalse', "COMPILE('***',_NoSuchSwitch_) omits its block: prose ending in a period closes nothing", true, inMap(["    COMPILE('***',_NoSuchSwitch_)", ' Prose that ends in a period.', '    ***', PROTO, LOCAL, END])],
    ['mapCompileConditionalFalseNoMapEnd', '... without the MAP END', false, inMap(["    COMPILE('***',_NoSuchSwitch_)", ' Prose that ends in a period.', '    ***', PROTO, LOCAL])],

    // #920 — what a line of a MAP can be, and text a conditional block leaves out.
    ['mapOmitConditionalTrue', "OMIT('***',_Yes_) with _Yes_ EQUATE(1) omits its block: prose ending in a period closes nothing", true, withYes(inMap(["    OMIT('***',_Yes_)", ' Prose that ends in a period.', '    ***', PROTO, LOCAL, END]))],
    ['mapOmitConditionalTrueNoMapEnd', '... without the MAP END', false, withYes(inMap(["    OMIT('***',_Yes_)", ' Prose that ends in a period.', '    ***', PROTO, LOCAL]))],
    ['mapCompileConditionalFalseEnd', "COMPILE('***',_NoSuchSwitch_): prose ending in the word END closes nothing", true, inMap(["    COMPILE('***',_NoSuchSwitch_)", ' These were moved to the other module END', '    ***', PROTO, LOCAL, END])],
    ['mapCompileConditionalFalseEndNoMapEnd', '... without the MAP END', false, inMap(["    COMPILE('***',_NoSuchSwitch_)", ' These were moved to the other module END', '    ***', PROTO, LOCAL])],
    ['moduleCompileConditionalFalse', "COMPILE('***',_NoSuchSwitch_) in a MODULE: prose ending in a period closes nothing, the MODULE needs its END", true, inModule([MODULE, "    COMPILE('***',_NoSuchSwitch_)", ' Prose that ends in a period.', '    ***', PROTO, '    END', LOCAL, END])],
    ['moduleCompileConditionalFalseNoOwnEnd', '... without the MODULE END', false, inModule([MODULE, "    COMPILE('***',_NoSuchSwitch_)", ' Prose that ends in a period.', '    ***', PROTO, LOCAL, END])],
    ['mapCompileTrueTerminatorLine', "COMPILE('***',_Yes_) compiles its block and the line that holds the terminator: Helper PROCEDURE(LONG pValue) ! *** declares Helper", true, withYes(inMap(["    COMPILE('***',_Yes_)", PROTO + ' ! ***', LOCAL, END]))],
    ['mapCompileTrueTerminatorLineEnd', '... and END on that line closes the MAP: Helper PROCEDURE(LONG pValue) END ! ***, no MAP END', true, withYes(inMap(["    COMPILE('***',_Yes_)", LOCAL, PROTO + ' END ! ***']))],
    ['mapCompileTrueTerminatorLineEndThenMapEnd', '... followed by the MAP END: one END too many', false, withYes(inMap(["    COMPILE('***',_Yes_)", LOCAL, PROTO + ' END ! ***', END]))],
    ['mapCompileTrueBareTerminator', 'the terminator alone on its line, not in a comment, in a block that is compiled', true, withYes(inMap(["    COMPILE('***',_Yes_)", PROTO, '    ***', LOCAL, END]))],
    ['mapCompileNestedInnerFalse', "a COMPILE('***',_NoSuchSwitch_) block inside a COMPILE('+++',_Yes_) block: the inner prose is left out, the prototype after it is declared", true, withYes(inMap(["    COMPILE('+++',_Yes_)", "    COMPILE('***',_NoSuchSwitch_)", ' Prose that ends in a period.', '    ***', PROTO, '    +++', LOCAL, END]))],
    ['mapCompileNestedOuterFalse', "a COMPILE('***',_Yes_) directive inside a COMPILE('+++',_NoSuchSwitch_) block is not read: the prose after its *** is still left out", true, withYes(inMap(["    COMPILE('+++',_NoSuchSwitch_)", "    COMPILE('***',_Yes_)", ' Prose that ends in a period.', '    ***', ' More prose that ends in a period.', '    +++', PROTO, LOCAL, END]))],
    ['mapCompileSkippedEndsAtDirective', "a block that is left out ends at the first line that holds its terminator, a nested directive naming the same one too: COMPILE('***',_NoSuchSwitch_) then COMPILE('***',_Yes_), a line that is left out whole and opens no block", true, withYes(inMap(["    COMPILE('***',_NoSuchSwitch_)", "    COMPILE('***',_Yes_)", PROTO, LOCAL, END]))],
    ['mapCompileSkippedEndsAtDirectiveStars', '... control: a *** line after it has no block to end, and is refused', false, withYes(inMap(["    COMPILE('***',_NoSuchSwitch_)", "    COMPILE('***',_Yes_)", PROTO, '    ***', LOCAL, END]))],
    ['mapCompileSkippedEndsAtDirectiveProse', '... control: prose after that directive is compiled, and refused', false, withYes(inMap(["    COMPILE('***',_NoSuchSwitch_)", "    COMPILE('***',_Yes_)", ' Prose that ends in a period.', '    ***', PROTO, LOCAL, END]))],
    ['mapBare', 'a prototype that is a name and nothing else, indented: Bare', true, bareMap(['      Bare', END])],
    ['mapBareNoMapEnd', '... without the MAP END', false, bareMap(['      Bare'])],
    ['mapBareEnd', 'Bare END as the last prototype of a MAP, no MAP END', true, bareMap(['      Bare END'])],
    ['mapBareEndThenMapEnd', '... followed by the MAP END: one END too many', false, bareMap(['      Bare END', END])],
    ['mapBareDot', 'Bare. as the last prototype of a MAP, no MAP END', true, bareMap(['      Bare.'])],
    ['mapBareDotThenMapEnd', '... followed by the MAP END', false, bareMap(['      Bare.', END])],
    ['mapBareAttribute', 'a name and a return type, no parentheses: Bare,LONG', true, bareMap(['      Bare,LONG', END], { returns: true })],
    ['mapBareAttributeEnd', 'Bare,LONG END as the last prototype of a MAP, no MAP END', true, bareMap(['      Bare,LONG END'], { returns: true })],
    ['mapBareAttributeEndThenMapEnd', '... followed by the MAP END', false, bareMap(['      Bare,LONG END', END], { returns: true })],
    ['mapKeywordBare', 'Bare PROCEDURE with no parentheses, at column 0', true, bareMap(['Bare        PROCEDURE', END])],
    ['mapKeywordBareEnd', 'Bare PROCEDURE END as the last prototype of a MAP, no MAP END', true, bareMap(['Bare        PROCEDURE END'])],
    ['mapKeywordBareEndThenMapEnd', '... followed by the MAP END', false, bareMap(['Bare        PROCEDURE END', END])],
    ['mapShorthandNoComma', 'a return type with no comma before it: Helper(LONG) LONG', true, inMap([LOCAL, '      Helper(LONG) LONG', END], { returns: true })],
    ['mapShorthandNoCommaEnd', 'Helper(LONG) LONG END as the last prototype of a MAP, no MAP END', true, inMap([LOCAL, '      Helper(LONG) LONG END'], { returns: true })],
    ['mapShorthandNoCommaEndThenMapEnd', '... followed by the MAP END', false, inMap([LOCAL, '      Helper(LONG) LONG END', END], { returns: true })],
    ['mapKeywordNoComma', 'the same after the keyword form: Helper PROCEDURE(LONG pValue) LONG', true, inMap([LOCAL, PROTO + ' LONG', END], { returns: true })],
    ['mapBareNoComma', 'and with no parameter list: Bare LONG', true, bareMap(['      Bare LONG', END], { returns: true })],
    ['mapTwoWords', 'control: a word that is no type or attribute is refused, Bare Thing', false, bareMap(['      Bare Thing', END])],
    ['mapShorthandWordAfter', 'control: ... after a parameter list too, Helper(LONG) Thing', false, inMap([LOCAL, '      Helper(LONG) Thing', END])],
    // #920 — what can follow a prototype's parameter list. The prototypes are of an external
    // MODULE and are never called, so nothing has to implement them.
    ['mapReturnStar', 'reference: a return type written *STRING', true, extMap(['      Ref(LONG),*STRING'])],
    ['mapReturnAmpersand', 'control: a return type written &STRING is refused', false, extMap(['      Ref(LONG),&STRING'])],
    ['mapReturnUntyped', 'a return type written ? and *?', true, extMap(['      Any1(LONG),?', '      Any2(LONG),*?'])],
    ['mapAttributeList', "LONG,PROC,C,RAW,NAME('x'),DLL(1) after a parameter list", true, extMap(["      Attr(LONG),LONG,PROC,C,RAW,NAME('x'),DLL(1)"])],
    ['mapAttributePascal', 'PASCAL and a DLL attribute naming an EQUATE', true, withYes(extMap(['      Attr(LONG),LONG,PASCAL,DLL(_Yes_)']))],
    ['mapAttributeType', 'a prototype with TYPE', true, extMap(['      Shape(LONG),LONG,TYPE'])],
    ['mapAttributePrivate', 'a prototype of a MAP with PRIVATE', true, extMap(['      Attr(LONG),PRIVATE'])],
    ['mapAttributeVirtual', 'control: VIRTUAL is for a method, and refused in a MAP', false, extMap(['      Attr(LONG),VIRTUAL'])],
    ['mapAttributeDerived', 'control: so is DERIVED', false, extMap(['      Attr(LONG),DERIVED'])],

    // #921 — an unconditional OMIT block outside a MAP: in a data section, inside a structure,
    // in a code section, across two procedures, and one that is never ended.
    ['omitDataProse', 'an OMIT block of prose in the global data section, then a variable and the CODE', true, program([OMIT, 'This file is old', STARS])],
    ['omitDataProseNoOmit', 'control: the same prose with no OMIT around it', false, program(['This file is old'])],
    ['omitDataLowerCase', "omit('***') in lower case", true, program(["  omit('***')", 'This file is old', STARS])],
    ['omitDataHeader', 'an omitted structure header with no END opens nothing: Ghost GROUP', true, program([OMIT, 'Ghost    GROUP', STARS])],
    ['omitDataHeaderNoOmit', 'control: the same header with no OMIT around it', false, program(['Ghost    GROUP'])],
    ['omitDataGroupNotDeclared', 'control: a GROUP declared in an OMIT block is not declared', false, program([OMIT, 'Ghost    GROUP', 'X          LONG', END, STARS], ['  Ghost.X = 1'])],
    ['omitDataClass', 'a CLASS in an OMIT block is not declared: a class of the same name after the block is the only one', true, program([OMIT, 'Holder   CLASS', RUN, END, STARS, 'Holder   CLASS,TYPE', 'Z          LONG', END, 'Obj      Holder'], ['  Obj.Z = 1'])],
    ['omitDataClassNoOmit', 'control: the same with no OMIT around the first class', false, program(['Holder   CLASS', RUN, END, 'Holder   CLASS,TYPE', 'Z          LONG', END, 'Obj      Holder'], ['  Obj.Z = 1'])],
    ['omitDataProcedure', 'a column-0 Ghost PROCEDURE() and its code in an OMIT block in the data section start no procedure', true, program([OMIT, 'Ghost    PROCEDURE()', '  CODE', '  NoSuchVar = 1', STARS])],
    ['omitDataProcedureNoOmit', 'control: the same with no OMIT around it', false, program(['Ghost    PROCEDURE()', '  CODE', '  NoSuchVar = 1'])],
    ['omitLocalDataHeader', "an omitted structure header in a procedure's data section opens nothing", true, program([], [], ['Local    PROCEDURE()', OMIT, 'Ghost      GROUP', STARS, 'Mine       LONG', '  CODE', '  Mine = 1', ''])],
    ['omitLocalDataHeaderNoOmit', 'control: the same header with no OMIT around it', false, program([], [], ['Local    PROCEDURE()', 'Ghost      GROUP', 'Mine       LONG', '  CODE', '  Mine = 1', ''])],
    ['omitInGroup', 'an OMIT block between the fields of a GROUP: the fields either side are declared', true, program(['Rec      GROUP', 'A          LONG', OMIT, 'B          LONG', STARS, 'C          LONG', END], ['  Rec.A = Rec.C'])],
    ['omitInGroupMember', 'control: the field inside the block is not declared', false, program(['Rec      GROUP', 'A          LONG', OMIT, 'B          LONG', STARS, 'C          LONG', END], ['  Rec.B = 1'])],
    ['omitInGroupEnd', 'an omitted END inside a GROUP closes nothing: the field after the block is a field of the GROUP', true, program(['Rec      GROUP', 'A          LONG', OMIT, END, STARS, 'C          LONG', END], ['  Rec.C = 1'])],
    ['omitInGroupEndNoGroupEnd', '... without the GROUP END', false, program(['Rec      GROUP', 'A          LONG', OMIT, END, STARS, 'C          LONG'], ['  Rec.C = 1'])],
    ['omitInQueue', 'an OMIT block between the fields of a QUEUE', true, program(['Items    QUEUE', 'A          LONG', OMIT, 'B          LONG', STARS, 'C          LONG', END], ['  Items.A = Items.C'])],
    ['omitInQueueMember', 'control: the field inside the block is not declared', false, program(['Items    QUEUE', 'A          LONG', OMIT, 'B          LONG', STARS, 'C          LONG', END], ['  Items.B = 1'])],
    ['omitInClass', 'an OMIT block between the members of a CLASS: the members either side are declared', true, program(['Holder   CLASS', 'Z          LONG', OMIT, 'Gone       PROCEDURE()', STARS, 'Y          LONG', END], ['  Holder.Y = Holder.Z'])],
    ['omitInClassMember', 'control: the method inside the block is not declared', false, program(['Holder   CLASS', 'Z          LONG', OMIT, 'Gone       PROCEDURE()', STARS, 'Y          LONG', END], ['  Holder.Gone()'])],
    ['omitInClassHeader', 'an omitted GROUP header inside a CLASS opens nothing: the class END closes the class', true, program(['Holder   CLASS', 'Z          LONG', OMIT, 'Inner      GROUP', STARS, 'Y          LONG', END], ['  Holder.Y = 1'])],
    ['omitInClassHeaderNoOmit', 'control: the same header with no OMIT around it takes the class END', false, program(['Holder   CLASS', 'Z          LONG', 'Inner      GROUP', 'Y          LONG', END], ['  Holder.Y = 1'])],
    ['omitCode', 'an OMIT block in a code section: a statement naming an unknown variable, and prose', true, program([], [OMIT, '  NoSuchVar = 1', 'This is prose.', STARS])],
    ['omitCodeNoOmit', 'control: the same statement with no OMIT around it', false, program([], ['  NoSuchVar = 1'])],
    ['omitCodeOpenIf', 'an omitted IF with no END opens nothing', true, program([], [OMIT, '  IF Count', STARS, '  Count = 2'])],
    ['omitCodeOpenIfNoOmit', 'control: the same IF with no OMIT around it', false, program([], ['  IF Count', '  Count = 2'])],
    ['omitCodeRestOfLine', "the rest of the directive's own line is omitted: OMIT('***');NoSuchVar = 1", true, program([], ["  OMIT('***');NoSuchVar = 1", STARS])],
    ['omitCodeBeforeDirective', "a statement before the directive on its line is compiled: Count = 5;OMIT('***')", true, program([], ["  Count = 5;OMIT('***')", '  NoSuchVar = 1', STARS])],
    ['omitCodeBeforeDirectiveUnknown', '... control: so an unknown variable there is refused', false, program([], ["  NoSuchVar = 1;OMIT('***')", STARS])],
    ['omitCodeTerminatorLine', 'the whole terminator line is omitted: NoSuchVar = 1 ! ***', true, program([], [OMIT, 'Prose.', '  NoSuchVar = 1 ! ***'])],
    ['omitCodeSameLineTerminator', "control: OMIT('***') ! *** is a block of that line alone, the next line is compiled", false, program([], ["  OMIT('***') ! ***", '  NoSuchVar = 1'])],
    ['omitAcrossProcedures', 'a block opened in the code of one procedure, holding a column-0 Helper PROCEDURE() and its code: the code after the block is still the first procedure\'s, and the Helper after it is the only one', true, twoProcedures(['  Mine = 2'])],
    ['omitAcrossProceduresLocal', '... control: a variable declared in the omitted procedure is not declared', false, twoProcedures(['  Theirs = 2'])],
    ['omitAcrossProceduresOnlyOne', '... control: without the Helper after the block there is none', false, twoProcedures(['  Mine = 2'], { helperAfter: false })],
    ['omitUnterminatedData', 'a block in the data section that is never ended', false, program([OMIT, 'This file is old'])],
    ['omitUnterminatedAtEnd', 'a block after the last procedure that is never ended', false, [...program(), OMIT, 'This file is old']],
    ['mapCompileOmitHoldsTerminator', "an OMIT('***') block inside a COMPILE('+++',_Yes_) block in a MAP, its omitted text holding +++: the COMPILE block ends at that omitted line, the OMIT block runs on to its ***, and the prototype after it is declared", true, withYes(inMap(["    COMPILE('+++',_Yes_)", "    OMIT('***')", ' Prose with +++ in it, ending in a period.', '    ***', PROTO, LOCAL, END]))],
    ['mapCompileOmitHoldsTerminatorStars', '... control: a +++ line after the OMIT block has no block to end, and is refused', false, withYes(inMap(["    COMPILE('+++',_Yes_)", "    OMIT('***')", ' Prose with +++ in it, ending in a period.', '    ***', PROTO, '    +++', LOCAL, END]))],
    ['mapCompileOmitHoldsTerminatorFalse', '... control: with the condition false the OMIT directive is not read, and the *** after the omitted line is refused', false, inMap(["    COMPILE('+++',_NoSuchSwitch_)", "    OMIT('***')", ' Prose with +++ in it, ending in a period.', '    ***', PROTO, LOCAL, END])],
    ['omitColumnZero',"the directive at column 0: OMIT('***')", true, program(["OMIT('***')", 'This file is old', STARS])],
    ['omitLabelled', "control: the directive after a label is refused: Skip OMIT('***')", false,program(["Skip     OMIT('***')", 'This file is old', STARS])],

    // #919 — a MODULE or a MAP that opens and closes on one line.
    ['moduleOneLineEnd', "MODULE('helpers.clw') END, then a prototype of the MAP and the MAP END", true, inMap([MODULE + ' END', LOCAL, END], { helper: null })],
    ['moduleOneLineEndNoMapEnd', '... without the MAP END: END closed the MODULE only', false, inMap([MODULE + ' END', LOCAL], { helper: null })],
    ['moduleOneLineEndExtraEnd', '... with one END too many', false, inMap([MODULE + ' END', '    END', LOCAL, END], { helper: null })],
    ['moduleOneLineDot', "MODULE('helpers.clw'). then a prototype of the MAP and the MAP END", true, inMap([MODULE + '.', LOCAL, END], { helper: null })],
    ['moduleOneLineEndEndIsMapEnd', "MODULE('helpers.clw') END END as the last line of a MAP, no MAP END (two closes)", true, inMap([LOCAL, MODULE + ' END END'], { helper: null })],
    ['moduleOneLineEndEndThenMapEnd', '... followed by the MAP END: one END too many', false, inMap([LOCAL, MODULE + ' END END', END], { helper: null })],
    ['moduleOneLineProtoEnd', "MODULE('helpers.clw');Helper(LONG);END on one line, then a prototype of the MAP and the MAP END", true, inModule([MODULE + ';Helper(LONG);END', LOCAL, END])],
    ['moduleOneLineProtoEndNoMapEnd', '... without the MAP END', false, inModule([MODULE + ';Helper(LONG);END', LOCAL])],
    ['mapOneLineEnd', 'MAP END on one line', true, bareProgram(['  MAP END'])],
    ['mapOneLineEndExtraEnd', '... followed by one END too many', false, bareProgram(['  MAP END', '  END'])],
    ['mapOneLineDot', 'MAP. on one line', true, bareProgram(['  MAP.'])],
    ['mapOneLineDotExtraEnd', '... followed by one END too many', false, bareProgram(['  MAP.', '  END'])],
    ['mapOneLineEndDot', 'MAP END. (one structure, two terminators)', false, bareProgram(['  MAP END.'])],
    ['mapOneLineProtoEnd', 'MAP;Local();END on one line', true, ['  PROGRAM', '  MAP;Local();END', 'Count    LONG', '  CODE', '  Local()', '', 'Local    PROCEDURE()', '  CODE', '']],
    ['mapOneLineProtoEndExtraEnd', '... followed by one END too many', false, ['  PROGRAM', '  MAP;Local();END', '  END', 'Count    LONG', '  CODE', '  Local()', '', 'Local    PROCEDURE()', '  CODE', '']],

    // One-line CLASS and INTERFACE.
    ['classTypeEnd', 'Holder CLASS,TYPE END, then an instance of it', true, topLevel(['Holder   CLASS,TYPE END', 'Obj      Holder'])],
    ['classParentTypeEnd', 'Holder CLASS(Base),TYPE END', true, topLevel([...base, 'Holder   CLASS(Base),TYPE END', 'Obj      Holder'], baseGo)],
    ['classTypeEndExtraEnd', '... followed by one END too many', false, topLevel(['Holder   CLASS,TYPE END', END])],
    ['classTypeEndDot', 'Holder CLASS,TYPE END. (one structure, two terminators)', false, topLevel(['Holder   CLASS,TYPE END.'])],
    ['interfaceEnd', 'IRunner INTERFACE END', true, topLevel(['IRunner  INTERFACE END'])],
    ['interfaceEndImplemented', '... implemented by a class declared after it', true, topLevel(['IRunner  INTERFACE END', 'Worker   CLASS,IMPLEMENTS(IRunner)', END])],
    ['interfaceEndExtraEnd', '... followed by one END too many', false, topLevel(['IRunner  INTERFACE END', END])],
    ['interfaceEndDot', 'IRunner INTERFACE END. (one structure, two terminators)', false, topLevel(['IRunner  INTERFACE END.'])],
];

const cwproj = (name, sources) => `<?xml version="1.0" encoding="utf-8"?>
<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <PropertyGroup>
    <ProjectGuid>{7B1D4E62-3A90-4C5F-9B18-2E6F0C8A1D47}</ProjectGuid>
    <Configuration Condition=" '$(Configuration)' == '' ">Debug</Configuration>
    <Platform Condition=" '$(Platform)' == '' ">Win32</Platform>
    <OutputType>Exe</OutputType>
    <RootNamespace>${name}</RootNamespace>
    <AssemblyName>${name}</AssemblyName>
    <OutputName>${name}</OutputName>
  </PropertyGroup>
  <ItemGroup>
${sources.map(s => `    <Compile Include="${s}"/>`).join('\n')}
  </ItemGroup>
  <Import Project="$(ClarionBinPath)\\SoftVelocity.Build.Clarion.targets"/>
</Project>
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onelineend916-'));
let wrong = 0;
const only = arg('only') && new RegExp(arg('only'), 'i');       // --only=<regex on the case name>
for (const [name, asks, expected, source] of CASES.filter(c => !only || only.test(c[0]))) {
    // One directory per case: a reused project returns stale object files.
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    // A case is the lines of main.clw, or { main, files } when it needs a second source file.
    const sources = { 'main.clw': Array.isArray(source) ? source : source.main, ...(Array.isArray(source) ? {} : source.files) };
    for (const [fileName, lines] of Object.entries(sources)) fs.writeFileSync(path.join(dir, fileName), lines.join('\r\n') + '\r\n');     // CRLF, or the compiler reads one line
    fs.writeFileSync(path.join(dir, `${name}.cwproj`), cwproj(name, Object.keys(sources)).replace(/\n/g, '\r\n'));
    const run = spawnSync(MSBUILD, [path.join(dir, `${name}.cwproj`), '/nologo', '/v:m', '/t:Build', `/p:ClarionBinPath=${path.join(CLARION, 'bin')}`], { encoding: 'utf8' });
    const built = run.status === 0 && fs.existsSync(path.join(dir, `${name}.exe`));
    const messages = [...new Set((run.stdout || '').split(/\r?\n/)
        .map(l => /(\w+)\.clw\((\d+),\d+\): (error|warning) : (.*?)(\s+\[.*\])?$/i.exec(l))
        .filter(Boolean).map(m => `${m[3]} ${m[1].toLowerCase() === 'main' ? '' : m[1] + '.clw '}line ${m[2]}: ${m[4]}`))];
    const ok = built === expected;
    if (!ok) wrong++;
    console.log(`${ok ? 'as expected' : 'UNEXPECTED '}  ${built ? 'builds' : 'fails '}  ${name} — ${asks}`);
    for (const m of messages) console.log(`                      ${m}`);
    if (!built && messages.length === 0) console.log('                      ' + (run.stdout || run.stderr || String(run.error)).trim().split(/\r?\n/).slice(-3).join(' / '));
}
if (process.argv.includes('--keep')) console.log(`\nkept ${root}`);
else fs.rmSync(root, { recursive: true, force: true });
console.log(wrong ? `\n${wrong} case(s) did not match` : '\nevery case matched');
process.exit(wrong ? 1 : 0);
