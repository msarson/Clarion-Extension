import * as assert from 'assert';
import { ProjectContentsClass, ProjectContentsProcedure, ProjectContentsResult } from '../../../common/projectContents';
import { ProjectContentsSource, ProjectContentsTree, ViewNode } from '../views/ProjectContentsTree';

/**
 * #911 - a class declared inside a procedure is shown under that procedure, not in the Classes
 * group. A generated app declares its window manager class in every procedure, so a flat list of
 * every class would be the same name over and over.
 */

const PROJECT = 'C:\\Work\\Alpha\\Alpha.cwproj';
const entry = (name: string, file: string, line: number) => ({ name, filePath: `C:\\Work\\Src\\${file}`, line });
const windowClass = (file: string, line: number): ProjectContentsClass =>
    ({ ...entry('ThisWindow', file, line), methods: [entry('Init', file, line + 40), entry('Kill', file, line + 90)] });

const browse: ProjectContentsProcedure = { ...entry('BrowseOrders', 'orders001.clw', 20), classes: [windowClass('orders001.clw', 60)] };
const plain: ProjectContentsProcedure = entry('Helper', 'orders002.clw', 5);

function treeFor(result: ProjectContentsResult): { tree: ProjectContentsTree; project: () => ViewNode } {
    const source: ProjectContentsSource = {
        projects: () => [{ name: 'Alpha', projectPath: PROJECT }],
        fetch: async () => result
    };
    const tree = new ProjectContentsTree(source);
    return { tree, project: () => tree.roots()[0] };
}
const labels = (nodes: ViewNode[]) => nodes.map(n => n.label);

