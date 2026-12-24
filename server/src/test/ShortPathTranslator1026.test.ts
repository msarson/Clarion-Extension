import * as assert from 'assert';
import { execSync, fork } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { longPath, ShortPathTranslator } from '../ShortPathWire';

/**
 * #1026 - the translation itself: what is renamed in a message and what is left alone. The
 * server as a whole is driven in ShortPathWire1026.test.ts.
 */
const didOpen = (uri: string, text = '') => ({ method: 'textDocument/didOpen', params: { textDocument: { uri, text } } });
/** An object that fails the test when anything looks inside it. */
const sealed = () => new Proxy({}, {
    get: (_t, name) => { throw new Error(`read ${String(name)}`); },
    ownKeys: () => { throw new Error('listed'); },
});
/** Runs `run` and gives how often it asked the disk about a path. */
function diskAsks(run: () => void): number {
    // The module object itself: an `import *` only holds getters onto it.
    const disk = require('fs');
    const native = disk.realpathSync.native;
    const names = ['readdirSync', 'existsSync', 'statSync'];
    const saved = names.map(n => disk[n]);
    let asks = 0;
    names.forEach((n, i) => { disk[n] = (...a: unknown[]) => { asks++; return saved[i](...a); }; });
    disk.realpathSync.native = (...a: unknown[]) => { asks++; return native(...a); };
    try { run(); } finally { names.forEach((n, i) => { disk[n] = saved[i]; }); disk.realpathSync.native = native; }
    return asks;
}

suite('Messages of a client that uses no 8.3 path (#1026)', () => {
    const ORDINARY = [
        'file:///c%3A/Work/My%20App/a.clw', 'file:///C:/Work/My App/b.clw', 'file://server/share/a.clw',
        'file://server/share/SHORTN~1/a.clw', 'file://///server/share/SHORTN~1/a.clw', 'untitled:a~1', 'file:///c%3A/100%/a.clw',
    ];
    test('pass as the object they are, not looked into and with nothing asked of the disk', () => {
        const wire = new ShortPathTranslator();
        assert.strictEqual(diskAsks(() => {
            for (const uri of ORDINARY) {
                const open = didOpen(uri);
                assert.strictEqual(wire.incoming(open), open);
            }
            const load = { method: 'clarion/updatePaths', params: {
                solutionFilePath: 'C:\\Work\\App.sln', projectPaths: ['\\\\server\\share\\SHORTN~1'], libsrcPaths: ['C:\\Clarion\\libsrc'], macros: { root: 'C:\\Clarion' },
            } };
            assert.strictEqual(wire.incoming(load), load);
            for (const message of [
                { method: 'textDocument/hover', id: 1, params: sealed() }, { method: 'textDocument/didChange', params: sealed() }, { id: 2, result: sealed() },
            ]) {
                assert.strictEqual(wire.incoming(message), message);
                assert.strictEqual(wire.outgoing(message), message);
            }
            wire.closed(ORDINARY[0]);
        }), 0);
    });

    test('a name that really holds a tilde is no short name', () => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'edge1026-')));
        try {
            fs.writeFileSync(path.join(root, 'my~notes.clw'), '');
            const wire = new ShortPathTranslator();
            const open = didOpen('file:///' + path.join(root, 'my~notes.clw').replace(/\\/g, '/'));
            assert.strictEqual(wire.incoming(open), open);
            const answer = { result: sealed() };
            assert.strictEqual(wire.outgoing(answer), answer);
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
});

