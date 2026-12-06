import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectContentsResult } from '../../../common/projectContents';
import { EditorFollower, FollowHost, ProjectContentsSource, ProjectContentsTree, ViewNode } from '../views/ProjectContentsTree';

/**
 * #914 - the Procedures and Classes view follows the active editor: the row for the procedure,
 * method or module-level class the cursor is in. Tested as plain data, with no server or editor.
 */
const ALPHA = 'C:\\Work\\Alpha\\Alpha.cwproj';
const BETA = 'C:\\Work\\Beta\\Beta.cwproj';
const SRC = 'C:\\Work\\Src\\';

const entry = (name: string, file: string, line: number) => ({ name, filePath: SRC + file, line });
const ready = (over: Partial<ProjectContentsResult>): ProjectContentsResult =>
    ({ status: 'ready', procedures: [], classes: [], ...over });

/** orders.clw: two procedures, the first with a class of its own; invoice.inc/.clw: a module-level class. */
const ALPHA_ROWS = ready({
    procedures: [
        {
            ...entry('BrowseOrders', 'orders.clw', 40),
            classes: [{ ...entry('ThisWindow', 'orders.clw', 45), methods: [entry('Init', 'orders.clw', 120), entry('Kill', 'orders.clw', 160)] }]
        },
        entry('UpdateOrder', 'orders.clw', 300)
    ],
    classes: [{ ...entry('InvoiceWriter', 'invoice.inc', 7), methods: [entry('Close', 'invoice.clw', 60), entry('Open', 'invoice.clw', 22)] }]
});
const BETA_ROWS = ready({ procedures: [entry('Main', 'beta.clw', 10), entry('Shared', 'shared.clw', 5)] });

class StubSource implements ProjectContentsSource {
    public asked: string[] = [];
    public answers = new Map<string, ProjectContentsResult>([[ALPHA, ALPHA_ROWS], [BETA, BETA_ROWS]]);
    public files = new Map<string, string[]>([
        [ALPHA, ['orders.clw', 'invoice.clw', 'shared.clw']],
        [BETA, ['beta.clw', 'shared.clw']]
    ]);
    projects() { return [{ name: 'Beta', projectPath: BETA }, { name: 'Alpha', projectPath: ALPHA }]; }
    async fetch(projectPath: string): Promise<ProjectContentsResult> {
        this.asked.push(projectPath);
        return this.answers.get(projectPath)!;
    }
    /** The files whose projects were asked for, by name. */
    public ownerAsks: string[] = [];
    async ownersOf(filePath: string): Promise<string[] | undefined> {
        const name = filePath.replace(/^.*[\\/]/, '').toLowerCase();
        this.ownerAsks.push(name);
        return [...this.files].filter(([, list]) => list.includes(name)).map(([project]) => project);
    }
}

/** "Alpha > Procedures > BrowseOrders": the row and everything above it. */
const trail = (tree: ProjectContentsTree, node: ViewNode | undefined): string => {
    const labels: string[] = [];
    for (let at = node; at; at = tree.parentOf(at)) labels.unshift(at.label);
    return labels.join(' > ');
};

