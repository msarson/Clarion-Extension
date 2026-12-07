/**
 * #924 - Find All References and Rename find a prototype in a MODULE block of a .clw file
 * that the program MAP includes.
 *
 *     host.clw     PROGRAM / MAP / INCLUDE('libmap.clw'),ONCE / END / CODE / LibS(1)
 *     libmap.clw   MODULE('x.dll') / <indent>LibS(long),name('LibS') / END
 *
 * Library map files write their prototypes without the PROCEDURE keyword and indented. Go to
 * Definition answered at the call; Find All References listed nothing and Rename had nothing
 * to edit, from the program, from a MEMBER module of it and from the prototype. Written at
 * column 0, or with the keyword, the list was empty from a MEMBER module only.
 *
 * Every list is pinned from the call in the program, from the call in a MEMBER module and
 * from the prototype, with a solution loaded and without. The same header as an .inc file,
 * which the procedure index reads, answered all of them before and is the guard.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { serverSettings } from '../serverSettings';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { evictIncludeChainIndexes } from '../services/SymbolFinderService';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';

type Sources = Record<string, string[]>;
const holder = SolutionManager as unknown as { instance: SolutionManager | null };
const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;

interface Fixture {
    open(file: string): TextDocument;
    dispose(): Promise<void>;
}

/**
 * Writes the sources to a temporary folder. With `projectFiles`, a solution of one project
 * that owns exactly those files, and a built file graph; without, no solution.
 */
async function createFixture(sources: Sources, projectFiles?: string[]): Promise<Fixture> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kwless-924-'));
    for (const [rel, lines] of Object.entries(sources)) fs.writeFileSync(path.join(root, rel), lines.join('\r\n'));
    const savedSm = holder.instance;
    const savedLibsrc = serverSettings.libsrcPaths;
    const indexer = StructureDeclarationIndexer.getInstance();
    TokenCache.getInstance().clearAllTokens();
    evictIncludeChainIndexes();
    FileRelationshipGraph.getInstance().reset();
    ReferenceCountIndex.getInstance().reset();
    indexer.clearCache();
    serverSettings.libsrcPaths = [root];
    holder.instance = null;

    if (projectFiles) {
        const server = new ClarionProjectServer('P', 'app', root, '{P-924}');
        for (const rel of projectFiles) server.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, server));
        const owned = projectFiles.map(rel => path.join(root, rel));
        const ownerOf = (filePath: string) => owned.some(o => o.toLowerCase() === path.normalize(filePath).toLowerCase()) ? server : undefined;
        holder.instance = {
            solution: { projects: [server] },
            findProjectForFile: ownerOf,
            getProjectPathForFile: (filePath: string) => ownerOf(filePath)?.path ?? path.dirname(filePath),
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        } as unknown as SolutionManager;
        await FileRelationshipGraph.getInstance().buildInBackground(owned);
        await ReferenceCountIndex.getInstance().buildInBackground(owned);
    }
    await indexer.buildIndex(root);

    return {
        open(file: string) {
            const doc = TextDocument.create(`file:///${path.join(root, file).replace(/\\/g, '/')}`, 'clarion', 1, sources[file].join('\r\n'));
            TokenCache.getInstance().getTokens(doc);
            return doc;
        },
        async dispose() {
            await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
            holder.instance = savedSm;
            serverSettings.libsrcPaths = savedLibsrc;
            FileRelationshipGraph.getInstance().reset();
            ReferenceCountIndex.getInstance().reset();
            indexer.clearCache();
            evictIncludeChainIndexes();
            TokenCache.getInstance().clearAllTokens();
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
        },
    };
}

/** References and rename edits, as sorted `file:line`, asked at the first line of a file that starts with `start`. */
async function ask(fx: Fixture, sources: Sources, file: string, start: string): Promise<{ refs: string[]; rename: string[] | string }> {
    const line = sources[file].findIndex(text => text.startsWith(start));
    assert.ok(line >= 0, `no line starting "${start}" in ${file}`);
    const position = { line, character: start.length - 1 };
    const doc = fx.open(file);
    const refs = await new ReferencesProvider().provideReferences(doc, position, { includeDeclaration: true });
    let rename: string[] | string;
    try {
        const renamer = new RenameProvider();
        await renamer.prepareRename(doc, position);
        const edit = await renamer.provideRename(doc, position, 'Renamed');
        const edits: string[] = [];
        for (const [uri, list] of Object.entries(edit?.changes ?? {})) for (const e of list) edits.push(show(uri, e.range.start.line));
        for (const change of (edit?.documentChanges ?? []) as any[]) {
            for (const e of change.edits ?? []) edits.push(show(change.textDocument.uri, e.range.start.line));
        }
        rename = edits.sort();
    } catch {
        rename = 'refused';
    }
    return { refs: (refs ?? []).map(l => show(l.uri, l.range.start.line)).sort(), rename };
}

