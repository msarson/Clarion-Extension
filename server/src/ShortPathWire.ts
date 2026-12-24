/**
 * #1026 - inside the server a file has one name, its long path. A client may open it, or announce
 * the solution, under a short 8.3 path (`C:\Users\RUNNER~1\...`). The names are translated here,
 * where messages enter and leave, so that no handler sees a short one: long on the way in, and
 * on the way out what the client called the file.
 *
 * While the client uses no short path every message passes as the object it is: not walked, not
 * copied, and nothing is asked of the disk.
 */
import * as fs from 'fs';
import * as path from 'path';
import { IPCMessageReader, IPCMessageWriter, StreamMessageReader, StreamMessageWriter } from 'vscode-languageserver/node';

/** An open document: what the client and what the server call it, and how often it was opened and not yet closed. */
interface OpenDocument { client: string; server: string; count: number; forget?: ReturnType<typeof setTimeout> }
/** A folder announced under a short path; with `back` it is given back to the client under that path. */
interface Folder { client: string; long: string; back: boolean }
interface WireMessage { method?: string; params?: any }

const SHORT_NAME = /~|%7E/i;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
/** Text of a document or an edit: never a name, whatever it says. */
const TEXT = new Set(['text', 'newText', 'insertText']);
/** Document messages that hold a name in `textDocument.uri` alone, and otherwise text. */
const TEXT_SYNC = /^textDocument\/(did|will)/;

const decode = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
/** One key for the encodings and letter cases of a URI. */
const keyOf = (uri: string): string => decode(uri).toLowerCase();

/** `p` with every 8.3 segment replaced by its long name; a segment that names nothing on disk stays. */
export function longPath(p: string): string {
    if (!DRIVE_PATH.test(p)) return p;
    const parts = p.split(/[\\/]/);
    for (let i = 1; i < parts.length; i++) {
        if (!parts[i].includes('~')) continue;
        const parent = parts.slice(0, i).join('\\') + '\\';
        try {
            // The real path also leaves a subst or mapped drive, or a link, for its target: only
            // the last name is taken from it, and only when it is one in the parent's own target.
            const real = fs.realpathSync.native(parent + parts[i]);
            if (path.dirname(real).toLowerCase() !== path.resolve(fs.realpathSync.native(parent)).toLowerCase()) break;
            parts[i] = path.basename(real);
        } catch { break; }
    }
    return parts.join(p.includes('\\') ? '\\' : '/');
}

/** longPath for a URI: only the segments that change are written anew, percent-encoded. */
function longUri(uri: string): string {
    const parts = uri.split('/');
    if (!/^file:$/i.test(parts[0]) || parts[1] !== '' || parts[2] !== '') return uri;
    const given = parts.slice(3).map(decode);
    const long = longPath(given.join('/')).split('/');
    if (long.length !== given.length) return uri; // a name that holds an encoded separator
    return [...parts.slice(0, 3), ...parts.slice(3).map((s, i) => long[i] === given[i] ? s : encodeURIComponent(long[i]))].join('/');
}

const escaped = (c: string): string => c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
/** A pattern for `decoded` in any percent-encoding. */
const anyEncoding = (decoded: string): string => [...decoded].map(c => /[A-Za-z0-9/]/.test(c) ? escaped(c)
    : `(?:${escaped(c)}|${[...Buffer.from(c)].map(b => '%' + b.toString(16).padStart(2, '0')).join('')})`).join('');

export class ShortPathTranslator {
    /** Open documents by the key of the server's name, and the server's names by the client's. */
    private readonly open = new Map<string, OpenDocument>();
    private readonly serverNames = new Map<string, string>();
    /** How many open documents have two names. */
    private renamed = 0;
    private folders: Folder[] = [];
    private outPattern: RegExp | undefined;
    private failed = false;

    /** `lingerMs`: how long a closed document keeps its names (closed). */
    constructor(private readonly lingerMs = 60_000) { }

    private get idleOut(): boolean { return this.renamed === 0 && !this.folders.some(f => f.back); }
    private get idleIn(): boolean { return this.renamed === 0 && this.folders.length === 0; }

    /** What `translate` makes of `message`, or the message as it is when that fails: a request must still be answered. */
    private guarded<T>(message: T, translate: () => T): T {
        try {
            return translate();
        } catch (error) {
            // Straight to stderr: over stdio the console, and so the logger, writes to the connection.
            if (!this.failed) process.stderr.write(`#1026: a message passed with its paths untranslated: ${error instanceof Error ? error.stack : String(error)}\n`);
            this.failed = true;
            return message;
        }
    }

    /** A message from the client, as the server is to read it. */
    public incoming<T>(message: T): T {
        return this.guarded(message, () => this.translateIn(message));
    }

