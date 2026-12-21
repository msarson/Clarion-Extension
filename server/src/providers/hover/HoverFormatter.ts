import { Hover, Location } from 'vscode-languageserver-protocol';
import { ClarionTokenizer, Token, TokenType } from '../../ClarionTokenizer';
import { ScopeAnalyzer } from '../../utils/ScopeAnalyzer';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../../TokenCache';
import * as fs from 'fs';
import { LikeResolution } from '../../services/LikeTypeResolver';

/**
 * #125 — read a file's text, preferring in-memory cache over disk. Used to
 * render hover content for documents that haven't been written to disk yet
 * (test fixtures, unsaved buffers). Falls through to `fs.readFileSync` on
 * cache miss for production hover from on-disk files.
 */
function readCachedOrDiskFile(fileUri: string): string {
    // A document that is not a file (an in-memory one) is known by its uri alone.
    return TokenCache.getInstance().getDocumentText(fileUri)
        ?? TokenCache.getInstance().sourceText(decodeURIComponent(fileUri.replace('file:///', '')));
}
import LoggerManager from '../../logger';
import { DocCommentReader, DocComment } from '../../utils/DocCommentReader';
import { PropEntry, PropTarget } from '../../utils/PropertyService';
import { EventEntry } from '../../utils/EventService';
import { DirectiveEntry } from '../../utils/DirectiveService';
import { KeywordEntry } from '../../utils/KeywordService';
import { ProcedureSignatureUtils } from '../../utils/ProcedureSignatureUtils';
import { readMemberAttributes, accessFromAttributes } from '../../utils/ClassMemberScan';
import { isAttributeKeyword } from '../../utils/AttributeKeywords';

const logger = LoggerManager.getLogger("HoverFormatter");
logger.setLevel("error");

export interface VariableInfo {
    type: string;
    line: number;
    /** Set when this variable is a field directly inside a GROUP/QUEUE/FILE/
     * RECORD/VIEW/REPORT — lets formatVariable note the containing structure
     * instead of showing a bare local-variable card indistinguishable from a
     * genuinely standalone variable. */
    parentStructure?: { label: string; type: string };
    /** #656: set when the declaration is `LIKE(name)` - shown as written and as resolved. */
    like?: LikeResolution;
}

/** #656 — a card's type: `LIKE(name)` → `definition` for a LIKE declaration, else the type. */
export function typeLabel(type: string, like?: LikeResolution): string {
    if (!like) return `\`${type}\``;
    return like.resolved ? `\`${like.written}\` → \`${like.resolved}\`` : `\`${like.written}\``;
}

export interface ParameterInfo {
    type: string;
    line: number;
}

export interface ClassMemberInfo {
    type: string;
    className: string;
    line: number;
    file: string;
    isInterface?: boolean;
    structureType?: 'CLASS' | 'GROUP' | 'QUEUE' | 'INTERFACE';
}

/**
 * Names a member the way its owning structure does: a CLASS has properties and
 * methods, an INTERFACE has methods, and a QUEUE/GROUP has fields — calling a
 * queue field a "Class Property" misreports what the reader is looking at.
 *
 * "Field" matches the noun already used for structure members elsewhere in
 * hover (`**<Type> Field:** <name>` in StructureFieldResolver).
 *
 * Falls back to the previous CLASS/INTERFACE-only wording when the owner kind
 * is unknown, so producers that don't set it are unaffected.
 */
export function describeMemberOwner(
    structureType: 'CLASS' | 'GROUP' | 'QUEUE' | 'INTERFACE' | undefined,
    isInterface: boolean | undefined,
    isMethod: boolean
): { category: string; noun: string } {
    const kind = structureType ?? (isInterface ? 'INTERFACE' : 'CLASS');
    switch (kind) {
        case 'QUEUE':
            return { category: 'Queue', noun: isMethod ? 'Method' : 'Field' };
        case 'GROUP':
            return { category: 'Group', noun: isMethod ? 'Method' : 'Field' };
        case 'INTERFACE':
            return { category: 'Interface', noun: isMethod ? 'Method' : 'Property' };
        default:
            return { category: 'Class', noun: isMethod ? 'Method' : 'Property' };
    }
}

export interface MethodDeclarationInfo {
    signature: string;
    file: string;
    line: number;
}

/**
 * Formats hover content for various Clarion symbols
 * Extracted from HoverProvider to improve maintainability
 */
export class HoverFormatter {
    constructor(private scopeAnalyzer: ScopeAnalyzer) {}

    /**
     * Constructs hover for a parameter
     */
    formatParameter(name: string, info: ParameterInfo, scope: Token, documentUri?: string): Hover {
        // #617: the declaring PROCEDURE line as a link, like every other declaration card.
        // The procedure is the scope token's label; its value is the PROCEDURE keyword itself.
        // The owner and the link get a line each, as on the routine card: a line holding only
        // the 📍 link is what a client can pick out of the card as its location.
        const where = documentUri ? this.locationLink(documentUri, info.line) : `line ${info.line + 1}`;
        const markdown = [
            `**Parameter:** \`${name}\``,
            ``,
            `**Type:** \`${info.type}\``,
            ``,
            `🔧 Parameter of \`${scope.label ?? scope.value}\``,
            ``,
            `📍 ${where}`
        ].join('\n');

        return {
            contents: {
                kind: 'markdown',
                value: markdown
            }
        };
    }

