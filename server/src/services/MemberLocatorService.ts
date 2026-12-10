/**
 * MemberLocatorService — single source of truth for typed-variable dot-access resolution.
 *
 * Unifies the two-step lookup used by hover, F12, and Ctrl+F12:
 *   1. resolveVariableType  — find what class type a variable name is
 *   2. findMemberInClass    — find a named member inside that class
 *   3. resolveDotAccess     — combines 1+2 for the common case
 *
 * See GitHub issue #50 for the refactor rationale.
 */

import { tokensWithPrefix, includeTokens } from '../utils/TokenIndexes';
import { Location } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProcedureSignatureUtils } from '../utils/ProcedureSignatureUtils'; // #825
import { ClarionTokenizer, Token, TokenType } from '../ClarionTokenizer';
import { makeTimeSlicer } from '../utils/cooperativeScan'; // #367
import { getCrossFileEpoch } from '../utils/crossFileEpoch'; // #373
import { TokenCache } from '../TokenCache';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { TokenHelper } from '../utils/TokenHelper';
import { ProcedureUtils } from '../utils/ProcedureUtils';
import { StructureDeclarationIndexer, StructureDeclarationInfo, inheritsMembersFromParent } from '../utils/StructureDeclarationIndexer';
import { CrossFileCache } from '../providers/hover/CrossFileCache';
import { MemberInfo, MemberEnumItem, OverloadCandidate, scanClassBodyForMember, scanClassBodyForAllMembers, selectBestMemberOverload, overloadAcceptsArgs, detectMemberAccess, countParametersInDeclaration, withContinuations, logicalLine, stripDeclarationComment } from '../utils/ClassMemberScan';
import { nearestClassLabel } from '../utils/ClassNameUtils';
import { extractParentName, findParentInText } from '../utils/ParentClassName';
import type { MethodOverloadResolver } from '../utils/MethodOverloadResolver';
import { SymbolFinderService } from './SymbolFinderService';
import { SolutionManager, getProjectsGeneration } from '../solution/solutionManager';
import { resolveViaProjectRedirection } from '../utils/RedirectionResolution';
import { resolveFileInNoSolutionMode } from '../solution/findFileNoSolution';
import * as fs from 'fs';
import * as path from 'path';
import LoggerManager from '../logger';
import { findLabelQualifiedMember } from '../utils/LabelQualifiedMember';
import { isAncestorOf, ancestorChain, pickDeclaration } from '../utils/ClassAncestry';
import { inactiveIncludeLines } from '../utils/ConditionalIncludes';
import { resolveEnclosingClassName } from '../utils/EnclosingClassResolver';
import { ScopeKind } from '../scope/ScopeTypes';
import { resolveMemberHeaderToken } from '../utils/MemberHeaderResolver';
import { readSourceText, readSourceTextAsync } from '../utils/SourceText'; // #879

const logger = LoggerManager.getLogger("MemberLocatorService");
const dotAccessTraceEnabled = process.env.CLARION_TRACE_DOT_ACCESS === '1';
logger.setLevel(dotAccessTraceEnabled ? "test" : "error");

/** One line of `doc`, without its line break: no split of the whole text for one declaration line. */
function lineText(doc: TextDocument, line: number): string {
    return doc.getText({ start: { line, character: 0 }, end: { line: line + 1, character: 0 } }).replace(/\r?\n$/, '');
}

/**
 * #373 — walk-RESULT cache for findVariableTokenInParentChain, keyed by
 * host+varName. The walk recursively reads + tokenizes the MEMBER parent's
 * whole INCLUDE chain (a big NetTalk PROGRAM file → ~12.5s cold, measured as the
 * `includesAndEquates` hover phase), and the first word to miss re-pays it in
 * every fresh server process. The result — including the common NEGATIVE
 * "not declared in any reachable include" — is memoized until the cross-file
 * epoch bumps (the #340 watcher / #355 drift path, same invalidation as the
 * #361 procedure-walk memo in MapProcedureResolver). Module-level so it
 * survives across resolver instances.
 */
const varWalkCache = new Map<string, string | null>(); // value = file path where found, or null
let varWalkEpoch = -1;
// #420: per-file column-0 label set + INCLUDE targets, one regex pass per file per
// cross-file epoch (see the walk's note). null = unreadable. Tiny: labels only.
interface LabelScan { labels: Set<string>; includes: string[] }
/** #797: what one INTERFACE declares itself, and the parent interface it derives from. */
interface InterfaceDeclaredMembers { methods: Array<{ name: string; paramCount: number }>; parentName?: string }
const labelScanCache = new Map<string, LabelScan | null>();
let labelScanEpoch = -1;
// #890: resolveFilePath answers (path or null), per cross-file epoch, projects generation and
// solution presence. Its key holds the asking file, so it is capped (cleared whole when full).
const fileResolveCache = new Map<string, string | null>();
let fileResolveEpoch = { epoch: -1, generation: -1, hasSolution: false };
const FILE_RESOLVE_CACHE_MAX = 50000;
// #890: loadDocument's text of a closed file, by lowercased path, valid while its mtime is.
// Bounded by count like TokenCache's closed-file cache, and by total size (oldest first out).
const loadedTextCache = new Map<string, { content: string; mtimeMs: number }>();
const LOADED_TEXT_CACHE_MAX = 512;
const LOADED_TEXT_CACHE_MAX_CHARS = 32 * 1024 * 1024;
let loadedTextChars = 0;
// #890: what one INCLUDE'd file declares itself for className.memberName (findInIncludeChain's
// per-file step), by path + mtime + names; never for a file open in the editor.
const includeMemberCache = new Map<string, MemberInfo | null>();
let includeMemberEpoch = -1;

/** #890 — empties the memos above, for tests that rewrite a fixture at the same path. */
export function resetMemberLocatorMemosForTests(): void {
    fileResolveCache.clear();
    fileResolveEpoch = { epoch: -1, generation: -1, hasSolution: false };
    loadedTextCache.clear();
    loadedTextChars = 0;
    includeMemberCache.clear();
    includeMemberEpoch = -1;
}

export class MemberLocatorService {
    private sdi = StructureDeclarationIndexer.getInstance();
    private tokenCache = TokenCache.getInstance();
    /** Lazily constructed — MethodOverloadResolver sits in a benign import cycle
     *  (MethodOverloadResolver → ArgumentTypeResolver → MemberLocatorService). */
    private overloadResolver: MethodOverloadResolver | null = null;

    constructor(private crossFileCache?: CrossFileCache) {}

    private getOverloadResolver(): MethodOverloadResolver {
        if (!this.overloadResolver) {
            // Lazy require breaks the module-load cycle (usage is runtime-only).
            const { MethodOverloadResolver } = require('../utils/MethodOverloadResolver');
            this.overloadResolver = new MethodOverloadResolver();
        }
        return this.overloadResolver!;
    }

    private trace(message: string, ...args: any[]): void {
        logger.test(`[DotAccessTrace] ${message}`, ...args);
    }

