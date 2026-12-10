/**
 * #625 (#609 phase 3 step C) — the shared member-scanning layer.
 *
 * These primitives were declared inside ClassMemberResolver.ts, so MemberLocatorService —
 * the implementation that survives step C — imported its core scan, its types and its
 * overload selection from the file named after the class being retired. Every consumer moved
 * off ClassMemberResolver still had to import from it. They live here instead; the
 * implementations are unchanged.
 *
 * Nothing in here knows about a document, a solution or an index: give it a file path (or the
 * text of one) and a structure name and it reads the body. Anything needing more than that
 * belongs in MemberLocatorService.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ClarionPatterns } from './ClarionPatterns';
import { ProcedureUtils } from './ProcedureUtils';
import { pathToCanonicalUri } from './UriUtils';
import { ClarionTokenizer } from '../ClarionTokenizer';
import { readSourceText } from './SourceText'; // #879
import { TokenCache } from '../TokenCache';
import { DeclaredValueParser } from '../tokenizer/DeclaredValueParser';

/**
 * A member's declaration with its `|` continuation lines joined in (the `|` dropped), so a
 * prototype such as `Init PROCEDURE(REAL pBasis, |` / `STRING pState),DERIVED` is read whole:
 * from its first line alone the parameter list never closes and `REAL` reads as the return
 * type (found with #778).
 */
export function withContinuations(lines: string[], k: number): string {
    if (!ClarionTokenizer.endsWithContinuation(lines[k])) return lines[k];
    const parts: string[] = [];
    let l = k;
    for (; l < lines.length && ClarionTokenizer.endsWithContinuation(lines[l]); l++) {
        // endsWithContinuation: the last character before any comment (outside strings) is the `|`
        let inString = false;
        let end = lines[l].length;
        for (let i = 0; i < lines[l].length; i++) {
            const ch = lines[l][i];
            if (ch === "'") inString = !inString;
            else if (ch === '!' && !inString) { end = i; break; }
        }
        parts.push(lines[l].substring(0, end).trimEnd().slice(0, -1).trim());
    }
    if (l < lines.length) parts.push(lines[l].trim());
    return parts.join(' ');
}

/**
 * #853 — a statement read whole from line `k`: withContinuations, and '' for a line past the
 * end. What the signature readers compare (MAP checks, the RETURN check, overload selection,
 * the member locator's parameter counts), so a declaration continued with `|` reads the same
 * as one written on a single line.
 */
export function logicalLine(lines: string[], k: number): string {
    return lines[k] === undefined ? '' : withContinuations(lines, k);
}

/**
 * #948 — logicalLine for one line of a document, read by range: the document's text is not
 * split, and the lines after it are read only when it is continued with `|`.
 */
export function logicalLineOf(doc: { getText(range: { start: { line: number; character: number }; end: { line: number; character: number } }): string; lineCount: number }, line: number): string {
    const read = (l: number) => doc.getText({ start: { line: l, character: 0 }, end: { line: l, character: Number.MAX_SAFE_INTEGER } }).replace(/\r?\n$/, '');
    const lines = [read(line)];
    for (let l = line + 1; l < doc.lineCount && ClarionTokenizer.endsWithContinuation(lines[lines.length - 1]); l++) lines.push(read(l));
    return lines.length === 1 ? lines[0] : withContinuations(lines, 0);
}

/**
 * How one line of a CLASS body moves the nesting of its member structures. `code` is the line's
 * code part, trimmed (TokenCache.codePart, so a `!` in a string hides no END):
 * - 'open': a GROUP, QUEUE or RECORD member that opens a structure; its own END does not close
 *   the class.
 * - 'close': an END or a lone `.`, closing the innermost open structure (or the class).
 * - 'other': anything else. That includes a structure ended on its own line (`Pt GROUP(T) END`,
 *   or with a `.`), and a prototype: a member whose next word after its label is PROCEDURE or
 *   FUNCTION, even one named Queue, Group or Record (#993).
 * A label may carry a prefix (`Pre:G GROUP`). Shared by the class-body scans of
 * MethodOverloadResolver and Find All References (#994).
 */