/**
 * A program whose MAP includes `header`, and a MEMBER module of it; both call the three
 * procedures the header prototypes: without the keyword and indented (as library map files
 * are written), without the keyword at column 0, and with the keyword.
 */
const sourcesWith = (header: string): Sources => ({
    'host.clw': [
        '  PROGRAM',
        '  MAP',
        `    INCLUDE('${header}'),ONCE`,
        "    MODULE('member.clw')",
        'Helper PROCEDURE()',
        '    END',
        '  END',
        '  CODE',
        '  LibS(1)',
        '  LibC(1)',
        '  LibK(1)',
    ],
    [header]: [
        "  MODULE('x.dll')",
        "    LibS(long),name('LibS')",
        "LibC(long),name('LibC')",
        "LibK PROCEDURE(long),name('LibK')",
        '  END',
    ],
    'member.clw': ["  MEMBER('host.clw')", '  MAP', '  END', 'Helper PROCEDURE()', '  CODE', '  LibS(2)', '  LibC(2)', '  LibK(2)'],
});

/** The three prototypes: name, how it is written, the start of its line up to the name, its line in the header. */
const PROTOTYPES: Array<[string, string, string, number]> = [
    ['LibS', 'without the keyword, indented', '    LibS', 1],
    ['LibC', 'without the keyword, at column 0', 'LibC', 2],
    ['LibK', 'with the keyword', 'LibK', 3],
];

for (const header of ['libmap.clw', 'libmap.inc']) {
    const sources = sourcesWith(header);

    for (const solution of [true, false]) {
        suite(`A prototype in a MODULE block of an included ${path.extname(header)} file, ${solution ? 'with a solution loaded' : 'with no solution'} (#924)`, () => {
            let fx: Fixture;
            suiteSetup(async () => {
                setServerInitialized(true);
                fx = await createFixture(sources, solution ? ['host.clw', 'member.clw'] : undefined);
            });
            suiteTeardown(async () => {
                await fx.dispose();
                setServerInitialized(false);
            });

            for (const [name, written, protoStart, protoLine] of PROTOTYPES) {
                const want = [`host.clw:${7 + protoLine}`, `${header}:${protoLine}`, `member.clw:${4 + protoLine}`].sort();

                test(`${written}: Go to Definition at the call answers the prototype`, async () => {
                    const doc = fx.open('host.clw');
                    const found = await new DefinitionProvider().provideDefinition(doc, { line: 7 + protoLine, character: 3 });
                    const list = (Array.isArray(found) ? found : found ? [found] : []) as any[];
                    assert.deepStrictEqual(list.map(l => show(l.uri ?? l.targetUri, (l.range ?? l.targetRange).start.line)), [`${header}:${protoLine}`]);
                });

                const from: Array<[string, string, string]> = [
                    ['the call in the program', 'host.clw', `  ${name}`],
                    ['the call in a MEMBER module', 'member.clw', `  ${name}`],
                    ['the prototype', header, protoStart],
                ];
                for (const [where, file, start] of from) {
                    if (name === 'LibC' && file === 'member.clw' && header.endsWith('.clw')) {
                        // Known limit, pinned as it answers today. Read on its own, a .clw file's
                        // `Name(params)` at column 0 is a label and no prototype, so neither
                        // lookup places it from a MEMBER module; the wanted answer is `want`.
                        test(`known limit: ${written}, from ${where}: nothing listed`, async () => {
                            assert.deepStrictEqual(await ask(fx, sources, file, start), { refs: [], rename: [] });
                        });
                        continue;
                    }
                    if (name === 'LibC' && file === header) {
                        // Not Clarion: the compiler reads `Name(params)` at column 0 as a label and
                        // rejects the MAP. On that line the word is data to the references search
                        // (#925), so nothing is listed from it; the calls still find the line.
                        test(`not compilable: ${written}, from ${where}: nothing listed`, async () => {
                            assert.deepStrictEqual(await ask(fx, sources, file, start), { refs: [], rename: [] });
                        });
                        continue;
                    }
                    test(`${written}, from ${where}: the prototype and both calls`, async () => {
                        const got = await ask(fx, sources, file, start);
                        assert.deepStrictEqual(got.refs, want, 'Find All References');
                        assert.deepStrictEqual(got.rename, want, 'Rename');
                    });
                }
            }
        });
    }
}
