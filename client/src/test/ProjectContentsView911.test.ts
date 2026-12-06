import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { PROJECT_CONTENTS_CHANGED, PROJECT_CONTENTS_REQUEST } from '../../../common/projectContents';
import { OPEN_ENTRY_COMMAND, PROJECT_CONTENTS_VIEW_ID } from '../views/ProjectContentsTree';

/**
 * #911 - the Procedures and Classes view is contributed beside the Solution View, and the
 * client is wired to the #910 request and notification by the names both sides share.
 */
const root = (() => {
    let dir = __dirname;
    while (dir !== path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'client'))) return dir;
        dir = path.dirname(dir);
    }
    throw new Error('project root not found');
})();
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const source = (...parts: string[]) => fs.readFileSync(path.join(root, 'client', 'src', ...parts), 'utf8');

suite('Procedures and Classes view contribution (#911)', () => {
    test('the view sits beside the Solution View and shows with a solution open', () => {
        const views: { id: string; name: string; when?: string }[] = pkg.contributes.views.clarionViews;
        assert.deepStrictEqual(views.map(v => v.id), ['solutionView', PROJECT_CONTENTS_VIEW_ID, 'clarionStructureView']);
        const view = views[1];
        assert.strictEqual(view.name, 'Procedures and Classes');
        assert.strictEqual(view.when, 'clarion.solutionOpen');
    });

    test('the request and the notification carry the names #910 gives them', () => {
        assert.strictEqual(PROJECT_CONTENTS_REQUEST, 'clarion/projectContents');
        assert.strictEqual(PROJECT_CONTENTS_CHANGED, 'clarion/projectContentsChanged');
    });

    test('the view is created at activation and its open command is registered', () => {
        assert.ok(/createProjectContentsView\(context\)/.test(source('extension.ts')), 'extension.ts creates the view');
        const manager = source('views', 'ViewManager.ts');
        assert.ok(/createTreeView\(PROJECT_CONTENTS_VIEW_ID/.test(manager), 'ViewManager creates the tree view');
        assert.ok(/subscriptions\.push\(\s*provider,/.test(manager), 'the provider is disposed with the extension');
        assert.ok(/dispose: \(\) => \{ globalProjectContentsProvider = undefined; \}/.test(manager), 'a disposed provider is not kept for the next activation');
        assert.ok(/registerCommand\(OPEN_ENTRY_COMMAND/.test(manager), 'ViewManager registers the open command');
        assert.strictEqual(OPEN_ENTRY_COMMAND, 'clarion.projectContents.open');
    });

    test('the change notification reaches the view', () => {
        assert.ok(/onNotification\(PROJECT_CONTENTS_CHANGED/.test(source('server', 'LanguageServerManager.ts')), 'LanguageServerManager subscribes to the notification');
    });
});
