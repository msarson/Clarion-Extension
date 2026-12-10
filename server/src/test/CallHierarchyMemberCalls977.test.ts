import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CallHierarchyIncomingCall, CallHierarchyItem, CallHierarchyOutgoingCall, CancellationToken, Location, Position } from 'vscode-languageserver/node';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
import { ImplementationProvider } from '../providers/ImplementationProvider';
import { ReferencesProvider } from '../providers/ReferencesProvider';
import { createDiskSolution, DiskSolution } from './support/diskSolutionFixture';

/**
 * #977 - the call hierarchy's outgoing calls list member calls (`SELF.x`, `PARENT.x`, `Obj.x`,
 * a chain, a continued `.x`), each resolved to the method the call names, as Go to Definition
 * resolves it. A method with no parameters is called by a bare statement too (`SELF.Reset`,
 * the help's PROCEDURE Calls: `procname[(parameters)]`, `objectname.procname` for a method),
 * while a value use (`x = Obj.Count`, `IF SELF.Ready`) is no call. A MAP procedure shares the
 * name Open, so a member call must not be taken for it, nor it for a member call.
 */
const SRC = [
    '  PROGRAM',                          // 0
    '  MAP',                              // 1
    'Open        PROCEDURE(LONG)',        // 2
    'Reset       PROCEDURE()',            // 3
    '  END',                              // 4
    'Base        CLASS,TYPE',             // 5
    'Open          PROCEDURE(LONG),VIRTUAL', // 6
    'Calc          PROCEDURE(LONG),LONG', // 7
    'Ready         BYTE',                 // 8
    '          END',                      // 9
    'ObjType     CLASS(Base),TYPE',       // 10
    'Open          PROCEDURE(LONG),DERIVED', // 11
    'Reset         PROCEDURE()',          // 12
    'Count         LONG',                 // 13
    'Inner         &Base',                // 14
    '          END',                      // 15
    'Obj         ObjType',                // 16
    'x           LONG',                   // 17
    '  CODE',                             // 18
    '  Obj.Open(1)',                      // 19
    '  Obj.Reset',                        // 20
    '  Obj.Reset()',                      // 21
    '  x = Obj.Count',                    // 22  a property: no call
    '  x = Obj.Calc(2)',                  // 23
    '  Open(1)',                          // 24
    'ObjType.Open PROCEDURE(LONG n)',     // 25
    '  CODE',                             // 26
    '  SELF.Open(1)',                     // 27
    '  PARENT.Open(1)',                   // 28
    '  SELF |',                           // 29
    '    .Open(1)',                       // 30
    '  SELF.Inner.Open(1)',               // 31
    '  SELF.Reset',                       // 32
    '  IF SELF.Ready THEN x = 1.',        // 33  a property: no call
    '  x = SELF.Count',                   // 34  a property: no call
    '  x = SELF.Calc(3) + PARENT.Calc(4)', // 35
    '  self.RESET()',                     // 36
    '  Open(2)',                          // 37
    '  DO Tidy',                          // 38
    'Tidy        ROUTINE',                // 39
    '  SELF.Reset()',                     // 40
    'ObjType.Reset PROCEDURE()',          // 41
    '  CODE',                             // 42
    'Base.Open   PROCEDURE(LONG n)',      // 43
    '  CODE',                             // 44
    'Base.Calc   PROCEDURE(LONG n)',      // 45
    '  CODE',                             // 46
    '  RETURN n',                         // 47
    'Open        PROCEDURE(LONG n)',      // 48
    '  CODE',                             // 49
    'Reset       PROCEDURE()',            // 50
    '  CODE',                             // 51
];

/** `name@line: from-line:column ...`, sorted, for a whole-answer comparison. */
function shape(calls: CallHierarchyOutgoingCall[]): string[] {
    return calls.map(c => `${c.to.name}@${c.to.range.start.line}: ${c.fromRanges
        .map(r => `${r.start.line}:${r.start.character}`).sort().join(' ')}`).sort();
}

