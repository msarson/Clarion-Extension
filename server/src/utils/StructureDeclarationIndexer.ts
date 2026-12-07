import { extractParentName, DerivableKeyword } from './ParentClassName';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import * as path from 'path';
import { RedirectionFileParserServer, RedirectionEntry } from '../solution/redirectionFileParserServer';
import { SolutionManager } from '../solution/solutionManager';
import LoggerManager from '../logger';
import { serverSettings } from '../serverSettings';
import { resolutionEnvironmentKey } from '../solution/resolutionEnvironmentKey'; // #568
import { readSourceTextAsync } from './SourceText'; // #879
import { DeclaredValueParser } from '../tokenizer/DeclaredValueParser';
import { terminatorOnLine } from './ConditionalCompile';

const logger = LoggerManager.getLogger('StructureDeclarationIndexer');
logger.setLevel('error');
// Always-on build timing (#290) — the SDI build is the dominant background cost on large
// installations; its duration/reuse stats must be visible in a release VSIX.
const perfLogger = LoggerManager.getLogger('StructureDeclarationIndexer.Perf', 'perf');

/**
 * #290 — on-disk declaration cache, keyed by file mtime.
 *
 * The index scan itself is a light regex pass, but on a large installation it still reads
 * thousands of libsrc `.inc`/`.equ` files (~27s measured on a VM). Library files essentially
 * never change, so the scan results are persisted to a per-project JSON in the OS temp dir;
 * a rebuild stats each file and reuses the cached declarations when the mtime is unchanged —
 * warm builds then cost one stat per file instead of a read + scan.
 * Bump DISK_CACHE_VERSION whenever StructureDeclarationInfo or the scanner semantics change.
 */
// v2 (#362): entries now also carry procedure declarations (`procs`).
// v4 (#392): scanSourceForProcedures now excludes CLASS/INTERFACE member prototypes
// from the bare-name procedure index (previously indexed identically to a
// global procedure — see the structureStack tracking in that function).
// v5: TYPE_PATTERN's label now accepts a colon (e.g. GLOB:SomeType). Without this bump,
// a per-file cached entry whose mtime hasn't changed since before the fix keeps replaying
// the OLD scan result forever — the mtime-keyed cache has no way to know the SCANNER
// changed, only that the FILE didn't: a rebuilt index can carry tens of thousands of
// names and still answer zero hits for a colon-qualified type until this bump forces a
// real rescan.
// v6: extractSearchPaths now resolves relative .red entries (`.\`) against the PROJECT
// dir instead of the .red file's dir, so a project's OWN .inc files are finally scanned.
// This changes the FILE SET, not just the parse — every existing cache predates those
// files entirely (a real project's own source directory can go from contributing a
// single incidental file to dozens of genuine local declarations once this lands).
// v7 (#623): extractParent now accepts a colon in the parent's NAME, so `CLASS(MyOwn:Base)`
// indexes with a parentName instead of none. Same trap as v5 — the file has not changed, so
// without this bump every warm cache keeps serving the old parentless entry and the whole
// inheritance chain stays broken for exactly the classes the fix is for.
// v8: scanSourceForDeclarations no longer indexes a structure declared inside a CLASS
// body or a `,TYPE` structure (a member, not a global type). Library files
// never change, so without this bump every warm cache keeps those member entries.
// v9: an ITEMIZE now closes on an indented END (it stayed open, prefixing every later
// EQUATE in the file), and extractPre accepts a colon-qualified prefix (`PRE(AB:CD)`).
// v10: a labelled ITEMIZE with an empty prefix (`Label ITEMIZE,PRE` / `,PRE()`) names its
// members `Label:Name` (they were bare), and a member already spelled `Pre:Name` is no
// longer prefixed a second time.
// v11 (#879): sources decoded as the editor decodes them (names, line content).
// v12: scanSourceForProcedures closes a one-line structure ended by END (`Inner GROUP(T) END`,
// `Holder CLASS,TYPE END`). Left open, it kept its class open until the next END or period
// line, and the procedures before that line were missing from the cached `procs`.
// v13 (#917): both scans count every terminator that ends a one-line structure (`END.`, `END END`, `. END`).
// v14 (#918): both scans count the terminators that end a member line too (`X LONG END`, `Run PROCEDURE() END`).
// v15 (#919): scanSourceForProcedures counts the terminators that end a line inside a MAP or MODULE (`Helper PROCEDURE() END`, `MODULE('x') END`).
// v16 (#921): both scans leave an unconditional OMIT block out wherever it is. What was read
// from one (`This file is old` as a FILE named This, an omitted procedure) is in every cache.
// v17 (#912): scanSourceForProcedures finds a procedure or method body whose label holds a
// colon (`Fn:Co PROCEDURE`, `Glo:Class.Method PROCEDURE`). No cached `procs` has one.
// v18 (#927): scanSourceForProcedures reads a line that continues the one before (`|`) as part
// of it. A class header's `MODULE('x.clw')` attribute on a continuation line opened a MODULE:
// the members of that class, and the attributes on a prototype's continuation line, are in
// the cached `procs`, and the procedures after such a class are missing from them.
const DISK_CACHE_VERSION = 18;

interface SdiDiskCacheEntry {
    mtimeMs: number;
    decls: StructureDeclarationInfo[];
    /** #362 — procedure/method declarations from the same scan (may be absent in a v1 cache; treated as []). */
    procs?: ProcedureDeclarationInfo[];
}

/**
 * #483 — is this project source a PROGRAM file? Decided once from the file's head
 * and kept with the cache. `mtimeMs` is recorded for diagnosis; the verdict is
 * NOT re-validated per sweep — a file does not change between PROGRAM and MEMBER
 * in practice, and re-stat'ing every module on every sweep would cost exactly the
 * per-I/O tax #355 moved off the startup path. A wiped cache re-derives it.
 */
interface SdiProgramVerdict {
    mtimeMs: number;
    isProgram: boolean;
}

interface SdiDiskCacheFile {
    version: number;
    projectPath: string;
    files: Record<string, SdiDiskCacheEntry>;
    /** #483 — PROGRAM/MEMBER verdicts for the project sources, keyed by lower-cased path. */
    programs?: Record<string, SdiProgramVerdict>;
}

/**
 * All declaration types that the indexer recognises.
 * ITEMIZE_EQUATE = an EQUATE inside an ITEMIZE block (name is already PRE-expanded).
 */
export type StructureType =
    | 'CLASS'
    | 'INTERFACE'
    | 'QUEUE'
    | 'GROUP'
    | 'RECORD'
    | 'FILE'
    | 'VIEW'
    | 'EQUATE'
    | 'ITEMIZE'
    | 'ITEMIZE_EQUATE';

/**
 * Structure kinds whose parenthesised parent contributes its members to the
 * child, so a member miss on the child must continue into that parent:
 * `CLASS(Base)` inherits methods and properties, and `QUEUE(Type)` /
 * `GROUP(Type)` take the parent's field layout the same way.
 *
 * Kept as ONE predicate because the ascent is decided in two independent
 * resolvers — two hand-maintained type lists drift, which is how a
 * `QUEUE(Group)` field became silently unresolvable while `CLASS(Base)` worked.
 *
 * `VIEW(File)` is deliberately excluded: the parenthesised name there is a
 * join's primary file, not a layout the VIEW inherits.
 */
export function inheritsMembersFromParent(structureType: StructureType | undefined): boolean {
    return structureType === 'CLASS' || structureType === 'QUEUE' || structureType === 'GROUP';
}

/** A single declaration found during a file scan */
export interface StructureDeclarationInfo {
    /** Original-case label as it appears in source (ITEMIZE_EQUATE names are PRE:Name expanded) */
    name: string;
    filePath: string;
    /** 0-based line number */
    line: number;
    structureType: StructureType;
    /** Inheritance / parent type, e.g. CLASS(Base) → "Base" */
    parentName?: string;
    /** MODULE attribute value, e.g. CLASS,MODULE('x.clw') → "x.clw" */
    moduleName?: string;
    isType: boolean;
    lineContent: string;
}

/**
 * #362 — a procedure/method declaration found during a file scan. Kept SEPARATE
 * from StructureDeclarationInfo (and a separate index) so procedure names never
 * appear in the type `find()` results — the #361 hover type-gate does
 * `find(name).length > 0` and would regress if procedures polluted it.
 *
 * Captured cheaply by the same regex line-scan the SDI uses — NO tokenizer — so
 * cross-file hover/F12/implementation can answer "where is procedure X declared?"
 * with an O(1) index lookup instead of tokenizing the include universe (#362).
 */
export interface ProcedureDeclarationInfo {
    /** Original-case label; dotted (`Class.Method`) for method implementations. */
    name: string;
    filePath: string;
    /** 0-based line number */
    line: number;
    /** `method` when the label is dotted (an implementation), else `procedure`. */
    kind: 'procedure' | 'method';
    /** Text after the PROCEDURE/FUNCTION keyword: params + return type + attributes. */
    signature: string;
    lineContent: string;
    /**
     * #909 — set by an implementations-only scan alone, on a procedure whose data section
     * (its PROCEDURE line to its CODE) declares classes: each one's label, the 0-based line
     * of its CLASS declaration, the labels of its method prototypes (one per prototype) and
     * the interfaces its declaration says it IMPLEMENTS. Never in the default scan, whose
     * output the declaration index caches.
     */
    localClasses?: { name: string; line: number; methods: string[]; implements: string[] }[];
}

/** Per-project index */
export interface StructureIndex {
    /** name (lowercase) → all declarations with that name across all scanned files */
    byName: Map<string, StructureDeclarationInfo[]>;
    lastIndexed: number;
    projectPath: string;
}