    private deriveOwnerClassFromMethodName(methodName: string, document: TextDocument): string | null {
        const lines = document.getText().split(/\r?\n/);
        const methodLower = methodName.toLowerCase();
        for (const line of lines) {
            const match = line.match(/^\s*([A-Za-z_]\w*)\.([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?\s+(?:PROCEDURE|FUNCTION)\b/i); // #247
            if (!match) continue;
            const className = match[1];
            const candidateMethod = (match[3] ?? match[2]).toLowerCase();
            if (candidateMethod === methodLower) {
                return className;
            }
        }
        return null;
    }

    /**
     * Searches the MEMBER parent file (+ its INCLUDE chain) and current INCLUDE chain for a variable.
     * Does NOT search the current file — use after local scope checks have already run.
     * Returns the raw token result for callers that need to build their own output (e.g. hover).
     */
    async findVariableTokenInParentChain(
        varName: string,
        document: TextDocument
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        // #373 — result cache (positive + NEGATIVE), epoch-invalidated. The walk
        // below cold-loads the MEMBER parent's whole include chain (~12.5s on a
        // big NetTalk PROGRAM file) before concluding "not found" — the common
        // case for a word that isn't a cross-file global, and exactly what needs
        // remembering.
        const epoch = getCrossFileEpoch();
        if (epoch !== varWalkEpoch) {
            varWalkCache.clear();
            varWalkEpoch = epoch;
        }
        const cacheKey = `${document.uri.toLowerCase()}|${varName.toLowerCase()}`;
        if (varWalkCache.has(cacheKey)) {
            const cachedPath = varWalkCache.get(cacheKey)!;
            if (!cachedPath) return null;
            // Re-derive the live doc/tokens from the remembered file (cheap — the
            // cross-file cache holds it) so a stale token is never handed out.
            const data = await this.loadDocument(cachedPath);
            const candidate = data && this.variableLookupCandidateIn(data.doc, true);
            const found = data?.tokens.find(t =>
                candidate!(t) && this.tokenMatchesName(t, varName.toLowerCase())
            );
            if (data && found) return { token: found, tokens: data.tokens, doc: data.doc };
            // File gone or declaration moved — fall through to a fresh walk.
        }

        const result = await this.findVariableTokenInParentChainUncached(varName, document);
        varWalkCache.set(cacheKey, result
            ? decodeURIComponent(result.doc.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\')
            : null);
        return result;
    }

    private async findVariableTokenInParentChainUncached(
        varName: string,
        document: TextDocument
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        const tokens = this.tokenCache.getTokens(document);
        const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const currentDir = path.dirname(currentFilePath);

        // #373: ONE slicer across both walks below — the recursion loaded + cold-
        // tokenized every reachable INCLUDE with no yield (same shape as #367's
        // interface walk and #361's procedure walk).
        const timeSlice = makeTimeSlicer();

        const memberToken = await this.resolveMemberHeaderToken(tokens, currentDir, currentFilePath);
        if (memberToken?.referencedFile) {
            const parentPath = this.resolveFilePath(this.normalizeMemberFilename(memberToken.referencedFile), currentDir, currentFilePath);
            if (parentPath) {
                const incResult = await this.searchParentChainForToken(varName, parentPath, timeSlice);
                if (incResult) return incResult;
            }
        }
        return this.searchIncludeTargetsForToken(
            varName, MemberLocatorService.includeTargetsFromTokens(tokens), currentDir, new Set(), timeSlice
        );
    }

    /**
     * Searches the MEMBER parent file (+ its INCLUDE chain) for a variable declaration.
     * Does NOT search the current file — use this when local scope checks have already run.
     */
    async findVariableInParentChain(
        varName: string,
        document: TextDocument
    ): Promise<Location | null> {
        const result = await this.findVariableTokenInParentChain(varName, document);
        if (!result) return null;
        return Location.create(result.doc.uri, {
            start: { line: result.token.line, character: result.token.start },
            end: { line: result.token.line, character: result.token.start + result.token.value.length }
        });
    }

    /**
     * #611: the CLASS whose members `receiver.Member` names, for hover and F12 alike - or null
     * when the receiver is not a CLASS (a GROUP/QUEUE/FILE receiver keeps its field paths).
     *
     * A receiver that is itself a CLASS declaration (`ThisWindow CLASS(WinMgr)`) is that class,
     * so its own overrides are found before the parent's; resolveVariableType answers the parent
     * there, which F12 used and so skipped every local override. Otherwise the receiver is a
     * variable, and its declared type counts only if that type is a CLASS.
     */
    async resolveReceiverClass(
        receiver: string,
        tokens: Token[],
        document: TextDocument,
        atLine: number
    ): Promise<{ className: string; isReference: boolean } | null> {
        const ownLabel = nearestClassLabel(tokens, receiver, atLine);
        if (ownLabel) return { className: ownLabel.value, isReference: false };

        const typeInfo = await this.resolveVariableType(receiver, tokens, document, atLine);
        if (!typeInfo?.isClass) return null;
        const isClass = nearestClassLabel(tokens, typeInfo.typeName, atLine) !== null
            || (await this.resolveClassDeclarationInfo(typeInfo.typeName, document))?.structureType === 'CLASS';
        return isClass ? { className: typeInfo.typeName, isReference: typeInfo.isReference } : null;
    }

    /**
     * Resolves the type of a named variable.
     * Search order: current file → MEMBER parent → INCLUDE chain → procedure parameters.
     * Returns { typeName, isClass, isReference } or null if not found/unresolvable.
     * isReference is true when the variable was declared as &TypeName (Clarion reference).
     *
     * Pass `scopeLine` when the caller has position context — this enables resolving
     * parameters of the enclosing procedure (e.g. `*WindowInfo Info`), which are not
     * column-0 tokens and are therefore invisible to `findVariableTokenCrossFile`.
     */
    async resolveVariableType(
        varName: string,
        tokens: Token[],
        document: TextDocument,
        scopeLine?: number,
        // #358: when supplied, collects the fs path(s) whose CONTENT determined the
        // resolved type — the declaring file of the variable, plus any LIKE-alias file
        // dereferenced. RVD uses this to mtime-validate its receiver-type memo across
        // epoch bumps instead of clearing it wholesale. Other callers omit it (no-op).
        provenance?: Set<string>
    ): Promise<{ typeName: string; isClass: boolean; isReference: boolean } | null> {
        const found = await this.findVariableTokenCrossFile(varName, tokens, document, scopeLine);
        if (!found) {
            if (scopeLine !== undefined) {
                return this.resolveParameterType(varName, document, scopeLine);
            }
            return null;
        }
        return this.typeOfDeclaration(found, scopeLine, provenance);
    }

    /**
     * resolveVariableType for a receiver word that may also be a GROUP or QUEUE label declared
     * with a type argument (`Totals QUEUE(TotalType)` followed by fields of its own), from one
     * declaration walk. Such a structure's fields are the type's AND its own, so reading it as a
     * variable of the type loses the own ones: it answers with the declaration instead. So does a
     * FILE's label (#966), with no type argument.
     */
    public async resolveVariableOrTypedStructure(
        varName: string,
        tokens: Token[],
        document: TextDocument,
        scopeLine?: number
    ): Promise<
        | { structure: { file: string; line: number; base?: string } }
        | { type: { typeName: string; isClass: boolean; isReference: boolean } }
        | null
    > {
        const found = await this.findVariableTokenCrossFile(varName, tokens, document, scopeLine);
        if (!found) {
            const parameter = scopeLine !== undefined ? this.resolveParameterType(varName, document, scopeLine) : null;
            return parameter ? { type: parameter } : null;
        }
        const line = found.token.line;
        // #966: a FILE's label is the FILE itself, whose members are its RECORD and the RECORD's fields.
        if (found.tokens.some(t => t.line === line && t.type === TokenType.Structure && t.value.toUpperCase() === 'FILE')) {
            return { structure: { file: found.doc.uri, line } };
        }
        const isTypedStructure = found.tokens.some(t =>
            t.line === line && t.type === TokenType.Structure && ['GROUP', 'QUEUE'].includes(t.value.toUpperCase()));
        const base = isTypedStructure ? extractParentName(lineText(found.doc, line), ['GROUP', 'QUEUE']) : null;
        if (base) return { structure: { file: found.doc.uri, line, base } };
        const type = await this.typeOfDeclaration(found, scopeLine);
        return type ? { type } : null;
    }

    /** The declared type of a variable token resolveVariableType found, with LIKE aliases followed. */
    private async typeOfDeclaration(
        found: { token: Token; tokens: Token[]; doc: TextDocument },
        scopeLine: number | undefined,
        provenance?: Set<string>
    ): Promise<{ typeName: string; isClass: boolean; isReference: boolean } | null> {
        // The file that declares the variable is the primary dependency of this resolution.
        provenance?.add(this.uriToFsPath(found.doc.uri));
        const extracted = this.extractTypeFromToken(found.token, found.tokens);
        if (!extracted) return null;
        return this.resolveTypeAlias(extracted, found.tokens, found.doc, scopeLine, provenance);
    }

    /** #358: uri → native fs path (the conversion inlined throughout this file). */
    private uriToFsPath(uri: string): string {
        return decodeURIComponent(uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
    }

    /**
     * Follow type aliases declared with LIKE(...) so reference variables like
     * `rq &AliasQ` where `AliasQ LIKE(BaseQ)` resolve to `BaseQ`.
     */
    private async resolveTypeAlias(
        typeInfo: { typeName: string; isClass: boolean; isReference: boolean },
        tokens: Token[],
        document: TextDocument,
        scopeLine?: number,
        provenance?: Set<string> // #358: records any alias file actually dereferenced
    ): Promise<{ typeName: string; isClass: boolean; isReference: boolean }> {
        let current = typeInfo;
        const visited = new Set<string>();

        for (let i = 0; i < 8; i++) {
            const key = current.typeName.toLowerCase();
            if (visited.has(key)) break;
            visited.add(key);

            // #310: LIKE aliases are variable-style labels, not structure declarations.
            // When the type name has no LOCAL declaration and the SDI knows it as a
            // concrete structure, it cannot be a reachable alias — skip the cross-file
            // dereference walk. Measured 4.2s COLD for `udpt`'s class name: the walk
            // loaded the generated MEMBER parent plus its entire include chain just to
            // conclude "not an alias". A local declaration still takes the full check,
            // so same-file aliases keep exact semantics.
            const candidate = this.variableLookupCandidateIn(document, false);
            const hasLocalDecl = tokens.some(t =>
                candidate(t) && this.tokenMatchesName(t, key));
            if (!hasLocalDecl) {
                await this.ensureIndexBuilt();
                if (this.sdi.find(current.typeName).length > 0) break;
            }

            const aliasDecl = await this.findVariableTokenCrossFile(current.typeName, tokens, document, scopeLine);
            if (!aliasDecl) break;

            // Only dereference explicit LIKE(...) aliases; do not reinterpret
            // concrete structure declarations (e.g. INTERFACE/CLASS/QUEUE labels).
            const aliasTypeStr = SymbolFinderService.extractTypeInfo(aliasDecl.token, aliasDecl.tokens);
            if (!/^LIKE\s*\(/i.test(aliasTypeStr)) break;

            const aliasType = this.extractTypeFromToken(aliasDecl.token, aliasDecl.tokens);
            if (!aliasType) break;
            if (aliasType.typeName.toLowerCase() === current.typeName.toLowerCase()) break;

            // #358: this alias file's content also determined the final type.
            provenance?.add(this.uriToFsPath(aliasDecl.doc.uri));
            current = {
                typeName: aliasType.typeName,
                isClass: aliasType.isClass,
                isReference: current.isReference || aliasType.isReference
            };
        }

        return current;
    }

    /**
     * Resolves the type of `varName` as a procedure parameter by parsing the
     * PROCEDURE(...) header of the scope that encloses `scopeLine`.
     * Handles `*TypeName` (pass-by-address GROUP/QUEUE) and `&TypeName` (reference)
     * prefixes, stripping them to obtain the bare type name.
     */
    private resolveParameterType(
        varName: string,
        document: TextDocument,
        scopeLine: number
    ): { typeName: string; isClass: boolean; isReference: boolean } | null {
        const structure = this.tokenCache.getStructure(document);
        const scopeToken = TokenHelper.getInnermostScopeAtLine(structure, scopeLine);
        if (!scopeToken) return null;

        const lines = document.getText().split('\n');
        // #825 — the header's `|` continuation lines declare parameters too.
        const found = ProcedureSignatureUtils.findHeaderParameter(n => lines[n], scopeToken.line, varName);
        if (!found) return null;

        const rawType = found.type;
        const isRef = rawType.startsWith('&');
        const typeName = rawType.replace(/^[*&]\s*/, '').trim();
        if (!typeName) return null;

        logger.info(`resolveParameterType: "${varName}" → type "${typeName}" (isRef=${isRef})`);
        // Treat the resolved parameter type as a user-defined type (isClass: true) so callers
        // route through findMemberInClass which has SDI support for GROUP/QUEUE/CLASS types.
        return { typeName, isClass: true, isReference: isRef };
    }

    /**
     * Finds a named member inside a class.
     * Search order: current document → INCLUDE chain → ClassDefinitionIndexer → parent chain.
     */
    async findMemberInClass(
        className: string,
        memberName: string,
        document: TextDocument,
        paramCount?: number,
        atLine?: number
    ): Promise<MemberInfo | null> {
        const hit = await this.findMemberInClassTiers(className, memberName, document, paramCount, atLine);
        return this.preferFittingInheritedOverload(hit, memberName, document, paramCount, new Set([className.toLowerCase()]), atLine);
    }

    /**
     * #650 — `className` declared as a CLASS in the document (a generated procedure's local
     * `ThisWindow`; a module may declare it in several procedures): the declaration a member
     * access at `atLine` belongs to is the one its scope chain sees (#831, visibleDeclaration).
     * Its own body answers, else its own parent does. Undefined when the document does not
     * declare the class where the line can see it, so those lookups, and every caller without a
     * line, keep the tiers below.
     *
     * Also the fast path for an inherited member of a local class: the tiers below go to the
     * declaration index first, which holds a `ThisWindow` from nearly every generated file, so
     * the index could not name the one declaring file and fell through to the INCLUDE and MEMBER
     * walks - 80-400ms for F12 on `SELF.Request`, where the answer is the parent's own member.
     */
    private async findMemberInVisibleLocalClass(
        tokens: Token[],
        className: string,
        memberName: string,
        document: TextDocument,
        docPath: string,
        paramCount: number | undefined,
        atLine: number
    ): Promise<MemberInfo | null | undefined> {
        const wanted = className.toLowerCase();
        const declarations = tokens.filter(t =>
            t.type === TokenType.Structure && t.value.toUpperCase() === 'CLASS' &&
            t.label?.toLowerCase() === wanted && t.finishesAt !== undefined);
        const own = this.visibleDeclaration(declarations, document, atLine);
        if (!own) return undefined;

        const inBody = this.findMemberFromTokens(tokens, document, docPath, className, memberName, paramCount, 'CLASS', own.line);
        if (inBody) return inBody;
        // #779: `SELF.IFace` in a chain names the INTERFACE the class implements, as in the tiers (#773)
        const implemented = await this.findImplementedInterface(className, memberName, document, docPath);
        if (implemented) return implemented;
        const parent = extractParentName(lineText(document, own.line));
        return parent ? this.findMemberInClass(parent, memberName, document, paramCount) : null;
    }

    /**
     * The GROUP / QUEUE counterpart of findMemberInVisibleLocalClass: `className` declared as a
     * GROUP or QUEUE in the document, where each procedure of a module may declare its own local
     * `Request GROUP`. The declaration is the one `atLine` sees (visibleDeclaration). Its own
     * fields answer, else the fields of its type argument (`Request GROUP(RequestType)`); a
     * structure without one has no other fields, so a miss is null. Undefined when the document
     * declares no such structure where the line can see it, so those lookups keep the tiers below.
     *
     * Without it, tier 0 read the module's FIRST `Request GROUP`: a field only a later procedure's
     * structure has was a miss that walked the declaration index, INCLUDE and MEMBER tiers, and hover
     * fell back to its own card.
     */
    private async findMemberInVisibleLocalStructure(
        tokens: Token[],
        className: string,
        memberName: string,
        document: TextDocument,
        docPath: string,
        paramCount: number | undefined,
        atLine: number
    ): Promise<MemberInfo | null | undefined> {
        const wanted = className.toLowerCase();
        const declarations = tokens.filter(t =>
            t.type === TokenType.Structure && (t.value.toUpperCase() === 'GROUP' || t.value.toUpperCase() === 'QUEUE') &&
            t.label?.toLowerCase() === wanted && t.finishesAt !== undefined);
        const own = this.visibleDeclaration(declarations, document, atLine);
        if (!own) return undefined;
        const kind = own.value.toUpperCase() as 'GROUP' | 'QUEUE';

        const inBody = this.findMemberFromTokens(tokens, document, docPath, className, memberName, paramCount, kind, own.line);
        if (inBody) return inBody;
        const type = extractParentName(lineText(document, own.line), ['GROUP', 'QUEUE']);
        return type ? this.findMemberInClass(type, memberName, document, paramCount) : null;
    }

    /**
     * #611: a class that declares the name but no overload the call fits does not hide an
     * inherited one that does - `ThisWindow.Run()` on a ThisWindow overriding only
     * Run(USHORT,BYTE) is the parent's Run(). Climb from the class the hit came from and take
     * the first fitting overload; when none fits anywhere, keep the closest pick as before.
     */
    private async preferFittingInheritedOverload(
        hit: MemberInfo | null,
        memberName: string,
        document: TextDocument,
        paramCount: number | undefined,
        visited: Set<string>,
        atLine?: number
    ): Promise<MemberInfo | null> {
        if (!hit?.arityMismatch) return hit;
        // #650: with a line, the parent of the local declaration the access belongs to (#628).
        const parent = atLine !== undefined
            ? await this.resolveParentName(hit.className, document, atLine)
            : (await this.resolveClassDeclarationInfo(hit.className, document))?.parentName;
        if (!parent || visited.has(parent.toLowerCase())) return hit;
        visited.add(parent.toLowerCase());
        const up = await this.findMemberInClassTiers(parent, memberName, document, paramCount);
        if (!up) return hit;
        const fitting = await this.preferFittingInheritedOverload(up, memberName, document, paramCount, visited);
        return fitting && !fitting.arityMismatch ? fitting : hit;
    }

    private async findMemberInClassTiers(
        className: string,
        memberName: string,
        document: TextDocument,
        paramCount?: number,
        atLine?: number
    ): Promise<MemberInfo | null> {
        this.trace(`findMemberInClass start class="${className}" member="${memberName}" paramCount=${paramCount ?? 'n/a'}`);
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);

        if (atLine !== undefined) {
            const local = await this.findMemberInVisibleLocalClass(tokens, className, memberName, document, docPath, paramCount, atLine);
            if (local !== undefined) return local;
            const structure = await this.findMemberInVisibleLocalStructure(tokens, className, memberName, document, docPath, paramCount, atLine);
            if (structure !== undefined) return structure;
        }
        // #831: declared in this document only where the line cannot see it (another procedure's
        // local): the document's first declaration is not the answer, the tiers past it are.
        const hiddenHere = atLine !== undefined && this.declaresStructure(tokens, className);

        // 0. Current document tokens (keep CLASS path behavior; add GROUP/QUEUE fallback).
        // #314: use the tokens already in hand — scanBodyForMember re-loaded the CURRENT
        // document from disk three times (once per structure kind), and its disk content
        // can be STALE against the live buffer anyway.
        const fromCurrentDoc = hiddenHere ? null :
            this.findMemberFromTokens(tokens, document, docPath, className, memberName, paramCount, 'CLASS') ??
            this.findMemberFromTokens(tokens, document, docPath, className, memberName, paramCount, 'GROUP') ??
            this.findMemberFromTokens(tokens, document, docPath, className, memberName, paramCount, 'QUEUE');
        if (fromCurrentDoc) {
            this.trace(`findMemberInClass hit current document file="${fromCurrentDoc.file}" line=${fromCurrentDoc.line}`);
            return fromCurrentDoc;
        }

        // 0.5 (#314, mirrors #310): when the SDI UNAMBIGUOUSLY names the declaring file,
        // scan that body directly — and if the member isn't there (inherited), ascend the
        // parent chain immediately. The include-chain / MEMBER-parent walks below are
        // guaranteed full-chain COLD misses in that case (the class lives nowhere else):
        // hover on PARENT._FindFirstBreak measured 12.1s walking them before the ascent.
        await this.ensureIndexBuilt();
        const sdiInfos = this.sdi.findFor(className, docPath) // #571
            // #831: a hidden declaration is not read back from disk either.
            .filter(d => !hiddenHere || d.filePath.toLowerCase() !== docPath.toLowerCase());
        const sdiDeclFiles = new Set(sdiInfos.map(d => d.filePath.toLowerCase()));
        if (sdiDeclFiles.size === 1) {
            const info = sdiInfos.find(d => !d.isType) || sdiInfos[0];
            const kind = (['CLASS', 'GROUP', 'QUEUE', 'INTERFACE'].includes(info.structureType)
                ? info.structureType : 'CLASS') as 'CLASS' | 'GROUP' | 'QUEUE' | 'INTERFACE';
            const fromSdi = await this.scanBodyForMember(info.filePath, className, memberName, paramCount, kind);
            if (fromSdi) {
                this.trace(`findMemberInClass hit SDI-located body file="${fromSdi.file}" line=${fromSdi.line}`);
                return fromSdi;
            }
            const fromAscent = await this.walkParentChain(className, memberName, paramCount, document);
            if (fromAscent) {
                this.trace(`findMemberInClass hit parent chain (SDI-first) file="${fromAscent.file}" line=${fromAscent.line}`);
                return fromAscent;
            }
            // Ascent failed too — fall through to the legacy walks as a last resort.
        }

        // 1. Walk INCLUDE chain reachable from this document
        const fromInclude = await this.findInIncludeChain(
            className, memberName, tokens, path.dirname(docPath), paramCount,
            new Set([docPath.toLowerCase()]), docPath
        );
        if (fromInclude) {
            this.trace(`findMemberInClass hit include chain file="${fromInclude.file}" line=${fromInclude.line}`);
            return fromInclude;
        }

        // 1.5 MEMBER parent file + its INCLUDE chain (common libsrc .clw layout)
        const fromMemberParent = await this.searchMemberParent(tokens, docPath,
            (parent, parentPath) =>
                this.findMemberFromTokens(parent.tokens, parent.doc, parentPath, className, memberName, paramCount, 'CLASS') ??
                this.findMemberFromTokens(parent.tokens, parent.doc, parentPath, className, memberName, paramCount, 'GROUP') ??
                this.findMemberFromTokens(parent.tokens, parent.doc, parentPath, className, memberName, paramCount, 'QUEUE'),
            (parentTokens, parentDir, visited) =>
                this.findInIncludeChain(className, memberName, parentTokens, parentDir, paramCount, visited, docPath));
        if (fromMemberParent) {
            this.trace(`findMemberInClass hit MEMBER ${fromMemberParent.where} file="${fromMemberParent.hit.file}" line=${fromMemberParent.hit.line}`);
            return fromMemberParent.hit;
        }

        // 2. Resolve through declaration + parent chain (current doc / INCLUDE chain / index)
        const fromHierarchy = await this.walkParentChain(
            className,
            memberName,
            paramCount,
            document
        );
        if (fromHierarchy) {
            this.trace(`findMemberInClass hit parent chain file="${fromHierarchy.file}" line=${fromHierarchy.line}`);
            return fromHierarchy;
        }

        // #773: SELF.IHasProgress names the class's own implementation of an interface it implements
        const implemented = await this.findImplementedInterface(className, memberName, document, docPath);
        if (implemented) {
            this.trace(`findMemberInClass hit IMPLEMENTS interface file="${implemented.file}" line=${implemented.line}`);
            return implemented;
        }

        const ownerClass = this.deriveOwnerClassFromMethodName(className, document);
        if (ownerClass && ownerClass.toLowerCase() !== className.toLowerCase()) {
            this.trace(`findMemberInClass treating "${className}" as method name; retrying with owner class "${ownerClass}"`);
            const ownerResult = await this.findMemberInClass(ownerClass, memberName, document, paramCount);
            if (ownerResult) return ownerResult;
        }

        this.trace(`findMemberInClass miss class="${className}" member="${memberName}"`);

        return null;
    }

    /**
     * Enumerates interface methods with their declaration parameter counts.
     * Used by the interface-implementation diagnostic to distinguish overloads.
     *
     * #797: includes the methods a derived interface (`IChild INTERFACE(IParent)`) inherits, up the
     * whole parent chain. A class implementing IChild owes them under IChild's name
     * (`Cls.IChild.ParentMethod`) - Clarion 10 refuses both an omission ("Missing procedure
     * definition") and `Cls.IParent.ParentMethod` ("This CLASS does not implement this
     * INTERFACE"). A derived method with the parent's name and parameter count overrides it, so
     * it is listed once. Null only when `ifaceName` itself cannot be found; an unresolvable
     * parent leaves the methods found so far, never a guess.
     */
    async enumerateInterfaceMembersWithParamCounts(
        ifaceName: string,
        document: TextDocument
    ): Promise<Array<{ name: string; paramCount: number }> | null> {
        const methods: Array<{ name: string; paramCount: number }> = [];
        const keys = new Set<string>();
        const seen = new Set<string>();
        let current: string | undefined = ifaceName;
        while (current && !seen.has(current.toLowerCase())) {
            seen.add(current.toLowerCase());
            const declared = await this.enumerateOwnInterfaceMembersWithParamCounts(current, document);
            if (!declared) {
                if (current === ifaceName) return null;
                break;
            }
            for (const m of declared.methods) {
                const key = `${m.name.toLowerCase()}#${m.paramCount}`;
                if (keys.has(key)) continue;
                keys.add(key);
                methods.push(m);
            }
            current = declared.parentName;
        }
        return methods;
    }

    /**
     * #939 — `ifaceName` and the interfaces it derives from (`IChild INTERFACE(IParent)`),
     * nearest first, in lower case. A method a class implements as `Cls.IChild.Method` may be
     * declared by any of them (#797). The walk stops at a parent that cannot be found; the
     * name asked about is always the first entry.
     */
    async interfaceAncestry(ifaceName: string, document: TextDocument): Promise<string[]> {
        const chain: string[] = [];
        let current: string | undefined = ifaceName;
        while (current && !chain.includes(current.toLowerCase())) {
            chain.push(current.toLowerCase());
            current = (await this.enumerateOwnInterfaceMembersWithParamCounts(current, document))?.parentName;
        }
        return chain;
    }

    /** The methods `ifaceName` declares itself, and the parent interface it names, if any. */
    private async enumerateOwnInterfaceMembersWithParamCounts(
        ifaceName: string,
        document: TextDocument
    ): Promise<InterfaceDeclaredMembers | null> {
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);
        const docLines = document.getText().split(/\r?\n/);

        const local = this.enumerateInterfaceMembersFromTokensWithParamCounts(tokens, ifaceName, docLines);
        if (local) return local;

        const fromInclude = await this.enumerateInterfaceMembersInIncludeChainWithParamCounts(
            ifaceName, tokens, path.dirname(docPath), new Set([docPath.toLowerCase()]), undefined, docPath
        );
        if (fromInclude) return fromInclude;

        await this.ensureIndexBuilt();
        const infos = this.sdi.findFor(ifaceName, docPath); // #571
        if (infos.length > 0) {
            const info = infos.find(d => d.structureType === 'INTERFACE') ?? infos[0];
            const data = await this.loadDocument(info.filePath);
            if (data) {
                const fromSdi = this.enumerateInterfaceMembersFromTokensWithParamCounts(
                    data.tokens, ifaceName, data.doc.getText().split(/\r?\n/)
                );
                if (fromSdi) return fromSdi;
            }
        }

        return null;
    }

    /**
     * Combined convenience: resolves variable type then finds member in that class or interface.
     * This is the primary entry point for hover, F12, and Ctrl+F12 dot-access lookups.
     */
    async resolveDotAccess(
        objectName: string,
        memberName: string,
        document: TextDocument,
        paramCount?: number
    ): Promise<MemberInfo | null> {
        const tokens = this.tokenCache.getTokens(document);
        const typeInfo = await this.resolveVariableType(objectName, tokens, document);
        if (!typeInfo) {
            this.trace(`resolveDotAccess type miss object="${objectName}" member="${memberName}"`);
            return null;
        }
        this.trace(`resolveDotAccess object="${objectName}" type="${typeInfo.typeName}" member="${memberName}" isRef=${typeInfo.isReference}`);
        // Try interface lookup first for reference variables (&TypeName), then fall back to class
        if (typeInfo.isReference) {
            const ifaceResult = await this.findMemberInInterface(typeInfo.typeName, memberName, document, paramCount);
            if (ifaceResult) {
                this.trace(`resolveDotAccess resolved via interface "${typeInfo.typeName}" at ${ifaceResult.file}:${ifaceResult.line}`);
                return ifaceResult;
            }
        }
        const classResult = await this.findMemberInClass(typeInfo.typeName, memberName, document, paramCount);
        if (classResult) {
            this.trace(`resolveDotAccess resolved via class "${classResult.className}" at ${classResult.file}:${classResult.line}`);
            return classResult;
        }
        this.trace(`resolveDotAccess miss object="${objectName}" type="${typeInfo.typeName}" member="${memberName}"`);
        return null;
    }

    /**
     * Enumerates ALL members of a class (methods + properties), walking up the
     * inheritance chain.  Child members shadow parent members with the same name.
     *
     * Search order for the class definition:
     *   1. Current document
     *   2. INCLUDE chain reachable from the document
     *   3. ClassDefinitionIndexer (libsrc / accessory paths)
     *
     * @param className      The class to enumerate (e.g. "ThisWindow")
     * @param document       The document requesting completion
     * @param callerClass    Optional: the class the caller belongs to (for access filtering).
     *                       Omit to show only public members (external call site).
     * @param options.overloadAware  When true, a child method shadows a parent method
     *                       only when their PROTOTYPES match (same name + param shape),
     *                       so inherited *sibling* overloads survive a single derived
     *                       override. Default false = shadow by name (completion/hover).
     * @param options.atLine The line asking. A module can declare the same local structure
     *                       label in several procedures (`Request GROUP` in each one); the
     *                       declaration that line sees is the one on its scope chain
     *                       (visibleDeclaration). Omit to take the document's first
     *                       declaration, as before.
     * @returns Flat, deduped, access-filtered list of MemberEnumItem
     */
    async enumerateMembersInClass(
        className: string,
        document: TextDocument,
        callerClass?: string,
        options?: { overloadAware?: boolean; atLine?: number }
    ): Promise<MemberEnumItem[]> {
        return this.collectInheritedMembers(
            className, document, callerClass, new Set(), options?.overloadAware ?? false, options?.atLine
        );
    }

    /**
     * SDI lookup for callers outside this class (StructureFieldResolver's field hover) that need
     * the same declaring-file resolution `findMemberInClass` does, without duplicating the
     * `ensureIndexBuilt()` / `loadDocument()` plumbing. Returns null only when the SDI has no
     * entry for the name at all.
     *
     * An AMBIGUOUS name (several declaring files) still resolves, mirroring
     * `findAllMembersInClass`'s last-resort tier — bailing on ambiguity instead left every
     * duplicated type with no hover at all. That is not hypothetical: indexing a project's own
     * directory (as the compiler does) makes duplicates the NORM, because a shared library and
     * the project commonly both carry a copy of the same type, and both lost field hover until
     * this fallback existed.
     *
     * Tiebreak: prefer a declaration in `preferDir` (the requesting document's own directory).
     * That matches the redirection search order the compiler itself follows — `.\` precedes the
     * shared paths in the `.red` `*.inc` line — so the copy the compiler would bind to is the
     * copy the hover describes. `fromFile` (#571) is the requesting file: the index answers in the
     * redirection order of the project that compiles it.
     */
    public async resolveSdiDeclaration(
        typeName: string,
        preferDir?: string,
        fromFile?: string
    ): Promise<{ doc: TextDocument; tokens: Token[]; filePath: string; structureType?: string } | null> {
        await this.ensureIndexBuilt();
        const infos = this.sdi.findFor(typeName, fromFile); // #571
        if (infos.length === 0) return null;

        // Visibility ranks first: the project index holds every include file in the folder, so a
        // stray copy of a dictionary include that nothing compiles sits in the SAME directory as
        // the real one, and the directory tiebreak below cannot tell them apart. Only the order
        // changes - with nothing known to be visible, the tiebreak decides as before.
        const frg = fromFile ? FileRelationshipGraph.getInstance() : undefined;
        const visible = frg && fromFile ? infos.filter(d => frg.isDeclarationVisibleFrom(d.filePath, fromFile)) : [];
        const candidates = visible.length > 0 ? visible : infos;

        const preferred = preferDir
            ? candidates.find(d => path.dirname(d.filePath).toLowerCase() === preferDir.toLowerCase())
            : undefined;
        const info = preferred ?? candidates.find(d => !d.isType) ?? candidates[0];

        const loaded = await this.loadDocument(info.filePath);
        if (!loaded) return null;
        return { doc: loaded.doc, tokens: loaded.tokens, filePath: info.filePath, structureType: info.structureType };
    }

    /**
     * #358: ensure the MEMBER('...') parent of `document` is tokenized and in the TokenCache,
     * OFF the felt path. Resolving a MEMBER module's globals (e.g. GlobalErrors, thisStartup)
     * walks to their declarations in the parent — on WorkingLib that parent (CommonLib.clw) is
     * 873 KB / 68k tokens declaring globals ~9,500 lines deep, so the FIRST cold receiver-type
     * resolution pays ~1.1s just to tokenize it. Warming it on the startup idle lane pays that
     * once, in the background, so no interactive validation lands it. Best-effort: returns true
     * when a parent was resolved (already-cached or freshly loaded).
     */
    public async warmMemberParent(document: TextDocument): Promise<boolean> {
        const parentPath = await this.memberParentPath(document);
        if (!parentPath) return false;

        // Already tokenized (open in the editor, or warmed by another member sharing this
        // parent) → nothing to do. loadDocument keys by this same fs-path-derived uri.
        const parentUri = `file:///${parentPath.replace(/\\/g, '/')}`;
        if (this.tokenCache.getTokensByUri(parentUri)) return true;

        await this.loadDocument(parentPath); // reads + tokenizes + caches
        return true;
    }

    /**
     * #613: the MEMBER('...') parent of `document`, tokenized - or null for a PROGRAM file or an
     * unresolvable parent. A generated program declares its global TYPEs (`tqRow QUEUE,TYPE`)
     * there, and since #483 the structure index deliberately leaves a PROGRAM's data out, so a
     * lookup that needs one has to read the parent itself.
     */
    public async loadMemberParent(document: TextDocument): Promise<{ doc: TextDocument; tokens: Token[]; filePath: string } | null> {
        const parentPath = await this.memberParentPath(document);
        if (!parentPath) return null;
        const loaded = await this.loadDocument(parentPath);
        return loaded ? { ...loaded, filePath: parentPath } : null;
    }

    private async memberParentPath(document: TextDocument): Promise<string | null> {
        const tokens = this.tokenCache.getTokens(document);
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const memberToken = await this.resolveMemberHeaderToken(tokens, path.dirname(docPath), docPath);
        if (!memberToken?.referencedFile) return null;
        return this.resolveFilePath(this.normalizeMemberFilename(memberToken.referencedFile), path.dirname(docPath), docPath);
    }

    // -------------------------------------------------------------------------
    // Private helpers
    // -------------------------------------------------------------------------

    /** Searches current file → MEMBER parent → INCLUDE chain for a variable label. */
    private async findVariableTokenCrossFile(
        varName: string,
        tokens: Token[],
        document: TextDocument,
        scopeLine?: number
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        const varNameLower = varName.toLowerCase();

        // When scopeLine is known, build a set of "other procedure" line ranges to skip.
        // This prevents picking up a same-named local variable from a sibling procedure
        // (e.g. `Info` at line 932 inside INIClass.Update when we're inside INIClass.UpdateWindowInfo).
        // #304: two scope shapes must stay searchable that innermost-scope line equality broke:
        //   - ROUTINE bodies see their parent procedure's data → keep any procedure range that
        //     CONTAINS scopeLine (containment, not header-line equality).
        //   - Method implementations of a class DECLARED IN a procedure's data section
        //     (ABC's `ThisWindow CLASS(WindowManager)` pattern) see that host procedure's
        //     locals → when the current scope's label is dotted (Class.Method), the procedure
        //     range containing the owner class's declaration also stays searchable.
        let excludedRanges: Array<{ start: number; end: number }> = [];
        if (scopeLine !== undefined) {
            const structure = this.tokenCache.getStructure(document);
            const currentScope = TokenHelper.getInnermostScopeAtLine(structure, scopeLine);
            const visibleLines = [scopeLine];
            const scopeLabel = currentScope?.label;
            if (scopeLabel?.includes('.')) {
                const ownerClass = scopeLabel.split('.')[0].toLowerCase();
                for (const t of tokens) {
                    if (t.type === TokenType.Structure &&
                        t.value.toUpperCase() === 'CLASS' &&
                        t.label?.toLowerCase() === ownerClass) {
                        visibleLines.push(t.line);
                    }
                }
            }
            excludedRanges = tokens
                .filter(t =>
                    TokenHelper.isProcedureOrFunction(t) &&
                    t.finishesAt !== undefined &&
                    !visibleLines.some(line => line >= t.line && line <= t.finishesAt!)
                )
                .map(t => ({ start: t.line, end: t.finishesAt! }));
        }
        const isExcluded = (line: number): boolean =>
            excludedRanges.some(r => line > r.start && line <= r.end);

        // 1. Current file (column 0 label or structure)
        const localCandidate = this.variableLookupCandidateIn(document, false);
        const local = tokens.find(t =>
            localCandidate(t) &&
            this.tokenMatchesName(t, varNameLower) &&
            !isExcluded(t.line)
        );
        if (local) return { token: local, tokens, doc: document };

        const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const currentDir = path.dirname(currentFilePath);

                // #420: same pre-filtered walk as findVariableTokenInParentChainUncached.
        // Deliberately NOT time-sliced: this path is reached from the deferred
        // diagnostics pipeline (ReturnValueDiagnostics -> resolveVariableType) while
        // a hover is in flight, and adding yields here let that background work
        // interleave with the hover (NetDebugTrace cold hover 1.06s -> 2.5s on the
        // app1.sln rig). With the label pre-filter a miss no longer tokenizes, so the
        // walk is short enough to run without yielding, exactly as it did before.
        const timeSlice = async (): Promise<void> => { /* no yield — see above */ };

        // 2. MEMBER parent file (and its INCLUDE chain)
        const memberToken = await this.resolveMemberHeaderToken(tokens, currentDir, currentFilePath);
        if (memberToken?.referencedFile) {
            const parentPath = this.resolveFilePath(this.normalizeMemberFilename(memberToken.referencedFile), currentDir, currentFilePath);
            if (parentPath) {
                const incResult = await this.searchParentChainForToken(varName, parentPath, timeSlice);
                if (incResult) return incResult;
            }
        }

        // 3. Current file INCLUDE chain
        return this.searchIncludeTargetsForToken(
            varName, MemberLocatorService.includeTargetsFromTokens(tokens), currentDir, new Set(), timeSlice
        );
    }

    // ---------------------------------------------------------------------------
    // #420 — the cross-file INCLUDE walk, with a column-0 LABEL pre-filter.
    //
    // The walk's candidate predicate (isVariableLookupCandidate + tokenMatchesName)
    // can only ever match a token whose LABEL sits at column 0 of some line — a
    // Label token, or the label of a Structure/PROCEDURE line. So a file with no
    // line beginning with the name (case-insensitive, whole label) cannot possibly
    // declare it, and there is no reason to tokenize it. The tokenize is the
    // expensive part: cold-loading the include universe of an 11K-line generated
    // PROGRAM module cost ~10.5s per NEW undeclared word (`DLL(dll_mode)` in
    // CommonLib.clw), all of it in this walk, to return null.
    //
    // Each reachable file is scanned ONCE per cross-file epoch for its column-0
    // labels and its INCLUDE targets (one regex pass over the text; the text is
    // not kept), and that tiny record is cached module-wide. A miss-walk is then
    // a Set lookup per file — no I/O, no allocation. That matters because the
    // undeclared-variable diagnostic's augment pass runs hundreds of such
    // lookups in the background: re-reading the universe per word (the first
    // cut of this fix) churned enough garbage to double an unrelated
    // synchronous hover through GC pauses. Invalidation is the cross-file
    // epoch — the same guarantee the #373 result cache above already relies on.
    //
    // Recursion still follows every file's INCLUDEs — a skipped file's targets
    // come from the cached scan (same `INCLUDE('name'…)` shape the tokenizer
    // recognises), so nothing reachable is lost. Files already cached fresh in
    // CrossFileCache are used as before. Positive results are unchanged: a file
    // whose label set contains the name is loaded and searched exactly as it
    // always was.
    // ---------------------------------------------------------------------------

    private static includeTargetsFromTokens(tokens: Token[]): string[] {
        return includeTokens(tokens).map(t => t.referencedFile!); // #711 — indexed once per token array
    }

    /** One pass over raw text: every column-0 label (lower-cased) and every INCLUDE target. */
    private static scanLabelsAndIncludes(text: string, filePath: string | null = null): LabelScan {
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        const labels = new Set<string>();
        const includes: string[] = [];
        const labelRe = /^[A-Za-z_][\w:]*/gm;
        let m: RegExpExecArray | null;
        while ((m = labelRe.exec(text)) !== null) labels.add(m[0].toLowerCase());
        // #807: not an INCLUDE in a COMPILE/OMIT block decided not to compile (its line is worked
        // out only when the file has one)
        const inactive = inactiveIncludeLines(filePath, text);
        const incRe = /^[ \t]*INCLUDE[ \t]*\([ \t]*'([^']+)'/gim;
        while ((m = incRe.exec(text)) !== null) {
            if (inactive.size > 0 && inactive.has(text.slice(0, m.index).split('\n').length - 1)) continue;
            includes.push(m[1]);
        }
        return { labels, includes };
    }

    /** Cached per-file label/include scan for the current cross-file epoch (see the #420 note). */
    private async getLabelScan(filePath: string): Promise<LabelScan | null> {
        const epoch = getCrossFileEpoch();
        if (epoch !== labelScanEpoch) {
            labelScanCache.clear();
            labelScanEpoch = epoch;
        }
        const key = filePath.toLowerCase();
        const cached = labelScanCache.get(key);
        if (cached !== undefined) return cached;
        let text: string;
        try {
            text = await readSourceTextAsync(filePath);
        } catch {
            labelScanCache.set(key, null);
            return null;
        }
        const scan = MemberLocatorService.scanLabelsAndIncludes(text, filePath);
        labelScanCache.set(key, scan);
        return scan;
    }

    /**
     * Cheap answer to "could `filePath` declare the label?": returns the loaded
     * doc+tokens when the file is already cached fresh or its label set contains
     * the name (the file is then loaded and cached exactly as before); otherwise
     * just its INCLUDE targets so the walk can keep recursing. `null` = unreadable.
     */
    private async probeFileForLabel(
        filePath: string,
        nameLower: string
    ): Promise<{ loaded: { doc: TextDocument; tokens: Token[] } | null; includes: string[] } | null> {
        if (this.crossFileCache?.hasFresh(filePath)) {
            const loaded = await this.loadDocument(filePath);
            return loaded ? { loaded, includes: [] } : null;
        }
        const scan = await this.getLabelScan(filePath);
        if (!scan) return null;
        if (scan.labels.has(nameLower)) {
            const loaded = await this.loadDocument(filePath);
            return { loaded, includes: scan.includes };
        }
        return { loaded: null, includes: scan.includes };
    }

    /** MEMBER parent file + its INCLUDE chain, pre-filtered. Does NOT search the current file. */
    private async searchParentChainForToken(
        varName: string,
        parentPath: string,
        timeSlice: () => Promise<void>
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        const nameLower = varName.toLowerCase();
        const probe = await this.probeFileForLabel(parentPath, nameLower);
        if (!probe) return null;
        let targets: string[];
        if (probe.loaded) {
            const { doc, tokens } = probe.loaded;
            const candidate = this.variableLookupCandidateIn(doc, true);
            const parentVar = tokens.find(t =>
                candidate(t) && this.tokenMatchesName(t, nameLower)
            );
            if (parentVar) return { token: parentVar, tokens, doc };
            targets = MemberLocatorService.includeTargetsFromTokens(tokens);
        } else {
            targets = probe.includes;
        }
        return this.searchIncludeTargetsForToken(
            varName, targets, path.dirname(parentPath), new Set([parentPath.toLowerCase()]), timeSlice
        );
    }

    /** Recursively searches INCLUDE files for a label token (token-list entry point; see the #420 note above). */
    private async searchIncludesForToken(
        varName: string,
        tokens: Token[],
        fromDir: string,
        visited: Set<string>,
        timeSlice: () => Promise<void> = makeTimeSlicer()
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        return this.searchIncludeTargetsForToken(
            varName, MemberLocatorService.includeTargetsFromTokens(tokens), fromDir, visited, timeSlice
        );
    }

    private async searchIncludeTargetsForToken(
        varName: string,
        includeTargets: string[],
        fromDir: string,
        visited: Set<string>,
        // #373: ONE slicer threaded through the whole recursive walk (previously
        // no yield at all — every reachable INCLUDE cold-loaded + tokenized in
        // one synchronous stretch).
        timeSlice: () => Promise<void>
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        const nameLower = varName.toLowerCase();
        for (const target of includeTargets) {
            await timeSlice();
            const resolvedPath = this.resolveFilePath(target, fromDir);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());
            const probe = await this.probeFileForLabel(resolvedPath, nameLower);
            if (!probe) continue;
            let nestedTargets: string[];
            if (probe.loaded) {
                const { doc, tokens } = probe.loaded;
                const candidate = this.variableLookupCandidateIn(doc, true);
                const found = tokens.find(t =>
                    candidate(t) &&
                    this.tokenMatchesName(t, nameLower)
                );
                if (found) return { token: found, tokens, doc };
                nestedTargets = MemberLocatorService.includeTargetsFromTokens(tokens);
            } else {
                nestedTargets = probe.includes;
            }
            const nested = await this.searchIncludeTargetsForToken(
                varName, nestedTargets, path.dirname(resolvedPath), visited, timeSlice
            );
            if (nested) return nested;
        }
        return null;
    }

    private async enumerateInterfaceMembersInIncludeChainWithParamCounts(
        ifaceName: string,
        tokens: Token[],
        fromDir: string,
        visited: Set<string>,
        // #367: ONE slicer across the whole recursive include walk (this loaded +
        // tokenized every reachable INC with no yield at all — an ifaceImpl freeze).
        timeSlice: () => Promise<void> = makeTimeSlicer(),
        fromFile?: string // #571 — the requesting file: INCLUDEs resolve through its project's redirection
    ): Promise<InterfaceDeclaredMembers | null> {
        const includeTokens = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
        for (const inc of includeTokens) {
            await timeSlice();
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir, fromFile);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            const data = await this.loadDocument(resolvedPath);
            if (data) {
                const found = this.enumerateInterfaceMembersFromTokensWithParamCounts(
                    data.tokens, ifaceName, data.doc.getText().split(/\r?\n/)
                );
                if (found) return found;

                const nested = await this.enumerateInterfaceMembersInIncludeChainWithParamCounts(
                    ifaceName, data.tokens, path.dirname(resolvedPath), visited, timeSlice, fromFile
                );
                if (nested) return nested;
            }
        }
        return null;
    }

