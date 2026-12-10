import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Location } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ReferenceCountIndex } from '../services/ReferenceCountIndex';
import { ExpExportIndex } from '../services/ExpExportIndex';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { RenameProvider } from '../providers/RenameProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { serverSettings } from '../serverSettings';

/** A one-project solution on disk holding `files`, set up before each test. */
function useSolution(files: { [rel: string]: string[] }) {
    let dir: string;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[] = [];
    let savedRed: string;
    const docs = new Map<string, TextDocument>();

    setup(async () => {
        setServerInitialized(true);
        savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
        savedLibsrc = serverSettings.libsrcPaths;
        savedRed = serverSettings.redirectionFile;
        serverSettings.redirectionFile = 'Clarion110.red';
        serverSettings.libsrcPaths = [];
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refs999-'));
        fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
        const tc = TokenCache.getInstance();
        tc.clearAllTokens();
        ExpExportIndex.getInstance().reset();
        docs.clear();
        const project = new ClarionProjectServer('app', 'app', dir, '{APP-999}');
        const seedPaths: string[] = [];
        for (const [rel, lines] of Object.entries(files)) {
            const content = lines.join('\r\n');
            const p = path.join(dir, rel);
            fs.writeFileSync(p, content);
            project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
            seedPaths.push(p);
            const doc = TextDocument.create(`file:///${p.replace(/\\/g, '/')}`, 'clarion', 1, content);
            tc.getTokens(doc);
            docs.set(rel, doc);
        }
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = {
            solution: { projects: [project] },
            findProjectForFile: () => project,
            getProjectPathForFile: () => dir,
            getEquatesTokens: () => [],
            getEquatesPath: () => undefined,
            findFileWithExtension: () => null,
        } as unknown as SolutionManager;
        FileRelationshipGraph.getInstance().reset();
        await FileRelationshipGraph.getInstance().buildInBackground(seedPaths);
        ReferenceCountIndex.getInstance().reset();
        await ReferenceCountIndex.getInstance().buildInBackground(seedPaths);
        StructureDeclarationIndexer.getInstance().clearCache();
        await StructureDeclarationIndexer.getInstance().buildIndex(dir);
    });

    teardown(() => {
        (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        ExpExportIndex.getInstance().reset();
        StructureDeclarationIndexer.getInstance().clearCache();
        serverSettings.libsrcPaths = savedLibsrc;
        serverSettings.redirectionFile = savedRed;
        TokenCache.getInstance().clearAllTokens();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    });

    const where = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
    const refs = async (file: string, line: number, character: number): Promise<string[]> => {
        const locs = await new ReferencesProvider().provideReferences(docs.get(file)!, { line, character }, { includeDeclaration: true });
        return [...new Set((locs ?? []).map((l: Location) => where(l.uri, l.range.start.line)))].sort();
    };
    /** The lines a rename to Close edits, as `file:line`, sorted. */
    const renamed = async (file: string, line: number, character: number): Promise<string[]> => {
        const edit = await new RenameProvider().provideRename(docs.get(file)!, { line, character }, 'Close');
        const changes = (edit?.documentChanges ?? []) as Array<{ textDocument: { uri: string }; edits: Array<{ range: { start: { line: number } } }> }>;
        return [...new Set(changes.flatMap(dc => dc.edits.map(e => where(dc.textDocument.uri, e.range.start.line))))].sort();
    };
    /** Go to Definition's targets, as `file:line`. */
    const defined = async (file: string, line: number, character: number): Promise<string[]> => {
        const d = await new DefinitionProvider().provideDefinition(docs.get(file)!, { line, character });
        const all = (d ? (Array.isArray(d) ? d : [d]) : []) as Array<{ uri?: string; targetUri?: string; range?: { start: { line: number } }; targetSelectionRange?: { start: { line: number } } }>;
        return all.map(l => where((l.uri ?? l.targetUri)!, (l.range ?? l.targetSelectionRange)!.start.line));
    };
    /** Go to Implementation's targets, as `file:line`. */
    const implemented = async (file: string, line: number, character: number): Promise<string[]> => {
        const d = await new ImplementationProvider().provideImplementation(docs.get(file)!, { line, character });
        return (d ? (Array.isArray(d) ? d : [d]) : []).map(l => where(l.uri, l.range.start.line));
    };
    /** The hover card's text. */
    const hovered = async (file: string, line: number, character: number): Promise<string> => {
        const h = await new HoverProvider().provideHover(docs.get(file)!, { line, character });
        const c = h?.contents as unknown as string | { value?: string } | undefined;
        return typeof c === 'string' ? c : c?.value ?? '';
    };
    return { refs, renamed, defined, implemented, hovered };
}

/**
 * #999 - a method call continued with `|` counts its arguments from the whole statement, as the
 * same call written on one line. Compiled and run on C10 and C12: ThisX derives from Base and adds
 * a two-parameter Shut beside Base's one-parameter Shut, which it does not hide (a different
 * parameter list adds an overload). `ThisX.Shut(|` / `1, 2)` reaches ThisX.Shut(LONG n, LONG m), as
 * `ThisX.Shut(1, 2)` does, and `ThisX.Shut(1)` reaches Base.Shut(LONG n). Read from its first line
 * alone, the split call has one argument: the `|` counted as one.
 */
const FILES: { [rel: string]: string[] } = {
    'app.clw': [
        '  PROGRAM',                                // 0
        '  MAP',                                    // 1
        "    MODULE('w.clw')",                      // 2
        '      X PROCEDURE()',                      // 3
        '    END',                                  // 4
        '  END',                                    // 5
        '  CODE',                                   // 6
        '  X()',                                    // 7
    ],
    'w.clw': [
        "  MEMBER('app.clw')",                      // 0
        '  MAP',                                    // 1
        '  END',                                    // 2
        'Base         CLASS,TYPE',                  // 3
        'Shut           PROCEDURE(LONG n)',         // 4
        '             END',                         // 5
        'ThisX        CLASS(Base)',                 // 6
        'Shut           PROCEDURE(LONG n, LONG m)', // 7
        '             END',                         // 8
        'X            PROCEDURE()',                 // 9
        '  CODE',                                   // 10
        '  ThisX.Shut(1, 2)',                       // 11
        '  ThisX.Shut(|',                           // 12
        '             1, 2)',                       // 13
        '  ThisX.Shut(1)',                          // 14
        'Base.Shut    PROCEDURE(LONG n)',           // 15
        '  CODE',                                   // 16
        'ThisX.Shut   PROCEDURE(LONG n, LONG m)',   // 17
        '  CODE',                                   // 18
    ],
};

const TWO_REFS = ['w.clw:11', 'w.clw:12', 'w.clw:17', 'w.clw:7'];

suite('A method call continued with a bar picks its overload from the whole call (#999)', () => {
    const { refs, renamed, defined, implemented, hovered } = useSolution(FILES);

    test("References from the split call lists the two-parameter overload's calls", async () => {
        assert.deepStrictEqual(await refs('w.clw', 12, 8), TWO_REFS);
    });

    test('a rename from the split call edits the two-parameter overload', async () => {
        assert.deepStrictEqual(await renamed('w.clw', 12, 8), TWO_REFS);
    });

    test('Go to Definition from the split call reaches the two-parameter prototype', async () => {
        assert.deepStrictEqual(await defined('w.clw', 12, 8), ['w.clw:7']);
    });

    test('Go to Implementation from the split call reaches the two-parameter body', async () => {
        assert.deepStrictEqual(await implemented('w.clw', 12, 8), ['w.clw:17']);
    });

    test('hover on the split call shows the two-parameter overload', async () => {
        const text = await hovered('w.clw', 12, 8);
        assert.ok(/ThisX/.test(text) && /LONG m/.test(text), text);
    });

    test('the one-line calls keep their own overloads', async () => {
        assert.deepStrictEqual(await defined('w.clw', 11, 8), ['w.clw:7']);
        assert.deepStrictEqual(await defined('w.clw', 14, 8), ['w.clw:4']);
        assert.deepStrictEqual(await refs('w.clw', 14, 8), ['w.clw:14', 'w.clw:15', 'w.clw:4']);
    });
});
