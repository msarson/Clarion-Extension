import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { TextDocument } from 'vscode-languageserver-textdocument';

/**
 * #943 — what a close leaves behind for validation.
 *
 * The editor's document manager keeps one object per open document and changes it in place as
 * the text is edited. A document closed and opened again is a NEW object, and its versions
 * start over. Two things in the server still held the old object after a close:
 *
 *  - the timer an edit starts (validation runs half a second after the last keystroke);
 *  - a re-check of every open document, one at a time, which lists the documents before it
 *    starts (after startup, and after a change of settings, configuration or constants).
 *
 * Either one then validated the closed document and recorded its version as validated. A
 * document opened again at that version was skipped as already validated, and its diagnostics
 * had been dropped at the close: none until the first edit.
 *
 * server.ts cannot be loaded in a test (it opens the connection as it loads), so the decisions
 * live in DocumentValidationTracker and are driven here with the manager's own document
 * objects. That server.ts asks the tracker is pinned from its text at the end.
 */
suite('A close cancels the validation timer and a closed document is not validated (#943)', () => {
    const URI = 'file:///c:/fixture/tally.clw';
    const OTHER = 'file:///c:/fixture/ledger.clw';
    const THIRD = 'file:///c:/fixture/roster.clw';
    const TEXT = ['  PROGRAM', '  MAP', '  END', '  CODE', '  RETURN'].join('\r\n');
    const DELAY = 15;
    const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

    /** The outcome of asking the tracker whether a document is to be validated now. */
    type Admission = 'run' | 'not-live' | 'duplicate';
    interface Tracker {
        readonly lastValidated: Map<string, number>;
        isLive(document: TextDocument): boolean;
        admit(document: TextDocument, force?: boolean): Admission;
        debounce(uri: string, delayMs: number, work: () => void): void;
        cancel(uri: string): void;
        isBeingEdited(uri: string): boolean;
    }

    /** The editor's side: one object per open document, changed in place, a new one on reopen. */
    let open: Map<string, TextDocument>;
    let tracker: Tracker;

    const opens = (uri: string, version = 1, text = TEXT): TextDocument => {
        const document = TextDocument.create(uri, 'clarion', version, text);
        open.set(uri, document);
        return document;
    };
    const edits = (uri: string): TextDocument => {
        const document = open.get(uri)!;
        TextDocument.update(document, [{ text: `${document.getText()}\r\n! edited` }], document.version + 1);
        return document;
    };
    /** What onDidClose does for validation: the document goes, its timer and its record with it. */
    const closes = (uri: string) => {
        open.delete(uri);
        tracker.cancel(uri);
        tracker.lastValidated.delete(uri);
    };

    /**
     * The red run only: server.ts as it stands before the fix, line for line, in the tracker's
     * shape, so that each test fails on what the server does and not on a missing module. A
     * version is recorded for whatever document is passed; liveness is a comparison of version
     * numbers; a close does not reach the timer. Replaced by the tracker with the fix.
     */
    class ServerBeforeTheFix implements Tracker {
        readonly lastValidated = new Map<string, number>();
        private readonly timers = new Map<string, NodeJS.Timeout>();
        private readonly beingEdited = new Set<string>();
        constructor(private readonly live: (uri: string) => TextDocument | undefined) {}
        isLive(document: TextDocument): boolean { return this.live(document.uri)?.version === document.version; }
        admit(document: TextDocument, force = false): Admission {
            if (this.lastValidated.get(document.uri) === document.version && !force) return 'duplicate';
            this.lastValidated.set(document.uri, document.version);
            return 'run';
        }
        debounce(uri: string, delayMs: number, work: () => void): void {
            const existing = this.timers.get(uri);
            if (existing) clearTimeout(existing);
            this.beingEdited.add(uri);
            this.timers.set(uri, setTimeout(() => { this.beingEdited.delete(uri); work(); this.timers.delete(uri); }, delayMs));
        }
        cancel(_uri: string): void { /* onDidClose does nothing about the timer */ }
        isBeingEdited(uri: string): boolean { return this.beingEdited.has(uri); }
    }

    setup(() => {
        open = new Map();
        tracker = new ServerBeforeTheFix(uri => open.get(uri));
    });

    suite('the timer an edit starts', () => {
        test('the control: left alone, it runs once and the document is no longer being edited', async () => {
            opens(URI);
            let runs = 0;
            let editedWhenRun: boolean | undefined;
            tracker.debounce(URI, DELAY, () => { runs++; editedWhenRun = tracker.isBeingEdited(URI); });
            assert.strictEqual(tracker.isBeingEdited(URI), true, 'being edited until the timer runs');
            await wait(DELAY * 4);
            assert.strictEqual(runs, 1);
            assert.strictEqual(editedWhenRun, false, 'cleared before the work starts');
        });

        test('a second edit inside the window restarts it: one run, for the later edit', async () => {
            opens(URI);
            const ran: string[] = [];
            tracker.debounce(URI, DELAY, () => ran.push('first'));
            tracker.debounce(URI, DELAY, () => ran.push('second'));
            await wait(DELAY * 4);
            assert.deepStrictEqual(ran, ['second']);
        });

        test('a close inside the window cancels it: nothing runs for the closed document', async () => {
            opens(URI);
            edits(URI);
            let runs = 0;
            tracker.debounce(URI, DELAY, () => { runs++; });
            closes(URI);
            await wait(DELAY * 4);
            assert.strictEqual(runs, 0, 'the timer did not run');
            assert.strictEqual(tracker.isBeingEdited(URI), false, 'and the document is not left marked as being edited');
            assert.strictEqual(tracker.lastValidated.has(URI), false, 'nothing is recorded for it');
        });

        test('a close cancels only its own document\'s timer', async () => {
            opens(URI);
            opens(OTHER);
            const ran: string[] = [];
            tracker.debounce(URI, DELAY, () => ran.push('closed'));
            tracker.debounce(OTHER, DELAY, () => ran.push('open'));
            closes(URI);
            await wait(DELAY * 4);
            assert.deepStrictEqual(ran, ['open']);
        });

        test('edit, close and reopen inside the window: the first edit after the reopen is validated', async () => {
            opens(URI);
            const dead = edits(URI);                                   // version 2
            tracker.debounce(URI, DELAY, () => { tracker.admit(dead); });
            closes(URI);
            const reopened = opens(URI);                               // version 1 again
            assert.strictEqual(tracker.admit(reopened), 'run', 'the reopened document is validated');
            await wait(DELAY * 4);
            edits(URI);                                                // version 2, a different text
            assert.strictEqual(tracker.admit(reopened), 'run', 'its first edit is not taken for a version already validated');
        });
    });

    suite('a document object the editor no longer holds', () => {
        test('the control: an open document is validated once per version, unless forced', () => {
            const document = opens(URI);
            assert.strictEqual(tracker.admit(document), 'run');
            assert.strictEqual(tracker.lastValidated.get(URI), 1, 'the version is recorded');
            assert.strictEqual(tracker.admit(document), 'duplicate');
            assert.strictEqual(tracker.admit(document, true), 'run', 'a re-check for a change in another file');
            edits(URI);
            assert.strictEqual(tracker.admit(document), 'run', 'the edited version');
        });

        test('after a close it is not validated, and nothing is recorded for it', () => {
            const dead = opens(URI);
            closes(URI);
            assert.strictEqual(tracker.isLive(dead), false);
            assert.strictEqual(tracker.admit(dead), 'not-live');
            assert.strictEqual(tracker.admit(dead, true), 'not-live', 'not when forced either');
            assert.strictEqual(tracker.lastValidated.has(URI), false);
        });

        test('closed, then opened again at the same version: the new document is validated', () => {
            const dead = opens(URI);
            assert.strictEqual(tracker.admit(dead), 'run');
            closes(URI);
            tracker.admit(dead);                                       // a pass that still held the old object
            const reopened = opens(URI);
            assert.strictEqual(reopened.version, dead.version, 'the same version number');
            assert.strictEqual(tracker.admit(reopened), 'run');
        });

        test('a re-check of every open document skips one closed before its turn', async () => {
            const listed = [opens(URI), opens(OTHER), opens(THIRD)];
            tracker.lastValidated.clear();                             // as each re-check does first
            const outcomes: string[] = [];
            for (const document of listed) {
                outcomes.push(`${path.basename(document.uri)}:${tracker.admit(document)}`);
                if (document.uri === URI) closes(OTHER);               // closed while the first is checked
                await wait(1);
            }
            assert.deepStrictEqual(outcomes, ['tally.clw:run', 'ledger.clw:not-live', 'roster.clw:run']);
            const reopened = opens(OTHER);
            assert.strictEqual(tracker.admit(reopened), 'run', 'opened again, never edited: validated');
        });

        test('a pass in flight for the old object is not live once the document is opened again at the same version', () => {
            const dead = opens(URI);
            assert.strictEqual(tracker.admit(dead), 'run');            // its pass starts here
            assert.strictEqual(tracker.isLive(dead), true, 'live while it is open');
            closes(URI);
            const reopened = opens(URI);
            assert.strictEqual(reopened.version, dead.version);
            assert.strictEqual(tracker.isLive(dead), false, 'the version matches, the object does not: its answer is not published');
            assert.strictEqual(tracker.isLive(reopened), true);
        });

        test('an edit leaves the object live: a newer version is the server\'s own check', () => {
            const document = opens(URI);
            edits(URI);
            assert.strictEqual(tracker.isLive(document), true);
        });
    });

    // The tracker decides what it is asked. These pin that server.ts asks: its handlers are
    // read as text, with lines that are only a comment left out.
    suite('the server asks the tracker', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'server', 'src', 'server.ts'), 'utf8').replace(/\r\n/g, '\n');
        const code = (opening: string, closing: string) => {
            const start = src.indexOf(opening);
            assert.ok(start >= 0, `server.ts has ${opening}`);
            const end = src.indexOf(closing, start);
            assert.ok(end > start, `${opening} is closed`);
            return src.slice(start, end).split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
        };
        const onClose = () => code('documents.onDidClose(', '\n});');
        const onChange = () => code('documents.onDidChangeContent(', '\n});');
        const validate = () => code('async function validateTextDocumentInBackground(', '\n}\n');
        // The text is long: a failure says what was looked for, not the whole handler.
        const has = (text: string, pattern: RegExp, what: string) => assert.ok(pattern.test(text), `${what}: no ${pattern} in it`);
        const lacks = (text: string, pattern: RegExp, what: string) => assert.ok(!pattern.test(text), `${what}: ${pattern} is in it`);

        test('a close cancels the document\'s timer', () => {
            has(onClose(), /validationTracker\.cancel\(uri\)/, 'onDidClose');
        });

        test('an edit starts its timer through the tracker', () => {
            has(onChange(), /validationTracker\.debounce\(uri, 500,/, 'onDidChangeContent');
        });

        test('validation asks whether the document is live before it records a version', () => {
            has(validate(), /validationTracker\.admit\(document, caller === 'crossFileUpdate'\)/, 'validateTextDocumentInBackground');
            lacks(validate(), /lastValidatedVersions\.set\(/, 'validateTextDocumentInBackground records only through the tracker');
        });

        test('a pass stops, and publishes nothing, once its document object is no longer the live one', () => {
            has(validate(), /const isStale = \(\) => !validationTracker\.isLive\(document\) \|\| document\.version !== startVersion;/, 'the pass\'s stale check');
            lacks(validate(), /liveVersion\(document\.uri\) !== startVersion/, 'a check that compares the version alone');
            has(validate(), /if \(isStale\(\)\) \{\s*perfLogger\.perf\("validateTextDocument stale-skip"/, 'the last check before the final publish');
        });
    });
});
