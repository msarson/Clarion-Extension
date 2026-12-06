#!/usr/bin/env node
/**
 * #455 - which field equate a control's USE(variable) declares: settled by the compiler where
 * the help ("Field Equate Labels", "USE") is silent or loose.
 *
 * Builds one tiny program per case with MSBuild and the Clarion targets, one at a time, and
 * writes what compiled to results-<version>.md next to this script.
 *
 *   node test-programs/FieldEquateTest/run.js --clarion=<Clarion install root> [--only=name,name]
 *
 * An equate exists when code that names it compiles: each case declares a window (or report)
 * and then reads one `?Name` (`Fld = ?Name`). `expect` is what the extension's index does
 * (server/src/utils/UseFieldEquate.ts and DocumentStructure.linkUsesPass); a case whose result
 * differs is printed as a MISMATCH and the run exits 1.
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

const DATA = [
    'Fld     LONG',
    'Order   LONG',
    'Twice   LONG',
    'E2      LONG',
    'Mark    LONG',
    'Idx     LONG',
    'Totals  LONG,DIM(3)',
    'Grid    LONG,DIM(2,2)',
    'Cust    GROUP,PRE(CUS)',
    'Name      STRING(20)',
    'Addr      GROUP',
    'City        STRING(20)',
    '          END',
    '        END',
];
const window = controls => ["Win  WINDOW('Probe'),AT(,,200,120)", ...controls.map(c => '       ' + c), '     END'];
const application = (toolbar, body) => ["Win  APPLICATION('Probe'),AT(,,400,300)", '       TOOLBAR,AT(0,0,400,20)',
    ...toolbar.map(c => '         ' + c), '       END', ...body.map(c => '       ' + c), '     END'];
const report = controls => ['Rpt  REPORT,AT(1000,1000,6500,9000),THOUS', 'Detail DETAIL,AT(0,0,6500,1000),USE(?Detail)',
    ...controls.map(c => '         ' + c), '       END', '     END'];
const E = (use, y = 4) => `ENTRY(@n9),AT(4,${y},60,10),USE(${use})`;
const S = (use, y = 100) => `STRING(@n9),AT(100,${y},600,200),USE(${use})`;

/** name, the structure, the `?Name` read in code (null: none), what the extension expects. */
const CASES = [
    // Harness controls: the first must build and the second must fail, or no result means anything.
    ['control: USE(Order) declares ?Order', window([E('Order')]), '?Order', 'builds'],
    ['control: an equate nothing declares', window([E('Order')]), '?NoSuch', 'fails'],

    // What the help states outright.
    ['array element', window([E('Totals[2]')]), '?Totals_2', 'builds'],
    ['array element, two dimensions', window([E('Grid[1,2]')]), '?Grid_1_2', 'builds'],
    ['prefixed field', window([E('CUS:Name')]), '?CUS:Name', 'builds'],
    ['field of a group, dotted', window([E('Cust.Name')]), '?Cust:Name', 'builds'],
    ['field of a nested group, dotted', window([E('Cust.Addr.City')]), '?Cust:Addr:City', 'builds'],
    ['field number in the second parameter', window([E('Order,100')]), '?Order', 'builds'],
    ['third parameter names the equate', window([E('E2,,?Second')]), '?Second', 'builds'],
    ['third parameter: the variable derives nothing', window([E('E2,,?Second')]), '?E2', 'fails'],
    ['two elements of one array', window([E('Totals[1]'), E('Totals[2]', 16)]), '?Totals_1', 'builds'],
    ['duplicate in a WINDOW, not referenced', window([E('Twice'), E('Twice', 16)]), null, 'builds'],
    // The help says these discard the equate; the compiler keeps the later control's and warns.
    ['duplicate in a WINDOW', window([E('Twice'), E('Twice', 16)]), '?Twice', 'builds'],
    ['duplicate differing only in case', window([E('Twice'), E('TWICE', 16)]), '?Twice', 'builds'],
    ['duplicate across TOOLBAR and APPLICATION', application([E('Twice')], [E('Twice', 30)]), '?Twice', 'builds'],

    // 1. The duplicate rule is stated for WINDOW and APPLICATION. A REPORT?
    ['REPORT: one control', report([S('Twice')]), '?Twice', 'builds'],
    ['REPORT: duplicate, not referenced', report([S('Twice'), S('Twice', 400)]), null, 'builds'],
    ['REPORT: duplicate', report([S('Twice'), S('Twice', 400)]), '?Twice', 'builds'],

    // 2. One of two duplicates has a third-parameter equate (the USE page's own example).
    ['USE(E2) beside USE(E2,,?Number2:E2): ?E2', window([E('E2'), E('E2,,?Number2:E2', 16)]), '?E2', 'builds'],
    ['USE(E2) beside USE(E2,,?Number2:E2): ?Number2:E2', window([E('E2'), E('E2,,?Number2:E2', 16)]), '?Number2:E2', 'builds'],
    ['USE(E2,,?Number2:E2) before USE(E2): ?E2', window([E('E2,,?Number2:E2'), E('E2', 16)]), '?E2', 'builds'],

    // 3. A derived name equal to one written out in the same window.
    ['USE(Mark) beside USE(?Mark), not referenced', window([E('Mark'), "BUTTON('M'),AT(4,16,40,12),USE(?Mark)"]), null, 'builds'],
    ['USE(Mark) beside USE(?Mark): ?Mark', window([E('Mark'), "BUTTON('M'),AT(4,16,40,12),USE(?Mark)"]), '?Mark', 'builds'],
    ['USE(?Mark) before USE(Mark): ?Mark', window(["BUTTON('M'),AT(4,16,40,12),USE(?Mark)", E('Mark')]), '?Mark', 'builds'],

    ['USE(?Mark) written twice: ?Mark', window(["BUTTON('M'),AT(4,16,40,12),USE(?Mark)", "BUTTON('N'),AT(50,16,40,12),USE(?Mark)"]), '?Mark', 'builds'],
    ['three controls with one USE variable', window([E('Twice'), E('Twice', 16), E('Twice', 28)]), '?Twice', 'builds'],

    // 4. A subscript that is not a constant.
    ['variable subscript, not referenced', window([E('Totals[Idx]')]), null, 'fails'],
    ['variable subscript: ?Totals_Idx', window([E('Totals[Idx]')]), '?Totals_Idx', 'fails'],
    ['variable subscript: ?Totals', window([E('Totals[Idx]')]), '?Totals', 'fails'],

    // 5. Constant subscripts outside the array (Totals is DIM(3)): the compiler takes them.
    ['subscript 0, not referenced', window([E('Totals[0]')]), null, 'builds'],
    ['subscript 0: ?Totals_0', window([E('Totals[0]')]), '?Totals_0', 'builds'],
    ['subscript past the dimension: ?Totals_9', window([E('Totals[9]')]), '?Totals_9', 'builds'],

    // 6. A USE() whose parentheses span lines, and a reference in another case.
    ['USE( split over two lines', window(['ENTRY(@n9),AT(4,4,60,10),USE(Order, |', '    100)']), '?Order', 'builds'],
    ['USE( split before the variable', window(['ENTRY(@n9),AT(4,4,60,10),USE( |', '    Order)']), '?Order', 'builds'],
    ['USE( split, a comment after the |', window(['ENTRY(@n9),AT(4,4,60,10),USE(Order, | ! the field number', '    100)']), '?Order', 'builds'],
    ['a reference in another case', window([E('ORDER')]), '?order', 'builds'],
];

