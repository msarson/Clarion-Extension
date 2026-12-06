#!/usr/bin/env node
// #909 — times the project contents index (the procedures and Class.Method bodies each
// project implements) on a real solution, in-process: no language server, no tokenizer.
//
// The solution is the private test corpus (scripts/corpus-config.js; see CLAUDE.local.md).
// Projects are printed as numbers; nothing this prints by default names one. Never paste
// the per-project table, a file count or the output of --names / --inspect into an issue,
// a commit or a PR: report timings only.
//
// Usage (run `npm run compile` first):
//   node scripts/perf/project-contents.js              # the three passes below
//   node scripts/perf/project-contents.js --sln=...    # another solution
//   node scripts/perf/project-contents.js --names      # label projects by name (local reading only)
//   node scripts/perf/project-contents.js --inspect    # what was found: extensions, largest classes (local only)
//
// Passes, each over every project in turn, each ask timed on its own:
//   cold    no index cache: every file is read and scanned
//   warm    a new session over the cache the cold pass wrote: one stat per file
//   memory  the same session asked again: no I/O
// "Cold" is the index's cache, not the operating system's: the first run after a restart
// also pays the disk reads, so run it twice and say which you are quoting.
// The cache used is this script's own folder, not the one the extension writes.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');

const REPO = path.resolve(__dirname, '..', '..');
const corpus = require('../corpus-config');
const arg = name => { const a = process.argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : undefined; };
const flag = name => process.argv.includes(`--${name}`);
const SLN = arg('sln') ?? corpus.required('solution');
const CLARION_ROOT = corpus.optional('clarionRoot');
const CACHE_DIR = path.join(os.tmpdir(), 'clarion-extension-projectcontents-bench');

function server(rel) {
    const p = path.join(REPO, 'out', 'server', 'src', rel + '.js');
    if (!fs.existsSync(p)) { console.error(`Server build missing: ${p} - run \`npm run compile\` first.`); process.exit(2); }
    return require(p);
}

const log = console.log;
console.log = console.info = console.warn = console.debug = () => {};

const ms = n => `${n.toFixed(1)}ms`;