suite('Call hierarchy: outgoing calls list member calls (#977)', () => {
    let doc: TextDocument;
    let provider: CallHierarchyProvider;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/callhier977/main.clw', 'clarion', 1, SRC.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        provider = new CallHierarchyProvider();
    });

    async function itemAt(line: number, character: number): Promise<CallHierarchyItem> {
        const items = await provider.prepare(doc, { line, character });
        assert.ok(items?.length, `an item at ${line}:${character}`);
        return items![0];
    }

    test('PROGRAM code: Obj.Open(1), Obj.Reset, Obj.Reset() and x = Obj.Calc(2) are listed; x = Obj.Count is not', async () => {
        const calls = await provider.outgoingCalls(await itemAt(19, 0));
        assert.deepStrictEqual(shape(calls), [
            'Base.Calc@45: 23:10',
            'ObjType.Open@25: 19:6',
            'ObjType.Reset@41: 20:6 21:6',
            'Open@48: 24:2',
        ]);
    });

    test('a method: SELF, PARENT, a continued call, a chain, a bare SELF.Reset and calls in an expression', async () => {
        const calls = await provider.outgoingCalls(await itemAt(25, 1));
        assert.deepStrictEqual(shape(calls), [
            'Base.Calc@45: 35:11 35:28',
            'Base.Open@43: 28:9 31:13',
            'ObjType.Open@25: 27:7 30:5',
            'ObjType.Reset@41: 32:7 36:7',
            'Open@48: 37:2',
            'Tidy@39: 38:2',
        ]);
    });

    test('a ROUTINE of a method: SELF.Reset()', async () => {
        const calls = await provider.outgoingCalls(await itemAt(39, 1));
        assert.deepStrictEqual(shape(calls), ['ObjType.Reset@41: 40:7']);
    });

    test('a bare member call after THEN is a call; a member value after THEN is not', async () => {
        const edited = [...SRC];
        edited[33] = '  IF x THEN SELF.Reset.';
        edited[34] = '  IF x THEN x = SELF.Count.';
        doc = TextDocument.update(doc, [{ text: edited.join('\r\n') }], 2);
        TokenCache.getInstance().getTokens(doc);
        const calls = await provider.outgoingCalls(await itemAt(25, 1));
        assert.deepStrictEqual(shape(calls).filter(s => s.startsWith('ObjType.Reset')), ['ObjType.Reset@41: 32:7 33:17 36:7']);
        assert.ok(!shape(calls).some(s => / 34:/.test(s)), shape(calls).join('; '));
    });

    test('an edit is seen: SELF.Open(1) changed to SELF.Calc(1) moves the call', async () => {
        await provider.outgoingCalls(await itemAt(25, 1));
        const edited = [...SRC];
        edited[27] = '  SELF.Calc(1)';
        doc = TextDocument.update(doc, [{ text: edited.join('\r\n') }], 2);
        TokenCache.getInstance().getTokens(doc);
        const calls = await provider.outgoingCalls(await itemAt(25, 1));
        assert.deepStrictEqual(shape(calls), [
            'Base.Calc@45: 27:7 35:11 35:28',
            'Base.Open@43: 28:9 31:13',
            'ObjType.Open@25: 30:5',
            'ObjType.Reset@41: 32:7 36:7',
            'Open@48: 37:2',
            'Tidy@39: 38:2',
        ]);
    });
});

/** `caller: from-line:column ...`, sorted. */
function incomingShape(calls: CallHierarchyIncomingCall[]): string[] {
    return calls.map(c => `${c.from.name}: ${c.fromRanges
        .map(r => `${r.start.line}:${r.start.character}`).sort().join(' ')}`).sort();
}

