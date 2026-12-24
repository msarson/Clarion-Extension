import * as assert from 'assert';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LspProcess, toUri } from './support/lspProcess';

/**
 * #1026 - a file the client opens under a short 8.3 path (C:\Users\RUNNER~1\...) is, for the
 * server, the file of its long path: what is unsaved in it counts, and nothing in it is lost or
 * listed twice. The client is answered in its own spelling. The names are translated where
 * messages enter and leave the server, so these tests drive the compiled server over the wire.
 */
const SOURCES: Record<string, string[]> = {
    'app.clw': [
        '  PROGRAM',                                // 0
        "  INCLUDE('log.inc'),ONCE",                // 1
        '  MAP',                                    // 2
        "    MODULE('caller.clw')",                 // 3
        'CallLogs PROCEDURE()',                     // 4
        '    END',                                  // 5
        '  END',                                    // 6
        'Lg   LogType',                             // 7
        '  CODE',                                   // 8
        '  CallLogs()',                             // 9
    ],
    'log.inc': [
        "LogType   CLASS,TYPE,MODULE('log.clw'),LINK('log.clw')", // 0
        'Log         PROCEDURE(LONG a)',            // 1
        'Log         PROCEDURE(*STRING s)',         // 2
        '          END',                            // 3
    ],
    'log.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'LogType.Log  PROCEDURE(LONG a)',           // 3
        '  CODE',                                   // 4
        'LogType.Log  PROCEDURE(*STRING s)',        // 5
        '  CODE',                                   // 6
    ],
    'caller.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'CallLogs  PROCEDURE()',                    // 3
        'L  LONG',                                  // 4
        'S  STRING(20)',                            // 5
        '  CODE',                                   // 6
        '  Lg.Log(L)',                              // 7
        '  Lg.Log(S)',                              // 8
        'Orphan  PROCEDURE()',                      // 9  no prototype: a diagnostic with a fix in app.clw
        '  CODE',                                   // 10
    ],
};
/** What the editor holds of log.inc: a line more at the top, and a comment on Log(LONG). Not saved. */
const EDITED_INC = ['! unsaved', ...SOURCES['log.inc']].map(l => l.endsWith('(LONG a)') ? `${l} ! as edited` : l);
const GUID = '{5A5A5A5A-0000-4000-8000-000000001026}';
const LONG_NAME = 'A Long Solution Folder';

/** The short 8.3 form of existing `p`, or undefined where the volume gives it none. */
function shortPathOf(p: string): string | undefined {
    if (process.platform !== 'win32') return undefined;
    try {
        const out = execSync(`for %I in ("${p}") do @echo %~sI`, { encoding: 'utf8' }).trim();
        return out.includes('~') ? out : undefined;
    } catch { return undefined; }
}
/** As VS Code writes it: `c%3A`, and every segment percent-encoded. */
const clientUri = (p: string) => toUri(p).split('/').map((s, i) => i < 4 ? s : encodeURIComponent(s)).join('/');

/** The spellings VS Code reads as one file: letter case and percent-encoding do not count, an 8.3 name does. */
const fileKey = (uri: string) => decodeURIComponent(uri).toLowerCase();

/** A server with the sources in a new folder of its own, the solution and documents under `solution` and `docs`. */
class Session {
    readonly server = new LspProcess();
    readonly long: string;
    readonly short: string | undefined;
    private readonly parent: string;
    private solved = false;

