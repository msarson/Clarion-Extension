/**
 * #927 - a bare call to a built-in name is the built-in, not a method of a library class that
 * happens to be spelled the same.
 *
 * A library header declared its class with the header continued over lines, the MODULE
 * attribute first on a continuation line:
 *
 *     ScrollType  CLASS,TYPE,THREAD|
 *                   MODULE('ScrollLib.clw'), |
 *                   LINK('ScrollLib.clw')
 *     Disable       PROCEDURE(LONG arrows=0)
 *                 END
 *
 * The procedure index read that continuation line as a MODULE structure opening, so every
 * member prototype of the class was indexed as a MODULE procedure, and the class's END closed
 * the "MODULE" and left the class open to the end of the file. A bare `DISABLE(?Ok)` then
 * went, by Go to Definition, to the method prototype `Disable`; hover still showed the built-in;
 * and Find All References listed every `DISABLE(` it searched under that method, and not
 * always the one it was asked at.
 *
 * Guards: a method call still reaches the method, a MAP procedure spelled like a built-in still
 * wins over the built-in, and a real MODULE after a continued line still opens.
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
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { SolutionManager } from '../solution/solutionManager';
import { StructureDeclarationIndexer, scanSourceForProcedures } from '../utils/StructureDeclarationIndexer';
import { classifyAgreement, definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';

const holder = SolutionManager as unknown as { instance: SolutionManager | null };

const LIB_INC = [
    'ScrollType  CLASS,TYPE,THREAD|',                   // 0
    '              MODULE(\'ScrollLib.clw\'), |',       // 1
    '              LINK(\'ScrollLib.clw\')',            // 2
    'Init          PROCEDURE()',                        // 3
    'Disable       PROCEDURE(LONG arrows=0)',           // 4
    'Hide          PROCEDURE(BYTE hideIt=1)',           // 5
    '            END',                                  // 6
    '  MAP',                                            // 7
    '    MODULE(\'ScrollLib.clw\')',                    // 8
    'Enable        PROCEDURE(LONG pFirst)',             // 9
    '    END',                                          // 10
    '  END',                                            // 11
];

const MAIN = [
    '  PROGRAM',                                        // 0
    '  INCLUDE(\'ScrollLib.inc\'),ONCE',                // 1
    '  MAP',                                            // 2
    '  END',                                            // 3
    'Bar       ScrollType',                             // 4
    'Window    WINDOW(\'Test\'),AT(,,100,100)',         // 5
    '            BUTTON(\'Ok\'),AT(1,1),USE(?Ok)',      // 6
    '          END',                                    // 7
    '  CODE',                                           // 8
    '  OPEN(Window)',                                   // 9
    '  DISABLE(?Ok)',                                   // 10
    '  HIDE(?Ok)',                                      // 11
    '  Bar.Disable(1)',                                 // 12
    '  Enable(?Ok)',                                    // 13
    '  DISABLE(?Ok)',                                   // 14
];

const SOURCES: Record<string, string[]> = { 'lib/ScrollLib.inc': LIB_INC, 'app/Main.clw': MAIN };

suite('#927 - a bare call to a built-in name is not a library class method', () => {
    let root: string;
    let doc: TextDocument;
    let savedSm: SolutionManager | null;
    let savedLibsrc: string[];
    const indexer = StructureDeclarationIndexer.getInstance();

    const reset = () => {
        TokenCache.getInstance().clearAllTokens();
        evictIncludeChainIndexes();
        FileRelationshipGraph.getInstance().reset();
        ReferenceCountIndex.getInstance().reset();
        indexer.clearCache();
    };

    setup(async () => {
        setServerInitialized(true);
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'builtin-927-'));
        const dirs = new Set<string>();
        for (const [rel, lines] of Object.entries(SOURCES)) {
            const full = path.join(root, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            dirs.add(path.dirname(full));
            fs.writeFileSync(full, lines.join('\r\n'));
        }
        savedSm = holder.instance;
        savedLibsrc = serverSettings.libsrcPaths;
        reset();
        serverSettings.libsrcPaths = [...dirs];
        holder.instance = null;
        for (const dir of dirs) await indexer.buildIndex(dir);
        doc = TextDocument.create(`file:///${path.join(root, 'app/Main.clw').replace(/\\/g, '/')}`, 'clarion', 1, MAIN.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
    });

    teardown(async () => {
        await (indexer as unknown as { runDeferredValidations(): Promise<void> }).runDeferredValidations();
        holder.instance = savedSm;
        serverSettings.libsrcPaths = savedLibsrc;
        reset();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    });

    const at = (line: number, word: string) => ({ line, character: MAIN[line].indexOf(word) + 1 });
    const show = (uri: string, line: number) => `${path.basename(decodeURIComponent(uri)).toLowerCase()}:${line}`;
    const refsAt = async (line: number, word: string) =>
        ((await new ReferencesProvider().provideReferences(doc, at(line, word), { includeDeclaration: true })) ?? [])
            .map(l => show(l.uri, l.range.start.line)).sort();
    const hoverText = (hover: any): string => {
        const c = hover?.contents;
        return !c ? '' : typeof c === 'string' ? c : c.value ?? '';
    };

    suite('the procedure index', () => {
        test('members of a class whose MODULE attribute is on a continuation line are not procedures', () => {
            const names = scanSourceForProcedures(LIB_INC.join('\r\n'), 'ScrollLib.inc').map(p => `${p.name}:${p.line}`);
            assert.deepStrictEqual(names, ['Enable:9']);
        });

        test('the continuation line of a prototype is not a prototype, and the MODULE after it opens', () => {
            const src = [
                '  MAP',
                'First   PROCEDURE(LONG a), |',
                '          NAME(\'first\')',
                '    MODULE(\'Other.clw\')',
                'Second  PROCEDURE()',
                '    END',
                '  END',
            ];
            const names = scanSourceForProcedures(src.join('\r\n'), 'x.inc').map(p => p.name);
            assert.deepStrictEqual(names, ['First', 'Second']);
        });

        test('a | in a comment or in a string does not continue the line', () => {
            const src = [
                '  MAP',
                'First   PROCEDURE(LONG a) ! was first | second |',
                '    MODULE(\'Other.clw\')',
                'Second  PROCEDURE(),NAME(\'a|\')',
                'Third   PROCEDURE(STRING s), NAME(\'|\')  ! ends in a string |',
                'Fourth  PROCEDURE()',
                '    END',
                '  END',
            ];
            const names = scanSourceForProcedures(src.join('\r\n'), 'x.inc').map(p => p.name);
            assert.deepStrictEqual(names, ['First', 'Second', 'Third', 'Fourth']);
        });

        test('a | followed by a comment continues the line', () => {
            const src = [
                'Odd     CLASS,TYPE, | ! the header goes on',
                '          MODULE(\'Odd.clw\'), |   ! and on',
                '          LINK(\'Odd.clw\')        ! to here |',
                'Close     PROCEDURE()',
                '        END',
                '  MAP',
                '    MODULE(\'Odd.clw\')            ! first on its own line: opens',
                'Fifth   PROCEDURE(LONG a), | ! note',
                '          NAME(\'fifth\')',
                'Sixth   PROCEDURE()',
                '    END',
                '  END',
                'After   PROCEDURE()',
            ];
            const names = scanSourceForProcedures(src.join('\r\n'), 'x.inc').map(p => p.name);
            assert.deepStrictEqual(names, ['Fifth', 'Sixth', 'After']);
        });

        test('a blank line or a comment line after the | does not make the next line a declaration', () => {
            // The compiler joins neither: on Clarion 10.0.12567 a prototype continued with `|`
            // whose next line is blank or holds only a comment is refused at that line
            // (`Expected: <ID> *`). Source that builds never has this shape, so the scan only
            // has to stay quiet on it.
            const src = [
                '  MAP',
                'First   PROCEDURE(LONG a), |',
                '',
                '          NAME(\'first\')',
                'Second  PROCEDURE(LONG a), |',
                '  ! a note between',
                '          DLL(1)',
                'Third   PROCEDURE()',
                '  END',
            ];
            const names = scanSourceForProcedures(src.join('\r\n'), 'x.inc').map(p => p.name);
            assert.deepStrictEqual(names, ['First', 'Second', 'Third']);
        });

        test('a body header continued over two lines is indexed from its first line, in both scans', () => {
            // Compiles on Clarion 10.0.12567.
            const src = [
                '  MEMBER()',
                '  MAP',
                'Sum     PROCEDURE(LONG pA, LONG pB),LONG',
                '  END',
                'Sum     PROCEDURE(LONG pA, |',
                '  LONG pB)',
                '  CODE',
                '  RETURN pA + pB',
                'After   PROCEDURE()',
                '  CODE',
            ];
            const both = scanSourceForProcedures(src.join('\r\n'), 'x.clw').map(p => `${p.name}:${p.line}`);
            assert.deepStrictEqual(both, ['Sum:2', 'Sum:4', 'After:8']);
            const bodies = scanSourceForProcedures(src.join('\r\n'), 'x.clw', { implementationsOnly: true }).map(p => `${p.name}:${p.line}`);
            assert.deepStrictEqual(bodies, ['Sum:4', 'After:8']);
        });

        test('the bodies after such a class are listed by the implementations-only scan', () => {
            const src = [
                '  MEMBER()',
                'Odd     CLASS,TYPE, |',
                '          MODULE(\'Odd.clw\')',
                'Close     PROCEDURE()',
                '        END',
                'Odd.Close PROCEDURE()',
                '  CODE',
                'After   PROCEDURE()',
                '  CODE',
            ];
            const names = scanSourceForProcedures(src.join('\r\n'), 'x.clw', { implementationsOnly: true }).map(p => p.name);
            assert.deepStrictEqual(names, ['Odd.Close', 'After']);
        });

        test('a class header that ends its continuation with the MODULE attribute, then a member', () => {
            const src = [
                'Odd     CLASS,TYPE, |',
                '          MODULE(\'Odd.clw\')',
                'Close     PROCEDURE()',
                '        END',
                'After   PROCEDURE()',
            ];
            const names = scanSourceForProcedures(src.join('\r\n'), 'x.inc').map(p => p.name);
            assert.deepStrictEqual(names, ['After']);
        });
    });

    suite('the bare built-in call', () => {
        for (const [line, word] of [[10, 'DISABLE'], [11, 'HIDE'], [14, 'DISABLE']] as Array<[number, string]>) {
            test(`${word} on line ${line}: hover shows the built-in, Go to Definition and Go to Implementation go nowhere`, async () => {
                const position = at(line, word);
                const hover = await new HoverProvider().provideHover(doc, position);
                const def = await new DefinitionProvider().provideDefinition(doc, position);
                const impl = await new ImplementationProvider().provideImplementation(doc, position);
                assert.ok(new RegExp(`\\*\\*${word}\\*\\*`, 'i').test(hoverText(hover)), `hover: ${hoverText(hover).slice(0, 80)}`);
                assert.deepStrictEqual(hoverLocations(hover), [], 'the built-in card links nowhere');
                assert.deepStrictEqual(definitionLocations(def).map(d => `${path.basename(d.file)}:${d.line}`), []);
                assert.deepStrictEqual(definitionLocations(impl), []);
                assert.strictEqual(classifyAgreement(hover, def), 'no-location');
            });

            test(`${word} on line ${line}: references do not list the class method, nor other calls under it`, async () => {
                assert.deepStrictEqual(await refsAt(line, word), []);
            });
        }
    });

    suite('guards', () => {
        test('a method call of the same name goes to the method', async () => {
            const def = await new DefinitionProvider().provideDefinition(doc, at(12, 'Disable'));
            assert.deepStrictEqual(definitionLocations(def).map(d => `${path.basename(d.file)}:${d.line}`), ['scrolllib.inc:4']);
        });

        test('references of the method hold its call and its prototype, and no bare built-in call', async () => {
            assert.deepStrictEqual(await refsAt(12, 'Disable'), ['main.clw:12', 'scrolllib.inc:4']);
        });

        test('a MODULE procedure spelled like a built-in is the procedure', async () => {
            const position = at(13, 'Enable');
            const def = await new DefinitionProvider().provideDefinition(doc, position);
            assert.deepStrictEqual(definitionLocations(def).map(d => `${path.basename(d.file)}:${d.line}`), ['scrolllib.inc:9']);
            assert.deepStrictEqual(await refsAt(13, 'Enable'), ['main.clw:13', 'scrolllib.inc:9']);
        });
    });
});
