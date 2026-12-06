#!/usr/bin/env node
/**
 * #909 — which procedure does a method of a locally declared class belong to? Settled by the
 * compiler, where the help (CLASS, Local Derived Methods) says less than the compiler accepts.
 *
 * Builds one small program per case with MSBuild and the Clarion targets, one at a time, and
 * prints what built against what this file expects. Exit 0 when every case matches.
 *
 *   node test-programs/LocalClassTest/run.js --clarion=<Clarion install root>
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

// A PROGRAM with two procedures and a module-level class Base.
const head = ['  PROGRAM', '  MAP', 'SomeProc PROCEDURE()', 'Other    PROCEDURE()', '  END',
    'Base     CLASS,TYPE', 'Run        PROCEDURE(),VIRTUAL', '         END', '  CODE', '  SomeProc()', ''];
// SomeProc declares a local variable and a local class Loc.
const some = (cls = 'Loc      CLASS(Base)', member = 'Run        PROCEDURE(),VIRTUAL', call = '  Loc.Run()') =>
    ['SomeProc PROCEDURE()', 'LocalVar LONG', cls, member, '         END', '  CODE', call, ''];
const locRun = ['Loc.Run PROCEDURE()', '  CODE', '  LocalVar = 10', ''];           // uses SomeProc's local
const locRunOther = ['Loc.Run PROCEDURE()', '  CODE', '  OtherVar = 5', ''];       // uses Other's local
const other = ['Other PROCEDURE()', '  CODE', ''];
const otherWithVar = ['Other PROCEDURE()', 'OtherVar LONG', '  CODE', ''];
const otherWithLoc = ['Other PROCEDURE()', 'OtherVar LONG', 'Loc      CLASS(Base)', 'Run        PROCEDURE(),VIRTUAL', '         END', '  CODE', '  Loc.Run()', ''];
const baseRun = ['Base.Run PROCEDURE()', '  CODE', ''];
const selfRun = ['Run PROCEDURE(Loc SELF)', '  CODE', '  LocalVar = 10', ''];
// A method of the local class that declares a class of its own in its data section.
const locRunWithInner = ['Loc.Run PROCEDURE()', 'Inner    CLASS', 'Go         PROCEDURE()', '         END', '  CODE', '  Inner.Go()', ''];
// The same program with a module-level class that is also named Loc.
const headWithLoc = member => [...head.slice(0, 8), 'Loc      CLASS', member, '         END', ...head.slice(8)];
const locGo = ['Loc.Go PROCEDURE()', '  CODE', ''];
const locRunPlain = ['Loc.Run PROCEDURE()', '  CODE', ''];
// The same program with more members on Base, and more declarations after it.
const headPlus = (baseMembers = [], afterBase = []) => [...head.slice(0, 7), ...baseMembers, head[7], ...afterBase, ...head.slice(8)];
const iface = ['IWork    INTERFACE', 'Work       PROCEDURE()', '         END'];
const moduleLoc = attributes => ['Loc      CLASS' + attributes, 'Go         PROCEDURE()', '         END'];
const implementing = 'Loc      CLASS(Base),IMPLEMENTS(IWork)';
const workUsesLocal = ['Loc.IWork.Work PROCEDURE()', '  CODE', '  LocalVar = 10', ''];
const workPlain = ['Loc.IWork.Work PROCEDURE()', '  CODE', ''];
const baseStop = ['Base.Stop PROCEDURE()', '  CODE', ''];
// A procedure whose label holds a colon.
const colonLabel = ['  PROGRAM', '  MAP', 'Fn:Co PROCEDURE()', '  END', '  CODE', '  Fn:Co()', '', 'Fn:Co PROCEDURE()', '  CODE', ''];

// [name, what it asks, builds?, source]
const CASES = [
    ['dotted', 'methods directly after their procedure (the help\'s form)', true, [...head, ...some(), ...locRun, ...other, ...baseRun]],
    ['undeclared', 'control: an unknown variable in the method must fail', false, [...head, ...some(), 'Loc.Run PROCEDURE()', '  CODE', '  NoSuchVar = 10', '', ...other, ...baseRun]],
    ['notDerived', 'a local class with no parent', true, [...head, ...some('Loc      CLASS', 'Go         PROCEDURE()', '  Loc.Go()'), 'Loc.Go PROCEDURE()', '  CODE', '  LocalVar = 10', '', ...other, ...baseRun]],
    ['afterAnotherProcedure', 'the method after another procedure still sees its own procedure\'s local', true, [...head, ...some(), ...other, ...locRun, ...baseRun]],
    ['afterAnotherProcedureUsesItsLocal', '... and does not see the other procedure\'s local', false, [...head, ...some(), ...otherWithVar, ...locRunOther, ...baseRun]],
    ['afterGlobalMethod', 'the method after a module-level class\'s method', true, [...head, ...some(), ...baseRun, ...locRun, ...other]],
    ['twoSameName', 'two procedures each declare Loc, each one\'s methods follow it', true, [...head, ...some(), ...locRun, ...otherWithLoc, ...locRunOther, ...baseRun]],
    ['twoSameNameBothAfter', 'both declare Loc before either\'s methods: first body uses the first\'s local', false, [...head, ...some(), ...otherWithLoc, ...locRun, ...locRunOther, ...baseRun]],
    ['twoSameNameBothAfterSwapped', '... first body uses the second\'s local', false, [...head, ...some(), ...otherWithLoc, ...locRunOther, ...locRun, ...baseRun]],
    ['twoSameNameOneBodyFirst', '... one body only, using the first\'s local', false, [...head, ...some(), ...otherWithLoc, ...locRun, ...baseRun]],
    ['twoSameNameOneBodySecond', '... one body only, using the second\'s local', false, [...head, ...some(), ...otherWithLoc, ...locRunOther, ...baseRun]],
    ['selfParameter', 'Run PROCEDURE(Loc SELF) for a local class', true, [...head, ...some(), ...selfRun, ...other, ...baseRun]],
    ['selfParameterAfterAnotherProcedure', '... placed after another procedure', true, [...head, ...some(), ...other, ...selfRun, ...baseRun]],
    ['selfParameterGlobal', 'Run PROCEDURE(Base SELF) for a module-level class', true, [...head, ...some(), ...locRun, ...other, 'Run PROCEDURE(Base SELF)', '  CODE', '']],
    ['classInMethodData', 'a class declared in a local method\'s data section', true, [...head, ...some(), ...locRunWithInner, 'Inner.Go PROCEDURE()', '  CODE', '', ...other, ...baseRun]],
    ['classInMethodDataUsesOuterLocal', '... whose method uses the outer procedure\'s local', true, [...head, ...some(), ...locRunWithInner, 'Inner.Go PROCEDURE()', '  CODE', '  LocalVar = 10', '', ...other, ...baseRun]],
    ['moduleClassSameNameOtherMethod', 'a module-level Loc with a method Go, its body below the procedure that declares a local Loc', true, [...headWithLoc('Go         PROCEDURE()'), ...some(), ...locRun, ...other, ...locGo, ...baseRun]],
    ['moduleClassSameNameBodyAbove', '... its body above that procedure', true, [...headWithLoc('Go         PROCEDURE()'), ...locGo, ...some(), ...locRun, ...other, ...baseRun]],
    ['moduleClassSameNameSameMethod', 'a module-level Loc with a method Run too: local body, then a second Loc.Run', true, [...headWithLoc('Run        PROCEDURE()'), ...some(), ...locRun, ...other, ...locRunPlain, ...baseRun]],
    ['moduleClassSameNameOtherMethodUsesLocal', '... and that body does not see the procedure\'s local', false, [...headWithLoc('Go         PROCEDURE()'), ...some(), ...locRun, ...other, 'Loc.Go PROCEDURE()', '  CODE', '  LocalVar = 10', '', ...baseRun]],
    ['moduleClassSameNameSameMethodBothUseLocal', '... both bodies use the procedure\'s local', false, [...headWithLoc('Run        PROCEDURE()'), ...some(), ...locRun, ...other, ...locRun, ...baseRun]],
    ['moduleClassSameNameSameMethodSwapped', '... the body using the procedure\'s local second', false, [...headWithLoc('Run        PROCEDURE()'), ...some(), ...locRunPlain, ...other, ...locRun, ...baseRun]],
    ['moduleClassSameNameSameMethodAbove', '... the module-level body above the procedure', false, [...headWithLoc('Run        PROCEDURE()'), ...locRunPlain, ...some(), ...locRun, ...other, ...baseRun]],
    ['parentMethodNotRedeclared', 'a body for a parent\'s method that the local class does not declare again', false, [...headPlus(['Stop       PROCEDURE(),VIRTUAL']), ...some(), ...locRun, 'Loc.Stop PROCEDURE()', '  CODE', '', ...other, ...baseRun, ...baseStop]],
    ['interfaceMethod', 'Loc.IWork.Work for a local class that implements IWork sees the procedure\'s local', true, [...headPlus([], iface), ...some(implementing), ...locRun, ...workUsesLocal, ...other, ...baseRun]],
    ['interfaceMethodModuleNamesake', '... with a module-level Loc that does not implement it', true, [...headPlus([], [...iface, ...moduleLoc('')]), ...some(implementing), ...locRun, ...workUsesLocal, ...other, ...locGo, ...baseRun]],
    ['interfaceMethodOfModuleClass', 'only the module-level Loc implements IWork: the body below the procedure', true, [...headPlus([], [...iface, ...moduleLoc(',IMPLEMENTS(IWork)')]), ...some(), ...locRun, ...other, ...workPlain, ...locGo, ...baseRun]],
    ['interfaceMethodOfModuleClassUsesLocal', '... does not see the procedure\'s local', false, [...headPlus([], [...iface, ...moduleLoc(',IMPLEMENTS(IWork)')]), ...some(), ...locRun, ...other, ...workUsesLocal, ...locGo, ...baseRun]],
    ['interfaceMethodBoth', 'both implement IWork: the local class is refused', false, [...headPlus([], [...iface, ...moduleLoc(',IMPLEMENTS(IWork)')]), ...some(implementing), ...locRun, ...workUsesLocal, ...other, ...workPlain, ...locGo, ...baseRun]],
    ['interfaceMethodOfParent', 'the parent implements IWork, the local class does not say so: a body for the local class', false, [...head.slice(0, 5), ...iface, 'Base     CLASS,TYPE,IMPLEMENTS(IWork)', ...head.slice(6), ...some(), ...locRun, ...workPlain, ...other, ...baseRun, 'Base.IWork.Work PROCEDURE()', '  CODE', '']],
    ['interfaceMethodNoKeyword', 'an interface method body written without the PROCEDURE keyword (the help\'s IMPLEMENTS example)', false, [...headPlus([], iface), ...some(implementing), ...locRun, 'Loc.IWork.Work', '  CODE', '  LocalVar = 10', '', ...other, ...baseRun]],
    ['colonInProcedureLabel', 'Fn:Co PROCEDURE: a colon in a procedure\'s label', true, colonLabel],
];

const cwproj = name => `<?xml version="1.0" encoding="utf-8"?>
<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <PropertyGroup>
    <ProjectGuid>{3F2A5C11-9D44-4B7E-8E21-6C0A7D5E4B91}</ProjectGuid>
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'localclass909-'));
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
}
fs.rmSync(root, { recursive: true, force: true });
console.log(wrong ? `\n${wrong} case(s) did not match` : '\nevery case matched');
process.exit(wrong ? 1 : 0);