suite('Call hierarchy: incoming calls of a method, and prepare on a member call (#981)', () => {
    let doc: TextDocument;
    let provider: CallHierarchyProvider;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/callhier981/main.clw', 'clarion', 1, SRC.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        provider = new CallHierarchyProvider();
    });

    async function itemAt(line: number, character: number): Promise<CallHierarchyItem> {
        const items = await provider.prepare(doc, { line, character });
        assert.ok(items?.length, `an item at ${line}:${character}`);
        return items![0];
    }

    test('ObjType.Open: Obj.Open(1), SELF.Open(1) and the continued .Open(1); not PARENT.Open(1)', async () => {
        const calls = await provider.incomingCalls(await itemAt(25, 9));
        assert.deepStrictEqual(incomingShape(calls), ['ObjType.Open: 27:7 30:5', 'PROGRAM: 19:6']);
    });

    test('ObjType.Reset: bare and with parentheses, in PROGRAM code, a method and a ROUTINE', async () => {
        const calls = await provider.incomingCalls(await itemAt(41, 9));
        assert.deepStrictEqual(incomingShape(calls), ['ObjType.Open: 32:7 36:7', 'PROGRAM: 20:6 21:6', 'Tidy: 40:7']);
    });

    test('Base.Calc: Obj.Calc(2), SELF.Calc(3) and PARENT.Calc(4), each inside an expression', async () => {
        const calls = await provider.incomingCalls(await itemAt(45, 6));
        assert.deepStrictEqual(incomingShape(calls), ['ObjType.Open: 35:11 35:28', 'PROGRAM: 23:10']);
    });

    test('Base.Open: PARENT.Open(1) is listed; calls that resolve to the override ObjType.Open are not', async () => {
        const shown = incomingShape(await provider.incomingCalls(await itemAt(43, 6)));
        const sites = shown.flatMap(s => s.split(': ')[1].split(' '));
        assert.ok(sites.includes('28:9'), shown.join('; '));
        for (const site of ['19:6', '27:7', '30:5']) assert.ok(!sites.includes(site), `${site} resolves to ObjType.Open: ${shown.join('; ')}`);
    });

    test('the MAP procedure Open keeps its plain callers and gains no member call', async () => {
        const calls = await provider.incomingCalls(await itemAt(48, 1));
        assert.deepStrictEqual(incomingShape(calls), ['ObjType.Open: 37:2', 'PROGRAM: 24:2']);
    });

    test('an edit is seen: self.RESET() changed to self.Calc(5) leaves ObjType.Reset', async () => {
        await provider.incomingCalls(await itemAt(41, 9));
        const edited = [...SRC];
        edited[36] = '  self.Calc(5)';
        doc = TextDocument.update(doc, [{ text: edited.join('\r\n') }], 2);
        TokenCache.getInstance().getTokens(doc);
        const calls = await provider.incomingCalls(await itemAt(41, 9));
        assert.deepStrictEqual(incomingShape(calls), ['ObjType.Open: 32:7', 'PROGRAM: 20:6 21:6', 'Tidy: 40:7']);
    });

    for (const [line, character, expected] of [
        [19, 7, 'ObjType.Open@25'],   // Obj.Open(1), on Open
        [20, 7, 'ObjType.Reset@41'],  // bare Obj.Reset
        [23, 12, 'Base.Calc@45'],     // x = Obj.Calc(2)
        [28, 10, 'Base.Open@43'],     // PARENT.Open(1)
        [32, 8, 'ObjType.Reset@41'],  // bare SELF.Reset
        [36, 9, 'ObjType.Reset@41'],  // self.RESET()
        [19, 3, 'PROGRAM@18'],        // on the receiver Obj: no call there
        [22, 10, 'PROGRAM@18'],       // x = Obj.Count: a property
    ] as const) {
        test(`prepare at ${line}:${character} (${SRC[line].trim()}) gives ${expected}`, async () => {
            const item = await itemAt(line, character);
            assert.strictEqual(`${item.name}@${item.range.start.line}`, expected);
        });
    }
});

/**
 * Review of #977/#981: statement shapes a member call (and a bare procedure call) can take,
 * and what incoming / outgoing calls spend on them.
 */
