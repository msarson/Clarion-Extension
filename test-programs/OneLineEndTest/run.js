#!/usr/bin/env node
/**
 * #916 — a structure that opens and closes on one line: `Inner GROUP(PointType) END`,
 * `Holder CLASS,TYPE END`, `IRunner INTERFACE END`, and `END.` after a one-line header. The
 * two source scanners in server/src/utils/StructureDeclarationIndexer.ts count how many
 * structures such a line closes (sameLineCloses); this asks the compiler what it counts.
 * #917 — the run of terminators that ends such a line: three of them, a semicolon between.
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

const cwproj = name => `<?xml version="1.0" encoding="utf-8"?>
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
    <Compile Include="main.clw"/>
  </ItemGroup>
  <Import Project="$(ClarionBinPath)\\SoftVelocity.Build.Clarion.targets"/>
</Project>
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onelineend916-'));
let wrong = 0;
for (const [name, asks, expected, lines] of CASES) {
    // One directory per case: a reused project returns stale object files.
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'main.clw'), lines.join('\r\n') + '\r\n');     // CRLF, or the compiler reads one line
    fs.writeFileSync(path.join(dir, `${name}.cwproj`), cwproj(name).replace(/\n/g, '\r\n'));
    const run = spawnSync(MSBUILD, [path.join(dir, `${name}.cwproj`), '/nologo', '/v:m', '/t:Build', `/p:ClarionBinPath=${path.join(CLARION, 'bin')}`], { encoding: 'utf8' });
    const built = run.status === 0 && fs.existsSync(path.join(dir, `${name}.exe`));
    const messages = [...new Set((run.stdout || '').split(/\r?\n/)
        .map(l => /main\.clw\((\d+),\d+\): (error|warning) : (.*?)(\s+\[.*\])?$/.exec(l))
        .filter(Boolean).map(m => `${m[2]} line ${m[1]}: ${m[3]}`))];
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
