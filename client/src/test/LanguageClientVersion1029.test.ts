import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * #1029 — client/package.json asked for vscode-languageclient 12 while the root asked for 10. A
 * release installs the root only and bundled 10; a checkout with client/node_modules bundled 12.
 */
suite('One vscode-languageclient for local and release builds (#1029)', () => {
    const root = path.resolve(__dirname, '../../../..');
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    const NAME = 'vscode-languageclient';

    test('package.json and client/package.json ask for the same version', () => {
        assert.strictEqual(read('client/package.json').dependencies[NAME], read('package.json').dependencies[NAME]);
    });

    test('both lockfiles hold the same version', () => {
        const locked = (file: string) => read(file).packages[`node_modules/${NAME}`].version;
        assert.strictEqual(locked('client/package-lock.json'), locked('package-lock.json'));
    });
});