(async () => {
    const { serverSettings } = server('serverSettings');
    const { applyResolutionEnvironment } = server('solution/ResolutionEnvironment');
    const { SolutionManager } = server('solution/solutionManager');
    const { ProjectContentsIndex } = server('utils/ProjectContentsIndex');

    // The settings clarion/updatePaths carries, as scripts/perf/lsp-driver.js sends them.
    if (CLARION_ROOT) {
        applyResolutionEnvironment({
            redirectionPaths: [path.join(CLARION_ROOT, 'bin')],
            clarionVersion: corpus.optional('clarionVersion') ?? '',
            redirectionFile: arg('red') ?? 'Clarion100.red',
            macros: { root: CLARION_ROOT, reddir: path.join(CLARION_ROOT, 'bin') },
            libsrcPaths: [path.join(CLARION_ROOT, 'libsrc', 'win'), path.join(CLARION_ROOT, 'Accessory', 'libsrc', 'win')],
        });
    }
    serverSettings.projectPaths = [path.dirname(SLN)];
    serverSettings.solutionFilePath = SLN;
    serverSettings.configuration = 'Debug';

    const loadStart = performance.now();
    const projects = (await SolutionManager.create(SLN)).solution.projects;
    log(`solution loaded: ${projects.length} projects in ${ms(performance.now() - loadStart)}`);

    const label = (p, i) => flag('names') ? p.name : `P${String(i + 1).padStart(2, '0')}`;
    const loopDelay = monitorEventLoopDelay({ resolution: 1 });

    /** One pass: every project in turn through `index`, each ask timed with its longest event-loop block. */
    async function pass(index) {
        const rows = [];
        for (let i = 0; i < projects.length; i++) {
            const p = projects[i];
            loopDelay.reset();
            loopDelay.enable();
            const start = performance.now();
            const contents = await index.getProjectContents(path.join(p.path, p.filename));
            const elapsed = performance.now() - start;
            loopDelay.disable();
            const stats = index.lastBuildStats ?? { files: 0, scanned: 0, reusedFromDisk: 0 };
            rows.push({
                label: label(p, i), ms: elapsed, blocked: loopDelay.max / 1e6,
                files: p.sourceFiles.length, scanned: stats.scanned, reused: stats.reusedFromDisk,
                procedures: contents ? contents.procedures.length : 0,
                classes: contents ? contents.classes.length : 0,
                methods: contents ? contents.classes.reduce((n, c) => n + c.methods.length, 0) : 0,
                contents,
            });
            index.lastBuildStats = null;
        }
        return rows;
    }

    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    let index = new ProjectContentsIndex(CACHE_DIR);
    const cold = await pass(index);
    index = new ProjectContentsIndex(CACHE_DIR);
    const warm = await pass(index);
    const memory = await pass(index);
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });

    // Small and large by source-file count: the largest project, and the one a quarter of the
    // way up the projects that implement anything.
    const order = cold.map((r, i) => i).filter(i => cold[i].procedures + cold[i].methods > 0).sort((a, b) => cold[a].files - cold[b].files);
    const small = order[Math.floor(order.length / 4)];
    const large = order[order.length - 1];
    const total = rows => rows.reduce((n, r) => n + r.ms, 0);
    const worst = rows => Math.max(...rows.map(r => r.blocked));

    log('\nproject  files scanned  procs classes methods |     cold  blocked |     warm  blocked |   memory');
    cold.forEach((c, i) => {
        log(`${c.label.padEnd(8).slice(0, 24)} ${String(c.files).padStart(5)} ${String(c.scanned).padStart(7)} ${String(c.procedures).padStart(6)} ${String(c.classes).padStart(7)} ${String(c.methods).padStart(7)} | ${ms(c.ms).padStart(8)} ${ms(c.blocked).padStart(8)} | ${ms(warm[i].ms).padStart(8)} ${ms(warm[i].blocked).padStart(8)} | ${ms(memory[i].ms).padStart(8)}${i === small ? '  <- small' : i === large ? '  <- large' : ''}`);
    });

    log('\n== timings (these lines carry no name or count and may be quoted) ==');
    for (const [name, i] of [['small project', small], ['large project', large]]) {
        if (i === undefined) continue;
        log(`${name}: cold ${ms(cold[i].ms)} (longest block ${ms(cold[i].blocked)}), warm ${ms(warm[i].ms)} (longest block ${ms(warm[i].blocked)}), in memory ${ms(memory[i].ms)}`);
    }
    log(`every project in turn: cold ${ms(total(cold))} (longest block ${ms(worst(cold))}), warm ${ms(total(warm))} (longest block ${ms(worst(warm))}), in memory ${ms(total(memory))}`);

    if (flag('inspect')) {
        const extensions = new Map();
        const implementing = new Map();
        const classSizes = new Map();
        const tally = { local: { classes: 0, methods: 0 }, notLocal: { classes: 0, methods: 0 } };
        for (const row of cold) {
            if (!row.contents) continue;
            const entries = [...row.contents.procedures, ...row.contents.classes.flatMap(c => c.methods)];
            for (const e of entries) {
                const ext = path.extname(e.filePath).toLowerCase();
                implementing.set(ext, (implementing.get(ext) ?? 0) + 1);
            }
            for (const c of row.contents.classes) {
                const kind = c.localTo ? 'local' : 'notLocal';
                tally[kind].classes++;
                tally[kind].methods += c.methods.length;
                if (!c.localTo) classSizes.set(c.name.toLowerCase(), (classSizes.get(c.name.toLowerCase()) ?? 0) + c.methods.length);
            }
        }
        for (const p of projects) for (const f of p.sourceFiles) {
            const ext = path.extname(f.name).toLowerCase();
            extensions.set(ext, (extensions.get(ext) ?? 0) + 1);
        }
        log('\n== inspect (local reading only) ==');
        log('source files by extension: ' + [...extensions].map(([e, n]) => `${e || '(none)'} ${n}`).join(', '));
        log('entries by extension of the implementing file: ' + [...implementing].map(([e, n]) => `${e || '(none)'} ${n}`).join(', '));
        log(`classes local to a procedure: ${tally.local.classes} entries, ${tally.local.methods} methods; not local: ${tally.notLocal.classes} entries, ${tally.notLocal.methods} methods`);
        log('largest classes that are not local, by implemented methods, solution-wide: ' + [...classSizes].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([c, n]) => `${c} ${n}`).join(', '));
    }
})().catch(e => { console.error('FAILED: ' + (e && e.stack || e)); process.exit(1); });
