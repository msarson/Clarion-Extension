import * as assert from 'assert';
import { ProjectContentsResult } from '../../../common/projectContents';
import { itemOf, openEntry, ProjectContentsSource, ProjectContentsTree, ViewNode } from '../views/ProjectContentsTree';

/**
 * #911 - the Procedures and Classes view, as the rows it shows. The tree is built against the
 * #910 contract through a stubbed source: no server, no editor.
 */
const ALPHA = 'C:\\Work\\Alpha\\Alpha.cwproj';
const BETA = 'C:\\Work\\Beta\\Beta.cwproj';
const GAMMA = 'C:\\Work\\Gamma\\Gamma.cwproj';

const entry = (name: string, file: string, line: number) => ({ name, filePath: `C:\\Work\\Src\\${file}`, line });
const ready = (over: Partial<ProjectContentsResult>): ProjectContentsResult =>
    ({ status: 'ready', procedures: [], classes: [], ...over });

const BOTH = ready({
    procedures: [entry('BrowseOrders', 'orders.clw', 41), entry('UpdateOrder', 'orders.clw', 310)],
    classes: [{ ...entry('InvoiceWriter', 'invoice.inc', 7), methods: [entry('Close', 'invoice.clw', 60), entry('Open', 'invoice.clw', 22)] }]
});

class StubSource implements ProjectContentsSource {
    public asked: string[] = [];
    public answers = new Map<string, ProjectContentsResult>();
    public list = [
        { name: 'gamma', projectPath: GAMMA },
        { name: 'Alpha', projectPath: ALPHA },
        { name: 'beta', projectPath: BETA }
    ];
    projects() { return this.list; }
    async fetch(projectPath: string): Promise<ProjectContentsResult> {
        this.asked.push(projectPath);
        const answer = this.answers.get(projectPath);
        if (!answer) throw new Error('no such request');
        return answer;
    }
}

const labels = (nodes: ViewNode[]) => nodes.map(n => n.label);
const project = (tree: ProjectContentsTree, name: string) => tree.roots().find(n => n.label === name)!;