const REV = [
    '  PROGRAM',                              // 0
    '  MAP',                                  // 1
    'Open        PROCEDURE(LONG)',            // 2
    'Shut        PROCEDURE(LONG)',            // 3
    'Tidy        PROCEDURE()',                // 4
    '  END',                                  // 5
    'ObjType     CLASS,TYPE',                 // 6
    'Open          PROCEDURE(LONG)',          // 7
    'Reset         PROCEDURE()',              // 8
    'Log           PROCEDURE(LONG a)',        // 9
    'Log           PROCEDURE(LONG a, LONG b)', // 10
    'Shut          PROCEDURE(LONG)',          // 11
    '          END',                          // 12
    'Obj         ObjType',                    // 13
    'x           LONG',                       // 14
    '  CODE',                                 // 15
    '  Obj.Reset  ! tidy',                    // 16  a bare member call with a comment
    '  Tidy  ! bare procedure call',          // 17  a bare procedure call with a comment
    '  IF x THEN Obj.Reset ELSE Obj.Open(1).', // 18  no `.` before ELSE: it would close the IF
    '  Obj |  ! continued',                   // 19
    '    .Reset',                             // 20
    '  Obj.Log( |',                           // 21  the argument list closes on the next line
    '    1)',                                 // 22
    '  Obj.Log( |',                           // 23
    '    1, 2)',                              // 24
    '  IF x THEN Tidy().; Shut(1)',           // 25  `.` ends the IF: Shut is the procedure
    '  Obj.Reset ; x = 1',                    // 26
    'ObjType.Open PROCEDURE(LONG n)',         // 27
    '  CODE',                                 // 28
    'ObjType.Reset PROCEDURE()',              // 29
    '  CODE',                                 // 30
    'ObjType.Log PROCEDURE(LONG a)',          // 31
    '  CODE',                                 // 32
    'ObjType.Log PROCEDURE(LONG a, LONG b)',  // 33
    '  CODE',                                 // 34
    'ObjType.Shut PROCEDURE(LONG n)',         // 35
    '  CODE',                                 // 36
    '  SELF.Log(1)',                          // 37
    '  SELF.Log(2)',                          // 38
    '  SELF.Log(3)',                          // 39
    '  SELF.Reset()',                         // 40
    '  SELF.Reset()',                         // 41
    'Open        PROCEDURE(LONG n)',          // 42
    '  CODE',                                 // 43
    '  Obj.Reset()',                          // 44
    '  Obj.Reset()',                          // 45
    'Shut        PROCEDURE(LONG n)',          // 46
    '  CODE',                                 // 47
    'Tidy        PROCEDURE()',                // 48
    '  CODE',                                 // 49
];

/** An implementation provider that counts its lookups, and can cancel a token on the first. */
class CountingImplementation extends ImplementationProvider {
    calls = 0;
    cancelOnFirst?: { isCancellationRequested: boolean };
    async provideImplementation(document: TextDocument, position: Position, token?: CancellationToken) {
        this.calls++;
        if (this.cancelOnFirst) this.cancelOnFirst.isCancellationRequested = true;
        return super.provideImplementation(document, position, token);
    }
}