export function classBodyNesting(code: string): 'open' | 'close' | 'other' {
    if (/^(END|\.)$/i.test(code)) return 'close';
    if (/^[\w:]+\s+(?:PROCEDURE|FUNCTION)\b/i.test(code)) return 'other';
    if (!/^([\w:]+\s+)?(GROUP|QUEUE|RECORD)\b/i.test(code)) return 'other';
    // Checked apart from the opener match, so attributes between the type argument and the
    // terminator cannot swallow it; `.` closes any structure as END does.
    return /(\bEND|\.)$/i.test(code) ? 'other' : 'open';
}

/**
 * A declaration without its comment: cut at the first `!` outside a string, the string text
 * kept, so the type text read from `Bang STRING(5),NAME('a!b'),PRIVATE` is all of
 * `STRING(5),NAME('a!b'),PRIVATE`. Trailing whitespace, a '\r' included, is dropped.
 */
export function stripDeclarationComment(declaration: string): string {
    return DeclaredValueParser.stripTrailingComment(declaration).trimEnd();
}

/**
 * The kind of structure a member was found in. Carried on MemberInfo so a
 * consumer can describe the member accurately: a QUEUE/GROUP member is a field,
 * not a "Class Property". Optional because not every producer of a MemberInfo
 * knows the kind, and consumers keep their previous CLASS/INTERFACE assumption
 * when it is absent.
 */
export type MemberOwnerKind = 'CLASS' | 'GROUP' | 'QUEUE' | 'INTERFACE';

export type MemberInfo = { type: string; className: string; line: number; file: string; signature?: string; isInterface?: boolean; structureType?: MemberOwnerKind;
    /** #611: no overload here takes the call's argument count - the pick was only the closest. */
    arityMismatch?: boolean };

/** Access level for a class member. */
export type MemberAccess = 'public' | 'protected' | 'private';

/** A single class member returned by the enumeration API. */
export interface MemberEnumItem {
    name: string;
    kind: 'method' | 'property';
    signature: string;       // full declaration line (trimmed)
    type: string;            // return type (methods) or data type (properties)
    access: MemberAccess;
    fromClass: string;       // class that declared this member (for inherited items)
    line: number;            // 0-based line in the file
    file: string;            // absolute file path
}

/**
 * The attributes of a member or prototype declaration: the parts after its type, split at the
 * commas outside parentheses, trimmed, as written but with string contents blanked. The first part, skipped, is the type with
 * its parameter list (and the label, when the declaration has one), so a member or parameter
 * named Private is no attribute. String contents are blanked and the comment dropped first, so
 * neither `NAME('x|private')` nor `! PRIVATE` names one, and a `!` inside a string starts no
 * comment. Pass a declaration continued with `|` joined (withContinuations).
 *
 * The one reader behind completion's access filter, the hover header and the MAP PRIVATE
 * check, so they agree on what a declaration says.
 */
export function readMemberAttributes(declaration: string): string[] {
    // A line split on '\n' keeps its '\r', and codePart's comment strip (`!.*$`) stops at it.
    const code = TokenCache.codePart(declaration.replace(/[\r\n]+$/, ''));
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i <= code.length; i++) {
        const ch = code[i];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (i === code.length || (ch === ',' && depth === 0)) {
            parts.push(code.substring(start, i).trim());
            start = i + 1;
        }
    }
    return parts.slice(1);
}

/** A declaration's access level: PRIVATE or PROTECTED among its attributes, else public. */
export function detectMemberAccess(declaration: string): MemberAccess {
    return accessFromAttributes(readMemberAttributes(declaration));
}

/** The access level an attribute list (from readMemberAttributes) gives. */
export function accessFromAttributes(attributes: string[]): MemberAccess {
    const upper = attributes.map(a => a.toUpperCase());
    if (upper.includes('PRIVATE')) return 'private';
    if (upper.includes('PROTECTED')) return 'protected';
    return 'public';
}

/**
 * Scans the body of a named CLASS/QUEUE/GROUP in a file and returns ALL members.
 * Handles nested GROUP/QUEUE/RECORD blocks so their END keywords do not
 * prematurely terminate the scan.
 *
 * @param filePath      Absolute path to the file to scan
 * @param className     Name of the structure to find (e.g. "ThisWindow")
 * @param structureType Structure keyword to match — CLASS | QUEUE | GROUP (default CLASS)
 * @returns Array of MemberEnumItem, or empty array if class not found
 */