    /**
     * Searches the current file, MEMBER parent, and INCLUDE chain for a structure field
     * identified by PRE prefix and field name (e.g. "SetG:SettingsGroup" → prefix="SetG", field="SettingsGroup").
     * Structure fields have token.structurePrefix === prefix and are not at column 0.
     */
    async findPrefixFieldTokenInChain(
        prefix: string,
        fieldName: string,
        document: TextDocument
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        const tokens = this.tokenCache.getTokens(document);
        const currentFilePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const currentDir = path.dirname(currentFilePath);

        // 1. Current file
        const found = this.findPrefixFieldInTokens(prefix, fieldName, tokens);
        if (found) return { token: found, tokens, doc: document };

        // 2. MEMBER parent + its include chain
        const memberToken = await this.resolveMemberHeaderToken(tokens, currentDir, currentFilePath);
        if (memberToken?.referencedFile) {
            const parentPath = this.resolveFilePath(this.normalizeMemberFilename(memberToken.referencedFile), currentDir, currentFilePath);
            if (parentPath) {
                const parentData = await this.loadDocument(parentPath);
                if (parentData) {
                    const parentFound = this.findPrefixFieldInTokens(prefix, fieldName, parentData.tokens);
                    if (parentFound) return { token: parentFound, tokens: parentData.tokens, doc: parentData.doc };
                    const incResult = await this.searchIncludesForPrefixField(
                        prefix, fieldName, parentData.tokens, path.dirname(parentPath), new Set([parentPath.toLowerCase()])
                    );
                    if (incResult) return incResult;
                }
            }
        }

        // 3. Current file include chain
        return this.searchIncludesForPrefixField(prefix, fieldName, tokens, currentDir, new Set());
    }

