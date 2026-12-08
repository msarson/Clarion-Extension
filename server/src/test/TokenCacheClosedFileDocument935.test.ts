/**
 * #935 - a document for a closed file is read through the closed-file cache.
 *
 * `getTokens` and `getStructure` put any document they are given in the open-document map,
 * the one `getAllCachedUris()` lists. A search that judges a closed file needs a document for
 * it (the lookups it calls take one and ask the cache themselves), so the file ended up
 * listed as open. A document made by `closedFileDocument` is remembered as a closed file's:
 * asked about it, the cache answers from the date-checked closed-file cache and registers
 * nothing. Once the file is open in the editor, the editor's text is what is answered.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { DocumentStructure } from '../DocumentStructure';

suite('TokenCache: a closed file\'s document is not registered as open (#935)', () => {
    const cache = TokenCache.getInstance();
    const TEXT = ['  MEMBER()', '  MAP', '  END', 'First PROCEDURE()', 'Count  LONG', '  CODE', '  Count = 1'].join('\r\n');
    let dir = '';
    let file = '';
    let uri = '';
    let savedMax = 0;

    setup(() => {
        cache.clearAllTokens();
        savedMax = TokenCache.closedFileCacheMax;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce935-'));
        file = path.join(dir, 'closed.clw');
        uri = 'file:///' + file.replace(/\\/g, '/');
        fs.writeFileSync(file, TEXT);
    });
    teardown(() => {
        TokenCache.closedFileCacheMax = savedMax;
        cache.clearAllTokens();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const closedFileDocument = (ofUri: string, text: string): TextDocument => cache.closedFileDocument(ofUri, text);

    /** Whether the closed-file entry of `uri` holds a structure (read from the private store). */
    const holdsStructure = (): boolean => {
        const store = (cache as unknown as { closedFileCache: Map<string, { structure?: unknown }> }).closedFileCache;
        return store.get(TokenCache.canonicalKey(uri))?.structure !== undefined;
    };

    test('its tokens are the closed-file cache\'s, and nothing is registered', () => {
        const doc = closedFileDocument(uri, TEXT);
        const tokens = cache.getTokens(doc);

        assert.ok(tokens.length > 0);
        assert.strictEqual(tokens, cache.getTokensForClosedFile(uri), 'one token list for the file');
        assert.deepStrictEqual(cache.getAllCachedUris(), []);
        assert.strictEqual(cache.getTokensByUri(uri), null);
        assert.strictEqual(cache.getDocumentText(uri), null);
        assert.strictEqual(cache.closedFileCacheSize, 1);
    });

    test('its structure is built over those tokens, and nothing is registered', () => {
        const doc = closedFileDocument(uri, TEXT);
        const structure = cache.getStructure(doc);
        const tokens = cache.getTokens(doc);

        const procedure = tokens.find(t => t.subType === TokenType.GlobalProcedure);
        assert.ok(procedure, 'the procedure is among the tokens');
        assert.strictEqual(structure.getTokensByLine(procedure!.line)?.includes(procedure!), true, 'the structure is of the same tokens');
        assert.strictEqual(cache.getStructure(doc), structure, 'and is built once');
        assert.deepStrictEqual(cache.getAllCachedUris(), []);
        assert.strictEqual(cache.getStructureByUri(uri), null);
    });

    /** Runs `work` and answers how many times a file was tokenized in it. */
    const tokenizations = (work: () => void): number => {
        const proto = ClarionTokenizer.prototype as unknown as { tokenize: (...args: unknown[]) => unknown };
        const original = proto.tokenize;
        let count = 0;
        proto.tokenize = function (this: unknown, ...args: unknown[]) {
            count++;
            return original.apply(this, args);
        };
        try { work(); } finally { proto.tokenize = original; }
        return count;
    };

    test('tokens then structure of one document tokenize the file once', () => {
        // The order of a lookup that takes the tokens first and hands the document on to a
        // callee that asks for the structure.
        const doc = closedFileDocument(uri, TEXT);
        let tokens: Token[] = [];
        let structure: DocumentStructure | undefined;
        const count = tokenizations(() => {
            tokens = cache.getTokens(doc);
            structure = cache.getStructure(doc);
        });

        assert.strictEqual(count, 1, 'the file is tokenized once');
        assert.strictEqual(cache.getTokens(doc), tokens, 'the token list is not replaced by asking for the structure');
        const procedure = tokens.find(t => t.subType === TokenType.GlobalProcedure);
        assert.ok(procedure, 'the procedure is among the tokens');
        assert.strictEqual(structure!.getTokensByLine(procedure!.line)?.includes(procedure!), true, 'the structure is of the same tokens');
        assert.deepStrictEqual(cache.getAllCachedUris(), []);
    });

    test('a structure is kept only for a file handed out as a document', () => {
        cache.getTokensForClosedFile(uri);
        assert.strictEqual(holdsStructure(), false, 'a read by URI keeps tokens alone');
        cache.getTokens(closedFileDocument(uri, TEXT));
        assert.strictEqual(holdsStructure(), true, 'a document\'s tokens come with their structure');
    });

    test('an entry read again with its structure becomes the newest', () => {
        TokenCache.closedFileCacheMax = 2;
        const second = path.join(dir, 'second.clw');
        const third = path.join(dir, 'third.clw');
        fs.writeFileSync(second, TEXT);
        fs.writeFileSync(third, TEXT);
        const uriOf = (p: string) => 'file:///' + p.replace(/\\/g, '/');
        const store = (cache as unknown as { closedFileCache: Map<string, unknown> }).closedFileCache;

        cache.getTokensForClosedFile(uri);
        cache.getTokensForClosedFile(uriOf(second));
        cache.getStructure(closedFileDocument(uri, TEXT)); // read again, with its structure
        cache.getTokensForClosedFile(uriOf(third));        // one over the bound: the oldest goes

        assert.strictEqual(store.has(TokenCache.canonicalKey(uri)), true, 'the entry just used is kept');
        assert.strictEqual(store.has(TokenCache.canonicalKey(uriOf(second))), false, 'the one not used since goes');
    });

    test('a change on disk is seen: tokens and structure are read again', () => {
        const before = cache.getTokens(closedFileDocument(uri, TEXT));
        const structureBefore = cache.getStructure(closedFileDocument(uri, TEXT));
        const changed = TEXT + '\r\n  Count = 2';
        fs.writeFileSync(file, changed);
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(file, later, later);

        // #937: the cache trusts a date it has looked at for a short while; with no
        // watched-file event the change is seen once that has passed.
        const realNow = Date.now;
        Date.now = () => realNow() + 60_000;
        try {
            const doc = closedFileDocument(uri, changed);
            const after = cache.getTokens(doc);
            assert.notStrictEqual(after, before);
            assert.ok(after.some(t => t.line === 7), 'the added line is tokenized');
            assert.notStrictEqual(cache.getStructure(doc), structureBefore);
            assert.deepStrictEqual(cache.getAllCachedUris(), []);
        } finally {
            Date.now = realNow;
        }
    });

    test('once the file is open in the editor, the editor\'s text is answered and its entry is left as it is', () => {
        const closed = closedFileDocument(uri, TEXT);
        cache.getTokens(closed);
        // Opened between the document being made and its use, with an unsaved edit.
        const edited = TEXT + '\r\n  Count = 3';
        const open = TextDocument.create(uri, 'clarion', 7, edited);
        const openTokens = cache.getTokens(open);
        const openStructure = cache.getStructure(open);

        assert.strictEqual(cache.getTokens(closed), openTokens);
        assert.strictEqual(cache.getStructure(closed), openStructure);
        assert.strictEqual(cache.getDocumentText(uri), edited, 'the editor\'s text is still the entry\'s');
        assert.strictEqual(cache.getTokens(open), openTokens, 'and the open document is not tokenized again');
        assert.deepStrictEqual(cache.getAllCachedUris(), [uri]);
    });

    test('a document made for a file that is already open answers the editor\'s text', () => {
        const edited = TEXT + '\r\n  Count = 3';
        const openTokens = cache.getTokens(TextDocument.create(uri, 'clarion', 7, edited));
        assert.strictEqual(cache.getTokens(closedFileDocument(uri, edited)), openTokens);
        assert.deepStrictEqual(cache.getAllCachedUris(), [uri]);
    });

    test('a file that cannot be read gives no tokens, and nothing is registered or kept', () => {
        const missing = 'file:///' + path.join(dir, 'gone.clw').replace(/\\/g, '/');
        const doc = closedFileDocument(missing, TEXT);
        assert.deepStrictEqual(cache.getTokens(doc), []);
        assert.ok(cache.getStructure(doc), 'a structure is still answered');
        assert.deepStrictEqual(cache.getAllCachedUris(), []);
        assert.strictEqual(cache.closedFileCacheSize, 0);
    });

    test('the closed-file cache keeps its bound', () => {
        TokenCache.closedFileCacheMax = 2;
        for (const name of ['one.clw', 'two.clw', 'three.clw']) {
            const other = path.join(dir, name);
            fs.writeFileSync(other, TEXT);
            const doc = closedFileDocument('file:///' + other.replace(/\\/g, '/'), TEXT);
            cache.getStructure(doc);
            cache.getTokens(doc);
        }
        assert.strictEqual(cache.closedFileCacheSize, 2);
        assert.deepStrictEqual(cache.getAllCachedUris(), []);
    });

    test('a plain document is registered as before', () => {
        cache.getTokens(TextDocument.create(uri, 'clarion', 1, TEXT));
        assert.deepStrictEqual(cache.getAllCachedUris(), [uri]);
    });
});
