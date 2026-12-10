/**
 * Pattern definitions for Clarion language tokens
 */

import { TokenType } from './TokenTypes';

export const STRUCTURE_PATTERNS: Record<string, RegExp> = {
    MODULE: /^\s*MODULE\b/i,  // MODULE should be the first word on the line
    APPLICATION: /\bAPPLICATION\b(?=\s*(\(|,|!|$))/i,
    // ✅ CASE, IF, LOOP should not match after : or . (qualified identifiers like nts:case, obj.case)
    CASE: /(?<![:\w.])\bCASE\b/i,
    CLASS: /\bCLASS\b/i,
    GROUP: /\bGROUP\b/i,
    // ✅ FILE, QUEUE, VIEW changed to use word boundary instead of requiring leading space
    // The tokenizer already checks prevChar for ':' and '.' to prevent qualified identifiers
    FILE: /\bFILE\b/i,
    INTERFACE: /\bINTERFACE\b/i,
    IF: /(?<![:\w.])\bIF\b/i,  // ✅ Prevent matching after : or . or word char
    // #504: only the `JOIN(` structure form. `SHEET,...,JOIN` is an attribute (also
    // caught by the ',' prevChar guard) and a bare `Join` label never opens a block.
    JOIN: /\bJOIN\b(?=\s*\()/i,
    LOOP: /(?<![:\w.])\bLOOP\b/i,  // ✅ Prevent matching after : or . or word char
    MAP: /\bMAP\b/i,
    MENU: /\bMENU\b(?=\s*(\(|,|!|$))/i,
    MENUBAR: /\bMENUBAR\b/i,
    // ✅ QUEUE changed to use negative lookbehind for qualified identifiers
    QUEUE: /(?<![:\w.])\bQUEUE\b/i,

    // RECORD: /^\s*(\w+)\s+(RECORD)\b/i,
    // ✅ RECORD should not match when it's part of a field name (preceded by : or . or alphanumeric)
    // Use negative lookbehind to ensure RECORD is standalone
    RECORD: /(?<![:\w.])\bRECORD\b/i,
    REPORT: /(?<![<:\w.])\bREPORT\b/i,  // ✅ Don't match inside optional parameters like <report pReport> or after qualifiers
    SECTION: /\bSECTION\b/i,
    SHEET: /\bSHEET\b/i,
    TAB: /\bTAB\b/i,
    TOOLBAR: /^[ \t]*TOOLBAR\b(?=\s*(\(|,|!|$))/i,  // Only match TOOLBAR at beginning of line followed by ( , ! or end of line
    // ✅ VIEW changed to use word boundary instead of requiring leading space
    VIEW: /\bVIEW\b/i,
    WINDOW: /\bWINDOW\b(?=\s*(\(|,|!|$))/i,
    OPTION: /\bOPTION\b/i,
    ITEMIZE: /\bITEMIZE\b/i,
    EXECUTE: /\bEXECUTE\b/i,
    BEGIN: /\bBEGIN\b/i,  // ✅ Re-added
    FORM: /\bFORM\b/i,  // ✅ Re-added
    DETAIL: /\bDETAIL\b/i,  // ✅ Re-added
    HEADER: /\bHEADER\b/i,  // ✅ Re-added
    FOOTER: /\bFOOTER\b/i,  // ✅ Re-added
    BREAK: /\bBREAK\b/i,  // ✅ Re-added
    ACCEPT: /\bACCEPT\b/i,  // ✅ Re-added
    OLE: /\bOLE\b/i
};

/** ✅ Token Patterns */
export const tokenPatterns: Partial<Record<TokenType, RegExp>> = {
    [TokenType.Comment]: /!.*/i,
    [TokenType.LineContinuation]: /&?\s*\|.*/i,
    [TokenType.String]: /'([^']|'')*'/i,
    // END keyword or dot terminator.
    // #589 — the lookahead also admits `;` and a following `.`. A terminator can legally
    // butt straight up against the next thing on the line: `;` is the optional statement
    // separator (`IF a THEN b.; IF c THEN d.`, shipped in libsrc), and adjacent periods are
    // the documented way to close several nested structures at once (`IF a THEN IF b THEN c=1..`).
    // Without them no pattern matched the period at all — it was dropped, not misclassified,
    // and its structure stayed open for the rest of the file. Decimals are unaffected because
    // EndStatement is ordered after Number, and `obj.field` still fails the lookahead.
    [TokenType.EndStatement]: /^\s*(END)\b|^\s*(\.)(?=[\s;.!]|$)|(\.)(?=[\s;.!]|$)/i,
    [TokenType.FunctionArgumentParameter]: /\b[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)/i,  // Captures anything inside ()
    // #772: `*?` is the untyped variable-parameter; `?` followed by a name is a field equate
    [TokenType.PointerParameter]: /\*\s*(?:\b[A-Za-z_][A-Za-z0-9_]*\b|\?(?![A-Za-z_]))/i,
    // FieldEquateLabel — `?` followed by an optional identifier. Bare `?` is the
    // anonymous-control marker (e.g. `BUTTON('OK'),USE(?)`); `?Name` is a named
    // field equate. Compound `?Prefix:Suffix` names (#174) are captured as ONE
    // token, matching the sibling `Label` pattern (which already includes `:` in
    // its character class). Pre-#174 the suffix was split off and re-classified
    // as a separate token (often `Attribute` when the suffix happened to match an
    // attribute-keyword name like EXTERNAL/HIDE/TRN), driving the
    // `AttributeDiagnostics` false-positive Mark surfaced from `Frame_AcctsMap.clw:816`.
    [TokenType.FieldEquateLabel]: /\?(?:[A-Za-z_][A-Za-z0-9_:]*)?/i,
    [TokenType.ClarionDocument]: /\b(?:PROGRAM|MEMBER)\b/i,
    // ✅ ELSE, ELSIF, OF, OROF should not match after : or . (though unlikely, be safe)
    [TokenType.ConditionalContinuation]: /(?<![:\w.])\b(?:ELSE|ELSIF|OROF|OF)\b/i,  // ✅ OROF must come before OF to match correctly
    [TokenType.Keyword]: /(?<![:\w.])\b(?:RETURN|THEN|UNTIL|WHILE|EXIT|NEW|PROCEDURE|FUNCTION|ROUTINE|PROC|BREAK|CYCLE|KEY)\b/i, // ✅ Added negative lookbehind and FUNCTION
    // #744: a numeric picture keeps its own brackets (@N(10.2), negative in brackets) but stops at
    // a closing one it did not open: in ENTRY(@n5) that bracket is the control's.
    [TokenType.PictureFormat]: /(@N(?:[^\s,()]|\([^\s,()]*\)?)*|@[Ee][^\s,()]*|@S\d+|@D\d{1,2}[.\-_'`<>]?\d{0,2}B?|@T\d{1,2}[.\-_'`]?[B]?|@[Pp][^Pp\n]+[Pp]B?|@[Kk][^Kk\n]+[Kk]B?)/i,
    [TokenType.ExecutionMarker]: /\b(?:CODE|DATA)\b/i,
    [TokenType.Type]: /\b(?:BYTE|SHORT|USHORT|LONG|ULONG|REAL|SREAL|DECIMAL|PDECIMAL|STRING|CSTRING|PSTRING|DATE|TIME|ASTRING|ANY|BSTRING|MEMO|SIGNED|UNSIGNED)(?=\(|\s|,|$)/i,
    [TokenType.TypeAnnotation]: /:\s*(?:byte|short|ushort|long|ulong|real|sreal|decimal|pdecimal|string|cstring|pstring|date|time)\b/i,
    // #1000: EMBED and ENDSECTION are template words (#PROMPT EMBED, #ENDSECTION), not compiler
    // directives: Clarion 10 and 12 compile both as labels and as names.
    [TokenType.Directive]: /\b(?:COMPILE|OMIT|SECTION|INCLUDE|PRAGMA)\b/i,
    // ✅ Structure is handled specially in PatternMatcher - see STRUCTURE_PATTERNS
    // DO NOT combine patterns here as it breaks negative lookbehinds!
    [TokenType.WindowElement]: /\b(?:BUTTON|ENTRY|TEXT|LIST|COMBO|CHECK|RADIO|IMAGE|LINE|BOX|ELLIPSE|PANEL|PROGRESS|REGION|PROMPT|SPIN|ITEM)\b|STRING\s*\(@[^)]*\)/i,
    [TokenType.Attribute]: /\b(?:ALONE|AT|AUTO|BINARY|BINDABLE|CENTERED|COM|CREATE|CURSOR|DEFAULT|DERIVED|DLL|DOUBLE|DROP|DRIVER|DUP|EXPORT|EXTERNAL|FILL|FILTER|FIRST|FLAT|HLP|ICON|IMM|IMPLEMENTS|INS|MASK|MAX|MDI|MODAL|MODULE|MSG|NAME|NOBAR|NOCASE|NOFRAME|NOMERGE|NOSHEET|OEM|OVER|OVR|OWNER|PAGE|PASCAL|PRE|PRIMARY|PRIVATE|PROTECTED|RAW|RECLAIM|REQ|RESIZE|RIGHT|SCROLL|STATUS|STATIC|STD|SYSTEM|THREAD|TIMER|TIP|TIMES|TRN|TYPE|UPR|USE|VBX|VCR|VIRTUAL|WALLPAPER|REF)\b/i,
    [TokenType.Constant]: /\b(?:TRUE|FALSE|NULL|LEVEL:BENIGN|LEVEL:NOTIFY|LEVEL:FATAL|ICON:Asterisk|ICON:Exclamation|ICON:Hand|ICON:Question|BUTTON:YES|BUTTON:NO|BUTTON:OK|BUTTON:CANCEL|CENTER|LEFT|RIGHT)\b/i,
    [TokenType.Property]: /\b(?:color|width|height|top|left|right|bottom|text|visible|enabled|font|size|style|value|caption)\b/i,
    // Decimal (`1`, `1.5`), hex (`1000h`, `0FFh`), octal (`777o`), binary (`1010b`).
    // All non-decimal forms require a leading decimal digit per Clarion's lexer
    // convention — `0FFh` is valid hex, `FFh` falls through to Variable. Without
    // this, the leading digits of a suffixed literal were silently dropped and
    // the suffix character emerged as a 1-char Variable glued to the source
    // position (Alice traced this from a `pAdr = 1000h` repro that surfaced as
    // a spurious undeclared-variable diagnostic — task 7a98d63f).
    [TokenType.Number]: /\b(?:[0-9][0-9A-Fa-f]*[hH]|[0-7]+[oO]|[01]+[bB]|[0-9]+(?:\.[0-9]+)?)\b/i,
    [TokenType.Operator]: /[\+\-\*\/\=\>\<\&\|\~]/,
    [TokenType.Delimiter]: /[\(\)\[\]\{\}\,\:\;]/,
    [TokenType.Label]: /^(?!(?:COMPILE|OMIT|SECTION|INCLUDE|PRAGMA|PROGRAM|MEMBER|END|CODE|DATA)(?![:\w]))[A-Za-z_][A-Za-z0-9_:]*/i,  // Starts at column 0, can include colons. Excludes truly reserved words. CODE/DATA are execution markers, never labels.
    [TokenType.Variable]: /\b(?!(?:IF|LOOP|CASE|ACCEPT|EXECUTE|BEGIN|FILE|QUEUE|GROUP|RECORD|CLASS|WINDOW|REPORT|MODULE|MAP|VIEW|INTERFACE|END)\b)[A-Za-z_][A-Za-z0-9_]*\b/i,  // Exclude structure keywords to allow them to match Structure type first
    [TokenType.ImplicitVariable]: /\b[A-Za-z_][A-Za-z0-9_]*[$#"]/i,  // ✅ Variables ending with implicit type suffixes
    // #546 — whitespace may separate a name from its paren (`NetDebugTrace ('…')`, NetTalk's
    // generated form; `EQUATE (5)`). Requiring the paren to follow immediately let the
    // FunctionArgumentParameter pattern below swallow name, space and arguments as ONE
    // token, invisible to every consumer that looks for a Function. `NOT(x)` was already
    // a Function token; `NOT (x)` now is too — same convention, no consumer changes.
    [TokenType.Function]: /\b[A-Za-z_][A-Za-z0-9_]*(?=\s*\()/i,
    [TokenType.ReferenceVariable]: /&\s*[A-Za-z_][A-Za-z0-9_]*/i,
    [TokenType.PropertyFunction]: /\b(?:GET|SET)\s*\(/i,
    [TokenType.Class]: /\b[A-Z][A-Za-z0-9_]*(?=\.)/,  // Matches capitalized names before a dot (e.g., ThisWindow.)
    // ✅ Add StructurePrefix pattern for PREFIX:Field notation
    [TokenType.StructurePrefix]: /\b[A-Z][A-Z0-9_]{0,7}\s*:\s*[A-Za-z_][A-Za-z0-9_]*/i,
    // ✅ Add StructureField pattern for Structure.Field notation
    //
    // #574 — whitespace may precede the dot, and the dot must be IMMEDIATELY followed by the member
    // name. Both halves are compiler-verified on Clarion 12:
    //
    //   Obj   .GetByID(42)    compiles     -> member access, so `[ \t]*` before the dot
    //   Obj.   GetByID(42)    FAILS        -> the compiler reads the dot as a statement terminator
    //                                         ("Unusual type conversion" on `Result = Obj`, then
    //                                         "Expected: <statement>"), so no whitespace is allowed
    //                                         after it and EndStatement keeps that case.
    //
    // Before this, `Obj   .GetByID` tokenized as Variable + Function: the dot was dropped and a
    // member access read as a bare call to a procedure of that name, so hover, F12, references,
    // rename, completion and the #517 check all missed those call sites.
    //
    // `[ \t]` rather than `\s` deliberately — a newline between the receiver and the dot would be a
    // different statement, and `\s` would splice the two together.
    [TokenType.StructureField]: /\b[A-Z][A-Za-z0-9_]*[ \t]*\.[A-Za-z_][A-Za-z0-9_]*/i,
    // ✅ DataTypeParameter: captures (255) in STRING(255) or (20,2) in DECIMAL(20,2)
    [TokenType.DataTypeParameter]: /\(\s*\d+\s*(?:,\s*\d+\s*)?\)/,
    // ✅ TypeReference: LIKE(TypeName) — type-mirroring keyword, matched before Function
    [TokenType.TypeReference]: /\bLIKE\b(?=\s*\()/i,
};

/** ✅ Ordered token types for pattern matching priority */
export const orderedTokenTypes: TokenType[] = [
    TokenType.Directive,TokenType.Comment, TokenType.ClarionDocument, TokenType.ExecutionMarker, 
    TokenType.Structure,  // ✅ MOVED BEFORE Label - structure keywords at column 0 are structures, not labels
    TokenType.Label, TokenType.LineContinuation, TokenType.String, TokenType.ReferenceVariable,
    TokenType.Type, TokenType.PointerParameter, TokenType.FieldEquateLabel, TokenType.Property,
    TokenType.PropertyFunction, TokenType.Keyword,
    // ✅ Add StructurePrefix and StructureField before other variable types
    TokenType.StructurePrefix, TokenType.StructureField,
    // ✅ Add WindowElement after Structure elements but before other types
    TokenType.WindowElement,
    TokenType.ConditionalContinuation, TokenType.TypeReference, TokenType.Attribute, TokenType.Function,  // ✅ Attribute before Function so AT(...) is Attribute not Function
    // #546: FunctionArgumentParameter retired — Function accepts a space before the paren.
    TokenType.TypeAnnotation, TokenType.PictureFormat, TokenType.Number,
    TokenType.EndStatement,  // ✅ MOVED AFTER Number to avoid matching dots in decimals
    TokenType.Operator, TokenType.Class, TokenType.Constant, TokenType.Variable,
    TokenType.ImplicitVariable, TokenType.Delimiter, TokenType.Unknown
];