export function scanClassBodyForAllMembers(
    filePath: string,
    className: string,
    structureType: 'CLASS' | 'QUEUE' | 'GROUP' | 'INTERFACE' = 'CLASS',
    contentOverride?: string
): MemberEnumItem[] {
    const results: MemberEnumItem[] = [];
    try {
        const content = contentOverride ?? readSourceText(filePath);
        const lines = content.split(/\r?\n/);
        const headerPattern = new RegExp(`^${className}\\s+(CLASS|QUEUE|GROUP|INTERFACE)`, 'i');

        for (let j = 0; j < lines.length; j++) {
            if (!headerPattern.test(lines[j])) continue;

            let nestDepth = 0;

            for (let k = j + 1; k < lines.length; k++) {
                const raw = lines[k];
                // Strings blanked: a `!` in one starts no comment, so it cannot hide an END
                const stripped = TokenCache.codePart(raw).trim();

                if (/^(GROUP|QUEUE|RECORD)\b/i.test(stripped) ||
                    /^\w+\s+(GROUP|QUEUE|RECORD)\b/i.test(stripped)) {
                    // Self-closing single-line form (e.g. "Foo GROUP(Type),DIM(2) END" or the
                    // period form "...,DIM(2).") is a net no-op. Checking end-of-line independently
                    // of the opening match — rather than one regex trying to capture attributes and
                    // terminator together — avoids the attrs-swallow-terminator failure mode; "."
                    // is fully interchangeable with END for closing any Clarion structure.
                    if (!/(\bEND|\.)\s*$/i.test(stripped)) {
                        nestDepth++;
                    }
                    continue;
                }
                if (/^(END|\.)\s*$/i.test(stripped)) {
                    if (nestDepth > 0) { nestDepth--; continue; }
                    break;
                }
                if (nestDepth > 0) continue;
                if (!stripped || /^(INCLUDE|MODULE|SECTION)\b/i.test(stripped)) continue;

                // A member line: Label <whitespace> Type...
                const memberMatch = raw.match(/^(\w+)\s+(.+?)(\s*!.*)?$/);
                if (!memberMatch) continue;

                const name = memberMatch[1];
                const declaration = withContinuations(lines, k);
                const declMatch = stripDeclarationComment(declaration).match(/^(\w+)\s+(.*)$/);
                const typeStr = declMatch?.[2] ?? '';
                const access = detectMemberAccess(declaration);
                // #247: PROCEDURE ≡ FUNCTION — both declare methods.
                const kind: 'method' | 'property' = ProcedureUtils.startsWithProcedureKeyword(typeStr) ? 'method' : 'property';

                results.push({
                    name,
                    kind,
                    signature: raw.trim(),
                    type: typeStr,
                    access,
                    fromClass: className,
                    line: k,
                    file: filePath
                });
            }
            // Only scan the first matching class definition
            break;
        }
    } catch {
        // Caller handles logging
    }
    return results;
}

/**
 * Scans the body of a named CLASS/QUEUE/GROUP in a file for a specific member.
 * Handles nested GROUP/QUEUE/RECORD blocks (nestDepth tracking) so their END
 * keywords do not prematurely terminate the scan of the parent structure.
 *
 * This is the canonical implementation shared by ClassMemberResolver and
 * MemberLocatorService — keep both in sync if the algorithm changes.
 *
 * @param filePath   Absolute path to the file to scan
 * @param className  Name of the structure to find (e.g. "UltimateDebug")
 * @param memberName Name of the member to find inside the structure
 * @param paramCount Optional call-site parameter count for overload selection
 * @param structureType  Structure keyword to match — CLASS | QUEUE | GROUP (default CLASS)
 * @param countParamsInDecl  Callback that counts parameters in a declaration line
 * @param selectBestOverload Callback that picks the best candidate by paramCount
 * @returns MemberInfo with the file URI, or null if not found
 */
