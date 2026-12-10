import { compiledIncludeTest } from '../utils/ConditionalIncludes'; // #807
import { Definition, Location, Position, Range, DocumentSymbol, CancellationToken } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { ProcedureSignatureUtils } from '../utils/ProcedureSignatureUtils'; // #825
import { isAttributeUseAt, ownClassMemberLabel, ownPrefixedFieldName, ownStructureFieldLabel } from '../utils/AttributePosition'; // #960, #966, #970, #975
import { isClassMemberLabel } from '../utils/TokenIndexes'; // #975
import { SolutionManager } from '../solution/solutionManager';
import * as path from 'path';
import * as fs from 'fs';
import LoggerManager from '../logger';
import { Token, TokenType } from '../ClarionTokenizer';
import { ClosedFileDates, TokenCache } from '../TokenCache';
import { ClarionDocumentSymbolProvider } from './ClarionDocumentSymbolProvider';
import { countCallArgumentsAt, countParametersInCall, logicalLineOf } from '../utils/ClassMemberScan';
import { ChainedPropertyResolver } from '../utils/ChainedPropertyResolver';
import { documentLines, isContinuedMemberDot, textBeforeDot } from '../utils/ContinuedReceiver';
import { SelfParentClassResolver } from '../utils/SelfParentClassResolver';
import { controlsOf, resolveFieldEquate } from '../utils/FieldEquateResolver';
import { TokenHelper } from '../utils/TokenHelper';
import { resolveEnclosingClassName } from '../utils/EnclosingClassResolver';
import { BuiltinFunctionService } from '../utils/BuiltinFunctionService'; // #374
import { isBuiltinCallAt, mayBeBuiltinUse } from '../utils/BuiltinUse'; // #963, #974
import { UserPrototypes } from '../utils/UserPrototypes'; // #967
import { pathToCanonicalUri } from '../utils/UriUtils';
import { labelLocation, labelRange } from '../utils/ProcedureNameRange'; // #690, #697
import { findSectionLocation } from '../utils/SectionLocator';
import { ScopeResolver } from '../scope/ScopeResolver';
import { MethodOverloadResolver } from '../utils/MethodOverloadResolver';
import { CallSiteArgumentClassifier } from '../utils/CallSiteArgumentClassifier';
import { ArgumentTypeResolver } from '../utils/ArgumentTypeResolver';
import { ProcedureUtils } from '../utils/ProcedureUtils';
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { SymbolDefinitionResolver } from '../utils/SymbolDefinitionResolver';
import { FileDefinitionResolver } from '../utils/FileDefinitionResolver';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { ScopeAnalyzer } from '../utils/ScopeAnalyzer';
import { ProcedureCallDetector } from './utils/ProcedureCallDetector';
import { ClarionPatterns } from '../utils/ClarionPatterns';
import { resolveViaProjectRedirection, resolveViaProjectRedirectionFromUri } from '../utils/RedirectionResolution';
import { SymbolFinderService } from '../services/SymbolFinderService';
import { StructureDeclarationIndexer } from '../utils/StructureDeclarationIndexer';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { DottedAccessResolver } from '../services/DottedAccessResolver';
import { getLocalMapScope } from '../utils/LocalMapScopeHelper';
import { DefinitionTrace } from './utils/DefinitionTrace';
import { getCrossFileEpoch } from '../utils/crossFileEpoch';
import { resolveMemberHeaderTokenForUri } from '../utils/MemberHeaderResolver';
import { readSourceText } from '../utils/SourceText'; // #879
import { pickedPrototypeAt, CallSite } from '../utils/MapPrototypePick'; // #948

/**
 * #945 — a file a kept Go to Definition answer points into: the text the editor held for it
 * (null: not open), and for a closed one the dates the closed-file cache read it at, or its
 * own date.
 */
interface SymDefTargetStamp {
    uri: string;
    text: string | null;
    dates?: ClosedFileDates;
    mtimeMs?: number;
}

const logger = LoggerManager.getLogger("DefinitionProvider");
logger.setLevel("error");

/**
 * Provides goto definition functionality for Clarion files
 * Coordinates multiple specialized resolvers for different definition types
 */
export class DefinitionProvider {
    private tokenCache = TokenCache.getInstance();
    private symbolProvider = new ClarionDocumentSymbolProvider();
    private chainedResolver = new ChainedPropertyResolver();
    private overloadResolver = new MethodOverloadResolver();
    private argTypeResolver = new ArgumentTypeResolver();
    private mapResolver = new MapProcedureResolver();
    private symbolResolver = new SymbolDefinitionResolver();
    private fileResolver = new FileDefinitionResolver();
    private crossFileResolver = new CrossFileResolver(this.tokenCache);
    /** #967 — the program's own prototypes of a built-in's name, to read a call by its argument count. */
    private userPrototypes = new UserPrototypes(this.mapResolver, this.crossFileResolver);
    private memberLocator = new MemberLocatorService();
    /** #651 — the declaration a single-level `receiver.member` names, shared with hover. */
    private dottedAccess = new DottedAccessResolver(this.memberLocator, this.overloadResolver);
    private scopeAnalyzer: ScopeAnalyzer;
    private symbolFinder: SymbolFinderService;
    private selfParentResolver: SelfParentClassResolver;

    constructor() {
        const solutionManager = SolutionManager.getInstance();
        this.scopeAnalyzer = new ScopeAnalyzer(this.tokenCache, solutionManager);
        this.symbolFinder = new SymbolFinderService(this.tokenCache, this.scopeAnalyzer);
        this.selfParentResolver = new SelfParentClassResolver(this.symbolFinder);
    }