/** Minimal interface consumed by providers — allows easy substitution/testing */
export interface IStructureDeclarationIndex {
    find(name: string, projectPath?: string): StructureDeclarationInfo[];
    /** #571 — lookup on behalf of a file: its project's redirection order first, then any index. */
    findFor(name: string, fromFile?: string | null): StructureDeclarationInfo[];
    findProcedure(name: string, projectPath?: string): ProcedureDeclarationInfo[];
    /** #517 — true once any project's procedure index is built. */
    hasProcedureIndex(): boolean;
    /** #483 — true when the index build classified this path as a PROGRAM file. */
    isProgramFile(filePath: string): boolean;
    findInFile(fileName: string, projectPath?: string): StructureDeclarationInfo[];
    getOrBuildIndex(projectPath: string): Promise<StructureIndex>;
    buildIndex(projectPath: string): Promise<StructureIndex>;
    clearCache(): void;
    clearProjectCache(projectPath: string): void;
}

// ---------------------------------------------------------------------------
// Regex patterns — all require label to start at column 0
// ---------------------------------------------------------------------------
// The label may be colon-qualified (e.g. GLOB:SomeType), same shape as EQUATE_PATTERN
// below. A `[A-Za-z_]\w*`-only label silently dropped every colon-prefixed
// CLASS/QUEUE/GROUP/etc. declaration from the index (no match at all — the character
// right after the bare-name portion isn't whitespace, so the whole line missed).
const TYPE_PATTERN =
    /^([A-Za-z_][\w:]*)\s+(CLASS|INTERFACE|QUEUE|GROUP|RECORD|FILE|VIEW)\b/i;
const ITEMIZE_PATTERN =
    /^([A-Za-z_]\w*)\s+ITEMIZE\b/i;
/** Blank-label ITEMIZE: indented keyword with no label at col 0, e.g. "          ITEMIZE,PRE(CLType)" */
const ITEMIZE_BLANK_PATTERN =
    /^\s+ITEMIZE\b/i;
// #298: Clarion ships a handful of DECLARATION-ONLY .clw files (equates/property/keycode
// constants — no implementations). The .inc/.equ-only scan filter skipped them, so names like
// CtrlShiftP (KEYCODES.CLW) were invisible to every SDI consumer — hover resolved them via the
// include chain while the undeclared-variable diagnostic flagged them. Whitelisted by basename
// rather than widening to *.clw: scanning thousands of implementation modules would bloat the
// index with module-local equates that aren't in scope elsewhere.
const DECLARATION_CLW_FILES = new Set([
    'equates.clw',
    'keycodes.clw',
    'property.clw',
    'errors.clw',
    'printer.clw',
    'tplequ.clw',
]);

const EQUATE_PATTERN =
    /^([A-Za-z_][\w:]*)\s+EQUATE\b/i;
const END_PATTERN =
    /^END\b/i;
// A structure closes with a `.` terminator as often as with END — on a line of its own
// (`.`, or collapsed: `. .` or `..` = two ENDs; PERIODS_ONLY_PATTERN), or trailing its
// header or its last member line (sameLineCloses).
const PERIODS_ONLY_PATTERN = /^\.[.\s]*$/;
/**
 * How many structures a line closes with the terminators that end it. After a structure
 * header: `Rec GROUP,PRE(R).` or `Settings GROUP(SomeType) END`, where `remainder` is the
 * header after its label and keyword, so a label ending in END (`Backend GROUP`) is never
 * read. Strings are blanked first. Shared by both scanners: scanSourceForProcedures once
 * counted only the period form, which left the END form open.
 *
 * #917 — one close for each terminator in the run that ends the line, as the compiler counts
 * them (test-programs/OneLineEndTest): a period or the word END, with spaces or semicolons
 * between and after. `END.`, `END END` and `. END` are two closes, `END END.` three. Nothing
 * before that run counts.
 *
 * #918 — the compiler counts the same run after a member (`X LONG END`, `Run PROCEDURE() END`,
 * `X LONG END.`) and on the last line of a header continued with `|` (`PRE(Inn) END`), so a
 * member line is passed whole. Its label cannot be the run: END must stand as a word, and a
 * line that starts with END or is only periods is taken before this is asked. Member lines
 * once counted their trailing periods only, which left the END forms open.
 *
 * END is a terminator only as a word of its own. Glued to a period, a colon or a word
 * character it ends a name (`SELF.End`, `Loc:End`), which a code line can end in, and a code
 * line is read here whenever a structure is still on the stack. So `.END` with no space,
 * which the compiler refuses, closes nothing; `. END`, `END.`, `;END` and `)END` close.
 */
const TERMINATOR_RUN_PATTERN = /(?:(?:\.|(?<![.:\w])END\b)[\s;]*)+$/i;
function sameLineCloses(remainder: string): number {
    const code = remainder.replace(/'[^']*'/g, "''");
    const run = TERMINATOR_RUN_PATTERN.exec(code);
    return run ? (run[0].match(/\.|END/gi) as RegExpMatchArray).length : 0;
}
// #362 — a column-0 label followed by PROCEDURE or FUNCTION. Captures the label
// (bare or dotted `Class.Method`), the keyword, and the trailing signature.
// PROCEDURE and FUNCTION are equivalent in modern Clarion (both return values),
// so both are procedure declarations.
// #912 — a colon is legal in a label (help: Declaration and Statement Labels), on either side
// of the dot: `Fn:Co`, `Glo:Class.Method`, `Holder.Pre:Run`, `Glo:Class.I:Work.Do:Work` all
// build on Clarion 10. Without it here the default scan found none of those bodies, while
// the implementations-only scan (#909) read them through a pattern of its own. Both scans
// use this one now; what the default scan finds is cached by the declaration index, so a
// change here needs a DISK_CACHE_VERSION bump.
const PROCEDURE_PATTERN =
    /^([A-Za-z_][\w:.]*)\s+(?:PROCEDURE|FUNCTION)\b(.*)$/i;
// #909 — each interface a CLASS declaration names: `IMPLEMENTS(IName)`.
const IMPLEMENTS_PATTERN = /\bIMPLEMENTS\s*\(\s*([A-Za-z_][\w:]*)\s*\)/gi;
// #362 — MAP/MODULE prototype-context detection (shorthand procedure form).
// MODULE('...') and a MAP structure both open a prototype context; inside it a
// keyword-less `Name(...)` (or indented `Name PROCEDURE`) is a declaration.
const MODULE_OPEN_PATTERN = /^MODULE\s*\(/i;
// MAP takes no attributes, so the keyword must END the (comment-stripped) line.
// A bare `\b` here matched any line whose first word is `Map` — e.g. a class
// MEMBER named Map (`Map PROCEDURE(ASTRING name),SIGNED` in libsrc ablwinr.clw):
// that bumped mapDepth, the class's END was then eaten by the mapDepth close
// above instead of popping structureStack, and every Class.Method implementation
// later in the file was dropped as "inside a CLASS".
const MAP_OPEN_PATTERN = /^(?:[A-Za-z_][\w:]*\s+)?MAP\s*$/i;
// #919 — an unconditional `OMIT('terminator')` that starts a line or follows a semicolon.
// The form with a condition, `OMIT('***',_Flag_)`, does not match, and neither does the
// directive after a label (`Skip OMIT('***')`), which the compiler refuses.
const UNCONDITIONAL_OMIT_PATTERN = /(?:^|;)\s*OMIT\s*\(\s*'((?:[^']|'')*)'\s*\)/gi;
// #920 — a conditional `OMIT('terminator',expression)` or `COMPILE('terminator',expression)`,
// placed the same way. `COMPILE('***')` with no condition is always compiled, and does not match.
const CONDITIONAL_BLOCK_PATTERN = /(?:^|;)\s*(?:OMIT|COMPILE)\s*\(\s*'((?:[^']|'')*)'\s*,[^)]*\)/gi;
/** The first match of a directive pattern on a comment-stripped line, outside any string. */
function directiveOnLine(line: string, pattern: RegExp): { start: number; end: number; terminator: string } | null {
    for (const m of line.matchAll(pattern)) {
        const inString = (line.slice(0, m.index).split("'").length - 1) % 2 === 1;
        if (!inString) return { start: m.index as number, end: (m.index as number) + m[0].length, terminator: m[1].replace(/''/g, "'") };
    }
    return null;
}
/** The first unconditional OMIT directive on a comment-stripped line, outside any string. */
const unconditionalOmit = (line: string) => directiveOnLine(line, UNCONDITIONAL_OMIT_PATTERN);
/**
 * #921 — leaves unconditional `OMIT('terminator')` blocks out of a line-by-line scan, as the
 * compiler does wherever the block is (test-programs/OneLineEndTest, the omit and mapOmit
 * cases): in a data section it declares nothing and opens nothing, inside a structure it
 * takes its own lines out of the body, in a code section it is not compiled, and a column-0
 * `Name PROCEDURE` in it starts no procedure. Both scanners read their lines through one of
 * these. Before #921 only scanSourceForProcedures skipped the block, and only while a MAP or
 * MODULE was open (#919); read as code, `This file is old` was a FILE named This, an omitted
 * header went on the structure stack and an omitted END took a real structure off it.
 *
 * The block runs from the directive to the first line that holds the terminator, anywhere on
 * it and in the same case, and that whole line is omitted. What precedes the directive on
 * its own line is read; the rest of that line is not, and when the terminator is there too
 * (`OMIT('***') ! ***`) the block is that line alone. A block that is never ended, which the
 * compiler refuses, runs to the end of the file.
 *
 * Not the conditional forms: `OMIT('***',_Flag_)` and `COMPILE('***',_Flag_)` depend on a
 * value the scan does not have, and `COMPILE('***')` is always compiled. Limit: a directive
 * inside a conditional block the compiler leaves out is taken as read.
 */
