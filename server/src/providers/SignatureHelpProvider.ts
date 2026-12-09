import { compiledIncludeTest } from '../utils/ConditionalIncludes'; // #807
import { SignatureHelp, SignatureInformation, ParameterInformation, Position } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import LoggerManager from '../logger';
import { Token, TokenType } from '../ClarionTokenizer';
import { ProcedureParameter, ProcedureParameterParser } from '../tokenizer/ProcedureParameterParser';
import { TokenCache } from '../TokenCache';
import { FileRelationshipGraph } from '../FileRelationshipGraph';
import { MethodOverloadResolver } from '../utils/MethodOverloadResolver';
import { CallSiteArgumentClassifier, ClassifierContext } from '../utils/CallSiteArgumentClassifier';
import { ArgumentTypeResolver } from '../utils/ArgumentTypeResolver';
import { TokenHelper } from '../utils/TokenHelper';
import { resolveEnclosingClassName } from '../utils/EnclosingClassResolver';
import { SolutionManager } from '../solution/solutionManager';
import { resolveViaProjectRedirection } from '../utils/RedirectionResolution';
import { DocumentStructure } from '../DocumentStructure';
import { MemberLocatorService } from '../services/MemberLocatorService';
import { ChainedPropertyResolver } from '../utils/ChainedPropertyResolver';
import { BuiltinFunctionService } from '../utils/BuiltinFunctionService';
import { AttributeService } from '../utils/AttributeService';
import { ControlService, ControlDefinition } from '../utils/ControlService';
import { DataTypeService } from '../utils/DataTypeService';
import * as fs from 'fs';
import * as path from 'path';
import { readSourceText } from '../utils/SourceText'; // #879
import { MapProcedureResolver } from '../utils/MapProcedureResolver';
import { CrossFileResolver } from '../utils/CrossFileResolver';
import { UserPrototypes } from '../utils/UserPrototypes'; // #967

const logger = LoggerManager.getLogger("SignatureHelpProvider");
logger.setLevel("error");

/**
 * Provides signature help (parameter hints) for method calls
 */
export class SignatureHelpProvider {
    private tokenCache = TokenCache.getInstance();
    private overloadResolver = new MethodOverloadResolver();
    private argClassifier = new CallSiteArgumentClassifier();
    private argTypeResolver = new ArgumentTypeResolver();
    private memberLocator = new MemberLocatorService();
    private chains = new ChainedPropertyResolver();
    private builtinService = BuiltinFunctionService.getInstance();
    private attributeService = AttributeService.getInstance();
    private controlService = ControlService.getInstance();
    private dataTypeService = DataTypeService.getInstance();
    /** #967 — the MEMBER parent, for a procedure's prototypes when no solution names the program file. */
    private userPrototypes = new UserPrototypes(new MapProcedureResolver(), new CrossFileResolver(TokenCache.getInstance()));