    private translateIn<T>(message: T): T {
        const { method, params } = message as WireMessage;
        if (method === 'textDocument/didOpen' && typeof params?.textDocument?.uri === 'string') this.opened(params.textDocument.uri);
        else if (method === 'clarion/updatePaths') this.announced(params ?? {});
        if (this.idleIn) return message;
        const toServer = (s: string) => this.toServer(s);
        if (!method || !TEXT_SYNC.test(method)) return this.walk(message, toServer) as T;
        const uri = params?.textDocument?.uri;
        const server = typeof uri === 'string' ? toServer(uri) : uri;
        return server === uri ? message : { ...message, params: { ...params, textDocument: { ...params.textDocument, uri: server } } };
    }

    /** A message to the client, with every open document and announced folder under the client's name. */
    public outgoing<T>(message: T): T {
        return this.guarded(message, () => this.idleOut ? message : this.walk(message, s => this.toClient(s)) as T);
    }

    /**
     * The server has handled the close of the document it calls `server`. A pass the close cut
     * short reports it a little later (clarion/diagnosticsStatus `superseded`), and the client
     * must know the file by that name: the names are kept for lingerMs.
     */
    public closed(server: string): void {
        const doc = this.open.get(keyOf(server));
        // Opened again before this close was handled: the name is still in use.
        if (!doc || --doc.count > 0) return;
        if (this.idleIn) return this.forget(doc);
        doc.forget = setTimeout(() => this.forget(doc), this.lingerMs);
        doc.forget.unref();
    }

    private forget(doc: OpenDocument): void {
        clearTimeout(doc.forget);
        this.open.delete(keyOf(doc.server));
        this.serverNames.delete(doc.client);
        if (doc.server !== doc.client) this.renamed--;
        this.outPattern = undefined;
    }

    private opened(client: string): void {
        // A closed document's names give way: the file may be opened under the other one now.
        for (const doc of [...this.open.values()]) {
            if (doc.count === 0 && (doc.client === client || keyOf(doc.server) === keyOf(client))) this.forget(doc);
        }
        const known = this.serverNames.get(client);
        if (known !== undefined) { this.open.get(keyOf(known))!.count++; return; }
        let server = SHORT_NAME.test(client) ? longUri(client) : client;
        let other = this.open.get(keyOf(server));
        if (other?.count === 0) { this.forget(other); other = undefined; }
        if (other) {
            // The file is open under its other name too: two documents for the client, and as
            // before two for the server. The one opened first has the long name there; this one
            // takes the name that is left.
            if (keyOf(other.client) === keyOf(client)) return; // two encodings of one name
            server = this.open.has(keyOf(client)) ? other.client : client;
            if (this.open.has(keyOf(server))) return;
        }
        this.open.set(keyOf(server), { client, server, count: 1 });
        this.serverNames.set(client, server);
        if (server !== client) this.renamed++;
        this.outPattern = undefined;
    }

    /**
     * The folders of a solution load that are given under a short path. The solution's own and its
     * projects' are given back so; a library, redirection or macro folder is not, for the client
     * may use no short path itself, only the Clarion settings do. Nor is one the client also
     * names by its long path, or names a folder below by it.
     */
    private announced(params: Record<string, unknown>): void {
        const paths = Object.entries(params)
            .flatMap(([name, v]) => Array.isArray(v) ? v
                : name === 'solutionFilePath' && typeof v === 'string' ? [path.win32.dirname(v)]
                : name === 'macros' && v ? Object.values(v) : [])
            .filter((v): v is string => typeof v === 'string' && DRIVE_PATH.test(v))
            .map(v => v.replace(/[\\/]+$/, ''));
        const own = [path.win32.dirname(String(params.solutionFilePath ?? '')), ...(params.projectPaths as string[] ?? [])]
            .map(v => String(v).replace(/[\\/]+$/, ''));
        const same = (p: string) => p.replace(/\\/g, '/').toLowerCase();
        const byName = new Map<string, Folder>();
        for (const client of paths) {
            const long = client.includes('~') ? longPath(client) : client;
            if (long !== client && !byName.has(same(client))) {
                byName.set(same(client), { client, long, back: own.includes(client) && !paths.some(p => (same(p) + '/').startsWith(same(long) + '/')) });
            }
        }
        // The innermost folder first: it is the one a file is named by.
        this.folders = [...byName.values()].sort((a, b) => b.long.length - a.long.length);
        this.outPattern = undefined;
    }