suite('Messages of a client that uses an 8.3 path (#1026)', () => {
    let root: string;
    let shortRoot: string;
    let wire: ShortPathTranslator;
    /** `name` in the folder as VS Code writes the URI, and as the server's two styles do. */
    const vs = (dir: string, name: string) => 'file:///' + path.join(dir, name).replace(/\\/g, '/').split('/')
        .map((s, i) => i ? encodeURIComponent(s) : s.toLowerCase().replace(':', '%3A')).join('/');
    const plain = (dir: string, name: string) => 'file:///' + path.join(dir, name).replace(/\\/g, '/');
    const spaced = (dir: string, name: string) => plain(dir, name).replace(/^file:\/\/\/(.):/, (_m, d: string) => `file:///${d.toLowerCase()}%3A`);
    const result = (value: unknown) => (wire.outgoing({ id: 1, result: value }) as { result: any }).result;
    const param = (value: unknown) => (wire.incoming({ id: 1, method: 'x', params: value }) as { params: any }).params;

    setup(function () {
        // A folder of its own around the one with the short name: that name is then the first of its kind.
        const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'edge1026-')));
        root = path.join(parent, 'A Long (Test) Folder');
        fs.mkdirSync(root);
        for (const name of ['a.clw', 'a.clw2', 'b.inc']) fs.writeFileSync(path.join(root, name), '');
        shortRoot = '';
        try { shortRoot = execSync(`for %I in ("${root}") do @echo %~sI`, { encoding: 'utf8' }).trim(); } catch { /* not Windows */ }
        if (!/~[^\\]*$/.test(shortRoot)) {
            console.log('      skipped: the volume of the temp folder creates no 8.3 short names');
            this.skip();
        }
        wire = new ShortPathTranslator();
    });
    teardown(() => fs.rmSync(path.dirname(root), { recursive: true, force: true }));

    test('an opened document has its long name in the server and its own in every answer', () => {
        const client = vs(shortRoot, 'a.clw');
        const opened = wire.incoming(didOpen(client, client));
        assert.strictEqual(decodeURIComponent(opened.params.textDocument.uri).toLowerCase(), plain(root, 'a.clw').toLowerCase());
        assert.strictEqual(opened.params.textDocument.text, client, 'text is left alone, whatever it says');
        for (const spelled of [vs(root, 'a.clw'), plain(root, 'a.clw'), spaced(root, 'a.clw'), plain(root, 'a.clw').toLowerCase()]) {
            assert.strictEqual(result({ uri: spelled }).uri, client, spelled);
            assert.strictEqual(result(`[a.clw:3](${spelled}#L3) and "${spelled}"`), `[a.clw:3](${client}#L3) and "${client}"`);
        }
        assert.strictEqual(result({ key: `${plain(root, 'a.clw')}:3:4` }).key, `${client}:3:4`);
        const lens = { data: { uri: client }, command: { arguments: [client, [{ uri: client }]] } };
        assert.deepStrictEqual(param(lens), JSON.parse(JSON.stringify(lens).split(client).join(opened.params.textDocument.uri)));
    });

    test('a %7E is a tilde', () => {
        const client = vs(shortRoot, 'a.clw').replace(/~/g, '%7E');
        wire.incoming(didOpen(client));
        assert.strictEqual(result(vs(root, 'a.clw')), client);
    });

    test('another file, and the text of an edit, are left alone', () => {
        wire.incoming(didOpen(vs(shortRoot, 'a.clw')));
        const answer = [vs(root, 'a.clw2'), vs(root, 'b.inc'), plain(root, 'a.clw') + '/x', plain(root, 'a.clw copy.clw'), root,
            { newText: vs(root, 'a.clw') }];
        assert.strictEqual(result(answer), answer);
    });

    test('the edits of one file under two encodings become one entry', () => {
        const client = vs(shortRoot, 'a.clw');
        wire.incoming(didOpen(client));
        const answer = { changes: { [vs(root, 'a.clw')]: [1], [plain(root, 'a.clw')]: [2] } };
        assert.deepStrictEqual(result(answer), { changes: { [client]: [1, 2] } });
        assert.strictEqual(Object.keys(answer.changes).length, 2, 'the answer itself, which may be cached, is not changed');
    });

    test('a change goes to the long name with its text untouched', () => {
        const client = vs(shortRoot, 'a.clw');
        const server = wire.incoming(didOpen(client)).params.textDocument.uri;
        const changes = [{ text: client }];
        const change = wire.incoming({ method: 'textDocument/didChange', params: { textDocument: { uri: client, version: 2 }, contentChanges: changes } });
        assert.deepStrictEqual(change.params.textDocument, { uri: server, version: 2 });
        assert.strictEqual(change.params.contentChanges, changes);
    });

    test('some time after the close the names are forgotten, unless the file was opened again', async () => {
        wire = new ShortPathTranslator(20);
        const later = () => new Promise(r => setTimeout(r, 80));
        const client = vs(shortRoot, 'a.clw');
        const server = wire.incoming(didOpen(client)).params.textDocument.uri;
        const close = { method: 'textDocument/didClose', params: { textDocument: { uri: client } } };
        assert.strictEqual(wire.incoming(close).params.textDocument.uri, server);
        assert.strictEqual(result(server), client, 'the close is not handled yet');
        wire.incoming(didOpen(client));
        wire.closed(server);
        await later();
        assert.strictEqual(result(server), client, 'open again');
        wire.closed(server);
        assert.strictEqual(result(server), client, 'a pass that ends late still names the file as the client does');
        wire.incoming(didOpen(client));
        await later();
        assert.strictEqual(result(server), client, 'open again while the names lingered');
        wire.closed(server);
        await later();
        const answer = { result: sealed() };
        assert.strictEqual(wire.outgoing(answer), answer);
    });

    test('closed under one name and opened under the other, the file is one document', () => {
        const client = vs(shortRoot, 'a.clw');
        wire.closed(wire.incoming(didOpen(client)).params.textDocument.uri);
        const open = didOpen(vs(root, 'a.clw'));
        assert.strictEqual(wire.incoming(open), open);
        assert.strictEqual(result(plain(root, 'a.clw')), plain(root, 'a.clw'));
    });

    test('a file open under both names is two documents, each with its own', () => {
        const names = [vs(shortRoot, 'a.clw'), vs(root, 'a.clw')];
        for (const order of [names, [...names].reverse()]) {
            wire = new ShortPathTranslator();
            const servers = order.map(uri => wire.incoming(didOpen(uri)).params.textDocument.uri);
            assert.notStrictEqual(servers[0], servers[1]);
            order.forEach((uri, i) => {
                assert.strictEqual(result(servers[i]), uri);
                assert.strictEqual(param(uri), servers[i]);
            });
        }
    });

    test('a folder announced under a short path is long in the server and short for the client', () => {
        const load = wire.incoming({ method: 'clarion/updatePaths', params: { solutionFilePath: path.join(shortRoot, 'App.sln'), projectPaths: [shortRoot], macros: {} } });
        assert.deepStrictEqual(load.params, { solutionFilePath: path.join(root, 'App.sln'), projectPaths: [root], macros: {} });
        assert.strictEqual(result(path.join(root, 'App.sln')), path.join(shortRoot, 'App.sln'));
        assert.strictEqual(result(`Not in ${root}\\b.inc.`), `Not in ${shortRoot}\\b.inc.`);
        assert.strictEqual(result(root + ' 2\\b.inc'), root + ' 2\\b.inc', 'a folder with a longer name');
        assert.strictEqual(result(plain(root, 'b.inc')), vs(shortRoot, 'b.inc'));
        assert.strictEqual(decodeURIComponent(param(vs(shortRoot, 'b.inc'))).toLowerCase(), plain(root, 'b.inc').toLowerCase());
        // The client's own name for an open document wins over the folder's.
        wire.incoming(didOpen(vs(root, 'a.clw')));
        assert.strictEqual(result(plain(root, 'a.clw')), vs(root, 'a.clw'));
        assert.strictEqual(result(plain(root, 'b.inc')), vs(shortRoot, 'b.inc'));
        // The next solution is announced under its long path.
        wire.incoming({ method: 'clarion/updatePaths', params: { solutionFilePath: path.join(root, 'App.sln'), projectPaths: [root] } });
        const answer = { result: sealed() };
        assert.strictEqual(wire.outgoing(answer), answer);
    });

    test('a folder the client names both ways stays long in the answers', () => {
        const load = wire.incoming({ method: 'clarion/updatePaths', params: { solutionFilePath: path.join(root, 'App.sln'), projectPaths: [root], redirectionPaths: [shortRoot] } });
        assert.deepStrictEqual(load.params.redirectionPaths, [root]);
        assert.strictEqual(result(root), root);
    });

    test('a folder that is no part of the solution is long in the answers', () => {
        const sln = 'C:\\Work\\App';
        const load = wire.incoming({ method: 'clarion/updatePaths', params: { solutionFilePath: sln + '\\App.sln', projectPaths: [sln],
            redirectionPaths: [shortRoot], libsrcPaths: [shortRoot + '\\libsrc'], macros: { root: shortRoot } } });
        assert.deepStrictEqual([load.params.redirectionPaths, load.params.libsrcPaths, load.params.macros], [[root], [root + '\\libsrc'], { root }]);
        const answer = { result: sealed() };
        assert.strictEqual(wire.outgoing(answer), answer, 'passed as it is');
        assert.strictEqual(param(shortRoot), root);
    });

    test('a folder given short above a solution given long stays long in the answers', () => {
        const load = wire.incoming({ method: 'clarion/updatePaths', params: { solutionFilePath: path.join(root, 'App', 'App.sln'),
            projectPaths: [path.join(root, 'App'), shortRoot] } });
        assert.deepStrictEqual(load.params.projectPaths, [path.join(root, 'App'), root]);
        assert.strictEqual(result(load.params.solutionFilePath), path.join(root, 'App', 'App.sln'));
    });

    test('a message that cannot be translated passes as it is, and that is said once', () => {
        wire.incoming(didOpen(vs(shortRoot, 'a.clw')));
        const said: string[] = [];
        const write = process.stderr.write, log = console.error;
        process.stderr.write = ((s: string) => { said.push(String(s)); return true; }) as typeof process.stderr.write;
        console.error = () => { throw new Error('over stdio the console writes to the connection'); };
        try {
            for (const message of [{ id: 1, result: sealed() }, { id: 2, result: sealed() }]) assert.strictEqual(wire.outgoing(message), message);
            const request = { id: 3, method: 'x', params: sealed() };
            assert.strictEqual(wire.incoming(request), request);
        } finally { process.stderr.write = write; console.error = log; }
        assert.strictEqual(said.length, 1, said.join(''));
        assert.ok(said[0].includes('#1026'), said[0]);
    });

    test('a short name below a link is expanded and the link kept', () => {
        // A junction stands for a subst or mapped drive: the real path is elsewhere.
        const link = path.join(path.dirname(root), 'link');
        fs.symlinkSync(path.dirname(root), link, 'junction');
        assert.strictEqual(longPath(path.join(link, path.basename(shortRoot), 'a.clw')), path.join(link, path.basename(root), 'a.clw'));
    });

    test('a short name given to another folder stands for that one', () => {
        const moved = path.join(path.dirname(root), 'A Long (Test) Place');
        fs.rmSync(root, { recursive: true });
        fs.mkdirSync(moved);
        const now = execSync(`for %I in ("${moved}") do @echo %~sI`, { encoding: 'utf8' }).trim();
        assert.strictEqual(now, shortRoot);
        assert.strictEqual(longPath(shortRoot), moved);
    });

    test('over Node IPC, the transport of the extension', async function () {
        this.timeout(30000);
        const client = vs(shortRoot, 'a.clw');
        const child = fork(path.join(__dirname, '..', 'server.js'), ['--node-ipc'], { silent: true, execArgv: [] });
        try {
            const published = new Promise<string>(resolve => child.on('message', (m: any) => {
                if (m.id === 1) {
                    child.send({ jsonrpc: '2.0', method: 'initialized', params: {} });
                    child.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: client, languageId: 'clarion', version: 1, text: '  PROGRAM\r\n  CODE\r\n' } } });
                    child.send({ jsonrpc: '2.0', id: 2, method: 'textDocument/documentSymbol', params: { textDocument: { uri: client } } });
                } else if (m.method === 'clarion/diagnosticsStatus') resolve(m.params.uri);
                else if (m.method && m.id !== undefined) child.send({ jsonrpc: '2.0', id: m.id, result: null });
            }));
            child.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: process.pid, rootUri: null, capabilities: {} } });
            assert.strictEqual(await published, client);
        } finally {
            const gone = new Promise(resolve => child.once('exit', resolve));
            child.kill();
            await gone;
        }
    });
});
