import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { ClarionProjectServer } from '../solution/clarionProjectServer';
import { ClarionSourcerFileServer } from '../solution/clarionSourceFileServer';
import { SolutionManager } from '../solution/solutionManager';
import { serverSettings } from '../serverSettings';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { SignatureHelpProvider } from '../providers/SignatureHelpProvider';
import { IncludeVerifier } from '../utils/IncludeVerifier';

/**
 * #893: a module headed by an INCLUDEd shim (`INCLUDE('member.clw')`, the shim holding
 * `MEMBER('app.clw')`) belongs to that program, as one with its own MEMBER does. The file graph
 * records the MEMBER edge on the shim, so `getProgramFile(module)` answers nothing for it; these
 * sites now ask `getModuleProgram`, which takes the one shim hop:
 *  - SymbolFinderService's sibling module-variable lookup;
 *  - SignatureHelpProvider's program lookup (a procedure declared in the program's MAP);
 *  - IncludeVerifier's includer-program check (an include reached by more modules than it asks
 *    one by one).
 */

interface Fixture {
    dir: string;
    docs: Map<string, TextDocument>;
}

let savedSm: SolutionManager | null = null;
let savedLibsrc: string[] = [];
let savedRed = '';

async function buildFixture(files: { [rel: string]: string }, notSource: string[] = []): Promise<Fixture> {
    setServerInitialized(true);
    savedSm = (SolutionManager as unknown as { instance: SolutionManager | null }).instance;
    savedLibsrc = serverSettings.libsrcPaths;
    savedRed = serverSettings.redirectionFile;
    serverSettings.redirectionFile = 'Clarion110.red';
    serverSettings.libsrcPaths = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shim-893b-'));
    fs.writeFileSync(path.join(dir, 'Clarion110.red'), '[Common]\r\n*.clw = .\r\n*.inc = .\r\n');
    const tc = TokenCache.getInstance();
    tc.clearAllTokens();
    const project = new ClarionProjectServer('app', 'app', dir, '{APP-893B}');
    const docs = new Map<string, TextDocument>();
    const seedPaths: string[] = [];
    for (const [rel, content] of Object.entries(files)) {
        const p = path.join(dir, rel);
        fs.writeFileSync(p, content);
        if (rel.toLowerCase().endsWith('.clw') && !notSource.includes(rel)) {
            project.sourceFiles.push(new ClarionSourcerFileServer(rel, rel, project));
        }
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
    return { dir, docs };
}

function teardownFixture(fx: Fixture | undefined): void {
    (SolutionManager as unknown as { instance: SolutionManager | null }).instance = savedSm;
    FileRelationshipGraph.getInstance().reset();
    serverSettings.libsrcPaths = savedLibsrc;
    serverSettings.redirectionFile = savedRed;
    TokenCache.getInstance().clearAllTokens();
    if (fx) {
        try { fs.rmSync(fx.dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
}

suite('#893 SymbolFinderService: the sibling module-variable lookup from a shim-headed module', () => {
    let fx: Fixture | undefined;

    const files: { [rel: string]: string } = {
        'app.clw': [
            '  PROGRAM',
            '  MAP',
            "    MODULE('browse.clw')",
            '      Browse PROCEDURE()',
            '    END',
            '  END',
            '  CODE',
            '  Browse()',
        ].join('\r\n'),
        'member.clw': [
            "  MEMBER('app.clw')",
        ].join('\r\n'),
        // Declares the module variable the others look up.
        'other.clw': [
            "  MEMBER('app.clw')",                // 0
            '  MAP',                              // 1
            '  END',                              // 2
            'SiblingVar  LONG',                   // 3
            'Other PROCEDURE()',                  // 4
            '  CODE',                             // 5
            '  SiblingVar = 1',                   // 6
        ].join('\r\n'),
        'browse.clw': [
            "  INCLUDE('member.clw')",            // 0
            '  MAP',                              // 1
            '  END',                              // 2
            'Browse PROCEDURE()',                 // 3
            '  CODE',                             // 4
            '  SiblingVar = 2',                   // 5
        ].join('\r\n'),
        // Control: a module with its own MEMBER.
        'plain.clw': [
            "  MEMBER('app.clw')",                // 0
            '  MAP',                              // 1
            '  END',                              // 2
            'Plain PROCEDURE()',                  // 3
            '  CODE',                             // 4
            '  SiblingVar = 3',                   // 5
        ].join('\r\n'),
    };

    setup(async () => { fx = await buildFixture(files, ['member.clw']); });
    teardown(() => { teardownFixture(fx); fx = undefined; });

    const lookup = async (rel: string): Promise<string | null> => {
        const tc = TokenCache.getInstance();
        const service = new SymbolFinderService(tc, new ScopeAnalyzer(tc, SolutionManager.getInstance()));
        const result = await service.findModuleVariableInSiblingMembers('SiblingVar', fx!.docs.get(rel)!, { line: 5, character: 4 });
        return result ? `${path.basename(decodeURIComponent(result.location.uri)).toLowerCase()}:${result.location.line}` : null;
    };

    test('control: from a module with its own MEMBER, the sibling declaration is found', async () => {
        assert.strictEqual(await lookup('plain.clw'), 'other.clw:3');
    });

    test('from a shim-headed module, the sibling declaration is found', async () => {
        assert.strictEqual(await lookup('browse.clw'), 'other.clw:3');
    });
});

suite('#893 SignatureHelpProvider: a program MAP procedure called from a shim-headed module', () => {
    let fx: Fixture | undefined;

    const files: { [rel: string]: string } = {
        'app.clw': [
            '  PROGRAM',
            '  MAP',
            "    MODULE('other.clw')",
            '      Helper PROCEDURE(LONG pCount, STRING pName)',
            '    END',
            "    MODULE('browse.clw')",
            '      Browse PROCEDURE()',
            '    END',
            '  END',
            '  CODE',
            '  Browse()',
        ].join('\r\n'),
        'member.clw': [
            "  MEMBER('app.clw')",
        ].join('\r\n'),
        'other.clw': [
            "  MEMBER('app.clw')",
            '  MAP',
            '  END',
            'Helper PROCEDURE(LONG pCount, STRING pName)',
            '  CODE',
            '  RETURN',
        ].join('\r\n'),
        'browse.clw': [
            "  INCLUDE('member.clw')",            // 0
            '  MAP',                              // 1
            '  END',                              // 2
            'Browse PROCEDURE()',                 // 3
            '  CODE',                             // 4
            '  Helper(',                          // 5
        ].join('\r\n'),
        // Control: a module with its own MEMBER.
        'plain.clw': [
            "  MEMBER('app.clw')",                // 0
            '  MAP',                              // 1
            '  END',                              // 2
            'Plain PROCEDURE()',                  // 3
            '  CODE',                             // 4
            '  Helper(',                          // 5
        ].join('\r\n'),
    };

    setup(async () => { fx = await buildFixture(files, ['member.clw']); });
    teardown(() => { teardownFixture(fx); fx = undefined; });

    const labels = async (rel: string): Promise<string[]> => {
        const line = files[rel].split('\r\n')[5];
        const r = await new SignatureHelpProvider().provideSignatureHelp(fx!.docs.get(rel)!, { line: 5, character: line.length });
        return (r?.signatures ?? []).map(s => s.label);
    };

    test('control: from a module with its own MEMBER, the program MAP signature is shown', async () => {
        const got = await labels('plain.clw');
        assert.ok(got.some(l => l.includes('pCount') && l.includes('pName')), `got [${got.join(' | ')}]`);
    });

    test('from a shim-headed module, the program MAP signature is shown', async () => {
        const got = await labels('browse.clw');
        assert.ok(got.some(l => l.includes('pCount') && l.includes('pName')), `got [${got.join(' | ')}]`);
    });
});

suite('#893 IncludeVerifier: an include whose program is known only through a shim-headed includer', () => {
    let fx: Fixture | undefined;

    const clearReachableSetBucket = () => {
        try { fs.rmSync(path.join(os.tmpdir(), 'clarion-extension-reachableset'), { recursive: true, force: true }); }
        catch { /* best-effort */ }
    };

    // data.inc is INCLUDEd by more modules than the verifier asks one by one (MAX_INCLUDER_HOSTS,
    // 12): twelve bare MEMBER() modules first, which have no program and so no global scope,
    // then the module that belongs to the program. Only the program check can see past the cap.
    const NOISE = 12;
    const build = (lastHeader: string): { [rel: string]: string } => {
        const files: { [rel: string]: string } = {};
        for (let i = 1; i <= NOISE; i++) {
            files[`noise${String(i).padStart(2, '0')}.clw`] = [
                '  MEMBER()',
                "  INCLUDE('data.inc')",
                `Noise${i} PROCEDURE()`,
                '  CODE',
                '  RETURN',
            ].join('\r\n');
        }
        files['app.clw'] = [
            '  PROGRAM',
            "  INCLUDE('ctThing.inc'),ONCE",
            '  MAP',
            "    MODULE('browse.clw')",
            '      Browse PROCEDURE()',
            '    END',
            '  END',
            '  CODE',
            '  Browse()',
        ].join('\r\n');
        files['ctThing.inc'] = [
            'ctThing CLASS,TYPE',
            'Method     PROCEDURE()',
            '         END',
        ].join('\r\n');
        files['member.clw'] = [
            "  MEMBER('app.clw')",
        ].join('\r\n');
        files['data.inc'] = [
            'Thing  &ctThing',
        ].join('\r\n');
        files['browse.clw'] = [
            lastHeader,
            "  INCLUDE('data.inc')",
            '  MAP',
            '  END',
            'Browse PROCEDURE()',
            '  CODE',
            '  RETURN',
        ].join('\r\n');
        return files;
    };

    setup(() => {
        IncludeVerifier.getInstance().clearCache();
        clearReachableSetBucket();
    });
    teardown(() => {
        IncludeVerifier.getInstance().clearCache();
        clearReachableSetBucket();
        teardownFixture(fx);
        fx = undefined;
    });

    const includersOfData = (): string[] => FileRelationshipGraph.getInstance()
        .getIncludingFiles(path.join(fx!.dir, 'data.inc')).map(f => path.basename(f).toLowerCase());

    test('control: the program\'s module past the cap has its own MEMBER, the class is visible', async () => {
        fx = await buildFixture(build("  MEMBER('app.clw')"), ['member.clw']);
        const includers = includersOfData();
        assert.strictEqual(includers.length, NOISE + 1);
        assert.strictEqual(includers[NOISE], 'browse.clw', `includers: ${includers.join(', ')}`);
        assert.strictEqual(await IncludeVerifier.getInstance().isClassIncluded('ctThing.inc', fx.docs.get('data.inc')!), true);
    });

    test('the program\'s module past the cap is shim-headed, the class is visible', async () => {
        fx = await buildFixture(build("  INCLUDE('member.clw')"), ['member.clw']);
        const includers = includersOfData();
        assert.strictEqual(includers.length, NOISE + 1);
        assert.strictEqual(includers[NOISE], 'browse.clw', `includers: ${includers.join(', ')}`);
        assert.strictEqual(await IncludeVerifier.getInstance().isClassIncluded('ctThing.inc', fx.docs.get('data.inc')!), true);
    });

    test('control: with no program anywhere, the class is still reported missing', async () => {
        fx = await buildFixture(build('  MEMBER()'), ['member.clw']);
        assert.strictEqual(await IncludeVerifier.getInstance().isClassIncluded('ctThing.inc', fx.docs.get('data.inc')!), false);
    });
});