    private toServer(s: string): string {
        const doc = this.serverNames.get(s);
        if (doc !== undefined) return doc;
        const isUri = /^file:\/\/\//i.test(s);
        if (!this.folders.length || !(isUri || DRIVE_PATH.test(s))) return s;
        const parts = (isUri ? s.slice(8) : s).split(/[\\/]/);
        const decoded = isUri ? parts.map(decode) : parts;
        for (const { client, long } of this.folders) {
            const from = client.split(/[\\/]/), to = long.split(/[\\/]/);
            if (!from.every((part, i) => part.toLowerCase() === decoded[i]?.toLowerCase())) continue;
            const lead = parts.slice(0, from.length).join('/').length;
            const named = to.map((part, i) => part === from[i] ? parts[i] : isUri ? encodeURIComponent(part) : part);
            const rest = s.slice((isUri ? 8 : 0) + lead);
            return (isUri ? s.slice(0, 8) : '') + named.join(!isUri && s.includes('\\') ? '\\' : '/') + rest;
        }
        return s;
    }

    private toClient(s: string): string {
        if (s.length < 4 || !/[\\/]/.test(s)) return s;
        this.outPattern ??= this.buildOutPattern();
        return s.replace(this.outPattern, (match: string, uri?: string, folderUri?: string) => {
            if (uri) return this.open.get(keyOf(uri))?.client ?? match;
            const found = decode(folderUri ? match.slice(8) : match).replace(/[\\/]+/g, '/').toLowerCase();
            const folder = this.folders.find(f => f.long.replace(/\\/g, '/').toLowerCase() === found);
            if (!folder) return match;
            const slashed = folder.client.replace(/\\/g, '/');
            if (folderUri) return match.slice(0, 8) + slashed.split('/').map((p, i) => i ? encodeURIComponent(p) : p.toLowerCase().replace(':', '%3A')).join('/');
            return match.includes('\\') ? folder.client : slashed;
        });
    }

    /**
     * Group 1 is the whole URI of a document, group 2 the URI of a folder, and the rest a folder's
     * path. The documents come first: one the client opened under the long name keeps it in a
     * folder announced under the short one, so with such a folder every document is listed.
     */
    private buildOutPattern(): RegExp {
        const back = this.folders.filter(f => f.back);
        const docs = [...this.open.values()].filter(d => back.length > 0 || d.server !== d.client)
            .map(d => anyEncoding(decode(d.server).replace(/^file:\/\/\//i, '')));
        const uris = back.map(f => anyEncoding(f.long.replace(/\\/g, '/')));
        const paths = back.map(f => f.long.split(/[\\/]/).map(escaped).join('[\\\\/]+'));
        const none = '(?!)';
        // A URI ends with the string, at a fragment, or where a markdown link or a quote does; a
        // space does not end it, for the server writes names with spaces unencoded.
        const end = '(?=$|[#?)\\]>"`\\r\\n]|:\\d)';
        return new RegExp(`(file:\\/\\/\\/(?:${docs.join('|') || none}))${end}`
            + `|(file:\\/\\/\\/(?:${uris.join('|') || none}))(?=$|[/#?)\\]>"\`\\r\\n])`
            + `|(?<![A-Za-z/])(?:${paths.join('|') || none})(?=$|[\\\\/)\\]>"'\`\\r\\n])`, 'gi');
    }

    /** `value` with `name` applied to every string and property name in it; itself when nothing changes. */
    private walk(value: unknown, name: (s: string) => string): unknown {
        if (typeof value === 'string') return name(value);
        if (!value || typeof value !== 'object') return value;
        if (Array.isArray(value)) {
            const items = value.map(v => this.walk(v, name));
            return items.some((v, i) => v !== value[i]) ? items : value;
        }
        const copy: Record<string, unknown> = {};
        let changed = false;
        for (const [key, was] of Object.entries(value)) {
            const newKey = name(key);
            const now = TEXT.has(key) ? was : this.walk(was, name);
            changed ||= newKey !== key || now !== was;
            const there = copy[newKey];
            // Two encodings of one file in a WorkspaceEdit's `changes` become one name.
            copy[newKey] = Array.isArray(there) && Array.isArray(now) ? [...there, ...now] : now;
        }
        return changed ? copy : value;
    }
}

/**
 * Puts `translator` between the transport and the connection. Call before createConnection: it
 * makes the reader and writer itself, from the command line, and has no other place to step in.
 * Covers --node-ipc and --stdio; --socket and --pipe use reader and writer classes the library does
 * not share with these, and pass untranslated.
 */
export function translateShortPaths(translator: ShortPathTranslator): void {
    for (const Reader of [IPCMessageReader, StreamMessageReader]) {
        const listen = Reader.prototype.listen;
        Reader.prototype.listen = function (this: any, callback: (message: any) => void) {
            return listen.call(this, message => callback(translator.incoming(message)));
        };
    }
    for (const Writer of [IPCMessageWriter, StreamMessageWriter]) {
        const write = Writer.prototype.write;
        Writer.prototype.write = function (this: any, message: any) {
            return write.call(this, translator.outgoing(message));
        };
    }
}