suite('Procedures and Classes view (#911)', () => {
    let source: StubSource;
    let tree: ProjectContentsTree;
    setup(() => {
        source = new StubSource();
        tree = new ProjectContentsTree(source);
    });

    test('the top level is the projects, sorted by name, collapsed, and nothing is fetched', () => {
        const roots = tree.roots();
        assert.deepStrictEqual(labels(roots), ['Alpha', 'beta', 'gamma']);
        assert.ok(roots.every(n => n.kind === 'project' && n.collapsible === 'collapsed'));
        assert.ok(roots.every(n => n.description === undefined), 'no counts before a project is opened');
        assert.deepStrictEqual(source.asked, []);
    });

    test('a project is fetched when it is expanded, once, and only that project', async () => {
        source.answers.set(ALPHA, BOTH);
        await tree.children(project(tree, 'Alpha'));
        await tree.children(project(tree, 'Alpha'));
        assert.deepStrictEqual(source.asked, [ALPHA]);
    });

    test('an opened project describes itself by its counts', async () => {
        source.answers.set(ALPHA, BOTH);
        source.answers.set(BETA, ready({ procedures: [entry('Main', 'main.clw', 3)] }));
        source.answers.set(GAMMA, ready({ classes: [{ ...entry('A', 'a.inc', 1), methods: [] }, { ...entry('B', 'b.inc', 1), methods: [] }] }));
        for (const name of ['Alpha', 'beta', 'gamma']) await tree.children(project(tree, name));
        assert.strictEqual(project(tree, 'Alpha').description, '1 class, 2 procedures');
        assert.strictEqual(project(tree, 'beta').description, '1 procedure');
        assert.strictEqual(project(tree, 'gamma').description, '2 classes');
    });

    test('a project with both kinds shows a Classes group and a Procedures group', async () => {
        source.answers.set(ALPHA, BOTH);
        const groups = await tree.children(project(tree, 'Alpha'));
        assert.deepStrictEqual(labels(groups), ['Classes', 'Procedures']);
        assert.ok(groups.every(g => g.kind === 'group' && g.collapsible === 'expanded'));
        assert.deepStrictEqual(labels(await tree.children(groups[0])), ['InvoiceWriter']);
        assert.deepStrictEqual(labels(await tree.children(groups[1])), ['BrowseOrders', 'UpdateOrder']);
    });

    test('a project with one kind shows its entries with no group', async () => {
        source.answers.set(BETA, ready({ procedures: [entry('Main', 'main.clw', 3), entry('Setup', 'main.clw', 90)] }));
        const rows = await tree.children(project(tree, 'beta'));
        assert.deepStrictEqual(rows.map(r => [r.kind, r.label]), [['procedure', 'Main'], ['procedure', 'Setup']]);
    });

    test('a project with neither says so, and so does one the server does not know', async () => {
        source.answers.set(BETA, ready({}));
        source.answers.set(GAMMA, { status: 'unknownProject', procedures: [], classes: [] });
        for (const name of ['beta', 'gamma']) {
            const rows = await tree.children(project(tree, name));
            assert.deepStrictEqual(rows.map(r => [r.kind, r.label, r.collapsible]), [['message', 'No procedures or classes', 'none']]);
            assert.strictEqual(rows[0].target, undefined, 'a message row opens nothing');
        }
    });

    test('a class expands to its methods; an entry shows its file, its place and its icon', async () => {
        source.answers.set(ALPHA, BOTH);
        const [classes, procedures] = await tree.children(project(tree, 'Alpha'));
        const [cls] = await tree.children(classes);
        assert.strictEqual(cls.collapsible, 'collapsed');
        assert.strictEqual(cls.icon, 'symbol-class');
        assert.strictEqual(cls.description, 'invoice.inc');
        assert.strictEqual(cls.tooltip, 'C:\\Work\\Src\\invoice.inc, line 8');

        const methods = await tree.children(cls);
        assert.deepStrictEqual(labels(methods), ['Close', 'Open']);
        assert.ok(methods.every(m => m.kind === 'method' && m.icon === 'symbol-method' && m.collapsible === 'none'));
        assert.strictEqual(methods[1].description, 'invoice.clw');

        const [browse] = await tree.children(procedures);
        assert.strictEqual(browse.icon, 'symbol-function');
        assert.strictEqual(browse.description, 'orders.clw');
        assert.strictEqual(browse.tooltip, 'C:\\Work\\Src\\orders.clw, line 42');
    });

    test('a class with no methods does not expand', async () => {
        source.answers.set(GAMMA, ready({ classes: [{ ...entry('Bare', 'bare.inc', 4), methods: [] }] }));
        const [cls] = await tree.children(project(tree, 'gamma'));
        assert.strictEqual(cls.collapsible, 'none');
    });

    test('clicking an entry opens its file at its line', async () => {
        source.answers.set(ALPHA, BOTH);
        const [classes, procedures] = await tree.children(project(tree, 'Alpha'));
        const [cls] = await tree.children(classes);
        const [, open] = await tree.children(cls);
        const [, update] = await tree.children(procedures);
        assert.deepStrictEqual(cls.target, { filePath: 'C:\\Work\\Src\\invoice.inc', line: 7 });
        assert.deepStrictEqual(open.target, { filePath: 'C:\\Work\\Src\\invoice.clw', line: 22 });
        assert.deepStrictEqual(update.target, { filePath: 'C:\\Work\\Src\\orders.clw', line: 310 });
        assert.strictEqual(project(tree, 'Alpha').target, undefined, 'a project row opens nothing');
        assert.strictEqual(classes.target, undefined, 'a group row opens nothing');
    });

    test('while the server is indexing there is one row, and no counts', async () => {
        source.answers.set(ALPHA, { status: 'indexing', procedures: [], classes: [] });
        const rows = await tree.children(project(tree, 'Alpha'));
        assert.deepStrictEqual(rows.map(r => [r.kind, r.label]), [['message', 'Still indexing the solution\u2026']]);
        assert.strictEqual(project(tree, 'Alpha').description, undefined);
    });

    test('a change notice refreshes that project only, and replaces the indexing row', async () => {
        source.answers.set(ALPHA, { status: 'indexing', procedures: [], classes: [] });
        source.answers.set(BETA, ready({ procedures: [entry('Main', 'main.clw', 3)] }));
        await tree.children(project(tree, 'Alpha'));
        await tree.children(project(tree, 'beta'));
        source.asked = [];

        source.answers.set(ALPHA, BOTH);
        // The server's spelling of the path need not match the client's.
        const stale = tree.projectChanged('c:/work/alpha/ALPHA.cwproj');
        assert.strictEqual(stale, project(tree, 'Alpha'), 'the node to repaint is the project itself');

        assert.deepStrictEqual(labels(await tree.children(stale!)), ['Classes', 'Procedures']);
        await tree.children(project(tree, 'beta'));
        assert.deepStrictEqual(source.asked, [ALPHA], 'the other project keeps what it had');
        assert.strictEqual(project(tree, 'Alpha').description, '1 class, 2 procedures');
    });

    test('a change notice for a project that was never opened asks for nothing', () => {
        assert.strictEqual(tree.projectChanged(GAMMA), undefined);
        assert.strictEqual(tree.projectChanged('C:\\Elsewhere\\Other.cwproj'), undefined);
        assert.deepStrictEqual(source.asked, []);
    });

    test('a request that fails says so and is asked again next time', async () => {
        const rows = await tree.children(project(tree, 'Alpha'));
        assert.deepStrictEqual(rows.map(r => [r.kind, r.label]), [['message', 'Could not list this project']]);
        source.answers.set(ALPHA, BOTH);
        assert.deepStrictEqual(labels(await tree.children(project(tree, 'Alpha'))), ['Classes', 'Procedures']);
    });

    test('projects still waiting for an answer are the ones to ask again when the solution settles', async () => {
        source.answers.set(ALPHA, { status: 'indexing', procedures: [], classes: [] });
        source.answers.set(BETA, ready({ procedures: [entry('Main', 'main.clw', 3)] }));
        tree.roots();
        assert.deepStrictEqual(tree.toAskAgain(), [], 'a project nobody opened is not waiting');
        await tree.children(project(tree, 'Alpha'));
        await tree.children(project(tree, 'beta'));
        assert.deepStrictEqual(labels(tree.toAskAgain()), ['Alpha']);
        assert.deepStrictEqual(labels(tree.toAskAgain()), ['Alpha'], 'an indexing project is asked on every repaint');
    });

    test('a project whose request failed is asked again once, not on every repaint', async () => {
        await tree.children(project(tree, 'gamma')); // the request fails
        assert.deepStrictEqual(labels(tree.toAskAgain()), ['gamma'], 'one retry');
        await tree.children(project(tree, 'gamma')); // and fails again
        assert.deepStrictEqual(tree.toAskAgain(), [], 'no second retry from a repaint');
        assert.deepStrictEqual(tree.toAskAgain(), []);
        assert.deepStrictEqual(source.asked, [GAMMA, GAMMA]);
    });

    test('a failed project is asked again on its own change notice, and may then retry once more', async () => {
        await tree.children(project(tree, 'gamma'));
        tree.toAskAgain();
        await tree.children(project(tree, 'gamma'));
        assert.deepStrictEqual(tree.toAskAgain(), []);

        const stale = tree.projectChanged(GAMMA);
        assert.strictEqual(stale, project(tree, 'gamma'));
        await tree.children(stale!); // still failing
        assert.deepStrictEqual(labels(tree.toAskAgain()), ['gamma']);
    });

    test('a project that answered after its retry has a retry again when it next fails', async () => {
        await tree.children(project(tree, 'gamma')); // fails
        assert.deepStrictEqual(labels(tree.toAskAgain()), ['gamma']);
        source.answers.set(GAMMA, ready({ procedures: [entry('Main', 'main.clw', 3)] }));
        await tree.children(project(tree, 'gamma')); // the retry answers
        assert.deepStrictEqual(tree.toAskAgain(), [], 'an answered project is not waiting');

        source.answers.delete(GAMMA);
        await tree.children(tree.projectChanged(GAMMA)!); // fails again
        assert.deepStrictEqual(labels(tree.toAskAgain()), ['gamma']);
        assert.deepStrictEqual(tree.toAskAgain(), []);
    });

    test('two projects whose paths differ only in spelling are one project', () => {
        source.list = [
            { name: 'Alpha', projectPath: ALPHA },
            { name: 'Alpha', projectPath: 'c:/work/alpha/alpha.cwproj' },
            { name: 'beta', projectPath: BETA }
        ];
        assert.deepStrictEqual(labels(tree.roots()), ['Alpha', 'beta']);
        assert.strictEqual(tree.solutionChanged(), false, 'the same projects as were just listed');
    });

    test('a project renamed at the same path shows its new name and keeps what was fetched', async () => {
        source.answers.set(ALPHA, BOTH);
        await tree.children(project(tree, 'Alpha'));
        source.list = source.list.map(p => p.projectPath === ALPHA ? { ...p, name: 'Omega' } : p);
        assert.deepStrictEqual(labels(tree.roots()), ['beta', 'gamma', 'Omega']);
        assert.strictEqual(project(tree, 'Omega').description, '1 class, 2 procedures');
        assert.deepStrictEqual(source.asked, [ALPHA]);
    });

    test('a row as the editor shows it: icon, state, identity, and the command a click runs', async () => {
        source.answers.set(ALPHA, BOTH);
        const alpha = project(tree, 'Alpha');
        const [classes] = await tree.children(alpha);
        const [cls] = await tree.children(classes);
        assert.deepStrictEqual(itemOf(cls), {
            label: 'InvoiceWriter',
            collapsible: 'collapsed',
            description: 'invoice.inc',
            tooltip: 'C:\\Work\\Src\\invoice.inc, line 8',
            icon: 'symbol-class',
            id: undefined,
            command: { command: 'clarion.projectContents.open', title: 'Open', arguments: ['C:\\Work\\Src\\invoice.inc', 7] }
        });
        const projectItem = itemOf(alpha);
        assert.strictEqual(projectItem.id, 'project:c:/work/alpha/alpha.cwproj');
        assert.strictEqual(projectItem.command, undefined);
        assert.strictEqual(projectItem.description, '1 class, 2 procedures');
        assert.strictEqual(itemOf(classes).command, undefined);
    });

    test('opening an entry that cannot be opened says which file, and does not throw', async () => {
        const errors: string[] = [];
        const opened: [string, number][] = [];
        await openEntry('C:\\Work\\Src\\orders.clw', 41, {
            open: async (filePath, line) => { opened.push([filePath, line]); },
            showError: text => { errors.push(text); }
        });
        assert.deepStrictEqual(opened, [['C:\\Work\\Src\\orders.clw', 41]]);
        assert.strictEqual(errors.length, 0);

        await openEntry('C:\\Work\\Src\\gone.clw', 3, {
            open: async () => { throw new Error('cannot open file'); },
            showError: text => { errors.push(text); }
        });
        assert.deepStrictEqual(errors, ['Could not open C:\\Work\\Src\\gone.clw']);
    });

    test('a different solution starts again; the same one keeps what was fetched', async () => {
        source.answers.set(ALPHA, BOTH);
        await tree.children(project(tree, 'Alpha'));
        assert.strictEqual(tree.solutionChanged(), false, 'same projects: nothing to redo');
        assert.strictEqual(project(tree, 'Alpha').description, '1 class, 2 procedures');

        source.list = [{ name: 'Alpha', projectPath: ALPHA }, { name: 'Delta', projectPath: 'C:\\Work\\Delta\\Delta.cwproj' }];
        assert.strictEqual(tree.solutionChanged(), true);
        assert.deepStrictEqual(labels(tree.roots()), ['Alpha', 'Delta']);
        assert.strictEqual(project(tree, 'Alpha').description, undefined);
        await tree.children(project(tree, 'Alpha'));
        assert.deepStrictEqual(source.asked, [ALPHA, ALPHA]);
    });
});