suite('Call hierarchy: statement shapes and cost (#977/#981 review)', () => {
    let doc: TextDocument;

    setup(() => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        doc = TextDocument.create('file:///c:/callhierrev/main.clw', 'clarion', 1, REV.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
    });

    async function outgoingOf(line: number, provider = new CallHierarchyProvider()): Promise<string[]> {
        const items = await provider.prepare(doc, { line, character: 1 });
        assert.ok(items?.length, `an item at ${line}`);
        return shape(await provider.outgoingCalls(items![0]));
    }
    const sitesOf = (calls: string[], callee: string) =>
        calls.filter(c => c.startsWith(`${callee}: `) || c.startsWith(`${callee}@`)).flatMap(c => c.split(': ')[1].split(' '));

    test('a bare member call followed by a comment is a call', async () => {
        assert.ok(sitesOf(await outgoingOf(15), 'ObjType.Reset@29').includes('16:6'));
    });

    test('a bare procedure call followed by a comment is a call', async () => {
        assert.ok(sitesOf(await outgoingOf(15), 'Tidy@48').includes('17:2'));
    });

    test('a bare member call ended by ELSE is a call', async () => {
        assert.ok(sitesOf(await outgoingOf(15), 'ObjType.Reset@29').includes('18:16'));
        assert.ok(sitesOf(await outgoingOf(15), 'ObjType.Open@27').includes('18:31'));
    });

    test('a bare member continued from a line whose `|` carries a comment is a call', async () => {
        assert.ok(sitesOf(await outgoingOf(15), 'ObjType.Reset@29').includes('20:5'));
    });

    test('a bare member call ended by `;` is a call', async () => {
        assert.ok(sitesOf(await outgoingOf(15), 'ObjType.Reset@29').includes('26:6'));
    });

    // A guard: OF needs a `;` before it on one line (C10/C12), and so read already.
    test('a bare member call in a one-line CASE is a call', async () => {
        const edited = [...REV];
        edited[26] = '  CASE x; OF 1; Obj.Reset; OF 2; Obj.Open(1).';
        doc = TextDocument.create('file:///c:/callhierrev/case.clw', 'clarion', 1, edited.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        const calls = await outgoingOf(15);
        assert.ok(sitesOf(calls, 'ObjType.Reset@29').includes('26:20'), calls.join('; '));
        assert.ok(sitesOf(calls, 'ObjType.Open@27').includes('26:37'), calls.join('; '));
    });

    test('two calls whose argument lists close on the next line are resolved each on its own', async () => {
        const calls = await outgoingOf(15);
        assert.deepStrictEqual([sitesOf(calls, 'ObjType.Log@31'), sitesOf(calls, 'ObjType.Log@33')], [['21:6'], ['23:6']], calls.join('; '));
    });

    test('`.` then `;` after `Tidy()`: Shut is the MAP procedure, not a member', async () => {
        const calls = await outgoingOf(15);
        assert.deepStrictEqual(sitesOf(calls, 'Shut@46'), ['25:21'], calls.join('; '));
        assert.deepStrictEqual(sitesOf(calls, 'ObjType.Shut@35'), [], calls.join('; '));
    });

    test('incoming: one lookup per receiver, member and arguments in a procedure or method', async () => {
        const impl = new CountingImplementation();
        const provider = new CallHierarchyProvider(undefined, impl);
        const items = await provider.prepare(doc, { line: 29, character: 1 });
        impl.calls = 0;
        const calls = await provider.incomingCalls(items![0]);
        assert.deepStrictEqual(incomingShape(calls).filter(s => /^(ObjType\.Shut|Open):/.test(s)),
            ['ObjType.Shut: 40:7 41:7', 'Open: 44:6 45:6']);
        // One lookup for each of: Obj.Reset in the PROGRAM (lines 16, 18 and 26, alike), the
        // continued `.Reset` (by its place), SELF.Reset() in ObjType.Shut (twice) and
        // Obj.Reset() in Open (twice).
        assert.strictEqual(impl.calls, 4, `lookups: ${incomingShape(calls).join('; ')}`);
    });

    test('incoming stops resolving once the request is cancelled', async () => {
        const impl = new CountingImplementation();
        const provider = new CallHierarchyProvider(undefined, impl);
        const items = await provider.prepare(doc, { line: 31, character: 1 });
        impl.calls = 0;
        const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { /* */ } }) };
        impl.cancelOnFirst = token;
        await provider.incomingCalls(items![0], token as unknown as CancellationToken);
        assert.strictEqual(impl.calls, 1, 'SELF.Log(1), (2) and (3) are three lookups; cancelled after the first');
    });

    test('outgoing stops resolving once the request is cancelled', async () => {
        const impl = new CountingImplementation();
        const provider = new CallHierarchyProvider(undefined, impl);
        const items = await provider.prepare(doc, { line: 35, character: 1 });
        impl.calls = 0;
        const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { /* */ } }) };
        impl.cancelOnFirst = token;
        await provider.outgoingCalls(items![0], token as unknown as CancellationToken);
        assert.strictEqual(impl.calls, 1, 'SELF.Log(1), (2), (3) and SELF.Reset() are four lookups; cancelled after the first');
    });
});