suite('Procedures and Classes view: classes declared in a procedure (#911)', () => {
    test('a procedure with local classes expands to them, and each to its methods', async () => {
        const { tree, project } = treeFor({ status: 'ready', classes: [], procedures: [browse, plain] });
        const [browseRow, plainRow] = await tree.children(project());
        assert.deepStrictEqual([browseRow.kind, browseRow.collapsible], ['procedure', 'collapsed']);
        assert.deepStrictEqual([plainRow.kind, plainRow.collapsible], ['procedure', 'none']);

        const [cls] = await tree.children(browseRow);
        assert.deepStrictEqual([cls.kind, cls.label, cls.icon, cls.collapsible], ['class', 'ThisWindow', 'symbol-class', 'collapsed']);
        assert.deepStrictEqual(cls.target, { filePath: 'C:\\Work\\Src\\orders001.clw', line: 60 });
        const methods = await tree.children(cls);
        assert.deepStrictEqual(labels(methods), ['Init', 'Kill']);
        assert.ok(methods.every(m => m.kind === 'method' && m.icon === 'symbol-method'));
    });

    test('an expandable procedure still opens its own line', async () => {
        const { tree, project } = treeFor({ status: 'ready', classes: [], procedures: [browse] });
        const [browseRow] = await tree.children(project());
        assert.deepStrictEqual(browseRow.target, { filePath: 'C:\\Work\\Src\\orders001.clw', line: 20 });
    });

    test('a local class row reads like any other class row', async () => {
        const { tree, project } = treeFor({ status: 'ready', classes: [], procedures: [browse] });
        const [browseRow] = await tree.children(project());
        const [cls] = await tree.children(browseRow);
        assert.strictEqual(cls.description, 'orders001.clw');
        assert.strictEqual(cls.tooltip, 'C:\\Work\\Src\\orders001.clw, line 61');
        const [init] = await tree.children(cls);
        assert.strictEqual(init.description, 'orders001.clw');
        assert.strictEqual(init.tooltip, 'C:\\Work\\Src\\orders001.clw, line 101');
        assert.deepStrictEqual(init.target, { filePath: 'C:\\Work\\Src\\orders001.clw', line: 100 });
    });

    test('a procedure with an empty list of local classes does not expand', async () => {
        const { tree, project } = treeFor({ status: 'ready', classes: [], procedures: [{ ...plain, classes: [] }] });
        const [row] = await tree.children(project());
        assert.strictEqual(row.collapsible, 'none');
    });

    test('the counts cover module-level classes only', async () => {
        const local = treeFor({ status: 'ready', classes: [], procedures: [browse, plain] });
        await local.tree.children(local.project());
        assert.strictEqual(local.project().description, '2 procedures');

        const both = treeFor({
            status: 'ready',
            classes: [{ ...entry('InvoiceWriter', 'invoice.inc', 7), methods: [] }],
            procedures: [browse, plain]
        });
        await both.tree.children(both.project());
        assert.strictEqual(both.project().description, '1 class, 2 procedures');
    });

    test('local classes make no Classes group: the group holds module-level classes only', async () => {
        const local = treeFor({ status: 'ready', classes: [], procedures: [browse, plain] });
        assert.deepStrictEqual((await local.tree.children(local.project())).map(r => r.kind), ['procedure', 'procedure']);

        const both = treeFor({
            status: 'ready',
            classes: [{ ...entry('InvoiceWriter', 'invoice.inc', 7), methods: [] }],
            procedures: [browse]
        });
        const [classes, procedures] = await both.tree.children(both.project());
        assert.deepStrictEqual(labels(await both.tree.children(classes)), ['InvoiceWriter']);
        assert.deepStrictEqual(labels(await both.tree.children(procedures)), ['BrowseOrders']);
    });

    test('two procedures each declaring a ThisWindow expand to their own', async () => {
        const update: ProjectContentsProcedure = { ...entry('UpdateOrder', 'orders003.clw', 12), classes: [windowClass('orders003.clw', 300)] };
        const { tree, project } = treeFor({ status: 'ready', classes: [], procedures: [browse, update] });
        const [browseRow, updateRow] = await tree.children(project());
        const [browseWindow] = await tree.children(browseRow);
        const [updateWindow] = await tree.children(updateRow);
        assert.deepStrictEqual([browseWindow.label, updateWindow.label], ['ThisWindow', 'ThisWindow']);
        assert.notStrictEqual(browseWindow, updateWindow);
        assert.deepStrictEqual(browseWindow.target, { filePath: 'C:\\Work\\Src\\orders001.clw', line: 60 });
        assert.deepStrictEqual(updateWindow.target, { filePath: 'C:\\Work\\Src\\orders003.clw', line: 300 });
        assert.deepStrictEqual((await tree.children(browseWindow)).map(m => m.target), [
            { filePath: 'C:\\Work\\Src\\orders001.clw', line: 100 },
            { filePath: 'C:\\Work\\Src\\orders001.clw', line: 150 }
        ]);
        assert.deepStrictEqual((await tree.children(updateWindow)).map(m => m.target), [
            { filePath: 'C:\\Work\\Src\\orders003.clw', line: 340 },
            { filePath: 'C:\\Work\\Src\\orders003.clw', line: 390 }
        ]);
    });

    test('two procedures of the same name in different files are two rows, each with its own classes', async () => {
        const first: ProjectContentsProcedure = { ...entry('Main', 'tools001.clw', 8), classes: [windowClass('tools001.clw', 30)] };
        const second: ProjectContentsProcedure = entry('Main', 'tools002.clw', 14);
        const { tree, project } = treeFor({ status: 'ready', classes: [], procedures: [first, second] });
        const rows = await tree.children(project());
        assert.deepStrictEqual(rows.map(r => [r.label, r.description, r.collapsible]), [
            ['Main', 'tools001.clw', 'collapsed'],
            ['Main', 'tools002.clw', 'none']
        ]);
        assert.deepStrictEqual(rows.map(r => r.target), [
            { filePath: 'C:\\Work\\Src\\tools001.clw', line: 8 },
            { filePath: 'C:\\Work\\Src\\tools002.clw', line: 14 }
        ]);
        assert.deepStrictEqual(labels(await tree.children(rows[0])), ['ThisWindow']);
        assert.deepStrictEqual(await tree.children(rows[1]), []);
        assert.strictEqual(project().description, '2 procedures');
    });

    test('a local class named like a module-level class: each is listed where it is declared', async () => {
        const moduleLevel: ProjectContentsClass = { ...entry('ThisWindow', 'shared.inc', 3), methods: [entry('Ask', 'shared.clw', 70)] };
        const { tree, project } = treeFor({ status: 'ready', classes: [moduleLevel], procedures: [browse] });
        const [classes, procedures] = await tree.children(project());
        assert.deepStrictEqual(labels([classes, procedures]), ['Classes', 'Procedures']);

        const [shared, ...others] = await tree.children(classes);
        assert.deepStrictEqual(others, [], 'the local class is not in the Classes group');
        assert.deepStrictEqual(shared.target, { filePath: 'C:\\Work\\Src\\shared.inc', line: 3 });
        assert.deepStrictEqual(labels(await tree.children(shared)), ['Ask']);

        const [browseRow] = await tree.children(procedures);
        const [local] = await tree.children(browseRow);
        assert.deepStrictEqual(local.target, { filePath: 'C:\\Work\\Src\\orders001.clw', line: 60 });
        assert.deepStrictEqual(labels(await tree.children(local)), ['Init', 'Kill']);
        assert.strictEqual(project().description, '1 class, 1 procedure');
    });
});