    /**
     * Constructs hover for a local variable
     */
    formatVariable(name: string, info: VariableInfo, scope: Token, document?: TextDocument, hoverLine?: number): Hover {
        const displayName = name;
        
        const markdown = [
            `**${displayName}** — ${typeLabel(info.type, info.like)}`,
            ``
        ];

        // Derive a contextual noun from the type (CLASS, GROUP, QUEUE, FILE, etc.)
        const typeNoun = this.getTypeNoun(info.type);
        
        // Determine scope for new format
        if (document) {
            const position = { line: info.line, character: 0 };
            const detailedScope = this.scopeAnalyzer.getTokenScope(document, position);

            if (detailedScope) {
                const scopeIcon = detailedScope.type === 'routine' ? '🔐' :
                                  detailedScope.type === 'procedure' ? '🔧' :
                                  detailedScope.type === 'module' ? '📦' : '🌍';

                // Check if this is a method
                const procedureName = detailedScope.containingProcedure?.label || detailedScope.containingProcedure?.value;
                const isMethod = procedureName?.includes('.');

                if (info.parentStructure) {
                    // The procedure/routine/module-local-ness belongs to the
                    // CONTAINING structure, not to this field — `Flag` isn't
                    // itself "a local procedure variable", `Filter` is; `Flag`
                    // is merely an offset into `Filter`'s storage. State that as
                    // ONE accurate line rather than two adjacent, partially-wrong
                    // claims ("local procedure variable" + "field of GROUP Filter").
                    const scopeDescriptor =
                        detailedScope.type === 'routine' ? 'local routine' :
                        detailedScope.type === 'procedure' ? (isMethod ? 'local method' : 'local procedure') :
                        detailedScope.type === 'module' ? 'module' : 'global';
                    markdown.push(`${scopeIcon} Field of ${scopeDescriptor} ${info.parentStructure.type} \`${info.parentStructure.label}\``);
                } else {
                    let scopeLabel = '';
                    if (detailedScope.type === 'routine') {
                        scopeLabel = `${scopeIcon} Local routine ${typeNoun}`;
                    } else if (detailedScope.type === 'procedure') {
                        scopeLabel = isMethod ? `${scopeIcon} Local method ${typeNoun}` : `${scopeIcon} Local procedure ${typeNoun}`;
                    } else if (detailedScope.type === 'module') {
                        scopeLabel = `${scopeIcon} Module ${typeNoun}`;
                    } else {
                        scopeLabel = `${scopeIcon} Global ${typeNoun}`;
                    }
                    markdown.push(scopeLabel);
                }
            } else if (info.parentStructure) {
                // No detailedScope resolved, but the containing structure is
                // still known — better than nothing.
                markdown.push(`📦 Field of ${info.parentStructure.type} \`${info.parentStructure.label}\``);
            }
        }

        if (document) {
            // Add the actual source code line
            const content = document.getText();
            const lines = content.split(/\r?\n/);
            if (info.line < lines.length) {
                const sourceLine = lines[info.line].trim();
                if (sourceLine) {
                    markdown.push(``);
                    markdown.push('```clarion');
                    markdown.push(sourceLine);
                    markdown.push('```');
                }
            }

            // Location at bottom, after code block
            markdown.push(this.locationLink(document.uri, info.line));

            // Append doc comment if present
            const docComment = DocCommentReader.read(lines, info.line);
            if (docComment) {
                markdown.push(``);
                markdown.push(DocCommentReader.toMarkdown(docComment));
            }
        } else {
            markdown.push(`line ${info.line + 1}`);
        }
        return {
            contents: {
                kind: 'markdown',
                value: markdown.join('\n')
            }
        };
    }

    /**
     * Constructs hover for a class member
     */
    formatClassMember(name: string, info: ClassMemberInfo): Hover {
        const isMethod = info.type.toUpperCase().includes('PROCEDURE') || info.type.toUpperCase().includes('FUNCTION');
        const { category: memberCategory, noun: memberType } =
            describeMemberOwner(info.structureType, info.isInterface, isMethod);

        const header = this.buildMethodHeader(name, info.type, memberCategory, memberType, info.className, isMethod);
        const markdown = [header, ``];

        let declSnippet: string | null = null;
        try {
            const declContent = readCachedOrDiskFile(info.file);
            const declLine = declContent.split('\n')[info.line];
            if (declLine) declSnippet = declLine.trim();
        } catch {
            declSnippet = info.type.length > 50 ? info.type : `${name}  ${info.type}`;
        }

        if (declSnippet) {
            markdown.push('```clarion');
            markdown.push(declSnippet);
            markdown.push('```');
        }

        markdown.push(this.locationLink(info.file, info.line));

        return { contents: { kind: 'markdown', value: markdown.join('\n') } };
    }

