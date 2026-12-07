/**
 * #929 - a procedure whose only declaration is its body.
 *
 * No MAP prototype is found for the call (it sits in a file the editor cannot reach, or is
 * missing), and Go to Definition opens the body. Hover showed nothing and Go to
 * Implementation went nowhere. The card is now built from the body's own signature, and
 * Go to Implementation opens the body.
 *
 * The agreement rows are in HoverDefinitionAgreement.test.ts and the indexed-include
 * arrangement in ColonProcedureNavigation922.test.ts; this file pins what the card shows and
 * the neighbours that must not move.
 */
import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { HoverProvider } from '../providers/HoverProvider';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { setServerInitialized } from '../serverState';
import { definitionLocations, hoverLocations } from './support/hoverDefinitionAgreement';

const LINES = [
    '  MEMBER()',                                       // 0
    '  MAP',                                            // 1
    'Known     PROCEDURE(LONG pValue)',                 // 2
    '  END',                                            // 3
    '',                                                 // 4
    'Caller    PROCEDURE()',                            // 5
    'Shadow      LONG',                                 // 6
    '  CODE',                                           // 7
    '  Solo(1)',                                        // 8
    '  Rpt::Solo(2)',                                   // 9
    '  Known(3)',                                       // 10
    '  MESSAGE(Shadow)',                                // 11
    '  Long:One(4)',                                    // 12
    '',                                                 // 13
    'Solo      PROCEDURE(LONG pValue),LONG',            // 14
    '  CODE',                                           // 15
    '  RETURN pValue',                                  // 16
    '',                                                 // 17
    'Rpt::Solo PROCEDURE(LONG pValue)',                 // 18
    '  CODE',                                           // 19
    '',                                                 // 20
    'Known     PROCEDURE(LONG pValue)',                 // 21
    '  CODE',                                           // 22
    '',                                                 // 23
    'Shadow    PROCEDURE()',                            // 24
    '  CODE',                                           // 25
    '',                                                 // 26
    'Long:One  PROCEDURE(LONG pFirst, |',               // 27
    '            <STRING pSecond>)',                    // 28
    '  CODE',                                           // 29
];

suite('#929 - a procedure whose only declaration is its body', () => {
    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/test929/BodyOnly.clw', 'clarion', 1, LINES.join('\r\n'));
    });

    const at = (line: number, word: string) => ({ line, character: LINES[line].indexOf(word) + 1 });
    const text = (hover: any): string => hover?.contents?.value ?? '';
    const lines = (answer: any) => definitionLocations(answer).map(l => l.line);

    for (const [name, call, body] of [['Solo', 8, 14], ['Rpt::Solo', 9, 18]] as Array<[string, number, number]>) {
        test(`${name}: the card shows the body's signature and links the body`, async () => {
            const hover = await new HoverProvider().provideHover(doc, at(call, name));
            assert.ok(text(hover).includes(`**${name}**`), text(hover));
            assert.ok(text(hover).includes('```clarion\n' + LINES[body] + '\n```'), text(hover));
            assert.deepStrictEqual(hoverLocations(hover).map(l => l.line), [body]);
        });

        test(`${name}: Go to Definition and Go to Implementation open the body`, async () => {
            assert.deepStrictEqual(lines(await new DefinitionProvider().provideDefinition(doc, at(call, name))), [body]);
            assert.deepStrictEqual(lines(await new ImplementationProvider().provideImplementation(doc, at(call, name))), [body]);
        });
    }

    test('a signature continued over two lines is shown whole', async () => {
        const hover = await new HoverProvider().provideHover(doc, at(12, 'Long:One'));
        assert.ok(text(hover).includes('```clarion\n' + LINES[27] + '\n' + LINES[28] + '\n```'), text(hover));
    });

    test('guard: a prototyped procedure keeps its card, the prototype then the body', async () => {
        const hover = await new HoverProvider().provideHover(doc, at(10, 'Known'));
        assert.deepStrictEqual(hoverLocations(hover).map(l => l.line), [2, 21]);
        assert.ok(text(hover).includes('```clarion\n' + LINES[2] + '\n```'), text(hover));
        assert.deepStrictEqual(lines(await new ImplementationProvider().provideImplementation(doc, at(10, 'Known'))), [21]);
    });

    test('guard: a local spelled like a body-only procedure is the local', async () => {
        const position = at(11, 'Shadow');
        assert.deepStrictEqual(lines(await new DefinitionProvider().provideDefinition(doc, position)), [6]);
        assert.deepStrictEqual(hoverLocations(await new HoverProvider().provideHover(doc, position)).map(l => l.line), [6]);
        assert.deepStrictEqual(lines(await new ImplementationProvider().provideImplementation(doc, position)), []);
    });

    test('guard: on the body\'s own line Go to Implementation goes nowhere', async () => {
        assert.deepStrictEqual(lines(await new ImplementationProvider().provideImplementation(doc, at(14, 'Solo'))), []);
    });

    test('a cancelled request is not looked up', async () => {
        const cancelled = { isCancellationRequested: true, onCancellationRequested: () => ({ dispose() { /* nothing */ } }) };
        assert.deepStrictEqual(lines(await new ImplementationProvider().provideImplementation(doc, at(8, 'Solo'), cancelled)), []);
    });
});

/**
 * A method spelled like a body-only procedure: `Obj.Solo()` and `SELF.Solo()` are the method,
 * in the card and in Go to Implementation, never the procedure's body.
 */
suite('#929 - a method call is not the body-only procedure of the same name', () => {
    const MEMBER_LINES = [
        '  MEMBER()',                                   // 0
        '  MAP',                                        // 1
        '  END',                                        // 2
        'Thing     CLASS,TYPE',                         // 3
        'Solo        PROCEDURE(LONG n)',                // 4
        'Other       PROCEDURE()',                      // 5
        '          END',                                // 6
        'Obj       Thing',                              // 7
        '',                                             // 8
        'Caller    PROCEDURE()',                        // 9
        '  CODE',                                       // 10
        '  Obj.Solo(1)',                                // 11
        '  Solo(2)',                                    // 12
        '',                                             // 13
        'Thing.Other PROCEDURE()',                      // 14
        '  CODE',                                       // 15
        '  SELF.Solo(3)',                               // 16
        '',                                             // 17
        'Thing.Solo PROCEDURE(LONG n)',                 // 18
        '  CODE',                                       // 19
        '',                                             // 20
        'Solo      PROCEDURE(LONG pValue)',             // 21  a body nothing prototypes
        '  CODE',                                       // 22
    ];
    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/test929/MethodTwin.clw', 'clarion', 1, MEMBER_LINES.join('\r\n'));
    });

    const at = (line: number) => ({ line, character: MEMBER_LINES[line].indexOf('Solo') + 1 });
    const lines = (answer: any) => definitionLocations(answer).map(l => l.line);

    for (const [shape, line] of [['Obj.Solo()', 11], ['SELF.Solo()', 16]] as Array<[string, number]>) {
        test(`${shape}: the card and Go to Implementation are the method's`, async () => {
            const hover = await new HoverProvider().provideHover(doc, at(line));
            assert.deepStrictEqual(lines(await new DefinitionProvider().provideDefinition(doc, at(line))), [4]);
            assert.ok(hoverLocations(hover).some(l => l.line === 4), JSON.stringify(hoverLocations(hover)));
            assert.ok(!hoverLocations(hover).some(l => l.line === 21), 'the card does not link the procedure body');
            assert.deepStrictEqual(lines(await new ImplementationProvider().provideImplementation(doc, at(line))), [18]);
        });
    }
});
