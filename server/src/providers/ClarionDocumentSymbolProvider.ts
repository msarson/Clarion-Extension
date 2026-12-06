import { DocumentSymbol, Range, SymbolKind } from 'vscode-languageserver-types';

import LoggerManager from '../logger';
const logger = LoggerManager.getLogger("ClarionDocumentSymbolProvider");
logger.setLevel("error"); // Production: Only log errors
import { serverInitialized } from '../serverState';
import { Token, TokenType } from '../ClarionTokenizer.js';
import { HierarchyManager, ParentStackEntry } from './utils/HierarchyManager';
import { SymbolFinder } from './utils/SymbolFinder';
import { isAttributeKeyword, isDataType } from '../utils/AttributeKeywords';
import { ProcedureUtils } from '../utils/ProcedureUtils';
import { OmitCompileDetector, DirectiveBlock } from '../utils/OmitCompileDetector';
import { resolvePrefixedName, prefixedNameStartsLine, continuesPreviousLine } from '../utils/PrefixChain';
import { RESERVED_WORDS as RESERVED_LABEL_WORDS } from '../utils/ReservedWords';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { isBareExecutionMarker } from '../utils/ExecutionMarker';
import { tokensOnLine } from '../utils/TokenLineIndex';
import { DeclaredValueParser } from '../tokenizer/DeclaredValueParser';

/**
 * Extended DocumentSymbol with Clarion-specific metadata
 */
export interface ClarionDocumentSymbol extends DocumentSymbol {
    // Procedure/Method flags
    _isMethodImplementation?: boolean;
    _isMethodDeclaration?: boolean;
    _isGlobalProcedure?: boolean;
    _isSpecialRoutine?: boolean;
    _isInterface?: boolean;
    _isMapProcedure?: boolean;
    _finishesAt?: number;
    
    // Structure metadata
    _clarionPrefix?: string;
    _clarionLabel?: string;
    
    // Variable metadata
    _clarionType?: string;  // Just the data type (e.g., "long", "string(20)")
    _clarionDeclaration?: string;  // Complete declaration with attributes
    _clarionVarName?: string;
    /**
     * #864: the declaration's label as the source writes it (`Cust`, `ByName`, `MyClass.Init`,
     * `MyRoutine`), set on every symbol that has one. Undefined for a symbol without a label: a
     * MAP, MODULE, PROJECT or JOIN, an unlabelled structure, a window control. Read it through
     * symbolLabel() rather than parsing `name`, which is display text.
     */
    _symbolLabel?: string;
    _isPartOfStructure?: boolean;
    _structurePrefix?: string;
    _structureName?: string;
    _possibleReferences?: string[];
    
    // Container references
    $clarionProps?: ClarionDocumentSymbol;
    $clarionMethods?: ClarionDocumentSymbol;
    $clarionFunctions?: ClarionDocumentSymbol;
    
    // Sorting
    sortText?: string;
    
    // Override children to use our type
    children?: ClarionDocumentSymbol[];
}

/**
 * #864: a document symbol's label, or undefined when it has none. Hover, F12 and Ctrl+T all
 * read a symbol's label here, so they agree, and a change to the Outline's display text cannot
 * break them.
 */
export function symbolLabel(sym: DocumentSymbol): string | undefined {
    return (sym as ClarionDocumentSymbol)._symbolLabel;
}

const ClarionSymbolKind = {
    Root: SymbolKind.Module,
    Procedure: SymbolKind.Function,
    Routine: SymbolKind.Method,  // Changed from Property to Method for better icon
    Variable: SymbolKind.Variable,
    Table: SymbolKind.Struct,
    TablesGroup: SymbolKind.Namespace,
    Property: SymbolKind.Function,
    Method: SymbolKind.Function,
    Class: SymbolKind.Class
} as const;

const clarionStructureKindMap: Record<string, SymbolKind> = {
    CLASS: SymbolKind.Class,
    WINDOW: SymbolKind.Interface,       // 🧩
    SHEET: SymbolKind.Namespace,           // 📦
    TAB: SymbolKind.EnumMember,         // #
    GROUP: SymbolKind.Struct,           // 🏗️
    QUEUE: SymbolKind.Array,            // 📚
    RECORD: SymbolKind.Struct,          // 🏗️ RECORD is like GROUP - a structure container
    REPORT: SymbolKind.File,            // 📄
    JOIN: SymbolKind.Event,             // 🟢
    APPLICATION: SymbolKind.Interface,  // same as WINDOW
    TOOLBAR: SymbolKind.Object,         // 🧱
    MENUBAR: SymbolKind.Object,         // 🧱
    MENU: SymbolKind.Enum,              // 📜
    OPTION: SymbolKind.Constant,         // 🔘
    ROUTINE: SymbolKind.Method,
    VIEW: SymbolKind.Array,             // 📋
    FILE: SymbolKind.File,              // 📁
    BUTTON: SymbolKind.Boolean,         // 🔘
    LIST: SymbolKind.Array,             // 📋
    ITEM: SymbolKind.EnumMember,        // #
    STRING: SymbolKind.String           // 📝
};
export class ClarionDocumentSymbolProvider {
    classSymbolMap: Map<string, ClarionDocumentSymbol> = new Map();
    // 🚀 PERFORMANCE: Store tokensByLine as instance variable to avoid passing it everywhere
    private tokensByLine: Map<number, Token[]> = new Map();
    
    /**
     * 🌳 DEBUG: Dump symbol tree in human-readable format
     * Prefix: [TREE-DUMP] for easy filtering in logs
     */
    private dumpSymbolTree(symbols: ClarionDocumentSymbol[], depth = 0): void {
        const indent = "  ".repeat(depth);
        
        for (const symbol of symbols) {
            // Build symbol info
            const kindName = this.getSymbolKindName(symbol.kind);
            const line = symbol.range.start.line + 1; // Convert to 1-based
            const flags: string[] = [];
            
            // Add relevant flags
            if (symbol._isMethodImplementation) flags.push("METHOD-IMPL");
            if (symbol._isMethodDeclaration) flags.push("METHOD-DECL");
            if (symbol._isGlobalProcedure) flags.push("GLOBAL-PROC");
            if (symbol._isMapProcedure) flags.push("MAP-PROC");
            if (symbol._isSpecialRoutine) flags.push("SPECIAL-ROUTINE");
            if (symbol._clarionType) flags.push(`type:${symbol._clarionType}`);
            
            const flagStr = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
            
            logger.debug(`[TREE-DUMP] ${indent}├─ ${symbol.name}`);
            logger.debug(`[TREE-DUMP] ${indent}│  kind=${kindName}, detail="${symbol.detail}", line=${line}${flagStr}`);
            
            // Recurse into children
            if (symbol.children && symbol.children.length > 0) {
                this.dumpSymbolTree(symbol.children, depth + 1);
            }
        }
    }
    
    /**
     * 🌳 DEBUG: Dump symbol tree in compact format (single line per symbol)
     * Prefix: [TREE-COMPACT] for easy filtering in logs
     */
    private dumpSymbolTreeCompact(symbols: ClarionDocumentSymbol[], depth = 0): void {
        const indent = "│ ".repeat(depth);
        
        for (const symbol of symbols) {
            const line = symbol.range.start.line + 1;
            const childCount = symbol.children?.length || 0;
            const detail = symbol.detail ? ` "${symbol.detail}"` : "";
            const kindName = this.getSymbolKindName(symbol.kind);
            
            logger.debug(`[TREE-COMPACT] ${indent}├─ ${symbol.name}${detail} @L${line} [${kindName}] (${childCount} children)`);
            
            if (symbol.children && symbol.children.length > 0) {
                this.dumpSymbolTreeCompact(symbol.children, depth + 1);
            }
        }
    }
    
    /**
     * Helper to convert SymbolKind enum value to readable string
     */
    private getSymbolKindName(kind: SymbolKind): string {
        const kindNames: { [key: number]: string } = {
            [SymbolKind.File]: "File",
            [SymbolKind.Module]: "Module",
            [SymbolKind.Namespace]: "Namespace",
            [SymbolKind.Package]: "Package",
            [SymbolKind.Class]: "Class",
            [SymbolKind.Method]: "Method",
            [SymbolKind.Property]: "Property",
            [SymbolKind.Field]: "Field",
            [SymbolKind.Constructor]: "Constructor",
            [SymbolKind.Enum]: "Enum",
            [SymbolKind.Interface]: "Interface",
            [SymbolKind.Function]: "Function",
            [SymbolKind.Variable]: "Variable",
            [SymbolKind.Constant]: "Constant",
            [SymbolKind.String]: "String",
            [SymbolKind.Number]: "Number",
            [SymbolKind.Boolean]: "Boolean",
            [SymbolKind.Array]: "Array",
            [SymbolKind.Object]: "Object",
            [SymbolKind.Key]: "Key",
            [SymbolKind.Null]: "Null",
            [SymbolKind.EnumMember]: "EnumMember",
            [SymbolKind.Struct]: "Struct",
            [SymbolKind.Event]: "Event",
            [SymbolKind.Operator]: "Operator",
            [SymbolKind.TypeParameter]: "TypeParameter"
        };
        return kindNames[kind] || `Unknown(${kind})`;
    }
    
    /**
     * True when tokens[index] is a KEY/INDEX/PROJECT/JOIN-style keyword opening its
     * parameter list - not a label spelled like one (`Key  KEY(...)`, a RECORD field
     * `Index  LONG`) and not a reference inside another list (`PROJECT(Project)`) (#604).
     */
    private opensParenList(tokens: Token[], index: number): boolean {
        return tokens[index].type !== TokenType.Label && tokens[index + 1]?.value === "(";
    }

    /**
     * The attribute text that follows a declaration's closing paren on the same line,
     * e.g. `NAME('x'),NOCASE,PRIMARY` - without the leading comma or a trailing comment.
     */
    private collectLineAttributes(tokens: Token[], startIndex: number): string {
        const line = tokens[startIndex - 1]?.line;
        const parts: string[] = [];
        for (let j = startIndex; j < tokens.length && tokens[j].line === line; j++) {
            const t = tokens[j];
            if (t.type === TokenType.Comment || t.value === "|") break;
            parts.push(t.value);
        }
        return parts.join("").replace(/^,/, "");
    }

