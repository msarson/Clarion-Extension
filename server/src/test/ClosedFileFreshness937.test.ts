import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';

/**
 * #937 — the closed-file cache looks at a file's date before it answers from an entry. One
 * lookup asks about the same file many times (every token of a file may ask for its
 * structure), so an entry whose dates were found to hold a moment ago is answered without
 * looking again. The moment is a bound: a file changed on disk with no watched-file event is
 * seen once it has passed. A watched-file event clears the entry and is seen at once.
 */
suite('The closed-file cache looks at a file\'s date once in a short while (#937)', () => {
    // The module object itself: the imported namespace is a read-only view of it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodeFs: any = require('fs');
    const statSync = fs.statSync;
    const realNow = Date.now;
    const cache = TokenCache.getInstance();
    /** Longer than the cache trusts a date it has looked at. */
    const A_WHILE = 60_000;
    let root: string;
    let now: number;
    let looks: string[];
    let stamp = Date.now() / 1000 + 600;

    const write = (name: string, lines: string[]) => {
        fs.writeFileSync(path.join(root, name), lines.join('\r\n'));
        stamp += 60;
        fs.utimesSync(path.join(root, name), stamp, stamp);
    };
    const uriOf = (name: string) => `file:///${path.join(root, name).replace(/\\/g, '/')}`;
    const labels = (name: string) => cache.getTokensForClosedFile(uriOf(name)).filter(t => t.start === 0 && /^[A-Za-z]/.test(t.value)).map(t => t.value);
    const counted = (): number => (cache.closedFileStats() as unknown as { stats: number }).stats;

    setup(() => {
        setServerInitialized(true);
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh937_'));
        write('shapes.inc', ['Square       CLASS,TYPE', 'Side           LONG', '             END']);
        write('other.inc', ['Circle       CLASS,TYPE', 'Radius         LONG', '             END']);
        cache.clearAllTokens();
        cache.resetClosedFileStats();
        now = realNow();
        Date.now = () => now;
        looks = [];
        nodeFs.statSync = function (file: unknown, ...rest: unknown[]) {
            if (typeof file === 'string' && path.normalize(file).toLowerCase().startsWith(root.toLowerCase())) looks.push(path.basename(file).toLowerCase());
            return (statSync as any).call(nodeFs, file, ...rest);
        };
    });
    teardown(() => {
        nodeFs.statSync = statSync;
        Date.now = realNow;
        cache.clearAllTokens();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    test('many asks in a short while look at the date once', () => {
        const document = cache.closedFileDocumentFor(uriOf('shapes.inc'))!;
        const tokens = cache.getTokens(document);
        for (let i = 0; i < 50; i++) {
            now += 1;
            assert.strictEqual(cache.getTokens(document), tokens);
            cache.getStructure(document);
            assert.strictEqual(cache.closedFileDocumentFor(uriOf('shapes.inc')), document);
            assert.strictEqual(cache.getTokensForClosedFile(uriOf('shapes.inc')), tokens);
            assert.strictEqual(cache.getTokensForNameSearch(uriOf('shapes.inc'), 'Square').tokens, tokens);
            cache.diskText(path.join(root, 'shapes.inc'));
        }
        assert.deepStrictEqual(looks, ['shapes.inc']);
        assert.strictEqual(counted(), 1);
    });

    test('after a while the date is looked at again, once, and an unchanged file keeps its tokens', () => {
        const document = cache.closedFileDocumentFor(uriOf('shapes.inc'))!;
        const tokens = cache.getTokens(document);
        now += A_WHILE;
        looks.length = 0;
        assert.strictEqual(cache.getTokens(document), tokens);
        cache.getStructure(document);
        assert.strictEqual(cache.getTokens(document), tokens);
        assert.deepStrictEqual(looks, ['shapes.inc']);
    });

    test('a file changed on disk with no event is seen once the while has passed', () => {
        assert.deepStrictEqual(labels('shapes.inc'), ['Square', 'Side']);
        write('shapes.inc', ['Oblong       CLASS,TYPE', 'Side           LONG', '             END']);
        now += A_WHILE;
        looks.length = 0;
        assert.deepStrictEqual(labels('shapes.inc'), ['Oblong', 'Side']);
        assert.deepStrictEqual(looks, ['shapes.inc']);
        assert.strictEqual(cache.diskText(path.join(root, 'shapes.inc')).startsWith('Oblong'), true);
    });

    test('a watched-file event is seen at once', () => {
        const document = cache.closedFileDocumentFor(uriOf('shapes.inc'))!;
        assert.ok(cache.getTokens(document).some(t => t.value === 'Square'));
        write('shapes.inc', ['Oblong       CLASS,TYPE', 'Side           LONG', '             END']);
        cache.clearTokens(uriOf('shapes.inc'));
        assert.deepStrictEqual(labels('shapes.inc'), ['Oblong', 'Side']);
        assert.ok(cache.getTokens(document).some(t => t.value === 'Oblong'), 'a document handed out before the event reads the new file');
        assert.ok(cache.closedFileDocumentFor(uriOf('shapes.inc'))!.getText().startsWith('Oblong'));
        assert.ok(cache.diskText(path.join(root, 'shapes.inc')).startsWith('Oblong'));
    });

    test('one file looked at does not vouch for another', () => {
        cache.closedFileDocumentFor(uriOf('shapes.inc'));
        looks.length = 0;
        cache.closedFileDocumentFor(uriOf('other.inc'));
        assert.deepStrictEqual(looks, ['other.inc']);
    });

    test('a file the editor has open is never looked at', () => {
        const buffer = 'Square       CLASS,TYPE\r\nEdge           LONG\r\n             END';
        const open = cache.getTokens(TextDocument.create(uriOf('shapes.inc'), 'clarion', 2, buffer));
        looks.length = 0;
        for (let i = 0; i < 3; i++) {
            now += A_WHILE;
            const document = cache.closedFileDocumentFor(uriOf('shapes.inc'))!;
            assert.strictEqual(document.getText(), buffer);
            assert.strictEqual(cache.getTokens(document), open);
            cache.getStructure(document);
            assert.strictEqual(cache.getTokensForClosedFile(uriOf('shapes.inc'), true), open);
            assert.strictEqual(cache.getTokensForNameSearch(uriOf('shapes.inc'), 'Square').tokens, open);
        }
        assert.deepStrictEqual(looks, []);
        assert.strictEqual(counted(), 0);
    });
});