suite('Call hierarchy: a built-in call after a `.` terminator (#967 rule, #977 review)', () => {
    // `CLIP(s)` beside a program procedure `Clip(STRING,LONG)` is the built-in by its argument
    // count (#967), after an IF's `.` terminator on the same line as anywhere else.
    const LINES = [
        '  PROGRAM',                              // 0
        '  MAP',                                  // 1
        'Clip        PROCEDURE(STRING s, LONG n)', // 2
        '  END',                                  // 3
        's           STRING(20)',                 // 4
        'x           LONG',                       // 5
        '  CODE',                                 // 6
        '  IF x THEN x = 1.; Clip(s)',            // 7  the built-in
        '  Clip(s, 2)',                           // 8  the procedure
        'Clip        PROCEDURE(STRING s, LONG n)', // 9
        '  CODE',                                 // 10
    ];

    test('outgoing lists Clip(s, 2) under the procedure and not Clip(s) after the terminator', async () => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        const doc = TextDocument.create('file:///c:/callhier967dot/main.clw', 'clarion', 1, LINES.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        const provider = new CallHierarchyProvider();
        const items = await provider.prepare(doc, { line: 6, character: 1 });
        assert.ok(items?.length, 'the PROGRAM item');
        assert.deepStrictEqual(shape(await provider.outgoingCalls(items![0])), ['Clip@9: 8:2']);
        // Go to Implementation reads it the same way: the built-in has no body to open.
        const impl = await new ImplementationProvider().provideImplementation(doc, { line: 7, character: LINES[7].indexOf('Clip') + 1 });
        assert.strictEqual(impl, null, `Ctrl+F12 on the built-in: ${JSON.stringify(impl)}`);
    });
});

/**
 * Review of #981's memo: a SELF / PARENT call means one class only within a method. A generated
 * app declares a local `ThisWindow CLASS` in nearly every procedure, several in one module, and
 * a call's overload can be picked by the type of a local each method declares for itself
 * (`Log(LONG)` beside `Log(*STRING)`).
 */