    public extractStringContents(rawString: string): string {
        // `*`, not `+`: an empty string `''` has empty contents, not itself (#818, MODULE('')).
        const match = rawString.match(/'([^']*)'/);
        return match ? match[1] : rawString;
    }

    /**
     * Extract content from parentheses starting at the given token index.
     * Returns the content and the index after the closing parenthesis.
     * `lastLine` bounds the scan to the owning structure, so a start index that is off
     * by one cannot run on to the end of the file (#604).
     */
    private extractParenContent(tokens: Token[], startIndex: number, lastLine?: number): { content: string, nextIndex: number } {
        const parenContent: string[] = [];
        let j = startIndex;
        let parenDepth = 1;

        while (j < tokens.length && parenDepth > 0) {
            const t = tokens[j];
            if (lastLine !== undefined && t.line > lastLine) break;
            if (t.value === "(") parenDepth++;
            else if (t.value === ")") parenDepth--;

            if (parenDepth > 0) parenContent.push(t.value);
            j++;
        }

        return {
            content: parenContent.join("").trim(),
            nextIndex: j
        };
    }

    /**
     * Check if a token value is a procedure attribute keyword (not a procedure name)
     * These are keywords that appear in MAP procedure declarations but are not procedure names
     * Now uses the centralized attribute list from the tokenizer
     */
    private isAttributeKeyword(value: string): boolean {
        return isAttributeKeyword(value);
    }

    /**
     * Create a Clarion document symbol (wrapper around DocumentSymbol.create with proper typing)
     */
    private createSymbol(
        name: string,
        detail: string,
        kind: SymbolKind,
        range: Range,
        selectionRange: Range,
        children: ClarionDocumentSymbol[]
    ): ClarionDocumentSymbol {
        return DocumentSymbol.create(name, detail, kind, range, selectionRange, children) as ClarionDocumentSymbol;
    }

    /**
     * Extract a specific attribute (like USE, DRIVER, PRE, AT) from tokens.
     * Returns the attribute content and the index after parsing.
     */
    private extractAttribute(
        tokens: Token[],
        startIndex: number,
        attributeName: string,
        line: number,
        sourceToken: Token
    ): { value: string, nextIndex: number } {
        let j = startIndex;

        while (j < tokens.length) {
            const t = tokens[j];

            // Stop if we hit a new line or another structure
            if (t.line !== line && t.line !== line + 1) break;
            if (t.type === TokenType.Structure && t !== sourceToken) break;

            // Look for the attribute token
            if (t.value.toUpperCase() === attributeName.toUpperCase() && 
                j + 1 < tokens.length && 
                tokens[j + 1].value === "(") {
                const result = this.extractParenContent(tokens, j + 2);
                return {
                    value: result.content,
                    nextIndex: result.nextIndex
                };
            }

            j++;
        }

        return { value: "", nextIndex: j };
    }

    public provideDocumentSymbols(tokens: Token[], documentUri: string, document?: TextDocument): ClarionDocumentSymbol[] {
        const perfStart = performance.now();
        if (!serverInitialized) {
            logger.warn(`⚠️ Server not initialized, skipping document symbols for: ${documentUri}`);
            return [];
        }
        
        // 🚀 PERFORMANCE: Build token index by line to avoid O(n²) lookups
        const perfIndexStart = performance.now();
        this.tokensByLine.clear();
        for (const token of tokens) {
            if (!this.tokensByLine.has(token.line)) {
                this.tokensByLine.set(token.line, []);
            }
            this.tokensByLine.get(token.line)!.push(token);
        }
        const perfIndexTime = performance.now() - perfIndexStart;
        logger.perf('Symbol: build index', { time_ms: perfIndexTime.toFixed(2), lines: this.tokensByLine.size });
        
        this.classSymbolMap.clear();
        const symbols: ClarionDocumentSymbol[] = [];

        // Enhanced parent stack that tracks finishesAt for each symbol
        const parentStack: Array<{ symbol: ClarionDocumentSymbol, finishesAt: number | undefined }> = [];
        let currentStructure: ClarionDocumentSymbol | null = null;
        let currentProcedure: ClarionDocumentSymbol | null = null;
        let currentClassImplementation: ClarionDocumentSymbol | null = null;
        let insideDefinitionBlock = false;
        let lastProcessedLine = -1;
        let pastCodeStatement = false; // Track if we're past CODE (no more variables allowed)
        // #618 — DATA opens a data section only inside a ROUTINE. "The DATA statement begins a
        // local data declaration section in a ROUTINE" (Language Reference, Program Source Code
        // Format). A procedure's own declarations sit between its header and CODE with no DATA
        // keyword, so a DATA token in a procedure body is an ordinary statement, not a section.
        let insideRoutine = false;

        // 🚀 PERFORMANCE: Track method implementations incrementally instead of scanning tree repeatedly
        let hasMethodImplementations = false;

        // CRITICAL FIX: Track the last method implementation to ensure variables are properly attached
        let lastMethodImplementation: ClarionDocumentSymbol | null = null;
        
        const perfLoopStart = performance.now();

        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            const { type, value, line, subType, finishesAt, executionMarker } = token;

            // Check if we've moved to a new line
            if (line > lastProcessedLine) {
                // Check if any structures should be popped based on finishesAt
                const result = HierarchyManager.checkAndPopCompletedStructures(
                    parentStack, 
                    line, 
                    tokens, 
                    this.tokensByLine, 
                    hasMethodImplementations
                );

                // CRITICAL FIX: Check if we need to reset lastMethodImplementation
                // This happens when a new global procedure is encountered
                if (result.shouldResetLastMethodImplementation) {
                    lastMethodImplementation = null;
                }

                // Update current structure and procedure references
                currentStructure = HierarchyManager.getCurrentParent(parentStack);

                // Update the procedure reference if the current structure is a procedure
                currentProcedure = currentStructure?.kind === ClarionSymbolKind.Procedure ? currentStructure : null;

                // CRITICAL FIX: If we don't have a current procedure but we have a last method implementation,
                // use that as the current procedure for variables
                if (!currentProcedure && lastMethodImplementation) {
                    currentProcedure = lastMethodImplementation;
                }

                lastProcessedLine = line;
            }

            if (executionMarker?.value.toUpperCase() === "CODE") {
                insideDefinitionBlock = false;
            }

            // Check if current token is CODE execution marker - stop variable processing
            // #865 — only a CODE alone on its line; `code = 1` is a statement
            if (type === TokenType.ExecutionMarker && value.toUpperCase() === "CODE" &&
                isBareExecutionMarker(token, l => tokensOnLine(tokens, l))) {
                pastCodeStatement = true;
                
                // For method implementations, clear currentProcedure AND pop from parent stack
                
                // For method implementations, clear currentProcedure AND pop from parent stack
                
                // For method implementations, clear currentProcedure AND pop from parent stack
                // This prevents variables/symbols after CODE from being attached
                if (currentProcedure && currentProcedure._isMethodImplementation) {
                    currentProcedure = null;
                    
                    // CRITICAL: Also pop the method from parentStack and update currentStructure
                    // This ensures the next method implementation isn't added as a child
                    for (let si = parentStack.length - 1; si >= 0; si--) {
                        if (parentStack[si].symbol._isMethodImplementation) {
                            parentStack.splice(si, 1);
                            break; // Only pop the current method, not all methods
                        }
                    }
                    
                    // Update currentStructure to point to the parent (should be Methods container)
                    currentStructure = HierarchyManager.getCurrentParent(parentStack);
                }
                
                // Continue to next token - don't process anything on CODE line
                continue;
            }

            // Check if current token is DATA execution marker - allow variable processing for routines
            if (type === TokenType.ExecutionMarker && value.toUpperCase() === "DATA") {
                // #618: only inside a ROUTINE. In a procedure's CODE section this token is an
                // ordinary statement — `GetAction:Data = 1`, whose 9-character prefix the
                // tokenizer splits at the colon, or a variable plainly called `Data`. Reopening
                // declarations there made every following IF/OF/DO line an outline entry named
                // after the expression with its operators dropped ("Loc:Flag AND01").
                // #865 — and only a DATA alone on its line: `data = 1` is a statement.
                if (insideRoutine && isBareExecutionMarker(token, l => tokensOnLine(tokens, l))) {
                    pastCodeStatement = false;
                }
                continue;
            }

            // CRITICAL: After CODE, only process ROUTINE tokens and new PROCEDURE declarations
            // Skip everything else (function calls, assignments, control structures, etc.)
            if (pastCodeStatement) {
                // Allow ROUTINE declarations (both the label and the ROUTINE keyword)
                if (type === TokenType.Label && i + 1 < tokens.length && 
                    tokens[i + 1].value.toUpperCase() === "ROUTINE") {
                    // Let it fall through to ROUTINE handling below
                } 
                else if (type === TokenType.Keyword && value.toUpperCase() === "ROUTINE") {
                    // Let it fall through to ROUTINE handling below
                }
                // Allow new PROCEDURE/METHOD implementations with CODE marker (new procedure starting)
                else if ((subType === TokenType.Procedure || subType === TokenType.GlobalProcedure || 
                          subType === TokenType.MethodImplementation) &&
                         token.executionMarker?.value.toUpperCase() === "CODE") {
                    // This is a NEW procedure/method starting - reset pastCodeStatement
                    pastCodeStatement = false;
                    // Let it fall through to procedure handling
                }
                // Skip everything else
                else {
                    continue;
                }
            }

            if (type === TokenType.Structure) {
                this.handleStructureToken(tokens, i, symbols, parentStack, currentStructure, this.tokensByLine);
                currentStructure = HierarchyManager.getCurrentParent(parentStack);
                
                // Special handling for MAP and MODULE structures
                if (value.toUpperCase() === "MAP" || value.toUpperCase() === "MODULE") {
                    // Look ahead for procedure declarations inside this structure.
                    // Bound the scan with the structure's own finishesAt — already computed by the
                    // tokenizer with correct nesting depth — instead of re-deriving the end here.
                    // The previous approach accepted an END only if no Structure token had been seen
                    // since: a nested MODULE inside a MAP (or any nested structure) is itself a
                    // Structure token, so that condition could never become true again once one
                    // appeared, and the scan ran unbounded through the rest of the file — mis-marking
                    // later identifier-followed-by-paren tokens (e.g. WINDOW attributes like FONT(...),
                    // VALUE(...), FROM(...)) as MAP/MODULE procedures.
                    let j = i + 1;
                    let lastProcedureLine = -1; // Track the line of the last identified procedure
                    const scanEndLine = finishesAt ?? line;

                    while (j < tokens.length && tokens[j].line <= scanEndLine) {
                        const nextToken = tokens[j];

                        // If we find a procedure declaration with PROCEDURE or FUNCTION keyword, mark it
                        if (nextToken.type === TokenType.Keyword &&
                            ProcedureUtils.isProcedureKeyword(nextToken.value)) {
                            // Mark this as a MAP/MODULE procedure
                            nextToken.subType = TokenType.MapProcedure;
                            lastProcedureLine = nextToken.line;
                            logger.debug(`Marked procedure at line ${nextToken.line} as MAP/MODULE procedure`);
                        }
                        // Special case for MAP: Look for procedure declarations without PROCEDURE keyword
                        // Format: ProcedureName(parameters),returnType
                        // Can be Label token (column 0), Function token (no space), or Variable token (indented with space)
                        // BUT exclude attribute keywords: dll, name, raw, pascal, proc, etc.
                        // CRITICAL FIX: Only mark as procedure if it's on a NEW line (not the same line as last procedure)
                        // This prevents attribute keywords on the same line from being treated as procedures
                        else if ((nextToken.type === TokenType.Label ||
                                 nextToken.type === TokenType.Function ||
                                 nextToken.type === TokenType.Variable) &&
                                nextToken.line !== lastProcedureLine && // NEW: Must be on different line
                                // #789: an indented `XL:Column:S` arrives as `XL:Column` `:` `S`;
                                // the name is the whole chain, and it must start its line (#597),
                                // which also keeps a type argument like GROUP(CFG:Type) out.
                                prefixedNameStartsLine(tokens, j) &&
                                j + 1 < tokens.length &&
                                tokens[j + 1].value === "(" &&
                                nextToken.value.toUpperCase() !== "MODULE" &&
                                nextToken.value.toUpperCase() !== "MAP" &&
                                !this.isAttributeKeyword(resolvePrefixedName(tokens, j).name)) {
                            // This looks like a procedure declaration in shorthand MAP syntax
                            nextToken.subType = TokenType.MapProcedure;
                            // CRITICAL: Set token.label to the procedure name, prefix chain included
                            nextToken.label = resolvePrefixedName(tokens, j).name;
                            lastProcedureLine = nextToken.line; // Track this line as having a procedure
                            logger.debug(`Marked shorthand procedure ${nextToken.label} at line ${nextToken.line} as MAP/MODULE procedure`);
                        }
                        
                        j++;
                    }
                }
                
                continue;
            }

            if (type === TokenType.WindowElement) {
                this.handleWindowElementToken(tokens, i, symbols, currentProcedure, currentStructure);
                continue;
            }
            if (type === TokenType.PropertyFunction && value.toUpperCase() === "PROJECT") {
                this.handleProjectToken(tokens, i, symbols, currentProcedure, currentStructure);
                continue;
            }
            if (type === TokenType.Keyword && value.toUpperCase() === "KEY") {
                // A FILE's keys are listed by the FILE look-ahead; a second entry here
                // duplicated every one of them (#605). KEY anywhere else is a type name.
                continue;
            }


            if ((subType === TokenType.Procedure || subType === TokenType.Class ||
                subType === TokenType.GlobalProcedure || subType === TokenType.MethodImplementation ||
                subType === TokenType.InterfaceMethod || subType === TokenType.MapProcedure ||
                subType === TokenType.Routine)) {

                logger.info(`Processing token type=${type}, subType=${subType}, value='${value}', line=${token.line}, label='${token.label}'`);
                
                const isImplementation = token.executionMarker?.value.toUpperCase() === "CODE";
                if (isImplementation || token.finishesAt !== undefined) {
                    // CRITICAL FIX: Before processing a new method implementation, FORCE pop all methods from stack
                    // Don't wait for checkAndPopCompletedStructures - do it NOW
                    if ((token.subType === TokenType.MethodImplementation || subType === TokenType.MethodImplementation)) {
                        // FORCE remove ALL method implementations from the stack
                        for (let si = parentStack.length - 1; si >= 0; si--) {
                            if (parentStack[si].symbol._isMethodImplementation) {
                                parentStack.splice(si, 1);
                            }
                        }
                        
                        // Update currentStructure to remove stale references
                        currentStructure = HierarchyManager.getCurrentParent(parentStack);
                    }
                    
                    // Now process the new procedure/method
                    const result = this.handleProcedureOrClassToken(tokens, i, symbols, currentStructure, token.subType || subType);

                    // Check if this is a method implementation (e.g., ThisWindow.Init)
                    const isMethodImplementation = result.procedureSymbol._isMethodImplementation;

                    if (isMethodImplementation) {
                        // 🚀 PERFORMANCE: Set flag to avoid recursive tree scanning later
                        hasMethodImplementations = true;
                        
                        // CRITICAL FIX: For method implementations, we DO need to update currentProcedure
                        // This ensures variables defined inside the method are attached to it
                        currentProcedure = result.procedureSymbol;
                        currentClassImplementation = result.classImplementation;

                        // CRITICAL FIX: Track the last method implementation
                        lastMethodImplementation = result.procedureSymbol;

                        // Add method implementation to parent stack with its finishesAt value
                        // This ensures structures/routines inside are properly nested
                        if (result.procedureSymbol._finishesAt !== undefined) {
                            HierarchyManager.pushToStack(parentStack, result.procedureSymbol, result.procedureSymbol._finishesAt);
                            currentStructure = result.procedureSymbol;
                        }
                    } else {
                        // For regular procedures, update the current procedure and structure
                        currentProcedure = result.procedureSymbol;
                        currentClassImplementation = result.classImplementation;

                        // CRITICAL FIX: Reset lastMethodImplementation when a new global procedure is encountered
                        if (result.procedureSymbol._isGlobalProcedure) {
                            lastMethodImplementation = null;
                        }

                        // Add procedure to parent stack with its finishesAt value if available
                        if (result.procedureSymbol._finishesAt !== undefined) {
                            HierarchyManager.pushToStack(parentStack, result.procedureSymbol, result.procedureSymbol._finishesAt);
                            currentStructure = result.procedureSymbol;
                        }
                    }

                    // Skip tokens that were already processed (parameters on the procedure line)
                    i = result.lastTokenIndex;

                    // Reset pastCodeStatement flag when entering new procedure/method
                    pastCodeStatement = false;
                    // #618 — a ROUTINE is the only scope a DATA section can open in, and a new
                    // PROCEDURE ends the previous routine's scope.
                    insideRoutine = subType === TokenType.Routine;
                    // #533 — a ROUTINE holds declarations only when it opens a DATA section;
                    // without one it is executable code from its first line and has no CODE
                    // marker to flip the flag back, so `IF x THEN DO Name END` read as a
                    // declaration "DO Name" (field icon, name cut at the prefix colon).
                    if (subType === TokenType.Routine && !token.hasLocalData) {
                        pastCodeStatement = true;
                    }

                    // CRITICAL FIX: If the procedure has no local variables (CODE immediately follows),
                    // set pastCodeStatement to true to prevent execution code from appearing in outline
                    // Check if CODE is on the very next line with no variable declarations in between
                    if (token.executionMarker) {
                        const codeLineNum = token.executionMarker.line;
                        // Check if there are any Type or Variable tokens between current line and CODE line
                        let hasVariablesBetween = false;
                        for (let j = i + 1; j < tokens.length && tokens[j].line < codeLineNum; j++) {
                            const t = tokens[j];
                            if (t.type === TokenType.Type || t.type === TokenType.Label || 
                                (t.type === TokenType.Variable && t.line > line)) {
                                hasVariablesBetween = true;
                                break;
                            }
                        }
                        // If CODE immediately follows with no variables, set flag to true
                        if (!hasVariablesBetween) {
                            pastCodeStatement = true;
                        }
                    }

                    insideDefinitionBlock = true;
                } else {
                    const procedureDefSymbol = this.handleProcedureDefinitionToken(tokens, i, symbols, currentStructure);

                    // Check if we need to add this procedure definition to the parent stack
                    // This would be the case for procedure definitions with a finishesAt value
                    if (procedureDefSymbol._finishesAt !== undefined) {
                        HierarchyManager.pushToStack(parentStack, procedureDefSymbol, procedureDefSymbol._finishesAt);
                        // Update current structure reference
                        currentStructure = procedureDefSymbol;
                    }
                }
                continue;
            }



            const insideClassOrModule =
                currentStructure?.kind === SymbolKind.Class ||
                currentStructure?.name?.startsWith("MODULE") ||
                currentStructure?.name?.startsWith("MAP");
            const sub = token.subType as TokenType;
            // CRITICAL FIX: Also check for method declarations
            if ((insideDefinitionBlock || insideClassOrModule) &&
                (
                    (type === TokenType.Keyword && ProcedureUtils.isProcedureKeyword(value)) ||
                    sub === TokenType.MethodDeclaration ||
                    sub === TokenType.InterfaceMethod ||
                    sub === TokenType.MapProcedure
                )) {


                // Pass the token's subType to handleProcedureDefinitionToken
                const procedureDefSymbol = this.handleProcedureDefinitionToken(tokens, i, symbols, currentStructure);

                // Check if we need to add this procedure definition to the parent stack
                // This would be the case for procedure definitions with a finishesAt value
                if (procedureDefSymbol._finishesAt !== undefined) {
                    HierarchyManager.pushToStack(parentStack, procedureDefSymbol, procedureDefSymbol._finishesAt);
                    // Update current structure reference
                    currentStructure = procedureDefSymbol;
                }

                continue;
            }
            // 🧠 ROUTINE block inside a PROCEDURE or METHOD
            if (type === TokenType.Keyword && value.toUpperCase() === "ROUTINE") {
                const labelToken = tokens[i - 1];
                const routineName = labelToken?.type === TokenType.Label ? labelToken.value : "UnnamedRoutine";
                const endLine = token.finishesAt ?? token.line;

                // CRITICAL FIX: Check if this is a special routine with :: in the name
                const isSpecialRoutine = routineName.includes("::");

                // Create the routine symbol with (Routine) suffix in the name
                const routineSymbol = this.createSymbol(
                    `${routineName} (Routine)`,
                    "",  // Empty detail since we're including it in the name
                    ClarionSymbolKind.Routine,
                    this.getTokenRange(tokens, token.line, endLine),
                    this.getTokenRange(tokens, token.line, endLine),
                    []
                );

                // Store finishesAt for later use
                if (token.finishesAt) {
                    routineSymbol._finishesAt = token.finishesAt;
                }

                routineSymbol._clarionVarName = routineName;
                routineSymbol._symbolLabel = routineName;
                routineSymbol._clarionType = 'ROUTINE';

                // Mark special routines
                if (isSpecialRoutine) {
                    routineSymbol._isSpecialRoutine = true;
                }

                // FLATTEN OUTLINE: Always add routines to root level for sticky scroll support
                // The structure view (StructureViewProvider.ts) handles routine nesting separately
                symbols.push(routineSymbol);
                logger.info(`✅ ROUTINE added to root symbols: "${routineName}" at line ${token.line}`);

                // ALWAYS push routines to parent stack so structure view can nest them
                HierarchyManager.pushToStack(parentStack, routineSymbol, token.finishesAt);
                logger.info(`📚 ROUTINE pushed to parentStack for structure nesting: "${routineName}"`);


                // Reset pastCodeStatement if this routine has local data (DATA section)
                // Variables are allowed between DATA and CODE in routines
                insideRoutine = true;   // #618 — a DATA section is legal from here
                if (token.hasLocalData) {
                    pastCodeStatement = false;
                }

                continue;
            }

            // Handle variable declarations - check for Type tokens (BYTE, LONG, etc) and TypeAnnotation (STRING(255), CSTRING(100), etc)
            // CRITICAL: Don't process variables after CODE statement
            // (#546: the FunctionArgumentParameter token type is no longer produced — a
            // parametrized type such as CSTRING(1024) is a Type token, spaced or not.)
            // #819: a colon type such as `Q:Type` is one StructurePrefix token; it is a declaration's
            // type when the name before it on the same line is a label - which starts in column 0
            // (a colon name after `and` or `CASE` in code is not a type), and is not a reserved word
            // (`OF STATE:Ohio` in column 1 starts a statement, #701).
            const isColonType = type === TokenType.StructurePrefix && i > 0 && tokens[i - 1].line === line &&
                resolvePrefixedName(tokens, i - 1).start === 0 &&
                !RESERVED_LABEL_WORDS.has(tokens[i - 1].value.toUpperCase());
            // #826: so is LIKE, `QTDAmount  LIKE(Amount)` - its own token type (TypeReference).
            if (!pastCodeStatement && (type === TokenType.Type || type === TokenType.TypeAnnotation || type === TokenType.ReferenceVariable || type === TokenType.Variable || type === TokenType.TypeReference || isColonType) && i > 0) {
                logger.info(`✅ SymbolProvider: Calling handleVariableToken for token index=${i}, type=${type}, value="${token.value}", line=${token.line}`);
                this.handleVariableToken(tokens, i, symbols, currentStructure, currentProcedure, lastMethodImplementation, parentStack);

                continue;
            }

            // CRITICAL: Skip Variable tokens after CODE (execution code)
            if (pastCodeStatement && type === TokenType.Variable) {
                continue;
            }

            if (type === TokenType.EndStatement) {
                // We'll handle END statements differently now - they're just markers
                // The actual structure popping happens based on finishesAt lines
                // But we'll still use this to handle cases where finishesAt isn't available
                this.handleEndStatementToken(parentStack, line);
                currentStructure = HierarchyManager.getCurrentParent(parentStack);
                currentProcedure = currentStructure?.kind === ClarionSymbolKind.Procedure ? currentStructure : null;
            }
        }



        // No need for final sorting here since we're sorting as symbols are added
        // This ensures symbols are already in the correct order when VS Code renders the outline
        
        // 🌳 DEBUG: Tree dump disabled for performance
        // Uncomment these lines if you need to debug the symbol tree structure
        // console.log("[TREE-DUMP] ========================================");
        // console.log("[TREE-DUMP] Symbol Tree - Detailed View");
        // console.log("[TREE-DUMP] ========================================");
        // this.dumpSymbolTree(symbols);
        
        // console.log("\n[TREE-COMPACT] ========================================");
        // console.log("[TREE-COMPACT] Symbol Tree - Compact View");
        // console.log("[TREE-COMPACT] ========================================");
        // this.dumpSymbolTreeCompact(symbols);
        
        // console.log("\n[TREE-JSON] ========================================");
        // console.log("[TREE-JSON] Symbol Tree - JSON (for programmatic analysis)");
        // console.log("[TREE-JSON] ========================================");
        // console.log("[TREE-JSON]", JSON.stringify(symbols, null, 2));

        // POST-PROCESSING: Move CODE markers to end of procedure/routine children
        this.moveCODEMarkersToEnd(symbols);

        // CLEANUP: Remove internal routing properties before serialization
        // These create circular references and shouldn't be sent to the client
        this.cleanupInternalProperties(symbols);

        // Filter out symbols in OMIT/COMPILE blocks if document is provided
        const perfFilterStart = performance.now();
        if (document) {
            this.filterOmittedSymbols(symbols, tokens, document);
        }
        const perfFilterTime = performance.now() - perfFilterStart;
        
        const perfLoopTime = performance.now() - perfLoopStart;
        const perfTotalTime = performance.now() - perfStart;
        
        logger.perf('🚀 Symbol: COMPLETE', {
            total_ms: perfTotalTime.toFixed(2),
            loop_ms: perfLoopTime.toFixed(2),
            filter_ms: perfFilterTime.toFixed(2),
            tokens: tokens.length,
            symbols: symbols.length,
            lines: this.tokensByLine.size
        });

        return symbols;
    }
    
    /**
     * Remove internal $clarion* properties that create circular references
     * These are only used during symbol building for routing
     */
    private cleanupInternalProperties(symbols: ClarionDocumentSymbol[]): void {
        for (const symbol of symbols) {
            // Remove internal routing properties
            delete symbol.$clarionProps;
            delete symbol.$clarionMethods;
            delete symbol.$clarionFunctions;
            
            // Recursively clean children
            if (symbol.children && symbol.children.length > 0) {
                this.cleanupInternalProperties(symbol.children);
            }
        }
    }
    
    /**
     * Filter out symbols that are within OMIT/COMPILE blocks
     */
    private filterOmittedSymbols(symbols: ClarionDocumentSymbol[], tokens: Token[], document: TextDocument): void {
        // 🚀 PERF: Build directive blocks ONCE instead of for every symbol
        const blocks = OmitCompileDetector.findDirectiveBlocks(tokens, document);
        this.filterOmittedSymbolsWithBlocks(symbols, blocks);
    }
    
    /**
     * Recursive helper that uses pre-computed directive blocks
     */
    private filterOmittedSymbolsWithBlocks(symbols: ClarionDocumentSymbol[], blocks: DirectiveBlock[]): void {
        for (let i = symbols.length - 1; i >= 0; i--) {
            const symbol = symbols[i];
            const symbolLine = symbol.range.start.line;
            
            // Check if this symbol is in an omitted region using pre-computed blocks
            if (OmitCompileDetector.isLineOmittedWithBlocks(symbolLine, blocks)) {
                // Remove this symbol
                symbols.splice(i, 1);
            } else if (symbol.children && symbol.children.length > 0) {
                // Recursively filter children
                this.filterOmittedSymbolsWithBlocks(symbol.children, blocks);
            }
        }
    }
    /**
     * POST-PROCESSING: Move CODE markers to the end of routine children (after DATA)
     * For procedures, CODE stays at the beginning (after local vars)
     * For routines with DATA, CODE moves to the end (after DATA vars)
     */
    private moveCODEMarkersToEnd(symbols: ClarionDocumentSymbol[]): void {
        for (const symbol of symbols) {
            // Check if this symbol has children
            if (symbol.children && symbol.children.length > 0) {
                // Only move CODE for ROUTINES (identified by kind), not procedures
                // Routines have kind = ClarionSymbolKind.Routine (6 = Method in SymbolKind)
                // Only move CODE for ROUTINES (kind = 6 = SymbolKind.Method), not procedures
                // Procedures have kind = 12 = SymbolKind.Function
                const isRoutine = symbol.kind === 6; // SymbolKind.Method
                
                if (isRoutine) {
                    // Check if any child is a CODE marker
                    const codeMarkerIndex = symbol.children.findIndex(c => c.name === "CODE");
                    if (codeMarkerIndex >= 0 && codeMarkerIndex < symbol.children.length - 1) {
                        // CODE marker exists and is NOT at the end - move it
                        const codeMarker = symbol.children.splice(codeMarkerIndex, 1)[0];
                        symbol.children.push(codeMarker);
                    }
                }
                
                // Recursively process children
                this.moveCODEMarkersToEnd(symbol.children);
            }
        }
    }

    private handleProjectToken(
        tokens: Token[],
        index: number,
        symbols: ClarionDocumentSymbol[],
        currentStructure: ClarionDocumentSymbol | null,
        currentProcedure: ClarionDocumentSymbol | null
    ): void {
        const token = tokens[index];
        const { line } = token;

        // Extract what's inside the parentheses: PROJECT(INV:Customer)
        let projectValue = "PROJECT";
        const parenStart = tokens[index + 1];
        const parenContent = [];

        let j = index + 2;
        // Without its own "(" there is no list to read - the scan would run to EOF (#604)
        let parenDepth = parenStart?.value === "(" ? 1 : 0;

        while (j < tokens.length && parenDepth > 0) {
            const t = tokens[j];
            if (t.value === "(") parenDepth++;
            else if (t.value === ")") parenDepth--;

            if (parenDepth > 0) parenContent.push(t.value);
            j++;
        }

        if (parenContent.length > 0) {
            projectValue = parenContent.join("").trim();
        }

        // Create a more descriptive display name that shows the field being projected
        const displayName = `PROJECT(${projectValue})`;

        const projectSymbol = this.createSymbol(
            displayName,
            "", // Empty detail since we're including it in the name
            SymbolKind.Property,
            this.getTokenRange(tokens, line, line),
            this.getTokenRange(tokens, line, line),
            []
        );

        const target = currentStructure || currentProcedure;
        this.addSymbolToParent(projectSymbol, target, symbols);
    }

    private handleStructureToken(
        tokens: Token[],
        index: number,
        symbols: ClarionDocumentSymbol[],
        parentStack: Array<{ symbol: ClarionDocumentSymbol, finishesAt: number | undefined }>,
        currentStructure: ClarionDocumentSymbol | null,
        tokensByLine: Map<number, Token[]>
    ): void {
        const token = tokens[index];
        const { value, line, finishesAt } = token;

        const foldingOnly = ["IF", "LOOP", "CASE", "BEGIN", "EXECUTE", "ITEMIZE", "BREAK", "ACCEPT"];
        if (foldingOnly.includes(value.toUpperCase())) return;
        // #504: JOIN is now a Structure token (so it folds and closes its own END); the
        // VIEW branch below already renders JOIN/PROJECT children by look-ahead.
        if (value.toUpperCase() === "JOIN") return;
        // Handle UI controls that are one-liners (no END statement)
        // BUTTON is now handled by WindowElement token type
        const oneLineControls: string[] = [];
        const isOneLineControl = oneLineControls.includes(value.toUpperCase());


        if (value.toUpperCase() === "MODULE") {
            // 🚀 PERFORMANCE: Use indexed lookup instead of filter
            const sameLineTokens = tokensByLine.get(token.line) || [];
            const currentIndex = sameLineTokens.findIndex(t => t === token);

            // Look backwards on the same line for a comma (i.e., inside `CLASS(...)`)
            for (let j = currentIndex - 1; j >= 0; j--) {
                const prev = sameLineTokens[j];
                if (prev.value === ',') {
                    return;
                }
                if (prev.value === '(' || prev.type === TokenType.Structure || prev.type === TokenType.Keyword) {
                    break; // likely not an attribute list
                }
            }
        }

        const labelName = token.label ? token.label : "";// this.findStructureLabelName(tokens, index);
        const upperValue = value.toUpperCase();
        const structureKind = clarionStructureKindMap[upperValue] ?? ClarionSymbolKind.TablesGroup;

        let displayName: string;
        if (upperValue === "JOIN") {
            const nextToken = tokens[index + 1];
            if (nextToken && nextToken.value === "(") {
                const result = this.extractParenContent(tokens, index + 2);
                displayName = `JOIN (${result.content})`;
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "MODULE") {
            // Extract file path from MODULE('filepath') if present
            const nextToken = tokens[index + 1];
            if (nextToken && nextToken.value === "(") {
                const result = this.extractParenContent(tokens, index + 2);
                const filePath = this.extractStringContents(result.content);
                displayName = labelName ? `MODULE('${filePath}') (${labelName})` : `MODULE('${filePath}')`;
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "TAB") {
            // Extract tab name from TAB('Tracking') syntax
            const nextToken = tokens[index + 1];
            if (nextToken && nextToken.value === "(") {
                const parenResult = this.extractParenContent(tokens, index + 2);
                const tabName = this.extractStringContents(parenResult.content);
                
                // Look for USE parameter after the tab name
                const useResult = this.extractAttribute(tokens, parenResult.nextIndex, "USE", line, token);
                
                // Create a display name with the tab name and USE parameter
                if (tabName && useResult.value) {
                    displayName = `TAB('${tabName}') USE(${useResult.value})`;
                } else if (tabName) {
                    displayName = `TAB('${tabName}')`;
                } else {
                    displayName = labelName ? `${value} (${labelName})` : value;
                }
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "MENU") {
            // For MENU elements like: MENU('&File'),USE(?FileMenu)
            const nextToken = tokens[index + 1];
            if (nextToken && nextToken.value === "(") {
                const parenResult = this.extractParenContent(tokens, index + 2);
                const menuText = this.extractStringContents(parenResult.content);
                
                // Look for USE parameter after the menu text
                const useResult = this.extractAttribute(tokens, parenResult.nextIndex, "USE", line, token);
                
                // Create a display name with the menu text and USE parameter
                if (menuText && useResult.value) {
                    displayName = `MENU('${menuText}') USE(${useResult.value})`;
                } else if (menuText) {
                    displayName = `MENU('${menuText}')`;
                } else {
                    displayName = labelName ? `${value} (${labelName})` : value;
                }
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "SHEET") {
            // For SHEET elements like: SHEET,AT(0,0,758,387),USE(?WindowSheet),NOSHEET,WIZARD
            const useResult = this.extractAttribute(tokens, index + 1, "USE", line, token);
            
            // Create a display name with the USE parameter
            if (useResult.value) {
                displayName = `SHEET USE(${useResult.value})`;
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "OLE") {
            // For OLE elements like: OLE,AT(3,2,753,229),USE(?SchedulerControl),COMPATIBILITY(021H)
            const useResult = this.extractAttribute(tokens, index + 1, "USE", line, token);
            
            // Create a display name with the USE parameter
            if (useResult.value) {
                displayName = `OLE USE(${useResult.value})`;
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "MENUBAR") {
            // For MENUBAR elements like: MENUBAR,USE(?Menubar)
            const useResult = this.extractAttribute(tokens, index + 1, "USE", line, token);
            
            // Create a display name with the USE parameter
            if (useResult.value) {
                displayName = `MENUBAR USE(${useResult.value})`;
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "WINDOW" || upperValue === "APPLICATION") {
            // For WINDOW elements like: WINDOW('Accura scheduling'),AT(,,759,389),FONT('Segoe UI',8,,FONT:regular),RESIZE,ALRT(CtrlZ)
            // or APPLICATION elements which are similar
            const nextToken = tokens[index + 1];
            if (nextToken && nextToken.value === "(") {
                const parenResult = this.extractParenContent(tokens, index + 2);
                const title = this.extractStringContents(parenResult.content);
                
                // Create a display name with the title and label
                if (title) {
                    displayName = labelName ?
                        `${value}('${title}') (${labelName})` :
                        `${value}('${title}')`;
                } else {
                    displayName = labelName ? `${value} (${labelName})` : value;
                }
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "VIEW") {
            // For VIEW elements like: VIEW(Entries)
            const nextToken = tokens[index + 1];
            if (nextToken && nextToken.value === "(") {
                const parenResult = this.extractParenContent(tokens, index + 2);
                const viewFile = parenResult.content;
                
                // Create a display name with the view file
                if (viewFile) {
                    displayName = labelName ?
                        `${value}(${viewFile}) (${labelName})` :
                        `${value}(${viewFile})`;
                } else {
                    displayName = labelName ? `${value} (${labelName})` : value;
                }
            } else {
                displayName = labelName ? `${value} (${labelName})` : value;
            }
        } else if (upperValue === "FILE" || upperValue === "GROUP" || upperValue === "QUEUE") {
            // For FILE/GROUP/QUEUE elements like: FILE,DRIVER('TOPSPEED'),PRE(SHI),CREATE,BINDABLE,THREAD
            const driverResult = upperValue === "FILE" ? 
                this.extractAttribute(tokens, index + 1, "DRIVER", line, token) : 
                { value: "", nextIndex: index + 1 };
            const preResult = this.extractAttribute(tokens, index + 1, "PRE", line, token);
            
            // For GROUP: extract OVER and DIM attributes
            const overResult = upperValue === "GROUP" ? 
                this.extractAttribute(tokens, index + 1, "OVER", line, token) : 
                { value: "", nextIndex: index + 1 };
            const dimResult = this.extractAttribute(tokens, index + 1, "DIM", line, token);
            
            const driverValue = driverResult.value ? this.extractStringContents(driverResult.value) : "";
            const preValue = preResult.value;
            const overValue = overResult.value;
            const dimValue = dimResult.value;

            // Create a display name with the DRIVER, PRE, OVER, and DIM values
            let displayParts = [];

            if (labelName) {
                displayParts.push(`${upperValue} (${labelName})`);
            } else {
                displayParts.push(upperValue);
            }

            if (driverValue) {
                displayParts.push(driverValue);
            }

            if (preValue) {
                displayParts.push(`PRE(${preValue})`);
            }
            
            if (overValue) {
                displayParts.push(`OVER(${overValue})`);
            }
            
            if (dimValue) {
                displayParts.push(`DIM(${dimValue})`);
            }

            displayName = displayParts.join(",");
        } else {
            displayName = labelName ? `${value} (${labelName})` : value;
        }

        const structureSymbol = this.createSymbol(
            displayName,
            "",
            structureKind,
            this.getTokenRange(tokens, line, finishesAt ?? line),
            this.getTokenRange(tokens, line, finishesAt ?? line),
            []
        );
        
        // Populate _clarionVarName and _clarionType for labeled structures so hover/type
        // resolution has the same data as variable symbols without re-parsing tokens.
        if (labelName) {
            structureSymbol._clarionVarName = labelName;
            structureSymbol._symbolLabel = labelName;
            // CLASS, QUEUE and GROUP may carry an optional base/type arg: CLASS(Base)
            if (upperValue === "CLASS" || upperValue === "QUEUE" || upperValue === "GROUP") {
                const sameLineAfter = (tokensByLine.get(line) ?? []).filter(t => t.start > token.start);
                let inParen = false;
                let typeArg: string | undefined;
                for (const t of sameLineAfter) {
                    if (t.value === "(") { inParen = true; continue; }
                    if (t.value === ")") break;
                    if (inParen && (t.type === TokenType.Label || t.type === TokenType.Variable || t.type === TokenType.Type)) {
                        typeArg = t.value;
                        break;
                    }
                }
                structureSymbol._clarionType = typeArg ? `${upperValue}(${typeArg})` : upperValue;
            } else {
                structureSymbol._clarionType = upperValue;
            }
        }

        // Store metadata for structures that might have prefixes and labels
        if (upperValue === "FILE" || upperValue === "GROUP" || upperValue === "QUEUE") {
            const preResult = this.extractAttribute(tokens, index + 1, "PRE", line, token);
            
            if (preResult.value) {
                structureSymbol._clarionPrefix = preResult.value;
            }
            if (labelName) {
                structureSymbol._clarionLabel = labelName;
            }
        }

        // CLASS support: inject Properties/Methods
        if (upperValue === "CLASS" && labelName) {
            this.classSymbolMap.set(labelName.toUpperCase(), structureSymbol);

            // FLATTEN OUTLINE: Don't create Methods/Properties containers
            // Add methods and properties directly to the CLASS
            // Keep the $clarion references for routing but don't add containers as children
            
            // Store references pointing to the class itself for routing
            structureSymbol.$clarionProps = structureSymbol;
            structureSymbol.$clarionMethods = structureSymbol;
        }
        // INTERFACE support: no need for Properties/Methods containers
        else if (upperValue === "INTERFACE" && labelName) {
            this.classSymbolMap.set(labelName.toUpperCase(), structureSymbol);

            // For interfaces, we don't need to add Properties/Methods containers
            // since interfaces only declare methods
            // Just mark it as an interface for reference
            structureSymbol._isInterface = true;
        }
        // FILE support: add KEY/INDEX/RECORD as children for better structure view
        else if (upperValue === "FILE") {
            // Look ahead to find KEY, INDEX, MEMO, BLOB, and RECORD
            for (let j = index + 1; j < tokens.length && tokens[j].line <= (finishesAt ?? line); j++) {
                const childToken = tokens[j];
                const childValue = childToken.value.toUpperCase();
                
                // A label or a component spelled KEY/INDEX is not the keyword (#604)
                if ((childValue === "KEY" || childValue === "INDEX") && !this.opensParenList(tokens, j)) {
                    continue;
                }

                // KEY and INDEX: the only source of key entries (#605), named like a field
                // entry - `label KEY(components)` - with the attributes as the detail
                if (childValue === "KEY" || childValue === "INDEX") {
                    const components = this.extractParenContent(tokens, j + 2, finishesAt);
                    const prev = tokens[j - 1];
                    const keyLabel = prev?.type === TokenType.Label && prev.line === childToken.line ? `${prev.value} ` : "";
                    const keySymbol = this.createSymbol(
                        `${keyLabel}${childValue}(${components.content})`,
                        this.collectLineAttributes(tokens, components.nextIndex),
                        childValue === "KEY" ? SymbolKind.Key : SymbolKind.Field,
                        this.getTokenRange(tokens, childToken.line, childToken.line),
                        this.getTokenRange(tokens, childToken.line, childToken.line),
                        []
                    );
                    if (keyLabel) keySymbol._symbolLabel = prev.value;
                    structureSymbol.children!.push(keySymbol);
                }
                // Add RECORD as container - FIXED: Don't manually create
                else if (childValue === "RECORD") {
                    // FIXED: Don't manually create RECORD symbol here
                    // RECORD is a proper structure with END terminator
                    // It will be automatically created by handleStructureToken
                    // and will become a child of FILE since FILE is on parent stack
                    // Just skip to avoid duplicate RECORD nodes
                    continue;
                }
            }
        }
        // VIEW support: add JOIN hierarchy and PROJECT fields for better structure view
        else if (upperValue === "VIEW") {
            // Look ahead to find JOIN and PROJECT
            let nestLevel = 0;
            let currentJoinSymbol: ClarionDocumentSymbol | null = null;
            let joinStack: ClarionDocumentSymbol[] = [];
            
            for (let j = index + 1; j < tokens.length && tokens[j].line <= (finishesAt ?? line); j++) {
                const childToken = tokens[j];
                const childValue = childToken.value.toUpperCase();
                
                // A field reference spelled PROJECT/JOIN is not the keyword (#604)
                if ((childValue === "PROJECT" || childValue === "JOIN") && !this.opensParenList(tokens, j)) {
                    continue;
                }

                // Handle PROJECT
                if (childValue === "PROJECT") {
                    const projectContent = this.extractParenContent(tokens, j + 2, finishesAt);
                    const projectSymbol = this.createSymbol(
                        `PROJECT(${projectContent.content})`,
                        "",
                        SymbolKind.Field,
                        this.getTokenRange(tokens, childToken.line, childToken.line),
                        this.getTokenRange(tokens, childToken.line, childToken.line),
                        []
                    );
                    
                    // Add to current JOIN or to VIEW root
                    if (currentJoinSymbol) {
                        currentJoinSymbol.children!.push(projectSymbol);
                    } else {
                        structureSymbol.children!.push(projectSymbol);
                    }
                }
                // Handle JOIN
                else if (childValue === "JOIN") {
                    const joinContent = this.extractParenContent(tokens, j + 2, finishesAt);
                    const joinSymbol = this.createSymbol(
                        `JOIN(${joinContent.content})`,
                        "",
                        SymbolKind.Event,  // 🟢 JOIN gets event icon
                        this.getTokenRange(tokens, childToken.line, childToken.line),
                        this.getTokenRange(tokens, childToken.line, childToken.line),
                        []
                    );
                    
                    // Add to parent JOIN or VIEW root
                    if (currentJoinSymbol) {
                        currentJoinSymbol.children!.push(joinSymbol);
                        joinStack.push(currentJoinSymbol);
                    } else {
                        structureSymbol.children!.push(joinSymbol);
                    }
                    
                    currentJoinSymbol = joinSymbol;
                    nestLevel++;
                }
                // Handle END for JOIN
                else if (childValue === "END" && nestLevel > 0) {
                    nestLevel--;
                    if (joinStack.length > 0) {
                        currentJoinSymbol = joinStack.pop()!;
                    } else {
                        currentJoinSymbol = null;
                    }
                }
            }
        }
        // MAP support: flatten - add procedures directly to MAP
        else if (upperValue === "MAP") {
            // FLATTEN OUTLINE: Route functions directly to MAP structure
            structureSymbol.$clarionFunctions = structureSymbol;
        }
        // MODULE support: flatten - add procedures directly to MODULE
        else if (upperValue === "MODULE") {
            // FLATTEN OUTLINE: Route functions directly to MODULE structure
            structureSymbol.$clarionFunctions = structureSymbol;
        }

        // REMOVED: CODE marker feature - too cluttered in outline
        // if (upperValue === "ROUTINE" && token.executionMarker !== undefined) {
        //     logger.debug(`📍 Adding CODE marker for ROUTINE at line ${token.executionMarker.line}`);
        //     const codeMarker = this.createSymbol(
        //         "CODE",
        //         "Execution starts here",
        //         SymbolKind.Event,  // Event icon for entry point
        //         this.getTokenRange(tokens, token.executionMarker.line, token.executionMarker.line),
        //         this.getTokenRange(tokens, token.executionMarker.line, token.executionMarker.line),
        //         []
        //     );
        //     codeMarker.sortText = "zzzzz_CODE"; // Sort CODE marker to bottom (after all variables/data)
        //     structureSymbol.children!.push(codeMarker);
        //     logger.debug(`📍 CODE marker added, routine now has ${structureSymbol.children!.length} children`);
        // }

        this.addSymbolToParent(structureSymbol, currentStructure, symbols);
        // Push to the parent stack with finishesAt information
        HierarchyManager.pushToStack(parentStack, structureSymbol, finishesAt);
        logger.info(`[handleStructureToken] ✅ Pushed "${displayName}" to parentStack (finishesAt=${finishesAt}, depth now: ${parentStack.length})`);
    }



    private findStructureLabelName(tokens: Token[], index: number): string | null {
        const prevToken = tokens[index - 1];
        let labelName = prevToken?.type === TokenType.Label ? prevToken.value : null;

        if (!labelName) {
            const startIndex = index;
            const maxLookahead = 5;
            for (let j = 1; j <= maxLookahead; j++) {
                const lookahead = tokens[startIndex + j];
                if (!lookahead) break;
                if (lookahead.value === '(') continue;
                if (lookahead.type === TokenType.String) {
                    labelName = this.extractStringContents(lookahead.value);
                    break;
                }
                if ([TokenType.Label, TokenType.Structure, TokenType.Keyword].includes(lookahead.type)) {
                    break;
                }
            }
        }

        return labelName;
    }

    private createStructureSymbol(
        tokens: Token[],
        name: string,
        startLine: number,
        endLine: number
    ): ClarionDocumentSymbol {
        return this.createSymbol(
            name,
            "",
            ClarionSymbolKind.TablesGroup,
            this.getTokenRange(tokens, startLine, endLine),
            this.getTokenRange(tokens, startLine, endLine),
            []
        );
    }
    private handleProcedureOrClassToken(
        tokens: Token[],
        index: number,
        symbols: ClarionDocumentSymbol[],
        currentStructure: ClarionDocumentSymbol | null,
        subType: TokenType | undefined = undefined
    ): { procedureSymbol: ClarionDocumentSymbol, classImplementation: ClarionDocumentSymbol | null, lastTokenIndex: number } {
        const token = tokens[index];
        const { line, finishesAt } = token;
        const prevToken = tokens[index - 1];
        
        logger.info(`handleProcedureOrClassToken: token.type=${token.type}, token.subType=${token.subType}, subType param=${subType}, token.value='${token.value}', token.label='${token.label}', line=${line}`);
        
        // FIXED: Check token.label first (tokenizer stores it there), fallback to prevToken
        const procedureName = token.label || (prevToken?.type === TokenType.Label ? prevToken.value : "UnnamedProcedure");
        
        logger.info(`handleProcedureOrClassToken: procedureName='${procedureName}', currentStructure=${currentStructure?.name || 'null'}`);
        
        const classMatch = procedureName.includes('.') ? procedureName.split('.')[0] : null;
        const methodName = classMatch ? procedureName.replace(`${classMatch}.`, "") : procedureName;

        let container: DocumentSymbol | null = null;
        let classImplementation: ClarionDocumentSymbol | null = null;

        // IMPORTANT: For method implementations, we need to handle them differently
        // Use token.subType instead of dot-notation check for consistency with tokenizer
        if (token.subType === TokenType.MethodImplementation || subType === TokenType.MethodImplementation) {
            logger.info(`🔍 Method implementation detected: ${procedureName}, classMatch: ${classMatch}`);
            
            // FLATTEN OUTLINE: Method implementations go to root level, not in class container
            // This fixes Sticky Scroll showing class container instead of method names
            container = null; // Add to root level
            
            // Mark this as a method implementation
            (token as any)._isMethodImplementation = true;
            
            // Don't create or use class implementation container
            classImplementation = null;
        } else {
            // For regular procedures (not class methods), use the current structure
            // CRITICAL FIX: Always promote GlobalProcedure to top-level
            if (token.subType === TokenType.GlobalProcedure || subType === TokenType.GlobalProcedure) {
                container = null; // <-- promotes it to top-level

                // Mark this as a global procedure so we can identify it later
                (token as any)._isGlobalProcedure = true;
            } else {
                container = currentStructure;
            }
        }

        // Extract just the parameters for all procedures (without the PROCEDURE keyword)
        let paramsOnly = "";
        let parenDepth = 0;
        let foundOpen = false;
        let j = index + 1;

        while (j < tokens.length) {
            const t = tokens[j];

            // Stop if we're on a new line and haven't opened the parens
            if (!foundOpen && t.line !== token.line) break;

            if (t.value === "(") {
                parenDepth++;
                foundOpen = true;
            } else if (t.value === ")") {
                parenDepth--;
            }

            if (foundOpen) {
                paramsOnly += t.value + " ";

                if (parenDepth === 0 && t.value === ")") {
                    break;
                }
            }

            j++;
        }

        paramsOnly = paramsOnly.trim();

        // Defensive fallback
        if (!paramsOnly || !paramsOnly.endsWith(")")) {
            paramsOnly = "()";
        }

        // FLATTEN OUTLINE: For method implementations, use full class-qualified name
        // For regular procedures, use just the method name
        let displayName: string;
        if (token.subType === TokenType.MethodImplementation || subType === TokenType.MethodImplementation) {
            // Use full name: ClassName.MethodName (params)
            displayName = `${procedureName} ${paramsOnly}`;
        } else {
            // Use short name: MethodName (params)
            displayName = `${methodName} ${paramsOnly}`;
        }

        const procedureSymbol = this.createProcedureSymbol(
            tokens, displayName, classMatch, line, finishesAt ?? line, token.subType || subType
        );
        // The label the display name starts with: `Class.Method` for an implementation.
        if (procedureName !== "UnnamedProcedure") {
            procedureSymbol._symbolLabel =
                token.subType === TokenType.MethodImplementation || subType === TokenType.MethodImplementation
                    ? procedureName : methodName;
        }

        // For method implementations, mark the symbol
        if (token.subType === TokenType.MethodImplementation || subType === TokenType.MethodImplementation) {
            procedureSymbol._isMethodImplementation = true;
            
            // Detail is already set in createProcedureSymbol to "Method Implementation"
            // Don't override it here
        } else if (token.subType === TokenType.GlobalProcedure || subType === TokenType.GlobalProcedure) {
            // Mark global procedures
            procedureSymbol._isGlobalProcedure = true;
        }

        // Add the procedure to its container
        if (token.subType === TokenType.MethodImplementation || subType === TokenType.MethodImplementation) {
            // FLATTEN OUTLINE: Method implementations go to root level
            // They already have full class-qualified names
            this.addSymbolToParent(procedureSymbol, null, symbols);
        } else {
            // For regular procedures, use addSymbolToParent
            this.addSymbolToParent(procedureSymbol, container, symbols);
        }

        // Add procedure to parent stack with its finishesAt value
        // This ensures procedures are properly scoped and their children are attached correctly
        if (finishesAt !== undefined) {
            // We need to add this to the parentStack in the main method
            // We'll return it and let the caller add it to the stack
            procedureSymbol._finishesAt = finishesAt;
        }

        // REMOVED: CODE marker feature - too cluttered in outline
        // if (token.executionMarker !== undefined) {
        //     logger.debug(`📍 Adding CODE marker for ${procedureName} at line ${token.executionMarker.line}, subType=${token.subType}`);
        //     const codeMarker = this.createSymbol(
        //         "CODE",
        //         "Execution starts here",
        //         SymbolKind.Event,  // Event icon for entry point
        //         this.getTokenRange(tokens, token.executionMarker.line, token.executionMarker.line),
        //         this.getTokenRange(tokens, token.executionMarker.line, token.executionMarker.line),
        //         []
        //     );
        //     codeMarker.sortText = "zzzzz_CODE"; // Sort CODE marker to bottom (after all variables/data)
        //     procedureSymbol.children!.push(codeMarker);
        //     logger.debug(`📍 CODE marker added to ${procedureName}`);
        // }

        return { procedureSymbol, classImplementation, lastTokenIndex: j };
    }
    
    /**
     * Find a class definition symbol by name
     */
    private findClassDefinition(symbols: ClarionDocumentSymbol[], className: string): ClarionDocumentSymbol | null {
        return SymbolFinder.findClassDefinition(symbols, className, this.classSymbolMap);
    }

    private findOrCreateClassImplementation(
        symbols: ClarionDocumentSymbol[],
        className: string,
        tokens: Token[],
        startLine: number,
        endLine: number
    ): ClarionDocumentSymbol {
        // First, try to find the class definition
        const classDefinition = this.findClassDefinition(symbols, className);
        
        // If we found the class definition, use it instead of creating a separate implementation container
        if (classDefinition) {
            // FLATTEN OUTLINE: Ensure methods route to class directly
            if (!classDefinition.$clarionMethods) {
                classDefinition.$clarionMethods = classDefinition;
            }
            
            // Update the range to encompass the implementation
            if (startLine < classDefinition.range.start.line) {
                classDefinition.range.start.line = startLine;
                classDefinition.selectionRange.start.line = startLine;
            }
            if (endLine > classDefinition.range.end.line) {
                classDefinition.range.end.line = endLine;
                classDefinition.selectionRange.end.line = endLine;
            }
            
            return classDefinition;
        }
        
        // If no class definition was found, fall back to the original implementation
        const fullName = `${className} (Implementation)`;

        // First, check if we already have a class implementation container
        let classImplementation: ClarionDocumentSymbol | null = null;

        classImplementation = SymbolFinder.findClassImplementation(symbols, className);

        if (!classImplementation) {
            // Create a new class implementation container
            classImplementation = this.createSymbol(
                fullName,
                "Class Method Implementation",
                ClarionSymbolKind.Class,
                this.getTokenRange(tokens, startLine, endLine),
                this.getTokenRange(tokens, startLine, endLine),
                []
            );

            // FLATTEN OUTLINE: Route methods directly to class implementation
            classImplementation.$clarionMethods = classImplementation;

            // FIXED: Class implementation containers should ALWAYS be root-level
            // Never nest them under procedures
            symbols.push(classImplementation);
        }

        return classImplementation;
    }



    private createProcedureSymbol(
        tokens: Token[],
        name: string,
        isClassMethod: string | null,
        startLine: number,
        endLine: number,
        subType?: TokenType
    ): ClarionDocumentSymbol {
        const range = this.getTokenRange(tokens, startLine, endLine);

        // Improve breadcrumb navigation by providing better context
        let displayName = name;
        let detail = "";

        // For method implementations, keep the full name including parameters
        if (isClassMethod) {
            // Keep the full name with parameters for better visibility
            displayName = name;
            detail = "Method Implementation";
        } else {
            // For global procedures, use "Global Procedure" directly
            if (subType === TokenType.GlobalProcedure) {
                detail = "Global Procedure";
            } else {
                // For other types, describe the subtype
                detail = this.describeSubType(subType);
            }
        }

        return this.createSymbol(
            displayName,
            detail,
            this.mapSubTypeToSymbolKind(subType),
            range,
            // Use a more precise selection range for better navigation
            this.getTokenRange(tokens, startLine, startLine),
            []
        );
    }

    private handleProcedureDefinitionToken(
        tokens: Token[],
        index: number,
        symbols: ClarionDocumentSymbol[],
        currentStructure: ClarionDocumentSymbol | null
    ): ClarionDocumentSymbol {
        // Mark MAP procedures for special handling
        const isMapProcedure = currentStructure?.name?.startsWith("MAP") ||
                               currentStructure?.name === "Functions";
                                
        // Mark MODULE procedures for special handling
        const isModuleProcedure = currentStructure?.name?.startsWith("MODULE") ||
                                  currentStructure?.name === "Functions";

        const token = tokens[index];
        const { line, finishesAt, parent } = token;
        const prevToken = tokens[index - 1];
        
        // Handle both standard procedure declarations and MAP shorthand syntax
        let procedureDefName;
        
        if (token.subType === TokenType.MapProcedure) {
            // This is a MAP shorthand procedure declaration (without PROCEDURE keyword)
            // Use token.label which was set in DocumentStructure.processShorthandProcedures
            procedureDefName = token.label || token.value;
        } else {
            // Standard procedure declaration with PROCEDURE keyword
            procedureDefName = token.label ? token.label : "UnnamedDefinition";
        }

        // 🔍 Extract the definition detail — e.g. "(string newValue), virtual"
        let detail = "";
        let j = index + 1;

        while (j < tokens.length) {
            const t = tokens[j];
            if (t.line !== line) break;
            if (t.type === TokenType.EndStatement || t.type === TokenType.Structure) break;
            if (t.value === "(" || t.value === ")") {
                detail += t.value;
            }
            else {
                detail += t.value + " ";
            }
            j++;
        }

        // 🔧 Strip comment manually if present (a `!` inside a string starts none)
        detail = DeclaredValueParser.stripTrailingComment(detail).trim();

        // CRITICAL FIX: Use the appropriate symbol kind based on the token's subType
        let symbolKind = ClarionSymbolKind.Property;

        // Check if this is a method declaration
        if (token.subType === TokenType.MethodDeclaration ||
            token.subType === TokenType.InterfaceMethod ||
            token.subType === TokenType.MapProcedure) {
            symbolKind = ClarionSymbolKind.Method;
        }

        // For MAP shorthand syntax, we need to extract the full definition from the token value
        let fullDefinition = "";
        
        if (token.subType === TokenType.MapProcedure) {
            // For MAP shorthand syntax, extract everything after the procedure name
            // This includes parameters, return type, and any other attributes
            if (token.value && token.value.includes("(")) {
                // Extract everything from the opening parenthesis onwards
                const startIndex = token.value.indexOf("(");
                fullDefinition = token.value.substring(startIndex);
            } else {
                // Fallback to the detail if we can't extract from token.value
                fullDefinition = detail ? detail : "()";
            }
        } else {
            // For standard syntax, use the detail
            fullDefinition = detail ? detail : "()";
        }

        // The name should be just the procedure name
        // The detail should contain the signature/definition
        const procedureDefSymbol = this.createSymbol(
            procedureDefName,
            fullDefinition,  // Use signature as detail
            symbolKind,
            this.getTokenRange(tokens, line, finishesAt ?? line),
            // Use a more precise selection range for better navigation
            this.getTokenRange(tokens, line, line),
            []
        );

        if (token.label) procedureDefSymbol._symbolLabel = token.label;

        // Mark method declarations
        if (token.subType === TokenType.MethodDeclaration) {
            procedureDefSymbol._isMethodDeclaration = true;
        }
        
        // Mark MAP procedures
        if (isMapProcedure || token.subType === TokenType.MapProcedure) {
            procedureDefSymbol._isMapProcedure = true;
        }

        // Store finishesAt value for procedure definitions if available
        if (finishesAt !== undefined) {
            procedureDefSymbol._finishesAt = finishesAt;
        }

        // ✅ Prefer attaching to MODULE or MAP if that's the current structure
        const upperName = currentStructure?.name?.toUpperCase();
        if (currentStructure && (upperName?.startsWith("MODULE") || upperName?.startsWith("MAP") ||
            currentStructure.name === "Functions")) {
            
            // If we're already in the Functions container, add directly to it
            if (currentStructure.name === "Functions") {
                currentStructure.children!.push(procedureDefSymbol);
            }
            // Otherwise, use the Functions container if available
            else if (currentStructure.$clarionFunctions) {
                currentStructure.$clarionFunctions.children!.push(procedureDefSymbol);
            } else {
                currentStructure.children!.push(procedureDefSymbol);
            }
            return procedureDefSymbol;
        }

        // ✅ Otherwise fallback to class/interface method grouping
        const parentSymbol = this.findSymbolForParentToken(parent, symbols, line);
        let methodTarget = parentSymbol;

        // CRITICAL FIX: Handle interface methods differently
        if (parentSymbol?.kind === ClarionSymbolKind.Class && !parentSymbol._isInterface) {
            // For classes, use the Methods container
            methodTarget = parentSymbol.children?.find(c =>
                c.name === "Methods" && c.kind === SymbolKind.Method
            ) ?? parentSymbol;
        }
        // For interfaces, use the interface directly as the target
        // No need for a Methods container

        this.addSymbolToParent(procedureDefSymbol, methodTarget, symbols);
        return procedureDefSymbol;
    }





    private findSymbolForParentToken(
        parentToken: Token | undefined,
        symbols: ClarionDocumentSymbol[],
        currentLine: number
    ): ClarionDocumentSymbol | null {
        const methodLabel = parentToken?.value ?? '';
        const nameParts = methodLabel.split('.');
        const possibleClassName = nameParts.length > 1 ? nameParts[0].toUpperCase() : null;

        for (const classSymbol of this.classSymbolMap.values()) {
            const className = classSymbol.name.split(' ')[0].toUpperCase();
            const start = classSymbol.range.start.line;
            const end = classSymbol.range.end.line;

            const matchesRange = currentLine >= start && currentLine <= end;
            const matchesName = possibleClassName === className;

            if (matchesRange && (!possibleClassName || matchesName)) {
                return classSymbol;
            }
        }

        logger.warn(`⚠️ Could not match parent for method '${methodLabel}' on line ${currentLine}`);
        return null;
    }


    private handleVariableToken(
        tokens: Token[],
        index: number,
        symbols: ClarionDocumentSymbol[],
        currentStructure: ClarionDocumentSymbol | null,
        currentProcedure: ClarionDocumentSymbol | null,
        lastMethodImplementation: ClarionDocumentSymbol | null,
        parentStack: ParentStackEntry[]
    ): void {
        const token = tokens[index];
        const { line } = token;
        const prevToken = tokens[index - 1];

        logger.info(`🔍 handleVariableToken called: index=${index}, token=${token.value}, type=${token.type}, line=${line}`);
        logger.info(`   prevToken: ${prevToken ? `type=${prevToken.type}, value="${prevToken.value}"` : 'null'}`);

        // CRITICAL FIX: Handle unlabeled structures (GROUP, QUEUE, FILE without a label)
        // Example: "            group,over(bits),pre()"
        // In this case, token.value is "group" and prevToken might be null or not a label
        const upperValue = token.value.toUpperCase();
        if ((upperValue === 'GROUP' || upperValue === 'QUEUE' || upperValue === 'FILE') &&
            (!prevToken || prevToken.line !== line || 
             (prevToken.type !== TokenType.Label && prevToken.type !== TokenType.Variable))) {
            logger.info(`   📦 Detected unlabeled structure: ${token.value}`);
            
            // Collect attributes for the structure (e.g., OVER(), PRE())
            let attributes = "";
            let j = index + 1;
            while (j < tokens.length && tokens[j].line === line) {
                if (tokens[j].type === TokenType.Comment) break;
                attributes += tokens[j].value;
                j++;
            }
            
            const displayName = attributes ? `${upperValue},${attributes}` : upperValue;
            logger.info(`   📦 Creating unlabeled structure symbol: "${displayName}"`);
            
            // Create a symbol for the unlabeled structure
            const structSymbol = this.createSymbol(
                displayName,
                "",
                SymbolKind.Struct,
                this.getTokenRange(tokens, line, line),
                this.getTokenRange(tokens, line, line),
                []
            );
            
            // Add it to the current context
            const target = currentProcedure || lastMethodImplementation || currentStructure;
            this.addSymbolToParent(structSymbol, target, symbols);
            
            // Push it onto the parent stack so subsequent variables become children
            // The structure will be popped when we encounter END
            // Use the token's finishesAt property to know when to close this structure
            parentStack.push({ symbol: structSymbol, finishesAt: token.finishesAt });
            logger.info(`   ✅ Added unlabeled structure to parentStack (finishesAt=${token.finishesAt}, depth now: ${parentStack.length})`);
            
            return; // Done processing this structure declaration
        }

        // #818: a line continued from the one above with `|` does not start a statement, so
        // nothing on it is declared (#790 says the same for a MAP prototype). A parameter typed
        // with a colon name, `*HTTP:Query  request, |`, splits into `*HTTP` `:` `Query`, and
        // `Query request` then reads like a label and its type.
        let firstOnLine = index;
        while (firstOnLine > 0 && tokens[firstOnLine - 1].line === line) firstOnLine--;
        if (continuesPreviousLine(tokens, firstOnLine)) {
            return;
        }

        // CRITICAL FIX: Skip if we're inside a PROCEDURE declaration's parameter list
        // Check if there's a PROCEDURE keyword on the same line before this token
        let foundProcedureKeyword = false;
        logger.info(`   🔍 Searching backwards for PROCEDURE keyword on line ${line}`);
        for (let k = index - 1; k >= 0; k--) {
            const t = tokens[k];
            logger.info(`      - Token ${k}: line=${t.line}, type=${t.type}, value="${t.value}"`);
            if (t.line !== line) {
                logger.info(`      - Different line, stopping search`);
                break; // Different line, stop searching
            }
            // FIXED: Check for TokenType.Procedure, not TokenType.Keyword
            if (t.type === TokenType.Procedure || 
                (t.type === TokenType.Keyword && ProcedureUtils.isProcedureKeyword(t.value))) {
                logger.info(`      - ✅ Found PROCEDURE/FUNCTION keyword!`);
                foundProcedureKeyword = true;
                break;
            }
        }
        
        if (foundProcedureKeyword) {
            logger.info(`   ⚠️ Skipping - this token is part of a PROCEDURE/FUNCTION declaration`);
            return;
        }

        // #840: nor is anything inside a parenthesis declared. A MAP prototype written without
        // PROCEDURE, `Name (HINTERNET handle)`, has no keyword for the check above, and a
        // parameter of a user-defined type reads like a label and its type.
        let depth = 0;
        for (let k = firstOnLine; k < index; k++) {
            if (tokens[k].type !== TokenType.Delimiter) continue;
            if (tokens[k].value === '(') depth++;
            else if (tokens[k].value === ')' && depth > 0) depth--;
        }
        if (depth > 0) {
            return;
        }
        logger.info(`   ℹ️ No PROCEDURE/FUNCTION keyword found, proceeding with variable parsing`);

        // CRITICAL: Skip if previous token is a Label that's part of a method name
        // Pattern: Label(ClassName) + Variable(MethodName) + PROCEDURE/FUNCTION
        // e.g., StringTheory._Test PROCEDURE()
        if (prevToken && prevToken.type === TokenType.Label && token.type === TokenType.Variable) {
            // Check if there's another variable/label followed by PROCEDURE/FUNCTION on this line
            let nextIdx = index + 1;
            while (nextIdx < tokens.length && tokens[nextIdx].line === line) {
                if (tokens[nextIdx].type === TokenType.Procedure ||
                    (tokens[nextIdx].type === TokenType.Keyword && ProcedureUtils.isProcedureKeyword(tokens[nextIdx].value))) {
                    logger.info(`   ⚠️ Skipping - previous Label "${prevToken.value}" is part of method name`);
                    return;
                }
                nextIdx++;
            }
        }

        // Handle Label or StructurePrefix tokens (variable names)
        // TokenType.Label (25), TokenType.StructurePrefix (41), TokenType.Variable (5)
        if (prevToken && (prevToken.type === TokenType.Label || 
                          prevToken.type === TokenType.StructurePrefix || 
                          prevToken.type === TokenType.Variable)) {
            logger.info(`   ✅ Previous token is Label or StructurePrefix - processing variable declaration`);
            
            // CRITICAL FIX: Handle prefixed labels (e.g., LOC:SMTPbccAddress)
            // If prevToken is a StructurePrefix, we need to look back one more token to get the full label
            let variableName = prevToken.value;
            let variableStartToken = prevToken;
            
            // Check if there's a label/variable token before the StructurePrefix
            if (prevToken.type === TokenType.StructurePrefix && index >= 2) {
                const prevPrevToken = tokens[index - 2];
                if (prevPrevToken.line === line && 
                    (prevPrevToken.type === TokenType.Label || prevPrevToken.type === TokenType.Variable)) {
                    // This is a prefixed label like LOC:SMTPbccAddress
                    variableName = prevPrevToken.value + prevToken.value;
                    variableStartToken = prevPrevToken;
                    logger.info(`   🔍 Detected prefixed label: "${variableName}"`);
                }
            }
            
            logger.info(`   📝 Variable name: "${variableName}"`);
            // CRITICAL FIX: Extract only the data type, not attributes
            // Example: "x long,auto" should show type as "long", not "long,auto"
            let fullType = "";
            let fullDeclaration = ""; // Store the complete declaration for _clarionType
            let j = index;
            let foundType = false; // Track if we've found the actual type

            logger.info(`   🔍 Collecting type tokens starting from index ${j}`);
            // Process to the end of the line or until a comment
            while (j < tokens.length) {
                const t = tokens[j];

                logger.info(`     - Token ${j}: type=${t.type}, value="${t.value}", line=${t.line}`);
                // Stop at the end of the line or a comment
                if (t.line !== line || t.type === TokenType.Comment) {
                    logger.info(`     - Stopping: line mismatch or comment`);
                    break;
                }

                // #819: a colon type arrives split - `&HTTP:Session` is `&HTTP` `:` `Session`,
                // `&HTTP:A:B` is `&HTTP` `:` `A:B` - so a `:` welded to the type collected so far
                // and to the next token carries the type on through that token. The token before
                // the colon must be the one the type ends with: inside `STRING(SIZE(A:B:C.D))` the
                // name was skipped, not collected, and the colon after it is not the type's.
                if (!foundType && fullType !== '' && t.type === TokenType.Delimiter && t.value === ':') {
                    const before = tokens[j - 1];
                    const after = tokens[j + 1];
                    if (after && after.line === line && fullType.endsWith(before.value) &&
                        before.start + before.value.length === t.start && t.start + 1 === after.start) {
                        fullType += ':' + after.value;
                        fullDeclaration += ':' + after.value;
                        j += 2;
                        continue;
                    }
                }

                // #826: `LIKE(name)` is the type, with the name as written - `Amount`,
                // `Grp.Field`, `Pre:Field` - which the identifier rules below would skip.
                if (!foundType && fullType === '' && t.type === TokenType.TypeReference) {
                    let k = j;
                    let depth = 0;
                    let likeType = '';
                    while (k < tokens.length && tokens[k].line === line && tokens[k].type !== TokenType.Comment) {
                        const v = tokens[k].value;
                        likeType += v;
                        if (tokens[k].type === TokenType.Delimiter && v === '(') depth++;
                        else if (tokens[k].type === TokenType.Delimiter && v === ')' && --depth === 0) break;
                        k++;
                    }
                    fullType += likeType;
                    fullDeclaration += likeType;
                    foundType = true;
                    j = k + 1;
                    continue;
                }

                // Skip label tokens (don't include the variable name in the type)
                if (t.type === TokenType.Label || t.type === TokenType.StructurePrefix || t.type === TokenType.Variable) {
                    // #302: a USER-declared type — a class instance (`udpt UltimateDebugProcedureTracker`)
                    // or type alias — tokenizes as a plain identifier too. The variable's own name is
                    // the one at column 0; a LATER identifier while the type is still empty IS the
                    // type. Skipping it left fullType empty and the default-STRING fallback below
                    // invented a type hover then displayed.
                    if (!foundType && fullType === '' && t.start > 0 &&
                        t.value.toLowerCase() !== variableName.toLowerCase()) {
                        fullType += t.value;
                        fullDeclaration += t.value;
                        logger.info(`     - Identifier as user-declared type: "${t.value}"`);
                        j++;
                        continue;
                    }
                    logger.info(`     - Skipping label/variable token`);
                    j++;
                    continue;
                }

                // Store complete declaration for metadata
                fullDeclaration += t.value;

                // Check if this is an attribute keyword - if so, stop collecting the type
                if (t.type === TokenType.Keyword && isAttributeKeyword(t.value)) {
                    logger.info(`     - Found attribute keyword "${t.value}", stopping type collection`);
                    foundType = true; // We've already collected the type before this attribute
                    j++;
                    continue; // Continue to collect fullDeclaration but not fullType
                }

                // Stop collecting type if we hit a comma - this separates type from attributes
                // This handles: "x long,auto" or "x long, auto" - we want "long", not "long,auto"
                if (t.type === TokenType.Delimiter && t.value === ',') {
                    logger.info(`     - Found comma, stopping type collection`);
                    foundType = true; // Mark that we've collected the type
                    j++;
                    continue; // Continue to collect fullDeclaration but not fullType
                }

                // Only add to fullType if we haven't completed type collection yet
                if (!foundType) {
                    // Add type components to fullType
                    if (t.type === TokenType.Type || 
                        (t.type === TokenType.Keyword && !isAttributeKeyword(t.value)) ||
                        t.type === TokenType.Number ||
                        t.type === TokenType.ReferenceVariable) {
                        fullType += t.value;
                        logger.info(`     - Adding to fullType: "${t.value}"`);
                    } else if (t.type === TokenType.Delimiter && (t.value === '(' || t.value === ')')) {
                        // Before adding '(', check if next token is a string literal (indicates value initialization)
                        if (t.value === '(' && j + 1 < tokens.length && tokens[j + 1].type === TokenType.String) {
                            // Add the opening paren
                            fullType += t.value;
                            j++; // Move to the string token
                            const stringToken = tokens[j];
                            // Abbreviate the string content if it's long
                            const stringValue = stringToken.value;
                            // The tokenizer includes the quotes, so stringValue looks like: 'ABCDEF...'
                            // We want to show: 'ABCDEFGHIJ...
                            const maxCharsToShow = 10; // Show first 10 chars of actual content (not including quotes)
                            if (stringValue.length > maxCharsToShow + 2) { // +2 for the two quotes
                                // Take opening quote + first 10 chars of content + ...
                                fullType += stringValue.substring(0, maxCharsToShow + 1) + '...';
                            } else {
                                fullType += stringValue;
                            }
                            logger.info(`     - Added abbreviated string literal to fullType: "${stringValue}"`);
                            // Check if there's a closing paren
                            if (j + 1 < tokens.length && tokens[j + 1].type === TokenType.Delimiter && tokens[j + 1].value === ')') {
                                j++; // Move to closing paren
                                fullType += tokens[j].value;
                                logger.info(`     - Added closing paren to fullType`);
                            }
                            foundType = true; // We've completed the type
                            j++;
                            continue;
                        }
                        // Include delimiters that are part of the type definition (e.g., STRING(20))
                        fullType += t.value;
                        logger.info(`     - Adding delimiter to fullType: "${t.value}"`);
                    } else if (t.type === TokenType.String) {
                        // String literal - this is a VALUE initialization, stop collecting type
                        logger.info(`     - Found string literal, stopping type collection: "${t.value}"`);
                        break;
                    }
                }
                
                logger.info(`     - fullType now: "${fullType}"`);
                j++;
            }
            logger.info(`   ✅ Final fullType: "${fullType}"`);
            logger.info(`   ✅ Final fullDeclaration: "${fullDeclaration}"`);

            // Clean up the type
            fullType = fullType.trim();
            fullDeclaration = fullDeclaration.trim();

            // Remove any trailing comments (a `!` inside a string starts none)
            fullType = DeclaredValueParser.stripTrailingComment(fullType).trim();
            fullDeclaration = DeclaredValueParser.stripTrailingComment(fullDeclaration).trim();
            fullType = fullType.trim();
            fullDeclaration = fullDeclaration.trim();
            
            // CRITICAL FIX: If no type was specified, Clarion defaults to STRING
            // This handles cases like: x ,auto  (no explicit type, just attributes)
            if (!fullType || fullType === '') {
                fullType = 'STRING';
                logger.info(`   ℹ️ No explicit type found, defaulting to STRING`);
            }
            
            // #418: no parent context in the detail. The outline/structure tree already shows the
            // parent through hierarchy, and the breadcrumb dropdown only ever lists the siblings of
            // one already-visible parent, so "in <Parent>" repeated what was on screen either way.
            // Commented rather than deleted for one release.
            let detail = "";
            // if (currentProcedure) {
            //     detail = `in ${currentProcedure.name}`;
            // } else if (lastMethodImplementation) {
            //     detail = `in ${lastMethodImplementation.name}`;
            // } else if (currentStructure) {
            //     detail = `in ${currentStructure.name}`;
            // }

            // Create the symbol name with variable name and type
            const symbolName = `${variableName} ${fullType}`;
            
            logger.info(`   📝 Creating variable symbol: name="${symbolName}", detail="${detail}"`);

            const variableSymbol = this.createSymbol(
                symbolName,  // Variable name with type
                detail,  // Context in detail
                ClarionSymbolKind.Variable,
                this.getTokenRange(tokens, variableStartToken.line, line),
                this.getTokenRange(tokens, variableStartToken.line, line),
                []
            );
            
            // Store both the type and the complete declaration for later use
            variableSymbol._clarionType = fullType; // Just the type (e.g., "long", "string(20)")
            variableSymbol._clarionDeclaration = fullDeclaration; // Complete declaration with attributes
            variableSymbol._clarionVarName = variableName;
            variableSymbol._symbolLabel = variableName;

            // Use the prefix directly from the token if available
            if (prevToken && prevToken.structurePrefix) {
                // If the token already has a prefix, use it directly
                variableSymbol._isPartOfStructure = true;
                variableSymbol._structurePrefix = prevToken.structurePrefix;
                
                // Build possible reference patterns (case-insensitive)
                const possibleReferences: string[] = [];
                
                // Pattern 1: PREFIX:FieldName
                possibleReferences.push(`${prevToken.structurePrefix.toUpperCase()}:${variableName.toUpperCase()}`);
                
                // Pattern 2: StructureName.FieldName (if we have a current structure with a label)
                if (currentStructure) {
                    const structureLabel = currentStructure._clarionLabel;
                    if (structureLabel) {
                        possibleReferences.push(`${structureLabel.toUpperCase()}.${variableName.toUpperCase()}`);
                        variableSymbol._structureName = structureLabel;
                    }
                }
                
                variableSymbol._possibleReferences = possibleReferences;
                
                logger.info(`   🔍 Variable has direct prefix "${prevToken.structurePrefix}" from token`);
                logger.info(`   📋 PREFIX: Possible references: ${possibleReferences.join(', ')}`);
            }
            // Fallback to structure-based prefix if token doesn't have one
            else if (currentStructure) {
                const structurePrefix = currentStructure._clarionPrefix;
                const structureLabel = currentStructure._clarionLabel;
                
                if (structurePrefix || structureLabel) {
                    variableSymbol._isPartOfStructure = true;
                    variableSymbol._structureName = structureLabel;
                    variableSymbol._structurePrefix = structurePrefix;
                    
                    // Build possible reference patterns (case-insensitive)
                    const possibleReferences: string[] = [];
                    
                    // Pattern 1: PREFIX:FieldName (if prefix exists)
                    if (structurePrefix) {
                        possibleReferences.push(`${structurePrefix.toUpperCase()}:${variableName.toUpperCase()}`);
                    }
                    
                    // Pattern 2: StructureName.FieldName (if label exists)
                    if (structureLabel) {
                        possibleReferences.push(`${structureLabel.toUpperCase()}.${variableName.toUpperCase()}`);
                    }
                    
                    variableSymbol._possibleReferences = possibleReferences;
                    
                    logger.info(`   🔍 Variable is part of structure "${structureLabel || 'unnamed'}" with prefix "${structurePrefix || 'none'}"`);
                    logger.info(`   📋 PREFIX: Possible references: ${possibleReferences.join(', ')}`);
                }
            }

            // CRITICAL FIX: Prioritize immediate parent structures (like GROUP) over procedures
            // Variables should be attached to the most immediate structure they're defined in
            let target: DocumentSymbol | null = null;

            // BUGFIX: Check the parentStack directly for the most immediate parent (GROUP, ROUTINE, etc.)
            // This handles unlabeled GROUPs and ROUTINEs that might not be set in currentStructure
            logger.info(`   🔍 Searching parentStack for immediate parent (stack depth: ${parentStack.length}, current line: ${line})`);
            for (let stackIdx = parentStack.length - 1; stackIdx >= 0; stackIdx--) {
                const stackEntry = parentStack[stackIdx];
                const symbol = stackEntry.symbol;
                
                const isStruct = symbol.kind === SymbolKind.Struct;
                const isRoutine = symbol.kind === ClarionSymbolKind.Routine;
                const isActive = !stackEntry.finishesAt || stackEntry.finishesAt >= line;
                logger.info(`     - Stack[${stackIdx}]: "${symbol.name}", kind=${symbol.kind}, finishesAt=${stackEntry.finishesAt}, isStruct=${isStruct}, isRoutine=${isRoutine}, isActive=${isActive}`);
                
                // Check if this is a GROUP, QUEUE, or other Struct that's still active
                if (symbol.kind === SymbolKind.Struct && 
                    (!stackEntry.finishesAt || stackEntry.finishesAt >= line)) {
                    // Found the most immediate struct parent
                    target = symbol;
                    logger.info(`   🎯 Found immediate struct parent in stack: "${symbol.name}"`);
                    break;
                }
                
                // Check if this is a ROUTINE that's still active
                if (symbol.kind === ClarionSymbolKind.Routine && 
                    (!stackEntry.finishesAt || stackEntry.finishesAt >= line)) {
                    // Found the most immediate routine parent
                    target = symbol;
                    logger.debug(`🔧 [ROUTINE-DATA-FIX] Found ROUTINE parent for variable at line ${line}: "${symbol.name}"`);
                    logger.info(`🔧 [ROUTINE-DATA-FIX] Found immediate routine parent in stack: "${symbol.name}"`);
                    break;
                }
            }

            // If no struct found in stack, fall back to currentStructure
            if (!target && currentStructure && currentStructure.kind === SymbolKind.Struct) {
                // We're inside a GROUP/QUEUE/etc - attach to it
                target = currentStructure;
                logger.info(`   🎯 Using currentStructure as target: "${currentStructure.name}"`);
            } else if (!target && currentProcedure) {
                // If we're in a procedure, attach to it
                target = currentProcedure;
            } else if (!target && lastMethodImplementation) {
                // If we're not in a procedure but we have a last method implementation,
                // use that as the target for variables
                target = lastMethodImplementation;
            } else if (currentStructure) {
                // Don't attach to special routines
                if (currentStructure.kind === ClarionSymbolKind.Routine &&
                    currentStructure._isSpecialRoutine) {
                    // Skip special routines and look for a better parent

                    // First, try to find a global procedure in the symbols
                    for (const symbol of symbols) {
                        if (symbol.kind === SymbolKind.Function &&
                            symbol._isGlobalProcedure === true) {
                            target = symbol;
                            break;
                        }
                    }

                    // If no global procedure, try any procedure
                    if (!target) {
                        for (const symbol of symbols) {
                            if (symbol.kind === SymbolKind.Function) {
                                target = symbol;
                                break;
                            }
                        }
                    }

                    // If we still don't have a target, use the top level
                    if (!target) {
                        symbols.push(variableSymbol);
                        return;
                    }
                } else {
                    // Otherwise, attach to the current structure
                    target = currentStructure;
                }
            } else {
                // If no current structure or procedure, look for the most recent global procedure
                let mostRecentGlobalProcedure: DocumentSymbol | null = null;

                // Find the most recent global procedure by looking at all top-level symbols
                for (const symbol of symbols) {
                    if (symbol.kind === SymbolKind.Function &&
                        symbol._isGlobalProcedure === true) {
                        mostRecentGlobalProcedure = symbol;
                    }
                }

                if (mostRecentGlobalProcedure) {
                    target = mostRecentGlobalProcedure;
                }
            }

            // #418: this used to correct the detail to the variable's real parent, so a field of a
            // GROUP read "in GROUP(...)" instead of "in Method(...)". With the parent context gone
            // there is nothing to correct — the tree itself shows which structure a field sits in.
            // The target trace is the useful half of the block and stays.
            if (target) {
                logger.info(`   🔍 DEBUG: target type=${target.kind}, target.name="${target.name}"`);
                // variableSymbol.detail = `in ${target.name}`;
                // logger.info(`   ✅ Updated variable detail to match target: "${variableSymbol.detail}"`);
            }
            
            this.addSymbolToParent(variableSymbol, target, symbols);
        } else {
            logger.info(`   ❌ Previous token is NOT Label or StructurePrefix - skipping (prevToken type=${prevToken?.type})`);
        }
    }

    private handleEndStatementToken(
        parentStack: Array<{ symbol: ClarionDocumentSymbol, finishesAt: number | undefined }>,
        line: number
    ): void {
        // Only pop structures that don't have a finishesAt value
        // (Those with finishesAt are handled by checkAndPopCompletedStructures)
        if (parentStack.length > 0) {
            const top = parentStack[parentStack.length - 1];

            // If this structure doesn't have a finishesAt value, pop it when END is encountered
            if (top.finishesAt === undefined) {
                parentStack.pop();
            }
            // Otherwise, we'll let checkAndPopCompletedStructures handle it
        }
    }


    private addSymbolToParent(
        symbol: ClarionDocumentSymbol,
        parent: ClarionDocumentSymbol | null,
        symbols: ClarionDocumentSymbol[]
    ): void {
        const isVariable = symbol.kind === ClarionSymbolKind.Variable;

        // Check if this is a method - either explicitly marked as Method kind or
        // it's a procedure with "Method" in its detail
        const isMethod = symbol.kind === SymbolKind.Function &&
            (symbol.name.includes('.') || symbol.detail?.includes("Method"));

        // CRITICAL FIX: Also check if this is a method declaration
        const isMethodDeclaration = symbol.kind === ClarionSymbolKind.Method ||
            symbol._isMethodDeclaration === true;

        // Check if this is a MAP procedure
        const isMapProcedure = symbol.kind === SymbolKind.Function &&
            symbol._isMapProcedure === true;

        const isClassImplementation = parent?.name.includes(" (Implementation)");
        const isMethodImplementation = (parent as any)?._isMethodImplementation === true;

        // CRITICAL FIX: Set sortText for all symbols based on name
        // For variables with types, use just the variable name for sorting
        let sortName = symbol.name;
        if (isVariable && symbol.name.includes('  ')) {
            // Extract just the variable name for sorting
            sortName = symbol.name.split('  ')[0];
        }

        symbol.sortText = sortName.toLowerCase();

        // #418: the last-resort parent context, for symbols that reached here with no detail of
        // their own. The method branch could never fire — createProcedureSymbol always sets one of
        // "Method Implementation" / "Global Procedure" / describeSubType(), and describeSubType()
        // has a "Procedure" default, so a Function/Method symbol is never detail-less here. The
        // variable branch was reachable, but only for a WINDOW control mapped to SymbolKind.Variable
        // with no USE() to describe it (ENTRY) — which the tree also already places under its
        // WINDOW. Commented rather than deleted for one release.
        // if (!symbol.detail && parent) {
        //     // Add context information to the detail for better breadcrumb navigation
        //     if (isMethod || isMethodDeclaration) {
        //         if (!symbol.detail) {
        //             symbol.detail = `in ${parent.name}`;
        //         }
        //     } else if (isVariable) {
        //         // For variables, add the parent context if not already present
        //         if (!symbol.detail && parent.name) {
        //             symbol.detail = `in ${parent.name}`;
        //         }
        //     }
        // }

        if (parent) {
            // CRITICAL FIX: Check if parent is a method implementation
            // If so, add variables directly to it, not to a properties container
            if (isVariable && isMethodImplementation) {
                // Variables in method implementations go directly into the method
                parent.children!.push(symbol);
            }
            // Handle class properties (but not for method implementations)
            else if (isVariable && parent.$clarionProps && !isMethodImplementation) {
                const propsContainer = parent.$clarionProps;
                propsContainer.children!.push(symbol);
                this.sortContainerChildren(propsContainer);
            }
            // Handle structure properties (GROUP, QUEUE, etc.) inside CLASS
            else if (symbol.kind === SymbolKind.Struct && parent.$clarionProps && !isMethodImplementation) {
                const propsContainer = parent.$clarionProps;
                propsContainer.children!.push(symbol);
                this.sortContainerChildren(propsContainer);
            }

            // Handle methods (in class or class implementation containers)
            else if ((isMethod || isMethodDeclaration) &&
                (parent.$clarionMethods || isClassImplementation)) {
                let methodsContainer;

                if (parent.$clarionMethods) {
                    methodsContainer = parent.$clarionMethods;
                } else if (isClassImplementation) {
                    methodsContainer = parent.children!.find(c => c.name === "Methods") || parent;
                } else {
                    methodsContainer = parent;
                }

                methodsContainer.children!.push(symbol);
                
                // CRITICAL FIX: Expand Methods container range to include all child methods
                // This ensures followCursor works for methods after the first one
                if (methodsContainer !== parent) {
                    logger.debug(`📏 Expanding Methods container range for ${symbol.name}: container was ${methodsContainer.range.start.line}-${methodsContainer.range.end.line}, symbol is ${symbol.range.start.line}-${symbol.range.end.line}`);
                    
                    // Update container range to span all children
                    if (symbol.range.start.line < methodsContainer.range.start.line) {
                        methodsContainer.range.start.line = symbol.range.start.line;
                        methodsContainer.selectionRange.start.line = symbol.range.start.line;
                    }
                    if (symbol.range.end.line > methodsContainer.range.end.line) {
                        methodsContainer.range.end.line = symbol.range.end.line;
                        methodsContainer.selectionRange.end.line = symbol.range.end.line;
                    }
                    
                    logger.debug(`📏 Methods container range now: ${methodsContainer.range.start.line}-${methodsContainer.range.end.line}`);
                    
                    this.sortContainerChildren(methodsContainer);
                }
            }
            // CRITICAL FIX: Handle interface methods
            else if ((isMethod || isMethodDeclaration) && parent._isInterface) {
                // For interfaces, add methods directly to the interface
                // No need for a Methods container
                parent.children!.push(symbol);
                this.sortContainerChildren(parent);
            }
            // Handle MAP and MODULE procedures
            else if (isMapProcedure ||
                    (symbol.kind === SymbolKind.Function &&
                     !symbol.name.toUpperCase().startsWith("MODULE") &&  // Don't treat MODULE structure as a function
                     !symbol.name.toUpperCase().startsWith("MAP") &&      // Don't treat MAP structure as a function
                     (parent?.name?.toUpperCase().startsWith("MAP") || parent?.name?.toUpperCase().startsWith("MODULE")))) {
                // For MAP and MODULE, use the Functions container if available
                if (parent.$clarionFunctions) {
                    parent.$clarionFunctions.children!.push(symbol);
                    this.sortContainerChildren(parent.$clarionFunctions);
                } else {
                    parent.children!.push(symbol);
                }
            }
            // Regular symbols go straight into parent
            else {
                parent.children!.push(symbol);
            }
        } else {
            // No parent — this becomes a top-level node
            symbols.push(symbol);

            // For top-level symbols, ensure they have appropriate detail
            if (!symbol.detail) {
                if (isMethod || symbol.kind === ClarionSymbolKind.Procedure) {
                    symbol.detail = "Global Procedure";
                }
            }
        }
    }

    /**
     * Sort children of a container alphabetically
     */
    private sortContainerChildren(container: ClarionDocumentSymbol): void {
        if (!container.children || container.children.length <= 1) {
            return; // Nothing to sort
        }

        // CRITICAL FIX: Sort children alphabetically, but for variables with types,
        // use just the variable name for sorting
        container.children.sort((a: DocumentSymbol, b: DocumentSymbol) => {
            let aName = a.name;
            let bName = b.name;

            // For variables with types, extract just the variable name for sorting
            if (a.kind === ClarionSymbolKind.Variable && aName.includes('  ')) {
                aName = aName.split('  ')[0];
            }

            if (b.kind === ClarionSymbolKind.Variable && bName.includes('  ')) {
                bName = bName.split('  ')[0];
            }

            return aName.localeCompare(bName, undefined, { sensitivity: "base" });
        });

        // Update sortText to match the new order
        for (let i = 0; i < container.children.length; i++) {
            const child = container.children[i];
            child.sortText = i.toString().padStart(4, "0");
        }
    }


    private getTokenRange(tokens: Token[], startLine: number, endLine: number): Range {
        // 🚀 PERFORMANCE: Use indexed lookup instead of find/reverse
        const startLineTokens = this.tokensByLine.get(startLine) || [];
        const endLineTokens = this.tokensByLine.get(endLine) || [];
        
        const startToken = startLineTokens[0]; // First token on line
        const endToken = endLineTokens[endLineTokens.length - 1]; // Last token on line

        // STICKY SCROLL FIX: For sticky scroll and breadcrumbs to work correctly when scrolling,
        // every line in the file must be covered by at least one symbol's range.
        // We extend the range to a large column number to ensure full line coverage, including:
        // - Blank lines at the end of procedures
        // - Comment-only lines  
        // - Execution code lines (after CODE) that don't create their own symbols
        // This ensures sticky scroll displays the correct procedure/method name as you scroll.
        const startCol = startToken ? startToken.start : 0;
        
        return Range.create(
            startLine, 
            startCol,
            endLine, 
            99999  // Large column number to ensure full line coverage for sticky scroll
        );
    }
    private mapSubTypeToSymbolKind(subType?: TokenType): SymbolKind {
        switch (subType) {
            case TokenType.MethodImplementation:
            case TokenType.MethodDeclaration:
            case TokenType.InterfaceMethod:
            case TokenType.MapProcedure:
                // CRITICAL FIX: Ensure method declarations are consistently treated as methods
                return ClarionSymbolKind.Method;
            case TokenType.GlobalProcedure:
            case TokenType.Procedure:
                return ClarionSymbolKind.Procedure;
            case TokenType.Routine:
                return ClarionSymbolKind.Routine;
            default:
                return ClarionSymbolKind.Procedure;
        }
    }

    private describeSubType(subType?: TokenType): string {
        switch (subType) {
            case TokenType.MethodImplementation: return "Method (Implementation)";
            case TokenType.MethodDeclaration: return "Method (Declaration)";
            case TokenType.InterfaceMethod: return "Interface Method";
            case TokenType.MapProcedure: return "MAP Method";
            case TokenType.GlobalProcedure: return "Procedure";
            case TokenType.Procedure: return "Procedure";
            case TokenType.Routine: return "Routine";
            default: return "Procedure";
        }
    }

    /**
     * Handle window element tokens (BUTTON, LIST, ITEM)
     */
    private handleWindowElementToken(
        tokens: Token[],
        index: number,
        symbols: ClarionDocumentSymbol[],
        currentProcedure: ClarionDocumentSymbol | null,
        currentStructure: ClarionDocumentSymbol | null
    ): void {
        logger.debug(`Processing window element at line ${tokens[index].line}: ${tokens[index].value}`);
        const token = tokens[index];
        const { value, line } = token;
        const upperValue = value.toUpperCase();

        // --- helpers ---------------------------------------------------------------
        const lastNonWhitespaceTokenOnLine = (ln: number): Token | undefined => {
            for (let i = tokens.length - 1; i >= 0; i--) {
                const t = tokens[i];
                if (t.line < ln) break;                // gone past the line
                if (t.line === ln && t.value.trim() !== "") return t;
            }
            return undefined;
        };

        const lineContinues = (ln: number): boolean => {
            const last = lastNonWhitespaceTokenOnLine(ln);
            return !!last && last.value === "|";
        };

        // Allow inner scanners to move to the next line only if the *previous* line continued.
        const advanceOrBreakAtEOL = (currentLineRef: { value: number }, nextToken: Token): boolean => {
            if (nextToken.line === currentLineRef.value) return true; // same line, ok
            if (lineContinues(currentLineRef.value)) {
                currentLineRef.value = nextToken.line; // allowed to cross due to '|'
                return true;
            }
            return false; // not allowed to cross line
        };

        // ---------------------------------------------------------------------------

        // Determine the appropriate symbol kind based on the element type
        let symbolKind: SymbolKind;
        switch (upperValue) {
            case "BUTTON": symbolKind = SymbolKind.Boolean; break;
            case "LIST": symbolKind = SymbolKind.Array; break;
            case "ITEM": symbolKind = SymbolKind.EnumMember; break;
            case "STRING": symbolKind = SymbolKind.String; break;
            case "ENTRY": symbolKind = SymbolKind.Variable; break;
            case "PROMPT": symbolKind = SymbolKind.String; break;
            case "RADIO": symbolKind = SymbolKind.Boolean; break;
            case "CHECK": symbolKind = SymbolKind.Boolean; break;
            case "SLIDER": symbolKind = SymbolKind.Number; break;
            case "SPIN": symbolKind = SymbolKind.Number; break;
            default: symbolKind = SymbolKind.Object;
        }

        // Extract element text from parentheses if present
        let elementText = "";
        let useParam = "";

        // Check if there's a parenthesis after the element (BUTTON will have one, LIST might not)
        let j = index + 1;

        // Skip any whitespace (same line only)
        while (j < tokens.length && tokens[j].line === line && tokens[j].value.trim() === "") {
            j++;
        }

        // If we find an opening parenthesis, extract the content
        if (j < tokens.length && tokens[j].line === line && tokens[j].value === "(") {
            const parenContent: string[] = [];
            let k = j + 1;
            let parenDepth = 1;
            const curLine = { value: line };

            // Extract only the content inside the first set of parentheses
            while (k < tokens.length && parenDepth > 0) {
                const parenToken = tokens[k];

                // Respect EOL unless the previous line ends with '|'
                if (!advanceOrBreakAtEOL(curLine, parenToken)) break;

                // Track parenthesis depth
                if (parenToken.value === "(") parenDepth++;
                else if (parenToken.value === ")") parenDepth--;

                // Only add tokens while we're inside the parentheses
                if (parenDepth > 0) {
                    // Stop at a comma - this is usually a separator between parameters
                    if (parenToken.value === ",") break;
                    parenContent.push(parenToken.value);
                } else {
                    // ✅ we just closed the first paren pair
                    break;
                }


                k++;
            }

            elementText = parenContent.join("").trim();
            logger.debug(`  - Extracted element text: "${elementText}"`);

            // Update j to continue after the closing parenthesis (or what we managed to parse)
            j = k;
        }

        // Now look for USE and AT parameters
        let atParam = "";

        while (j < tokens.length) {
            const t = tokens[j];

            // Stop if we hit a new line (outer sweep respects continuations only inside specific scanners)
            if (t.line !== line) break;

            // Stop if we hit an END token or another structure token
            if (t.value.toUpperCase() === "END" ||
                (t.type === TokenType.Structure && t !== token)) {
                break;
            }

            // Look for USE token
            // Look for USE token
            if (t.value.toUpperCase() === "USE" && j + 1 < tokens.length && tokens[j + 1].value === "(") {
                const useContent: string[] = [];
                let k = j + 2;
                let useParenDepth = 1;
                const curLine = { value: line };

                while (k < tokens.length && useParenDepth > 0) {
                    const useToken = tokens[k];

                    // Respect EOL unless the previous line ended with '|'
                    if (!advanceOrBreakAtEOL(curLine, useToken)) break;

                    // Track parenthesis depth
                    if (useToken.value === "(") useParenDepth++;
                    else if (useToken.value === ")") useParenDepth--;

                    // Only add tokens while we're inside the parentheses
                    if (useParenDepth > 0) {
                        useContent.push(useToken.value);
                    }
                    k++;
                }

                useParam = useContent.join("").trim();
                logger.debug(`  - Extracted USE parameter: "${useParam}"`);
                j = k;
                continue;
            }


            // Look for AT token
            if (t.value.toUpperCase() === "AT" && j + 1 < tokens.length && tokens[j + 1].value === "(") {
                const atContent: string[] = [];
                let k = j + 2;
                let atParenDepth = 1;
                const curLine = { value: line };

                while (k < tokens.length && atParenDepth > 0) {
                    const atToken = tokens[k];

                    // Respect EOL unless previous line continues with '|'
                    if (!advanceOrBreakAtEOL(curLine, atToken)) break;

                    if (atToken.value === "(") atParenDepth++;
                    else if (atToken.value === ")") atParenDepth--;

                    if (atParenDepth > 0) atContent.push(atToken.value);
                    k++;
                }

                atParam = atContent.join("").trim();
                logger.debug(`  - Extracted AT parameter: "${atParam}"`);
                j = k;
                continue;
            }

            // Stop if we hit a comma followed by another window element
            if (t.value === "," && j + 1 < tokens.length &&
                tokens[j + 1].type === TokenType.WindowElement) {
                break;
            }

            j++;
        }

        // Create a display name and detail for the element
        let displayName: string;
        let detail: string = "";

        // For ENTRY and GROUP elements, simplify the display
        // if (upperValue === "ENTRY" || upperValue === "GROUP") {
        //     displayName = `${upperValue}`;

        //     // Only include element text and USE parameter in the detail
        //     if (elementText && useParam) {
        //         detail = `(${elementText}) USE(${useParam})`;
        //     } else if (elementText) {
        //         detail = `(${elementText})`;
        //     } else if (useParam) {
        //         detail = `USE(${useParam})`;
        //     }
        // } else {
        // For other elements, use the standard approach
        if (elementText) {
            displayName = `${upperValue}(${elementText})`;
        } else {
            displayName = upperValue;
        }

        if (useParam) {
            detail = `USE(${useParam})`;
        }
        // }

        logger.debug(`  - Final display name: "${displayName}"`);
        logger.debug(`  - Final detail: "${detail}"`);

        const elementSymbol = this.createSymbol(
            displayName,
            detail,  // detail field
            symbolKind,
            this.getTokenRange(tokens, line, line),
            this.getTokenRange(tokens, line, line),
            []
        );

        const target = currentStructure || currentProcedure;
        this.addSymbolToParent(elementSymbol, target, symbols);
    }


}

