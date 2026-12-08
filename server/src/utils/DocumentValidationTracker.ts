import { TextDocument } from 'vscode-languageserver-textdocument';

/** Whether a document is to be validated now: yes, no longer the live object, or already done. */
export type ValidationAdmission = 'run' | 'not-live' | 'duplicate';

/**
 * #943 — what the server remembers about validating each open document, and the questions a
 * close has to be able to answer.
 *
 * The editor's document manager keeps one object per open document and changes it in place
 * as the text is edited; a document closed and opened again is a new object whose versions
 * start over. A timer or a loop that took hold of the object before the close still has it
 * afterwards. So "is this document still open" is asked of the object, not of its version: a
 * document opened again at the same version is a different one.
 *
 * Held here: the last version validated per URI, the timer an edit starts, and the set of
 * documents with such a timer pending (being edited). The server supplies the lookup of the
 * object it currently holds for a URI.
 */
export class DocumentValidationTracker {
    /** The last version validated per URI: a repeat for the same version is skipped. */
    readonly lastValidated = new Map<string, number>();
    private readonly timers = new Map<string, NodeJS.Timeout>();
    private readonly beingEdited = new Set<string>();

    constructor(private readonly liveDocument: (uri: string) => TextDocument | undefined) {}

    /** True while `document` is the very object held for its URI. */
    isLive(document: TextDocument): boolean {
        return this.liveDocument(document.uri) === document;
    }

    /**
     * Asked once at the start of a validation pass. 'run' records the document's version, so
     * the next ask for that version answers 'duplicate' unless `force` (a re-check because
     * another file changed). An object that is no longer the live one is never validated and
     * nothing is recorded for it: a record made after the close would outlive the close.
     */
    admit(document: TextDocument, force = false): ValidationAdmission {
        if (!this.isLive(document)) return 'not-live';
        if (!force && this.lastValidated.get(document.uri) === document.version) return 'duplicate';
        this.lastValidated.set(document.uri, document.version);
        return 'run';
    }

    /**
     * Runs `work` once, `delayMs` after the last call for `uri`. The document counts as being
     * edited until then; that is cleared before `work` starts.
     */
    debounce(uri: string, delayMs: number, work: () => void): void {
        const pending = this.timers.get(uri);
        if (pending) clearTimeout(pending);
        this.beingEdited.add(uri);
        this.timers.set(uri, setTimeout(() => {
            this.timers.delete(uri);
            this.beingEdited.delete(uri);
            work();
        }, delayMs));
    }

    /** The document closed: its pending timer never runs, and it is no longer being edited. */
    cancel(uri: string): void {
        const pending = this.timers.get(uri);
        if (pending) clearTimeout(pending);
        this.timers.delete(uri);
        this.beingEdited.delete(uri);
    }

    isBeingEdited(uri: string): boolean {
        return this.beingEdited.has(uri);
    }
}
