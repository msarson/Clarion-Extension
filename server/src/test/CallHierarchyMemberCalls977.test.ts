import * as assert from 'assert';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CallHierarchyItem, CallHierarchyOutgoingCall } from 'vscode-languageserver/node';
import { TokenCache } from '../TokenCache';
import { setServerInitialized } from '../serverState';
import { CallHierarchyProvider } from '../providers/CallHierarchyProvider';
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
});
