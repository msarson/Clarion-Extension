/**
 * Utility for checking if tokens represent procedure/function declarations
 * Clarion now treats PROCEDURE and FUNCTION identically (both can return values)
 */

import { Token, TokenType } from '../ClarionTokenizer';
import { DeclaredValueParser } from '../tokenizer/DeclaredValueParser';

export class ProcedureUtils {
    /**
     * Check if a token value is a procedure/function keyword
     * @param value Token value to check
     * @returns true if value is PROCEDURE or FUNCTION (case-insensitive)
     */
    public static isProcedureKeyword(value: string | undefined): boolean {
        if (!value) return false;
        const upper = value.toUpperCase();
        return upper === 'PROCEDURE' || upper === 'FUNCTION';
    }

    /**
     * True when a type string (the text after a member label, e.g. 'PROCEDURE(STRING),LONG')
     * declares a callable — i.e. starts with PROCEDURE or FUNCTION (#247).
     * Use instead of `type.toUpperCase().startsWith('PROCEDURE')`.
     */
    public static startsWithProcedureKeyword(text: string | undefined): boolean {
        return !!text && /^\s*(?:PROCEDURE|FUNCTION)\b/i.test(text);
    }

    /**
     * True when a declaration LINE contains the PROCEDURE or FUNCTION keyword (#247).
     * Use instead of `/\bPROCEDURE\b/i.test(line)`.
     */
    public static containsProcedureKeyword(text: string | undefined): boolean {
        return !!text && /\b(?:PROCEDURE|FUNCTION)\b/i.test(text);
    }

    /**
     * #952 — true when a line is a procedure or method header, a prototype's or an
     * implementation's: PROCEDURE or FUNCTION right after its label (`Name PROCEDURE(...)`,
     * `Class.Method PROCEDURE`, `Fn:Co FUNCTION`), or first on the line when the label stands
     * on the line above. Its comment and its string literals are not read, so a call line such
     * as `M = Zed(X)  ! the procedure` or `Zed(X); Message('function')` is not a header, where
     * containsProcedureKeyword says it is. For the question "a signature, or a call line?".
     */
    public static isProcedureHeader(text: string | undefined): boolean {
        if (!text) return false;
        const code = DeclaredValueParser.stripTrailingComment(text).replace(/'(?:[^']|'')*'/g, "''");
        return /^\s*(?:[A-Za-z_][\w:.]*\s+)?(?:PROCEDURE|FUNCTION)\b/i.test(code);
    }

    /**
     * Check if a token is a procedure/function declaration keyword
     * @param token Token to check
     * @returns true if token is a PROCEDURE or FUNCTION keyword
     */
    public static isProcedureToken(token: Token): boolean {
        if (!token.value) return false;
        return (token.type === TokenType.Keyword ||
                token.type === TokenType.Procedure ||
                token.type === TokenType.Function) &&
               this.isProcedureKeyword(token.value);
    }

    /**
     * Check if a token represents any kind of procedure (declaration, implementation, or map procedure)
     * @param token Token to check
     * @returns true if token is a procedure-related token
     */
    public static isAnyProcedureType(token: Token): boolean {
        if (token.type === TokenType.Procedure) return true;
        if (token.type === TokenType.Function) return true;
        if (token.subType === TokenType.MethodDeclaration) return true;
        if (token.subType === TokenType.InterfaceMethod) return true;
        if (token.subType === TokenType.MapProcedure) return true;
        if (token.subType === TokenType.MethodImplementation) return true;
        if (token.subType === TokenType.GlobalProcedure) return true;
        return this.isProcedureToken(token);
    }
}