function omitBlockReader() {
    let terminator: string | null = null;
    return {
        /** Whether the line is in an open block, and so not read. The terminator line ends the block. */
        omits(rawLine: string): boolean {
            if (terminator === null) return false;
            if (terminatorOnLine(rawLine, terminator, true)) terminator = null;
            return true;
        },
        /**
         * What is read of a line outside a block: `code`, which is `rawLine` without its
         * comment, or the part of it before an OMIT directive, which opens a block.
         */
        read(rawLine: string, code: string): string {
            // Asked of every line of every file: the directive pattern runs only on a line
            // that holds the word.
            if (!/omit/i.test(code)) return code;
            const omit = unconditionalOmit(code);
            if (!omit) return code;
            const rest = rawLine.slice(rawLine.indexOf(code) + omit.end);
            if (!terminatorOnLine(rest, omit.terminator, true)) terminator = omit.terminator;
            return code.slice(0, omit.start);
        },
    };
}
/** The first conditional OMIT or COMPILE directive on a comment-stripped line, outside any string. */
const conditionalBlock = (line: string) => directiveOnLine(line, CONDITIONAL_BLOCK_PATTERN);

// #920 — a line written as a prototype is, for the lines of a conditional block in a MAP,
// which may be prototypes or may be prose the compiler never reads. `Name(` or
// `Label PROCEDURE|FUNCTION`, a balanced parameter list when there is one, and then nothing,
// attributes after commas (`,LONG,PROC`, `,NAME('x')`, `,*STRING`, `,?`), a semicolon, a `|`
// or the terminators. A directive, an INCLUDE and a MODULE header are written the same way.
const PROTOTYPE_KEYWORD_PATTERN = /^[A-Za-z_][\w:.]*\s+(?:PROCEDURE|FUNCTION)\b\s*/i;
const PROTOTYPE_NAME_PATTERN = /^[A-Za-z_][\w:.]*\s*(?=\()/;
const PROTOTYPE_ATTRIBUTE = String.raw`\*?(?:\?|[A-Za-z_][\w:.]*(?:\s*\((?:[^()]|\([^()]*\))*\))?)`;
const PROTOTYPE_TAIL_PATTERN = new RegExp(String.raw`^(?:\s*,\s*${PROTOTYPE_ATTRIBUTE})*\s*(?:,\s*)?(?:$|;|\||\.|END\b)`, 'i');
/**
 * Whether a comment-stripped, trimmed line is written as a prototype is. The compiler takes
 * more (test-programs/OneLineEndTest): a prototype needs no parameter list (`Bare.`,
 * `Bare,LONG END`) and no comma before its return type (`Helper(LONG) LONG END`). Those are
 * left out on purpose: `Moved.` and `Notes (old) moved.` have the same shape, and only the
 * types of the program tell them apart. Prose that does pass: `Notes (old), moved.`.
 */
function writtenAsPrototype(line: string): boolean {
    const code = line.replace(/'[^']*'/g, "''");
    const head = PROTOTYPE_KEYWORD_PATTERN.exec(code) ?? PROTOTYPE_NAME_PATTERN.exec(code);
    if (!head) return false;
    let rest = code.slice(head[0].length);
    if (rest.startsWith('(')) {
        let depth = 0;
        let close = 0;
        for (; close < rest.length; close++) {
            if (rest[close] === '(') depth++;
            else if (rest[close] === ')' && --depth === 0) break;
        }
        // A parameter list that goes on to the next line.
        if (close === rest.length) return code.endsWith('|');
        rest = rest.slice(close + 1);
    }
    return PROTOTYPE_TAIL_PATTERN.test(rest);
}
const SHORTHAND_PROTO_PATTERN =
    /^([A-Za-z_][\w.:]*)\s*(?:\(|PROCEDURE\b|FUNCTION\b)/i;
// Names that take a `(` inside a MAP/MODULE but are NOT procedures.
const PROC_CONTEXT_EXCLUDE = new Set<string>([
    'MODULE', 'MAP', 'END', 'INCLUDE', 'COMPILE', 'OMIT', 'SECTION', 'EQUATE',
    'CLASS', 'INTERFACE', 'QUEUE', 'GROUP', 'RECORD', 'FILE', 'VIEW', 'WINDOW',
    'REPORT', 'APPLICATION', 'MENUBAR', 'MENU', 'TOOLBAR', 'SHEET', 'TAB',
    'OPTION', 'ITEMIZE', 'JOIN'
]);

/**
 * Extract the PRE attribute value from an ITEMIZE line, e.g. "Color ITEMIZE(0),PRE(Clr)" → "Clr".
 * A prefix may itself contain a colon (`ITEMIZE,PRE(AB:CD)` → members `AB:CD:Name`); a `\w`-only
 * match found no prefix there and indexed the members under their bare names.
 */
function extractPre(line: string, label?: string): string {
    const m = /,\s*PRE\b(?:\s*\(\s*([A-Za-z_][\w:]*)?\s*\))?/i.exec(line);
    if (!m) return '';
    // An empty prefix (`,PRE` or `,PRE()`) uses the ITEMIZE's own label: `Color ITEMIZE,PRE`
    // names its members `Color:Name`. With no label there is no prefix.
    return m[1] ?? label ?? '';
}

/**
 * PRE-expand an ITEMIZE member: `Red` → `Color:Red`. A member already spelled with the
 * prefix keeps its name (`BtnState ITEMIZE,PRE()` / `BtnState:Normal EQUATE(1)` declares
 * `BtnState:Normal`, not `BtnState:BtnState:Normal`); any other colon label is prefixed.
 */
export function expandItemizeMember(pre: string, rawName: string): string {
    if (!pre || rawName.toUpperCase().startsWith(pre.toUpperCase() + ':')) return rawName;
    return `${pre}:${rawName}`;
}

/**
 * Extract parent name from TYPE(...) clause.
 *
 * #623: this is the eighth and most consequential copy of the `CLASS(Parent)` read — it fills
 * `parentName` in the index every other tier falls back to, so its `\w` (which stops at a colon)
 * meant a class derived from `MyOwn:Base` was indexed with no parent at all, and no amount of
 * fixing the callers would have recovered it.
 */
function extractParent(keyword: string, line: string): string | undefined {
    return extractParentName(line, [keyword as DerivableKeyword]) ?? undefined;
}

/** Extract MODULE('...') attribute */
function extractModule(line: string): string | undefined {
    const m = /,\s*MODULE\s*\(\s*['"]?([^'")\s]+)['"]?\s*\)/i.exec(line);
    return m ? m[1] : undefined;
}

/**
 * Scan raw source text for all indexable declarations.
 * All Clarion labels are at column 0, so regex anchoring to ^ is correct.
 * EQUATEs inside ITEMIZE blocks are emitted with PRE-expanded names.
 */
export function scanSourceForDeclarations(
    source: string,
    filePath: string
): StructureDeclarationInfo[] {
    const results: StructureDeclarationInfo[] = [];
    const lines = source.split(/\r?\n/);

    // ITEMIZE context: when inside an ITEMIZE block, EQUATEs get the PRE prefix
    let inItemize = false;
    let itemizePre = '';
    let itemizeLine = 0;

    // Open TYPE_PATTERN structures, innermost last. A structure declared inside a CLASS
    // body or inside any `,TYPE` structure is a member, reached through its owner - never
    // by its bare name. A member label sits at column 0 like every other label, so the
    // column cannot tell a member from a global: only the enclosing structure can.
    // Without tracking it, a member such as
    // `Settings GROUP(SomeType)` inside a library CLASS was indexed as a global GROUP
    // named Settings: every undeclared `Settings.` then got that type's fields as
    // completion, and the #361 hover gate passed for a name no include declares.
    const structureStack: { kind: string; isType: boolean; name: string; sawBody: boolean }[] = [];
    // #921 — unconditional OMIT blocks are left out (omitBlockReader).
    const omitBlocks = omitBlockReader();

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        if (omitBlocks.omits(rawLine)) continue;

        // Strip inline comment so it doesn't confuse patterns. A `!` inside a string starts
        // none: cut there, `Inner GROUP(T),NAME('x!y').` lost its `.` and stayed open.
        // #921 — and an OMIT directive with the rest of its line.
        const trimmed = omitBlocks.read(rawLine, DeclaredValueParser.stripTrailingComment(rawLine).trimEnd()).trimEnd();

        if (!trimmed) continue;

        // Exit ITEMIZE on END. `trimmed` keeps its indentation, and an ITEMIZE's END is
        // usually indented like its keyword — testing it raw left the block open, so every
        // EQUATE to the end of the file took the last PRE (`EVENT:X` became `Pre:EVENT:X`).
        if (inItemize && (END_PATTERN.test(trimmed.trim()) || PERIODS_ONLY_PATTERN.test(trimmed.trim()))) {
            inItemize = false;
            itemizePre = '';
            continue;
        }

        // ITEMIZE block start (labeled or blank-label)
        let m: RegExpExecArray | null;
        if ((m = ITEMIZE_PATTERN.exec(trimmed))) {
            const name = m[1];
            const pre = extractPre(trimmed, name);
            results.push({
                name,
                filePath,
                line: i,
                structureType: 'ITEMIZE',
                parentName: undefined,
                moduleName: undefined,
                isType: false,
                lineContent: trimmed
            });
            inItemize = true;
            itemizePre = pre;
            itemizeLine = i;
            continue;
        }

        // Blank-label ITEMIZE: no name to emit, but we must enter ITEMIZE state
        // so that member EQUATEs get the correct PRE-prefixed names (e.g. CLType:BYTE)
        if (ITEMIZE_BLANK_PATTERN.test(trimmed)) {
            inItemize = true;
            itemizePre = extractPre(trimmed);
            itemizeLine = i;
            continue;
        }

        // EQUATE
        if ((m = EQUATE_PATTERN.exec(trimmed))) {
            const rawName = m[1];
            if (inItemize) {
                const expandedName = expandItemizeMember(itemizePre, rawName);
                results.push({
                    name: expandedName,
                    filePath,
                    line: i,
                    structureType: 'ITEMIZE_EQUATE',
                    parentName: undefined,
                    moduleName: undefined,
                    isType: false,
                    lineContent: trimmed
                });
            } else {
                results.push({
                    name: rawName,
                    filePath,
                    line: i,
                    structureType: 'EQUATE',
                    parentName: undefined,
                    moduleName: undefined,
                    isType: false,
                    lineContent: trimmed
                });
            }
            continue;
        }

        const t = trimmed.trim();
        // A structure closes with END or a `.` - on its own line, trailing a member
        // line (`Field LONG.`), or collapsed (`. .`). Same forms scanSourceForProcedures pops.
        if (structureStack.length > 0 && END_PATTERN.test(t)) {
            structureStack.pop();
            continue;
        }
        if (structureStack.length > 0 && PERIODS_ONLY_PATTERN.test(t)) {
            let closes = (t.match(/\./g) as RegExpMatchArray).length;
            while (closes-- > 0 && structureStack.length > 0) structureStack.pop();
            continue;
        }

        // Type-like structures (CLASS, INTERFACE, QUEUE, GROUP, RECORD, FILE, VIEW)
        if ((m = TYPE_PATTERN.exec(trimmed))) {
            const name = m[1];
            const keyword = m[2].toUpperCase() as StructureType;
            const remainder = trimmed.substring(m[0].length);
            const isType = /,\s*TYPE\b/i.test(remainder) || /\bTYPE\b/i.test(remainder);
            // COMPILE/OMIT alternatives give ONE structure two header lines that share
            // one body and one END: the second header repeats the open structure's name
            // before any body line. It replaces that header rather than nesting in it.
            let top: (typeof structureStack)[number] | undefined = structureStack[structureStack.length - 1];
            const alternate = !!top && !top.sawBody && top.name.toLowerCase() === name.toLowerCase();
            // A CLASS/INTERFACE cannot be declared inside another structure (a member can
            // only reference one), so its header always starts a top-level declaration and
            // closes anything left open above it.
            if (!alternate && (keyword === 'CLASS' || keyword === 'INTERFACE')) {
                structureStack.length = 0;
                top = undefined;
            }
            const enclosing = alternate ? structureStack.slice(0, -1) : structureStack;
            const isMember = enclosing.some(s => s.kind === 'CLASS' || s.isType);
            if (!isMember) {
                results.push({
                    name,
                    filePath,
                    line: i,
                    structureType: keyword,
                    parentName: extractParent(keyword, trimmed),
                    moduleName: keyword === 'CLASS' ? extractModule(trimmed) : undefined,
                    isType,
                    lineContent: trimmed
                });
            }
            if (alternate) structureStack.pop();
            else if (top) top.sawBody = true;   // a nested structure is part of its owner's body
            structureStack.push({ kind: keyword, isType, name, sawBody: false });
            // Closed on the same line: `Rec GROUP,PRE(R).`, `Settings GROUP(SomeType) END`.
            let closes = sameLineCloses(remainder);
            while (closes-- > 0 && structureStack.length > 0) structureStack.pop();
            continue;
        }

        // A terminator that ends a member line (`Field LONG.`, `Field LONG END`) closes its
        // structure after that line (#918).
        if (structureStack.length > 0) {
            // A member line is body. Around an alternative header, the COMPILE/OMIT line is
            // excluded by name and the terminator line is never a column-0 label.
            if (/^[A-Za-z_]/.test(trimmed) && !/^(COMPILE|OMIT)\s*\(/i.test(t)) structureStack[structureStack.length - 1].sawBody = true;
            let closes = sameLineCloses(t);
            while (closes-- > 0 && structureStack.length > 0) structureStack.pop();
        }
    }

    return results;
}

/**
 * #362 — scan raw source for procedure/method declarations (MAP/MODULE
 * prototypes, global PROCEDURE/FUNCTION implementations, and `Class.Method`
 * implementations). A column-0 label followed by PROCEDURE/FUNCTION is a
 * declaration in Clarion — the same cheap regex line-scan the SDI uses, no
 * tokenizer. Comments are stripped first (matching scanSourceForDeclarations).
 *
 * #909 — `implementationsOnly` keeps the procedure and `Class.Method` bodies and
 * drops every prototype (MAP, MODULE and, as always, CLASS members): what a file
 * implements rather than what it declares. The default is what the declaration
 * index caches, so it must not change without a DISK_CACHE_VERSION bump.
 */
export function scanSourceForProcedures(
    source: string,
    filePath: string,
    options: { implementationsOnly?: boolean } = {}
): ProcedureDeclarationInfo[] {
    const results: ProcedureDeclarationInfo[] = [];
    const lines = source.split(/\r?\n/);

    // #362 — inside a MAP/MODULE prototype context, procedures are declared in the
    // Clarion *shorthand* form: an (often indented) label with NO PROCEDURE/FUNCTION
    // keyword, e.g.  `NetDebugTrace(string),long,proc,pascal,name('...'),DLL(...)`.
    // This is exactly what the tokenizer recognises in processShorthandProcedures.
    // We track MAP/MODULE nesting line-by-line and capture those `Name(...)` lines;
    // without this the library MODULE prototypes (NetTalk et al.) never index, so
    // the hover/definition fast-paths can never fire for them.
    let mapDepth = 0;
    // Tracks currently-open TYPE_PATTERN structures (CLASS/INTERFACE/QUEUE/GROUP/
    // RECORD/FILE/VIEW) so a column-0 `Name PROCEDURE/FUNCTION` line found while a
    // CLASS or INTERFACE is open is recognised as a member prototype, not a global
    // procedure. Clarion class bodies are often written unindented (member labels
    // at column 0, same shape as a real top-level declaration) — without this, a
    // line like `Test PROCEDURE(...)` inside `SomeClass CLASS,TYPE...END` indexes
    // identically to a real global procedure, and the bare name then resolves via
    // SymbolFinderService.findProcedureViaIndex (and so the undeclared-variable
    // diagnostic's cross-file augmentation) to an unrelated class's member. Same
    // defect class fixed for hover in PR #391 (MemberLocatorService
    // .isVariableLookupCandidate) — a separate, tokenizer-free code path that fix
    // never touched. Non-CLASS/INTERFACE kinds are tracked too, purely so their own
    // END pops correctly instead of prematurely closing an outer CLASS/INTERFACE
    // (e.g. an inline GROUP field declared inside a class).
    const structureStack: string[] = [];
    // #909 — the procedure whose data section the scan is in (implementations-only scans).
    let dataOwner: ProcedureDeclarationInfo | null = null;
    // #909 — the local class whose body the scan is in, while it is open.
    let openLocalClass: { name: string; line: number; methods: string[]; implements: string[] } | null = null;
    let localClassHeaderContinues = false;

    // #919, #921 — unconditional OMIT blocks are left out (omitBlockReader).
    const omitBlocks = omitBlockReader();
    // #920 — the terminator of the conditional OMIT or COMPILE block the scan is in, when that
    // block was opened inside a MAP or MODULE, and whether the line before, in that block,
    // was one that counts and goes on with `|`.
    let conditionalTerminator: string | null = null;
    let conditionalLineContinues = false;
    // #927 — whether the line read before this one ended in `|`.
    let previousLineContinues = false;

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        // #920 — a conditional block ends at the first line that holds its terminator,
        // anywhere on it: that is where the compiler ends a block it leaves out, a nested
        // directive naming the same terminator included (test-programs/OneLineEndTest,
        // mapCompileSkippedEndsAtDirective). The line itself is still a line of the block: a
        // compiled block includes it (mapCompileTrueTerminatorLineEnd). A block inside this
        // one is not followed: left out, this one does not read it, and compiled, the lines
        // of the inner one are in this one too.
        // The block is followed only while the MAP it was opened in is open. Once that MAP
        // has closed, inside the block (its END there) or not, a MAP opened later is outside
        // the block as far as the scan can know, and every line of it counts.
        if (mapDepth === 0) {
            conditionalTerminator = null;
            conditionalLineContinues = false;
        }
        const inConditionalBlock = conditionalTerminator !== null;
        if (conditionalTerminator !== null && terminatorOnLine(rawLine, conditionalTerminator, true)) conditionalTerminator = null;
        // #919, #921 — a line of an unconditional OMIT block is not read (omitBlockReader).
        if (omitBlocks.omits(rawLine)) continue;
        if (rawLine.length === 0) continue;

        // Strip inline comment (same rule as scanSourceForDeclarations: a `!` in a string starts none).
        let t = DeclaredValueParser.stripTrailingComment(rawLine).trim();
        if (!t) continue;

        const atColumnZero = rawLine[0] !== ' ' && rawLine[0] !== '\t';

        // #919, #921 — an unconditional OMIT directive opens a block, and only what precedes
        // it on its line is read (omitBlockReader).
        t = omitBlocks.read(rawLine, t).trim();
        if (!t) continue;
        // #927 — a line that goes on from the one before (which ended in `|`, comment
        // stripped) is the rest of that statement: it declares nothing and opens no MAP or
        // MODULE. A class header continued with its MODULE attribute first on the next line
        // (`MODULE('x.clw'), |`) was read as a MODULE opening, and the member prototypes of
        // the class as MODULE procedures.
        const continuesLine = previousLineContinues;
        previousLineContinues = t.endsWith('|');
        // #920 — a conditional OMIT('terminator',expression) or COMPILE('terminator',expression)
        // inside a MAP or MODULE. The scan cannot evaluate the condition, so the lines of the
        // block may be prototypes, or prose the compiler never reads: `These were moved.`
        // would close the MAP. Inside the block the terminators that end a line count only
        // when the line is written as a prototype is, or goes on from one that is. Outside a
        // block every line of a MAP counts, as it has since #919: there the compiler reads
        // each line, and a prototype can be as little as `Bare.`.
        if (mapDepth > 0 && conditionalTerminator === null) {
            const block = conditionalBlock(t);
            if (block) {
                const rest = rawLine.slice(rawLine.indexOf(t) + block.end);
                if (!terminatorOnLine(rest, block.terminator, true)) conditionalTerminator = block.terminator;
            }
        }
        const closesCount: boolean = !inConditionalBlock || conditionalLineContinues || writtenAsPrototype(t);
        conditionalLineContinues = inConditionalBlock && closesCount && t.endsWith('|');

        // #909 — CODE ends the data section. At column 0 `Code` is a label, not the statement.
        if (dataOwner && !atColumnZero && /^CODE\b/i.test(t)) dataOwner = null;
        // #909 — a local class's declaration continued with `|`: its attributes go on.
        if (openLocalClass && localClassHeaderContinues) {
            for (const im of t.matchAll(IMPLEMENTS_PATTERN)) openLocalClass.implements.push(im[1]);
            localClassHeaderContinues = t.endsWith('|');
        }

        // --- MAP/MODULE structure tracking -------------------------------------
        // Close first so a MAP/MODULE that ends on the same conceptual line pops.
        // #919 — the compiler closes one level for each terminator in the run that ends a
        // line here, as it does for a structure (test-programs/OneLineEndTest): `END END`,
        // `END.` and `..` on a line of their own close the MODULE and its MAP. A line that
        // starts with END closes at least one, as it always did. Never below zero.
        if (mapDepth > 0 && (END_PATTERN.test(t) || PERIODS_ONLY_PATTERN.test(t))) {
            mapDepth = Math.max(0, mapDepth - Math.max(1, sameLineCloses(t)));
            continue;
        }
        // A MODULE('...') opens a prototype context (with or without an enclosing MAP).
        // #919 — and may close on the same line: `MODULE('x') END`, `MODULE('x') END END`.
        if (!continuesLine && MODULE_OPEN_PATTERN.test(t)) {
            mapDepth = Math.max(0, mapDepth + 1 - sameLineCloses(t));
            continue;
        }
        // A MAP structure (bare `MAP` or `Label MAP`) opens a prototype context.
        if (!continuesLine && MAP_OPEN_PATTERN.test(t)) {
            mapDepth++;
            continue;
        }

        // --- CLASS/INTERFACE/QUEUE/GROUP/... structure tracking -----------------
        // Innermost-first: a nested structure's own close pops it before any
        // enclosing CLASS/INTERFACE is affected. A structure closes with a `.`
        // terminator as often as with END — including a TRAILING terminator on
        // the last member line (`Field1 STRING(10).`) and collapsed multi-closes
        // (`. .` = two ENDs). Every form must pop: a period-closed CLASS that
        // stays on the stack keeps `inClassOrInterface` true to EOF, silently
        // dropping every later genuine global procedure in the file from the
        // index (F12/hover fast-path regression).
        if (structureStack.length > 0 && END_PATTERN.test(t)) {
            structureStack.pop();
            continue;
        }
        if (structureStack.length > 0 && PERIODS_ONLY_PATTERN.test(t)) {
            let closes = (t.match(/\./g) as RegExpMatchArray).length;
            while (closes-- > 0 && structureStack.length > 0) structureStack.pop();
            continue;
        }
        if (structureStack.length === 0) openLocalClass = null;
        const typeMatch = TYPE_PATTERN.exec(t);
        if (typeMatch) {
            // #909 — a CLASS declared directly in a procedure's data section is local to it.
            if (dataOwner && atColumnZero && structureStack.length === 0 && typeMatch[2].toUpperCase() === 'CLASS') {
                openLocalClass = { name: typeMatch[1], line: i, methods: [], implements: [...t.matchAll(IMPLEMENTS_PATTERN)].map(im => im[1]) };
                localClassHeaderContinues = t.endsWith('|');
                (dataOwner.localClasses ??= []).push(openLocalClass);
            }
            structureStack.push(typeMatch[2].toUpperCase());
            // Opens and closes on the same line: `Rec GROUP,PRE(R1).` or
            // `Inner GROUP(PointType) END`. Counting only the period form left the
            // END form open: the CLASS's own END popped the GROUP instead, and the
            // CLASS stayed open until the next line that starts with END or ends with
            // a period (in code, often the END of the next IF, LOOP or CASE). The
            // procedures before that line were read as member prototypes. Outside a
            // class the stale entry kept the stack from emptying, so a CLASS declared
            // in a data section before such a line was not seen as local (#909).
            let closes = sameLineCloses(t.substring(typeMatch[0].length));
            while (closes-- > 0 && structureStack.length > 0) structureStack.pop();
            continue;
        }
        const inClassOrInterface = structureStack.some(
            k => k === 'CLASS' || k === 'INTERFACE'
        );
        // A terminator that ends a member line closes its structure AFTER the line
        // itself — a `LastField LONG.` or `Done PROCEDURE() END` line is still
        // INSIDE the class it terminates, so `inClassOrInterface` above is
        // deliberately the pre-pop snapshot used to classify THIS line. #918 — END
        // counts here as a period does, and so the last line of a `|` continuation.
        // #909 — a member prototype of the local class being read: one label per prototype.
        if (openLocalClass && atColumnZero && structureStack.length === 1) {
            const member = PROCEDURE_PATTERN.exec(t);
            if (member) openLocalClass.methods.push(member[1]);
        }
        if (structureStack.length > 0) {
            let closes = sameLineCloses(t);
            while (closes-- > 0 && structureStack.length > 0) structureStack.pop();
        }
        // #919 — the same for a line inside a MAP or MODULE: a prototype (or the last line
        // of one continued with `|`) that ends in a run of terminators closes a level for
        // each, after the line itself. `Helper PROCEDURE(LONG) END` as the last prototype of
        // a MODULE closes the MODULE, `END END` the MODULE and the MAP. Left uncounted, the
        // MAP stayed open until the next line of code starting with END: procedure bodies
        // were dropped as prototypes, calls were read as prototypes, and a class after the
        // MAP lost its END to the counter. `inMapOrModule` is the snapshot that classifies
        // THIS line. #920 — not for a line of a conditional block that is not written as a
        // prototype is (`closesCount`).
        const inMapOrModule = mapDepth > 0;
        if (inMapOrModule && closesCount) mapDepth = Math.max(0, mapDepth - sameLineCloses(t));

        // --- Column-0 explicit form: `Name PROCEDURE/FUNCTION ...` --------------
        // Global implementations and `Class.Method` bodies live at column 0 — but
        // so do class/interface MEMBER prototypes in many real codebases
        // (unindented style), which must NOT be indexed as bare global names.
        // #909 — inside a MAP/MODULE the same form is a prototype, which an
        // implementations-only scan leaves out.
        if (atColumnZero && !continuesLine && !inClassOrInterface && !(options.implementationsOnly && inMapOrModule)) {
            const m = PROCEDURE_PATTERN.exec(t);
            if (m) {
                const name = m[1];
                const found: ProcedureDeclarationInfo = {
                    name,
                    filePath,
                    line: i,
                    kind: name.includes('.') ? 'method' : 'procedure',
                    signature: (m[2] ?? '').trim(),
                    lineContent: t
                };
                results.push(found);
                // #909 — its data section starts here. Limit: a method's own data section is
                // not tracked. The compiler does accept a class declared there
                // (test-programs/LocalClassTest, classInMethodData), so such a class reads as
                // not local to any procedure.
                if (options.implementationsOnly) dataOwner = found.kind === 'procedure' ? found : null;
                continue;
            }
        }

        // --- MAP/MODULE shorthand prototypes -----------------------------------
        // Inside a prototype context, `Name(...)` (keyword-less) or an indented
        // `Name PROCEDURE/FUNCTION` is a declaration. Exclude directives/structure
        // keywords that also take a `(` (INCLUDE, MODULE, GROUP, …).
        if (inMapOrModule && !continuesLine && !options.implementationsOnly) {
            const sh = SHORTHAND_PROTO_PATTERN.exec(t);
            if (sh && !PROC_CONTEXT_EXCLUDE.has(sh[1].toUpperCase())) {
                results.push({
                    name: sh[1],
                    filePath,
                    line: i,
                    kind: sh[1].includes('.') ? 'method' : 'procedure',
                    signature: t.substring(sh[1].length).trim(),
                    lineContent: t
                });
            }
        }
    }

    return results;
}

/**
 * Singleton indexer — scans .inc files via redirection paths for each project.
 * Partitioned by project path so same-name symbols from different projects don't collide.
 */
export class StructureDeclarationIndexer implements IStructureDeclarationIndex {
    private static instance: StructureDeclarationIndexer;
    private indexes: Map<string, StructureIndex> = new Map();
    /**
     * #362 — procedure index, parallel to `indexes`, keyed by the same normalized
     * project key: procNameLower → all procedure/method declarations with that name.
     * Kept separate from the type `indexes` so procedure names never appear in the
     * type `find()` results (the #361 hover gate would regress).
     */
    private procIndexes: Map<string, Map<string, ProcedureDeclarationInfo[]>> = new Map();
    /** #483 — per project key: PROGRAM/MEMBER verdicts for its .clw sources (persisted with the cache). */
    private programVerdicts: Map<string, Record<string, SdiProgramVerdict>> = new Map();
    /** #483 — project keys whose verdicts gained entries since the cache was last written. */
    private programVerdictsDirty: Set<string> = new Set();
    /** In-flight build promises — prevents duplicate parallel builds for the same project */
    private pendingBuilds: Map<string, Promise<StructureIndex>> = new Map();

    private constructor() {}

    public static getInstance(): StructureDeclarationIndexer {
        if (!StructureDeclarationIndexer.instance) {
            StructureDeclarationIndexer.instance = new StructureDeclarationIndexer();
        }
        return StructureDeclarationIndexer.instance;
    }

    /** Normalise a project path that may arrive URI-encoded (e.g. c%3A → c:) or as a file:// URI */
    private normalizeKey(projectPath: string): string {
        let p = projectPath;
        try { p = decodeURIComponent(p); } catch { /* leave as-is if malformed */ }
        p = p.replace(/^file:\/\/\/?/i, '');
        return path.normalize(p);
    }

    /** Returns true if the index for this project path is already built and cached */
    isIndexed(projectPath: string): boolean {
        return this.indexes.has(this.normalizeKey(projectPath));
    }

    /** Returns true if ANY project index is built (e.g. a solution is loaded). */
    hasAnyIndex(): boolean {
        return this.indexes.size > 0;
    }

    async getOrBuildIndex(projectPath: string): Promise<StructureIndex> {
        // Without a redirection file we cannot meaningfully scan anything.
        // Return an empty uncached index so the first real call after solution
        // load builds and caches correctly (cache is also cleared on solution load).
        if (!serverSettings.redirectionFile) {
            return { byName: new Map(), lastIndexed: 0, projectPath };
        }
        const key = this.normalizeKey(projectPath);
        if (this.indexes.has(key)) {
            return this.indexes.get(key)!;
        }
        // Coalesce concurrent callers onto the same in-flight build
        if (this.pendingBuilds.has(key)) {
            return this.pendingBuilds.get(key)!;
        }

        // #290: with a solution loaded, never spawn a NEW scan keyed on an arbitrary directory.
        // Several callers fall back to `path.dirname(file)` for files that aren't project members
        // (shared .inc directories, generated-source subdirs); those requests were launching full
        // directory scans (17–60s measured) that raced the real per-project build and starved
        // concurrent validators. Redirect them to an existing / in-flight / first-project index —
        // its scan already covers the RED search paths + libsrc where such files live. Genuine
        // no-solution mode (no SolutionManager) keeps the #184 last-resort dir-keyed build.
        const sm = SolutionManager.getInstance();
        if (sm) {
            // Solution still parsing (projects not yet populated): a request in this window would
            // otherwise launch a dir-keyed scan that races the whole load (measured: a 'src' build
            // firing the same millisecond parseSolution started, starving project parsing).
            // Return an empty UNCACHED index — validators are deferred anyway, interactive callers
            // degrade for a few seconds, and the real per-project prebuild follows solutionReady.
            if (sm.solution.projects.length === 0) {
                return { byName: new Map(), lastIndexed: 0, projectPath };
            }
            const isProjectKey = sm.solution.projects.some(p => this.normalizeKey(p.path) === key);
            if (!isProjectKey) {
                const existing = this.indexes.values().next();
                if (!existing.done) return existing.value;
                const pending = this.pendingBuilds.values().next();
                if (!pending.done) return pending.value;
                return this.getOrBuildIndex(sm.solution.projects[0].path);
            }
        }
        const buildPromise = this.buildIndex(key).then(index => {
            this.indexes.set(key, index);
            this.pendingBuilds.delete(key);
            return index;
        }).catch(err => {
            this.pendingBuilds.delete(key);
            throw err;
        });
        this.pendingBuilds.set(key, buildPromise);
        return buildPromise;
    }

    /** Stats of the most recent buildIndex call (exposed for perf lines and tests). */
    public lastBuildStats: { files: number; scanned: number; reusedFromDisk: number; ms: number } | null = null;

    /** #355 — stats of the most recent BACKGROUND validation (exposed for perf lines and tests). */
    public lastValidationStats: { files: number; scanned: number; reusedFromDisk: number; drift: boolean; ms: number } | null = null;

    /**
     * #355 — fired after a background validation found drift (an external change made
     * between sessions) and swapped the corrected declarations into the live index.
     * server.ts wires this to the #340 debounced open-document revalidation.
     */
    public onDrift?: (projectPath: string) => void;

    /** #355 — in-flight background validations, chained per project key. */
    private backgroundValidations: Map<string, Promise<void>> = new Map();

    /**
     * #357 — when true, a cache-trusted build records its drift sweep as PENDING
     * instead of launching it immediately. The startup orchestrator sets this so
     * the 4,104-stat sweep does not race FRG / RefIndex / the revalidation pass /
     * interactive code actions on an op-rate-bound disk (the [352-355] retest
     * showed those overlapping and starving code actions 9-26s). The sweep is
     * drained as the LAST step of the sequential background lane. Off by default,
     * so non-startup callers (tests, on-demand builds) keep the #355 behaviour.
     */
    public deferBackgroundValidation = false;

    /** #357 — drift sweeps deferred during a cache-trusted startup, drained via runDeferredValidations(). */
    private deferredValidations: Array<{
        projectPath: string;
        allFiles: string[];
        diskCache: SdiDiskCacheFile;
        index: StructureIndex;
        procsOnly: Set<string>;
    }> = [];

    /** Resolves when the background validation for this project (if any) has completed. */
    whenValidated(projectPath: string): Promise<void> {
        return this.backgroundValidations.get(this.normalizeKey(projectPath)) ?? Promise.resolve();
    }

    /**
     * #357 — run every drift sweep deferred by a cache-trusted startup, STRICTLY
     * one at a time (await each fully before the next starts). Called by the
     * startup orchestrator as the final step of the background lane, after FRG,
     * RefIndex, and the revalidation pass — so at most one disk sweep is ever
     * in flight. Safe to call when nothing is pending (no-op).
     */
    async runDeferredValidations(): Promise<void> {
        const pending = this.deferredValidations.splice(0);
        for (const d of pending) {
            this.launchBackgroundValidation(d.projectPath, d.allFiles, d.diskCache, d.index, d.procsOnly);
            await this.whenValidated(d.projectPath);
        }
    }

    async buildIndex(projectPath: string): Promise<StructureIndex> {
        const startTime = Date.now();
        const byName = new Map<string, StructureDeclarationInfo[]>();
        let total = 0;
        let scanned = 0;
        let reusedFromDisk = 0;
        let fileCount = 0;

        try {
            const redStart = Date.now();
            const redirectionParser = new RedirectionFileParserServer();
            const entries = await redirectionParser.parseRedFileAsync(projectPath);
            const searchPaths = this.extractSearchPaths(entries, projectPath);

            if (serverSettings.libsrcPaths?.length) {
                for (const p of serverSettings.libsrcPaths) {
                    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
                        searchPaths.push(p);
                    }
                }
            }
            const redMs = Date.now() - redStart;

            logger.debug(`⏱️ [SDI] Starting scan of ${searchPaths.length} search paths for ${projectPath}`);

            const dirScanStart = Date.now();
            const allFiles: string[] = [];
            for (const dir of searchPaths) {
                if (fs.existsSync(dir)) {
                    const files = fs.readdirSync(dir)
                        .filter(f => /\.(inc|equ)$/i.test(f) || DECLARATION_CLW_FILES.has(f.toLowerCase()))
                        .map(f => path.join(dir, f));
                    allFiles.push(...files);
                }
            }
            fileCount = allFiles.length;
            const dirScanMs = Date.now() - dirScanStart;

            // #290: mtime-keyed disk cache — reuse prior scan results for unchanged files.
            // #311: async load + per-phase attribution — the one aggregate number couldn't
            // distinguish cache read (I/O), cache parse (CPU block), the stat/scan loop
            // (yielding — its wall-clock absorbs interleaved interactive work), and save.
            const { cache: diskCache, readMs: cacheReadMs, parseMs: cacheParseMs } = await this.loadDiskCache(projectPath);

            // #483 — add the project's PROGRAM files. Their MAPs carry the prototype of
            // every procedure a generated app declares in a MODULE('x.clw') block, none
            // of which live in an .inc — so until now none of them were indexed and every
            // hover / F12 / FAR on one paid the cross-file walk (~1.6s true-cold on the
            // 40-project rig). Only their PROCEDURE prototypes are kept (procsOnly): the
            // structure index must not gain PROGRAM-level data declarations, which its
            // consumers (missing-include checks, type lookups) treat as includable.
            const programFiles = await this.collectProgramFiles(projectPath, diskCache);
            const procsOnly = new Set(programFiles.map(f => f.toLowerCase()));
            allFiles.push(...programFiles);
            fileCount = allFiles.length;

            // #355: TRUST the disk cache at startup. The stat sweep exists to catch
            // external changes made between sessions, but 4,104 stats cost whatever the
            // machine's per-I/O tax is (97ms warm dev box … 7s cold/AV-taxed VM), and
            // the async validator pass gates on this build (#289) — so the sweep's price
            // was a straight diagnostics delay. Serve the cached declarations
            // immediately; the same batched/yielding sweep runs in the BACKGROUND and,
            // on drift, swaps the corrected declarations into this index IN PLACE and
            // fires onDrift (wired to the #340 debounced revalidation). Staleness
            // window: seconds, only after an external change, self-correcting — the
            // contract #340 already established for mid-session changes.
            if (diskCache && Object.keys(diskCache.files).length > 0) {
                for (const entry of Object.values(diskCache.files)) {
                    total += entry.decls.length;
                    for (const d of entry.decls) {
                        const key = d.name.toLowerCase();
                        if (!byName.has(key)) byName.set(key, []);
                        byName.get(key)!.push(d);
                    }
                }
                reusedFromDisk = Object.keys(diskCache.files).length;
                // #362 — build the procedure index from the same cached entries.
                const cachedProcIndex = this.buildProcIndex(Object.values(diskCache.files));
                this.procIndexes.set(this.normalizeKey(projectPath), cachedProcIndex);
                const index: StructureIndex = { byName, lastIndexed: Date.now(), projectPath: path.normalize(projectPath) };
                const duration = Date.now() - startTime;
                this.lastBuildStats = { files: fileCount, scanned: 0, reusedFromDisk, ms: duration };
                perfLogger.perf("SDI buildIndex complete", {
                    ms: duration,
                    red_ms: redMs,
                    dir_scan_ms: dirScanMs,
                    cache_read_ms: cacheReadMs,
                    cache_parse_ms: cacheParseMs,
                    stat_loop_ms: 0,
                    save_ms: 0,
                    cache_trusted: 'true',
                    files: fileCount,
                    scanned: 0,
                    reused_from_disk: reusedFromDisk,
                    declarations: total,
                    proc_names: cachedProcIndex.size,
                    project: path.basename(projectPath) || projectPath
                });
                // #357: defer the drift sweep onto the sequential lane at startup;
                // otherwise launch it immediately (the #355 default).
                if (this.deferBackgroundValidation) {
                    this.deferredValidations.push({ projectPath, allFiles, diskCache, index, procsOnly });
                } else {
                    this.launchBackgroundValidation(projectPath, allFiles, diskCache, index, procsOnly);
                }
                return index;
            }

            const { byName: scannedByName, freshEntries, total: scanTotal, scanned: scanScanned, reusedFromDisk: scanReused, statLoopMs } =
                await this.statScanFiles(allFiles, diskCache, procsOnly);
            for (const [k, v] of scannedByName) byName.set(k, v);
            total = scanTotal;
            scanned = scanScanned;
            reusedFromDisk = scanReused;
            // #362 — build the procedure index from the freshly-scanned entries.
            this.procIndexes.set(this.normalizeKey(projectPath), this.buildProcIndex(Object.values(freshEntries)));

            // Only rewrite the disk cache when something actually changed — a fully-warm build
            // (everything reused) would otherwise re-stringify ~70k declarations for nothing.
            const saveStart = Date.now();
            const cacheDirty = scanned > 0
                || !diskCache
                || Object.keys(freshEntries).length !== Object.keys(diskCache.files).length
                || this.programVerdictsDirty.has(this.normalizeKey(projectPath)); // #483
            if (cacheDirty) {
                await this.saveDiskCache(projectPath, freshEntries);
            }
            const saveMs = Date.now() - saveStart;

            const duration = Date.now() - startTime;
            logger.debug(`⏱️ [SDI] Built in ${duration}ms: ${total} declarations, ${byName.size} unique names`);
            this.lastBuildStats = { files: fileCount, scanned, reusedFromDisk, ms: duration };
            // #311: phase attribution. stat_loop_ms yields between batches, so its
            // wall-clock absorbs interleaved interactive work (contention, not cost);
            // cache_parse_ms is the only unavoidable single block.
            perfLogger.perf("SDI buildIndex complete", {
                ms: duration,
                red_ms: redMs,
                dir_scan_ms: dirScanMs,
                cache_read_ms: cacheReadMs,
                cache_parse_ms: cacheParseMs,
                stat_loop_ms: statLoopMs,
                save_ms: saveMs,
                files: fileCount,
                scanned,
                reused_from_disk: reusedFromDisk,
                declarations: total,
                project: path.basename(projectPath) || projectPath
            });

        } catch (err) {
            logger.error(`Error building index: ${err instanceof Error ? err.message : String(err)}`);
        }

        return { byName, lastIndexed: Date.now(), projectPath: path.normalize(projectPath) };
    }

    /**
     * The mtime-validating stat/scan sweep, shared by the cold full build and the
     * #355 background validation.
     *
     * #311: 20 → 64. The attributed trace put the warm path's cost in the stat
     * loop (4,104 stats / 205 batches / a setImmediate round-trip each ≈ 4.2s
     * wall). Stats are tiny I/O ops — 64-wide keeps chunks small while cutting
     * the yield rounds ~3×. Cold scans (reads + parses) ride the same batches;
     * 64 concurrent reads is well within Node's comfort.
     */
    private async statScanFiles(allFiles: string[], diskCache: SdiDiskCacheFile | null, procsOnly: Set<string> = new Set()): Promise<{
        byName: Map<string, StructureDeclarationInfo[]>;
        freshEntries: Record<string, SdiDiskCacheEntry>;
        total: number;
        scanned: number;
        reusedFromDisk: number;
        statLoopMs: number;
    }> {
        const byName = new Map<string, StructureDeclarationInfo[]>();
        const freshEntries: Record<string, SdiDiskCacheEntry> = {};
        let total = 0;
        let scanned = 0;
        let reusedFromDisk = 0;

        logger.debug(`⏱️ [SDI] Scanning ${allFiles.length} files in batches (disk cache: ${diskCache ? Object.keys(diskCache.files).length : 0} entries)`);

        const BATCH_SIZE = 64;
        const statLoopStart = Date.now();
        for (let i = 0; i < allFiles.length; i += BATCH_SIZE) {
            const batch = allFiles.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.all(batch.map(async f => {
                const stat = await fs.promises.stat(f).catch(() => null);
                if (!stat) return [] as StructureDeclarationInfo[];
                const key = f.toLowerCase();
                const cached = diskCache?.files[key];
                if (cached && cached.mtimeMs === stat.mtimeMs) {
                    reusedFromDisk++;
                    freshEntries[key] = cached;
                    return cached.decls;
                }
                const scanResult = await this.scanFile(f);
                scanned++;
                // #483 — a PROGRAM file contributes its MAP prototypes only; its global
                // data declarations must not enter the structure index.
                const decls = procsOnly.has(key) ? [] : scanResult.decls;
                freshEntries[key] = { mtimeMs: stat.mtimeMs, decls, procs: scanResult.procs };
                return decls;
            }));
            for (const decls of batchResults) {
                total += decls.length;
                for (const d of decls) {
                    const key = d.name.toLowerCase();
                    if (!byName.has(key)) byName.set(key, []);
                    byName.get(key)!.push(d);
                }
            }
            // Yield between batches to keep the event loop responsive
            await new Promise<void>(resolve => setImmediate(resolve));
        }

        return { byName, freshEntries, total, scanned, reusedFromDisk, statLoopMs: Date.now() - statLoopStart };
    }

    /**
     * #355 — validate a cache-trusted index against the file system in the background.
     * Chained per project key so two launches never run concurrent sweeps. On drift the
     * corrected declarations are swapped into the SAME index object callers already hold
     * (synchronous clear+refill — no await between — so readers never see a half state),
     * the disk cache is rewritten, and onDrift fires.
     */
    private launchBackgroundValidation(
        projectPath: string,
        allFiles: string[],
        diskCache: SdiDiskCacheFile,
        index: StructureIndex,
        procsOnly: Set<string> = new Set()
    ): void {
        const key = this.normalizeKey(projectPath);
        const prev = this.backgroundValidations.get(key) ?? Promise.resolve();
        const run = prev.then(async () => {
            const vStart = Date.now();
            const { byName, freshEntries, scanned, reusedFromDisk, statLoopMs } =
                await this.statScanFiles(allFiles, diskCache, procsOnly);
            const drift = scanned > 0
                || Object.keys(freshEntries).length !== Object.keys(diskCache.files).length
                || this.programVerdictsDirty.has(key); // #483 — newly classified sources must reach the cache
            if (drift) {
                index.byName.clear();
                for (const [k, v] of byName) index.byName.set(k, v);
                index.lastIndexed = Date.now();
                // #362 — swap the procedure index in place too.
                this.procIndexes.set(key, this.buildProcIndex(Object.values(freshEntries)));
                await this.saveDiskCache(projectPath, freshEntries);
            }
            this.lastValidationStats = { files: allFiles.length, scanned, reusedFromDisk, drift, ms: Date.now() - vStart };
            perfLogger.perf("SDI background validation complete", {
                ms: Date.now() - vStart,
                stat_loop_ms: statLoopMs,
                files: allFiles.length,
                scanned,
                reused_from_disk: reusedFromDisk,
                drift: String(drift),
                project: path.basename(projectPath) || projectPath
            });
            if (drift) {
                this.onDrift?.(key);
            }
        }).catch(err => {
            logger.error(`[#355] SDI background validation failed (index stays cache-trusted): ${err instanceof Error ? err.message : String(err)}`);
        });
        this.backgroundValidations.set(key, run);
    }

    /** Location of the per-project disk cache (OS temp dir — never pollutes the user's solution). */
    private diskCachePath(projectPath: string): string {
        // #568 — per install as well as per project: the scanned file set comes from its redirection.
        const hash = crypto.createHash('md5').update(`${this.normalizeKey(projectPath).toLowerCase()}|${resolutionEnvironmentKey()}`).digest('hex').slice(0, 16);
        return path.join(os.tmpdir(), 'clarion-extension-sdi', `sdi-${hash}.json`);
    }

    // #311: async read — the cache is tens of MB for a large installation and a SYNC
    // read on a cold disk blocked the loop for seconds (the 354ms→6.5s buildIndex
    // variance). The JSON.parse block remains (real CPU, reported separately).
    private async loadDiskCache(projectPath: string): Promise<{ cache: SdiDiskCacheFile | null; readMs: number; parseMs: number }> {
        const readStart = Date.now();
        try {
            const raw = await fs.promises.readFile(this.diskCachePath(projectPath), 'utf8');
            const parseStart = Date.now();
            const parsed = JSON.parse(raw) as SdiDiskCacheFile;
            const parseMs = Date.now() - parseStart;
            const readMs = parseStart - readStart;
            if (parsed?.version !== DISK_CACHE_VERSION || typeof parsed.files !== 'object') {
                return { cache: null, readMs, parseMs };
            }
            return { cache: parsed, readMs, parseMs };
        } catch {
            // missing / corrupt / stale-format → full scan
            return { cache: null, readMs: Date.now() - readStart, parseMs: 0 };
        }
    }

    private async saveDiskCache(projectPath: string, files: Record<string, SdiDiskCacheEntry>): Promise<void> {
        try {
            const file = this.diskCachePath(projectPath);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const key = this.normalizeKey(projectPath);
            const payload: SdiDiskCacheFile = {
                version: DISK_CACHE_VERSION,
                projectPath: key,
                files,
                programs: this.programVerdicts.get(key) // #483
            };
            this.programVerdictsDirty.delete(key);
            // Async write — the payload can be tens of MB on a big installation; a sync write
            // on top of the (already sync) stringify would block the loop. A failed save just
            // means the next start scans cold.
            await fs.promises.writeFile(file, JSON.stringify(payload));
        } catch (err) {
            logger.debug(`[SDI] disk cache save failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * #571 — lookup on behalf of a file (path or file URI): the index of the project that compiles
     * it first, then any index. Each project index lists a name's declarations in that project's
     * redirection order, so its first entry is the copy the compiler binds to; an unscoped
     * `find(name)` answers with whichever project index was built first. A file no project
     * compiles (an include opened on its own), or a name its project does not index, falls back to
     * the unscoped lookup.
     */
    findFor(name: string, fromFile?: string | null): StructureDeclarationInfo[] {
        if (fromFile) {
            try {
                const project = SolutionManager.getInstance()?.findProjectForFile(this.normalizeKey(fromFile));
                if (project?.path) {
                    const hit = this.indexes.get(this.normalizeKey(project.path))?.byName.get(name.toLowerCase());
                    if (hit?.length) return hit;
                }
            } catch { /* no solution loaded — unscoped below */ }
        }
        return this.find(name);
    }

    /** Case-insensitive name lookup across all indexed projects (or a specific one) */
    find(name: string, projectPath?: string): StructureDeclarationInfo[] {
        const key = name.toLowerCase();
        if (projectPath) {
            const idx = this.indexes.get(this.normalizeKey(projectPath));
            if (idx) {
                return idx.byName.get(key) ?? [];
            }
            // #290: no index under this key (typically a caller's `path.dirname(file)` fallback
            // for a non-member file — getOrBuildIndex no longer builds dir-keyed indexes when a
            // solution is loaded). Fall through to the cross-index search instead of silently
            // returning nothing.
        }
        for (const idx of this.indexes.values()) {
            const hit = idx.byName.get(key);
            if (hit?.length) return hit;
        }
        return [];
    }

    /** Find all declarations in a given file (by base filename, case-insensitive) */
    findInFile(fileName: string, projectPath?: string): StructureDeclarationInfo[] {
        const nameLower = fileName.toLowerCase();
        const results: StructureDeclarationInfo[] = [];

        const search = (idx: StructureIndex) => {
            for (const decls of idx.byName.values()) {
                for (const d of decls) {
                    if (path.basename(d.filePath).toLowerCase() === nameLower) {
                        results.push(d);
                    }
                }
            }
        };

        if (projectPath) {
            const idx = this.indexes.get(this.normalizeKey(projectPath));
            if (idx) search(idx);
        } else {
            for (const idx of this.indexes.values()) search(idx);
        }

        return results;
    }

    /**
     * #362 — case-insensitive procedure lookup across all indexed projects (or a
     * specific one). Answers "where is procedure/method X declared?" from the
     * index — no include-chain walk, no tokenize. Empty when the proc index isn't
     * built yet (callers fall back to their existing walk).
     */
    /**
     * #483 — was this file classified as a PROGRAM file by the index build? A hit
     * in a PROGRAM's MAP is global to that program (the walk has always reported
     * it as such), unlike a hit in a module-callout INC, which is module-scoped.
     */
    isProgramFile(filePath: string): boolean {
        const key = filePath.toLowerCase();
        for (const verdicts of this.programVerdicts.values()) {
            const v = verdicts[key];
            if (v) return v.isProgram;
        }
        return false;
    }

    /** #517 — true once at least one project's procedure index is built, so a
     *  consumer can tell "no declaration of this name" from "the index isn't ready". */
    hasProcedureIndex(): boolean {
        return this.procIndexes.size > 0;
    }

    findProcedure(name: string, projectPath?: string): ProcedureDeclarationInfo[] {
        const key = name.toLowerCase();
        if (projectPath) {
            const idx = this.procIndexes.get(this.normalizeKey(projectPath));
            if (idx) return idx.get(key) ?? [];
            // Fall through to cross-index search (mirrors find()'s #290 behaviour).
        }
        // #483 — aggregate across EVERY project index, not the first that answers.
        // Returning the first project's hits alone hid the second project's same-named
        // prototype from callers that decide "unique hit → trust it" or "prefer the
        // hit in my own project" (#364): they never saw the competitor. Same file+line
        // reached through two projects' shared search paths is reported once.
        const seen = new Set<string>();
        const all: ProcedureDeclarationInfo[] = [];
        for (const idx of this.procIndexes.values()) {
            for (const hit of idx.get(key) ?? []) {
                const id = `${hit.filePath.toLowerCase()}|${hit.line}`;
                if (seen.has(id)) continue;
                seen.add(id);
                all.push(hit);
            }
        }
        return all;
    }

    clearCache(): void {
        this.indexes.clear();
        this.procIndexes.clear();
    }

    clearProjectCache(projectPath: string): void {
        const key = this.normalizeKey(projectPath);
        this.indexes.delete(key);
        this.procIndexes.delete(key);
    }

    /** #362 — scan a file for both structure declarations and procedure declarations. */
    private async scanFile(filePath: string): Promise<{ decls: StructureDeclarationInfo[]; procs: ProcedureDeclarationInfo[] }> {
        try {
            const source = await readSourceTextAsync(filePath);
            return {
                decls: scanSourceForDeclarations(source, filePath),
                procs: scanSourceForProcedures(source, filePath)
            };
        } catch {
            return { decls: [], procs: [] };
        }
    }

    /**
     * #483 — the PROGRAM files among this project key's sources (every project the
     * solution keys on this directory — generated multi-app solutions put all their
     * .cwproj in one folder). Verdicts come from the cache where present; sources
     * the cache has never seen get one bounded head read, batched and yielding.
     * Without a solution (no project source lists) there is nothing to classify.
     */
    private async collectProgramFiles(projectPath: string, diskCache: SdiDiskCacheFile | null): Promise<string[]> {
        const key = this.normalizeKey(projectPath);
        const sm = SolutionManager.getInstance();
        if (!sm || sm.solution.projects.length === 0) return [];

        const verdicts: Record<string, SdiProgramVerdict> = { ...(diskCache?.programs ?? {}) };
        const candidates = new Set<string>();
        for (const project of sm.solution.projects) {
            if (this.normalizeKey(project.path) !== key) continue;
            for (const sf of project.sourceFiles ?? []) {
                if (!/\.clw$/i.test(sf.name)) continue;
                const abs = sf.getAbsolutePath();
                if (abs) candidates.add(abs);
            }
        }

        const programs: string[] = [];
        const unknown: string[] = [];
        for (const f of candidates) {
            const v = verdicts[f.toLowerCase()];
            if (v) { if (v.isProgram) programs.push(f); }
            else unknown.push(f);
        }

        const BATCH_SIZE = 64;
        let classified = 0;
        for (let i = 0; i < unknown.length; i += BATCH_SIZE) {
            const batch = unknown.slice(i, i + BATCH_SIZE);
            const results = await Promise.all(batch.map(async f => ({ f, verdict: await this.readProgramVerdict(f) })));
            for (const { f, verdict } of results) {
                if (!verdict) continue;
                verdicts[f.toLowerCase()] = verdict;
                classified++;
                if (verdict.isProgram) programs.push(f);
            }
            await new Promise<void>(resolve => setImmediate(resolve));
        }

        this.programVerdicts.set(key, verdicts);
        if (classified > 0) this.programVerdictsDirty.add(key);
        if (classified > 0 || programs.length > 0) {
            logger.debug(`[SDI] #483 PROGRAM files for ${path.basename(projectPath) || projectPath}: ${programs.length} of ${candidates.size} sources (${classified} newly classified)`);
        }
        return programs;
    }

    /**
     * #483 — PROGRAM or MEMBER? Reads the first 4 KB and looks at the first line that
     * is not blank or a comment: `PROGRAM` or `Label PROGRAM` means PROGRAM. A UTF-8
     * BOM is tolerated. Null when the file cannot be read.
     */
    private async readProgramVerdict(filePath: string): Promise<SdiProgramVerdict | null> {
        let handle: fs.promises.FileHandle | undefined;
        try {
            const stat = await fs.promises.stat(filePath);
            handle = await fs.promises.open(filePath, 'r');
            const buf = Buffer.alloc(4096);
            const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
            const head = buf.toString('latin1', 0, bytesRead).replace(/^ï»¿/, '');
            const firstCode = head.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0 && !l.startsWith('!'));
            const isProgram = !!firstCode && /^(?:[A-Za-z_][\w:]*\s+)?PROGRAM\b/i.test(firstCode);
            return { mtimeMs: stat.mtimeMs, isProgram };
        } catch {
            return null;
        } finally {
            await handle?.close().catch(() => undefined);
        }
    }

    /** #362 — build a name→procedures index from a set of cache entries. */
    private buildProcIndex(entries: Iterable<SdiDiskCacheEntry>): Map<string, ProcedureDeclarationInfo[]> {
        const byProcName = new Map<string, ProcedureDeclarationInfo[]>();
        for (const entry of entries) {
            for (const p of entry.procs ?? []) {
                const k = p.name.toLowerCase();
                let bucket = byProcName.get(k);
                if (!bucket) { bucket = []; byProcName.set(k, bucket); }
                bucket.push(p);
            }
        }
        return byProcName;
    }

    private extractSearchPaths(entries: RedirectionEntry[], projectPath?: string): string[] {
        const paths = new Set<string>();
        for (const entry of entries ?? []) {
            for (const dirPath of entry?.paths ?? []) {
                let resolved = dirPath;
                if (!path.isAbsolute(dirPath)) {
                    // Relative entries (`.`, `.\`, `.\classes`) resolve against the PROJECT
                    // directory, per Clarion 11.1 docs — RedirectionFileParserServer already
                    // does exactly this (see its 01d635ef / cfaa7584 comments); this method
                    // re-implemented the resolution and kept the wrong base. The .red dir is
                    // wrong for the global-fallback file (%ClarionRoot%\bin\Clarion110.red):
                    // `.\` there resolved to the Clarion install's bin folder, so a project
                    // whose own .inc files live next to its .app/.clw — the common Clarion
                    // layout — had EVERY local declaration silently missing from the index,
                    // while shared-library paths (absolute) indexed fine. Fall back to the
                    // .red dir only when no project dir is available.
                    resolved = path.resolve(projectPath ?? path.dirname(entry.redFile), dirPath);
                }
                resolved = path.normalize(resolved);
                try {
                    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
                        paths.add(resolved);
                    }
                } catch { /* skip inaccessible paths */ }
            }
        }
        return Array.from(paths);
    }
}