    /**
     * Constructs hover for a method call (SELF.method) with both declaration and implementation
     */
    formatMethodCall(name: string, declarationInfo: ClassMemberInfo, implementationLocation: string, document?: TextDocument): Hover {
        // #640 — a declaration or body in the document being edited is read from its open text,
        // not from disk: it may be unsaved, or never saved at all.
        const sameFile = (uri: string) => !!document &&
            decodeURIComponent(uri).toLowerCase() === decodeURIComponent(document.uri).toLowerCase();
        const readLines = (uri: string, path: string) =>
            sameFile(uri) ? document!.getText().split('\n') : TokenCache.getInstance().sourceText(path).split('\n');
        const { category: memberCategory } =
            describeMemberOwner(declarationInfo.structureType, declarationInfo.isInterface, true);
        const header = this.buildMethodHeader(name, declarationInfo.type, memberCategory, 'Method', declarationInfo.className, true);
        const markdown = [header, ``];

        let docComment: DocComment | null = null;
        let declSnippet: string | null = null;
        // Derived from the URI alone, so it survives an unreadable file — hence built up-front
        // instead of separately in the try and the catch.
        const declLocationStr = this.locationLink(declarationInfo.file, declarationInfo.line);

        try {
            const declUri = decodeURIComponent(declarationInfo.file.replace('file:///', ''));
            const declLines = readLines(declarationInfo.file, declUri);
            const declLine = declLines[declarationInfo.line];
            docComment = DocCommentReader.read(declLines, declarationInfo.line);
            if (declLine) declSnippet = declLine.trim();
        } catch { }

        if (declSnippet) {
            markdown.push('```clarion');
            markdown.push(declSnippet);
            markdown.push('```');
        }

        let implLocationStr = '';
        try {
            const lastColonIndex = implementationLocation.lastIndexOf(':');
            const implLocationUri = implementationLocation.substring(0, lastColonIndex);   // scheme kept, for the link
            const implFilePath = implLocationUri.replace('file:///', '');
            const implLine = parseInt(implementationLocation.substring(lastColonIndex + 1));
            const implUri = decodeURIComponent(implFilePath);
            implLocationStr = this.locationLink(implLocationUri, implLine);
            if (!implUri.startsWith('test://')) {
                try {
                    const implLines = readLines(implLocationUri, implUri);
                    const implDoc = DocCommentReader.read(implLines, implLine);
                    if (implDoc) docComment = implDoc; // definition wins
                } catch { }
            }
        } catch { }

        if (declLocationStr && implLocationStr) {
            markdown.push(`${declLocationStr} → ${implLocationStr}`);
        } else if (declLocationStr) {
            markdown.push(declLocationStr);
        }

        if (docComment) {
            const docMarkdown = DocCommentReader.toMarkdown(docComment);
            if (docMarkdown) {
                markdown.push('');
                markdown.push('---');
                markdown.push('');
                markdown.push(docMarkdown);
            }
        }

        return { contents: { kind: 'markdown', value: markdown.join('\n') } };
    }

    /**
     * Constructs hover for method implementation showing declaration
     */
    formatMethodImplementation(
        methodName: string,
        className: string,
        declInfo: MethodDeclarationInfo,
        ownerClassName?: string,
        implLocation?: { lines: string[], line: number }
    ): Hover {
        const memberCategory = ownerClassName ? 'Interface' : 'Class';
        // For 3-part (Class.Interface.Method): show "Class.Interface" as the owner
        const displayClass = ownerClassName ? `${ownerClassName}.${className}` : className;
        const header = this.buildMethodHeader(methodName, declInfo.signature, memberCategory, 'Method', displayClass, true);
        const markdown = [header, ``];

        markdown.push('```clarion');
        markdown.push(declInfo.signature.trim());
        markdown.push('```');

        markdown.push(this.locationLink(declInfo.file, declInfo.line));

        let docComment: DocComment | null = null;
        try {
            const declUri = decodeURIComponent(declInfo.file.replace('file:///', ''));
            const declContent = TokenCache.getInstance().sourceText(declUri);
            docComment = DocCommentReader.read(declContent.split('\n'), declInfo.line);
        } catch { }
        if (implLocation) {
            const implDoc = DocCommentReader.read(implLocation.lines, implLocation.line);
            if (implDoc) docComment = implDoc; // definition wins
        }

        if (docComment) {
            const docMarkdown = DocCommentReader.toMarkdown(docComment);
            if (docMarkdown) {
                markdown.push('');
                markdown.push('---');
                markdown.push('');
                markdown.push(docMarkdown);
            }
        }

        return { contents: { kind: 'markdown', value: markdown.join('\n') } };
    }

    /**
     * The header's qualifiers from a member's type/signature string, read by the same attribute
     * reader completion uses (readMemberAttributes): access, VIRTUAL / DERIVED / STATIC, and for a
     * method the return type - the first attribute that is neither an attribute keyword (C, RAW,
     * DLL...) nor one with arguments (`NAME('Start')` is no return type).
     */
    private parseMethodModifiers(typeStr: string): { visibility: string; modifiers: string[]; returnType: string | null } {
        const attributes = readMemberAttributes(typeStr);
        const access = accessFromAttributes(attributes);
        return {
            visibility: access === 'public' ? '' : access.toUpperCase(),
            modifiers: attributes.map(a => a.toUpperCase()).filter(a => a === 'VIRTUAL' || a === 'DERIVED' || a === 'STATIC'),
            returnType: attributes.find(a => a && !a.includes('(') && !isAttributeKeyword(a)) ?? null,
        };
    }