    /**
     * Provides definition locations for a given position in a document
     * @param document The text document
     * @param position The position within the document
     * @returns A Definition (Location or Location[]) or null if no definition is found
     */
    public async provideDefinition(document: TextDocument, position: Position, token?: CancellationToken): Promise<Definition | null> {
        // #360 — per-call instrumentation. The heartbeat starts NOW so it spans
        // the whole call; emitIfSlow() in the finally covers every return path.
        const trace = new DefinitionTrace(Date.now());
        try {
            // Get tokens once for reuse throughout the method
            const tokens = this.tokenCache.getTokens(document);

            // Don't navigate on words inside comments or after line-continuation markers
            if (TokenHelper.isPositionInComment(tokens, position.line, position.character)) {
                return null;
            }

            // #960: an attribute where an attribute stands (`,FIRST`, `,TYPE`, `,NAME('x')`)
            // declares nothing to go to, though a procedure may share its word.
            if (isAttributeUseAt(tokens, position.line, position.character)) {
                return null;
            }

            // #171 — INCLUDE-aware exception to the string-position guard.
            // F12 on the filename inside INCLUDE / MODULE / MEMBER / LINK
            // (`'MyClass.inc'` lives in a single-quoted string) should route
            // through `FileDefinitionResolver`, not bail like other string
            // positions. We extract the filename directly from the matched
            // String token's `value` (stripping the surrounding quote chars)
            // because `getWordRangeAtPosition` was designed for identifier-
            // shaped tokens and doesn't reliably recover filename-with-ext from
            // inside a string. The detector scopes precisely to the FIRST
            // string-arg after a file-ref token, so two-arg forms like
            // `INCLUDE('foo.inc'),SECTION('bar')` still bail correctly at the
            // SECTION arg.
            const fileRefStr = TokenHelper.getFileRefArgStringToken(tokens, position.line, position.character);
            if (fileRefStr) {
                const filename = fileRefStr.value.replace(/^['"]|['"]$/g, '');
                return await this.fileResolver.findFileDefinition(filename, document.uri);
            }

            // #343 — the SECTION argument of INCLUDE('file','section'): F12
            // lands on the SECTION('name') line inside the resolved include.
            const sectionArg = TokenHelper.getIncludeSectionArgStringToken(tokens, position.line, position.character);
            if (sectionArg) {
                const sectionName = sectionArg.section.value.replace(/^'|'$/g, '').replace(/''/g, "'");
                const sectionLoc = findSectionLocation(sectionArg.includeFile, sectionName, document.uri);
                if (sectionLoc) {
                    return Location.create(pathToCanonicalUri(sectionLoc.path), {
                        start: { line: sectionLoc.line, character: Math.max(0, sectionLoc.character) },
                        end: { line: sectionLoc.line, character: Math.max(0, sectionLoc.character) + 'SECTION'.length }
                    });
                }
                return null;
            }

            // Don't navigate on words inside string literals (the file-ref
            // exception above is the only case where a cursor inside a string
            // routes anywhere useful).
            if (TokenHelper.isPositionInString(tokens, position.line, position.character)) {
                return null;
            }

            // #614: a `?Name` field equate is the control that declares it, resolved by the rule
            // hover uses (utils/FieldEquateResolver). Terminal, like hover: the word ladder below
            // drops the `?`, strips the name to its last segment, and `?LOC:X:Prompt` went to an
            // unrelated `Prompt EQUATE` in a library include.
            const feqToken = TokenHelper.getFieldEquateTokenAt(tokens, position.line, position.character);
            if (feqToken) {
                const structure = this.tokenCache.getStructure(document);
                const target = resolveFieldEquate(structure, feqToken.value, position.line);
                if (!target) return null;
                const controls = controlsOf(target);
                // #455: an equate derived from USE(variable) is declared by that variable.
                const at = (c: Token) => {
                    const span = structure.getControlDeclarationSpan(c);
                    return Location.create(document.uri, Range.create(span.line, span.start, span.line, span.end));
                };
                return controls.length === 1 ? at(controls[0]) : controls.map(at);
            }

            // Get the word at the current position
            const wordRange = TokenHelper.getWordRangeAtPosition(document, position);
            if (!wordRange) {
                logger.info('No word found at position');
                return null;
            }

            const word = document.getText(wordRange);
            trace.symbol = word;

            // #966: the declaration of a field of a PRE'd structure declares the field and goes
            // nowhere. Its bare label names no other symbol: the later paths word-searched it and
            // landed on a same-named label elsewhere (a class member).
            // #970: so does the declaration of a field without a prefix, reached only through
            // its structure (`Sums.Total`).
            // #975: and the declaration of a member of a CLASS or an INTERFACE, reached only through
            // its object: the word search landed on a same-named global.
            if (ownPrefixedFieldName(tokens, position.line, position.character, word) ||
                ownStructureFieldLabel(tokens, position.line, position.character, word) ||
                ownClassMemberLabel(tokens, position.line, position.character, word)) {
                return null;
            }

            // Get the line to check context
            const line = document.getText({
                start: { line: position.line, character: 0 },
                end: { line: position.line, character: Number.MAX_VALUE }
            });

            // #606: a bare SELF or PARENT is the class it stands for. Answer here, even with
            // nothing: the later paths would word-search and land on any symbol spelled so.
            const selfOrParent = SelfParentClassResolver.keywordAt(line, position.character);
            if (selfOrParent) {
                const site = await this.selfParentResolver.resolve(selfOrParent, document, position);
                return site ? Location.create(site.uri, labelRange(site.line, site.className)) : null; // #697
            }

            // ⚡ FAST PATH: if the cursor is on a type argument — CLASS(Type), QUEUE(Type),
            // GROUP(Type), INTERFACE(Type), or LIKE(Type) — skip all slow symbol resolution
            // and go straight to the SDI-based type lookup (pre-built, O(1)).
            // This prevents findSymbolDefinition() from running for minutes on large solutions
            // when the word is a class/type name that will never be found there anyway.
            {
                const typeArgRegex = /\b(?:CLASS|INTERFACE|QUEUE|GROUP|LIKE)\s*\(\s*([A-Za-z_]\w*)\b/gi;
                let typeArgMatch: RegExpExecArray | null;
                while ((typeArgMatch = typeArgRegex.exec(line)) !== null) {
                    if (typeArgMatch[1].toLowerCase() === word.toLowerCase()) {
                        logger.test(`⚡ [DEF] Fast-path: "${word}" is a type argument — skipping to SDI lookup`);
                        // #698 — the index holds include files, not the .clw being edited: a type
                        // declared in this file (a member module's own CLASS, GROUP,TYPE, ...) is
                        // answered from its tokens, which are already in memory.
                        return (await this.findClassTypeDefinition(word, document)) ?? this.findTypeInThisFile(word, document);
                    }
                }
            }

            // Check if this is a method call (e.g., "self.SaveFile()" or "obj.Method()")
            // Skip if this line is a method implementation (e.g., "ThisWindow.Init PROCEDURE") — that
            // must be handled by the method implementation path below, not the dot-access path.
            const dotBeforeIndex = line.lastIndexOf('.', position.character - 1);
            const lineIsMethodImpl = ClarionPatterns.METHOD_IMPLEMENTATION_STRICT.test(line.trimStart());
            // #940: a dot that opens a continuation line (`SELF |` / `.Total`), column 0 included,
            // has its receiver on the line above.
            const lineReader = documentLines(document);
            const continuedDot = dotBeforeIndex >= 0 && isContinuedMemberDot(lineReader, position.line, dotBeforeIndex);
            // #963: the dot must be the word's own (inside it, or just before it): the dot of
            // `Grp.Size` earlier on the line does not make the call in `= SIZE(Grp)` a member.
            const dotIsTheWords = dotBeforeIndex >= wordRange.start.character
                || /^\s*$/.test(line.slice(dotBeforeIndex + 1, wordRange.start.character));
            if ((dotBeforeIndex > 0 || continuedDot) && dotIsTheWords && !lineIsMethodImpl) {
                const rawBeforeDot = textBeforeDot(lineReader, position.line, dotBeforeIndex).trim();
                const beforeDot = ChainedPropertyResolver.extractChain(rawBeforeDot);
                const afterDot = line.substring(dotBeforeIndex + 1).trim();
                const methodMatch = afterDot.match(/^([\w:]+)/);
                const isPureChain = /^[A-Za-z_][A-Za-z0-9_:]*(?:\.[A-Za-z_][A-Za-z0-9_:]*)*$/i.test(beforeDot.trim());
                const isSelfParentChain = isPureChain && /^\s*(self|parent)\b/i.test(beforeDot);
                
                // Extract just the method name from word if it includes the prefix (e.g., "self.SaveFile" -> "SaveFile")
                let methodName = word;
                if (word.includes('.')) {
                    const parts = word.split('.');
                    methodName = parts[parts.length - 1];
                }
                
                if (methodMatch && methodMatch[1].toLowerCase() === methodName.toLowerCase()) {
                    // Check if this looks like a method call (has parentheses)
                    const hasParentheses = afterDot.includes('(') || line.substring(position.character).trimStart().startsWith('(');

                    // #651 / #652 — a single-level receiver (SELF, PARENT, or a name that is a CLASS or
                    // a variable of a CLASS type) or a chain of them (`SELF.a.b`, `obj.a.b`):
                    // DottedAccessResolver names the declaration, the same call hover makes, so the two
                    // cannot disagree about it. It replaces the SELF-method, PARENT-method,
                    // SELF/PARENT-property, explicit-receiver and both chain branches that each named
                    // the class, tried the argument-type pick and asked for the member in turn. A
                    // receiver it does not cover falls through to the paths below, as before.
                    if (!beforeDot.includes('.') || isPureChain) {
                        const receiver = beforeDot.includes('.') ? beforeDot.trim() : beforeDot.match(/([\w:]+)\s*$/)?.[1];
                        if (receiver) {
                            const paramCount = hasParentheses ? countCallArgumentsAt(document, position.line, methodName) : undefined; // #999: the whole call
                            const access = await this.dottedAccess.resolve(receiver, methodName, document, position.line, paramCount);
                            if (access) {
                                logger.info(`✅ ${receiver}.${methodName} → ${access.member.className} at ${access.member.file}:${access.member.line}`);
                                return labelLocation(access.member.file, access.member.line, methodName); // #690
                            }
                        }
                    }

                    // Typed variable member: st.GetValue() where st is declared as "st StringTheory"
                    if (!isSelfParentChain) {
                        // (A variable chain is answered above by DottedAccessResolver, #652; when it names
                        // nothing, its last segment is still tried as a typed variable below.)

                        // #612: a receiver label may carry colons (`Relate:Cust`,
                        // `ThisListManager:Browse:1`); `\w+` kept only the last segment.
                        const structureNameMatch = beforeDot.match(/([\w:]+)\s*$/);
                        if (structureNameMatch) {
                            const structureName = structureNameMatch[1];

                            // (#611: a CLASS receiver's member is answered above by DottedAccessResolver, #651.)

                            // Pass position.line so resolveVariableType can also check procedure
                            // parameters (e.g. `*WindowInfo Info`). Issue #215.
                            const typeInfo = await this.memberLocator.resolveVariableType(structureName, tokens, document, position.line);
                            const classType = typeInfo?.typeName ?? this.findVariableType(tokens, structureName, position.line, document);
                            if (classType) {
                                logger.info(`Variable "${structureName}" is type "${classType}", looking for member "${methodName}"`);
                                // #125 — arg-classification overlay: when the typed-var call has
                                // overloaded candidates in the current file, classify the args and
                                // pick the matching overload. Falls through to paramCount-only on
                                // empty candidates or matchedAll fallback (preserves UX for cross-
                                // file classes / un-disambiguatable calls).
                                if (hasParentheses) {
                                    const argClassifyResult = await this.tryArgClassifyResolve(
                                        tokens, document, classType, methodName, position.line);
                                    if (argClassifyResult) {
                                        logger.info(`✅ Arg-classify resolved typed-var "${methodName}" in "${classType}" to line ${argClassifyResult.range.start.line}`);
                                        return argClassifyResult;
                                    }
                                }
                                const paramCount = hasParentheses
                                    ? countCallArgumentsAt(document, position.line, methodName) // #999
                                    : undefined;
                                const result = await this.findClassMemberInType(tokens, classType, methodName, document, paramCount);
                                if (result) {
                                    logger.info(`✅ Found typed variable member "${methodName}" in "${classType}"`);
                                    return result;
                                }
                            }
                        }
                    }
                }
            }

            // ✅ #211 DO routine reference: F12 on routine name in `DO RoutineName` → ROUTINE label
            // #320: shared DO_ROUTINE pattern — the old inline \w+ stopped at ':' so
            // `DO Menu::MENUBAR1` captured only "Menu", silently skipping this route
            // (a fallback happened to resolve it; hover/impl/F12 now converge on one pattern).
            const doRoutineMatch = line.match(ClarionPatterns.DO_ROUTINE);
            if (doRoutineMatch) {
                const routineName = doRoutineMatch[1];
                if (routineName.toLowerCase() === word.toLowerCase()) {
                    const routineStart = line.indexOf(routineName, line.toUpperCase().indexOf('DO'));
                    const routineEnd = routineStart + routineName.length;
                    if (position.character >= routineStart && position.character <= routineEnd) {
                        logger.info(`F12 on routine reference: DO ${routineName} — looking for ROUTINE label`);
                        const routineLocation = this.findRoutineDefinition(routineName, document, position, tokens);
                        if (routineLocation) {
                            logger.info(`✅ Found ROUTINE '${routineName}' definition`);
                            return routineLocation;
                        }
                    }
                }
            }

            // ✅ IMPLEMENTS(InterfaceName) navigation: F12 on interface name → INTERFACE declaration
            const implementsMatch = line.match(/\bIMPLEMENTS\s*\(\s*(\w+)\s*\)/gi);
            if (implementsMatch) {
                for (const match of implementsMatch) {
                    const nameMatch = match.match(/\bIMPLEMENTS\s*\(\s*(\w+)\s*\)/i);
                    if (nameMatch) {
                        const ifaceName = nameMatch[1];
                        const nameStart = line.indexOf(ifaceName, line.indexOf(match));
                        const nameEnd = nameStart + ifaceName.length;
                        if (position.character >= nameStart && position.character <= nameEnd) {
                            logger.info(`F12 on IMPLEMENTS(${ifaceName}) — looking for INTERFACE declaration`);
                            const ifaceLocation = await this.findInterfaceDeclaration(ifaceName, document, tokens);
                            if (ifaceLocation) {
                                logger.info(`✅ Found INTERFACE '${ifaceName}' declaration`);
                                return ifaceLocation;
                            }
                        }
                    }
                }
            }

            // ✅ 3-part method implementation: ClassName.InterfaceName.MethodName PROCEDURE
            // When cursor is on the InterfaceName segment, navigate to the INTERFACE declaration
            const threePartMatch = line.match(/^([\w:]+)\.([\w:]+)\.([\w:]+)\s+(?:PROCEDURE|FUNCTION)/i);
            if (threePartMatch) {
                const [, clsName, ifacePart, methodPart] = threePartMatch;
                const ifaceStart = line.indexOf(ifacePart, clsName.length + 1);
                const ifaceEnd = ifaceStart + ifacePart.length;
                if (position.character >= ifaceStart && position.character <= ifaceEnd) {
                    logger.info(`F12 on interface name in 3-part method: ${ifacePart}`);
                    const ifaceLocation = await this.findInterfaceDeclaration(ifacePart, document, tokens);
                    if (ifaceLocation) return ifaceLocation;
                }
            }

            // Check if this is a procedure call in CODE (e.g., "MyProcedure()" or "ProcessOrder(param)")
            // OR if this is inside a START() call (e.g., "START(ProcName, ...)")
            // Navigate to the MAP declaration or PROCEDURE implementation
            //
            // The weak `SORT(Queue, CompareProc)` argument shape is deliberately NOT admitted
            // here. It would answer ahead of the parameter, label and symbol tiers below, and a
            // bare argument naming an in-scope variable IS that variable — the language reads
            // it as the nearest declaration in scope, and reaches a same-named procedure only
            // through `Name()`. It is retried after those tiers instead; see the second call to
            // this method further down.
            // #967: a call the built-in takes by its argument count, and no procedure of the program
            // does (`CLIP(T)` beside a user `Clip(STRING,LONG)`), is the built-in: nothing to open.
            if (await this.userPrototypes.builtinByArgumentCount(word, line, wordRange.start.character, document)) {
                return null;
            }

            const strongProcedureCall = await this.resolveProcedureCallDefinition(
                word, document, position, line, tokens, wordRange, false);
            if (strongProcedureCall) {
                return strongProcedureCall.location;
            }

            // #963: `N(...)` with no procedure N found above is the built-in, whatever data of that
            // name is in scope (the compiler's reading: `S = CLIP(S)` beside `Clip LONG`). Only a
            // procedure the symbol lookup knows (the procedure index) may still answer.
            if (isBuiltinCallAt(documentLines(document), position.line, position.character, word)) {
                const procedure = await this.symbolFinder.findSymbol(word, document, position);
                if (procedure && (procedure.type === 'PROCEDURE' || procedure.type === 'FUNCTION')) {
                    return Location.create(procedure.location.uri, {
                        start: { line: procedure.location.line, character: procedure.location.character },
                        end: { line: procedure.location.line, character: procedure.location.character + procedure.token.value.length }
                    });
                }
                return null;
            }

            // Check if this is a method implementation line (e.g., "StringTheory.Construct PROCEDURE")
            // and navigate to the declaration in the CLASS
            const methodImplMatch = line.match(ClarionPatterns.METHOD_IMPLEMENTATION_STRICT);
            if (methodImplMatch) {
                const parts = ClarionPatterns.getMethodImplParts(line);
                const className = parts?.className ?? methodImplMatch[1];
                // For 3-part (Class.Interface.Method), use the actual method name
                const methodName = parts?.methodName ?? methodImplMatch[2];
                
                logger.info(`🔍 Detected method implementation line: ${className}.${parts?.interfaceName ? parts.interfaceName + '.' : ''}${methodName}`);
                
                // Check if cursor is on the class, interface, or method name segment
                const classStart = line.indexOf(className);
                const classEnd = classStart + className.length;
                const methodStart = line.indexOf(methodName, classEnd);
                const methodEnd = methodStart + methodName.length;
                
                logger.info(`Cursor at ${position.character}, class range [${classStart}-${classEnd}], method range [${methodStart}-${methodEnd}]`);
                
                if ((position.character >= classStart && position.character <= classEnd) ||
                    (position.character >= methodStart && position.character <= methodEnd)) {
                    logger.info(`F12 on method implementation: ${className}.${methodName}`);
                    
                    // Count parameters from the implementation signature, read whole (#1001: a
                    // header continued with `|`)
                    const header = logicalLineOf(document, position.line);
                    const paramCount = ClarionPatterns.countParameters(header);
                    logger.info(`Method implementation has ${paramCount} parameters`);

                    // For 3-part methods (Class.Interface.Method), the declaration is in the INTERFACE, not the CLASS
                    if (parts?.interfaceName) {
                        const ifaceMethodInfo = this.overloadResolver.findInterfaceMethodDeclaration(
                            parts.interfaceName, methodName, document, tokens, paramCount, header
                        );
                        if (ifaceMethodInfo) {
                            logger.info(`✅ Found interface method declaration at ${ifaceMethodInfo.file}:${ifaceMethodInfo.line}`);
                            return labelLocation(ifaceMethodInfo.file, ifaceMethodInfo.line, methodName) /* #690 */;
                        }
                    }
                    
                    const declInfo = this.overloadResolver.findMethodDeclaration(className, methodName, document, tokens, paramCount, header);
                    if (declInfo) {
                        logger.info(`✅ Found method declaration at ${declInfo.file}:${declInfo.line} with ${declInfo.paramCount} parameters`);
                        return labelLocation(declInfo.file, declInfo.line, methodName) /* #690 */;
                    } else {
                        logger.info(`❌ No method declaration found for ${className}.${methodName}`);
                    }
                }
            }

            // Check if this is a MAP procedure/function implementation line (e.g., "ProcessOrder PROCEDURE" or "ProcessOrder FUNCTION")
            // Navigate to the MAP declaration
            const tokenAtPosition = tokens.find(t =>
                t.line === position.line &&
                t.subType === TokenType.GlobalProcedure
            );
            
            logger.info(`Tokens on line ${position.line}: ${TokenHelper.findTokens(tokens, { line: position.line }).map(t => `type=${t.type}, subType=${t.subType}, value="${t.value}", label="${t.label}"`).join('; ')}`);
            logger.info(`Token at position with GlobalProcedure subtype: ${tokenAtPosition ? `YES (label="${tokenAtPosition.label}")` : 'NO'}`);
            
            if (tokenAtPosition && tokenAtPosition.label) {
                logger.info(`🔍 Detected procedure implementation: ${tokenAtPosition.label}`);
                logger.info(`F12 navigating from implementation to MAP declaration for: ${tokenAtPosition.label}`);

                // Pass implementation signature for overload resolution, read whole (#962: a
                // header continued with `|`)
                const mapDecl = this.mapResolver.findMapDeclaration(tokenAtPosition.label, tokens, document, logicalLineOf(document, position.line));
                if (mapDecl) {
                    logger.info(`✅ Found MAP declaration at line ${mapDecl.range.start.line}`);
                    return mapDecl;
                } else {
                    logger.info(`❌ MAP declaration not found in current file for ${tokenAtPosition.label}`);
                    
                    // Check if this file has a MEMBER header, indicating it's part of another file
                    const memberToken = resolveMemberHeaderTokenForUri(tokens, document.uri);
                    
                    if (memberToken) {
                        logger.info(`✅ Found MEMBER token at line ${memberToken.line}: value="${memberToken.value}", referencedFile="${memberToken.referencedFile}"`);
                    } else {
                        logger.info(`❌ No MEMBER token found with referencedFile in first 5 lines`);
                        // Debug: Show all tokens in first 5 lines
                        const firstTokens = TokenHelper.findTokensInHeader(tokens, 5);
                        logger.info(`Debug: Found ${firstTokens.length} tokens in first 5 lines:`);
                        firstTokens.forEach(t => {
                            logger.info(`  Line ${t.line}: type=${t.type}, value="${t.value}", referencedFile="${t.referencedFile || 'undefined'}"`);
                        });
                    }
                    
                    if (memberToken?.referencedFile) {
                        logger.info(`File has MEMBER('${memberToken.referencedFile}'), searching parent file for MAP declaration`);
                        
                        const localScope = getLocalMapScope(document.uri);
                        // Use CrossFileResolver to find MAP declaration
                        const memberResult = await this.crossFileResolver.findMapDeclarationInMemberFile(
                            tokenAtPosition.label,
                            memberToken.referencedFile,
                            document,
                            logicalLineOf(document, position.line), // #962
                            localScope?.containingProcedure
                        );
                        if (memberResult) {
                            return memberResult.location;
                        }
                    }
                }
            }

            // Check if this is a structure field reference (either dot notation or prefix notation)
            const structureFieldDefinition = await this.findStructureFieldDefinition(word, document, position);
            if (structureFieldDefinition) {
                return structureFieldDefinition;
            }

            // Check if word is a parameter of the containing procedure.
            // Parameters live in the PROCEDURE() signature, not at column 0, so findAllLabelCandidates
            // cannot find them. SymbolFinderService.findParameter parses the signature line.
            const scopeInfo = this.scopeAnalyzer.getTokenScope(document, position);
            const containingProc = scopeInfo?.containingProcedure;
            if (containingProc) {
                const paramResult = this.symbolFinder.findParameter(word, document, containingProc);
                if (paramResult) {
                    return Location.create(paramResult.location.uri, {
                        start: { line: paramResult.location.line, character: paramResult.location.character },
                        end: { line: paramResult.location.line, character: paramResult.location.character }
                    });
                }

                // For MethodImplementation scope, also check outer GlobalProcedure parameters.
                // A local class method can access the parameters of the procedure that declares the class.
                if (containingProc.subType === TokenType.MethodImplementation) {
                    const outerProcs = tokens.filter(t =>
                        TokenHelper.isProcedureOrFunction(t) &&
                        t.subType === TokenType.GlobalProcedure
                    );
                    for (const gp of outerProcs) {
                        const outerParamResult = this.symbolFinder.findParameter(word, document, gp);
                        if (outerParamResult) {
                            return Location.create(outerParamResult.location.uri, {
                                start: { line: outerParamResult.location.line, character: outerParamResult.location.character },
                                end: { line: outerParamResult.location.line, character: outerParamResult.location.character }
                            });
                        }
                    }
                }
            }

            // First, check if this is a reference to a label in the current document
            // Get ALL label candidates and filter by scope using ScopeAnalyzer
            const labelCandidates = this.symbolResolver.findAllLabelCandidates(word, document, tokens);
            if (labelCandidates.length > 0) {
                logger.info(`Found ${labelCandidates.length} label candidates for ${word}, filtering by scope...`);
                
                // Filter candidates by scope accessibility
                const accessibleLabels: Location[] = [];
                for (const candidate of labelCandidates) {
                    // Self-exclusion (#330): the label under the cursor is not a
                    // navigation target — skipping it lets the later tiers run,
                    // most importantly MAP declaration → implementation (incl.
                    // MODULE('x.dll') re-declarations hopping cross-project).
                    if (candidate.range.start.line === position.line &&
                        position.character >= candidate.range.start.character &&
                        position.character <= candidate.range.end.character) {
                        logger.info(`⏭️ Label at line ${candidate.range.start.line} is the cursor's own token — deferring to later tiers`);
                        continue;
                    }
                    const canAccess = this.scopeAnalyzer.canAccess(
                        position,
                        candidate.range.start,
                        document,
                        document  // Same document
                    );

                    if (canAccess) {
                        accessibleLabels.push(candidate);
                        logger.info(`✅ Label at line ${candidate.range.start.line} is accessible`);
                    } else {
                        logger.info(`❌ Label at line ${candidate.range.start.line} is out of scope`);
                    }
                }
                
                if (accessibleLabels.length > 0) {
                    // Sort by scope priority: routine > procedure > module > global
                    // This ensures shadowing works correctly (innermost scope wins)
                    accessibleLabels.sort((a, b) => {
                        const aScopeInfo = this.scopeAnalyzer.getTokenScope(document, a.range.start);
                        const bScopeInfo = this.scopeAnalyzer.getTokenScope(document, b.range.start);
                        
                        const scopePriority = (scopeType: string) => {
                            switch (scopeType) {
                                case 'routine': return 4;
                                case 'procedure': return 3;
                                case 'module': return 2;
                                case 'global': return 1;
                                default: return 0;
                            }
                        };
                        
                        const aPriority = scopePriority(aScopeInfo?.type || 'global');
                        const bPriority = scopePriority(bScopeInfo?.type || 'global');
                        
                        // Higher priority first (routine before procedure, etc.)
                        return bPriority - aPriority;
                    });
                    
                    return accessibleLabels[0];
                }
                
                logger.info(`No accessible labels found - all ${labelCandidates.length} candidates are out of scope`);
                // Don't return null yet - continue to check other resolution methods
            }

            // #360: between-phase cancellation checkpoint. Cheap early-out if the
            // user has already given up before the heaviest phase. (Deep cancellation
            // INSIDE the resolver — for the case where one phase blocks for tens of
            // seconds — is the phase-2 fix once instrumentation names the tier.)
            if (token?.isCancellationRequested) { trace.cancelled = true; return null; }

            // Next, check if this is a reference to a variable or other symbol
            // Do this BEFORE checking MAP procedure implementations to avoid false positives
            // #360: findSymbolDefinition is the prime 38s suspect ("runs for minutes
            // on large solutions" per the fast-path guard above) — time it explicitly.
            // #362 — decisive probe: how many procedure-index hits does this symbol
            // have? A cross-file library proc (NetDebugTrace) should be >0 so the
            // findSymbol proc fast-path fires and skips the ~15s sibling walk; a 0
            // here means the index never captured it (the real bug is upstream).
            if (!word.includes('.') && !word.includes(':')) {
                trace.procIndexHits = StructureDeclarationIndexer.getInstance().findProcedure(word).length;
            }

            trace.route = 'symbolDefinition';
            const symbolDefinition = await trace.time('symbolDefinition',
                () => this.findSymbolDefinition(word, document, position));
            if (symbolDefinition) {
                return symbolDefinition;
            }

            // A procedure named as a bare argument — `SORT(Queue, CompareRows)`. Resolved
            // HERE rather than with the other procedure forms above, because every tier
            // between the two call sites answers for a declaration that shadows it: a
            // parameter, an in-scope label (already sorted innermost-first), a cross-file
            // symbol. Reaching this line means none of them claimed the word, so a procedure
            // of that name is what the reference means.
            trace.route = 'argumentReference';
            const argumentProcedureCall = await this.resolveProcedureCallDefinition(
                word, document, position, line, tokens, wordRange, true);
            if (argumentProcedureCall) {
                return argumentProcedureCall.location;
            }

            // Check if we're inside a MAP block and the word is a procedure declaration
            // Navigate to the PROCEDURE implementation
            // Guard: skip if cursor is inside a PROCEDURE parameter list (word is a parameter type, not a call)
            const isInsideProcSignature = /\b(?:PROCEDURE|FUNCTION)\s*\(/i.test(line) && (() => { // #247
                const parenOpen = line.indexOf('(', line.search(/\b(?:PROCEDURE|FUNCTION)\s*\(/i));
                const parenClose = line.lastIndexOf(')');
                return parenOpen >= 0 && position.character > parenOpen && position.character <= parenClose;
            })();
            const mapProcImpl = !isInsideProcSignature && this.mapResolver.findProcedureImplementation(word, tokens, document, position, line,
                this.tokenCache.getStructure(document)); // #258: reuse cached structure
            if (mapProcImpl) {
                return mapProcImpl;
            }

            // ✅ Check if we're ON a declaration (method declaration in class or MAP procedure declaration)
            // If so, return null - we're already at the definition, no navigation needed
            // This check must come AFTER MAP navigation checks so MAP declarations can navigate to implementations
            // VSCode won't show an error for this case
            if (this.isOnDeclaration(line, position, word)) {
                return null;
            }

            // Next, check if this is a reference to a Clarion structure (queue, window, view, etc.)
            trace.route = 'structureDefinition';
            const structureDefinition = await trace.time('structureDefinition',
                () => this.findStructureDefinition(word, document, position));
            if (structureDefinition) {
                return structureDefinition;
            }

            // Check if word is a CLASS/INTERFACE/QUEUE/GROUP type name via the structure index.
            // The SDI is pre-built on solution load and is O(1) per lookup — check it BEFORE
            // walking the include chain (findTypeInIncludes) which can be slow on large solutions.
            trace.route = 'classTypeDefinition';
            const classLocation = await trace.time('classTypeDefinition',
                () => this.findClassTypeDefinition(word, document));
            if (classLocation) {
                return classLocation;
            }

            // Check if this word is a type name (QUEUE/GROUP/etc) declared in an INCLUDE file
            // Handles F12 on type names in LIKE(TypeName), QUEUE(TypeName), etc.
            // Fallback for types not covered by the SDI (e.g. not yet indexed).
            // #360: an include-chain walk — potential 38s culprit on large solutions.
            trace.route = 'typeInIncludes';
            trace.fallbackEntered = true;
            const typeDefInIncludes = await trace.time('typeInIncludes',
                () => this.findTypeInIncludes(word, document));
            if (typeDefInIncludes) {
                return typeDefInIncludes;
            }

            // Finally, check if this is a file reference
            // This is the lowest priority - only look for files if no local definitions are found
            if (this.fileResolver.isLikelyFileReference(word, document, position, tokens)) {
                trace.route = 'fileReference';
                return await trace.time('fileReference',
                    () => this.fileResolver.findFileDefinition(word, document.uri));
            }

            return null;
        } catch (error) {
            logger.error(`Error providing definition: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        } finally {
            trace.cancelled = trace.cancelled || (token?.isCancellationRequested ?? false);
            trace.emitIfSlow();
        }
    }

    /**
     * F12 for a procedure call or reference: the MAP declaration, or the implementation
     * when the cursor is already on that declaration.
     *
     * Returns `{ location }` when it has taken responsibility for the word — including
     * `{ location: null }` for "this is a procedure and there is nowhere to go", which
     * must not fall through to the tiers below — and `null` when it has not, so the
     * caller continues down its ladder.
     *
     * `allowArgumentReference` admits the weak `SORT(Queue, CompareProc)` shape. The
     * caller passes false above the variable tiers and true below them, which is what
     * keeps an in-scope declaration ahead of a same-named procedure.
     */
    private async resolveProcedureCallDefinition(
        word: string,
        document: TextDocument,
        position: Position,
        line: string,
        tokens: Token[],
        wordRange: Range | undefined,
        allowArgumentReference: boolean
    ): Promise<{ location: Definition | null } | null> {
        const detection = ProcedureCallDetector.isProcedureCallOrReference(document, position, wordRange);

        logger.info(`🔍 Checking for procedure call: word="${word}", isProcedure=${detection.isProcedure}, isStartCall=${detection.isStartCall}, isArgumentReference=${detection.isArgumentReference}, allowArgumentReference=${allowArgumentReference}, line="${line.trim()}"`);

        if (!detection.isProcedure) {
            return null;
        }
        if (detection.isArgumentReference !== allowArgumentReference) {
            return null;
        }

        logger.info(`🔍 Detected potential procedure ${ProcedureCallDetector.getDetectionMessage(word, detection.isStartCall)}`);

        // Count parameters for overload resolution
        const paramCount = countParametersInCall(line, word);
        logger.info(`Procedure call has ${paramCount} parameters`);

        // First, try to find MAP declaration in current file
        const mapFound: { prototypes?: number } = {};
        const mapDecl = this.mapResolver.findMapDeclaration(word, tokens, document, line, undefined, mapFound);

        // Check if we're already AT the MAP declaration - if so, jump to implementation instead
        if (mapDecl &&
            mapDecl.uri === document.uri &&
            mapDecl.range.start.line === position.line) {
            logger.info(`📍 Already at MAP declaration for ${word} - finding implementation instead`);

            // Navigate to implementation (like Ctrl+F12 would do)
            const implLocation = await this.mapResolver.findProcedureImplementation(
                word,
                tokens,
                document,
                position,
                line, // Pass declaration signature for overload matching
                this.tokenCache.getStructure(document) // #258: reuse cached structure
            );

            if (implLocation) {
                logger.info(`✅ Found implementation at line ${implLocation.range.start.line}`);
                return { location: implLocation };
            }
            logger.info(`❌ No implementation found for MAP declaration: ${word}`);
            return { location: null };
        }

        // #948 — each tier below finds the first prototype of the name, or the one the kinds of
        // the arguments tell apart. The declared types of the call's arguments pick among the
        // overloads, as they do for hover and Go to Implementation.
        const call: CallSite = { document, tokens, position, line };
        const pickedOr = async (found: Location, known: Parameters<typeof pickedPrototypeAt>[5]): Promise<Location> =>
            (await pickedPrototypeAt(this.mapResolver, word, found.uri, found.range.start.line, call, known))?.location ?? found;

        if (mapDecl) {
            logger.info(`✅ Found MAP declaration for procedure call: ${word}`);
            return { location: await pickedOr(mapDecl, { prototypes: mapFound.prototypes }) };
        }

        // If not found locally and file has MEMBER, check parent file's MAP
        const memberToken = resolveMemberHeaderTokenForUri(tokens, document.uri);

        if (memberToken?.referencedFile) {
            logger.info(`File has MEMBER('${memberToken.referencedFile}'), checking parent MAP for ${word}`);

            const localScope = getLocalMapScope(document.uri);
            const memberResult = await this.crossFileResolver.findMapDeclarationInMemberFile(
                word,
                memberToken.referencedFile,
                document,
                line,
                localScope?.containingProcedure
            );
            if (memberResult) {
                logger.info(`✅ Found MAP declaration in MEMBER file for procedure call: ${word}`);
                return { location: await pickedOr(memberResult.location, { prototypes: memberResult.prototypes }) };
            }
        }

        // #649 — a prototype in a file INCLUDEd in this module's or the MEMBER parent's MAP,
        // which the lookups above do not reach when it is bare (not in a MODULE block). The
        // same walk hover and Go to Implementation use. Not for the weak argument shape,
        // whose words are mostly ordinary variables (see ProcedureHoverResolver), and not for a
        // built-in, which hover and the unresolved-call check also skip (#374: a cold walk to
        // prove a certain miss).
        if (!detection.isArgumentReference && !BuiltinFunctionService.getInstance().isBuiltin(word)) {
            const includeHit = await this.mapResolver.findDeclarationInMapIncludes(word, document, tokens, true);
            if (includeHit) {
                const declLineText = includeHit.doc.getText({
                    start: { line: includeHit.declLine, character: 0 },
                    end: { line: includeHit.declLine, character: Number.MAX_SAFE_INTEGER }
                });
                const nameStart = Math.max(0, declLineText.toLowerCase().indexOf(word.toLowerCase()));
                logger.info(`✅ Found MAP-included declaration for procedure call: ${word}`);
                return {
                    location: await pickedOr(Location.create(includeHit.doc.uri, {
                        start: { line: includeHit.declLine, character: nameStart },
                        end: { line: includeHit.declLine, character: nameStart + word.length }
                    }), { prototypes: includeHit.overloaded === false ? 1 : undefined, declaring: { doc: includeHit.doc, tokens: includeHit.tokens } })
                };
            }
        }

        logger.info(`❌ No MAP declaration found for procedure call: ${word}`);
        return null;
    }

    /**
     * Finds the definition of a structure field reference
     * Handles both dot notation (Structure.Field) and prefix notation (PREFIX:Field)
     * Also handles class member access (self.Member or variable.Member)
     * Enhanced to support both structure labels and prefixes in usage
     */
    private async findStructureFieldDefinition(word: string, document: TextDocument, position: Position): Promise<Definition | null> {
        logger.info(`Looking for structure field definition: ${word}`);

        // Get tokens from cache
        const tokens = this.tokenCache.getTokens(document);

        // Get the current line text to analyze the context
        const line = document.getText({
            start: { line: position.line, character: 0 },
            end: { line: position.line, character: Number.MAX_VALUE }
        });
        
        // CRITICAL FIX: Check if this is a standalone word without prefix or structure notation
        // If it's a standalone word, we should not match structure fields
        // #327: a word that itself carries the qualifier (fused token shapes like
        // "LOC:Counter") is qualified by definition — the old line-text probe
        // looked for ':LOC:Counter' in the line and wrongly bailed on every
        // fused reference, making the prefix branch below unreachable.
        const wordIsQualified = word.includes(':') || word.includes('.');
        const isStandaloneWord = !wordIsQualified &&
            !line.includes(':' + word) && !line.includes('.' + word);

        // If this is a standalone word and not part of a qualified reference, skip structure field matching
        if (isStandaloneWord) {
            logger.info(`Skipping structure field matching for standalone word: ${word}`);
            return null;
        }

        // Check if this is a dot notation reference (Structure.Field or Complex:Structure:1.Field or self.Member)
        const dotIndex = line.lastIndexOf('.', position.character - 1);
        if (dotIndex > 0) {
            const beforeDot = line.substring(0, dotIndex).trim();
            const afterDot = line.substring(dotIndex + 1).trim();

            // Extract structure name and field name
            const structureMatch = beforeDot.match(/([\w:]+)\s*$/);
            const fieldMatch = afterDot.match(/^([\w:]+)/);
            
            if (structureMatch && fieldMatch) {
                const structureName = structureMatch[1];
                const fieldName = fieldMatch[1];
                
                // Check if cursor is on the structure name or the field name. On the field the word
                // arrives as the whole dotted name (`Widget.Notes`), so the field half is its last
                // segment - as the dot-access branch of provideDefinition already reads it.
                const wordField = word.includes('.') ? word.substring(word.lastIndexOf('.') + 1) : word;
                if (word.toLowerCase() === structureName.toLowerCase()) {
                    // Cursor is on structure name - find the structure declaration
                    logger.info(`Detected dot notation: cursor on structure "${structureName}" in ${structureName}.${fieldName}`);
                    return this.symbolResolver.findLabelDefinition(structureName, document, position, tokens);
                } else if (wordField.toLowerCase() === fieldName.toLowerCase()) {
                    // Cursor is on field name - find the field within the structure
                    logger.info(`Detected dot notation: cursor on field "${fieldName}" in ${structureName}.${fieldName}`);

                    // Check if this is self.Member - class member access
                    if (structureName.toLowerCase() === 'self') {
                        logger.info(`Detected self.${fieldName} - looking for class member`);
                        return this.findClassMember(tokens, fieldName, document, position.line);
                    }

                    // Multi-segment chain (e.g. obj.inner.error): resolve the final class of
                    // the chain prefix before the last dot, then resolve member on that class.
                    if (beforeDot.includes('.')) {
                        const chainedInfo = await this.chainedResolver.resolve(beforeDot, fieldName, document, position, undefined);
                        if (chainedInfo) {
                            logger.info(`Resolved chained field "${beforeDot}.${fieldName}" at ${chainedInfo.file}:${chainedInfo.line}`);
                            return labelLocation(chainedInfo.file, chainedInfo.line, fieldName); // #690
                        }
                        const finalClass = await this.chainedResolver.resolveFinalClassName(beforeDot, document, position);
                        if (finalClass) {
                            logger.info(`Resolved chain prefix "${beforeDot}" to class "${finalClass}" for field "${fieldName}"`);
                            const chainedResult = await this.findClassMemberInType(tokens, finalClass, fieldName, document);
                            if (chainedResult) {
                                return chainedResult;
                            }
                        }
                    }

                    // Try to find as a typed variable (e.g., otherValue.value where otherValue is StringTheory)
                    // Pass position.line to also resolve procedure parameters. Issue #215.
                    const typeInfo = await this.memberLocator.resolveVariableType(structureName, tokens, document, position.line);
                    const classType = typeInfo?.typeName ?? this.findVariableType(tokens, structureName, position.line, document);
                    if (classType) {
                        logger.info(`Variable ${structureName} is of type ${classType}, looking for member ${fieldName}`);
                        const result = await this.findClassMemberInType(tokens, classType, fieldName, document);
                        if (result) {
                            return result;
                        }
                    }

                    // Find the structure definition - handle complex structure names
                    const structureTokens = TokenHelper.findLabels(tokens, structureName);

                    if (structureTokens.length > 0) {
                        // Find the field within the structure
                        const local = await this.findFieldInStructure(tokens, structureTokens[0], fieldName, document, position);
                        if (local) return local;
                    }

                    // A structure declared in another file - a dictionary FILE in an include, a
                    // GROUP,TYPE in a header - is reached the way hover reaches it, so the two
                    // name the same declaration. A same-named plain field in this file (`Widget LONG`
                    // beside `Notes LIKE(Widget.Notes)`) opens no structure and answered nothing above.
                    return this.findFieldInIndexedStructure(structureName, fieldName, document);
                }
            }
        }

        // #327: the former PREFIX:Field branch here was deleted as provably-dead
        // code. It extracted the qualifier from LINE TEXT (substring before the
        // last colon — a mid-line `X = LOC:Counter` yielded "X = LOC"), and its
        // terminal `findFieldInStructure` call could never return a field under
        // any shape: tier 1 compares `structureParent.parent.value` (the
        // ENCLOSING SCOPE token, e.g. PROCEDURE) against the structure label,
        // and tier 2 requires `start > 0` — but labels sit at column 0 by
        // language rule. PREFIX:Field references resolve downstream instead:
        // SymbolDefinitionResolver.findAllLabelCandidates (qualifier-validated,
        // #265) and SymbolFinderService.findPrefixedField — pinned by the
        // qualified-access tests in HoverF12.VariableAgreement.test.ts and
        // DefinitionProvider.QualifiedShapes327.test.ts.
        return null;
    }

    /**
     * F12 on the field of `Structure.Field` where Structure is declared in another file. The
     * declaring file comes from the structure index through resolveSdiDeclaration - the call field
     * hover makes (StructureFieldResolver.resolveStructureTypeFieldHover), with its preference for
     * the copy the document can see - and the field is searched inside that structure's own block.
     * For a FILE that block includes its RECORD.
     */
    private async findFieldInIndexedStructure(structureName: string, fieldName: string, document: TextDocument): Promise<Definition | null> {
        const filePath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const hit = await this.memberLocator.resolveSdiDeclaration(structureName, path.dirname(filePath), filePath);
        if (!hit) return null;

        const isColumn0Label = (t: Token, name: string) =>
            (t.type === TokenType.Label || t.type === TokenType.Variable) &&
            t.start === 0 &&
            t.value.toLowerCase() === name.toLowerCase();
        // The structure's label is one whose line opens a structure; its end bounds the search.
        let structureEnd: number | undefined;
        const owner = hit.tokens.find(t => {
            if (!isColumn0Label(t, structureName)) return false;
            const opener = hit.tokens.find(s => s.line === t.line && s.type === TokenType.Structure && s.finishesAt !== undefined);
            structureEnd = opener?.finishesAt;
            return structureEnd !== undefined;
        });
        if (!owner || structureEnd === undefined) return null;

        const field = hit.tokens.find(t => isColumn0Label(t, fieldName) && t.line > owner.line && t.line < structureEnd!);
        return field ? labelLocation(hit.filePath, field.line, fieldName) : null;
    }

    /**
     * Helper method to find a field within a structure
     */
    private async findFieldInStructure(
        tokens: Token[],
        structureToken: Token,
        fieldName: string,
        document: TextDocument,
        position?: Position
    ): Promise<Definition | null> {
        // First, try to find fields directly marked as structure fields
        let fieldTokens = tokens.filter(token =>
            token.type === TokenType.Label &&
            token.value.toLowerCase() === fieldName.toLowerCase() &&
            token.isStructureField === true &&
            token.structureParent?.parent?.value.toLowerCase() === structureToken.value.toLowerCase()
        );

        // If no fields found with the direct approach, try a more flexible approach
        if (fieldTokens.length === 0) {
            // Find the structure token that follows this label
            const structureIndex = tokens.indexOf(structureToken);
            let structureDefToken: Token | undefined;

            // Look for the structure definition after the label
            for (let i = structureIndex + 1; i < tokens.length; i++) {
                const token = tokens[i];
                if (token.type === TokenType.Structure) {
                    structureDefToken = token;
                    break;
                }

                // If we hit another label or we've moved past the structure definition, stop looking
                if (token.type === TokenType.Label ||
                    (token.value.trim().length > 0 && !this.isStructureToken(token))) {
                    break;
                }
            }

            if (structureDefToken) {
                // Find the end of this structure
                const endLine = structureDefToken.finishesAt || Number.MAX_VALUE;

                // Look for field labels within this structure's range.
                //
                // #475: this used to also require `token.start > 0`, on the theory that
                // "fields are indented". They are not - a field label sits at column 0 by
                // language rule, exactly like the structure's own label. The note further
                // up this file already records that as the reason the old PREFIX:Field
                // branch here was dead code. So the test excluded every FILE field and
                // this tier could never return one: F12 on the field half of a dotted
                // reference (`Customer.Name`) resolved nothing at all.
                //
                // Nothing is lost by dropping it. The structure's own label is already
                // excluded by `line > structureDefToken.line`, and the upper bound keeps
                // the match inside this structure - which is what stops `Orders.ID`
                // binding to the `ID` of an earlier FILE.
                fieldTokens = tokens.filter(token =>
                    token.type === TokenType.Label &&
                    token.value.toLowerCase() === fieldName.toLowerCase() &&
                    token.line > structureDefToken!.line &&
                    token.line < endLine
                );
            }
        }

        if (fieldTokens.length > 0) {
            logger.info(`Found ${fieldTokens.length} occurrences of field ${fieldName} in structure ${structureToken.value}`);

            // If we have a position, try to find the field in the current context first
            if (position) {
                const currentLine = position.line;

                // Find the current procedure/method context
                const currentContext = this.findCurrentContext(tokens, currentLine);
                if (currentContext) {
                    logger.info(`Current context: ${currentContext.value} (${currentContext.line}-${currentContext.finishesAt})`);

                    // First, try to find the field within the current context
                    const contextFields = fieldTokens.filter(token =>
                        token.line >= currentContext.line &&
                        (currentContext.finishesAt === undefined || token.line <= currentContext.finishesAt)
                    );

                    if (contextFields.length > 0) {
                        logger.info(`Found field ${fieldName} in current context ${currentContext.value}`);
                        const fieldToken = contextFields[0];

                        // Return the location of the field definition in the current context
                        return Location.create(document.uri, {
                            start: { line: fieldToken.line, character: 0 },
                            end: { line: fieldToken.line, character: fieldToken.value.length }
                        });
                    }
                }
            }

            // If we couldn't find the field in the current context, return the first occurrence
            const fieldToken = fieldTokens[0];
            logger.info(`Using first occurrence of field ${fieldName} at line ${fieldToken.line}`);

            // Return the location of the field definition
            return Location.create(document.uri, {
                start: { line: fieldToken.line, character: 0 },
                end: { line: fieldToken.line, character: fieldToken.value.length }
            });
        }

        return null;
    }

    /**
     * Find the current procedure/method context for a given line
     */
    private findCurrentContext(tokens: Token[], currentLine: number): Token | undefined {
        // Issue #233 Stage 2: use the canonical resolver's innermost scope (procedure / method
        // impl / routine). Replaces the former FIRST-match scan, which only matched the bare
        // TokenType.Procedure subtype (missing GlobalProcedure / MethodImplementation) and had a
        // CLASS-with-dot branch that never fired (a CLASS token's value is 'CLASS').
        return ScopeResolver.forTokens(tokens).resolveScopeAt(currentLine).token ?? undefined; // #711
    }

    /**
     * Finds the definition of a Clarion structure (queue, window, view, etc.)
     */
    private async findStructureDefinition(word: string, document: TextDocument, position: Position): Promise<Definition | null> {
        logger.info(`Looking for structure definition: ${word}`);

        // Get tokens from cache
        const tokens = this.tokenCache.getTokens(document);

        // Get the line to check context
        const line = document.getText({
            start: { line: position.line, character: 0 },
            end: { line: position.line, character: Number.MAX_VALUE }
        });
        
        // CRITICAL FIX: Check if this is a standalone word without prefix or structure notation
        // If it's a standalone word, we should not match structure fields
        const isStandaloneWord = !line.includes(':' + word) && !line.includes('.' + word);
        logger.info(`Is standalone word in structure definition: ${isStandaloneWord}, line: "${line}"`);

        // Look for a label token that matches the word (structure definitions are labels in column 1)
        const labelTokens = TokenHelper.findLabels(tokens, word);

        if (labelTokens.length > 0) {
            logger.info(`Found ${labelTokens.length} label tokens for ${word}`);

            // Find the structure token that follows the label
            for (const labelToken of labelTokens) {
                const labelIndex = tokens.indexOf(labelToken);

                // Look for a structure token after the label
                for (let i = labelIndex + 1; i < tokens.length; i++) {
                    const token = tokens[i];
                    if (token.type === TokenType.Structure) {
                        logger.info(`Found structure ${token.value} for label ${labelToken.value} at line ${token.line}`);

                        // Return the location of the structure definition
                        return Location.create(document.uri, {
                            start: { line: labelToken.line, character: 0 },
                            end: { line: labelToken.line, character: labelToken.value.length }
                        });
                    }

                    // If we hit another label or we've moved past the structure definition, stop looking
                    if (token.type === TokenType.Label ||
                        (token.value.trim().length > 0 && !this.isStructureToken(token))) {
                        break;
                    }
                }
            }
        }

        // If we didn't find a label token, look for a structure token with a matching name
        const structureTokens = tokens.filter(token =>
            token.type === TokenType.Structure &&
            token.parent &&
            token.parent.value.toLowerCase() === word.toLowerCase()
        );

        if (structureTokens.length > 0) {
            logger.info(`Found ${structureTokens.length} structure tokens for ${word}`);
            const token = structureTokens[0];

            // Return the location of the structure definition
            return Location.create(document.uri, {
                start: { line: token.line, character: token.start },
                end: { line: token.line, character: token.start + token.value.length }
            });
        }

        return null;
    }

    /**
     * Finds the definition of a variable or other symbol
     */
    /**
     * Checks if a token is a structure token
     */
    private isStructureToken(token: Token): boolean {
        return token.type === TokenType.Structure;
    }

    // #360/#361 — F12 (findSymbolDefinition) on a symbol in a big PROGRAM file walks
    // findSymbol's tier cascade + the parent/include chains: ~15s cold for a NetTalk
    // proc (NetDebugTrace) on CommonLib.clw. Cache the RESULT per (uri, word, line),
    // invalidated by the cross-file epoch (the #340 watcher / #355 drift path), so a
    // repeat F12 on the same call site is instant. Keyed by line (not scope) so the
    // #330 self-exclusion — which is position-specific — stays correct per call site.
    //
    // #945 — the epoch moves on a watched-file event, and a file can change without one: an
    // edit in the editor, a change on disk nothing reported. So a kept answer is given again
    // only while the asking document has the version it was worked out for and every other
    // file it points into is as it was then (symDefTargetStamp). Two things stay until the
    // epoch moves: an answer of "not found", and an answer whose word has since been
    // declared nearer, in another file than the one remembered.
    private symDefCache = new Map<string, { result: Definition | null; version: number; targets: SymDefTargetStamp[] }>();
    private symDefEpoch = -1;

    private async findSymbolDefinition(word: string, document: TextDocument, position: Position): Promise<Definition | null> {
        const epoch = getCrossFileEpoch();
        if (epoch !== this.symDefEpoch) {
            this.symDefCache.clear();
            this.symDefEpoch = epoch;
        }
        const cacheKey = `${document.uri.toLowerCase()}|${word.toLowerCase()}|${position.line}`;
        const kept = this.symDefCache.get(cacheKey);
        if (kept && kept.version === document.version && kept.targets.every(stamp => this.symDefTargetHolds(stamp))) {
            return kept.result;
        }
        // The editor's document is one object, changed in place by an edit, and the walk
        // yields: an answer worked out while the document or the epoch moved is of the text
        // before, and is handed back without being kept. The files the answer points into
        // are stamped after the walk, as they are then: what the walk itself read of them is
        // not on hand here, so a change to one of them while the walk ran is not seen by this.
        const version = document.version;
        const result = await this.findSymbolDefinitionUncached(word, document, position);
        if (document.version !== version || getCrossFileEpoch() !== epoch) {
            this.symDefCache.delete(cacheKey);
            return result;
        }
        const ownKey = TokenCache.canonicalKey(document.uri);
        const targets = (Array.isArray(result) ? result : result ? [result] : [])
            .filter(location => TokenCache.canonicalKey(location.uri) !== ownKey)
            .map(location => this.symDefTargetStamp(location.uri));
        this.symDefCache.set(cacheKey, { result, version: document.version, targets });
        return result;
    }

    /** #945 — what a file a kept answer points into looked like when the answer was worked out. */
    private symDefTargetStamp(uri: string): SymDefTargetStamp {
        const text = this.tokenCache.getDocumentText(uri);
        if (text !== null) return { uri, text };
        const dates = this.tokenCache.closedFileDates(uri);
        return dates ? { uri, text, dates } : { uri, text, mtimeMs: DefinitionProvider.fileDate(uri) };
    }

    /**
     * #945 — whether that file is still as it was: the same text in the editor for an open
     * one; for a closed one the dates the closed-file cache read it at (looked at once in a
     * short while, TokenCache.closedFileFreshMs), or the file's own date when that cache
     * never read it.
     */
    private symDefTargetHolds(stamp: SymDefTargetStamp): boolean {
        if (this.tokenCache.getDocumentText(stamp.uri) !== stamp.text) return false;
        if (stamp.text !== null) return true;
        return stamp.dates
            ? this.tokenCache.closedFileUnchanged(stamp.uri, stamp.dates)
            : DefinitionProvider.fileDate(stamp.uri) === stamp.mtimeMs;
    }

    /** The modified date of the file at `uri`; undefined when it cannot be looked at. */
    private static fileDate(uri: string): number | undefined {
        try {
            return fs.statSync(decodeURIComponent(uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\')).mtimeMs;
        } catch {
            return undefined;
        }
    }

    private async findSymbolDefinitionUncached(word: string, document: TextDocument, position: Position): Promise<Definition | null> {
        logger.info(`Looking for symbol definition: ${word}`);

        const tokens = this.tokenCache.getTokens(document);
        const structure = this.tokenCache.getStructure(document);
        const currentScope = TokenHelper.getInnermostScopeAtLine(structure, position.line) ?? undefined;

        // #265 — single source of truth: the same orchestrated tier walk the
        // hover side uses (parameter → routine-local → local incl. the Rule-4
        // declaring-procedure resolution → module → global → sibling MEMBER
        // modules → PRE:Field → stripped-prefix retries → procedure
        // declarations). The ~600-line hand-rolled walk this replaces predated
        // SymbolFinderService and had re-diverged from it (pre-Rule-4 broad
        // GlobalProcedure scan, its own prefix-validation variants).
        const symbolInfo = await this.symbolFinder.findSymbol(word, document, position, currentScope);
        if (symbolInfo) {
            // Self-exclusion (#330 regression fix, parity with the pre-#265
            // hand-rolled walk): a result that IS the token under the cursor is
            // not a navigation. Return null so the later tiers get their turn —
            // most importantly MAP-declaration → implementation, which is how
            // F12 on a MAP declaration (including MODULE('x.dll') DLL
            // re-declarations) hops to the implementing module. Hover keeps
            // identity results by design; only F12 excludes them.
            if (symbolInfo.location.uri === document.uri &&
                symbolInfo.location.line === position.line &&
                position.character >= symbolInfo.location.character &&
                position.character <= symbolInfo.location.character + symbolInfo.token.value.length) {
                logger.info(`⏭️ findSymbol resolved the cursor's own token — deferring to later tiers`);
            } else {
            const location = Location.create(symbolInfo.location.uri, {
                start: { line: symbolInfo.location.line, character: symbolInfo.location.character },
                end: { line: symbolInfo.location.line, character: symbolInfo.location.character + symbolInfo.token.value.length }
            });

            // Cross-file GLOBAL results keep the legacy scope-accessibility gate:
            // a global found in another file must be reachable from the cursor
            // position (a scope violation blocks — it does not fall through).
            // Module-scoped sibling-MEMBER results pass through untouched: that
            // finder is deliberately a last-resort locator (#319) and hover
            // surfaces it, so F12 must agree.
            if (location.uri !== document.uri && symbolInfo.scope.type === 'global') {
                const declPath = decodeURIComponent(location.uri.replace('file:///', '')).replace(/\//g, '\\');
                if (fs.existsSync(declPath)) {
                    // #937: a closed-file document; the scope check below asks its tokens.
                    const declDoc = this.tokenCache.closedFileDocumentFor(location.uri)
                        ?? this.tokenCache.closedFileDocument(location.uri, readSourceText(declPath));
                    const canAccess = this.scopeAnalyzer.canAccess(position, location.range.start, document, declDoc);
                    if (!canAccess) {
                        logger.info(`❌ SCOPE-CHECK: cross-file global "${word}" not accessible from cursor scope`);
                        return null;
                    }
                }
            }
            return location;
            }
        }

        // #374 — findSymbol's cheap tiers (locals/module/proc-index) had their
        // turn above; a built-in (LONGPATH, CLIP…) that reached this point
        // cannot be declared in the parent/include universe either, so skip the
        // cold cross-file walk below (the one-time ~12-20s first-ever build) —
        // it would only prove the miss the hard way. The cheap in-file label
        // fallback further down still runs.
        // #974: only where the built-in may be meant; `X = Today` names the program's own Today.
        const wordIsBuiltin = BuiltinFunctionService.getInstance().isBuiltin(word) &&
            mayBeBuiltinUse(documentLines(document), position.line, position.character, word);

        // MEMBER parent chain (including the parent's INCLUDE chain) — reaches
        // further than findSymbol's direct-parent global step.
        if (!wordIsBuiltin) {
            const varLocation = await this.memberLocator.findVariableInParentChain(word, document);
            if (varLocation) {
                logger.info(`✅ Found variable "${word}" via MemberLocatorService: ${varLocation.uri} line ${varLocation.range.start.line}`);
                return varLocation;
            }
        } else {
            logger.info(`⏭️ [#374] "${word}" is a built-in — skipping the parent-chain walk`);
        }

        // FILE/QUEUE/GROUP/RECORD label fallback: a column-0 label immediately
        // followed by a structure keyword (covers labels the scope walks miss,
        // e.g. structures declared past the module boundary in odd layouts).
        const colonIndex = word.lastIndexOf(':');
        const searchWord = colonIndex > 0 ? word.substring(colonIndex + 1) : word;
        const wordIsBare = !word.includes(':') && !word.includes('.');
        const labelToken = tokens.find(t =>
            t.type === TokenType.Label &&
            (t.value.toLowerCase() === word.toLowerCase() ||
             t.value.toLowerCase() === searchWord.toLowerCase()) &&
            t.start === 0
        );
        if (labelToken) {
            // #265: a label inside a PRE()'d structure (e.g. the RECORD of a
            // prefixed FILE) is only addressable with its qualifier.
            if (labelToken.structurePrefix && wordIsBare) {
                logger.info(`❌ PREFIX-REJECT: "${labelToken.value}" is inside a PRE(${labelToken.structurePrefix}) structure — bare reference is invalid`);
                return null;
            }
            const labelIndex = tokens.indexOf(labelToken);
            for (let i = labelIndex + 1; i < tokens.length; i++) {
                const t = tokens[i];
                if (t.type === TokenType.Structure &&
                    ['FILE', 'QUEUE', 'GROUP', 'RECORD'].includes(t.value.toUpperCase())) {
                    logger.info(`📄 Resolved ${searchWord} as ${t.value} label definition`);
                    return Location.create(document.uri, {
                        start: { line: labelToken.line, character: 0 },
                        end: { line: labelToken.line, character: labelToken.value.length }
                    });
                }
                if (t.type === TokenType.Label) break;
            }
        }

        logger.info(`🛑 No matching definition found for "${word}"`);
        return null;
    }

    /**
     * Finds a class member definition (property or method) in the current class context
     */
    private async findClassMember(tokens: Token[], memberName: string, document: TextDocument, currentLine: number): Promise<Location | null> {
        logger.info(`Looking for class member ${memberName} in current context`);

        // #622: shared walk — this was a verbatim copy plus logging, carrying the 2-part pattern.
        const className = resolveEnclosingClassName(document, currentLine, this.tokenCache.getStructure(document));
        logger.info(`Class context for line ${currentLine}: ${className ?? '(none)'}`);

        if (!className) {
            logger.info('Could not determine class name from context');
            return null;
        }

        // Find the class member in this class
        return this.findClassMemberInType(tokens, className, memberName, document);
    }

    /**
     * Finds a class member in a specific class type
     */
    /**
     * #125 — when a typed-variable dot-access call has overloaded candidates in
     * the current file, classify the call's args and pick the matching overload
     * via `MethodOverloadResolver.findOverloadByArgClassifications`. Returns
     * `null` to signal "fall through to existing paramCount-only path" when:
     *   - the classifier can't find the call's `(...)` on this line,
     *   - the class has fewer than 2 candidates locally (single overload — no
     *     disambiguation needed; or zero — cross-file lookup needed),
     *   - the resolver returns `matchedAll=true` (un-disambiguatable; conservative
     *     fallback preserves UX per `feedback_silent_regression_pushback`).
     */
    private async tryArgClassifyResolve(
        tokens: Token[],
        document: TextDocument,
        className: string,
        methodName: string,
        callLine: number
    ): Promise<Location | null> {
        // #252 — delegates to the single enriched choke point. This was F12's own
        // classify + enrich + resolve copy (#245); hover/Ctrl+F12 gained the same
        // enrichment inside resolveOverloadDeclByArgs, so all consumers now share
        // one implementation and cannot drift.
        const picked = await this.overloadResolver.resolveOverloadDeclByArgs(
            className, methodName, document, tokens, callLine);
        if (!picked) return null;
        return labelLocation(picked.file, picked.line, methodName); // #690
    }

    private async findClassMemberInType(tokens: Token[], className: string, memberName: string, document: TextDocument, paramCount?: number): Promise<Location | null> {
        logger.info(`Looking for member ${memberName} in class/structure ${className}`);

        // First: search current file tokens for any structure (CLASS, QUEUE, GROUP, FILE) with this label
        const structureLabelToken = tokens.find(t =>
            t.type === TokenType.Label &&
            t.start === 0 &&
            t.parent === undefined &&
            t.value.toLowerCase() === className.toLowerCase()
        );

        if (structureLabelToken) {
            logger.info(`Found structure definition for ${className} at line ${structureLabelToken.line}`);
            const result = await this.findFieldInStructure(tokens, structureLabelToken, memberName, document, { line: structureLabelToken.line, character: 0 });
            if (result) {
                return Array.isArray(result) ? result[0] : result;
            }
        }

        // Second: search CLASS structures (existing logic)
        const classTokens = TokenHelper.findClassStructures(tokens)
            .filter(token => token.line > 0);

        for (const classToken of classTokens) {
            const labelToken = tokens.find(t =>
                t.type === TokenType.Label &&
                t.line === classToken.line &&
                t.value.toLowerCase() === className.toLowerCase()
            );

            if (labelToken) {
                logger.info(`Found class definition for ${className} at line ${labelToken.line}`);
                const result = await this.findFieldInStructure(tokens, labelToken, memberName, document, { line: labelToken.line, character: 0 });
                if (result) {
                    return Array.isArray(result) ? result[0] : result;
                }
            }
        }

        // Third: cross-file lookup via MemberLocatorService (INCLUDE chain + class index + parent chain)
        logger.info(`Structure ${className} not found in current file, delegating to MemberLocatorService`);
        const memberInfo = await this.memberLocator.findMemberInClass(className, memberName, document, paramCount);
        if (memberInfo) {
            return labelLocation(memberInfo.file, memberInfo.line, memberName); // #690
        }

        // Fourth: try INTERFACE lookup (for &InterfaceName reference variables)
        const ifaceInfo = await this.memberLocator.findMemberInInterface(className, memberName, document, paramCount);
        if (ifaceInfo) {
            return labelLocation(ifaceInfo.file, ifaceInfo.line, memberName); // #690
        }

        // Fallback: equates.clw (implicitly global — not always in INCLUDE chain)
        const equatesPath = SolutionManager.getInstance()?.getEquatesPath();
        if (equatesPath && fs.existsSync(equatesPath)) {
            const equatesUri = `file:///${equatesPath.replace(/\\/g, '/')}`;
            // #937: a closed-file document, with the file's own text (the editor's when it is
            // open). It was a plain document whose text was left empty when the open-document
            // map already held the file, which was right only while the lookup below found
            // the tokens by uri, and it registered equates.clw on a first use.
            const equatesDoc = this.tokenCache.closedFileDocumentFor(equatesUri)
                ?? this.tokenCache.closedFileDocument(equatesUri, readSourceText(equatesPath));
            const equatesInfo = await this.memberLocator.findMemberInClass(className, memberName, equatesDoc, paramCount);
            if (equatesInfo) {
                return Location.create(equatesInfo.file, labelRange(equatesInfo.line, memberName)); // #697
            }
        }

        return null;
    }

    /**
     * Find INTERFACE declaration by name, searching:
     * 1. Current document tokens
     * 2. INCLUDE files
     * 3. equates.clw
     */
    private async findInterfaceDeclaration(ifaceName: string, document: TextDocument, tokens: Token[]): Promise<Location | null> {
        // Search current document
        const local = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.subType === TokenType.Interface &&
            t.label?.toLowerCase() === ifaceName.toLowerCase()
        );
        if (local) {
            return Location.create(document.uri, labelRange(local.line, local.label!)); // #697
        }

        // Search INCLUDE files
        const result = await this.findTypeDeclarationInIncludes(ifaceName, decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\'), new Set());
        if (result) return result;

        // Search equates.clw
        const sm = SolutionManager.getInstance();
        const equatesTokens = sm?.getEquatesTokens();
        const equatesPath = sm?.getEquatesPath();
        if (equatesTokens && equatesPath) {
            const eq = equatesTokens.find(t =>
                t.type === TokenType.Structure &&
                t.subType === TokenType.Interface &&
                t.label?.toLowerCase() === ifaceName.toLowerCase()
            );
            if (eq) {
                const uri = pathToCanonicalUri(equatesPath); // #251: client-facing Location
                return Location.create(uri, labelRange(eq.line, eq.label!)); // #697
            }
        }

        return null;
    }

    /**
     * Walk INCLUDE files reachable from the document and find a structure (QUEUE/GROUP/FILE/CLASS)
     * declaration with label = typeName. Returns a Location pointing to that declaration line.
     */
    private async findTypeInIncludes(typeName: string, document: TextDocument): Promise<Location | null> {
        const fromPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//, '')).replace(/\//g, '\\');
        const result = await this.findTypeDeclarationInIncludes(typeName, fromPath, new Set());
        if (result) return result;

        // If this is a MEMBER module, also scan the parent program file's includes.
        // Types like base classes (e.g. Class(ce_MetroWizardForm)) may only be included
        // in the parent PROGRAM file, not in the MEMBER module.
        const tokens = this.tokenCache.getTokensByUri(document.uri);
        const memberToken = tokens ? resolveMemberHeaderTokenForUri(tokens, document.uri) : undefined;
        if (memberToken?.referencedFile) {
            // MEMBER('Parent') names Parent.clw: the extension is implied.
            const parentName = TokenHelper.normalizeMemberFilename(memberToken.referencedFile);
            // #328: owner-project-first redirection
            let parentPath: string | null = resolveViaProjectRedirectionFromUri(parentName, document.uri);
            if (!parentPath) {
                const candidate = path.join(path.dirname(fromPath), parentName);
                if (fs.existsSync(candidate)) parentPath = candidate;
            }
            if (parentPath) {
                const parentResult = await this.findTypeDeclarationInIncludes(typeName, parentPath, new Set());
                if (parentResult) return parentResult;
            }
        }

        // Fallback: check equates.clw (implicitly global in all Clarion programs)
        const solutionManager = SolutionManager.getInstance();
        if (solutionManager) {
            const equatesPath = solutionManager.getEquatesPath();
            if (equatesPath) {
                return this.findTypeDeclarationInIncludes(typeName, equatesPath, new Set());
            }
        }
        return null;
    }

    private async findTypeDeclarationInIncludes(
        typeName: string,
        fromPath: string,
        visited: Set<string>
    ): Promise<Location | null> {
        if (visited.has(fromPath.toLowerCase())) return null;
        visited.add(fromPath.toLowerCase());

        let content: string;
        try { content = readSourceText(fromPath); } catch { return null; }

        const includePattern = /INCLUDE\s*\(\s*['"](.+?)['"]\s*\)/gi;
        const compiled = compiledIncludeTest(fromPath, content); // #807
        let match: RegExpExecArray | null;

        while ((match = includePattern.exec(content)) !== null) {
            if (!compiled.atOffset(match.index)) continue;
            const includeFile = match[1];
            let resolvedPath: string | null = null;

            // #328: owner-project-first redirection
            resolvedPath = resolveViaProjectRedirection(includeFile, fromPath);
            if (!resolvedPath) {
                const candidate = path.join(path.dirname(fromPath), includeFile);
                if (fs.existsSync(candidate)) resolvedPath = candidate;
            }
            if (!resolvedPath) continue;

            const uri = `file:///${resolvedPath.replace(/\\/g, '/')}`;
            // #937: the editor's tokens when the file is open there, else the closed-file
            // cache's; a closed file is not registered as open.
            const incTokens = this.tokenCache.getTokensForClosedFile(uri, true);

            if (incTokens.length > 0) {
                const labelToken = TokenHelper.findTypeDeclarationLabel(incTokens, typeName);
                if (labelToken) {
                    logger.info(`Found type "${typeName}" in ${resolvedPath}:${labelToken.line}`);
                    return Location.create(uri, labelRange(labelToken.line, labelToken.value)); // #697
                }
            }

            const nested = await this.findTypeDeclarationInIncludes(typeName, resolvedPath, visited);
            if (nested) return nested;
        }
        return null;
    }


    private async findClassTypeDefinition(word: string, document: TextDocument): Promise<Location | null> {
        let timeoutId: NodeJS.Timeout | undefined;
        const timeout = new Promise<null>(resolve => {
            timeoutId = setTimeout(() => {
                logger.test(`⏱️ [DEF] findClassTypeDefinition timed out for "${word}" — index build too slow`);
                resolve(null);
            }, 10000);
        });
        try {
            return await Promise.race([this._findClassTypeDefinitionInternal(word, document), timeout]);
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }
    }

    private async _findClassTypeDefinitionInternal(word: string, document: TextDocument): Promise<Location | null> {
        try {
            const info = await this.symbolFinder.findIndexedTypeDeclaration(word, document);
            if (!info) return null;

            const uri = pathToCanonicalUri(info.filePath); // #251: client-facing Location
            logger.test(`✅ ${info.structureType} type F12: "${word}" → ${info.filePath}:${info.line + 1}`);
            return Location.create(uri, labelRange(info.line, info.name)); // #697
        } catch (e) {
            logger.error(`findClassTypeDefinition error: ${e}`);
            return null;
        }
    }

    private findVariableType(tokens: Token[], variableName: string, currentLine: number, document?: TextDocument): string | null {
        logger.info(`Looking for type of variable ${variableName}`);

        // Find the variable declaration
        const varTokens = tokens.filter(token =>
            (token.type === TokenType.Variable ||
                token.type === TokenType.ReferenceVariable ||
                token.type === TokenType.ImplicitVariable ||
                token.type === TokenType.Label) &&
            token.value.toLowerCase() === variableName.toLowerCase() &&
            token.start === 0
        );

        if (varTokens.length === 0) {
            // Check if it's a parameter — parse the enclosing procedure's PROCEDURE() signature
            const currentScope = TokenHelper.getInnermostScopeAtLine(tokens, currentLine);
            if (currentScope) {
                const content = document?.getText();
                if (content) {
                    const lines = content.split('\n');
                    // #825 — the header's `|` continuation lines declare parameters too.
                    const found = ProcedureSignatureUtils.findHeaderParameter(n => lines[n], currentScope.line, variableName);
                    const typeName = found?.type.replace(/^[*&]\s*/, '').trim();
                    if (typeName) {
                        logger.info(`findVariableType: "${variableName}" is parameter of type "${typeName}"`);
                        return typeName;
                    }
                }
            }
            return null;
        }

        const varToken = varTokens[0];
        
        // Find the type token on the same line (should be after the variable name)
        const lineTokens = TokenHelper.findTokens(tokens, { line: varToken.line })
            .filter(t => t.start > varToken.start);

        // Handle QUEUE(TypeName), GROUP(TypeName), CLASS(TypeName) — type is inside parens
        const structureToken = lineTokens.find(t => t.type === TokenType.Structure);
        if (structureToken) {
            const afterStructure = lineTokens.filter(t => t.start > structureToken.start);
            const typeArg = afterStructure.find(t =>
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value !== '(' && t.value !== ')'
            );
            if (typeArg) {
                logger.info(`Found structure type arg ${typeArg.value} for variable ${variableName}`);
                return typeArg.value;
            }
        }

        // Handle LIKE(TypeName) — mirrors type of a named variable/type
        const likeToken = lineTokens.find(t => t.type === TokenType.TypeReference);
        if (likeToken) {
            const afterLike = lineTokens.filter(t => t.start > likeToken.start);
            const typeArg = afterLike.find(t =>
                (t.type === TokenType.Label || t.type === TokenType.Variable) &&
                t.value !== '(' && t.value !== ')'
            );
            if (typeArg) {
                logger.info(`Found LIKE type arg ${typeArg.value} for variable ${variableName}`);
                return typeArg.value;
            }
        }

        const typeToken = lineTokens.find(t =>
            t.type === TokenType.Type || 
            t.type === TokenType.Label || // Class names appear as labels
            /^[A-Z][A-Za-z0-9_]*$/.test(t.value) // Capitalized word (likely a class name)
        );

        if (typeToken) {
            logger.info(`Found type ${typeToken.value} for variable ${variableName}`);
            return typeToken.value;
        }

        return null;
    }

    /**
     * Checks if cursor is on a declaration line (method declaration or MAP procedure)
     * When on a declaration, F12 should not navigate (already at definition)
     */
    /**
     * #698 — a structure (CLASS, INTERFACE, QUEUE, GROUP, ...) or data label of this name declared
     * in the document itself, at column 0: what a type argument such as `CLASS(Parent)` or
     * `LIKE(Rec)` names when the type is not in an include file.
     */
    private findTypeInThisFile(word: string, document: TextDocument): Location | null {
        const name = word.toLowerCase();
        const tokens = this.tokenCache.getTokens(document);
        // #975: not a member of a CLASS or an INTERFACE: `LIKE(Total)` names the global Total.
        const declaration = tokens.find(t =>
            (t.type === TokenType.Structure && t.label?.toLowerCase() === name) ||
            (t.type === TokenType.Label && t.start === 0 && t.value.toLowerCase() === name && !isClassMemberLabel(tokens, t)));
        if (!declaration) return null;
        return Location.create(document.uri, labelRange(declaration.line, declaration.label ?? declaration.value));
    }

    private isOnDeclaration(line: string, position: Position, word: string): boolean {
        // Check if line contains PROCEDURE or FUNCTION keyword (but not a method implementation)
        const hasProcedureKeyword = /\b(PROCEDURE|FUNCTION)\b/i.test(line);
        if (!hasProcedureKeyword) {
            return false;
        }
        
        // Rule out method implementations: ClassName.MethodName or ClassName.IFace.MethodName PROCEDURE
        const isMethodImplementation = /^\s*\w+\.\w+(?:\.\w+)?\s+(PROCEDURE|FUNCTION)/i.test(line);
        if (isMethodImplementation) {
            return false;
        }

        // Check if word appears before PROCEDURE/FUNCTION keyword (declaration pattern)
        // Examples:
        //   SomeMethod   PROCEDURE(...)
        //   TestProc     FUNCTION(...)
        const procMatch = line.match(/^(\s*)(\w+)\s+(PROCEDURE|FUNCTION)/i);
        if (procMatch && procMatch[2].toLowerCase() === word.toLowerCase()) {
            logger.info(`Detected cursor on declaration: ${word}`);
            return true;
        }

        return false;
    }


    /**
     * #211 — Resolves F12 on a routine name in a `DO RoutineName` statement to the `RoutineName ROUTINE` label
     * Routines are procedure-local labels; this method scopes the search to the enclosing procedure only.
     * @param routineName The name of the routine to find (case-insensitive)
     * @param document The text document
     * @param position The position of the DO reference
     * @param tokens The tokens array
     * @returns A Location pointing to the routine definition, or null if not found
     */
    private findRoutineDefinition(routineName: string, document: TextDocument, position: Position, tokens: Token[]): Location | null {
        logger.info(`🔍 [#211] Resolving DO routine reference: "${routineName}"`);

        // #264: the #211 procedure-scoped algorithm now lives in
        // TokenHelper.findScopedRoutineToken, shared with hover (RoutineHoverResolver)
        // and Ctrl+F12 (ImplementationProvider) so all three always agree.
        const structure = this.tokenCache.getStructure(document);
        const routineToken = TokenHelper.findScopedRoutineToken(structure, routineName, position.line);
        if (!routineToken) {
            logger.info(`❌ No ROUTINE label found for "${routineName}" in the enclosing procedure`);
            return null;
        }

        logger.info(`✅ Found ROUTINE "${routineName}" at line ${routineToken.line}`);
        // `routineToken.value` is "ROUTINE"; the routine's name is on `.label`. See
        // TokenHelper.getRoutineLabelRange.
        return Location.create(document.uri, TokenHelper.getRoutineLabelRange(routineToken));
    }

}