    /**
     * Provides signature help at a given position
     */
    public async provideSignatureHelp(document: TextDocument, position: Position): Promise<SignatureHelp | null> {
        logger.info(`Providing signature help for position ${position.line}:${position.character}`);

        try {
            // Get the line text up to the cursor position
            const line = document.getText({
                start: { line: position.line, character: 0 },
                end: { line: position.line, character: position.character }
            });

            logger.info(`Line up to cursor: "${line}"`);

            // Check if we're inside a method call
            const methodCallInfo = this.parseMethodCall(line);
            if (!methodCallInfo) {
                logger.info('Not inside a method call');
                return null;
            }

            const { methodName, prefix, parameterIndex, isClassMethod, argSegments } = methodCallInfo;
            logger.info(`Method call detected: ${prefix ? prefix + '.' : ''}${methodName}, parameter index: ${parameterIndex}`);

            // 🚀 FAST PATH: Get cached tokens for instant signature help
            // Don't trigger re-tokenization as it blocks the UI
            const tokens = this.tokenCache.getCachedTokens(document);
            if (tokens.length === 0) {
                logger.info('No cached tokens available for signature help');
                return null;
            }

            // Get control context for attribute validation
            const docStructure = this.tokenCache.getStructure(document);
            const controlContext = docStructure.getControlContextAt(position.line, position.character);
            
            if (controlContext.controlType) {
                logger.info(`Control context: ${controlContext.controlType} in ${controlContext.structureType || 'unknown structure'}`);
            }

            // Find all overloads for this method
            let signatures: SignatureInformation[] = [];

            if (isClassMethod && prefix) {
                // This is a class method call (self.Method or variable.Method)
                signatures = await this.getClassMethodSignatures(prefix, methodName, document, position.line, tokens);
            } else {
                // #748: the brackets of a KEY, INDEX or MEMO declaration hold its own parameters, not
                // the KEY attribute of a control
                const declarationSig = this.getFileDeclarationSignature(line, methodName);
                // Check if it's a built-in function with signatures
                const builtinSigs = declarationSig ? [] : this.getBuiltinSignatures(methodName);
                // #963 — a procedure the program declares under a built-in's name is what it calls.
                const declaredSigs = builtinSigs.length > 0 ? await this.findUserProcedures(methodName, tokens, document) : [];
                if (declarationSig) {
                    signatures = [declarationSig];
                } else if (declaredSigs.length > 0) {
                    // #967: while the call is typed its argument count is not settled, and the count
                    // is what picks the built-in or the program's procedure: both, the program's first.
                    signatures = [...declaredSigs, ...builtinSigs];
                } else if (builtinSigs.length > 0) {
                    signatures = builtinSigs;
                } else {
                    // Check if it's an attribute with signatures
                    const attrSigs = this.getAttributeSignatures(methodName, controlContext);
                    if (attrSigs.length > 0) {
                        signatures = attrSigs;
                    } else {
                        // Could be a regular procedure call
                        signatures = await this.getProcedureSignatures(methodName, document, tokens, position);
                    }
                }
            }

            if (signatures.length === 0) {
                logger.info('No signatures found');
                return null;
            }

            logger.info(`Found ${signatures.length} signature(s):`);
            signatures.forEach((sig, idx) => {
                logger.info(`  [${idx}] ${sig.label}`);
            });

            // #126 — partial-arg classification path: pick activeSignature by typing
            // the partial args against each candidate's param shape. Falls back to
            // legacy paramCount-only `selectActiveSignature` when no segments classify
            // (empty call shape, etc.).
            let activeSignature: number;
            // #242 — classify each already-typed argument with the SAME token-based inference
            // the hover/go-to-definition path uses (literals, EQUATE #240, implicit vars #241,
            // dotted/prefixed) plus a resolver for typed variables, so the highlighted overload
            // matches the argument types. Replaces the former literal-only text heuristic.
            const ctx: ClassifierContext = {
                resolveSymbolType: (name) => this.findVariableType(tokens, name, position.line) ?? undefined
            };
            const partialArgs = argSegments.map(s => this.argClassifier.classifyArgumentText(s, tokens, ctx));
            // #243/#245 — the sync ctx above can't type dotted-member / reference / cross-file
            // args (e.g. `Self.Probs` where `Probs &Problems`). The shared ArgumentTypeResolver
            // fills in their type name + structure kind (used by all overload consumers).
            await this.argTypeResolver.enrichArgs(partialArgs, tokens, document, position);
            const hasClassifiableArgs = partialArgs.some(a => a.kind !== 'unknown');
            if (hasClassifiableArgs) {
                // Reshape each SignatureInformation.label (`methodName(...)`) into a
                // synthetic `PROCEDURE(...)` so `findActiveOverloadByPartialArgs`'s
                // `extractParameterTypes` (which expects PROCEDURE/FUNCTION) accepts it.
                const procShapedSigs = signatures.map(s => {
                    const label = typeof s.label === 'string' ? s.label : '';
                    const parenIdx = label.indexOf('(');
                    return parenIdx >= 0 ? `PROCEDURE${label.slice(parenIdx)}` : label;
                });
                const { activeIndex } = this.overloadResolver.findActiveOverloadByPartialArgs(
                    partialArgs, procShapedSigs);
                activeSignature = activeIndex;
                logger.info(`Partial-arg classification picked active ${activeSignature} (from ${partialArgs.length} arg(s))`);
            } else {
                activeSignature = this.selectActiveSignature(signatures, parameterIndex);
                logger.info(`Selected signature ${activeSignature} as active (paramCount-only fallback)`);
            }

            return {
                signatures,
                activeSignature,
                activeParameter: parameterIndex
            };

        } catch (error) {
            logger.error(`Error providing signature help: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    }

    /**
     * Parses the current line to determine if we're in a method call
     */
    private parseMethodCall(line: string): {
        methodName: string;
        prefix: string | null;
        parameterIndex: number;
        isClassMethod: boolean;
        argSegments: string[];
    } | null {
        // Find the last unclosed opening parenthesis
        let parenDepth = 0;
        let lastOpenParen = -1;

        for (let i = line.length - 1; i >= 0; i--) {
            const char = line[i];
            if (char === ')') {
                parenDepth++;
            } else if (char === '(') {
                if (parenDepth === 0) {
                    lastOpenParen = i;
                    break;
                }
                parenDepth--;
            }
        }

        if (lastOpenParen === -1) {
            return null; // Not inside parentheses
        }

        // Extract the method name and prefix (if any) before the opening paren
        const beforeParen = line.substring(0, lastOpenParen).trim();
        
        // Match pattern: [prefix.]methodName — [\w:] so a colon-containing prefix
        // or method name (My:My:Method) doesn't get truncated at the colon. The prefix is the
        // whole receiver chain (`SELF.Order` in `SELF.Order.Add(`), not just its last segment.
        const match = beforeParen.match(/((?:[\w:]+\.)+)?([\w:]+)\s*$/);
        if (!match) {
            return null;
        }

        const prefix = match[1] ? match[1].slice(0, -1) : null; // Remove trailing dot
        const methodName = match[2];
        const isClassMethod = prefix !== null;

        // Count parameters (commas at depth 0)
        const afterParen = line.substring(lastOpenParen + 1);
        const parameterIndex = this.countParameters(afterParen);
        const argSegments = this.splitArgSegments(afterParen);

        return {
            methodName,
            prefix,
            parameterIndex,
            isClassMethod,
            argSegments,
        };
    }

    /**
     * #126 — split the inside-paren text into per-position arg segments
     * (split-on-comma-at-depth-0). Trailing empty segment is preserved when
     * the user just typed a comma so `findActiveOverloadByPartialArgs` sees
     * the right paramCount filter (e.g. `Foo('Hello',` → ["'Hello'", ""]).
     */
    private splitArgSegments(text: string): string[] {
        const segments: string[] = [];
        let current = '';
        let depth = 0;
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (char === '(' || char === '<') {
                depth++;
                current += char;
            } else if (char === ')' || char === '>') {
                depth--;
                current += char;
            } else if (char === ',' && depth === 0) {
                segments.push(current);
                current = '';
            } else {
                current += char;
            }
        }
        if (segments.length > 0 || current.trim() !== '') {
            segments.push(current);
        }
        return segments;
    }

    /**
     * Counts the number of parameters by counting commas at depth 0
     */
    private countParameters(text: string): number {
        if (text.trim() === '') {
            return 0; // Empty - we're at the first parameter
        }

        let depth = 0;
        let commaCount = 0;

        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (char === '(' || char === '<') {
                depth++;
            } else if (char === ')' || char === '>') {
                depth--;
            } else if (char === ',' && depth === 0) {
                commaCount++;
            }
        }

        return commaCount; // Current parameter is at this index
    }

    /**
     * Gets all signature overloads for a class method
     */
    private async getClassMethodSignatures(
        prefix: string,
        methodName: string,
        document: TextDocument,
        currentLine: number,
        tokens: Token[]
    ): Promise<SignatureInformation[]> {
        logger.info(`Getting class method signatures for ${prefix}.${methodName}`);

        const structure = this.tokenCache.getStructure(document); // 🚀 PERFORMANCE: Get cached structure
        
        // Determine the class name
        let className: string | null = null;

        // A chained receiver (`Request.Payload.KeepOnly(`, `SELF.Order.Add(`) is walked as hover
        // and Go to Definition walk it, to the class of its last segment.
        const isChain = prefix.includes('.');
        const chainOwner = isChain
            ? await this.chains.resolveFinalOwner(prefix, document, { line: currentLine, character: 0 })
            : null;

        // #654: the receiver as hover and Go to Definition read it (#651) - SELF the method's class,
        // PARENT its parent, a local `ThisWindow CLASS(Base)` itself rather than Base (#642).
        const receiver = isChain ? null : await this.memberLocator.resolveReceiverAt(prefix, document, currentLine);
        if (isChain) {
            if (chainOwner?.kind !== 'class') {
                if (!chainOwner) logger.info(`Could not resolve the receiver chain ${prefix}`);
                return [];
            }
            className = chainOwner.name;
        } else if (receiver) {
            className = receiver.className;
        } else if (prefix.toLowerCase() === 'self') {
            // #622: shared walk. Note this copy did NOT bail when a routine had no parent scope —
            // it carried on with the routine as the scope, whose label has no dot, so the result
            // was the same null by a longer road.
            className = resolveEnclosingClassName(document, currentLine, structure);
            logger.info(`SELF class context for line ${currentLine}: ${className ?? '(none)'}`);
        } else if (prefix.toLowerCase() !== 'parent') {
            // Try to find the variable type — check cross-file first, then current file
            const typeInfo = await this.memberLocator.resolveVariableType(prefix, tokens, document);
            className = typeInfo?.typeName ?? this.findVariableType(tokens, prefix, currentLine);
        }

        if (!className) {
            logger.info(`Could not determine class name for ${prefix}`);
            return [];
        }

        logger.info(`Resolved class name: ${className}`);

        // #126 — use the MEMBER → PROGRAM → recursive-INCLUDE walker (#128 substrate)
        // for cross-file overload enumeration. Prior `enumerateMembersInClass` missed
        // MEMBER files where the class reached scope only via PROGRAM's INCLUDE chain.
        const candidates = this.overloadResolver.findAllMethodDeclarationsIncludingIncludes(
            className, methodName, document, tokens
        );

        // The substrate walker (#126/#128) is inheritance-BLIND: it only finds overloads
        // declared directly on the receiver class (current file + INCLUDE scope), never on
        // an ancestor. So we consult the inheritance-aware enumerator when the substrate:
        //   - finds NOTHING (the common generated-module case — the CLASS decl lives in an
        //     INCLUDE'd .inc and the inherited method is on an ancestor), OR
        //   - finds ONLY current-file declarations. A Clarion Assistant PWEE embed buffer
        //     shadows the real module (didChange) and re-expands one inherited overload as a
        //     local `,DERIVED` prototype; that single local hit must not suppress the other
        //     inherited overloads (the "1 signature instead of 3" bug). Cross-file substrate
        //     hits are trusted as-is (they already cross files correctly, e.g. #128 StringTheory).
        const currentUri = this.normalizeUriForCompare(document.uri);
        const substrateAllCurrentFile = candidates.length > 0 &&
            candidates.every(c => this.normalizeUriForCompare(c.file) === currentUri);

        if (candidates.length === 0 || substrateAllCurrentFile) {
            const allMembers = await this.memberLocator.enumerateMembersInClass(
                className, document, className, { overloadAware: true });
            const matchingMembers = allMembers.filter(m => m.name.toLowerCase() === methodName.toLowerCase());
            // Only adopt the enumerator's result when it is at least as complete as the
            // substrate's — never regress a substrate hit to fewer overloads.
            if (matchingMembers.length >= Math.max(1, candidates.length)) {
                logger.info(`Inheritance enumeration: ${matchingMembers.length} overload(s) for ${className}.${methodName}`);
                return matchingMembers.map(m =>
                    this.createSignatureInformation(methodName, m.signature, this.overloadResolver.countParametersInDeclaration(m.signature))
                );
            }
        }

        if (candidates.length === 0) return [];

        logger.info(`Found ${candidates.length} overload(s) for ${className}.${methodName} via substrate walker`);
        return candidates.map(c =>
            this.createSignatureInformation(methodName, c.signature, this.overloadResolver.countParametersInDeclaration(c.signature))
        );
    }

    /**
     * Normalises a file URI for path-equality comparison (drive-colon encoding and
     * slash/case drift). Current-file substrate candidates carry the document's own
     * `file: document.uri`; cross-file scope candidates carry a canonical-encoded URI.
     */
    private normalizeUriForCompare(uri: string): string {
        return decodeURIComponent(uri.replace(/^file:\/\/\//i, '')).replace(/\\/g, '/').toLowerCase();
    }

    /**
     * Gets all signature overloads for a regular procedure
     */
    private async getProcedureSignatures(
        methodName: string,
        document: TextDocument,
        tokens: Token[],
        position: Position
    ): Promise<SignatureInformation[]> {
        logger.info(`Getting procedure signatures for ${methodName}`);
        
        // ✅ CONTEXT-AWARE DETECTION: Determine context for MODULE and data types
        // Get tokens to check for label before the method name
        const lineTokens = TokenHelper.findTokens(tokens, { line: position.line });
        
        // Check if there's a Label token before the current word (indicates data declaration)
        const hasLabelBefore = lineTokens.some(t => 
            t.type === TokenType.Label && 
            t.start < position.character
        );
        
        // Check if we're in a MAP block
        const docStructure = this.tokenCache.getStructure(document);
        const isInMapBlock = docStructure.isInMapBlock(position.line);
        
        // Check if we're in a WINDOW/REPORT/APPLICATION structure
        const isInWindowContext = docStructure.isInWindowStructure(position.line);
        
        logger.info(`Context detection for ${methodName}: hasLabelBefore=${hasLabelBefore}, isInMapBlock=${isInMapBlock}, isInWindowContext=${isInWindowContext}`);

        // Handle MODULE keyword specially (can be keyword in MAP or attribute on CLASS)
        if (methodName.toUpperCase() === 'MODULE') {
            if (isInMapBlock) {
                // MODULE in MAP context - it's a builtin keyword
                logger.info(`MODULE in MAP context - using builtin`);
                const signatures = this.builtinService.getSignatures(methodName);
                if (signatures.length > 0) {
                    return signatures;
                }
            } else {
                // MODULE outside MAP - it's likely a CLASS attribute
                logger.info(`MODULE outside MAP - using attribute`);
                const attribute = this.attributeService.getAttribute(methodName);
                if (attribute && attribute.signatures) {
                    return attribute.signatures.map(sig => this.createAttributeSignatureInformation(methodName, sig));
                }
            }
        }
        
        // Decide priority: data type vs control/builtin based on context
        const checkDataTypeFirst = hasLabelBefore || !isInWindowContext;
        
        if (checkDataTypeFirst) {
            // Data declaration context - check data type FIRST
            if (this.dataTypeService.hasDataType(methodName)) {
                logger.info(`Found Clarion data type: ${methodName} (data context)`);
                const dataType = this.dataTypeService.getDataType(methodName);
                if (dataType) {
                    const sig = this.createDataTypeSignature(dataType);
                    return [sig];
                }
            }
        }
        
        // Check if this is a built-in function
        if (this.builtinService.isBuiltin(methodName)) {
            logger.info(`Found built-in function: ${methodName}`);
            const signatures = this.builtinService.getSignatures(methodName);
            
            // Check if this is a pure keyword (ALL signatures have 0 parameters)
            // Pure keywords like MAP, PROGRAM, CODE should not show in signature help
            const hasAnyParams = signatures.some(sig => 
                sig.parameters && sig.parameters.length > 0
            );
            
            if (hasAnyParams) {
                // This is a function with parameters - show ALL signatures including 0-param overloads
                logger.info(`Returning all ${signatures.length} signature(s) for ${methodName}`);
                return signatures;
            } else {
                logger.info(`${methodName} is a pure keyword (no parameters) - skipping signature help`);
                // Fall through to check for user-defined procedures
            }
        }

        // Check if it's a container structure (WINDOW, APPLICATION)
        const containerSig = this.getContainerStructureSignature(methodName);
        if (containerSig) {
            logger.info(`Found container structure: ${methodName}`);
            return [containerSig];
        }
        
        // If we didn't check data type first, check it now as fallback
        if (!checkDataTypeFirst && this.dataTypeService.hasDataType(methodName)) {
            logger.info(`Found Clarion data type: ${methodName} (window context fallback)`);
            const dataType = this.dataTypeService.getDataType(methodName);
            if (dataType) {
                const sig = this.createDataTypeSignature(dataType);
                return [sig];
            }
        }
        
        // Otherwise, find procedure declarations in MAP (current file first)
        return await this.findUserProcedures(methodName, tokens, document);
    }

    /** The MAP prototypes of a procedure: the current file's MAP, else the program file's, else the MEMBER parent's. */
    private async findUserProcedures(methodName: string, tokens: Token[], document: TextDocument): Promise<SignatureInformation[]> {
        let procedures = this.findProcedureInMap(methodName, tokens, document);

        // If not found locally, search the program file's MAP via the FileRelationshipGraph
        if (procedures.length === 0) {
            const programDoc = this.getProgramFileDocument(document);
            if (programDoc) {
                const programTokens = this.tokenCache.getTokens(programDoc);
                procedures = this.findProcedureInMap(methodName, programTokens, programDoc);
            }
        }
        // #967: without a solution the program file is not known; the MEMBER parent is.
        if (procedures.length === 0) {
            const parent = await this.userPrototypes.memberParentDocument(document);
            if (parent) procedures = this.findProcedureInMap(methodName, parent.tokens, parent.doc);
        }
        
        return procedures.map(proc => this.createSignatureInformation(methodName, proc.signature, proc.paramCount, proc.parameters));
    }

    /**
     * Finds all overload declarations for a method
     */
    private async findAllMethodDeclarations(
        className: string,
        methodName: string,
        document: TextDocument,
        tokens: Token[]
    ): Promise<{ signature: string; paramCount: number }[]> {
        const declarations: { signature: string; paramCount: number }[] = [];

        // Search in current file
        const classTokens = TokenHelper.findClassStructures(tokens);

        for (const classToken of classTokens) {
            const labelToken = tokens.find(t =>
                t.type === TokenType.Label &&
                t.line === classToken.line &&
                t.value.toLowerCase() === className.toLowerCase()
            );

            if (labelToken) {
                // Get file content once
                const content = document.getText();
                const lines = content.split('\n');
                
                // Find all methods with this name by iterating through tokens
                // This is O(n) instead of O(n²) with repeated filter calls
                for (const token of tokens) {
                    // Only process tokens after the class start
                    if (token.line <= labelToken.line) continue;
                    
                    // Stop at END token at column 0
                    if (token.type === TokenType.Keyword &&
                        token.value.toUpperCase() === 'END' && 
                        token.start === 0) {
                        break;
                    }
                    
                    // Check if this is a method declaration at start of line
                    if (token.type === TokenType.Label &&
                        token.value.toLowerCase() === methodName.toLowerCase() &&
                        token.start === 0) {
                        
                        const i = token.line;
                        const signature = lines[i].trim();
                        const paramCount = this.overloadResolver.countParametersInDeclaration(signature);

                        declarations.push({ signature, paramCount });
                    }
                }
            }
        }

        // If no methods found in current file, search INCLUDE files
        if (declarations.length === 0) {
            logger.info(`No methods found in current file, searching INCLUDE files`);
            const includeDeclarations = await this.findMethodDeclarationsInIncludes(className, methodName, document);
            declarations.push(...includeDeclarations);
        }

        return declarations;
    }

    /**
     * Searches for method declarations in INCLUDE files
     */
    private async findMethodDeclarationsInIncludes(
        className: string,
        methodName: string,
        document: TextDocument
    ): Promise<{ signature: string; paramCount: number }[]> {
        const declarations: { signature: string; paramCount: number }[] = [];
        const content = document.getText();
        const lines = content.split('\n');
        const compiled = compiledIncludeTest(decodeURIComponent(document.uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\'), content); // #807

        // Find INCLUDE statements
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const includeMatch = line.match(/INCLUDE\s*\(\s*['"](.+?)['"]\s*\)/i);
            if (!includeMatch || !compiled.atLine(i)) continue;
            
            const includeFileName = includeMatch[1];
            logger.info(`Found INCLUDE: ${includeFileName}`);
            
            // Resolve file path
            const filePath = decodeURIComponent(document.uri.replace('file:///', '')).replace(/\//g, '\\');
            let resolvedPath: string | null = null;
            
            // #328: owner-project-first redirection
            resolvedPath = resolveViaProjectRedirection(includeFileName, filePath);
            
            // Fallback to relative path
            if (!resolvedPath) {
                const currentDir = path.dirname(filePath);
                const relativePath = path.join(currentDir, includeFileName);
                if (fs.existsSync(relativePath)) {
                    resolvedPath = relativePath;
                    logger.info(`Resolved via relative path: ${resolvedPath}`);
                }
            }
            
            if (resolvedPath) {
                const includeContent = readSourceText(resolvedPath);
                const includeLines = includeContent.split('\n');
                
                // Find the class
                for (let j = 0; j < includeLines.length; j++) {
                    const includeLine = includeLines[j];
                    const classMatch = includeLine.match(new RegExp(`^${className}\\s+CLASS`, 'i'));
                    if (classMatch) {
                        logger.info(`Found class ${className} in INCLUDE at line ${j}`);
                        
                        // Find all methods with this name
                        for (let k = j + 1; k < includeLines.length; k++) {
                            const methodLine = includeLines[k];
                            if (methodLine.match(/^END\s*$/i)) {
                                logger.info(`Reached END of class at line ${k}`);
                                break;
                            }
                            
                            // Check if line starts with the method name (label at column 0)
                            const methodMatch = methodLine.match(new RegExp(`^${methodName}\\s+(?:PROCEDURE|FUNCTION)`, 'i')); // #247
                            if (methodMatch) {
                                const signature = methodLine.trim();
                                const declParamCount = this.overloadResolver.countParametersInDeclaration(signature);
                                
                                declarations.push({
                                    signature,
                                    paramCount: declParamCount
                                });
                                
                                logger.info(`Found method in INCLUDE at line ${k} with ${declParamCount} parameters: ${signature.substring(0, 60)}`);
                            }
                        }
                        break; // Found the class, no need to search further in this file
                    }
                }
            } else {
                logger.info(`Could not resolve INCLUDE file: ${includeFileName}`);
            }
        }
        
        return declarations;
    }

    /**
     * Finds procedures in MAP structure
     */
    private findProcedureInMap(
        procName: string,
        tokens: Token[],
        document: TextDocument
    ): { signature: string; paramCount: number; parameters?: ProcedureParameter[] }[] {
        const procedures: { signature: string; paramCount: number; parameters?: ProcedureParameter[] }[] = [];

        // Use DocumentStructure to get MAP declarations
        const documentStructure = this.tokenCache.getStructure(document);
        const mapDeclarations = documentStructure.findMapDeclarations(procName);

        // Get document content for extracting signatures
        const content = document.getText();
        const lines = content.split('\n');

        // Extract signatures from found declarations
        for (const declToken of mapDeclarations) {
            const line = lines[declToken.line];
            if (line) {
                const signature = line.trim();
                const paramCount = this.overloadResolver.countParametersInDeclaration(signature);

                // Check for duplicates before adding
                const isDuplicate = procedures.some(p =>
                    p.signature === signature && p.paramCount === paramCount
                );

                if (!isDuplicate) {
                    procedures.push({ signature, paramCount, parameters: declToken.parameters });
                    logger.info(`Found MAP declaration: ${signature}`);
                }
            }
        }

        return procedures;
    }

    /**
     * Get the TextDocument for the program file of a MEMBER file, using the
     * FileRelationshipGraph for O(1) lookup. Falls back to scanning MEMBER tokens.
     * Returns null if this document is already a PROGRAM or the program file is not found.
     */
    private getProgramFileDocument(document: TextDocument): TextDocument | null {
        const graph = FileRelationshipGraph.getInstance();
        const currentPath = decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');

        let programPath: string | undefined;
        if (graph.isBuilt) {
            // #893: a module headed by an INCLUDEd MEMBER shim has its program through the shim.
            programPath = graph.getModuleProgram(currentPath);
        } else {
            // Fallback while graph is building — scan MEMBER token
            const tokens = this.tokenCache.getCachedTokens(document);
            programPath = tokens.find(t =>
                t.type === TokenType.ClarionDocument && t.value.toUpperCase() === 'MEMBER' && t.referencedFile
            )?.referencedFile;
        }

        if (!programPath) return null;

        const uri = 'file:///' + programPath.replace(/\\/g, '/');
        // #937: a closed-file document either way: the program is not registered as open, and
        // one open in the editor is read as the editor holds it.
        const cached = this.tokenCache.getDocumentText(uri) ?? this.tokenCache.getDocumentText(uri.toLowerCase());
        if (cached !== null) {
            return this.tokenCache.closedFileDocument(uri, cached);
        }

        try {
            if (!fs.existsSync(programPath)) return null;
            return this.tokenCache.closedFileDocumentFor(uri)
                ?? this.tokenCache.closedFileDocument(uri, readSourceText(programPath));
        } catch {
            return null;
        }
    }

    /**
     * Finds the type of a variable
     */
    private findVariableType(tokens: Token[], variableName: string, currentLine: number): string | null {
        // Look for variable declarations
        const varTokens = tokens.filter(token =>
            (token.type === TokenType.Variable ||
             token.type === TokenType.ReferenceVariable ||
             token.type === TokenType.ImplicitVariable ||
             token.type === TokenType.Label) && // #242: a column-0 typed local declares as a Label
            token.value.toLowerCase() === variableName.toLowerCase() &&
            token.start === 0 &&
            token.line < currentLine
        );

        if (varTokens.length === 0) {
            return null;
        }

        const varToken = varTokens[varTokens.length - 1]; // Use closest declaration

        // Find the type token on the same line
        const lineTokens = TokenHelper.findTokens(tokens, { line: varToken.line })
            .filter(t => t.start > varToken.start);
        const typeToken = lineTokens.find(t =>
            t.type === TokenType.Type ||
            t.type === TokenType.Label || // Class names appear as labels
            /^[A-Z][A-Za-z0-9_]*$/.test(t.value) // Capitalized word (likely class name)
        );

        return typeToken ? typeToken.value : null;
    }

    /**
     * #243 — resolve the declared TYPE NAME of an argument that the sync classifier context
     * can't type: a dotted member access (`Self.Probs`, `obj.field`), a reference variable, or
     * a cross-file declaration. Returns the type name (e.g. `Problems` for `Probs &Problems`)
     * so overload matching can compare it against a `*Problems` / `Problems` parameter, or
     * undefined when it can't be resolved (caller keeps the conservative match-all fallback).
     */

    /**
     * Creates a SignatureInformation object from a signature string.
     * When `structured` is provided (typically from `Token.parameters` populated
     * by ClarionTokenizer), it's used directly — bypassing the regex extraction
     * fallback. Without it, falls back to a regex-based parse of the signature
     * line (e.g. for cross-file paths that read raw source from disk).
     */
    private createSignatureInformation(
        methodName: string,
        signature: string,
        paramCount: number,
        structured?: ProcedureParameter[]
    ): SignatureInformation {
        const parameters: ParameterInformation[] = [];

        // A raw signature line (class members, cross-file declarations) goes through the same
        // parser as tokenized ones, so `<...>` and `= default` survive into the popup: the regex
        // below dropped both, and an omittable parameter was shown as a required one.
        if (!structured) {
            const parsed = ProcedureParameterParser.parse(signature);
            if (parsed.length > 0) structured = parsed;
        }

        if (structured) {
            for (const p of structured) {
                parameters.push({
                    label: this.formatStructuredParameterLabel(p),
                    documentation: undefined,
                });
            }
        } else {
            // Extract parameters from signature (handles both PROCEDURE and FUNCTION)
            const match = signature.match(/(?:PROCEDURE|FUNCTION)\s*\(([^)]*)\)/i);
            if (match && match[1]) {
                const paramList = match[1].trim();
                if (paramList !== '') {
                    // Split by comma at depth 0
                    const params = this.splitParameters(paramList);

                    for (const param of params) {
                        const trimmed = param.trim();
                        // Strip optional-parameter angle brackets: <Key K> → Key K
                        const stripped = trimmed.replace(/^<(.*)>$/, '$1').trim();
                        // Extract parameter name and type
                        const paramMatch = stripped.match(/([*&]?\s*\w+)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*[=>].*)?$/i);
                        if (paramMatch) {
                            const type = paramMatch[1].trim();
                            const name = paramMatch[2];
                            parameters.push({
                                label: `${type} ${name}`,
                                documentation: undefined
                            });
                        } else {
                            // Fallback: use stripped form (without angle brackets) as label
                            parameters.push({
                                label: stripped || trimmed,
                                documentation: undefined
                            });
                        }
                    }
                }
            }
        }

        // Format the signature label
        const label = `${methodName}(${parameters.map(p => p.label).join(', ')})`;

        return {
            label,
            documentation: undefined,
            parameters
        };
    }

    /** Formats a single structured ProcedureParameter as a human-readable label. */
    private formatStructuredParameterLabel(p: ProcedureParameter): string {
        const typePart = p.typeArg !== undefined ? `${p.type}(${p.typeArg})` : p.type;
        const byRef = p.byRef ? '*' : '';
        const decl = p.name ? `${byRef}${typePart} ${p.name}` : `${byRef}${typePart}`;
        const core = p.default !== undefined ? `${decl}=${p.default}` : decl;
        return p.optional ? `<${core}>` : core;
    }

    /**
     * Creates a SignatureInformation object for a container structure (WINDOW, APPLICATION)
     */
    private getContainerStructureSignature(name: string): SignatureInformation | null {
        return this.declarationSignature(this.controlService.getContainerStructure(name));
    }

    /**
     * The signature of a KEY, INDEX or MEMO declaration (#748), when the open bracket is that
     * declaration's own: its keyword follows the label in column 1 (`MyKey KEY(`). The same word
     * as an attribute (`BUTTON('x'),KEY(`) is not a declaration and keeps the attribute's signature.
     */
    private getFileDeclarationSignature(lineBeforeCursor: string, name: string): SignatureInformation | null {
        const upper = name.toUpperCase();
        if (upper !== 'KEY' && upper !== 'INDEX' && upper !== 'MEMO') return null;
        if (!new RegExp(`^[A-Za-z_][\\w:]*\\s+${upper}\\s*\\(`, 'i').test(lineBeforeCursor)) return null;
        return this.declarationSignature(this.controlService.getDeclarationStructure(upper));
    }

    /** A declaration's bracket parameters as a signature: `KEY(component, [component...])`. */
    private declarationSignature(ctrl: ControlDefinition | undefined): SignatureInformation | null {
        if (!ctrl || !ctrl.params || ctrl.params.length === 0) return null;

        const parameters: ParameterInformation[] = ctrl.params.map(p => ({
            label: p.optional ? `[${p.name}]` : p.name,
            documentation: p.description
        }));

        const paramLabels = ctrl.params.map(p => p.optional ? `[${p.name}]` : p.name).join(', ');
        return {
            label: `${ctrl.name}(${paramLabels})`,
            documentation: ctrl.description,
            parameters
        };
    }

    /**
     * Creates a SignatureInformation object for a Clarion data type
     */
    private createDataTypeSignature(dataType: any): SignatureInformation {
        const parameters: ParameterInformation[] = [];
        
        // Build parameter info from data type parameters
        for (const param of dataType.parameters) {
            const optionalTag = param.optional ? ' (optional)' : '';
            parameters.push({
                label: param.name + optionalTag,
                documentation: param.description
            });
        }
        
        // Format the signature label
        const paramLabels = dataType.parameters.map((p: any) => 
            p.optional ? `[${p.name}]` : p.name
        ).join(', ');
        
        const label = dataType.parameters.length > 0 
            ? `${dataType.name}(${paramLabels})` 
            : dataType.name;
        
        return {
            label,
            documentation: `${dataType.description}\n\nSize: ${dataType.size}${dataType.range ? `\nRange: ${dataType.range}` : ''}`,
            parameters
        };
    }

    /**
     * Creates a SignatureInformation object for an attribute
     */
    private createAttributeSignatureInformation(name: string, sig: any): SignatureInformation {
        const params = sig.params.map((p: any) => {
            const paramName = typeof p === 'string' ? p : p.name;
            return ParameterInformation.create(paramName);
        });
        
        const paramStrings = sig.params.map((p: any) => {
            if (typeof p === 'string') {
                return p;
            }
            return p.optional ? `[${p.name}]` : p.name;
        });
        
        const paramString = paramStrings.length > 0 ? paramStrings.join(', ') : '';
        const label = paramString ? `${name}(${paramString})` : name;
        
        return {
            label,
            documentation: sig.description,
            parameters: params
        };
    }

    /**
     * Splits a parameter list by commas at depth 0
     */
    private splitParameters(paramList: string): string[] {
        const params: string[] = [];
        let current = '';
        let depth = 0;
        let angleDepth = 0;

        for (let i = 0; i < paramList.length; i++) {
            const char = paramList[i];

            if (char === '(') {
                depth++;
            } else if (char === ')') {
                depth--;
            } else if (char === '<') {
                angleDepth++;
            } else if (char === '>') {
                angleDepth--;
            } else if (char === ',' && depth === 0 && angleDepth === 0) {
                params.push(current);
                current = '';
                continue;
            }

            current += char;
        }

        if (current.trim() !== '') {
            params.push(current);
        }

        return params;
    }

    /**
     * Selects the active signature based on parameter count
     */
    private selectActiveSignature(signatures: SignatureInformation[], parameterIndex: number): number {
        if (signatures.length === 0) {
            return 0;
        }

        // Find signature with parameter count >= current parameter index
        for (let i = 0; i < signatures.length; i++) {
            const sig = signatures[i];
            const paramCount = sig.parameters?.length || 0;

            // If this signature can accommodate the current parameter index
            if (paramCount > parameterIndex) {
                return i;
            }
        }

        // Default to last signature (highest parameter count)
        return signatures.length - 1;
    }

    /**
     * Gets signature information for built-in functions
     */
    private getBuiltinSignatures(name: string): SignatureInformation[] {
        if (!this.builtinService.isBuiltin(name)) {
            return [];
        }

        logger.info(`Getting built-in signatures for: ${name}`);
        const signatures = this.builtinService.getSignatures(name);

        // Check if this is a pure keyword (ALL signatures have 0 parameters)
        const hasAnyParams = signatures.some(sig => 
            sig.parameters && sig.parameters.length > 0
        );

        if (!hasAnyParams) {
            logger.info(`${name} is a pure keyword - skipping signature help`);
            return [];
        }

        return signatures;
    }

    /**
     * Gets signature information for attributes
     */
    private getAttributeSignatures(
        name: string,
        context: {
            controlType: string | null;
            structureType: string | null;
            isInControlDeclaration: boolean;
        }
    ): SignatureInformation[] {
        if (!this.attributeService.isAttribute(name)) {
            return [];
        }

        logger.info(`Getting attribute signatures for: ${name}`);
        const attribute = this.attributeService.getAttribute(name);
        if (!attribute || !attribute.signatures) {
            return [];
        }

        // Check if attribute is valid for current control
        const validation = this.validateAttributeForControl(name, context.controlType);

        // Convert attribute signatures to SignatureInformation
        return attribute.signatures.map(sig => {
            // Handle both string and ParameterDefinition formats
            const params = sig.params.map(p => {
                const paramName = typeof p === 'string' ? p : p.name;
                return ParameterInformation.create(paramName);
            });
            
            // Format parameters with optional brackets
            const paramStrings = sig.params.map(p => {
                if (typeof p === 'string') {
                    return p;
                }
                return p.optional ? `[${p.name}]` : p.name;
            });
            
            const paramString = paramStrings.length > 0 ? paramStrings.join(', ') : '';
            const label = paramString ? `${name}(${paramString})` : name;
            
            let documentation = sig.description;
            
            // Add context warning if invalid
            if (!validation.isValid && context.controlType) {
                const prefix = validation.reason 
                    ? `⚠️ **${validation.reason}**\n\n`
                    : `⚠️ **Not typically used with ${context.controlType}**\n\n`;
                    
                if (validation.validControls && validation.validControls.length > 0) {
                    documentation = prefix +
                        `**Commonly used with:** ${validation.validControls.join(', ')}\n\n` +
                        `**Current context:** ${context.controlType}\n\n` +
                        documentation;
                } else {
                    documentation = prefix + documentation;
                }
            }
            // If valid, just show the normal signature description without extra text
            
            // Create SignatureInformation with MarkupContent for proper markdown rendering
            return {
                label,
                documentation: {
                    kind: 'markdown' as const,
                    value: documentation
                },
                parameters: params
            };
        });
    }

    /**
     * Validates if an attribute is appropriate for a control type
     */
    private validateAttributeForControl(
        attributeName: string,
        controlType: string | null
    ): {
        isValid: boolean;
        reason?: string;
        validControls?: string[];
    } {
        if (!controlType) {
            return { isValid: true }; // Can't validate without context
        }
        
        // Check against control's commonAttributes
        const control = this.controlService.getControl(controlType);
        if (control && control.commonAttributes) {
            const isValid = control.commonAttributes.includes(attributeName);
            
            if (!isValid) {
                // Get list of controls that DO support this attribute
                const validControls = this.getValidControlsForAttribute(attributeName);
                
                return {
                    isValid: false,
                    reason: `${attributeName} is not commonly used with ${controlType}`,
                    validControls: validControls.slice(0, 8) // Limit to first 8 for readability
                };
            }
            
            return { isValid: true };
        }
        
        // Fallback to attribute's applicableTo
        const attribute = this.attributeService.getAttribute(attributeName);
        if (attribute) {
            if (attribute.applicableTo.includes('CONTROL')) {
                return { isValid: true }; // Generic control attribute
            }
            
            // Check if it's structure-level only (WINDOW, REPORT, etc.)
            if (!attribute.applicableTo.includes('CONTROL')) {
                return {
                    isValid: false,
                    reason: `${attributeName} is only valid at structure level`,
                    validControls: []
                };
            }
        }
        
        return { isValid: true }; // Default to allow (let compiler catch errors)
    }

    /**
     * Gets list of controls that commonly use this attribute
     */
    private getValidControlsForAttribute(attributeName: string): string[] {
        const validControls: string[] = [];
        
        // Check window controls
        for (const control of this.controlService.getAllWindowControls()) {
            if (control.commonAttributes.includes(attributeName)) {
                validControls.push(control.name);
            }
        }
        
        return validControls;
    }
}
