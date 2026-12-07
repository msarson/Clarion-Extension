/**
 * Centralized Clarion Language Regex Patterns
 * 
 * This module provides consistent regex patterns used throughout the extension
 * for parsing Clarion source code. Centralizing these patterns ensures:
 * - Consistency across all providers
 * - Easier maintenance and bug fixes
 * - Single source of truth for Clarion syntax patterns
 */

/**
 * Regex patterns for Clarion language constructs
 */
export class ClarionPatterns {
    
    // ===================================================================
    // METHOD AND PROCEDURE PATTERNS
    // ===================================================================
    
    /**
     * Matches a method implementation line: ClassName.MethodName PROCEDURE
     * Also supports 3-part interface methods: ClassName.InterfaceName.MethodName PROCEDURE
     * Supports both with and without parentheses:
     * - ThisWindow.Ask PROCEDURE
     * - ThisWindow.Ask PROCEDURE()
     * - ThisWindow.Ask PROCEDURE(LONG x, STRING y)
     * - CSocketConnection.IConnection.CloseSocket PROCEDURE
     * 
     * Capture groups:
     * [1] = Class name
     * [2] = Interface name (undefined for 2-part) OR Method name (for 2-part)
     * [3] = Method name (for 3-part) OR Parameter list (for 2-part)
     * [4] = Parameter list (for 3-part; undefined if no parens)
     * 
     * Use getMethodImplParts() for a unified API.
     */
    public static readonly METHOD_IMPLEMENTATION = /^\s*([\w:]+)\.([\w:]+)(?:\.([\w:]+))?\s+(?:PROCEDURE|FUNCTION)\s*(?:\(([^)]*)\))?/i;

    /**
     * Matches a method implementation line (strict - must be at start of line)
     * Same as METHOD_IMPLEMENTATION but enforces no leading whitespace
     */
    public static readonly METHOD_IMPLEMENTATION_STRICT = /^([\w:]+)\.([\w:]+)(?:\.([\w:]+))?\s+(?:PROCEDURE|FUNCTION)\s*(?:\(([^)]*)\))?/i;

    /**
     * Matches a method implementation line (legacy - requires parentheses)
     * This pattern is deprecated - use METHOD_IMPLEMENTATION instead
     * @deprecated Use METHOD_IMPLEMENTATION which supports optional parens
     */
    public static readonly METHOD_IMPLEMENTATION_LEGACY = /^([\w:]+)\.([\w:]+)\s+PROCEDURE\s*\((.*?)\)/i;
    
    /**
     * Tests if a line is a method implementation (2-part or 3-part)
     * Works with both PROCEDURE and FUNCTION
     */
    public static readonly IS_METHOD_IMPLEMENTATION = /^\s*\w+\.\w+(?:\.\w+)?\s+(PROCEDURE|FUNCTION)/i;

    /**
     * Unified extraction for method implementation parts.
     * Returns { className, interfaceName (optional), methodName, params (optional) }
     */
    public static getMethodImplParts(line: string): { className: string; interfaceName?: string; methodName: string; params?: string } | null {
        const m = line.match(this.METHOD_IMPLEMENTATION_STRICT);
        if (!m) return null;
        if (m[3] !== undefined) {
            // 3-part: Class.Interface.Method
            return { className: m[1], interfaceName: m[2], methodName: m[3], params: m[4] };
        } else {
            // 2-part: Class.Method
            return { className: m[1], methodName: m[2], params: m[4] };
        }
    }
     
    /**
     * Matches a procedure declaration in a MAP block
     * Handles both formats with and without parameters:
     * - MyProc(params)                         [indented, no PROCEDURE/FUNCTION keyword]
     * - MyProc    PROCEDURE(params)            [column 0, with PROCEDURE keyword]
     * - MyProc    FUNCTION(params)             [column 0, with FUNCTION keyword]
     * - MyProc    PROCEDURE                    [column 0, no parameters]
     * - MyProc    FUNCTION                     [column 0, no parameters]
     * - MyProc,LONG                            [keyword-less, attribute tail only]
     * - MyProc,NAME('_x')                      [ditto]
     * - MyProc                                 [keyword-less, nothing at all]
     *
     * The last three are the keyword-less form the Language Reference gives as
     * `name [(parameter list)] [,return type] [,attributes...]` — everything after
     * the name optional. Requiring a `(` or the PROCEDURE keyword missed them, so
     * go-to-implementation and the MAP hover found nothing on a prototype like
     * `AttributeProto,NAME('_x')` even though the same prototype resolved fine for
     * go-to-definition (#466 follow-up).
     *
     * Both callers gate on the cursor being inside a MAP/MODULE block, where a lone
     * identifier can only be a prototype. The keyword guard is what keeps `END`,
     * `MAP` and `MODULE('f.clw')` from being read as procedure names now that a
     * bare word matches.
     *
     * The name may hold a colon, as any label may (`Fn:Co PROCEDURE()`, #922); the
     * keyword guard ends where the name would, so `End:Task` is a name and `END` is not.
     *
     * Capture groups:
     * [1] = Procedure name
     */
    public static readonly MAP_PROCEDURE_DECLARATION =
        /^\s*(?!(?:END|MAP|MODULE|PROCEDURE|FUNCTION)(?![\w:]))(\w[\w:]*)(?:\s*\(|\s*,|\s+(?:PROCEDURE|FUNCTION)\b|\s*(?:!.*)?$)/i;
    
    /**
     * Matches a standalone procedure implementation
     * MyProc PROCEDURE(params) at start of line
     *
     * A Clarion label must start at column 0 (confirmed against the real compiler:
     * an indented label desyncs the parser) — no leading whitespace is accepted.
     *
     * Capture groups:
     * [1] = Procedure name
     * [2] = Keyword (PROCEDURE or FUNCTION)
     */
    public static readonly PROCEDURE_IMPLEMENTATION = /^(\w+)\s+(PROCEDURE|FUNCTION)/i;
    
    /**
     * Matches a standalone procedure/function implementation with parentheses
     * Used for detecting procedure implementations that need to show MAP declarations
     * 
     * Capture groups:
     * [1] = Procedure name
     */
    public static readonly PROCEDURE_IMPLEMENTATION_WITH_PARAMS = /^(\w+)\s+(?:PROCEDURE|FUNCTION)\s*\(/i;
    
    /**
     * Matches any PROCEDURE or FUNCTION declaration (method, standalone, or routine)
     * Supports optional parentheses for zero-parameter procedures
     */
    public static readonly PROCEDURE_OR_FUNCTION = /^\w+\s+(PROCEDURE|ROUTINE|FUNCTION)/i;
    
    /**
     * Tests if a line contains PROCEDURE, ROUTINE, or FUNCTION keyword
     */
    public static readonly HAS_PROCEDURE_KEYWORD = /^(\w+\.)?(\w+)\s+(PROCEDURE|ROUTINE|FUNCTION)\b/i;
    
    /**
     * Matches a PROCEDURE or FUNCTION declaration with parentheses (for parameter counting)
     * Capture groups:
     * [1] = Parameter list
     */
    public static readonly PROCEDURE_WITH_PARAMS = /(?:PROCEDURE|FUNCTION)\s*\(([^)]*)\)/i;

    /**
     * The keyword-less MAP prototype form, `memcpy(*?, *?, UNSIGNED),PROC` (#761): the
     * name opens the line and the parameter list follows it directly.
     * Capture groups:
     * [1] = Parameter list
     */
    public static readonly KEYWORDLESS_PROTOTYPE_PARAMS = /^\s*[A-Za-z_][\w:]*\s*\(([^)]*)\)/;

    /**
     * A prototype's parameter-list match, with or without the PROCEDURE keyword. Without
     * it, a keyword-less MAP prototype read as having no parameters (#761).
     */
    public static matchPrototypeParams(line: string): RegExpMatchArray | null {
        return line.match(this.PROCEDURE_WITH_PARAMS) ?? line.match(this.KEYWORDLESS_PROTOTYPE_PARAMS);
    }

    // ===================================================================
    // ROUTINE PATTERNS
    // ===================================================================
    
    /**
     * Matches a routine label (supports namespace prefixes with : or ::)
     * Examples:
     * - SimpleRoutine
     * - Namespace:RoutineName
     * - Module::RoutineName
     * 
     * Capture groups:
     * [1] = Full routine label (including prefix)
     */
    public static readonly ROUTINE_LABEL = /^([A-Za-z_][A-Za-z0-9_:]*)\s+ROUTINE/i;
    
    /**
     * Matches DO statement with routine name (supports namespace prefixes)
     * Examples:
     * - DO SimpleRoutine
     * - DO Namespace:RoutineName
     * - DO Module::RoutineName
     * 
     * Capture groups:
     * [1] = Full routine name (including prefix)
     */
    public static readonly DO_ROUTINE = /\bDO\s+([A-Za-z_][A-Za-z0-9_:]*)/i;

    /**
     * #321 — Matches a GOTO statement with its target label.
     * The target is an executable-statement label (never a ROUTINE or
     * PROCEDURE label) within the current ROUTINE-or-PROCEDURE unit.
     *
     * Capture groups:
     * [1] = target label name
     */
    public static readonly GOTO_LABEL = /\bGOTO\s+([A-Za-z_][A-Za-z0-9_:]*)/i;


    // ===================================================================
    // CLASS PATTERNS
    // ===================================================================
    
    /**
     * Matches a CLASS declaration
     * MyClass CLASS(BaseClass)
     * MyClass CLASS,MODULE('file.clw')
     */
    public static readonly CLASS_DECLARATION = /^(\w+)\s+CLASS/i;
    
    // ===================================================================
    // HELPER METHODS
    // ===================================================================
    
    /**
     * Checks if a line is a method implementation
     */
    public static isMethodImplementation(line: string): boolean {
        return this.IS_METHOD_IMPLEMENTATION.test(line);
    }
    
    /**
     * Checks if a line is a standalone procedure/function
     */
    public static isProcedureOrFunction(line: string): boolean {
        return this.PROCEDURE_OR_FUNCTION.test(line);
    }
    
    /**
     * Parses a method implementation line
     * Returns null if not a valid method implementation.
     * For 3-part names (Class.Interface.Method), methodName = Method.
     */
    public static parseMethodImplementation(line: string): {
        className: string;
        interfaceName?: string;
        methodName: string;
        paramList: string | undefined;
    } | null {
        const parts = this.getMethodImplParts(line.trimStart());
        if (!parts) return null;
        return {
            className: parts.className,
            interfaceName: parts.interfaceName,
            methodName: parts.methodName,
            paramList: parts.params
        };
    }
    
    /**
     * Counts parameters in a procedure declaration
     * Handles nested parentheses and omittable parameters <LONG x>
     */
    public static countParameters(line: string): number {
        const match = this.matchPrototypeParams(line);
        if (!match) return 0;
        
        const paramList = match[1].trim();
        if (paramList === '') return 0;
        
        // Count commas at depth 0, accounting for nested parentheses
        let depth = 0;
        let commaCount = 0;
        let angleDepth = 0; // For omittable parameters <LONG Var>
        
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
                commaCount++;
            }
        }
        
        return commaCount + 1;
    }

    /**
     * Counts OMITTABLE parameters in a procedure declaration — used by overload
     * resolution to compute the compatible-arity band [max - omittable, max].
     * A parameter is omittable when it has an `=` default value OR is wrapped in
     * angle brackets (`<LONG x>` — optional with no default; #249).
     * Example: PROCEDURE(STRING s, LONG extraData = 0, <SHORT flag>) → 2
     */
    public static countDefaultParams(line: string): number {
        const match = this.matchPrototypeParams(line);
        if (!match) return 0;
        const paramList = match[1].trim();
        if (paramList === '') return 0;

        const isOmittable = (param: string) => {
            const trimmed = param.trim();
            return /=/.test(trimmed) || trimmed.startsWith('<');
        };
        let depth = 0, angleDepth = 0, defaults = 0;
        let currentParam = '';
        for (let i = 0; i < paramList.length; i++) {
            const ch = paramList[i];
            if (ch === '(') depth++;
            else if (ch === ')') depth--;
            else if (ch === '<') angleDepth++;
            else if (ch === '>') angleDepth--;
            else if (ch === ',' && depth === 0 && angleDepth === 0) {
                if (isOmittable(currentParam)) defaults++;
                currentParam = '';
                continue;
            }
            currentParam += ch;
        }
        if (currentParam.trim() && isOmittable(currentParam)) defaults++;
        return defaults;
    }
}