suite('Call hierarchy: SELF calls are scoped by their method (#981 review)', () => {
    const LOCAL_CLASSES = [
        '  PROGRAM',                 // 0
        '  MAP',                     // 1
        'ProcA   PROCEDURE()',       // 2
        'ProcB   PROCEDURE()',       // 3
        '  END',                     // 4
        '  CODE',                    // 5
        'ProcA   PROCEDURE()',       // 6
        'ThisWindow CLASS',          // 7
        'Ask          PROCEDURE()',  // 8
        'Run          PROCEDURE()',  // 9
        '           END',            // 10
        '  CODE',                    // 11
        'ThisWindow.Ask PROCEDURE()', // 12
        '  CODE',                    // 13
        'ThisWindow.Run PROCEDURE()', // 14
        '  CODE',                    // 15
        '  SELF.Ask()',              // 16
        'ProcB   PROCEDURE()',       // 17
        'ThisWindow CLASS',          // 18
        'Ask          PROCEDURE()',  // 19
        'Run          PROCEDURE()',  // 20
        '           END',            // 21
        '  CODE',                    // 22
        'ThisWindow.Ask PROCEDURE()', // 23
        '  CODE',                    // 24
        'ThisWindow.Run PROCEDURE()', // 25
        '  CODE',                    // 26
        '  SELF.Ask()',              // 27
    ];
    const OVERLOADS = [
        '  PROGRAM',                         // 0
        '  MAP',                             // 1
        '  END',                             // 2
        'ObjType     CLASS,TYPE',            // 3
        'Log           PROCEDURE(LONG a)',   // 4
        'Log           PROCEDURE(*STRING s)', // 5
        'First         PROCEDURE()',         // 6
        'Second        PROCEDURE()',         // 7
        '          END',                     // 8
        '  CODE',                            // 9
        'ObjType.Log PROCEDURE(LONG a)',     // 10
        '  CODE',                            // 11
        'ObjType.Log PROCEDURE(*STRING s)',  // 12
        '  CODE',                            // 13
        'ObjType.First PROCEDURE()',         // 14
        'X             LONG',                // 15
        '  CODE',                            // 16
        '  SELF.Log(X)',                     // 17
        'ObjType.Second PROCEDURE()',        // 18
        'X             STRING(20)',          // 19
        '  CODE',                            // 20
        '  SELF.Log(X)',                     // 21
    ];
    const callers = (calls: CallHierarchyIncomingCall[]) => calls.map(c =>
        `${c.from.name}@${c.from.range.start.line}: ${c.fromRanges.map(r => `${r.start.line}:${r.start.character}`).join(' ')}`).sort();

    function open(name: string, lines: string[]): TextDocument {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        const doc = TextDocument.create(`file:///c:/callhierscope/${name}.clw`, 'clarion', 1, lines.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        return doc;
    }
    async function incomingOf(doc: TextDocument, line: number, references?: ReferencesProvider): Promise<string[]> {
        const provider = new CallHierarchyProvider(undefined, undefined, references);
        const items = await provider.prepare(doc, { line, character: 1 });
        assert.ok(items?.length, `an item at ${line}`);
        return callers(await provider.incomingCalls(items![0]));
    }
    async function implementationLine(doc: TextDocument, line: number, character: number): Promise<number | undefined> {
        const x = await new ImplementationProvider().provideImplementation(doc, { line, character });
        return (Array.isArray(x) ? x[0] : x)?.range.start.line;
    }

    test('two procedures each with a local ThisWindow: each Ask is called by its own Run', async () => {
        const doc = open('locals', LOCAL_CLASSES);
        assert.deepStrictEqual([await implementationLine(doc, 16, 8), await implementationLine(doc, 27, 8)], [12, 23], 'Ctrl+F12');
        assert.deepStrictEqual(await incomingOf(doc, 12), ['ThisWindow.Run@14: 16:7']);
        assert.deepStrictEqual(await incomingOf(doc, 23), ['ThisWindow.Run@25: 27:7']);
    });

    // Log(LONG) beside Log(*STRING) is a legal overload pair (C10 and C12: a LONG argument runs
    // the LONG body, a STRING variable the *STRING one); Log(LONG) beside Log(STRING) is not, as
    // value parameters all count as one type ("Indistinguishable new prototype").
    test('SELF.Log(X) picks Log(LONG) or Log(*STRING) by the type of each method\'s own X', async () => {
        const doc = open('overloads', OVERLOADS);
        assert.deepStrictEqual([await implementationLine(doc, 17, 8), await implementationLine(doc, 21, 8)], [10, 12], 'Ctrl+F12');
        // References is stubbed to give both overloads' sites; the call hierarchy keeps each site
        // whose call resolves to the method asked about. (Whether References gives both: #989.)
        const both = new (class extends ReferencesProvider {
            async provideReferences() {
                return [17, 21].map(line => Location.create(doc.uri, { start: { line, character: 7 }, end: { line, character: 10 } }));
            }
        })();
        assert.deepStrictEqual(await incomingOf(doc, 10, both), ['ObjType.First@14: 17:7']);
        assert.deepStrictEqual(await incomingOf(doc, 12, both), ['ObjType.Second@18: 21:7']);
    });
});

suite('Call hierarchy: brackets inside a string argument (#977 review)', () => {
    const LINES = [
        '  PROGRAM',                                 // 0
        '  MAP',                                     // 1
        '  END',                                     // 2
        'ObjType     CLASS,TYPE',                    // 3
        'Log           PROCEDURE(STRING s)',         // 4
        'Log           PROCEDURE(STRING s, LONG n)', // 5
        '          END',                             // 6
        'Obj         ObjType',                       // 7
        '  CODE',                                    // 8
        "  Obj.Log(')')",                            // 9
        "  Obj.Log(')', 1)",                         // 10
        'ObjType.Log PROCEDURE(STRING s)',           // 11
        '  CODE',                                    // 12
        'ObjType.Log PROCEDURE(STRING s, LONG n)',   // 13
        '  CODE',                                    // 14
    ];

    test("Obj.Log(')') and Obj.Log(')', 1) are resolved each to its own overload", async () => {
        setServerInitialized(true);
        TokenCache.getInstance().clearAllTokens();
        const doc = TextDocument.create('file:///c:/callhierquote/main.clw', 'clarion', 1, LINES.join('\r\n'));
        TokenCache.getInstance().getTokens(doc);
        const impl = new ImplementationProvider();
        const at = async (line: number) => { const x = await impl.provideImplementation(doc, { line, character: 7 }); return (Array.isArray(x) ? x[0] : x)?.range.start.line; };
        assert.deepStrictEqual([await at(9), await at(10)], [11, 13], 'Ctrl+F12');
        const provider = new CallHierarchyProvider();
        const items = await provider.prepare(doc, { line: 8, character: 1 });
        assert.ok(items?.length, 'the PROGRAM item');
        assert.deepStrictEqual(shape(await provider.outgoingCalls(items![0])), ['ObjType.Log@11: 9:6', 'ObjType.Log@13: 10:6']);
    });
});

suite('Call hierarchy: a member call whose class is in another file (#977)', () => {
    // The class is declared in an include and implemented in its MODULE; the caller's MAP
    // prototypes a procedure Open implemented in another module. Only the caller is open.
    const FILES: Record<string, string[]> = {
        'worker.inc': [
            "Worker      CLASS,TYPE,MODULE('worker.clw')",
            'Open          PROCEDURE(LONG)',
            '            END',
        ],
        'worker.clw': [
            '  MEMBER()',
            "  INCLUDE('worker.inc'),ONCE",
            '  MAP',
            '  END',
            'Worker.Open PROCEDURE(LONG n)',           // 4
            '  CODE',
        ],
        'procs.clw': [
            '  MEMBER()',
            '  MAP',
            '  END',
            'Open        PROCEDURE(LONG n)',           // 3
            '  CODE',
        ],
        'caller.clw': [
            '  MEMBER()',
            "  INCLUDE('worker.inc'),ONCE",
            '  MAP',
            "    MODULE('procs.clw')",
            '      Open(LONG)',
            '    END',
            '  END',
            'Run         PROCEDURE',                   // 7
            'W             Worker',
            '  CODE',
            '  W.Open(1)',                             // 10
            '  Open(1)',                               // 11
        ],
    };
    let fx: DiskSolution;

    suiteSetup(() => {
        setServerInitialized(true);
        fx = createDiskSolution(FILES);
    });
    suiteTeardown(() => fx.dispose());

    test('W.Open(1) goes to the method body in worker.clw, Open(1) to the procedure in procs.clw', async () => {
        TokenCache.getInstance().clearAllTokens();
        const doc = fx.open('caller.clw');
        const provider = new CallHierarchyProvider();
        const items = await provider.prepare(doc, { line: 7, character: 1 });
        assert.ok(items?.length, 'the Run item');
        const calls = await provider.outgoingCalls(items![0]);
        const got = calls.map(c => `${c.to.name} in ${c.to.uri.split('/').pop()}@${c.to.range.start.line}: ${c.fromRanges.map(r => `${r.start.line}:${r.start.character}`).join(' ')}`).sort();
        assert.deepStrictEqual(got, ['Open in procs.clw@3: 11:2', 'Worker.Open in worker.clw@4: 10:4']);
    });

    test('#981: incoming calls of Worker.Open, asked from its body, list W.Open(1) in the unopened caller', async () => {
        TokenCache.getInstance().clearAllTokens();
        const doc = fx.open('worker.clw');
        const provider = new CallHierarchyProvider();
        const items = await provider.prepare(doc, { line: 4, character: 1 });
        assert.ok(items?.length, 'the Worker.Open item');
        const calls = await provider.incomingCalls(items![0]);
        const got = calls.map(c => `${c.from.name} in ${c.from.uri.split('/').pop()}: ${c.fromRanges.map(r => `${r.start.line}:${r.start.character}`).join(' ')}`);
        assert.deepStrictEqual(got, ['Run in caller.clw: 10:4']);
    });
});