    private findPrefixFieldInTokens(prefix: string, fieldName: string, tokens: Token[]): Token | undefined {
        const prefixUpper = prefix.toUpperCase();
        const fieldUpper = fieldName.toUpperCase();

        // Prefer an actual FIELD of the structure over the structure's own PRE()'d declaration
        // token. A field can coincidentally share its name with the enclosing structure (e.g. a
        // FILE named `Evl` containing a field also named `Evl` — real shape in this codebase's
        // event-log dictionary entry) — StructureProcessor stamps `structurePrefix` on the
        // declaring structure token ITSELF as well as on its fields, so without this the
        // declaration token wins the search below simply by appearing first in document order.
        //
        // `t.line > t.structureParent.line` additionally excludes a DocumentStructure quirk: the
        // structure is pushed onto its structure-stack the moment its own keyword token (FILE,
        // QUEUE, ...) is seen, so any later Variable/StructurePrefix-type token on THAT SAME
        // declaration line — e.g. the `GLOB:Owner` in `OWNER(GLOB:Owner)`, or the `Evl` argument
        // inside `PRE(Evl)` on the FILE's own line — gets mistagged isStructureField=true with the
        // structure's own prefix too, even though it's an attribute argument, not a real field.
        // Real fields are always declared on later lines, so this line comparison cleanly excludes
        // that noise without touching the tokenizer's core (widely-depended-on) structure walker.
        const withPrefix = tokensWithPrefix(tokens, prefix); // #711 — was two walks of every token
        const fieldMatch = withPrefix.find(t =>
            t.isStructureField &&
            t.structurePrefix?.toUpperCase() === prefixUpper &&
            t.value.toUpperCase() === fieldUpper &&
            t.structureParent !== undefined && t.line > t.structureParent.line
        );
        if (fieldMatch) return fieldMatch;

        const prefixed = withPrefix.find(t =>
            t.structurePrefix?.toUpperCase() === prefixUpper &&
            // Label tokens: t.value is the name; Structure tokens (nested GROUP etc): t.label is the name
            (t.value.toUpperCase() === fieldUpper || t.label?.toUpperCase() === fieldUpper)
        );
        if (prefixed) return prefixed;

        // #610: no PRE() matches - the colon form of Field Qualification, StructureLabel:Member
        return findLabelQualifiedMember(tokens, prefix, fieldName)?.member;
    }

    private async searchIncludesForPrefixField(
        prefix: string,
        fieldName: string,
        tokens: Token[],
        fromDir: string,
        visited: Set<string>
    ): Promise<{ token: Token; tokens: Token[]; doc: TextDocument } | null> {
        for (const inc of includeTokens(tokens)) { // #711 — indexed once per token array
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            const data = await this.loadDocument(resolvedPath);
            if (!data) continue;

            const found = this.findPrefixFieldInTokens(prefix, fieldName, data.tokens);
            if (found) return { token: found, tokens: data.tokens, doc: data.doc };

            const nested = await this.searchIncludesForPrefixField(prefix, fieldName, data.tokens, path.dirname(resolvedPath), visited);
            if (nested) return nested;
        }
        return null;
    }


    /**
     * Returns true if a token's declared name matches varName.
     * - Label tokens: the name is token.value
     * - Structure/Procedure tokens: the name is token.label (e.g. "SetG:SettingsGroup GROUP" → label="SetG:SettingsGroup")
     */
    private tokenMatchesName(t: Token, nameLower: string): boolean {
        if (t.type === TokenType.Label) return t.value.toLowerCase() === nameLower;
        if (t.type === TokenType.Structure || TokenHelper.isProcedureOrFunction(t)) {
            return t.label?.toLowerCase() === nameLower;
        }
        return false;
    }

    /**
     * isVariableLookupCandidate for every token of one file: the file's structure is asked for
     * once, by the first token that needs it, and not once per token (#937: each ask of a
     * closed file's structure is a lookup in the closed-file cache).
     */
    private variableLookupCandidateIn(doc: TextDocument, crossFile: boolean): (t: Token) => boolean {
        let structure: ReturnType<TokenCache['getStructure']> | undefined;
        const structureOf = () => structure ??= this.tokenCache.getStructure(doc);
        return t => this.isVariableLookupCandidate(t, doc, crossFile, structureOf);
    }

    /**
     * @param crossFile True when `doc` is a file OTHER than the one the lookup started in
     *   (a MEMBER parent or an INCLUDE). Required rather than defaulted: the two filters
     *   below differ in reach, and silently getting it wrong is precisely how the bugs
     *   this method exists to prevent were introduced.
     */
    private isVariableLookupCandidate(
        t: Token, doc: TextDocument, crossFile: boolean,
        structureOf: () => ReturnType<TokenCache['getStructure']> = () => this.tokenCache.getStructure(doc)
    ): boolean {
        if (!(t.type === TokenType.Structure || TokenHelper.isProcedureOrFunction(t) || t.start === 0)) {
            return false;
        }

        // A field nested inside a GROUP/QUEUE/FILE/RECORD (t.parent set) is only
        // reachable via its PRE()/dot qualifier — never as a bare name. Mirrors
        // SymbolFinderService.findGlobalVariableInCurrentFile's `t.parent === undefined`
        // exclusion for the exact same reason. Without this, a same-file lookup for a
        // GROUP,TYPE field correctly comes up empty (fields need qualification) and falls
        // through to this cross-file/include-chain walk — which had no such guard, so it
        // matched the first same-named field in ANY unrelated structure reachable via the
        // INCLUDE chain. Reported live: hovering a field's own declaration inside one
        // GROUP,TYPE resolved to an unrelated same-named field of a completely different
        // GROUP,TYPE several includes away.
        if (t.parent !== undefined) return false;

        // A CLASS/INTERFACE member (property or method prototype) is only reachable via
        // qualified access (SELF.X / instance.X) — Clarion has no bare/global path to it,
        // even though its declaration token is column-0 and procedure-shaped exactly like a
        // real global procedure. Without this guard, an undeclared word that happens to share
        // a name with some unrelated class's method resolves to that method instead of
        // correctly reporting "not found" (e.g. hovering a stray/typo'd bare word elsewhere in
        // the include chain matched `SomeClass.SomeMethod`).
        // #975: TokenIndexes.isClassMemberLabel states the same rule for the same-file lookups,
        // but judges a column-0 Label only. Here `t` may also be a Structure token or a method's
        // Procedure token, which need not sit at column 0, so the line-based context stays.
        const context = structureOf().getStructureContextAt(t.line);
        if (context.inClass || context.inInterface) return false;

        // Same shape, one scope out — but only when looking into ANOTHER file. A declaration
        // in a PROCEDURE/FUNCTION/ROUTINE's local data section carries a column-0 label
        // indistinguishable from module-level global data, yet nothing outside that scope can
        // name it. Both same-file siblings already stop at the module boundary
        // (SymbolFinderService.findModuleVariable and .findGlobalVariableInCurrentFile each cut
        // off at the first PROCEDURE); the cross-file walks had no boundary at all, so an
        // undeclared bare word matched whatever unrelated procedure local happened to share its
        // name — typically one thousands of lines deep in a large MEMBER parent, reported to the
        // user as "📦 Module variable".
        //
        // NOT applied to same-file lookups: those legitimately see procedure locals, and the
        // caller does its own, finer scope filtering (#304's excludedRanges deliberately keeps a
        // ROUTINE's parent-procedure data and an ABC `ThisWindow CLASS(WindowManager)` method
        // impl's host-procedure locals visible). Rejecting here would pre-empt that and make it
        // dead code.
        if (!crossFile) return true;

        const scope = context.scope;
        return !(scope && (
            scope.subType === TokenType.Procedure ||
            scope.subType === TokenType.GlobalProcedure ||
            scope.subType === TokenType.MethodImplementation ||
            scope.subType === TokenType.Routine
        ));
    }

    /**
     * Finds a named method inside an INTERFACE body using token data.
     * Interface methods are Procedure tokens with subType InterfaceMethod.
     * Falls back to null (caller then tries disk scan or include chain).
     */
    private findInterfaceMemberFromTokens(
        tokens: Token[],
        doc: TextDocument,
        filePath: string,
        ifaceName: string,
        methodName: string,
        paramCount: number | undefined
    ): MemberInfo | null {
        const ifaceToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Interface &&
            t.label?.toLowerCase() === ifaceName.toLowerCase() &&
            t.finishesAt !== undefined
        );
        if (!ifaceToken || ifaceToken.finishesAt === undefined) return null;
        const ifaceEnd = ifaceToken.finishesAt;

        const docLines = doc.getText().split(/\r?\n/);
        const candidates: OverloadCandidate[] = [];

        for (const token of tokens) {
            if (token.line <= ifaceToken.line || token.line >= ifaceEnd) continue;
            if (!TokenHelper.isProcedureOrFunction(token)) continue;
            if (token.subType !== TokenType.InterfaceMethod) continue;
            if (token.label?.toLowerCase() !== methodName.toLowerCase()) continue;

            const memberLine = docLines[token.line] ?? '';
            const declParamCount = countParametersInDeclaration(memberLine);
            candidates.push({ type: 'PROCEDURE', line: token.line, paramCount: declParamCount, signature: memberLine.trim() });
        }