    constructor() {
        this.parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'edge1026-')));
        this.long = path.join(this.parent, LONG_NAME);
        fs.mkdirSync(this.long);
        for (const [name, lines] of Object.entries(SOURCES)) this.write(name, lines);
        this.write('App.cwproj', [
            '<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">',
            `  <PropertyGroup><ProjectGuid>${GUID}</ProjectGuid><OutputType>Exe</OutputType><AssemblyName>App</AssemblyName></PropertyGroup>`,
            '  <ItemGroup>', ...['app.clw', 'caller.clw', 'log.clw'].map(f => `    <Compile Include="${f}" />`), '  </ItemGroup>', '</Project>',
        ]);
        this.write('App.sln', [
            'Microsoft Visual Studio Solution File, Format Version 12.00',
            `Project("{12B76EC0-1D7B-4FA7-A7D0-C524288B48A1}") = "App", "App.cwproj", "${GUID}"`, 'EndProject',
        ]);
        this.write('Clarion120.red', ['[Common]', '*.* = .']);
        this.short = shortPathOf(this.long);
    }
    private write(name: string, lines: string[]) { fs.writeFileSync(path.join(this.long, name), lines.join('\r\n') + '\r\n'); }

    async start(solution?: string): Promise<void> {
        const dir = solution ?? this.long;
        await this.server.request('initialize', {
            processId: process.pid, rootUri: clientUri(dir), workspaceFolders: [{ uri: clientUri(dir), name: 'edge' }],
            capabilities: { textDocument: { hover: { contentFormat: ['markdown'] } }, workspace: { configuration: true } },
        });
        this.server.notify('initialized', {});
        if (!solution) return;
        const built = this.server.waitFor('clarion/graphStatus', p => p.status === 'built');
        this.server.notify('clarion/updatePaths', {
            solutionFilePath: path.join(solution, 'App.sln'), redirectionFile: 'Clarion120.red', clarionVersion: 'Clarion 12',
            configuration: 'Debug', macros: {}, redirectionPaths: [solution], libsrcPaths: [], projectPaths: [solution],
            defaultLookupExtensions: ['.clw', '.inc', '.equ', '.int'],
        });
        await built;
        this.solved = true;
    }
    async open(uri: string, lines: string[], version = 1): Promise<void> {
        this.server.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'clarion', version, text: lines.join('\r\n') } });
        await this.server.waitFor('clarion/diagnosticsStatus', p => p.uri === uri && p.version === version
            && p.state === (this.solved ? 'complete' : 'deferred'));
    }
    async ask(method: string, params: unknown): Promise<any> {
        const answer = await this.server.request(method, params);
        assert.ok(!answer.error, `${method}: ${JSON.stringify(answer.error)}`);
        return answer.result;
    }
    async stop(): Promise<void> {
        await this.server.stop();
        fs.rmSync(this.parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
}

// Without a solution the server finds less, under any path: those steps are left out there.
const SETUPS: Array<{ title: string; solution?: 'long' | 'short'; docs: 'long' | 'short' }> = [
    { title: 'control: all under the long path', solution: 'long', docs: 'long' },
    { title: 'documents under it, the solution under the long path', solution: 'long', docs: 'short' },
    { title: 'documents and solution under it', solution: 'short', docs: 'short' },
    { title: 'the solution under it, documents under the long path', solution: 'short', docs: 'long' },
    { title: 'control: no solution, documents under the long path', docs: 'long' },
    { title: 'documents under it, no solution', docs: 'short' },
];

for (const setupCase of SETUPS) {
    suite(`An 8.3 path over the wire: ${setupCase.title} (#1026)`, function () {
        this.timeout(120000);
        let s: Session;
        let dir: string;
        const uri = (name: string) => clientUri(path.join(dir, name));
        /** `file:line` of a location in an open file; any other spelling of the file shows in full. */
        const at = (u: string, line: number) => {
            const name = Object.keys(SOURCES).find(n => fileKey(u) === fileKey(uri(n)));
            return `${name ?? u}:${line}`;
        };
        const locs = (found: any): string[] => (Array.isArray(found) ? found : found ? [found] : [])
            .map((l: any) => at(l.uri ?? l.targetUri, (l.range ?? l.targetSelectionRange).start.line)).sort();
        const spot = (name: string, line: number, character: number) => ({ textDocument: { uri: uri(name) }, position: { line, character } });
        /** Every file named anywhere in the answer is named as the client opened it. */
        const inClientSpelling = (answer: unknown) => {
            const named = JSON.stringify(answer).match(/file:\/\/\/[^"#)]+?\.(?:clw|inc)/gi) ?? [];
            const known = Object.keys(SOURCES).map(n => fileKey(uri(n)));
            assert.deepStrictEqual(named.filter(n => !known.includes(fileKey(n))), []);
            return named.length;
        };

        suiteSetup(async function () {
            s = new Session();
            if (!s.short) {
                console.log('      skipped: the volume of the temp folder creates no 8.3 short names');
                this.skip();
            }
            await s.start(setupCase.solution && s[setupCase.solution]);
            dir = s[setupCase.docs]!;
            for (const [name, lines] of Object.entries(SOURCES)) await s.open(uri(name), name === 'log.inc' ? EDITED_INC : lines);
        });
        suiteTeardown(async () => { await s?.stop(); });

        test('hover on a method of an edited include shows the unsaved line and links to it', async () => {
            const card = (await s.ask('textDocument/hover', spot('caller.clw', 7, 6))).contents.value as string;
            assert.ok(card.includes('PROCEDURE(LONG a) ! as edited'), card);
            assert.ok(/log\.inc#L3\)/.test(card), card);
            inClientSpelling(card);
        });

        test('Go to Definition lands on the line the editor has', async () => {
            assert.deepStrictEqual(locs(await s.ask('textDocument/definition', spot('caller.clw', 7, 6))), ['log.inc:2']);
            if (setupCase.solution) assert.deepStrictEqual(locs(await s.ask('textDocument/definition', spot('caller.clw', 8, 6))), ['log.inc:3']);
        });

        test('references and rename of each overload', async () => {
            const LONG_SITES = ['caller.clw:7', 'log.clw:3', 'log.inc:2'];
            const STRING_SITES = ['caller.clw:8', 'log.clw:5', 'log.inc:3'];
            for (const [name, line, character, expected] of [
                ['caller.clw', 7, 6, LONG_SITES], ['caller.clw', 8, 6, STRING_SITES],
                ['log.inc', 2, 1, LONG_SITES], ['log.inc', 3, 1, STRING_SITES],
                ['log.clw', 3, 9, LONG_SITES], ['log.clw', 5, 9, STRING_SITES],
            ] as Array<[string, number, number, string[]]>) {
                if (!setupCase.solution && name !== 'caller.clw') continue;
                const refs = await s.ask('textDocument/references', { ...spot(name, line, character), context: { includeDeclaration: true } });
                assert.deepStrictEqual(locs(refs), expected, `references from ${name}:${line}`);
                const edit = await s.ask('textDocument/rename', { ...spot(name, line, character), newName: 'Renamed' });
                const edits = edit.documentChanges.flatMap((d: any) => d.edits.map((e: any) => at(d.textDocument.uri, e.range.start.line)));
                assert.deepStrictEqual(edits.sort(), expected, `rename from ${name}:${line}`);
            }
        });

        test('the call hierarchy names the open documents', async () => {
            const items = await s.ask('textDocument/prepareCallHierarchy', spot('caller.clw', 3, 2));
            assert.ok(items?.length, 'an item for CallLogs');
            const incoming = await s.ask('callHierarchy/incomingCalls', { item: items[0] });
            assert.deepStrictEqual(incoming.map((c: any) => at(c.from.uri, c.fromRanges[0].start.line)), ['app.clw:9']);
            inClientSpelling([items, incoming]);
        });

        if (setupCase.solution) test('a quick fix edits the open document its diagnostic names', async () => {
            const published = s.server.notifications.filter(n => n.method === 'textDocument/publishDiagnostics' && n.params.uri === uri('caller.clw'));
            const orphan = published.pop()?.params.diagnostics.find((d: any) => d.code === 'missing-map-declaration');
            assert.ok(orphan, 'Orphan has no prototype');
            inClientSpelling(orphan);
            const actions = await s.ask('textDocument/codeAction', {
                textDocument: { uri: uri('caller.clw') }, range: orphan.range, context: { diagnostics: [orphan] },
            });
            const fix = actions.find((a: any) => /Orphan/.test(a.title));
            assert.deepStrictEqual(Object.keys(fix.edit.changes).map(fileKey), [fileKey(uri('app.clw'))]);
        });

        test('the reference count of a code lens lists the open documents', async () => {
            const lenses = await s.ask('textDocument/codeLens', { textDocument: { uri: uri('log.inc') } });
            const lens = lenses.find((l: any) => l.range.start.line === 1); // LogType
            assert.ok(lens, JSON.stringify(lenses));
            let resolved: any;
            for (let i = 0; i < 40; i++) { // answered from an estimate until the count is made
                resolved = await s.ask('codeLens/resolve', JSON.parse(JSON.stringify(lens)));
                if (locs(resolved.command?.arguments?.find((a: unknown) => Array.isArray(a))).length) break;
                await new Promise(r => setTimeout(r, 250));
            }
            const listed = locs(resolved.command.arguments.find((a: unknown) => Array.isArray(a)));
            assert.ok((listed.includes('app.clw:7') || !setupCase.solution) && listed.includes('log.clw:3'), JSON.stringify(resolved.command));
            inClientSpelling(resolved);
        });

        test('document links and workspace symbols name the open documents', async () => {
            const links = await s.ask('textDocument/documentLink', { textDocument: { uri: uri('app.clw') } });
            assert.ok(links.some((l: any) => fileKey(l.target) === fileKey(uri('log.inc'))), JSON.stringify(links));
            inClientSpelling([links, await s.ask('workspace/symbol', { query: 'CallLogs' })]);
        });

        test('nothing the server sent on its own names a document otherwise', () => {
            const sent = s.server.notifications.filter(n => n.method !== 'window/logMessage');
            assert.ok(inClientSpelling(sent) > 0);
        });

        if (setupCase.solution) test('the solution is named as it was announced', async () => {
            const announced = s[setupCase.solution!]!;
            const ready = s.server.notifications.find(n => n.method === 'clarion/solutionReady')!;
            assert.strictEqual(ready.params.solutionFilePath, path.join(announced, 'App.sln'));
            const tree = await s.ask('clarion/getSolutionTree', undefined);
            assert.strictEqual(path.normalize(tree.projects[0].path + path.sep), path.normalize(announced + path.sep));
            const found = await s.ask('clarion/findFile', { filename: 'log.inc', sourceUri: uri('app.clw') });
            assert.strictEqual(path.normalize(found.path), path.join(announced, 'log.inc'));
        });

        test('a pass the close cuts short is reported under the name the document had', async () => {
            const late = uri('late.clw');
            fs.writeFileSync(path.join(s.long, 'late.clw'), '');
            const text = ["  MEMBER('app.clw')", '  MAP', '  END', ...Array.from({ length: 4000 }, (_, i) => `P${i} PROCEDURE()\r\n  CODE\r\n  RETURN`)].join('\r\n');
            s.server.notify('textDocument/didOpen', { textDocument: { uri: late, languageId: 'clarion', version: 1, text } });
            s.server.notify('textDocument/didClose', { textDocument: { uri: late } });
            const cut = await s.server.waitFor('clarion/diagnosticsStatus', p => p.state === 'superseded' && /late/.test(p.uri));
            assert.strictEqual(cut.uri, late);
        });

        test('closed, the file is read as saved; opened again, as edited', async () => {
            const definition = async () => locs(await s.ask('textDocument/definition', spot('caller.clw', 7, 6)));
            s.server.notify('textDocument/didClose', { textDocument: { uri: uri('log.inc') } });
            const closed = await s.ask('textDocument/definition', spot('caller.clw', 7, 6));
            assert.deepStrictEqual((Array.isArray(closed) ? closed : [closed]).map((l: any) => l.range.start.line), [1]);
            s.server.notifications.length = 0;
            await s.open(uri('log.inc'), ['! one more', ...EDITED_INC], 7);
            assert.deepStrictEqual(await definition(), ['log.inc:3']);
        });
    });
}

suite('An 8.3 path over the wire: one file open under both spellings (#1026)', function () {
    this.timeout(120000);
    for (const first of ['short', 'long'] as const) {
        test(`${first} one first: each document keeps its own text and name`, async function () {
            const s = new Session();
            try {
                if (!s.short) {
                    console.log('      skipped: the volume of the temp folder creates no 8.3 short names');
                    this.skip();
                }
                await s.start(s.long);
                const uris = { short: clientUri(path.join(s.short!, 'log.clw')), long: clientUri(path.join(s.long, 'log.clw')) };
                const second = first === 'short' ? 'long' : 'short';
                await s.open(uris[first], SOURCES['log.clw']);
                await s.open(uris[second], ['Other PROCEDURE()', '  CODE']);
                const names = async (which: 'short' | 'long') =>
                    JSON.stringify(await s.ask('textDocument/documentSymbol', { textDocument: { uri: uris[which] } }));
                assert.ok((await names(first)).includes('LogType'));
                assert.ok(!(await names(second)).includes('LogType') && (await names(second)).includes('Other'));
                s.server.notify('textDocument/didClose', { textDocument: { uri: uris[first] } });
                assert.ok((await names(second)).includes('Other'));
                s.server.notifications.length = 0;
                await s.open(uris[first], SOURCES['log.clw'], 3);
                assert.ok((await names(first)).includes('LogType'));
            } finally { await s.stop(); }
        });
    }
});