suite('Procedures and Classes view follows the editor (#914)', () => {
    let source: StubSource;
    let tree: ProjectContentsTree;
    const open = async (name: string) => tree.children(tree.roots().find(n => n.label === name)!);
    const at = async (file: string, line: number) => trail(tree, await tree.locate(SRC + file, line));

    setup(() => {
        source = new StubSource();
        tree = new ProjectContentsTree(source);
        tree.roots();
    });

    suite('in a project already expanded', () => {
        setup(async () => { await open('Alpha'); source.asked = []; });

        test('the cursor on a procedure line finds that procedure', async () => {
            assert.strictEqual(await at('orders.clw', 40), 'Alpha > Procedures > BrowseOrders');
        });

        test('the cursor inside a procedure finds the nearest one above', async () => {
            assert.strictEqual(await at('orders.clw', 299), 'Alpha > Procedures > BrowseOrders > ThisWindow > Kill');
            assert.strictEqual(await at('orders.clw', 300), 'Alpha > Procedures > UpdateOrder');
            assert.strictEqual(await at('orders.clw', 9999), 'Alpha > Procedures > UpdateOrder');
        });

        test("a class declared in a procedure does not claim the procedure's own code", async () => {
            // Line 45 is the CLASS line; the procedure's code runs on below it to the first method body.
            assert.strictEqual(await at('orders.clw', 45), 'Alpha > Procedures > BrowseOrders');
            assert.strictEqual(await at('orders.clw', 119), 'Alpha > Procedures > BrowseOrders');
        });

        test('the cursor inside a method body finds the method, under its class', async () => {
            assert.strictEqual(await at('orders.clw', 130), 'Alpha > Procedures > BrowseOrders > ThisWindow > Init');
            assert.strictEqual(await at('invoice.clw', 30), 'Alpha > Classes > InvoiceWriter > Open');
            assert.strictEqual(await at('invoice.clw', 60), 'Alpha > Classes > InvoiceWriter > Close');
        });

        test('the cursor in a module-level class declaration finds the class', async () => {
            assert.strictEqual(await at('invoice.inc', 12), 'Alpha > Classes > InvoiceWriter');
        });

        test('above the first entry of a file there is nothing to find', async () => {
            assert.strictEqual(await tree.locate(SRC + 'orders.clw', 39), undefined);
            assert.strictEqual(await tree.locate(SRC + 'invoice.inc', 6), undefined);
        });

        test('the file is matched whatever its case and slashes', async () => {
            assert.strictEqual(trail(tree, await tree.locate('c:/work/src/ORDERS.CLW', 40)), 'Alpha > Procedures > BrowseOrders');
        });

        test('nothing is asked of the server for a file an expanded project lists', async () => {
            await at('orders.clw', 130);
            assert.deepStrictEqual(source.asked, []);
        });

        test('a file both projects compile is found in the one already expanded', async () => {
            await open('Beta');
            source.asked = [];
            assert.strictEqual(await at('shared.clw', 8), 'Beta > Shared');
            assert.deepStrictEqual(source.asked, []);
        });
    });

    suite('in a project not yet expanded', () => {
        test('the project that lists the file is fetched, and only that one', async () => {
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Main');
            assert.deepStrictEqual(source.asked, [BETA]);
        });

        test('the fetched rows are the ones the view is then given: nothing is asked twice', async () => {
            const found = await tree.locate(SRC + 'beta.clw', 15);
            const rows = await open('Beta');
            assert.ok(rows.includes(found!), 'the located row is one of the project rows');
            assert.deepStrictEqual(source.asked, [BETA]);
        });

        test('a file no project lists asks nothing and finds nothing', async () => {
            assert.strictEqual(await tree.locate(SRC + 'elsewhere.clw', 3), undefined);
            assert.deepStrictEqual(source.asked, []);
        });

        test('of several projects that list the file, the first by name is fetched', async () => {
            await at('shared.clw', 8);
            assert.deepStrictEqual(source.asked, [ALPHA]);
        });

        test('a project still indexing finds nothing, and is not kept as answered', async () => {
            source.answers.set(BETA, { status: 'indexing', procedures: [], classes: [] });
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            source.answers.set(BETA, BETA_ROWS);
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Main');
        });

        test('a source with no file lists finds nothing outside the expanded projects', async () => {
            (source as { ownersOf?: unknown }).ownersOf = undefined;
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            assert.deepStrictEqual(source.asked, []);
        });
    });

    // The source's answer costs a request to the server, and a cursor resting where no expanded
    // project has a row asks on every move.
    suite('the projects that hold a file', () => {
        const indexing: ProjectContentsResult = { status: 'indexing', procedures: [], classes: [] };

        test('are asked for once per file: the answer is remembered', async () => {
            source.answers.set(BETA, indexing); // no rows are kept, so each lookup needs the owners again
            await tree.locate(SRC + 'beta.clw', 15);
            await tree.locate('c:/work/src/BETA.CLW', 20);
            assert.deepStrictEqual(source.ownerAsks, ['beta.clw']);
            assert.deepStrictEqual(source.asked, [BETA, BETA], 'the remembered owner is still fetched');
        });

        // A source file added to a project nobody has expanded sends no notice, so "none" kept
        // would stay wrong for good.
        test('a file no project holds is asked about again: only a project is remembered', async () => {
            await tree.locate(SRC + 'elsewhere.clw', 3);
            await tree.locate(SRC + 'elsewhere.clw', 9);
            assert.deepStrictEqual(source.ownerAsks, ['elsewhere.clw', 'elsewhere.clw']);
        });

        test('a file that joins a project is followed at the next lookup, with no notice in between', async () => {
            assert.strictEqual(await tree.locate(SRC + 'elsewhere.clw', 3), undefined);
            source.files.get(BETA)!.push('elsewhere.clw');
            source.answers.set(BETA, ready({ procedures: [entry('Added', 'elsewhere.clw', 1)] }));
            assert.strictEqual(await at('elsewhere.clw', 3), 'Beta > Added');
            assert.deepStrictEqual(source.asked, [BETA]);
        });

        test('nothing is asked for a file an expanded project has a row in', async () => {
            await open('Alpha');
            await at('orders.clw', 130);
            assert.deepStrictEqual(source.ownerAsks, []);
        });

        test('a change notice for any project forgets the answers, an unexpanded project included', async () => {
            source.answers.set(BETA, indexing);
            await tree.locate(SRC + 'beta.clw', 15);
            tree.projectChanged(ALPHA); // never expanded, and not the project that holds the file
            await tree.locate(SRC + 'beta.clw', 15);
            assert.deepStrictEqual(source.ownerAsks, ['beta.clw', 'beta.clw']);
        });

        test('a solution with other projects forgets the answers', async () => {
            source.answers.set(BETA, indexing);
            await tree.locate(SRC + 'beta.clw', 15);
            source.projects = () => [{ name: 'Beta', projectPath: BETA }];
            assert.strictEqual(tree.solutionChanged(), true);
            tree.roots();
            await tree.locate(SRC + 'beta.clw', 15);
            assert.deepStrictEqual(source.ownerAsks, ['beta.clw', 'beta.clw']);
        });

        test('the Solution View repainting with the same projects keeps the answers', async () => {
            source.answers.set(BETA, indexing);
            await tree.locate(SRC + 'beta.clw', 15);
            assert.strictEqual(tree.solutionChanged(), false);
            tree.roots();
            await tree.locate(SRC + 'beta.clw', 15);
            assert.deepStrictEqual(source.ownerAsks, ['beta.clw']);
        });

        test('a source that cannot say yet is asked again: not known is not remembered as none', async () => {
            const ownersOf = source.ownersOf.bind(source);
            source.ownersOf = async () => undefined;
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            assert.deepStrictEqual(source.asked, []);
            source.ownersOf = ownersOf;
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Main');
        });

        test('a failed ask finds nothing, is not an error, and is asked again', async () => {
            const ownersOf = source.ownersOf.bind(source);
            source.ownersOf = async () => { throw new Error('server stopped'); };
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            source.ownersOf = ownersOf;
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Main');
        });

        test('a solution that changes while the owners are asked for finds nothing and fetches nothing', async () => {
            const ownersOf = source.ownersOf.bind(source);
            source.ownersOf = async filePath => {
                source.projects = () => [{ name: 'Beta', projectPath: BETA }];
                tree.solutionChanged();
                tree.roots(); // the view has listed the new solution, which has a project of the same path
                return ownersOf(filePath);
            };
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            assert.deepStrictEqual(source.asked, []);
            source.ownersOf = ownersOf;
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Main', 'and the old answer was not remembered');
            assert.deepStrictEqual(source.ownerAsks, ['beta.clw', 'beta.clw']);
        });

        test('an answer that a change notice overtook is used once and not remembered', async () => {
            source.answers.set(BETA, indexing);
            const ownersOf = source.ownersOf.bind(source);
            source.ownersOf = async filePath => {
                const answer = await ownersOf(filePath);
                tree.projectChanged(ALPHA);
                return answer;
            };
            await tree.locate(SRC + 'beta.clw', 15);
            assert.deepStrictEqual(source.asked, [BETA], 'used for this lookup');
            source.ownersOf = ownersOf;
            await tree.locate(SRC + 'beta.clw', 15);
            assert.deepStrictEqual(source.ownerAsks, ['beta.clw', 'beta.clw']);
        });

        // The answer the fetch brings is dropped when a notice arrives for that project meanwhile,
        // and the follower does not come back for this move.
        test('a change notice for the project while it is fetched: it is fetched once more, and the row is from that answer', async () => {
            const fetch = source.fetch.bind(source);
            source.fetch = async projectPath => {
                const answer = await fetch(projectPath);
                if (source.asked.length === 1) {
                    tree.projectChanged(BETA);
                    source.answers.set(BETA, ready({ procedures: [entry('Renamed', 'beta.clw', 10)] }));
                }
                return answer;
            };
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Renamed');
            assert.deepStrictEqual(source.asked, [BETA, BETA]);
        });

        test('a change notice during every fetch: two fetches and no more', async () => {
            const fetch = source.fetch.bind(source);
            source.fetch = async projectPath => {
                const answer = await fetch(projectPath);
                tree.projectChanged(BETA);
                return answer;
            };
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            assert.deepStrictEqual(source.asked, [BETA, BETA]);
        });

        test('a project still indexing is not fetched a second time for the same move', async () => {
            source.answers.set(BETA, indexing);
            assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
            assert.deepStrictEqual(source.asked, [BETA]);
        });

        test('a project expanded while the owners are asked for is searched, not fetched again', async () => {
            const ownersOf = source.ownersOf.bind(source);
            source.ownersOf = async filePath => {
                await open('Beta');
                return ownersOf(filePath);
            };
            assert.strictEqual(await at('beta.clw', 15), 'Beta > Main');
            assert.deepStrictEqual(source.asked, [BETA]);
        });
    });

    test('before the view has listed any project, nothing is found and the tree is not started behind its back', async () => {
        const fresh = new ProjectContentsTree(source);
        assert.strictEqual(await fresh.locate(SRC + 'beta.clw', 15), undefined);
        assert.deepStrictEqual(source.asked, []);
        assert.strictEqual(fresh.solutionChanged(), true, 'the projects are still news to the view');
    });

    test('an expanded project that lists the file settles it: no second project is fetched for the same file', async () => {
        await open('Alpha'); // lists shared.clw and has no entry in it
        source.asked = [];
        assert.strictEqual(await tree.locate(SRC + 'shared.clw', 8), undefined);
        assert.deepStrictEqual(source.asked, []);
    });

    test('a solution that changes while a project is being fetched finds nothing in the old rows', async () => {
        const fetch = source.fetch.bind(source);
        source.fetch = async projectPath => {
            source.projects = () => [{ name: 'Beta', projectPath: BETA }];
            tree.solutionChanged();
            return fetch(projectPath);
        };
        assert.strictEqual(await tree.locate(SRC + 'beta.clw', 15), undefined);
    });

    test('a project fetched for the cursor has counts its row was not drawn with, until it is drawn again', async () => {
        const beta = tree.roots().find(n => n.label === 'Beta')!;
        tree.drew(beta);
        const found = (await tree.locate(SRC + 'beta.clw', 15))!;
        assert.strictEqual(tree.projectOf(found), beta);
        assert.strictEqual(tree.stale(beta), true);
        tree.drew(beta);
        assert.strictEqual(tree.stale(beta), false);
    });

    test('a change notice forgets the old rows: the row found afterwards is a new one', async () => {
        await open('Alpha');
        const before = await tree.locate(SRC + 'orders.clw', 40);
        tree.projectChanged(ALPHA);
        const after = await tree.locate(SRC + 'orders.clw', 40);
        assert.strictEqual(trail(tree, after), 'Alpha > Procedures > BrowseOrders');
        assert.notStrictEqual(after, before);
    });

    suite('the follower', () => {
        let host: FollowHost & { shown: string[]; isVisible: boolean; isEnabled: boolean; selection?: ViewNode; failReveal?: boolean };
        let timers: (() => void)[];
        let follower: EditorFollower;
        const settle = async () => {
            while (timers.length) timers.shift()!();
            for (let i = 0; i < 10; i++) await Promise.resolve();
        };

        setup(async () => {
            await open('Alpha');
            source.asked = [];
            timers = [];
            host = {
                shown: [], isVisible: true, isEnabled: true,
                visible() { return this.isVisible; },
                enabled() { return this.isEnabled; },
                selected() { return this.selection; },
                async reveal(node: ViewNode) {
                    if (this.failReveal) throw new Error('row gone');
                    this.shown.push(trail(tree, node));
                    this.selection = node;
                }
            };
            follower = new EditorFollower(tree, host, 250,
                run => { timers.push(run); return run; },
                handle => { timers = timers.filter(t => t !== handle); });
        });

        test('a cursor move reveals the row it is in, after the delay and not before', async () => {
            follower.moved(SRC + 'orders.clw', 130);
            for (let i = 0; i < 10; i++) await Promise.resolve();
            assert.deepStrictEqual(host.shown, []);
            await settle();
            assert.deepStrictEqual(host.shown, ['Alpha > Procedures > BrowseOrders > ThisWindow > Init']);
        });

        test('moves in quick succession reveal only the last', async () => {
            follower.moved(SRC + 'orders.clw', 40);
            follower.moved(SRC + 'orders.clw', 130);
            follower.moved(SRC + 'orders.clw', 300);
            await settle();
            assert.deepStrictEqual(host.shown, ['Alpha > Procedures > UpdateOrder']);
        });

        test('a hidden view asks the server nothing and reveals nothing', async () => {
            host.isVisible = false;
            follower.moved(SRC + 'beta.clw', 15);
            await settle();
            assert.deepStrictEqual(host.shown, []);
            assert.deepStrictEqual(source.asked, []);
        });

        test('with the setting off nothing is asked or revealed', async () => {
            host.isEnabled = false;
            follower.moved(SRC + 'beta.clw', 15);
            await settle();
            assert.deepStrictEqual(host.shown, []);
            assert.deepStrictEqual(source.asked, []);
        });

        test('a move within the row already selected reveals nothing again', async () => {
            follower.moved(SRC + 'orders.clw', 130);
            await settle();
            follower.moved(SRC + 'orders.clw', 140);
            await settle();
            assert.strictEqual(host.shown.length, 1);
        });

        test('a click on a row that opens the same place as another keeps the clicked row', async () => {
            // Beta's Shared and a row of Alpha could open one line; the clicked one must stay.
            await open('Beta');
            const clicked = (await tree.locate(SRC + 'shared.clw', 5))!;
            host.selection = { ...clicked, label: 'the clicked twin' };
            follower.moved(SRC + 'shared.clw', 5);
            await settle();
            assert.deepStrictEqual(host.shown, []);
        });

        test('a click on a class declared in a procedure keeps the class: its procedure is not selected instead', async () => {
            // The class row opens line 45, which the lookup gives to the procedure around it.
            const procedure = (await tree.locate(SRC + 'orders.clw', 45))!;
            host.selection = (await tree.children(procedure)).find(n => n.label === 'ThisWindow');
            follower.moved(SRC + 'orders.clw', 45);
            await settle();
            assert.deepStrictEqual(host.shown, []);
            follower.moved(SRC + 'orders.clw', 46);
            await settle();
            assert.deepStrictEqual(host.shown, ['Alpha > Procedures > BrowseOrders'], 'moving off the line follows again');
        });

        test('no editor, or one with no file, changes nothing', async () => {
            follower.moved(SRC + 'orders.clw', 40);
            follower.moved(undefined, 0);
            await settle();
            assert.deepStrictEqual(host.shown, []);
        });

        test('a row that is gone by the time it is revealed is not an error', async () => {
            host.failReveal = true;
            follower.moved(SRC + 'orders.clw', 40);
            await settle();
            assert.deepStrictEqual(host.shown, []);
        });

        test('a reveal that fails is tried once more, with the row looked up again', async () => {
            let calls = 0;
            const reveal = host.reveal.bind(host);
            host.reveal = async node => { if (++calls === 1) throw new Error('rows replaced'); return reveal(node); };
            follower.moved(SRC + 'orders.clw', 40);
            await settle();
            assert.strictEqual(calls, 2);
            assert.deepStrictEqual(host.shown, ['Alpha > Procedures > BrowseOrders']);
        });

        test('a reveal that keeps failing is tried twice and no more', async () => {
            let calls = 0;
            host.reveal = async () => { calls++; throw new Error('rows replaced'); };
            follower.moved(SRC + 'orders.clw', 40);
            await settle();
            assert.strictEqual(calls, 2);
        });

        test('nothing is revealed after it is disposed', async () => {
            follower.moved(SRC + 'orders.clw', 40);
            follower.dispose();
            await settle();
            assert.deepStrictEqual(host.shown, []);
        });
    });

    suite('wiring', () => {
        const root = (() => {
            let dir = __dirname;
            while (dir !== path.dirname(dir)) {
                if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'client'))) return dir;
                dir = path.dirname(dir);
            }
            throw new Error('project root not found');
        })();
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        const manager = fs.readFileSync(path.join(root, 'client', 'src', 'views', 'ViewManager.ts'), 'utf8');

        test('the setting is contributed, on by default', () => {
            const groups: { properties: Record<string, { type: string; default: unknown }> }[] = [].concat(pkg.contributes.configuration);
            const setting = groups.map(g => g.properties['clarion.projectContents.followEditor']).find(Boolean);
            assert.ok(setting, 'clarion.projectContents.followEditor is contributed');
            assert.strictEqual(setting!.type, 'boolean');
            assert.strictEqual(setting!.default, true);
        });

        // The client holds no source lists: SolutionCache's projects come without their files.
        test('the live source asks the server which projects hold a file, and reads no source list of its own', () => {
            const provider = fs.readFileSync(path.join(root, 'client', 'src', 'views', 'ProjectContentsViewProvider.ts'), 'utf8');
            assert.ok(/sendRequest<[^>]+>\(PROJECT_CONTENTS_OWNERS_REQUEST/.test(provider), 'the request is sent');
            assert.ok(!/sourceFiles/.test(provider), 'no project source list is read on the client');
        });

        test('the view follows tab changes, cursor moves and its own becoming visible', () => {
            assert.ok(/onDidChangeActiveTextEditor\(/.test(manager), 'tab changes');
            assert.ok(/onDidChangeTextEditorSelection\(/.test(manager), 'cursor moves');
            assert.ok(/onDidChangeVisibility\(/.test(manager), 'the view becoming visible');
            assert.ok(/new EditorFollower\(/.test(manager), 'through the follower');
        });
    });
});