    /**
     * Builds the Option-C style header line for a method or property hover.
     * Format: **Name** — [Private] [Virtual] Category MemberType · ClassName  returns `TYPE`
     */
    private buildMethodHeader(name: string, typeStr: string, memberCategory: string, memberType: string, className: string, isMethod: boolean): string {
        const { visibility, modifiers, returnType } = this.parseMethodModifiers(typeStr);
        const qualifierParts: string[] = [];
        if (visibility === 'PRIVATE') qualifierParts.push('Private');
        else if (visibility === 'PROTECTED') qualifierParts.push('Protected');
        if (modifiers.includes('VIRTUAL')) qualifierParts.push('Virtual');
        if (modifiers.includes('DERIVED')) qualifierParts.push('Derived');
        const qualifiers = qualifierParts.length > 0 ? qualifierParts.join(' ') + ' ' : '';
        let header = `**${name}** — ${qualifiers}${memberCategory} ${memberType} · ${className}`;
        if (isMethod && returnType) header += `  returns \`${returnType}\``;
        return header;
    }

    /**
     * Extracts doc comment for a procedure from its MAP declaration and/or implementation.
     * Implementation !!! comment takes precedence over declaration (definition wins).
     */
    private extractProcedureDocComment(
        procName: string,
        mapDecl: Location | null,
        procImpl: Location | null,
        currentDocument: TextDocument
    ): DocComment | null {
        let docComment: DocComment | null = null;

        // Try MAP declaration first
        if (mapDecl) {
            try {
                let mapContent: string;
                if (mapDecl.uri === currentDocument.uri) {
                    mapContent = currentDocument.getText();
                } else if (!mapDecl.uri.startsWith('test://')) {
                    const mapUri = decodeURIComponent(mapDecl.uri.replace('file:///', ''));
                    mapContent = TokenCache.getInstance().sourceText(mapUri);
                } else {
                    mapContent = '';
                }
                if (mapContent) {
                    docComment = DocCommentReader.read(mapContent.split('\n'), mapDecl.range.start.line);
                }
            } catch {
                // Silently skip
            }
        }

        // Try implementation — overrides MAP declaration if found (definition wins)
        if (procImpl) {
            try {
                let implContent: string;
                if (procImpl.uri === currentDocument.uri) {
                    implContent = currentDocument.getText();
                } else if (!procImpl.uri.startsWith('test://')) {
                    const implUri = decodeURIComponent(procImpl.uri.replace('file:///', ''));
                    implContent = TokenCache.getInstance().sourceText(implUri);
                } else {
                    implContent = '';
                }
                if (implContent) {
                    const implDoc = DocCommentReader.read(implContent.split('\n'), procImpl.range.start.line);
                    if (implDoc) docComment = implDoc;
                }
            } catch {
                // Silently skip
            }
        }

        return docComment;
    }