export function scanClassBodyForMember(
    filePath: string,
    className: string,
    memberName: string,
    paramCount: number | undefined,
    structureType: 'CLASS' | 'QUEUE' | 'GROUP' | 'INTERFACE' = 'CLASS',
    countParamsInDecl: (line: string) => number,
    selectBestOverload: (candidates: { type: string; line: number; paramCount: number; signature?: string }[], paramCount: number | undefined) => { type: string; line: number; paramCount: number; signature?: string } | null,
    contentOverride?: string
): MemberInfo | null {
    try {
        const content = contentOverride ?? readSourceText(filePath);
        const lines = content.split(/\r?\n/);
        const headerPattern = new RegExp(`^${className}\\s+(CLASS|QUEUE|GROUP|INTERFACE)`, 'i');

        for (let j = 0; j < lines.length; j++) {
            const headerMatch = lines[j].match(headerPattern);
            if (!headerMatch) continue;
            // The keyword on the declaration itself, not the caller's hint: the
            // header pattern accepts all four kinds, so a caller passing the
            // default 'CLASS' can still land on a QUEUE/GROUP body.
            const ownerKind = headerMatch[1].toUpperCase() as MemberOwnerKind;

            const candidates: { type: string; line: number; paramCount: number; signature?: string }[] = [];
            let nestDepth = 0;

            for (let k = j + 1; k < lines.length; k++) {
                const memberLine = lines[k];
                const stripped = TokenCache.codePart(memberLine).trim(); // a `!` in a string hides no END

                if (/^(GROUP|QUEUE|RECORD)\b/i.test(stripped) ||
                    /^\w+\s+(GROUP|QUEUE|RECORD)\b/i.test(stripped)) {
                    // Self-closing single-line form is a net no-op (see scanClassBodyForAllMembers
                    // for the full rationale — same attrs-swallow-terminator hazard, same fix).
                    if (!/(\bEND|\.)\s*$/i.test(stripped)) {
                        nestDepth++;
                    }
                } else if (/^(END|\.)\s*$/i.test(stripped)) {
                    if (nestDepth > 0) { nestDepth--; continue; }
                    break;
                }

                if (nestDepth > 0) continue;

                const memberMatch = memberLine.match(new RegExp(`^\\s*(${memberName})\\s+`, 'i'));
                if (memberMatch) {
                    const decl = withContinuations(lines, k); // a prototype continued with `|` (#778)
                    const afterMember = decl.replace(/^\s*\w+\s+/, '').trim();
                    const type = stripDeclarationComment(afterMember).trim() || 'Unknown';
                    let declParamCount = 0;
                    if (ProcedureUtils.startsWithProcedureKeyword(type)) { // #247: PROCEDURE ≡ FUNCTION
                        declParamCount = countParamsInDecl(decl);
                    }
                    candidates.push({ type, line: k, paramCount: declParamCount, signature: memberLine.trim() });
                }
            }

            const bestMatch = selectBestOverload(candidates, paramCount);
            if (bestMatch) {
                const fileUri = pathToCanonicalUri(filePath); // #251
                return { type: bestMatch.type, className, line: bestMatch.line, file: fileUri, signature: bestMatch.signature, structureType: ownerKind,
                    arityMismatch: !overloadAcceptsArgs(bestMatch, paramCount) };
            }
        }
    } catch (error) {
        // Caller handles logging
    }
    return null;
}

export type OverloadCandidate = { type: string; line: number; paramCount: number; signature?: string };

/**
 * Picks the best overload candidate given the call-site parameter count.
 * Exported so MemberLocatorService can share the same selection logic.
 */
/**
 * #611: whether a call with `paramCount` arguments can bind to this overload - an exact count,
 * or one that leaves only defaulted/omittable parameters out. Undefined (no call) always fits.
 */
export function overloadAcceptsArgs(c: OverloadCandidate, paramCount: number | undefined): boolean {
    if (paramCount === undefined || c.paramCount === paramCount) return true;
    const defaults = ClarionPatterns.countDefaultParams(c.signature ?? '');
    return paramCount >= c.paramCount - defaults && paramCount <= c.paramCount;
}

export function selectBestMemberOverload(
    candidates: OverloadCandidate[],
    paramCount: number | undefined
): OverloadCandidate | null {
    if (candidates.length === 0) return null;
    if (paramCount === undefined) return candidates[0];

    const exact = candidates.find(c => c.paramCount === paramCount);
    if (exact) return exact;

    const compatible = candidates
        .filter(c => {
            const defaults = ClarionPatterns.countDefaultParams(c.signature ?? '');
            return paramCount >= (c.paramCount - defaults) && paramCount <= c.paramCount;
        })
        .sort((a, b) => (a.paramCount - paramCount) - (b.paramCount - paramCount));
    if (compatible.length > 0) return compatible[0];

    return candidates.reduce((best, curr) => {
        const bd = Math.abs(best.paramCount - paramCount);
        const cd = Math.abs(curr.paramCount - paramCount);
        if (cd === bd) return curr.paramCount > best.paramCount ? curr : best;
        return cd < bd ? curr : best;
    });
}

