import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { validateMissingImplementations } from '../providers/diagnostics/MapDeclarationDiagnostics';

/**
 * #904: a MAP prototype with the DLL attribute is implemented outside the solution, so the
 * missing-implementation check skips it even inside a source-named MODULE (#292). The check
 * read the attributes after cutting the line at its first `!`, strings included, so
 * `NAME('a!b'),DLL(1)` lost its DLL and was reported as having no implementation.
 */
suite('MapDeclarationDiagnostics: the DLL attribute and the line comment (#904)', () => {
    let dir: string;
    let mainPath: string;

    suiteSetup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue904-'));
        mainPath = path.join(dir, 'Main.clw');
        fs.writeFileSync(mainPath, [
            '  PROGRAM',
            '  MAP',
            "    MODULE('RealMod.clw')",
            "BangDll     PROCEDURE(),NAME('a!b'),DLL(1)",
            "QuoteDll    PROCEDURE(),NAME('it''s!'),DLL",
            'PlainDll    PROCEDURE(),DLL(1)',
            'ContDll     PROCEDURE(LONG a), |   ! the attributes follow',
            "              NAME('c!d'),DLL(1)",
            "CommentDll  PROCEDURE(),NAME('x')  ! not DLL: only a comment says ,DLL",
            'MissingProc PROCEDURE()',
            '    END',
            '  END',
            '  CODE',
            '',
        ].join('\r\n'), 'utf8');
        fs.writeFileSync(path.join(dir, 'RealMod.clw'), [
            "  MEMBER('Main.clw')",
            '  MAP',
            '  END',
            'SomeOtherProc PROCEDURE()',
            '  CODE',
            '',
        ].join('\r\n'), 'utf8');
    });

    suiteTeardown(() => {
        for (const u of TokenCache.getInstance().getAllCachedUris()) {
            if (u.toLowerCase().includes('issue904-')) TokenCache.getInstance().clearTokens(u);
        }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    // The check reads the document split on '\n', so a CRLF file's lines keep their '\r'.
    async function flagged(eol: '\r\n' | '\n'): Promise<string[]> {
        const text = fs.readFileSync(mainPath, 'utf8').replace(/\r\n/g, eol);
        const fwd = mainPath.replace(/\\/g, '/');
        const colon = fwd.indexOf(':');
        const uri = 'file:///' + fwd.slice(0, colon).toLowerCase() + '%3A' + fwd.slice(colon + 1);
        const doc = TextDocument.create(uri, 'clarion', 1, text);
        const diagnostics = await validateMissingImplementations(new ClarionTokenizer(text).tokenize(), doc);
        return ['BangDll', 'QuoteDll', 'PlainDll', 'ContDll', 'CommentDll', 'MissingProc']
            .filter(name => diagnostics.some(d => new RegExp(`\\b${name}\\b`).test(String(d.message))));
    }

    test("LF lines: the DLL after NAME('a!b') is seen", async () => {
        assert.deepStrictEqual(await flagged('\n'), ['CommentDll', 'MissingProc']);
    });

    test('CRLF lines: a ,DLL only in the comment does not exempt the prototype', async () => {
        assert.deepStrictEqual(await flagged('\r\n'), ['CommentDll', 'MissingProc']);
    });
});
