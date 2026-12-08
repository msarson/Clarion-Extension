import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { ScopeTypeIndexService } from '../services/ScopeTypeIndexService';
import { setServerInitialized } from '../serverState';
import { createReferencesFixture, ReferencesFixture, showLocation, Sources } from './support/referencesFixture';

/**
 * #933 — a program's global scope is kept while the program file and the files its COMPILE/OMIT
 * decisions were read from keep their dates. It was kept on the program's token array, and the
 * closed-file token cache drops that array during a search wider than its cap, so every request
 * of a wide search built the scope again from a fresh tokenize of the program.
 *
 * Two programs here: while a search reads the modules of one, each module asks for its program
 * and so keeps that program's tokens recent. It is the modules of the other program that push
 * them out.
 */
const APP_MODULES = ['mod1.clw', 'mod2.clw', 'mod3.clw'];
const OTHER_MODULES = ['oth1.clw', 'oth2.clw', 'oth3.clw'];
const MODULES = [...APP_MODULES, ...OTHER_MODULES];

const program = (extraGlobal?: string): string[] => [
    '  PROGRAM',
    "  INCLUDE('appver.inc'),ONCE",
    "  INCLUDE('worker.inc'),ONCE",
    "  COMPILE('###', App:Version = 2)",
    "  INCLUDE('extra.inc'),ONCE",
    '! ###',
    '  MAP',
    '  END',
    'Helper  Worker',
    ...(extraGlobal ? [`${extraGlobal}  Worker`] : []),
    '  CODE',
];

const SOURCES: Sources = {
    'app.clw': program(),
    'other.clw': [
        '  PROGRAM',
        "  INCLUDE('worker.inc'),ONCE",
        '  MAP',
        '  END',
        'Helper  Worker',
        '  CODE',
    ],
    'appver.inc': ['App:Version  EQUATE(1)'],
    'extra.inc': ['! nothing'],
    'worker.inc': [
        "Worker  CLASS,TYPE,MODULE('worker.clw')",
        'Run       PROCEDURE()',
        '        END',
    ],
    'worker.clw': [
        "  MEMBER('app.clw')",
        "  INCLUDE('worker.inc'),ONCE",
        '  MAP',
        '  END',
        'Worker.Run PROCEDURE()',
        '  CODE',
    ],
};
for (const [i, file] of MODULES.entries()) {
    SOURCES[file] = [
        `  MEMBER('${APP_MODULES.includes(file) ? 'app.clw' : 'other.clw'}')`,
        '  MAP',
        '  END',
        `Step${i + 1} PROCEDURE()`,
        '  CODE',
        '  Helper.Run()',
    ];
}

/** How many times a program's scope was built from its tokens, whichever provider asked. */
function countProgramScopeBuilds(): { count(): number; restore(): void } {
    const proto = ScopeTypeIndexService.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const load = proto.loadGlobalScopeFromProgramFile;
    const build = proto.buildFileVarTypeIndex;
    let inside = 0;
    let builds = 0;
    proto.loadGlobalScopeFromProgramFile = function (this: unknown, ...args: unknown[]) {
        inside++;
        try { return load.apply(this, args); } finally { inside--; }
    };
    proto.buildFileVarTypeIndex = function (this: unknown, ...args: unknown[]) {
        if (inside > 0) builds++;
        return build.apply(this, args);
    };
    return {
        count: () => builds,
        restore: () => { proto.loadGlobalScopeFromProgramFile = load; proto.buildFileVarTypeIndex = build; },
    };
}

