import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { ClarionDocumentSymbolProvider, ClarionDocumentSymbol } from '../providers/ClarionDocumentSymbolProvider';
import { setServerInitialized } from '../serverState';

/**
 * #864: the symbol provider records each symbol's label as the source writes it, so hover, F12
 * and Ctrl+T read it instead of each parsing the Outline's display text in its own way. A symbol
 * without a label (a MAP, MODULE, PROJECT or JOIN, an unlabelled structure, a window control)
 * records none.
 */
suite('#864 document symbols record their label', () => {
    const text = [
        '  PROGRAM',                                        // 0
        '  MAP',                                            // 1
        '    MyProc(LONG p)',                               // 2
        '    Other PROCEDURE(LONG p),LONG',                 // 3
        "    MODULE('x.clw')",                              // 4
        '      InMod(STRING s)',                            // 5
        '    END',                                          // 6
        '  END',                                            // 7
        "Cust     FILE,DRIVER('TOPSPEED'),PRE(CUS)",        // 8
        'ByName     KEY(CUS:Name),DUP',                     // 9
        'ById       INDEX(CUS:Id)',                         // 10
        'ByName2    INDEX(CUS:Name)',                       // 11
        'Rec        RECORD',                                // 12
        'Name         STRING(20)',                          // 13
        'Id           LONG',                                // 14
        '           END',                                   // 15
        '         END',                                     // 16
        'CustView VIEW(Cust)',                              // 17
        '           PROJECT(CUS:Name)',                     // 18
        '         END',                                     // 19
        'MyClass  CLASS,TYPE',                              // 20
        'Init       PROCEDURE(LONG x),VIRTUAL',             // 21
        '         END',                                     // 22
        'Glob     LONG',                                    // 23
        'Grp      GROUP,PRE(G)',                            // 24
        'A          LONG',                                  // 25
        '         END',                                     // 26
        '         QUEUE',                                   // 27
        'Q1         LONG',                                  // 28
        '         END',                                     // 29
        '  CODE',                                           // 30
        '  DO MyRoutine',                                   // 31
        'MyRoutine ROUTINE',                                // 32
        '  RETURN',                                         // 33
        'MyClass.Init PROCEDURE(LONG x)',                   // 34
        '  CODE',                                           // 35
        'MyProc PROCEDURE(LONG p)',                         // 36
        "Win WINDOW('t'),AT(0,0,100,100)",                  // 37
        "      BUTTON('OK'),AT(1,1),USE(?OK)",              // 38
        '    END',                                          // 39
        '  CODE',                                           // 40
    ].join('\r\n');

    let symbols: ClarionDocumentSymbol[] = [];

    suiteSetup(() => {
        setServerInitialized(true);
        const uri = 'file:///c:/test864/labels.clw';
        const doc = TextDocument.create(uri, 'clarion', 1, text);
        symbols = new ClarionDocumentSymbolProvider().provideDocumentSymbols(TokenCache.getInstance().getTokens(doc), uri, doc);
    });

    suiteTeardown(() => TokenCache.getInstance().clearAllTokens());

    /** Every symbol whose range starts on the line, with its recorded label. */
    const onLine = (line: number): { name: string; label: string | undefined }[] => {
        const found: { name: string; label: string | undefined }[] = [];
        const walk = (list: ClarionDocumentSymbol[] | undefined) => {
            for (const s of list ?? []) {
                if (s.range.start.line === line) found.push({ name: s.name, label: (s as { _symbolLabel?: string })._symbolLabel });
                walk(s.children);
            }
        };
        walk(symbols);
        assert.ok(found.length > 0, `no symbol on line ${line}`);
        return found;
    };

    const expectLabel = (line: number, label: string | undefined) => {
        const got = onLine(line);
        assert.ok(got.some(s => s.label === label), `line ${line}: wanted ${label}, got ${JSON.stringify(got)}`);
    };

    /** The symbol on the line whose display text starts with `namePrefix` records no label. */
    const expectNone = (line: number, namePrefix: string) => {
        const got = onLine(line).filter(s => s.name.startsWith(namePrefix));
        assert.strictEqual(got.length, 1, `line ${line}: one symbol named ${namePrefix}..., got ${JSON.stringify(onLine(line))}`);
        assert.strictEqual(got[0].label, undefined, `line ${line}: ${got[0].name} recorded ${got[0].label}`);
    };

    test('MAP prototypes, both forms', () => {
        expectLabel(2, 'MyProc');
        expectLabel(3, 'Other');
        expectLabel(5, 'InMod');
    });

    test('MAP and MODULE record none', () => {
        expectNone(1, 'MAP');
        expectNone(4, 'MODULE(');
    });

    test('a FILE, its keys and its RECORD', () => {
        expectLabel(8, 'Cust');
        expectLabel(9, 'ByName');
        expectLabel(10, 'ById');
        expectLabel(11, 'ByName2');
        expectLabel(12, 'Rec');
        expectLabel(13, 'Name');
    });

    test('a VIEW and its PROJECT', () => {
        expectLabel(17, 'CustView');
        expectNone(18, 'PROJECT(');
    });

    test('a CLASS and its method declaration', () => {
        expectLabel(20, 'MyClass');
        expectLabel(21, 'Init');
    });

    test('variables and structures', () => {
        expectLabel(23, 'Glob');
        expectLabel(24, 'Grp');
        expectLabel(25, 'A');
        expectLabel(28, 'Q1');
    });

    test('an unlabelled QUEUE records none', () => {
        expectNone(27, 'QUEUE');
    });

    test('a ROUTINE', () => {
        expectLabel(32, 'MyRoutine');
    });

    test('a method implementation and a procedure', () => {
        expectLabel(34, 'MyClass.Init');
        expectLabel(36, 'MyProc');
    });

    test('a WINDOW, and a control records none', () => {
        expectLabel(37, 'Win');
        expectNone(38, 'BUTTON(');
    });
});