/**
 * Counts the parameters in a method declaration line.
 *
 * #625 — there were two of these, one on ClassMemberResolver and one on
 * MemberLocatorService, injected into the same `scanClassBodyForMember` as its
 * `countParamsInDecl` callback. They were the same algorithm written twice (same #247
 * regex, same depth-aware comma count); checked differentially over 220,016 inputs with
 * no disagreement before being collapsed into this one.
 */
export function countParametersInDeclaration(line: string): number {
    const match = line.match(/(?:PROCEDURE|FUNCTION)\s*\(([^)]*)\)/i); // #247
    if (!match) return 0;

    const paramList = match[1].trim();
    if (paramList === '') return 0;

    let depth = 0;
    let commaCount = 0;
    for (const char of paramList) {
        if (char === '(') depth++;
        else if (char === ')') depth--;
        else if (char === ',' && depth === 0) commaCount++;
    }
    return commaCount + 1;
}

/**
 * Counts the arguments of the call to `methodName` on `line`: commas at parenthesis depth 0.
 * #637: moved verbatim from ClassMemberResolver.countParametersInCall.
 */
export function countParametersInCall(line: string, methodName: string): number {
    // #249: anchor by WORD BOUNDARY — a bare substring indexOf locked onto a longer
    // identifier containing the name (resolving `SetValue` on a line with
    // `SetValueEx(1,2)` counted SetValueEx's args). Prefer a direct call shape
    // `name(`; fall back to a standalone `name` followed later by '(' (covers
    // declaration lines like `SetValue PROCEDURE(STRING)`, whose param count the
    // decl-cursor anchor relies on).
    const escaped = methodName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const callMatch = new RegExp(`\\b${escaped}\\s*\\(`, 'i').exec(line);
    let paramList: string;
    if (callMatch) {
        paramList = line.substring(callMatch.index + callMatch[0].length);
    } else {
        const wordMatch = new RegExp(`\\b${escaped}\\b`, 'i').exec(line);
        if (!wordMatch) return 0;
        const afterMethod = line.substring(wordMatch.index + methodName.length);
        const parenIndex = afterMethod.indexOf('(');
        if (parenIndex === -1) return 0;
        paramList = afterMethod.substring(parenIndex + 1);
    }

    let depth = 0;
    let commaCount = 0;
    let hasContent = false;

    for (let i = 0; i < paramList.length; i++) {
        const char = paramList[i];

        if (char === '(') {
            depth++;
        } else if (char === ')') {
            if (depth === 0) {
                // End of parameter list
                return hasContent ? commaCount + 1 : 0;
            }
            depth--;
        } else if (char === ',' && depth === 0) {
            commaCount++;
        } else if (char.trim() !== '' && depth === 0) {
            hasContent = true;
        }
    }

    return hasContent ? commaCount + 1 : 0;
}

/**
 * Returns the raw text of a specific line from a file given its URI and line number.
 * Used to retrieve the declaration signature for overload resolution.
 * #637: moved verbatim from ClassMemberResolver.getDeclarationLineText. It reads the file from
 * disk, so a declaration edited since the last save reads stale here (compare #640).
 */
export function getDeclarationLineText(fileUri: string, line: number): string | null {
    try {
        let filePath = fileUri;
        if (filePath.startsWith('file:///')) {
            filePath = decodeURIComponent(filePath.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        }
        const content = readSourceText(filePath);
        const lines = content.split(/\r?\n/);
        return lines[line] ?? null;
    } catch {
        return null;
    }
}

/**
 * #992 — true when a method prototype carries VIRTUAL or DERIVED. A same-signature method of a
 * derived class then overrides it, and must itself be VIRTUAL or DERIVED (the compiler refuses
 * the class otherwise). The trailing `!` comment is not read.
 */
export function isVirtualPrototype(line: string): boolean {
    return /,\s*(VIRTUAL|DERIVED)\b/i.test(line.replace(/!.*$/, ''));
}