suite('#933 — a program\'s global scope is kept by file date', () => {
    let fx: ReferencesFixture;
    let builds: ReturnType<typeof countProgramScopeBuilds>;
    let savedMax: number;
    let cursor: TextDocument;
    let root: string;
    let later = Date.now();

    const uriOf = (file: string) => cursor.uri.slice(0, cursor.uri.lastIndexOf('/') + 1) + file;
    /** Rewrites a file and gives it a date the caches have not seen. */
    const rewrite = (file: string, lines: string[]) => {
        const target = path.join(root, file);
        fs.writeFileSync(target, lines.join('\r\n'));
        later += 5000;
        fs.utimesSync(target, new Date(later), new Date(later));
    };
    /** The scope of every module's program, each module tokenized on the way as a search does. */
    const scanModules = (service: ScopeTypeIndexService): Array<Map<string, string> | null> =>
        MODULES.map(file => {
            const scope = service.loadGlobalScopeForFileUri(uriOf(file));
            TokenCache.getInstance().getTokensForClosedFile(uriOf(file));
            return scope;
        });

    setup(async () => {
        setServerInitialized(true);
        savedMax = TokenCache.closedFileCacheMax;
        fx = await createReferencesFixture(SOURCES, {
            app: ['app.clw', 'worker.clw', ...APP_MODULES],
            other: ['other.clw', ...OTHER_MODULES],
        });
        cursor = fx.open('mod1.clw');
        root = path.dirname(decodeURIComponent(cursor.uri.replace(/^file:\/\/\//, '')));
        builds = countProgramScopeBuilds();
        // Smaller than the modules of one program, so no program's tokens survive a search.
        TokenCache.closedFileCacheMax = 2;
    });

    teardown(async () => {
        builds.restore();
        TokenCache.closedFileCacheMax = savedMax;
        await fx.dispose();
    });

    test('two searches wider than the closed-file cache build each program\'s scope once, with the same list', async () => {
        const ask = async () => ((await new ReferencesProvider().provideReferences(cursor, { line: 5, character: 10 }, { includeDeclaration: true })) ?? [])
            .map(l => showLocation(l.uri, l.range.start.line)).sort();
        const expected = [...MODULES.map(f => `${f}:5`), 'worker.clw:4', 'worker.inc:1'].sort();
        assert.deepStrictEqual(await ask(), expected);
        assert.deepStrictEqual(await ask(), expected);
        assert.strictEqual(builds.count(), 2, 'one build per program for both searches');
    });

    test('two scans of the modules of two programs build each scope once', () => {
        const first = scanModules(new ScopeTypeIndexService(TokenCache.getInstance()));
        const second = scanModules(new ScopeTypeIndexService(TokenCache.getInstance()));
        for (const scope of [...first, ...second]) assert.strictEqual(scope?.get('helper'), 'Worker');
        assert.strictEqual(builds.count(), 2);
    });

    test('a program file changed on disk is read again', () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        rewrite('app.clw', program('Added'));
        const after = scanModules(service);
        APP_MODULES.forEach((_, i) => assert.strictEqual(after[i]?.get('added'), 'Worker'));
        assert.strictEqual(builds.count(), 3, 'each program once, and the changed one again');
    });

    test('a change to the file a COMPILE condition was read from builds the scope again', () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        assert.strictEqual(builds.count(), 2);
        rewrite('appver.inc', ['App:Version  EQUATE(2)']);
        scanModules(service);
        assert.strictEqual(builds.count(), 3, 'the program keeps its date, the version file does not');
    });

    test('a program open in the editor is answered from the buffer, and from disk again once closed', () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        const unsaved = TextDocument.create(uriOf('app.clw'), 'clarion', 2, program('Unsaved').join('\r\n'));
        TokenCache.getInstance().getTokens(unsaved);
        const open = scanModules(service);
        APP_MODULES.forEach((_, i) => assert.strictEqual(open[i]?.get('unsaved'), 'Worker', 'the unsaved global is seen'));
        TokenCache.getInstance().clearTokens(unsaved.uri); // closed without saving
        const closed = scanModules(service);
        APP_MODULES.forEach((_, i) => assert.strictEqual(closed[i]?.has('unsaved'), false, 'the file on disk never had it'));
        assert.strictEqual(closed[0]?.get('helper'), 'Worker');
    });

    test('clearing a program\'s tokens, or all tokens, drops its scope', () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        assert.strictEqual(builds.count(), 2);
        TokenCache.getInstance().clearTokens(uriOf('app.clw')); // a watched-file change
        scanModules(service);
        assert.strictEqual(builds.count(), 3, 'the cleared program again, the other kept');
        TokenCache.getInstance().clearAllTokens(); // an encoding change
        scanModules(service);
        assert.strictEqual(builds.count(), 5, 'both again');
    });

    test('a program saved and then closed is read from the saved file', () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        const buffer = TextDocument.create(uriOf('app.clw'), 'clarion', 2, program('Typed').join('\r\n'));
        TokenCache.getInstance().getTokens(buffer);
        assert.strictEqual(scanModules(service)[0]?.get('typed'), 'Worker');
        rewrite('app.clw', program('Saved'));
        TokenCache.getInstance().clearTokens(buffer.uri); // closed
        const closed = scanModules(service);
        APP_MODULES.forEach((_, i) => {
            assert.strictEqual(closed[i]?.get('saved'), 'Worker', 'what the file now holds');
            assert.strictEqual(closed[i]?.has('typed'), false, 'not what the buffer held');
        });
    });

    test('a program asked for under another spelling of its URI uses the scope already kept', () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        assert.strictEqual(builds.count(), 2);
        const uri = uriOf('app.clw');
        const rest = uri.slice('file:///'.length);
        const spellings = [
            'file:///' + rest.toUpperCase(),
            'file:///' + rest.toLowerCase(),
            'file:///' + rest.replace(':', '%3A'),
        ];
        assert.strictEqual(new Set([uri, ...spellings]).size, 4, 'four different strings for one file');
        for (const spelling of spellings) assert.strictEqual(service.loadGlobalScopeFromProgramFile(spelling).get('helper'), 'Worker', spelling);
        assert.strictEqual(builds.count(), 2, 'no spelling built the scope again');
    });

    test('a listener that throws stops neither the clear nor the listeners after it', () => {
        const cache = TokenCache.getInstance();
        const service = new ScopeTypeIndexService(cache);
        scanModules(service); // the service's own listener is registered by now
        const heard: Array<string | undefined> = [];
        let throwing = true;
        cache.onTokensCleared(() => { if (throwing) throw new Error('listener failed'); });
        cache.onTokensCleared(key => { if (throwing) heard.push(key); });
        const programUri = uriOf('app.clw');
        cache.getTokensForClosedFile(programUri);
        assert.ok(cache.closedFileDates(programUri), 'the program\'s tokens are held before the clear');
        try {
            cache.clearTokens(programUri);
            assert.strictEqual(cache.closedFileDates(programUri), undefined, 'the one file was cleared');
            assert.ok(cache.closedFileCacheSize > 0, 'and only that one');
            assert.deepStrictEqual(heard, [TokenCache.canonicalKey(programUri)], 'the listener after the failing one heard which file');
            cache.clearAllTokens();
        } finally {
            throwing = false;
        }
        assert.strictEqual(heard.length, 2, 'and it heard the clear of everything');
        assert.strictEqual(heard[1], undefined);
        assert.strictEqual(cache.closedFileCacheSize, 0, 'which cleared the rest');
    });

    test('a file graph built again, as for another solution, drops every kept scope', async () => {
        const service = new ScopeTypeIndexService(TokenCache.getInstance());
        scanModules(service);
        assert.strictEqual(builds.count(), 2);
        await FileRelationshipGraph.getInstance().buildInBackground(
            Object.keys(SOURCES).filter(f => f.endsWith('.clw')).map(f => path.join(root, f)));
        scanModules(service);
        assert.strictEqual(builds.count(), 4);
    });

    test('one request checks a kept program\'s dates once, however many of its modules ask', () => {
        scanModules(new ScopeTypeIndexService(TokenCache.getInstance()));
        const nodeFs = require('fs') as { statSync: (...args: unknown[]) => unknown };
        const statSync = nodeFs.statSync;
        let programStats = 0;
        nodeFs.statSync = (...args: unknown[]) => {
            if (String(args[0]).toLowerCase().endsWith('app.clw')) programStats++;
            return statSync(...args);
        };
        try {
            const service = new ScopeTypeIndexService(TokenCache.getInstance());
            const checkedInRequest = new Set<string>();
            for (const file of APP_MODULES) assert.strictEqual(service.loadGlobalScopeForFileUri(uriOf(file), checkedInRequest)?.get('helper'), 'Worker');
            assert.strictEqual(programStats, 1, 'three modules, one stat of their program');
            for (const file of APP_MODULES) service.loadGlobalScopeForFileUri(uriOf(file));
            assert.strictEqual(programStats, 4, 'with no request to share, every call checks');
        } finally {
            nodeFs.statSync = statSync;
        }
        assert.strictEqual(builds.count(), 2, 'and none of it built a scope again');
    });
});