    /**
     * Construct hover information for procedure calls
     * Shows both MAP declaration and PROCEDURE implementation
     */
    async formatProcedure(
        procName: string,
        mapDecl: Location | null,
        procImpl: Location | null,
        currentDocument: TextDocument,
        currentPosition?: { line: number; character: number },
        /** #929 — with no MAP declaration, show the signature the implementation line carries. */
        signatureFromImplementation = false
    ): Promise<Hover | null> {
        logger.info(`formatProcedure: procName="${procName}", hasMapDecl=${!!mapDecl}, hasProcImpl=${!!procImpl}`);
        
        const parts: string[] = [];
        
        let header = `**${procName}** (Procedure)\n`;
        
        let isAtMapDeclaration = false;
        let isAtImplementation = false;
        
        if (currentPosition && mapDecl) {
            const mapUri = mapDecl.uri.replace(/^file:\/\/\//, '');
            const currentUri = currentDocument.uri.replace(/^file:\/\/\//, '');
            if (mapUri.toLowerCase() === currentUri.toLowerCase() && 
                mapDecl.range.start.line === currentPosition.line) {
                isAtMapDeclaration = true;
            }
        }
        
        if (currentPosition && procImpl) {
            const implUri = procImpl.uri.replace(/^file:\/\/\//, '');
            const currentUri = currentDocument.uri.replace(/^file:\/\/\//, '');
            if (implUri.toLowerCase() === currentUri.toLowerCase() && 
                procImpl.range.start.line === currentPosition.line) {
                isAtImplementation = true;
            }
        }
        
        logger.info(`formatProcedure: isAtMapDeclaration=${isAtMapDeclaration}, isAtImplementation=${isAtImplementation}`);
        
        // Add scope information if available.
        //
        // Scope follows the OWNER of the MAP holding the prototype, plus PRIVATE (#480).
        // A PROGRAM's MAP declares procedures callable throughout the program — with or
        // without a MODULE() wrapper, which only names the file containing the body. A
        // MEMBER's MAP declares procedures available in that module. PRIVATE restricts
        // either to its own module. Compiler-verified on Clarion 10.0.12567.
        //
        // With no MAP declaration to go on, the implementation's file is the best guess.
        // A prototype in an include file (first statement OMIT or MODULE, as in LibSrc)
        // belongs to whichever MAP includes it, so it is left unlabelled unless PRIVATE.
        if (procImpl || mapDecl) {
            try {
                const scopeSource = mapDecl ?? procImpl!;
                const content = scopeSource.uri === currentDocument.uri
                    ? currentDocument.getText()
                    : scopeSource.uri.startsWith('test://') ? '' : readCachedOrDiskFile(scopeSource.uri);

                if (content) {
                    const lines = content.split('\n');
                    const firstStatement = lines.find(l => l.trim() && !l.trim().startsWith('!'))?.trim().toUpperCase() ?? '';

                    if (mapDecl && ProcedureSignatureUtils.isPrivatePrototype(lines, mapDecl.range.start.line)) {
                        header = `**${procName}** 📦 Module Procedure · Private\n`;
                    } else if (firstStatement.startsWith('PROGRAM')) {
                        header = `**${procName}** 🌍 Global Procedure\n`;
                    } else if (firstStatement.startsWith('MEMBER')) {
                        header = `**${procName}** 📦 Module Procedure\n`;
                    }
                }
            } catch (error) {
                // Silently fail scope detection
            }
        }
        
        parts.push(header);

        // Extract doc comment: try impl first (definition wins), fall back to MAP declaration
        const procDocComment = this.extractProcedureDocComment(
            procName, mapDecl, procImpl, currentDocument
        );
        if (procDocComment) {
            const docMarkdown = DocCommentReader.toMarkdown(procDocComment);
            if (docMarkdown) {
                parts.push(docMarkdown + '\n');
            }
        }

        // Show MAP declaration signature - but NOT if we're hovering at the MAP declaration itself
        logger.info(`formatProcedure: About to check MAP declaration, mapDecl=${!!mapDecl}, isAtMapDeclaration=${isAtMapDeclaration}`);
        let declLocationStr = '';
        if (mapDecl) {
            try {
                const isSameDocument = mapDecl.uri === currentDocument.uri;
                let mapContent: string;
                let mapUri: string;

                if (isSameDocument) {
                    mapContent = currentDocument.getText();
                    mapUri = currentDocument.uri;
                } else if (mapDecl.uri.startsWith('test://')) {
                    logger.info(`formatProcedure: Skipping test:// URI MAP preview`);
                    throw new Error('Cannot read test:// URI from filesystem');
                } else {
                    mapUri = decodeURIComponent(mapDecl.uri.replace('file:///', ''));
                    mapContent = TokenCache.getInstance().sourceText(mapUri);
                }

                const mapLines = mapContent.split('\n');
                const mapLine = mapLines[mapDecl.range.start.line];
                // Link from mapDecl.uri, NOT the decoded mapUri used for the fs read above — the
                // original URI is what the opener needs, and it is already percent-encoded.
                declLocationStr = this.locationLink(mapDecl.uri, mapDecl.range.start.line);

                if (mapLine && !isAtMapDeclaration) {
                    // #775: a prototype continued with `|` shows every line, indented as written.
                    const indent = mapLine.search(/\S/);
                    const shown = [mapLine.trim()];
                    for (let l = mapDecl.range.start.line; l + 1 < mapLines.length && ClarionTokenizer.endsWithContinuation(mapLines[l]); l++) {
                        const next = mapLines[l + 1].replace(/\s+$/, '');
                        shown.push(next.substring(Math.min(indent, next.search(/\S|$/))));
                    }
                    parts.push(`\`\`\`clarion\n${shown.join('\n')}\n\`\`\``);
                }
            } catch (error) {
                logger.error(`Error reading MAP declaration: ${error}`);
            }
        }

        // #929 — a procedure nothing prototypes: its body's own line is the signature there is.
        if (!mapDecl && procImpl && signatureFromImplementation && !isAtImplementation && !procImpl.uri.startsWith('test://')) {
            try {
                const implLines = (procImpl.uri === currentDocument.uri
                    ? currentDocument.getText()
                    : TokenCache.getInstance().sourceText(decodeURIComponent(procImpl.uri.replace('file:///', '')))).split('\n');
                const first = procImpl.range.start.line;
                if (implLines[first]) {
                    // A signature continued with `|` shows every line, as written (#775).
                    const shown = [implLines[first].replace(/\s+$/, '')];
                    for (let l = first; l + 1 < implLines.length && ClarionTokenizer.endsWithContinuation(implLines[l]); l++) {
                        shown.push(implLines[l + 1].replace(/\s+$/, ''));
                    }
                    parts.push(`\`\`\`clarion\n${shown.join('\n')}\n\`\`\``);
                }
            } catch (error) {
                logger.error(`Error reading PROCEDURE implementation line: ${error}`);
            }
        }

        // Build implementation location string - but NOT if we're hovering at the implementation itself
        logger.info(`formatProcedure: About to check implementation, procImpl=${!!procImpl}, isAtImplementation=${isAtImplementation}`);
        let implLocationStr = '';
        if (procImpl) {
            try {
                implLocationStr = this.locationLink(procImpl.uri, procImpl.range.start.line);
            } catch (error) {
                logger.error(`Error reading PROCEDURE implementation: ${error}`);
            }
        } else {
            logger.info(`formatProcedure: Skipping implementation (procImpl=${!!procImpl}, isAtImplementation=${isAtImplementation})`);
        }

        // Single footer line: "decl → impl" (omit whichever is at cursor or missing)
        const footerParts: string[] = [];
        if (declLocationStr && !isAtMapDeclaration) footerParts.push(declLocationStr);
        if (implLocationStr && !isAtImplementation) footerParts.push(implLocationStr);
        if (footerParts.length > 0) {
            parts.push(footerParts.join(' → '));
        }

        if (parts.length > 1) {
            return {
                contents: {
                    kind: 'markdown',
                    value: parts.join('\n')
                }
            };
        }

        return null;
    }

    /**
     * Constructs hover information for built-in Clarion functions.
     *
     * `resolvedIndices` (#272) — when the caller has classified the call-site
     * arguments and resolved which overload(s) actually apply (via the shared
     * `CallSiteArgumentClassifier` / `MethodOverloadResolver` stack that signature
     * help uses), it passes the surviving signature indices here. Those are shown
     * verbatim, bypassing the crude `firstArgType` / `paramCount` narrowing — a
     * single index means a unique overload was resolved from the argument types.
     */
    formatBuiltin(
        functionName: string,
        signatures: any[],
        paramCount: number | null,
        firstArgType: string | undefined,
        resolvedIndices: number[] | undefined,
        /**
         * #784 — what the built-in is, whichever way it is written: 'statement' when it can be called
         * with no arguments and returns nothing (YIELD, COMMIT, HALT), else 'function' (TODAY,
         * OPEN). Decided per built-in, not per call, so `HALT` and `HALT(1)` read alike.
         */
        kind: 'statement' | 'function'
    ): Hover {
        if (signatures.length === 0) {
            return {
                contents: {
                    kind: 'markdown',
                    value: `**Built-in Function**\n\n\`${functionName}\``
                }
            };
        }

        let matchingSignatures = signatures;

        // #272 — argument-type-resolved overload(s) take precedence over the legacy
        // narrowing. `resolvedIndices` is already arity- and type-filtered against the
        // call's classified arguments, so it needs no further paramCount narrowing.
        const argResolved = Array.isArray(resolvedIndices) && resolvedIndices.length > 0;
        if (argResolved) {
            matchingSignatures = resolvedIndices!
                .filter(i => i >= 0 && i < signatures.length)
                .map(i => signatures[i]);
        } else {
            // Narrow by first argument's structureType (e.g. FILE, VIEW, WINDOW, REPORT)
            if (firstArgType) {
                const typeNarrowed = signatures.filter(sig =>
                    sig.parameters && sig.parameters.length > 0 &&
                    sig.parameters[0].label.toUpperCase().startsWith(firstArgType)
                );
                if (typeNarrowed.length > 0) {
                    matchingSignatures = typeNarrowed;
                }
            }

            if (paramCount !== null) {
                const countNarrowed = matchingSignatures.filter(sig =>
                    sig.parameters && sig.parameters.length === paramCount
                );

                if (countNarrowed.length > 0) {
                    matchingSignatures = countNarrowed;
                }
            }
        }

        let content = kind === 'statement'
            ? `**Built-in statement: ${functionName}**\n\n`
            : `**Built-in Function: ${functionName}**\n\n`;

        if (argResolved && matchingSignatures.length < signatures.length) {
            content += matchingSignatures.length === 1
                ? `_Resolved to the overload matching the argument type(s)._\n\n`
                : `_Showing ${matchingSignatures.length} overload(s) compatible with the argument type(s)._\n\n`;
        } else if (!argResolved && paramCount !== null && matchingSignatures.length < signatures.length) {
            content += `_Showing signature(s) matching ${paramCount} parameter(s)_\n\n`;
        }
        
        matchingSignatures.forEach((sig, index) => {
            if (matchingSignatures.length > 1) {
                content += `**Overload ${index + 1}:**\n\n`;
            }
            
            if (sig.parameters && sig.parameters.length > 0) {
                content += `\`\`\`clarion\n${sig.label}\n\`\`\`\n\n`;
            }
            
            if (sig.documentation) {
                const docValue = typeof sig.documentation === 'string' 
                    ? sig.documentation 
                    : sig.documentation.value;
                content += `${docValue}\n\n`;
            }
            
            if (sig.parameters && sig.parameters.length > 0) {
                content += `**Parameters:**\n\n`;
                sig.parameters.forEach((param: any) => {
                    content += `- \`${param.label}\`\n`;
                });
                content += `\n`;
            }
            
            if (index < matchingSignatures.length - 1) {
                content += `---\n\n`;
            }
        });

        return {
            contents: {
                kind: 'markdown',
                value: content.trim()
            }
        };
    }

    /**
     * Constructs hover information for a Clarion attribute with parameter count matching
     */
    formatAttribute(attributeName: string, attribute: any, paramCount: number | null, controlType?: string | null): Hover {
        if (!attribute) {
            return {
                contents: {
                    kind: 'markdown',
                    value: `**Attribute**\n\n\`${attributeName}\``
                }
            };
        }

        let matchingSignatures = attribute.signatures;
        if (paramCount !== null) {
            matchingSignatures = attribute.signatures.filter((sig: any) => 
                sig.params.length === paramCount
            );
            
            if (matchingSignatures.length === 0) {
                matchingSignatures = attribute.signatures;
            }
        }

        let content = `**Attribute: ${attribute.name}**\n\n`;
        
        // #777: an attribute that means something else on this control says so (COLOR on a BOX).
        const onControl = controlType ? attribute.controlDescriptions?.[controlType.toUpperCase()] : undefined;
        content += `${onControl ?? attribute.description}\n\n`;
        
        if (paramCount !== null && matchingSignatures.length < attribute.signatures.length) {
            content += `_Showing signature(s) matching ${paramCount} parameter(s)_\n\n`;
        }
        
        content += `**Signatures:**\n\n`;
        
        matchingSignatures.forEach((sig: any, index: number) => {
            if (matchingSignatures.length > 1) {
                content += `**Overload ${index + 1}:**\n\n`;
            }
            
            if (sig.params.length === 0) {
                content += `\`\`\`clarion\n${attribute.name}\n\`\`\`\n\n`;
            } else {
                const params = sig.params.map((p: any) => {
                    if (typeof p === 'string') {
                        return p;
                    }
                    return p.optional ? `[${p.name}]` : p.name;
                }).join(', ');
                content += `\`\`\`clarion\n${attribute.name}(${params})\n\`\`\`\n\n`;
            }
            
            content += `${sig.description}\n\n`;
            
            if (sig.params.length > 0) {
                content += `**Parameters:**\n\n`;
                sig.params.forEach((param: any) => {
                    const paramName = typeof param === 'string' ? param : param.name;
                    const optionalTag = (typeof param === 'object' && param.optional) ? ' _(optional)_' : '';
                    content += `- \`${paramName}\`${optionalTag}\n`;
                });
                content += `\n`;
            }
            
            if (index < matchingSignatures.length - 1) {
                content += `---\n\n`;
            }
        });

        content += `**Applicable to:** ${attribute.applicableTo.join(', ')}\n\n`;
        if (attribute.propertyEquate) content += `**Property Equate:** ${attribute.propertyEquate}`;

        return {
            contents: {
                kind: 'markdown',
                value: content.trim()
            }
        };
    }

    /** Formats hover for a PROP: runtime property equate. */
    public formatPropEquate(entry: PropEntry, target?: PropTarget): Hover {
        const isPropPrint = entry.name.toUpperCase().startsWith('PROPPRINT:');
        let content = `**${entry.name}**\n\n`;
        if (isPropPrint) {
            content += entry.readOnly ? `_Read-only printer control property_\n\n` : `_Printer control property_\n\n`;
        } else {
            content += entry.readOnly ? `_Read-only runtime property_\n\n` : `_Runtime property_\n\n`;
        }
        if (entry.targets) {
            // #823: one meaning per target. Show the target's own when it is known,
            // otherwise each meaning under its own heading.
            const usage = (t: PropTarget) => t === 'file' ? `FileLabel{${entry.name}}` : `?Control{${entry.name}}`;
            const label = (t: PropTarget) => t === 'file' ? 'On a FILE' : 'On a control';
            const own = target ? entry.targets[target] : undefined;
            if (target && own) {
                content += `${own}\n\n**Usage:** \`${usage(target)}\``;
            } else {
                const parts = (Object.keys(entry.targets) as PropTarget[])
                    .map(t => `**${label(t)}:** ${entry.targets![t]}\n\n**Usage:** \`${usage(t)}\``);
                content += parts.join('\n\n---\n\n');
            }
            return { contents: { kind: 'markdown', value: content.trim() } };
        }
        if (entry.description) {
            content += `${entry.description}\n\n`;
        }
        const usageExample = isPropPrint
            ? `PRINTER{${entry.name}}`
            : `?Control{${entry.name}}`;
        content += `**Usage:** \`${usageExample}\``;
        return {
            contents: { kind: 'markdown', value: content.trim() }
        };
    }

    /** Formats hover for an EVENT: equate (e.g. EVENT:Accepted, EVENT:CloseWindow). */
    public formatEventEquate(entry: EventEntry): Hover {
        let content = `**${entry.name}**\n\n`;
        content += `_${entry.category} Event_\n\n`;
        if (entry.description) {
            content += `${entry.description}\n\n`;
        }
        content += `**Usage:** \`OF EVENT:${entry.name.slice('EVENT:'.length)}\``;
        return {
            contents: { kind: 'markdown', value: content.trim() }
        };
    }

    /** Formats hover for a compiler directive (e.g. EQUATE, INCLUDE, COMPILE). */
    public formatDirective(entry: DirectiveEntry): Hover {
        let content = `**${entry.name}**\n\n`;
        content += `_${entry.category}_\n\n`;
        if (entry.description) {
            content += `${entry.description}\n\n`;
        }
        content += `**Syntax:** \`\`\`clarion\n${entry.syntax}\n\`\`\``;
        return {
            contents: { kind: 'markdown', value: content.trim() }
        };
    }

    /** Formats hover for a language keyword (e.g. IF, CASE, PROCEDURE, SELF). */
    public formatKeyword(entry: KeywordEntry): Hover {
        let content = `**${entry.name}**\n\n`;
        content += `_${entry.category}_\n\n`;
        if (entry.description) {
            content += `${entry.description}\n\n`;
        }
        content += `**Syntax:** \`\`\`clarion\n${entry.syntax}\n\`\`\``;
        return {
            contents: { kind: 'markdown', value: content.trim() }
        };
    }

    /**
     * Renders a hover footer location as a CLICKABLE markdown link — `[Foo.clw:12](file:///…/Foo.clw#L12)`.
     *
     * The `#L<line>` fragment is the editor-core convention for "open this file at that line": VS Code's
     * opener service parses it out of the target URI before opening (`extractSelection`), so the link
     * navigates with no client-side command, no `isTrusted` markdown, and no new LSP request. Hosts that
     * embed Monaco get the same behaviour by registering a link opener.
     *
     * Each location is linked SEPARATELY — a "declaration → implementation" footer (`Foo.inc:12 →
     * Foo.clw:340`) yields two independent links, since jumping to the prototype and jumping to the body
     * are different intents.
     *
     * Falls back to the previous plain text when the location isn't openable (a `test://` fixture URI, or
     * any other non-file scheme), so hover output is unchanged wherever a link would be dead.
     */
    locationLink(fileOrUri: string, line0: number): string {
        const lineNo = line0 + 1;
        const label = `${this.locationBaseName(fileOrUri)}:${lineNo}`;
        const uri = this.toFileUri(fileOrUri);
        return uri ? `[${label}](${uri}#L${lineNo})` : label;
    }

    /**
     * A link to a line of the SAME document, labelled with the bare line number (no file name: the
     * target is the file the card is shown in). `title` becomes the link's tooltip, which a client can
     * also key styling on. Plain line number when the location isn't openable, as `locationLink`.
     */
    lineLink(fileOrUri: string, line0: number, title?: string): string {
        const lineNo = line0 + 1;
        const uri = this.toFileUri(fileOrUri);
        const titlePart = title ? ` "${title.replace(/"/g, "'")}"` : '';
        return uri ? `[${lineNo}](${uri}#L${lineNo}${titlePart})` : `${lineNo}`;
    }

    /** File name for a footer label, from either a `file:///` URI or a plain path (percent-decoded). */
    private locationBaseName(fileOrUri: string): string {
        const last = (fileOrUri || '').split(/[\/\\]/).pop() || fileOrUri || '';
        try { return decodeURIComponent(last); } catch { return last; }
    }

    /**
     * Normalises a location to a `file:` URI for linking, or null when it can't be one.
     *
     * #691 — every link comes out in the canonical form (#251): lower-case drive, encoded colon,
     * each segment percent-encoded so spaces survive (`file:///d%3A/src%20dir/x.clw`), whether the
     * location arrived as a plain path or as a `file:` URI in any spelling. #389 left a plain
     * path's drive unescaped (`file:///d:/`) to match the other half of a footer, which was then
     * a hand-built `file:///D:/` location; since #251 locations are canonical, so that choice had
     * become the mismatch it was meant to avoid.
     */
    private toFileUri(fileOrUri: string): string | null {
        if (!fileOrUri) return null;
        let filePath = fileOrUri;
        if (/^file:\/\//i.test(fileOrUri)) {
            try { filePath = decodeURIComponent(fileOrUri.replace(/^file:\/\/\/?/i, '')); } catch { return fileOrUri; }
        } else if (fileOrUri.includes('://')) {
            return null;   // test:// and friends — not openable
        }
        const segments = filePath.replace(/\\/g, '/').split('/');
        const encoded = segments.map((seg, i) =>
            i === 0 && /^[a-zA-Z]:$/.test(seg) ? `${seg[0].toLowerCase()}%3A` : encodeURIComponent(seg));
        return 'file:///' + encoded.join('/');
    }

    /**
     * Returns a display noun for the declaration type (e.g. CLASS → "class", GROUP → "group").
     *
     * Uses a word-boundary check (\b), NOT .startsWith() — a custom class/type name that
     * happens to start with one of these keywords as a text prefix (ToolbarClass,
     * WindowManager — the ABC framework's OWN base window-manager class, used in almost
     * every "ThisWindow CLASS(WindowManager)" declaration — ReportGenerator, GroupBox, …)
     * would otherwise match by pure substring coincidence and get the wrong noun. \b
     * correctly still matches the legitimate attribute-list forms this is meant to catch
     * (e.g. "CLASS(WindowManager)", "GROUP,OVER(x)") since '(' and ',' are non-word
     * characters, so a boundary exists right after the keyword either way.
     */
    private getTypeNoun(type: string): string {
        const upper = type.trimStart().toUpperCase();
        if (/^CLASS\b/.test(upper))     return 'class';
        if (/^GROUP\b/.test(upper))     return 'group';
        if (/^QUEUE\b/.test(upper))     return 'queue';
        if (/^FILE\b/.test(upper))      return 'file';
        if (/^VIEW\b/.test(upper))      return 'view';
        if (/^REPORT\b/.test(upper))    return 'report';
        if (/^WINDOW\b/.test(upper))    return 'window';
        if (/^MENU\b/.test(upper))      return 'menu';
        if (/^TOOLBAR\b/.test(upper))   return 'toolbar';
        if (/^INTERFACE\b/.test(upper)) return 'interface';
        return 'variable';
    }
}