const CWPROJ = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">',
    '  <PropertyGroup>',
    '    <ProjectGuid>{5C1D7E3B-2A4F-4B6E-8F71-3D9C0A2B4E55}</ProjectGuid>',
    "    <Configuration Condition=\" '$(Configuration)' == '' \">Debug</Configuration>",
    "    <Platform Condition=\" '$(Platform)' == '' \">Win32</Platform>",
    '    <OutputType>Exe</OutputType>',
    '    <AssemblyName>probe</AssemblyName>',
    '    <OutputName>probe</OutputName>',
    '  </PropertyGroup>',
    '  <ItemGroup>',
    '    <Compile Include="case.clw"/>',
    '  </ItemGroup>',
    '  <Import Project="$(ClarionBinPath)\\SoftVelocity.Build.Clarion.targets"/>',
    '</Project>',
    '',
].join('\r\n');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'field-equate-'));
let seq = 0;
/** One directory per case: a reused project hands back stale objects. */
function build(structure, probe) {
    const dir = path.join(work, String(++seq));
    fs.mkdirSync(dir);
    const source = ['  PROGRAM', '  MAP', '  END', ...DATA, ...structure, '  CODE', ...(probe ? [`  Fld = ${probe}`] : [])];
    fs.writeFileSync(path.join(dir, 'case.clw'), source.join('\r\n') + '\r\n'); // CRLF: the compiler needs it
    fs.writeFileSync(path.join(dir, 'case.cwproj'), CWPROJ);
    const p = spawnSync(MSBUILD, ['case.cwproj', '/t:build', '/p:Configuration=Debug', '/p:Platform=Win32',
        `/p:ClarionBinPath=${path.join(CLARION, 'bin')}`, '/p:clarion_Sections=Debug', '/nologo', '/v:minimal'], { cwd: dir, encoding: 'utf8' });
    const out = (p.stdout ?? '') + (p.stderr ?? '');
    const messages = kind => [...out.matchAll(new RegExp(`case\\.clw\\((\\d+),(\\d+)\\)\\s*:\\s*${kind}\\s*:\\s*(.*?)(?:\\s+\\[[^\\]]*\\])?\\s*$`, 'gm'))]
        .map(m => `${source[Number(m[1]) - 1].trim()} -> ${m[3].trim()}`);
    const errors = [...new Set(messages('error'))];
    const warnings = [...new Set(messages('warning'))];
    return { ok: p.status === 0, errors: p.status === 0 || errors.length ? errors : [`exit ${p.status}: ${out.trim().split(/\r?\n/).pop()}`], warnings };
}