        const best = selectBestMemberOverload(candidates, paramCount);
        if (!best) return null;
        const fileUri = `file:///${filePath.replace(/\\/g, '/')}`;
        return { type: best.type, className: ifaceName, line: best.line, file: fileUri, signature: best.signature, isInterface: true, structureType: 'INTERFACE' };
    }

    /**
     * The MEMBER('...') parent of the requesting file (`tokens`, `docPath`), searched with `inParent`
     * and then through the parent's own INCLUDE chain with `inIncludes`: the tier 1.5 of
     * findMemberInClass, shared with findMemberInInterface (#1003). It reads the parent and its
     * INCLUDEs only, never the solution. Null for a file with no MEMBER parent, or a miss.
     */
    private async searchMemberParent(
        tokens: Token[],
        docPath: string,
        inParent: (parent: { doc: TextDocument; tokens: Token[] }, parentPath: string) => MemberInfo | null,
        inIncludes: (parentTokens: Token[], parentDir: string, visited: Set<string>) => Promise<MemberInfo | null>
    ): Promise<{ hit: MemberInfo; where: 'parent' | 'include chain' } | null> {
        const memberToken = await this.resolveMemberHeaderToken(tokens, path.dirname(docPath), docPath);
        if (!memberToken?.referencedFile) return null;
        const parentPath = this.resolveFilePath(this.normalizeMemberFilename(memberToken.referencedFile), path.dirname(docPath), docPath);
        if (!parentPath) return null;
        const parent = await this.loadDocument(parentPath);
        if (!parent) return null;
        const inFile = inParent(parent, parentPath);
        if (inFile) return { hit: inFile, where: 'parent' };
        const viaIncludes = await inIncludes(parent.tokens, path.dirname(parentPath),
            new Set([docPath.toLowerCase(), parentPath.toLowerCase()]));
        return viaIncludes ? { hit: viaIncludes, where: 'include chain' } : null;
    }

    /** Walks the INCLUDE chain searching for an INTERFACE method declaration. */
    private async findInterfaceInIncludeChain(
        ifaceName: string,
        methodName: string,
        tokens: Token[],
        fromDir: string,
        paramCount: number | undefined,
        visited: Set<string>,
        // #367: ONE slicer across the whole recursive include walk (previously no yield).
        timeSlice: () => Promise<void> = makeTimeSlicer(),
        fromFile?: string // #571 — the requesting file: INCLUDEs resolve through its project's redirection
    ): Promise<MemberInfo | null> {
        const includeTokens = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
        for (const inc of includeTokens) {
            await timeSlice();
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir, fromFile);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            const data = await this.loadDocument(resolvedPath);
            if (data) {
                const result = this.findInterfaceMemberFromTokens(data.tokens, data.doc, resolvedPath, ifaceName, methodName, paramCount);
                if (result) return result;

                const nested = await this.findInterfaceInIncludeChain(
                    ifaceName, methodName, data.tokens, path.dirname(resolvedPath), paramCount, visited, timeSlice, fromFile
                );
                if (nested) return nested;
            }
        }
        return null;
    }

    /**
     * Finds a named method inside an INTERFACE.
     * Search order: current document INCLUDE chain → StructureDeclarationIndexer.
     */
    async findMemberInInterface(
        ifaceName: string,
        methodName: string,
        document: TextDocument,
        paramCount?: number
    ): Promise<MemberInfo | null> {
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);

        // 1. Search current document tokens
        const localResult = this.findInterfaceMemberFromTokens(tokens, document, docPath, ifaceName, methodName, paramCount);
        if (localResult) return localResult;

        // 2. Walk INCLUDE chain reachable from this document
        const fromInclude = await this.findInterfaceInIncludeChain(
            ifaceName, methodName, tokens, path.dirname(docPath), paramCount,
            new Set([docPath.toLowerCase()]), undefined, docPath
        );
        if (fromInclude) return fromInclude;

        // 2.5 (#1003): the MEMBER parent + its INCLUDE chain, as findMemberInClass searches them. An
        // INTERFACE declared in the PROGRAM file is reachable from its MEMBER modules only this way:
        // the index below leaves a PROGRAM's data out (#483). Like tier 1.5 of findMemberInClass, it
        // walks the parent's include chain unbounded and without a time slice (parity).
        const fromMemberParent = await this.searchMemberParent(tokens, docPath,
            (parent, parentPath) =>
                this.findInterfaceMemberFromTokens(parent.tokens, parent.doc, parentPath, ifaceName, methodName, paramCount),
            (parentTokens, parentDir, visited) =>
                this.findInterfaceInIncludeChain(ifaceName, methodName, parentTokens, parentDir, paramCount, visited, undefined, docPath));
        if (fromMemberParent) return fromMemberParent.hit;

        // 3. StructureDeclarationIndexer (covers libsrc / accessory paths)
        await this.ensureIndexBuilt();
        const infos = this.sdi.findFor(ifaceName, docPath); // #571
        if (infos.length > 0) {
            const info = infos.find(d => d.structureType === 'INTERFACE') ?? infos[0];
            const result = await this.scanBodyForMember(info.filePath, ifaceName, methodName, paramCount, 'INTERFACE');
            if (result) return result;
        }

        return null;
    }

    /**
     * #181 — enumerates ALL method names declared in an INTERFACE, resolving the
     * interface through the same search order as {@link findMemberInInterface}:
     * current document → INCLUDE chain → StructureDeclarationIndexer.
     *
     * In Clarion a CLASS that implements an interface from another file pulls it
     * in via `INCLUDE('iface.inc'),ONCE`, so the interface is reachable by
     * walking the class file's own INCLUDE chain — this is the inverse of the
     * single-method `findMemberInInterface` lookup.
     *
     * Returns the declared method names (original case), or `null` when the
     * interface cannot be located anywhere reachable — letting callers skip
     * validation rather than false-positive on an unresolvable interface.
     */
    async enumerateInterfaceMembers(
        ifaceName: string,
        document: TextDocument
    ): Promise<string[] | null> {
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);

        // 1. Current document
        const local = this.enumerateInterfaceMembersFromTokens(tokens, ifaceName);
        if (local) return local;

        // 2. INCLUDE chain reachable from this document
        const fromInclude = await this.enumerateInterfaceMembersInIncludeChain(
            ifaceName, tokens, path.dirname(docPath), new Set([docPath.toLowerCase()]), undefined, docPath
        );
        if (fromInclude) return fromInclude;

        // 3. StructureDeclarationIndexer (libsrc / accessory paths)
        await this.ensureIndexBuilt();
        const infos = this.sdi.findFor(ifaceName, docPath); // #571
        if (infos.length > 0) {
            const info = infos.find(d => d.structureType === 'INTERFACE') ?? infos[0];
            const data = await this.loadDocument(info.filePath);
            if (data) {
                const fromSdi = this.enumerateInterfaceMembersFromTokens(data.tokens, ifaceName);
                if (fromSdi) return fromSdi;
            }
        }

        return null;
    }

    /**
     * #165/#181 — collects the interface-method implementations a class actually
     * provides, keyed `interfacename.methodname` (lowercased).
     *
     * Per the Clarion INTERFACE docs (verified against LibSrc, e.g.
     * `CSocketConnection.IConnection.CloseSocket PROCEDURE` in abapi.clw), an
     * implementing class does NOT re-declare interface methods in its body — it
     * defines them in its implementation module as three-part
     * `Class.Interface.Method PROCEDURE` definitions. Those tokenize as
     * `MethodImplementation` tokens with a 3-part dotted `.label`.
     *
     * `moduleFile` is the `.clw` named in the class's `MODULE(...)` attribute.
     * Returns `null` when it can't be resolved/loaded so callers skip rather than
     * false-positive.
     */
    async collectImplementedInterfaceMethods(
        className: string,
        moduleFile: string,
        document: TextDocument
    ): Promise<Set<string> | null> {
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const resolved = this.resolveFilePath(moduleFile, path.dirname(docPath), docPath);
        if (!resolved) return null;
        const data = await this.loadDocument(resolved);
        if (!data) return null;
        return this.scanThreePartImpls(data.tokens, className);
    }

    /**
     * Collects the implemented interface methods for a class and all of its
     * ancestors. Returns null when any link in the chain cannot be resolved so
     * callers can skip rather than false-positive.
     */
    async collectImplementedInterfaceMethodsIncludingAncestors(
        className: string,
        document: TextDocument,
        inlineAllowed: boolean
    ): Promise<Set<string> | null> {
        return this.collectImplementedInterfaceMethodsUpChain(className, document, inlineAllowed);
    }

    /**
     * #165/#181 — token-scanning variant of {@link collectImplementedInterfaceMethods}
     * for a class declared AND implemented in the same module (a PROGRAM/MEMBER
     * `.clw` with no `MODULE(...)` attribute) — the three-part impls are in the
     * document's own tokens.
     */
    collectImplementedInterfaceMethodsFromTokens(
        tokens: Token[],
        className: string
    ): Set<string> {
        return this.scanThreePartImpls(tokens, className);
    }

    /** Collects `interface.method` (lowercased) for every three-part
     * `Class.Interface.Method` MethodImplementation token of `className`. */
    private scanThreePartImpls(tokens: Token[], className: string): Set<string> {
        const clsLower = className.toLowerCase();
        const impls = new Set<string>();
        for (const t of tokens) {
            if (t.subType !== TokenType.MethodImplementation || !t.label) continue;
            const parts = t.label.split('.');
            if (parts.length !== 3) continue;
            if (parts[0].toLowerCase() !== clsLower) continue;
            impls.add(`${parts[1].toLowerCase()}.${parts[2].toLowerCase()}`);
        }
        return impls;
    }

    private scanThreePartImplsWithCounts(tokens: Token[], className: string, docLines: string[]): Set<string> {
        const clsLower = className.toLowerCase();
        const impls = new Set<string>();
        for (const t of tokens) {
            if (t.subType !== TokenType.MethodImplementation || !t.label) continue;
            const parts = t.label.split('.');
            if (parts.length !== 3) continue;
            if (parts[0].toLowerCase() !== clsLower) continue;
            const methodName = parts[2].toLowerCase();
            // #834: a header continued with `|` is counted whole, as the interface's prototype is (#805)
            const paramCount = countParametersInDeclaration(logicalLine(docLines, t.line));
            impls.add(`${parts[1].toLowerCase()}.${methodName}#${paramCount}`);
        }
        return impls;
    }

    /**
     * #773 — `memberName` is an interface named in IMPLEMENTS on the class or one of its ancestors:
     * `SELF.IHasProgress` is the class's implementation of IHasProgress. Resolves to the INTERFACE
     * declaration: from the index, else the implementing class's file, else the current document.
     */
    private async findImplementedInterface(className: string, memberName: string, document: TextDocument, docPath: string): Promise<MemberInfo | null> {
        const wanted = memberName.toLowerCase();
        for await (const { info } of ancestorChain(className, n => this.resolveClassDeclarationInfo(n, document))) {
            if (!info) return null;
            const header = this.declarationHeader(info);
            const names = [...header.matchAll(/\bIMPLEMENTS\s*\(\s*([A-Za-z_][\w:]*)\s*\)/gi)].map(m => m[1]);
            const iface = names.find(n => n.toLowerCase() === wanted);
            if (!iface) continue;

            await this.ensureIndexBuilt();
            const indexed = this.sdi.findFor(iface, docPath).find(d => d.structureType === 'INTERFACE');
            const found = indexed
                ?? this.interfaceDeclarationIn(iface, info.filePath)
                ?? this.interfaceDeclarationIn(iface, docPath, document.getText());
            if (!found) return null;
            return {
                type: 'INTERFACE', className: iface, line: found.line, file: `file:///${found.filePath.replace(/\\/g, '/')}`,
                signature: found.lineContent.trim(), isInterface: true, structureType: 'INTERFACE'
            };
        }
        return null;
    }

    /** #773 — a declaration's first line and its `|` continuation lines, joined. */
    private declarationHeader(info: StructureDeclarationInfo): string {
        // every miss asks: read the file only when the first line can lead to an IMPLEMENTS
        if (!ClarionTokenizer.endsWithContinuation(info.lineContent)) return info.lineContent;
        let lines: string[];
        try { lines = readSourceText(info.filePath).split(/\r?\n/); } catch { return info.lineContent; }
        const parts: string[] = [];
        for (let i = info.line; i < lines.length; i++) {
            parts.push(lines[i]);
            if (!ClarionTokenizer.endsWithContinuation(lines[i])) break;
        }
        return parts.join(' ').replace(/\|/g, ' ');
    }

    /** #773 — `Name INTERFACE` declared in the file (its text, or read from disk). */
    private interfaceDeclarationIn(name: string, filePath: string, text?: string): { filePath: string; line: number; lineContent: string } | null {
        let content = text;
        if (content === undefined) {
            try { content = readSourceText(filePath); } catch { return null; }
        }
        const pattern = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+INTERFACE\\b`, 'i');
        const lines = content.split(/\r?\n/);
        const line = lines.findIndex(l => pattern.test(l));
        return line < 0 ? null : { filePath, line, lineContent: lines[line] };
    }

    private async collectImplementedInterfaceMethodsUpChain(
        className: string,
        document: TextDocument,
        inlineAllowed: boolean
    ): Promise<Set<string> | null> {
        // #624 — same ascent as every other. The reduction here is a union, and the
        // contract is strict: ANY link that cannot be resolved makes the whole answer
        // null, so callers skip rather than report a false positive. A cycle is not an
        // unresolved link — ancestorChain simply stops, contributing nothing, as the
        // recursive form's visited-check did.
        const merged = new Set<string>();
        for await (const { info } of ancestorChain(className, n => this.resolveClassDeclarationInfo(n, document))) {
            if (!info) return null;
            const ownImpls = await this.collectImplementedInterfaceMethodsForDeclaration(info, document, inlineAllowed);
            if (ownImpls === null) return null;
            for (const entry of ownImpls) merged.add(entry);
        }

        return merged;
    }

    private async collectImplementedInterfaceMethodsForDeclaration(
        info: StructureDeclarationInfo,
        document: TextDocument,
        inlineAllowed: boolean
    ): Promise<Set<string> | null> {
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        if (info.moduleName) {
            const resolved = this.resolveFilePath(info.moduleName, path.dirname(info.filePath), info.filePath);
            if (!resolved) return null;
            const data = await this.loadDocument(resolved);
            if (!data) return null;
            return this.scanThreePartImplsWithCounts(data.tokens, info.name, data.doc.getText().split(/\r?\n/));
        }

        if (!inlineAllowed) {
            return null;
        }

        if (path.normalize(info.filePath).toLowerCase() !== path.normalize(currentPath).toLowerCase()) {
            return null;
        }

        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);
        return this.scanThreePartImplsWithCounts(tokens, info.name, document.getText().split(/\r?\n/));
    }

    private async resolveClassDeclarationInfo(
        className: string,
        document: TextDocument
    ): Promise<StructureDeclarationInfo | null> {
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const currentInfo = this.extractClassDeclarationInfoFromDocument(className, document, currentPath);
        if (currentInfo) {
            this.trace(`resolveClassDeclarationInfo "${className}" from current file "${currentInfo.filePath}" line=${currentInfo.line}`);
            return currentInfo;
        }

        // #314 (mirrors #310): the SDI answers class location in one lookup — walking the
        // include chain first cold-loaded every reachable INC per ANCESTOR during
        // walkParentChain ascents (12.1s hover on PARENT._FindFirstBreak). Unambiguous
        // SDI hit wins; ambiguous names keep the scoped chain walk as tie-breaker.
        await this.ensureIndexBuilt();
        const infos = this.sdi.findFor(className, currentPath); // #571
        const distinctDeclFiles = new Set(infos.map(d => d.filePath.toLowerCase()));
        if (distinctDeclFiles.size === 1) {
            const fromIndex = infos.find(d => !d.isType) || infos[0];
            this.trace(`resolveClassDeclarationInfo "${className}" from SDI (unambiguous) "${fromIndex.filePath}" line=${fromIndex.line}`);
            return fromIndex;
        }

        const tokens = this.tokenCache.getTokensByUri(document.uri) ?? this.tokenCache.getTokens(document);
        const fromInclude = await this.findClassDeclarationInfoInIncludeChain(
            className,
            tokens,
            path.dirname(currentPath),
            new Set([currentPath.toLowerCase()]),
            currentPath
        );
        if (fromInclude) {
            this.trace(`resolveClassDeclarationInfo "${className}" from include "${fromInclude.filePath}" line=${fromInclude.line}`);
            return fromInclude;
        }

        if (infos.length === 0) {
            this.trace(`resolveClassDeclarationInfo "${className}" not found in SDI`);
            return null;
        }
        const fromIndex = infos.find(d => !d.isType) || infos[0];
        this.trace(`resolveClassDeclarationInfo "${className}" from SDI (ambiguous fallback) "${fromIndex.filePath}" line=${fromIndex.line}`);
        return fromIndex;
    }

    private extractClassDeclarationInfoFromDocument(
        className: string,
        document: TextDocument,
        filePath: string
    ): StructureDeclarationInfo | null {
        return this.extractClassDeclarationInfoFromText(className, document.getText(), filePath);
    }

    private extractClassDeclarationInfoFromText(
        className: string,
        text: string,
        filePath: string
    ): StructureDeclarationInfo | null {
        const lines = text.split(/\r?\n/);
        const classNamePattern = new RegExp(`^\\s*${className}\\s+CLASS\\b`, 'i');
        const modulePattern = /,\s*MODULE\s*\(\s*['"]?([^'")\s]+)['"]?\s*\)/i;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!classNamePattern.test(line)) continue;
            return {
                name: className,
                filePath,
                line: i,
                structureType: 'CLASS',
                parentName: extractParentName(line) ?? undefined,   // #623

                moduleName: modulePattern.exec(line)?.[1],
                isType: /,\s*TYPE\b/i.test(line),
                lineContent: line.trim()
            };
        }

        return null;
    }

    private async findClassDeclarationInfoInIncludeChain(
        className: string,
        tokens: Token[],
        fromDir: string,
        visited: Set<string>,
        fromFile?: string // #571 — the requesting file: INCLUDEs resolve through its project's redirection
    ): Promise<StructureDeclarationInfo | null> {
        const includeTokens = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
        for (const inc of includeTokens) {
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir, fromFile);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            const data = await this.loadDocument(resolvedPath);
            if (!data) continue;

            const found = this.extractClassDeclarationInfoFromText(className, data.doc.getText(), resolvedPath);
            if (found) return found;

            const nested = await this.findClassDeclarationInfoInIncludeChain(
                className,
                data.tokens,
                path.dirname(resolvedPath),
                visited, fromFile
            );
            if (nested) return nested;
        }
        return null;
    }

    /** Walks the INCLUDE chain enumerating an INTERFACE's method names (#181). */
    private async enumerateInterfaceMembersInIncludeChain(
        ifaceName: string,
        tokens: Token[],
        fromDir: string,
        visited: Set<string>,
        timeSlice: () => Promise<void> = makeTimeSlicer(), // #367: shared across the recursion
        fromFile?: string // #571 — the requesting file: INCLUDEs resolve through its project's redirection
    ): Promise<string[] | null> {
        const includeTokens = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
        for (const inc of includeTokens) {
            await timeSlice();
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir, fromFile);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            const data = await this.loadDocument(resolvedPath);
            if (data) {
                const found = this.enumerateInterfaceMembersFromTokens(data.tokens, ifaceName);
                if (found) return found;

                const nested = await this.enumerateInterfaceMembersInIncludeChain(
                    ifaceName, data.tokens, path.dirname(resolvedPath), visited, timeSlice, fromFile
                );
                if (nested) return nested;
            }
        }
        return null;
    }

    /**
     * Collects ALL method names declared inside the named INTERFACE in `tokens`.
     * Returns `null` when the interface is not declared in these tokens (so the
     * caller keeps searching), or the (possibly empty) name list when it is.
     * Mirrors {@link findInterfaceMemberFromTokens}'s interface/method detection.
     */
    private enumerateInterfaceMembersFromTokens(
        tokens: Token[],
        ifaceName: string
    ): string[] | null {
        const ifaceToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Interface &&
            t.label?.toLowerCase() === ifaceName.toLowerCase() &&
            t.finishesAt !== undefined
        );
        if (!ifaceToken || ifaceToken.finishesAt === undefined) return null;
        const ifaceEnd = ifaceToken.finishesAt;

        const names: string[] = [];
        for (const token of tokens) {
            if (token.line <= ifaceToken.line || token.line >= ifaceEnd) continue;
            if (!TokenHelper.isProcedureOrFunction(token)) continue;
            if (token.subType !== TokenType.InterfaceMethod) continue;
            if (token.label) names.push(token.label);
        }
        return names;
    }

    private enumerateInterfaceMembersFromTokensWithParamCounts(
        tokens: Token[],
        ifaceName: string,
        docLines: string[]
    ): InterfaceDeclaredMembers | null {
        const ifaceIndex = tokens.findIndex(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Interface &&
            t.label?.toLowerCase() === ifaceName.toLowerCase() &&
            t.finishesAt !== undefined
        );
        const ifaceToken = ifaceIndex >= 0 ? tokens[ifaceIndex] : undefined;
        if (!ifaceToken || ifaceToken.finishesAt === undefined) return null;
        const ifaceEnd = ifaceToken.finishesAt;

        // #797: `label INTERFACE(parentinterface)` - the parent is the name inside the parentheses
        const open = tokens[ifaceIndex + 1];
        const parentToken = tokens[ifaceIndex + 2];
        const parentName = open?.value === '(' && open.line === ifaceToken.line &&
            parentToken && parentToken.line === ifaceToken.line && parentToken.value !== ')'
            ? parentToken.value
            : undefined;

        const methods: Array<{ name: string; paramCount: number }> = [];
        for (const token of tokens) {
            if (token.line <= ifaceToken.line || token.line >= ifaceEnd) continue;
            if (!TokenHelper.isProcedureOrFunction(token)) continue;
            if (token.subType !== TokenType.InterfaceMethod) continue;
            if (!token.label) continue;
            methods.push({
                name: token.label,
                // #805: a parameter list continued with `|` is counted whole, not from its first line.
                paramCount: countParametersInDeclaration(logicalLine(docLines, token.line))
            });
        }
        return { methods, parentName };
    }

    /** Walks the INCLUDE chain of a document searching for className.memberName. */
    private async findInIncludeChain(
        className: string,
        memberName: string,
        tokens: Token[],
        fromDir: string,
        paramCount: number | undefined,
        visited: Set<string>,
        fromFile?: string // #571 — the requesting file: INCLUDEs resolve through its project's redirection
    ): Promise<MemberInfo | null> {
        const includeTokens = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
        for (const inc of includeTokens) {
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir, fromFile);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            // 🚀 Load once — use tokens for member lookup, then recurse into nested INCLUDEs
            const data = await this.loadDocument(resolvedPath);
            if (data) {
                // #890: this file's own answer is the same for every module that includes it while
                // its text on disk is, and an open file's buffer is the same text (else no memo).
                // `loaded` may be from an earlier loadDocument (CrossFileCache supplies `data`
                // without reading it): a disk change it has not seen is a watched-file change,
                // whose epoch bump empties this memo.
                const diskUri = `file:///${resolvedPath.replace(/\\/g, '/')}`;
                const liveContent = this.tokenCache.getDocumentText(diskUri) ?? undefined;
                const loaded = loadedTextCache.get(resolvedPath.toLowerCase());
                const memoKey = loaded && (liveContent === undefined || liveContent === loaded.content)
                    ? `${resolvedPath.toLowerCase()}|${loaded.mtimeMs}|${className.toLowerCase()}|${memberName.toLowerCase()}|${paramCount ?? ''}`
                    : undefined;
                if (getCrossFileEpoch() !== includeMemberEpoch) {
                    includeMemberCache.clear();
                    includeMemberEpoch = getCrossFileEpoch();
                }
                const known = memoKey !== undefined ? includeMemberCache.get(memoKey) : undefined;
                const own = known !== undefined ? known : this.findOwnMemberInInclude(data, resolvedPath, className, memberName, paramCount, liveContent);
                if (memoKey !== undefined && known === undefined) {
                    includeMemberCache.set(memoKey, own);
                    if (includeMemberCache.size > 20000) includeMemberCache.clear();
                }
                if (own) return own;

                const nested = await this.findInIncludeChain(
                    className, memberName, data.tokens, path.dirname(resolvedPath), paramCount, visited, fromFile
                );
                if (nested) return nested;
            }
        }
        return null;
    }

    /** findInIncludeChain's step for one INCLUDE'd file: what it declares itself, tokens first, then its text. */
    private findOwnMemberInInclude(
        data: { doc: TextDocument; tokens: Token[] },
        resolvedPath: string,
        className: string,
        memberName: string,
        paramCount: number | undefined,
        liveContent: string | undefined
    ): MemberInfo | null {
        const result =
            this.findMemberFromTokens(data.tokens, data.doc, resolvedPath, className, memberName, paramCount, 'CLASS') ??
            this.findMemberFromTokens(data.tokens, data.doc, resolvedPath, className, memberName, paramCount, 'GROUP') ??
            this.findMemberFromTokens(data.tokens, data.doc, resolvedPath, className, memberName, paramCount, 'QUEUE');
        if (result) return result;
        // Fallback text scan for edge cases: the live editor text if the file is open, else the
        // text loadDocument just read (#890: the scan read the file from disk again, three times).
        const text = liveContent ?? data.doc.getText();
        const scan = (kind: 'CLASS' | 'GROUP' | 'QUEUE') => scanClassBodyForMember(
            resolvedPath, className, memberName, paramCount, kind,
            (line) => countParametersInDeclaration(line),
            (candidates: OverloadCandidate[], pc) => selectBestMemberOverload(candidates, pc),
            text
        );
        return scan('CLASS') ?? scan('GROUP') ?? scan('QUEUE');
    }

    /** Walks the CLASS(Parent) inheritance chain via the class index. */
    private async walkParentChain(
        className: string,
        memberName: string,
        paramCount: number | undefined,
        document?: TextDocument
    ): Promise<MemberInfo | null> {
        // #624 — the ascent, its cycle guard and the TYPE-vs-instance pick come from
        // ClassAncestry; what stays here is this walk's own reduction (first hit wins)
        // and its own resolution order (open document before the index).
        for await (const { name, info } of ancestorChain(className, async n => {
            let classInfo: StructureDeclarationInfo | null = document
                ? await this.resolveClassDeclarationInfo(n, document)
                : null;
            if (!classInfo) {
                await this.ensureIndexBuilt();
                classInfo = pickDeclaration(this.sdi.findFor(n, document?.uri)); // #571
            }
            return classInfo;
        })) {
            if (!info) {
                this.trace(`walkParentChain stop at "${name}" (unresolved)`);
                return null;
            }
            this.trace(`walkParentChain class="${name}" member="${memberName}"`);
            const result = await this.scanBodyForMember(info.filePath, name, memberName, paramCount, info.structureType as 'CLASS' | 'GROUP' | 'QUEUE' | undefined);
            if (result) {
                this.trace(`walkParentChain found "${memberName}" in "${info.filePath}" line=${result.line}`);
                return result;
            }
            // A structure that does not inherit its parent's members ends the ascent.
            if (!inheritsMembersFromParent(info.structureType)) {
                this.trace(`walkParentChain stop at "${name}" (does not inherit)`);
                return null;
            }
        }
        this.trace(`walkParentChain stop at "${className}" (no parent/no hit)`);
        return null;
    }

    /** Thin wrapper: tries token-based member lookup first, falls back to disk scan. */
    private async scanBodyForMember(
        filePath: string,
        className: string,
        memberName: string,
        paramCount: number | undefined,
        structureType: 'CLASS' | 'QUEUE' | 'GROUP' | 'INTERFACE' = 'CLASS'
    ): Promise<MemberInfo | null> {
        const data = await this.loadDocument(filePath);
        if (data) {
            let result: MemberInfo | null = null;
            if (structureType === 'INTERFACE') {
                result = this.findInterfaceMemberFromTokens(data.tokens, data.doc, filePath, className, memberName, paramCount);
            } else {
                result = this.findMemberFromTokens(data.tokens, data.doc, filePath, className, memberName, paramCount, structureType);
            }
            if (result) return result;
        }
        // Fallback to disk-based scan — prefer live editor text if file is open
        const uri = `file:///${filePath.replace(/\\/g, '/')}`;
        const liveContent = this.tokenCache.getDocumentText(uri) ?? undefined;
        return scanClassBodyForMember(
            filePath, className, memberName, paramCount, structureType,
            (line) => countParametersInDeclaration(line),
            (candidates: OverloadCandidate[], pc) => selectBestMemberOverload(candidates, pc),
            liveContent
        );
    }


    /**
     * #831: which of several same-labelled structure declarations in `doc` the code at `atLine`
     * sees, walking its visible scope chain innermost first: a ROUTINE's own DATA, its procedure's,
     * for a method of a procedure's local CLASS that procedure's (Rule 4), then the module level.
     * Undefined when none is on the chain, e.g. when only another procedure declares it.
     */
    private visibleDeclaration(declarations: Token[], doc: TextDocument, atLine: number): Token | undefined {
        if (declarations.length === 0) return undefined;
        const structure = this.tokenCache.getStructure(doc);
        const scopeOf = new Map(declarations.map(t => [t, TokenHelper.getInnermostScopeAtLine(structure, t.line) ?? null]));
        const chain = structure.getScopeResolver().getVisibleScopeChain(atLine);
        for (const scope of chain) {
            const own = declarations.find(t => scopeOf.get(t) === scope.token);
            if (own) return own;
        }
        // A CLASS declared in a METHOD's own local data has no declaring-procedure link (Rule 4
        // links procedures only), so its methods' chain does not reach it: there the nearest
        // declaration above answers, as #650 did.
        const innermost = chain.find(n => n.kind !== ScopeKind.Routine);
        if (innermost?.kind === ScopeKind.Method && !innermost.declaringProcedure &&
            declarations[0].value.toUpperCase() === 'CLASS') {
            return [...declarations].reverse().find(t => t.line <= atLine);
        }
        return undefined;
    }

    /**
     * #831: whether `doc` declares a CLASS, GROUP or QUEUE labelled `name` only where `atLine`
     * cannot see it (another procedure's local), so its fields must not answer there.
     */
    public declaresOnlyOutOfSight(doc: TextDocument, name: string, atLine: number): boolean {
        const wanted = name.toLowerCase();
        const declarations = this.tokenCache.getTokens(doc).filter(t =>
            t.type === TokenType.Structure && ['CLASS', 'GROUP', 'QUEUE'].includes(t.value.toUpperCase()) &&
            t.label?.toLowerCase() === wanted && t.finishesAt !== undefined);
        return declarations.length > 0 && !this.visibleDeclaration(declarations, doc, atLine);
    }

    /** #831: whether `doc`'s tokens declare a CLASS, GROUP or QUEUE labelled `name`, wherever it is. */
    private declaresStructure(tokens: Token[], name: string): boolean {
        const wanted = name.toLowerCase();
        return tokens.some(t =>
            t.type === TokenType.Structure && ['CLASS', 'GROUP', 'QUEUE'].includes(t.value.toUpperCase()) &&
            t.label?.toLowerCase() === wanted && t.finishesAt !== undefined);
    }

    /**
     * Token-based replacement for scanClassBodyForAllMembers.
     * Uses the DocumentStructure token tree: finds the CLASS/QUEUE/GROUP token by label,
     * collects Label tokens in its line range, and skips members inside nested structures.
     * Falls back to empty array (caller then tries the disk-based scan).
     */
    private extractMembersFromTokens(
        tokens: Token[],
        doc: TextDocument,
        className: string,
        filePath: string,
        structureType: 'CLASS' | 'QUEUE' | 'GROUP' | 'FILE' = 'CLASS',
        atLine?: number
    ): MemberEnumItem[] {
        const declarations = tokens.filter(t =>
            t.type === TokenType.Structure &&
            t.value.toUpperCase() === structureType &&
            t.label?.toLowerCase() === className.toLowerCase() &&
            t.finishesAt !== undefined
        );
        // Each procedure of a module may declare its own local structure with the same label.
        const classToken = atLine === undefined
            ? declarations[0]
            : this.visibleDeclaration(declarations, doc, atLine);
        if (!classToken || classToken.finishesAt === undefined) return [];
        return this.membersOfStructureToken(tokens, doc, classToken, filePath, structureType, className);
    }

    /**
     * The members declared directly in the structure `classToken` opens: the body of
     * extractMembersFromTokens, also used for a structure named by its declaration line
     * rather than its label (enumerateStructureFields).
     */
    private membersOfStructureToken(
        tokens: Token[],
        doc: TextDocument,
        classToken: Token,
        filePath: string,
        structureType: 'CLASS' | 'QUEUE' | 'GROUP' | 'FILE',
        className: string
    ): MemberEnumItem[] {
        if (classToken.finishesAt === undefined) return [];
        const classEnd = classToken.finishesAt;

        // A FILE keeps its fields inside its own RECORD, so for a FILE the RECORD is transparent:
        // its fields are members (`File.Field`), as is the record itself (`File.Record`).
        const isFileRecord = (t: Token): boolean =>
            structureType === 'FILE' && t.value.toUpperCase() === 'RECORD';

        // Ranges of nested GROUP/QUEUE/RECORD structures inside this class — skip their contents
        const nestedRanges = tokens
            .filter(t =>
                t.type === TokenType.Structure &&
                ['GROUP', 'QUEUE', 'RECORD'].includes(t.value.toUpperCase()) &&
                !isFileRecord(t) &&
                t.finishesAt !== undefined &&
                t.line > classToken.line &&
                t.line < classEnd
            )
            .map(t => ({ start: t.line, end: t.finishesAt! }));

        const isInsideNested = (line: number): boolean =>
            nestedRanges.some(r => line > r.start && line < r.end);

        const docLines = doc.getText().split(/\r?\n/);
        const results: MemberEnumItem[] = [];
        // A class member is one declaration per line, but a named PROCEDURE parameter
        // (e.g. `errCode` in `Foo PROCEDURE(LONG errCode)`) also tokenizes as a Variable
        // on the same line — without this guard each parameterised overload emits a
        // duplicate MemberEnumItem (an inherited overload set of N would surface as N+extras).
        const seenLines = new Set<number>();

        for (const token of tokens) {
            if (token.line <= classToken.line || token.line >= classEnd) continue;
            if (token.type !== TokenType.Label && token.type !== TokenType.Variable) continue;
            if (isInsideNested(token.line)) continue;
            if (seenLines.has(token.line)) continue;

            // #778: a line continuing the one above (`|`) is the rest of a prototype, not a member
            if (token.line > 0 && ClarionTokenizer.endsWithContinuation(docLines[token.line - 1] ?? '')) continue;

            const raw = docLines[token.line] ?? '';
            const memberMatch = raw.match(/^\s*([A-Za-z_][\w:]*)\s+(.+?)(\s*!.*)?$/);
            if (!memberMatch) continue;
            seenLines.add(token.line);

            const name = memberMatch[1];
            const declaration = withContinuations(docLines, token.line);
            const declMatch = stripDeclarationComment(declaration).match(/^\s*([A-Za-z_][\w:]*)\s+(.*)$/);
            const typeStr = declMatch?.[2] ?? '';
            const access = detectMemberAccess(declaration);
            const kind: 'method' | 'property' = /^(?:PROCEDURE|FUNCTION)\b/i.test(typeStr) ? 'method' : 'property'; // #247

            results.push({ name, kind, signature: raw.trim(), type: typeStr, access, fromClass: className, line: token.line, file: filePath });
        }
        return results;
    }

    /**
     * Token-based replacement for scanClassBodyForMember.
     * Finds a specific member by name inside a CLASS/QUEUE/GROUP, supporting overloads.
     * Falls back to null (caller then tries disk-based scan).
     */
    private findMemberFromTokens(
        tokens: Token[],
        doc: TextDocument,
        filePath: string,
        className: string,
        memberName: string,
        paramCount: number | undefined,
        structureType: 'CLASS' | 'QUEUE' | 'GROUP' = 'CLASS',
        declarationLine?: number // #650: this declaration of the label, not the first
    ): MemberInfo | null {
        const classToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.value.toUpperCase() === structureType &&
            t.label?.toLowerCase() === className.toLowerCase() &&
            t.finishesAt !== undefined &&
            (declarationLine === undefined || t.line === declarationLine)
        );
        if (!classToken || classToken.finishesAt === undefined) return null;
        const classEnd = classToken.finishesAt;

        const nestedRanges = tokens
            .filter(t =>
                t.type === TokenType.Structure &&
                ['GROUP', 'QUEUE', 'RECORD'].includes(t.value.toUpperCase()) &&
                t.finishesAt !== undefined &&
                t.line > classToken.line &&
                t.line < classEnd
            )
            .map(t => ({ start: t.line, end: t.finishesAt! }));

        const isInsideNested = (line: number): boolean =>
            nestedRanges.some(r => line > r.start && line < r.end);

        const docLines = doc.getText().split(/\r?\n/);
        const candidates: OverloadCandidate[] = [];

        let prevLine = -1;
        for (const token of tokens) {
            if (token.line <= classToken.line || token.line >= classEnd) continue;
            // #607: only a line's first token names a member - a later one is a type,
            // an attribute or a parameter name inside a method prototype.
            const firstOnLine = token.line !== prevLine;
            prevLine = token.line;
            if (!firstOnLine) continue;
            if (token.type !== TokenType.Label && token.type !== TokenType.Variable) continue;
            if (token.value.toLowerCase() !== memberName.toLowerCase()) continue;
            if (isInsideNested(token.line)) continue;
            // #778: a line continuing the one above (`|`) is the rest of a prototype, not a member
            if (token.line > 0 && ClarionTokenizer.endsWithContinuation(docLines[token.line - 1] ?? '')) continue;

            const memberLine = docLines[token.line] ?? '';
            // #778: a prototype continued with `|` is read whole
            const decl = withContinuations(docLines, token.line);
            const afterMember = decl === memberLine
                ? memberLine.substring(Math.max(0, token.start + token.value.length)).trimStart()
                : decl.replace(/^\s*[A-Za-z_][\w:]*\s+/, '');
            const type = stripDeclarationComment(afterMember).trim() || 'Unknown';
            let declParamCount = 0;
            if (ProcedureUtils.startsWithProcedureKeyword(type)) { // #247: PROCEDURE ≡ FUNCTION
                declParamCount = countParametersInDeclaration(decl);
            }
            candidates.push({ type, line: token.line, paramCount: declParamCount, signature: memberLine.trim() });
        }

        const bestMatch = selectBestMemberOverload(candidates, paramCount);
        if (bestMatch) {
            const fileUri = `file:///${filePath.replace(/\\/g, '/')}`;
            // The structure token above was matched BY structureType, so it is the
            // kind actually found here, not an assumption.
            return { type: bestMatch.type, className, line: bestMatch.line, file: fileUri, signature: bestMatch.signature, structureType,
                arityMismatch: !overloadAcceptsArgs(bestMatch, paramCount) };
        }
        return null;
    }

    /**
     * Extracts { typeName, isClass, isReference } from a token.
     * isReference is true when the variable was declared as &TypeName.
     * isClass is true for CLASS/INTERFACE and bare user-defined type names.
     */
    private extractTypeFromToken(token: Token, tokens: Token[]): { typeName: string; isClass: boolean; isReference: boolean } | null {
        const typeStr = SymbolFinderService.extractTypeInfo(token, tokens);

        // Check whether the next token on the declaration line is a reference (&TypeName)
        const lineTokens = tokens.filter(t => t.line === token.line);
        const idx = lineTokens.indexOf(token);
        const isReference = idx + 1 < lineTokens.length && lineTokens[idx + 1].type === TokenType.ReferenceVariable;

        if (!typeStr || typeStr === 'UNKNOWN') {
            // Bare local structure declaration, no `(TypeName)` argument: `Label CLASS ... END`,
            // same shape as `Label QUEUE/GROUP/FILE ... END`. The label doubles as both the type
            // and the single instance — use it as the navigable type name for all four alike.
            if (token.type === TokenType.Structure && token.label) {
                const structureKeyword = token.value.toUpperCase();
                return {
                    typeName: token.label,
                    isClass: structureKeyword === 'CLASS',
                    isReference
                };
            }
            if (token.type === TokenType.Label) {
                const structureToken = lineTokens.find(t =>
                    t.type === TokenType.Structure &&
                    t.start > token.start &&
                    ['CLASS', 'QUEUE', 'GROUP', 'FILE'].includes(t.value.toUpperCase())
                );
                if (structureToken) {
                    return {
                        typeName: token.value,
                        isClass: structureToken.value.toUpperCase() === 'CLASS',
                        isReference
                    };
                }
            }
            return null;
        }

        // CLASS(TypeName), QUEUE(TypeName), GROUP(TypeName), FILE(TypeName) — the type name
        // may be colon-qualified (GROUP(CFG:SomeType)), exactly as the LIKE(...) case below
        // already allows, and as extractClassName allows on the chained
        // path. Without ':' here the whole match fails and the declaration falls through to
        // the bare-keyword branch, which resolves a variable to ITS OWN name as its type.
        const structMatch = typeStr.match(/^(CLASS|QUEUE|GROUP|FILE)\(([\w:]+)\)$/i);
        if (structMatch) {
            return { typeName: structMatch[2], isClass: structMatch[1].toUpperCase() === 'CLASS', isReference };
        }

        // LIKE(TypeName) or LIKE(PREFIX:TypeName) — inherited type; treat as navigable structure
        const likeMatch = typeStr.match(/^LIKE\(([\w:]+)\)$/i);
        if (likeMatch) return { typeName: likeMatch[1], isClass: true, isReference };

        // Bare structure keywords — can't resolve members
        const bareStructures = new Set(['CLASS', 'QUEUE', 'GROUP', 'FILE', 'RECORD', 'WINDOW', 'VIEW', 'REPORT', 'LIKE', 'PROCEDURE']);
        if (bareStructures.has(typeStr.toUpperCase())) {
            // Local structure declaration without explicit type argument:
            //   problems QUEUE
            //   END
            // Use its own label as navigable structure name for chained lookups.
            if (token.type === TokenType.Structure && token.label) {
                const structureKeyword = typeStr.toUpperCase();
                return {
                    typeName: token.label,
                    isClass: structureKeyword === 'CLASS',
                    isReference
                };
            }
            if (token.type === TokenType.Label) {
                const structureToken = lineTokens.find(t =>
                    t.type === TokenType.Structure &&
                    t.start > token.start &&
                    ['CLASS', 'QUEUE', 'GROUP', 'FILE'].includes(t.value.toUpperCase())
                );
                if (structureToken) {
                    const structureKeyword = structureToken.value.toUpperCase();
                    return {
                        typeName: token.value,
                        isClass: structureKeyword === 'CLASS',
                        isReference
                    };
                }
            }
            return null;
        }

        // Plain user-defined type name (assumed to be a CLASS/INTERFACE for member access)
        return { typeName: typeStr, isClass: true, isReference };
    }

    /**
     * Resolves a filename via SolutionManager redirection when a solution is loaded,
     * falling back to a relative-path probe under `fromDir`. In no-solution mode
     * (#139 Gap A — substrate-symmetric to #113 C2 fix-sites), delegates to
     * `resolveFileInNoSolutionMode` so the 8 callers (MEMBER parent + INCLUDE
     * chain walks) reach libsrcPaths the same way FileDefinitionResolver /
     * ImplementationProvider / MethodHoverResolver already do via their
     * direct-fix-sites.
     */
    /**
     * The module's MEMBER token, following a first-statement INCLUDE shim — the shared walk in
     * MemberHeaderResolver, with this service's resolveFilePath for the shim (owner-project-first
     * redirection (#328), and the no-solution search when no solution is loaded).
     */
    private async resolveMemberHeaderToken(tokens: Token[], fromDir: string, fromFile?: string): Promise<Token | undefined> {
        return resolveMemberHeaderToken(tokens, fromFile ?? path.join(fromDir, '_'), {
            resolveInclude: (fileName, from) => this.resolveFilePath(fileName, path.dirname(from), from)
        });
    }

    /** See TokenHelper.normalizeMemberFilename — kept as a thin delegate for existing call sites. */
    private normalizeMemberFilename(name: string): string {
        return TokenHelper.normalizeMemberFilename(name);
    }

    /**
     * #890 — where `filename` resolves from `fromDir` / `fromFile`, remembered (found or not) until
     * the cross-file epoch bumps: every watched-file change does, a created or deleted file too, as
     * does a solution or redirection change (ResolutionEnvironment). A dotted-access resolve walks
     * INCLUDE chains through here once per receiver, so a Find All References over hundreds of
     * files asked the redirection and the disk the same question thousands of times.
     */
    private resolveFilePath(filename: string, fromDir: string, fromFile?: string): string | null {
        // Loading the solution assigns its projects without bumping the epoch, and an answer
        // worked out before it (no-solution mode) or for other projects must not outlive that.
        const epoch = getCrossFileEpoch();
        const generation = getProjectsGeneration();
        const hasSolution = !!SolutionManager.getInstance()?.solution;
        if (epoch !== fileResolveEpoch.epoch || generation !== fileResolveEpoch.generation ||
            hasSolution !== fileResolveEpoch.hasSolution) {
            fileResolveCache.clear();
            fileResolveEpoch = { epoch, generation, hasSolution };
        }
        const key = `${filename.toLowerCase()}|${fromDir.toLowerCase()}|${(fromFile ?? '').toLowerCase()}`;
        const known = fileResolveCache.get(key);
        if (known !== undefined) return known;
        const resolved = this.resolveFilePathUncached(filename, fromDir, fromFile);
        if (fileResolveCache.size >= FILE_RESOLVE_CACHE_MAX) fileResolveCache.clear();
        fileResolveCache.set(key, resolved);
        return resolved;
    }

    private resolveFilePathUncached(filename: string, fromDir: string, fromFile?: string): string | null {
        const sm = SolutionManager.getInstance();
        if (sm?.solution) {
            // #328: owner-project-first when the caller knows the from FILE
            // (a bare directory cannot identify the owning project).
            const viaRedirection = resolveViaProjectRedirection(filename, fromFile ?? null);
            if (viaRedirection) return viaRedirection;
            const relative = path.join(fromDir, filename);
            return fs.existsSync(relative) ? relative : null;
        }
        // No-solution mode: synthesize a sourceUri anchored under `fromDir` so
        // the resolver's Tier-0 localDir extraction (`path.dirname` of decoded
        // sourcePath) yields `fromDir` — preserving the prior relative-path
        // fallback semantics for siblings while gaining .red + libsrcPaths reach
        // for INCLUDEs that point at library-hosted files.
        //
        // `encodeURI` percent-encodes literal `%` (and other URI-reserved chars
        // that aren't path separators) so `findFileNoSolution.ts:71` can safely
        // `decodeURIComponent` the result. C2 fix-sites pass already-encoded
        // `currentDocument.uri` (vscode-uri normalises); our synthetic URI does
        // the equivalent normalisation explicitly so paths like `F:\50%Profit\`
        // don't throw `URIError: URI malformed`.
        const syntheticUri = `file:///${encodeURI(fromDir.replace(/\\/g, '/'))}/_member_locator_anchor_`;
        const resolved = resolveFileInNoSolutionMode(filename, syntheticUri);
        return resolved?.path ?? null;
    }

    /** Loads a TextDocument and its tokens, using CrossFileCache if available. */
    /** #552 — the loader, for the chained resolver's inline-structure lookup. */
    public loadDocumentForPath(filePath: string): Promise<{ doc: TextDocument; tokens: Token[] } | null> {
        return this.loadDocument(filePath);
    }

    /**
     * The fields of the GROUP / QUEUE / RECORD declared on `line` of `file` (a uri): a structure
     * reached through a chain (`SELF.Totals.`, an inline GROUP in a class body) or a typed root
     * (`Totals.`). The members of its type argument `base` come first, read from `document`'s
     * view of the solution at `atLine` (a TYPE may be declared in each procedure, #829), then its
     * own; its own win on a name both have. The fields of a structure nested inside it belong to
     * that structure, not to this one.
     */
    public async enumerateStructureFields(
        file: string,
        line: number,
        fromClass: string,
        document: TextDocument,
        base?: string,
        callerClass?: string,
        atLine?: number
    ): Promise<MemberEnumItem[]> {
        const own: MemberEnumItem[] = [];
        const filePath = decodeURIComponent(file.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const loaded = await this.loadDocument(filePath);
        if (loaded) {
            const structure = loaded.tokens.find(t =>
                t.line === line && t.type === TokenType.Structure && t.finishesAt !== undefined &&
                ['GROUP', 'QUEUE', 'RECORD'].includes(t.value.toUpperCase()));
            if (structure) {
                const kind = structure.value.toUpperCase() === 'QUEUE' ? 'QUEUE' : 'GROUP';
                own.push(...this.membersOfStructureToken(loaded.tokens, loaded.doc, structure, filePath, kind, fromClass));
            }
        }
        if (!base) return own;
        const ownNames = new Set(own.map(m => m.name.toUpperCase()));
        const inherited = await this.enumerateMembersInClass(base, document, callerClass, { atLine });
        return [...inherited.filter(m => !ownNames.has(m.name.toUpperCase())), ...own];
    }

    /**
     * #773 — the interfaces `className` and its ancestors name in IMPLEMENTS, as members:
     * `SELF.IFace` is the class's implementation of IFace, typed `INTERFACE`. Each points at the
     * class declaration that names it; the interface itself is not looked up here, because a
     * completion list asks this on every keystroke and only shows the name.
     */
    public async enumerateImplementedInterfaces(className: string, document: TextDocument): Promise<MemberEnumItem[]> {
        const items: MemberEnumItem[] = [];
        const seen = new Set<string>();
        for await (const { info } of ancestorChain(className, n => this.resolveClassDeclarationInfo(n, document))) {
            if (!info || info.structureType !== 'CLASS') break;
            const header = this.declarationHeader(info);
            for (const m of header.matchAll(/\bIMPLEMENTS\s*\(\s*([A-Za-z_][\w:]*)\s*\)/gi)) {
                const iface = m[1];
                if (seen.has(iface.toLowerCase())) continue;
                seen.add(iface.toLowerCase());
                items.push({
                    name: iface, kind: 'property', type: 'INTERFACE', access: 'public', fromClass: info.name,
                    signature: `IMPLEMENTS(${iface})`, line: info.line, file: info.filePath,
                });
            }
        }
        return items;
    }

    private async loadDocument(filePath: string): Promise<{ doc: TextDocument; tokens: Token[] } | null> {
        if (this.crossFileCache) {
            const cached = await this.crossFileCache.getOrLoadDocument(filePath);
            if (cached) return { doc: cached.document, tokens: cached.tokens };
        }
        // #890: a closed file's text, read once per change on disk. A dotted-access resolve
        // loads the same INCLUDE'd files for every receiver, so a Find All References over
        // hundreds of modules re-read and re-decoded each one hundreds of times.
        let mtimeMs: number;
        try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch { return null; }
        try {
            const key = filePath.toLowerCase();
            const known = loadedTextCache.get(key);
            const content = known && known.mtimeMs === mtimeMs ? known.content : await readSourceTextAsync(filePath);
            if (!known || known.mtimeMs !== mtimeMs) {
                if (known) loadedTextChars -= known.content.length;
                loadedTextCache.delete(key);
                loadedTextCache.set(key, { content, mtimeMs });
                loadedTextChars += content.length;
                while (loadedTextCache.size > LOADED_TEXT_CACHE_MAX || loadedTextChars > LOADED_TEXT_CACHE_MAX_CHARS) {
                    const oldest = loadedTextCache.keys().next().value;
                    if (oldest === undefined || oldest === key) break;
                    loadedTextChars -= loadedTextCache.get(oldest)!.content.length;
                    loadedTextCache.delete(oldest);
                }
            }
            const uri = `file:///${filePath.replace(/\\/g, '/')}`;
            // #937: a closed-file document. Its tokens are the editor's when the file is open
            // and the date-checked closed-file cache's otherwise; the file is not registered.
            const doc = this.tokenCache.closedFileDocument(uri, content);
            return { doc, tokens: this.tokenCache.getTokens(doc) };
        } catch {
            return null;
        }
    }

    private async ensureIndexBuilt(): Promise<void> {
        const sm = SolutionManager.getInstance();
        if (!sm?.solution) return;
        for (const project of sm.solution.projects) {
            await this.sdi.getOrBuildIndex(project.path);
        }
    }

    /**
     * Recursively collects members of className and all ancestor classes.
     * Returns a child-first deduped list: if a child and parent both define
     * a member with the same (case-insensitive) name, the child's version wins.
     */
    private async collectInheritedMembers(
        className: string,
        document: TextDocument,
        callerClass: string | undefined,
        visited: Set<string>,
        overloadAware: boolean = false,
        atLine?: number
    ): Promise<MemberEnumItem[]> {
        const key = className.toLowerCase();
        if (visited.has(key)) return [];
        visited.add(key);

        // 1. Find raw members of this class
        const ownMembers = await this.findAllMembersInClass(className, document, atLine);

        // 2. Determine access filter relative to the caller
        const accessAllowed = this.accessFilter(className, callerClass, document);
        const filtered = ownMembers.filter(m => accessAllowed.has(m.access));

        // 3. Determine the parent class (if any)
        let parentClassName: string | undefined;

        parentClassName = await this.resolveParentName(className, document) ?? undefined;   // #623

        if (!parentClassName) return filtered;

        // 4. Recurse into the parent
        const parentMembers = await this.collectInheritedMembers(
            parentClassName, document, callerClass, visited, overloadAware, atLine
        );

        // 5. Merge child-first: child members shadow parent members.
        //    - default: a child member hides ALL same-named parent members (a single
        //      completion/hover entry per name — the historical contract).
        //    - overloadAware: a child METHOD hides a parent method only when their
        //      prototypes match (same name + param shape). Inherited sibling overloads
        //      survive a single derived override — required for signature-help overload
        //      enumeration, e.g. a PWEE embed buffer that re-declares one inherited
        //      overload as `,DERIVED` must not collapse the other overloads.
        const childNames = new Set(filtered.map(m => m.name.toLowerCase()));
        const uniqueParent = overloadAware
            ? parentMembers.filter(pm => {
                if (pm.kind !== 'method') return !childNames.has(pm.name.toLowerCase());
                return !filtered.some(cm =>
                    cm.kind === 'method' &&
                    cm.name.toLowerCase() === pm.name.toLowerCase() &&
                    this.getOverloadResolver().signaturesMatch(cm.signature, pm.signature));
            })
            : parentMembers.filter(m => !childNames.has(m.name.toLowerCase()));

        return [...filtered, ...uniqueParent];
    }

    /**
     * Locates the raw (unfiltered) MemberEnumItem[] for a single class in:
     *   1. Current document (token-based, then disk fallback)
     *   2. INCLUDE chain reachable from the document
     *   3. ClassDefinitionIndexer
     */
    private async findAllMembersInClass(
        className: string,
        document: TextDocument,
        atLine?: number
    ): Promise<MemberEnumItem[]> {
        const docPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const tokens = this.tokenCache.getTokens(document);

        // 1. Current document — token-based first, disk fallback
        const tokenMembersClass = this.extractMembersFromTokens(tokens, document, className, docPath, 'CLASS', atLine);
        const tokenMembersGroup = this.extractMembersFromTokens(tokens, document, className, docPath, 'GROUP', atLine);
        const tokenMembersQueue = this.extractMembersFromTokens(tokens, document, className, docPath, 'QUEUE', atLine);
        const tokenMembers = tokenMembersClass.length > 0
            ? tokenMembersClass
            : tokenMembersGroup.length > 0
                ? tokenMembersGroup
                : tokenMembersQueue;
        if (tokenMembers.length > 0) return tokenMembers;
        // #831: declared here only where the line cannot see it (another procedure's local): the
        // buffer scan would read that declaration again, so the tiers past this document answer,
        // and only when none does is the document's first declaration kept, as before.
        if (atLine !== undefined && this.declaresStructure(tokens, className)) {
            const elsewhere = await this.findAllMembersBeyondDocument(className, document, docPath, tokens, true);
            if (elsewhere.length > 0) return elsewhere;
            const first = this.extractMembersFromTokens(tokens, document, className, docPath, 'CLASS');
            if (first.length > 0) return first;
            const firstGroup = this.extractMembersFromTokens(tokens, document, className, docPath, 'GROUP');
            return firstGroup.length > 0 ? firstGroup : this.extractMembersFromTokens(tokens, document, className, docPath, 'QUEUE');
        }
        // Scan the live buffer, not the file on disk: an unsaved edit is otherwise invisible
        // here, and re-reading a large open document three times per class (once per
        // structure type) on every enumeration is a measurable share of a validation pass.
        const docText = document.getText();
        const diskMembersClass = scanClassBodyForAllMembers(docPath, className, 'CLASS', docText);
        const diskMembersGroup = scanClassBodyForAllMembers(docPath, className, 'GROUP', docText);
        const diskMembersQueue = scanClassBodyForAllMembers(docPath, className, 'QUEUE', docText);
        const diskMembers = diskMembersClass.length > 0
            ? diskMembersClass
            : diskMembersGroup.length > 0
                ? diskMembersGroup
                : diskMembersQueue;
        if (diskMembers.length > 0) return diskMembers;
        return this.findAllMembersBeyondDocument(className, document, docPath, tokens);
    }

    /**
     * The tiers of findAllMembersInClass past the asking document itself: the declaration index,
     * the INCLUDE chain, then the index's ambiguous entries. With `skipOwn`, an index entry for the
     * asking document is left out (#831: its declarations are the ones the line cannot see).
     */
    private async findAllMembersBeyondDocument(
        className: string,
        document: TextDocument,
        docPath: string,
        tokens: Token[],
        skipOwn = false
    ): Promise<MemberEnumItem[]> {
        // 2. SDI, when it UNAMBIGUOUSLY names the declaring file (#310). The include-chain
        // walk below loads + tokenizes every reachable INC until the class turns up —
        // ~1.2s per cold ancestor on a real solution (8.5s for one generated module's 7
        // receiver hierarchies), while the mtime-persisted index answers in one lookup.
        // Several declaring files with DIFFERENT names (e.g. generated `ThisWindow` in every
        // module, though those are normally caught by the current-document tier above)
        // keep the scoped chain walk so the closest declaration wins; several copies of the
        // same filename are resolved in redirection order — see the branch below.
        await this.ensureIndexBuilt();
        const indexed = this.sdi.findFor(className, docPath) // #571
            .filter(d => !skipOwn || d.filePath.toLowerCase() !== docPath.toLowerCase());
        // #732: with several declaring files, the ones the document can reach (itself, or its
        // PROGRAM) are the ones the compiler sees - as resolveSdiDeclaration ranks them for hover
        // and F12 (#728). A stray copy of an include that nothing compiles drops out; with nothing
        // known to be visible, every declaration stays a candidate as before.
        const visible = indexed.length > 1
            ? indexed.filter(d => FileRelationshipGraph.getInstance().isDeclarationVisibleFrom(d.filePath, docPath))
            : [];
        const infos = visible.length > 0 ? visible : indexed;
        const distinctFiles = new Set(infos.map(d => d.filePath.toLowerCase()));
        if (distinctFiles.size === 1) {
            const fromSdi = await this.enumerateMembersFromSdiInfo(infos, className);
            if (fromSdi.length > 0) {
                this.trace(`findAllMembersInClass "${className}" via SDI tier: ${infos[0].filePath}`);
                return fromSdi;
            }
        } else if (distinctFiles.size > 1) {
            // Copies of the SAME filename in different search paths are not a real ambiguity.
            // The compiler binds to whichever search path the redirection file lists first,
            // and the index already holds the declarations in that order — buildIndex scans
            // `extractSearchPaths(...)` in .red order. So the first entry IS the compiler's
            // pick, and falling through to the chain walk only spends seconds rediscovering
            // it (measured ~2.1s and ~3.0s for the two levels of one derived class, enough to
            // exhaust a host's completion timeout by itself and leave the list empty).
            // A project that keeps its own copy of a shared header hits this for EVERY class
            // it declares — the same "duplicates are the norm" case resolveSdiDeclaration
            // already chose to resolve rather than bail on.
            // DIFFERENT filenames still take the walk: that is the generated-`ThisWindow`-
            // per-module shape the #310 guard protects, where include-chain PROXIMITY picks
            // the right declaration and redirection order says nothing useful.
            const distinctNames = new Set(infos.map(d => path.basename(d.filePath).toLowerCase()));
            if (distinctNames.size === 1) {
                // Pass ONLY the first entry: enumerateMembersFromSdiInfo prefers a non-TYPE
                // declaration, which would otherwise reorder the very precedence being relied
                // on here (every declaration in a DLL-mode codebase carries TYPE).
                const fromRedirectionOrder = await this.enumerateMembersFromSdiInfo([infos[0]], className);
                if (fromRedirectionOrder.length > 0) {
                    this.trace(`findAllMembersInClass "${className}" via SDI tier (redirection order, ${distinctFiles.size} copies): ${infos[0].filePath}`);
                    return fromRedirectionOrder;
                }
            }
            // #310 follow-up: the ambiguity guard punts to the (expensive) chain walk —
            // make that decision visible so real traces show WHICH classes bounce.
            this.trace(`findAllMembersInClass "${className}" SDI ambiguous (${distinctFiles.size} files: ${[...distinctFiles].join('; ')}) — falling to chain walk`);
        }

        // 3. INCLUDE chain (scoped resolution — also the ambiguity tie-breaker)
        const fromInclude = await this.findAllMembersInIncludeChain(
            className, tokens, path.dirname(docPath), new Set([docPath.toLowerCase()]), docPath
        );
        if (fromInclude.length > 0) {
            this.trace(`findAllMembersInClass "${className}" via include-chain walk: ${fromInclude[0].file}`);
            return fromInclude;
        }

        // 4. SDI last-resort: ambiguous entries where the chain walk found nothing —
        // pre-#310 behavior (first non-TYPE entry wins).
        if (infos.length > 0) {
            this.trace(`findAllMembersInClass "${className}" via SDI last-resort (ambiguous, chain missed)`);
            return this.enumerateMembersFromSdiInfo(infos, className);
        }

        return [];
    }

    /** Enumerates members from an SDI hit's declaring file (token-based, disk fallback). */
    private async enumerateMembersFromSdiInfo(
        infos: StructureDeclarationInfo[],
        className: string
    ): Promise<MemberEnumItem[]> {
        const info = infos.find(d => !d.isType) || infos[0];
        const indexedData = await this.loadDocument(info.filePath);
        if (indexedData) {
            const indexedMembers = this.extractMembersFromTokens(indexedData.tokens, indexedData.doc, className, info.filePath, info.structureType as 'CLASS' | 'GROUP' | 'QUEUE' | 'FILE' | undefined);
            if (indexedMembers.length > 0) return indexedMembers;
        }
        return scanClassBodyForAllMembers(info.filePath, className, info.structureType as 'CLASS' | 'GROUP' | 'QUEUE' | undefined);
    }

    /** Walks the INCLUDE chain searching for className and enumerating its members. */
    private async findAllMembersInIncludeChain(
        className: string,
        tokens: Token[],
        fromDir: string,
        visited: Set<string>,
        fromFile?: string // #571 — the requesting file: INCLUDEs resolve through its project's redirection
    ): Promise<MemberEnumItem[]> {
        const includeTokens = tokens.filter(t => t.value?.toUpperCase() === 'INCLUDE' && t.referencedFile);
        for (const inc of includeTokens) {
            const resolvedPath = this.resolveFilePath(inc.referencedFile!, fromDir, fromFile);
            if (!resolvedPath || visited.has(resolvedPath.toLowerCase())) continue;
            visited.add(resolvedPath.toLowerCase());

            // 🚀 Load once — use tokens for member extraction, then recurse into nested INCLUDEs
            const data = await this.loadDocument(resolvedPath);
            if (data) {
                const membersClass = this.extractMembersFromTokens(data.tokens, data.doc, className, resolvedPath, 'CLASS');
                const membersGroup = this.extractMembersFromTokens(data.tokens, data.doc, className, resolvedPath, 'GROUP');
                const membersQueue = this.extractMembersFromTokens(data.tokens, data.doc, className, resolvedPath, 'QUEUE');
                const members = membersClass.length > 0
                    ? membersClass
                    : membersGroup.length > 0
                        ? membersGroup
                        : membersQueue;
                if (members.length > 0) return members;
                // Fallback to a line scan if token-based found nothing. Scan the text that was
                // just loaded and tokenized rather than reading the file again: the walk visits
                // every reachable include for every class it cannot place, so three
                // readFileSync calls per visited file dominated the cost of a whole pass.
                const loadedText = data.doc.getText();
                const diskMembersClass = scanClassBodyForAllMembers(resolvedPath, className, 'CLASS', loadedText);
                const diskMembersGroup = scanClassBodyForAllMembers(resolvedPath, className, 'GROUP', loadedText);
                const diskMembersQueue = scanClassBodyForAllMembers(resolvedPath, className, 'QUEUE', loadedText);
                const diskMembers = diskMembersClass.length > 0
                    ? diskMembersClass
                    : diskMembersGroup.length > 0
                        ? diskMembersGroup
                        : diskMembersQueue;
                if (diskMembers.length > 0) return diskMembers;

                const nested = await this.findAllMembersInIncludeChain(
                    className, data.tokens, path.dirname(resolvedPath), visited, fromFile
                );
                if (nested.length > 0) return nested;
            }
        }
        return [];
    }

    /**
     * Finds the ClassDefinitionInfo for a class by scanning the current document
     * and its include chain (before falling back to the indexer).
     * Returns the info only if found and has a parentClass field worth following.
     */
    /**
     * #623 — the parent of `className`, in two tiers: the open document's own text first (it may
     * hold unsaved edits), then the declaration index, which covers a class declared in an .inc.
     *
     * Public because CompletionProvider needs exactly this and had only the first tier, so
     * `PARENT.` offered nothing whenever the class lived in an .inc. One implementation, so the
     * two cannot drift again.
     */
    public async resolveParentName(className: string, document: TextDocument, atLine?: number): Promise<string | null> {
        // #628 — a module may declare the same local class label in several procedures (every
        // generated procedure has its own ThisWindow), so "the parent of ThisWindow" depends on
        // where the cursor is. Without a line this reads the FIRST matching declaration in the
        // document, which is the first procedure's. #608 settled that for hover and Go to
        // Definition; a caller that knows the line gets the same answer here.
        if (atLine !== undefined) {
            const label = nearestClassLabel(this.tokenCache.getTokens(document), className, atLine);
            if (label) {
                const declLine = document.getText().split(/\r?\n/)[label.line];
                const parent = declLine ? extractParentName(declLine) : null;
                if (parent) return parent;
            }
        }

        const inOpenDocument = await this.findClassInfoInDoc(className, document);
        if (inOpenDocument?.parentClass) return inOpenDocument.parentClass;

        await this.ensureIndexBuilt();
        const indexed = this.sdi.findFor(className, document.uri); // #571
        if (indexed.length === 0) return null;
        return (indexed.find(d => !d.isType) || indexed[0]).parentName ?? null;
    }

    /**
     * #648 (#609 phase 3) — the class `PARENT` stands for at `atLine`: the parent of the class
     * whose method encloses the line, named the way `SELF`'s class is (#622) and the way
     * `PARENT.` completion names its parent (#628, line-aware). Plus the parent's MODULE file
     * from the declaration index, a hint for the body search.
     *
     * Replaces ClassMemberResolver.getParentClassInfo, the separate copy hover, Go to Definition,
     * Go to Implementation and the chain resolver each asked. The member lookup that follows
     * belongs to findMemberInClass, which carries #611's overload rule; ClassMemberResolver's
     * findParentClassMemberInfo did not, so `PARENT.Init()` with no arguments named a parent's
     * `Init(LONG)` instead of the inherited `Init()` the call runs.
     */
    public async resolveParentClassAt(
        document: TextDocument,
        atLine: number
    ): Promise<{ className: string; parentClassName: string; moduleFile?: string } | null> {
        const className = resolveEnclosingClassName(document, atLine, this.tokenCache.getStructure(document));
        if (!className) return null;
        const parentClassName = await this.resolveParentName(className, document, atLine);
        if (!parentClassName) return null;

        return { className, parentClassName, moduleFile: await this.moduleFileOf(parentClassName, document) };
    }

    /**
     * The file a class's MODULE('...') attribute names, from the declaration index (#571: the
     * copy the document's project binds to) - the body search's best hint, which also yields the
     * file's real spelling. Undefined when the class has no MODULE attribute or is not indexed.
     */
    public async moduleFileOf(className: string, document: TextDocument): Promise<string | undefined> {
        await this.ensureIndexBuilt();
        const infos = this.sdi.findFor(className, document.uri);
        if (infos.length === 0) return undefined;
        const info = infos.find(d => !d.isType) || infos[0];
        return info.lineContent.match(/MODULE\s*\(\s*['"](.+?)['"]\s*\)/i)?.[1];
    }

    /**
     * #651 / #652 — the class a receiver word names at `line`, read the way every dotted access
     * reads it: `SELF` is the enclosing method's class (#622), `PARENT` that class's parent
     * (#648), any other name a CLASS or a variable of a CLASS type (#611 - a local CLASS is
     * itself, not its parent). `atLine` is the line to hand the member lookup: SELF and an
     * explicit local CLASS may be a label the module declares in several procedures (#650);
     * PARENT's class is not. Null when the word names no class.
     */
    public async resolveReceiverAt(
        receiver: string,
        document: TextDocument,
        line: number
    ): Promise<{ kind: 'self' | 'parent' | 'object'; className: string; atLine?: number } | null> {
        if (!/^[A-Za-z_][\w:]*$/.test(receiver)) return null;
        if (/^self$/i.test(receiver)) {
            const className = resolveEnclosingClassName(document, line, this.tokenCache.getStructure(document));
            return className ? { kind: 'self', className, atLine: line } : null;
        }
        if (/^parent$/i.test(receiver)) {
            const parent = await this.resolveParentClassAt(document, line);
            return parent ? { kind: 'parent', className: parent.parentClassName } : null;
        }
        const cls = await this.resolveReceiverClass(receiver, this.tokenCache.getTokens(document), document, line);
        return cls ? { kind: 'object', className: cls.className, atLine: line } : null;
    }

    private async findClassInfoInDoc(
        className: string,
        document: TextDocument
    ): Promise<{ parentClass?: string } | null> {
        // #623: shared with CompletionProvider.resolveParentOf, which was the same function
        // written out twice. Both read `\w` for the parent name, so a colon-bearing label such as
        // `MyOwn:Base` matched nothing, and neither escaped the class name before interpolating it.
        const parentClass = findParentInText(className, document.getText());
        return parentClass ? { parentClass } : null;
    }

    /**
     * Returns the set of access levels visible to callerClass when accessing className.
     * - same class    → public + protected + private
     * - subclass      → public + protected
     * - external      → public only
     */
    private accessFilter(
        className: string,
        callerClass: string | undefined,
        document?: TextDocument
    ): Set<'public' | 'protected' | 'private'> {
        if (!callerClass) return new Set(['public']);
        if (callerClass.toLowerCase() === className.toLowerCase()) {
            return new Set(['public', 'protected', 'private']);
        }
        // #624 — scope every hop to the asking file's project (#571), as the other five
        // ascents do. An unscoped find() answers with whichever project index was built
        // first, so in a solution where two projects declare the same class name the
        // subclass test was decided against the other project's class and inherited
        // PROTECTED members were dropped.
        return isAncestorOf(className, callerClass, name => this.sdi.findFor(name, document?.uri))
            ? new Set(['public', 'protected'])
            : new Set(['public']);
    }
}
