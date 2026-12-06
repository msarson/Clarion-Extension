import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FileRelationshipGraph } from '../FileRelationshipGraph';

/**
 * #893: getModuleProgram is the module → program lookup with the one-hop shim fallback: a module's
 * own MEMBER edge, or the MEMBER of a shim it INCLUDEs. It does not walk up to includers, so a
 * header included by a module has no program here (getProgramFor does that).
 */
suite('FileRelationshipGraph.getModuleProgram (#893)', () => {
    let dir: string;
    const p = (f: string) => path.join(dir, f);
    const same = (a: string | undefined, b: string) =>
        assert.strictEqual(a && path.normalize(a).toLowerCase(), path.normalize(b).toLowerCase());

    setup(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frg893-'));
        const files: { [f: string]: string } = {
            'app.clw': ['  PROGRAM', '  MAP', '  END', '  CODE'].join('\r\n'),
            'member.clw': ["  MEMBER('app.clw')"].join('\r\n'),
            'browse.clw': ["  INCLUDE('member.clw')", "  INCLUDE('header.inc'),ONCE", 'Browse PROCEDURE', '  CODE'].join('\r\n'),
            'own.clw': ["  MEMBER('app.clw')", 'Own PROCEDURE', '  CODE'].join('\r\n'),
            'header.inc': ['Thing  GROUP,TYPE', 'X        LONG', '       END'].join('\r\n'),
        };
        for (const [f, text] of Object.entries(files)) fs.writeFileSync(p(f), text);
        FileRelationshipGraph.getInstance().reset();
        await FileRelationshipGraph.getInstance().buildInBackground(Object.keys(files).map(p));
    });

    teardown(() => {
        FileRelationshipGraph.getInstance().reset();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('a module with its own MEMBER', () => {
        same(FileRelationshipGraph.getInstance().getModuleProgram(p('own.clw')), p('app.clw'));
    });

    test('a module headed by an INCLUDEd shim, which getProgramFile misses', () => {
        const graph = FileRelationshipGraph.getInstance();
        assert.strictEqual(graph.getProgramFile(p('browse.clw')), undefined);
        same(graph.getModuleProgram(p('browse.clw')), p('app.clw'));
    });

    test('a header the module includes has no program here', () => {
        assert.strictEqual(FileRelationshipGraph.getInstance().getModuleProgram(p('header.inc')), undefined);
    });
});