const only = arg('only')?.split(',');
const cases = CASES.filter(c => !only || only.some(o => c[0].includes(o)));
const rows = [];
let mismatches = 0;
for (const [name, structure, probe, expect] of cases) {
    const r = build(structure, probe);
    const got = r.ok ? 'builds' : 'fails';
    const mismatch = got !== expect;
    if (mismatch) mismatches++;
    console.log(`${mismatch ? 'MISMATCH ' : ''}${got.padEnd(6)} ${name}${r.errors.length ? '  [' + r.errors.join(' ; ') + ']' : ''}${r.warnings.length ? '  (warning: ' + r.warnings.join(' ; ') + ')' : ''}`);
    rows.push(`| ${name} | ${probe ? '`' + probe + '`' : 'none'} | ${got}${r.warnings.length ? ' (warning)' : ''} | ${[...r.errors, ...r.warnings.map(w => 'warning: ' + w)].map(e => '`' + e + '`').join('<br>')} |`);
}

if (!only) {
    const version = /Clarion(\d+)/i.exec(path.basename(CLARION))?.[1] ?? path.basename(CLARION);
    const md = [
        `# Field equates from USE(variable) - compiler results (Clarion ${version})`,
        '',
        `Generated by \`run.js\` on ${new Date().toISOString().slice(0, 10)}. Each case declares the structure named and reads one equate in code; "builds" means the compiler knows that equate.`,
        '',
        '| Case | Equate read | Result | Compiler message |',
        '|---|---|---|---|',
        ...rows,
        '',
    ].join('\n');
    const outFile = path.join(__dirname, `results-${version}.md`);
    fs.writeFileSync(outFile, md);
    console.log(`wrote ${outFile}`);
}
fs.rmSync(work, { recursive: true, force: true });
process.exit(mismatches ? 1 : 0);
