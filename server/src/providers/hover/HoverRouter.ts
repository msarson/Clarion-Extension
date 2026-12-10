import { Hover, MarkupContent } from 'vscode-languageserver-protocol';
import { HoverContext } from './HoverContextBuilder';
import { ProcedureHoverResolver } from './ProcedureHoverResolver';
import { MethodHoverResolver } from './MethodHoverResolver';
import { VariableHoverResolver } from './VariableHoverResolver';
import { SymbolHoverResolver } from './SymbolHoverResolver';
import { RoutineHoverResolver } from './RoutineHoverResolver';
import { ContextualHoverHandler } from './ContextualHoverHandler';
import { BuiltinFunctionService } from '../../utils/BuiltinFunctionService';
import { AttributeService } from '../../utils/AttributeService';
import { ControlService } from '../../utils/ControlService';
import { findDeclarationKeyword, findControlKeyword, readDeclaredAttributes, formatDeclaredAttributes, findAttributeProblems, controlDefinitionFor, EditLinkContext } from '../../utils/DeclaredAttributes';
import { LogicalLine } from '../../DocumentStructure';
import { clientFeatures } from '../../utils/ClientFeatures';
import { isGeneratedFile } from '../../utils/GeneratedFile';
import { isDotSuffix, isDotBase, isNestedInsideAttributeArgs, isDeclarationLabel, HANDLED_BY_SPECIAL_KEYWORDS } from '../../utils/AttributeContextGuards';
import { PropertyService, PropTarget } from '../../utils/PropertyService';
import { EventService } from '../../utils/EventService';
import { DirectiveService } from '../../utils/DirectiveService';
import { KeywordService } from '../../utils/KeywordService';
import { RESERVED_WORDS } from '../../utils/ReservedWords';
import { CallSiteArgumentClassifier } from '../../utils/CallSiteArgumentClassifier';
import { ArgumentTypeResolver } from '../../utils/ArgumentTypeResolver';
import { MethodOverloadResolver } from '../../utils/MethodOverloadResolver';
import { HoverFormatter } from './HoverFormatter';
import { TokenCache } from '../../TokenCache';
import { Token, TokenType } from '../../ClarionTokenizer';
import { tokensOnLine } from '../../utils/TokenLineIndex';
import { continuesPreviousLine } from '../../utils/PrefixChain';
import { BranchInfo } from '../../tokenizer/TokenTypes';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { documentLines } from '../../utils/ContinuedReceiver';
import { isBuiltinCallOrStatementAt, isMemberStart, isWrittenAsCall } from '../../utils/BuiltinUse'; // #963, #974
import * as path from 'path';
import LoggerManager from '../../logger';

const logger = LoggerManager.getLogger("HoverRouter");
logger.setLevel("error");
const perfLogger = LoggerManager.getLogger("HoverRouter.Perf", "perf");

/** Executable-code blocks whose hover shows the END that closes them. */
const CODE_BLOCK_OPENERS = new Set(['IF', 'LOOP', 'CASE', 'EXECUTE', 'BEGIN', 'ACCEPT']);
/** The FILE declarations whose keyword gets an attribute card (#746). */
const FILE_DECLARATIONS = new Set(['FILE', 'KEY', 'INDEX', 'MEMO', 'BLOB']);

/**
 * Routes hover requests to appropriate resolvers based on context
 * Replaces nested if/else logic with clear, testable routing
 */
export class HoverRouter {
    private builtinService = BuiltinFunctionService.getInstance();
    private attributeService = AttributeService.getInstance();
    private propertyService = PropertyService.getInstance();
    private eventService = EventService.getInstance();
    private directiveService = DirectiveService.getInstance();
    private keywordService = KeywordService.getInstance();
    private argClassifier = new CallSiteArgumentClassifier();
    private argTypeResolver = new ArgumentTypeResolver();
    private overloadResolver = new MethodOverloadResolver();
    private controlService = ControlService.getInstance();

    constructor(
        private procedureResolver: ProcedureHoverResolver,
        private methodResolver: MethodHoverResolver,
        private variableResolver: VariableHoverResolver,
        private symbolResolver: SymbolHoverResolver,
        private routineResolver: RoutineHoverResolver,
        private contextHandler: ContextualHoverHandler,
        private formatter: HoverFormatter
    ) {}

    /**
     * Route hover request to appropriate resolver
     */
    async route(context: HoverContext): Promise<Hover | null> {
        const { word, wordRange, line, document, position, tokens, documentStructure, isInMapBlock, isInWindowContext, isInClassBlock, hasLabelBefore, isFollowedByIdentifier } = context;

        // Per-step timing — the outer HoverProvider trace buckets this whole call as
        // one `router` stage; this names WHICH router step is slow so the ~700ms
        // per-hover floor can be fixed with data, not a guess. Emitted only when slow.
        const routerStart = Date.now();
        const stages: Array<[string, number]> = [];
        let last = routerStart;
        const mark = (name: string) => { const now = Date.now(); stages.push([name, now - last]); last = now; };
        const emitIfSlow = () => {
            const total = Date.now() - routerStart;
            if (total < 300) return;
            const top = stages.filter(([, ms]) => ms >= 20).sort((a, b) => b[1] - a[1]).slice(0, 6)
                .map(([n, ms]) => `${n}=${ms}`).join(', ');
            perfLogger.perf("Hover router breakdown", { total_ms: total, top: top || '(all stages <20ms)', word });
        };

        try {
            // 0. #820: the NAME of a prototype parameter (`STRING Password`, `&MyQ Key`) is a
            // label, whatever word it is: no attribute, keyword or data-type card applies.
            // Variable resolution (after the router) gives it its parameter card.
            if (this.namesPrototypeParameter(context)) return null;

            // 1. Handle special keywords (MODULE, TO, ELSE, PROCEDURE)
            const keywordHover = this.handleSpecialKeywords(context);
            mark('keywords');
            if (keywordHover) {
                // #960: a procedure named Type is called as the TYPE built-in is; the one the
                // program declares wins, as F12 has it.
                if (word.toUpperCase() === 'TYPE' && /^\s*\(/.test(line.slice(wordRange.end.character))) {
                    const declared = await this.procedureResolver.resolveProcedureCall(word, document, position, wordRange, line);
                    if (declared) return declared;
                }
                return keywordHover;
            }

            // 1.5 Handle IMPLEMENTS(InterfaceName) hover
            const implementsHover = this.handleImplementsHover(line, position, tokens);
            mark('implements');
            if (implementsHover) return implementsHover;

            // 2. Handle routine references (DO statements) - check early to handle namespace prefixes
            const routineHover = await this.routineResolver.resolveRoutineReference(document, position, line);
            mark('routineRef');
            if (routineHover) return routineHover;

            // 2.05 Handle the ROUTINE declaration label itself — before the variable
            // tiers, which would otherwise present it as a variable whose declared
            // type is the word ROUTINE ("Local routine variable").
            const routineDeclHover = this.routineResolver.resolveRoutineDeclaration(document, position, line);
            mark('routineDecl');
            if (routineDeclHover) return routineDeclHover;

            // 2.1 Handle GOTO statement-label references (#321) — before the variable
            // tiers, which would otherwise present the label as an UNKNOWN-typed local.
            const gotoHover = this.routineResolver.resolveGotoLabelReference(document, position, line);
            mark('gotoLabel');
            if (gotoHover) return gotoHover;

            // 2.9 #967: a call the built-in takes by its argument count, and no procedure of the
            // program does (`CLIP(T)` beside a user `Clip(STRING,LONG)`), is the built-in.
            if (await this.builtinByArgumentCount(word, line, wordRange, document)) {
                const builtinHover = await this.handleBuiltin(word, line, wordRange, document, position, tokens, documentStructure, true);
                if (builtinHover) return builtinHover;
            }

            // 3. Handle procedure calls
            const procedureCallHover = await this.procedureResolver.resolveProcedureCall(word, document, position, wordRange, line);
            mark('procedureCall');
            if (procedureCallHover) return procedureCallHover;

            // 4. Handle method implementations (BEFORE built-ins to handle methods named like keywords)
            const methodImplHover = await this.methodResolver.resolveMethodImplementation(document, position, line);
            mark('methodImpl');
            if (methodImplHover) return methodImplHover;

            // 5. Handle procedure implementations
            const procImplHover = await this.procedureResolver.resolveProcedureImplementation(document, position, line, documentStructure);
            mark('procImpl');
            if (procImplHover) return procImplHover;

            // 6. Handle MAP declarations (check BEFORE method declarations to avoid confusion)
            const mapDeclHover = await this.procedureResolver.resolveMapDeclaration(document, position, line, documentStructure);
            mark('mapDecl');
            if (mapDeclHover) return mapDeclHover;

            // 6.5 #791: an attribute of a MAP/MODULE prototype (PROC, DLL, RAW, NAME...). Step 9
            // only runs inside a control or CLASS declaration, so these had no card, and NAME
            // fell through to the NAME(file) built-in.
            if (isInMapBlock) {
                const prototypeAttributeHover = this.handlePrototypeAttribute(word, line, wordRange, document, position, tokens);
                if (prototypeAttributeHover) return prototypeAttributeHover;
            }

            // 7. Handle method declarations (BEFORE built-ins to avoid shadowing by keyword help)
            if (!isInMapBlock) { // Skip if in MAP/MODULE block to prevent misidentification
                const methodDeclHover = await this.methodResolver.resolveMethodDeclaration(document, position, line);
                mark('methodDecl');
                if (methodDeclHover) return methodDeclHover;
            }

            // 8. Handle data types and controls
            const isNameInCode = this.isNameInCode(context);
            const symbolHover = this.symbolResolver.resolve(word, {
                hasLabelBefore, isInWindowContext, isFollowedByIdentifier, isNameInCode,
                opensParameter: this.opensParameter(context),
            });
            mark('symbol');
            if (symbolHover) return this.withDeclaredAttributes(symbolHover, word, position, documentStructure, document);

            // 8.5 Attributes on a WINDOW/APPLICATION header line — no control context
            // there, so step 9 never sees them.
            const headerAttributeHover = this.handleHeaderAttribute(word, position, documentStructure);
            if (headerAttributeHover) return headerAttributeHover;

            // 9. Handle attributes — never in a CODE section (#820): attributes belong to
            // declarations, so a word there that names one (`Check = 1`) is a variable.
            const attributeHover = isNameInCode ? null : this.handleAttribute(word, line, wordRange, document, position, documentStructure, isInClassBlock, tokens);
            mark('attribute');
            if (attributeHover) return attributeHover;

            // 9.5 Handle PROP: runtime property equates
            const propHover = this.handlePropEquate(word, line, wordRange.start.character, tokens);
            if (propHover) return propHover;

            // 9.6 Handle EVENT: equates
            const eventHover = this.handleEventEquate(word);
            if (eventHover) return eventHover;

            // 9.7 Handle compiler directives (EQUATE, INCLUDE, COMPILE, OMIT, etc.)
            const directiveHover = this.handleDirective(word);
            if (directiveHover) return directiveHover;

            // 9.8 Handle language keywords (IF, CASE, PROCEDURE, SELF, NEW, etc.) —
            // entries previously living in clarion-builtins.json under issue #77
            // moved to clarion-keywords.json. Routing intentionally sits next to
            // directives and ahead of builtins so a misclassified entry can't be
            // shadowed by an unrelated function with the same name.
            const languageKeywordHover = this.handleKeyword(word, tokens, position);
            if (languageKeywordHover) return languageKeywordHover;

            // 10. Handle built-in functions (AFTER method declarations to avoid shadowing)
            const builtinHover = await this.handleBuiltin(word, line, wordRange, document, position, tokens, documentStructure);
            mark('builtin');
            if (builtinHover) return builtinHover;

            // 11. Variables handled by downstream logic (structure access, self.member, local/global vars)
            return null; // Let calling code handle variable resolution
        } finally {
            emitIfSlow();
        }
    }

    /**
     * Handle special keywords (MODULE, TO, ELSE, PROCEDURE, HIDE, DISABLE, TYPE)
     */
    private handleSpecialKeywords(context: HoverContext): Hover | null {
        const { word, line, tokens, position, document, isInMapBlock, isInClassBlock, documentStructure, currentLineTokens } = context;
        const upperWord = word.toUpperCase();

        if (upperWord === 'END') {
            const endHover = this.handleEndKeyword(position, tokens, document);
            if (endHover) return endHover;
        }

        if (CODE_BLOCK_OPENERS.has(upperWord)) {
            const openerHover = this.handleBlockOpener(position, tokens, document);
            if (openerHover) return openerHover;
        }

        if (upperWord === 'BREAK' || upperWord === 'CYCLE') {
            const loopHover = this.handleLoopExitKeyword(upperWord, position, tokens, document);
            if (loopHover) return loopHover;
        }

        if (upperWord === 'ELSE' || upperWord === 'ELSIF' || upperWord === 'OF' || upperWord === 'OROF') {
            const branchHover = this.handleBranchKeyword(upperWord, position, tokens, document);
            if (branchHover) return branchHover;
        }

        if (upperWord === 'WINDOW' || upperWord === 'APPLICATION' || upperWord === 'REPORT') {
            const containerHover = this.handleContainerKeyword(upperWord, position, tokens, documentStructure, document);
            if (containerHover) return containerHover;
        }

        if (FILE_DECLARATIONS.has(upperWord)) {
            const fileHover = this.handleFileDeclarationKeyword(position, documentStructure, document);
            if (fileHover) return fileHover;
        }

        if (upperWord === 'VIEW') {
            const viewHover = this.handleViewKeyword(position, tokens, documentStructure);
            if (viewHover) return viewHover;
        }

        if (upperWord === 'PROGRAM' || upperWord === 'MEMBER') {
            return this.contextHandler.handleProgramOrMemberKeyword(word, documentStructure);
        }

        if (upperWord === 'MODULE') {
            // MODULE (a CLASS-only attribute) is ALSO a MAP-block builtin keyword.
            // In a MAP block it's unambiguous. Outside one, only treat it as the
            // CLASS attribute when it's genuinely on/beside a CLASS structure's own
            // declaration line — a dotted/nested reference (`Module.Something`,
            // `SomeCall(Module)`) or a plain unrelated variable must fall through
            // to variable resolution instead.
            if (isInMapBlock) {
                return this.contextHandler.handleModuleKeyword(true);
            }
            if (this.isDottedOrNestedKeywordReference(context)) {
                return null;
            }
            const lineHasClassKeyword = currentLineTokens.some(t =>
                (t.type === TokenType.Structure || t.type === TokenType.WindowElement) &&
                t.value.toUpperCase() === 'CLASS');
            if (!lineHasClassKeyword) {
                return null;
            }
            return this.contextHandler.handleModuleKeyword(false);
        }

        if (upperWord === 'TO') {
            return this.contextHandler.handleToKeyword(tokens, position);
        }

        if (upperWord === 'PROCEDURE' || upperWord === 'FUNCTION') { // #247: PROCEDURE ≡ FUNCTION
            return this.contextHandler.handleProcedureKeyword(line, isInMapBlock, isInClassBlock);
        }

        if (upperWord === 'HIDE' || upperWord === 'DISABLE') {
            // HIDE/DISABLE (applicableTo: CONTROL) are ALSO builtin runtime
            // functions. A dotted/nested reference is neither. Otherwise: show
            // the attribute card only when genuinely inside a control/class
            // declaration; show the builtin card only when actually CALLED
            // (`HIDE(?List)`) — a bare, uncalled, non-declaration word is a
            // plain variable, not either of these.
            if (this.isDottedOrNestedKeywordReference(context)) {
                return null;
            }
            // #820: a field declared with this name (`Hide BYTE` in a CLASS) is a label.
            if (isDeclarationLabel(tokens, position.line, position.character)) {
                return null;
            }
            const controlContext = documentStructure.getControlContextAt(position.line, position.character);
            const inDeclarationContext = isInClassBlock || controlContext.structureType !== null || controlContext.controlType !== null;
            if (inDeclarationContext) {
                return this.contextHandler.handleWindowBuiltin(word, true);
            }
            const isActualCall = /^\s*\(/.test(line.slice(context.wordRange.end.character));
            if (isActualCall) {
                return this.contextHandler.handleWindowBuiltin(word, false);
            }
            return null;
        }

        if (upperWord === 'TYPE') {
            // TYPE (applicableTo: GROUP/QUEUE/CLASS/INTERFACE) is ALSO the
            // TYPE(string) report builtin. A dotted/nested reference is neither.
            // Otherwise: show the attribute card only when genuinely on a
            // GROUP/QUEUE/CLASS/INTERFACE structure's own declaration line; show
            // the builtin card only when actually CALLED (`TYPE('text')`) — a
            // bare, uncalled, unrelated word (e.g. a local variable named Type)
            // is neither.
            if (this.isDottedOrNestedKeywordReference(context)) {
                return null;
            }
            const lineHasStructureKeyword = currentLineTokens.some(t =>
                (t.type === TokenType.Structure || t.type === TokenType.WindowElement) &&
                ['GROUP', 'QUEUE', 'CLASS', 'INTERFACE'].includes(t.value.toUpperCase()));
            if (lineHasStructureKeyword) {
                return this.contextHandler.handleWindowBuiltin(word, true);
            }
            const isActualCall = /^\s*\(/.test(line.slice(context.wordRange.end.character));
            if (isActualCall) {
                return this.contextHandler.handleWindowBuiltin(word, false);
            }
            return null;
        }

        return null;
    }

    /**
     * Shared suppression check for the HIDE/DISABLE/TYPE/MODULE branches above:
     * true when `word` is being used as the BASE of a dotted member-access chain
     * (e.g. the `Hide` in `Hide.Something`) or is nested inside another
     * attribute's argument list (e.g. the `Type` in `USE(Type)`) — either way
     * it's a variable/field reference, not a keyword/attribute/builtin
     * application, and callers should fall through to variable resolution.
     *
     * Mirrors handleAttribute/handleBuiltin's guards (see
     * AttributeContextGuards.ts) but anchors the paren-nesting walk on the
     * FIRST TOKEN OF THE CURRENT LINE when there's no recognised control token
     * (e.g. QUEUE/CLASS/INTERFACE aren't in ControlService's control set, unlike
     * GROUP) — sufficient for the common single-line case; a multi-line
     * `|`-continued declaration falls back to the pre-existing behavior.
     */
    private isDottedOrNestedKeywordReference(context: HoverContext): boolean {
        const { word, line, wordRange, tokens, position, documentStructure } = context;

        if (isDotBase(line, wordRange.start.character, word.length)) {
            return true;
        }

        // A word immediately followed by '(' is making its OWN call (e.g. the
        // TYPE in `STRING(TYPE('x'))`) — that's a legitimate nested builtin
        // call, not a bare value passed to the enclosing attribute/call (e.g.
        // the Filter in `USE(Filter)`), so paren-nesting suppression must not
        // apply to it.
        if (/^\s*\(/.test(line.slice(wordRange.end.character))) {
            return false;
        }

        const tokenIndex = tokens.findIndex(t =>
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length);
        if (tokenIndex < 0) return false;

        const controlContext = documentStructure.getControlContextAt(position.line, position.character);
        const anchor = controlContext.controlToken ?? tokens.find(t => t.line === position.line);
        if (!anchor) return false;

        // The anchor must actually precede the token, or the backward walk can
        // never terminate on it and instead runs its full step bound across
        // earlier, unrelated statements. That happens when the hovered word IS
        // the first token on its line (fallback anchor === the token itself),
        // in which case there is nothing before it on this line to be nested in.
        if (anchor.line > position.line ||
            (anchor.line === position.line && anchor.start >= tokens[tokenIndex].start)) {
            return false;
        }

        return isNestedInsideAttributeArgs(tokens, tokenIndex, anchor);
    }

    /**
     * Renders a structured hover for a WINDOW / APPLICATION / REPORT keyword.
     * Pulls the descriptor populated by `DocumentStructure.populateWindowDescriptors`
     * and formats title, geometry, MDI mode, icon, and residual attributes.
     * Returns null when the cursor isn't on a container Structure token whose
     * descriptor has been built (e.g. cursor lands on the keyword text but the
     * token type is something else entirely).
     */
    private handleContainerKeyword(
        keyword: string,
        position: { line: number; character: number },
        tokens: Token[],
        documentStructure: {
            getWindowDescriptor(t: Token): import('../../tokenizer/WindowDescriptorParser').WindowDescriptor | undefined;
            getLogicalLine?(line: number): LogicalLine | undefined;
        },
        document?: { uri: string; getText(): string }
    ): Hover | null {
        // Find the Structure token at this cursor position whose value matches the keyword.
        const containerToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.value.toUpperCase() === keyword &&
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length
        );
        if (!containerToken) return null;

        const desc = documentStructure.getWindowDescriptor(containerToken);
        if (!desc) return null;

        const lines: string[] = [];
        const labelText = containerToken.label ? `${containerToken.label} ` : '';
        lines.push(`**${labelText}${keyword}**`);
        if (desc.title) lines.push(`*${desc.title}*`);

        const meta: string[] = [];
        if (desc.at) {
            const geom = typeof desc.at === 'string'
                ? `AT(${desc.at})`
                : `${desc.at.w}×${desc.at.h} @ (${desc.at.x},${desc.at.y})`;
            meta.push(`📐 ${geom}`);
        }
        if (desc.mdi) {
            meta.push(desc.mdiChild ? '🪟 MDI child' : '🪟 MDI parent');
        }
        if (desc.systemMenu) meta.push('System menu');
        if (desc.statusBar) meta.push('Status bar');
        if (desc.icon) meta.push(`Icon: \`${desc.icon}\``);
        if (meta.length) {
            lines.push('');
            lines.push(meta.join(' · '));
        }

        // The header's attributes as on a control card (set / available / with value), from its
        // compiler-checked list; without one, the attributes the summary above did not show.
        const section = this.headerAttributeSection(containerToken, position, documentStructure, document);
        if (section) {
            lines.push('');
            lines.push(section);
        } else if (desc.attributes.length) {
            lines.push('');
            lines.push(`**Attributes:** ${desc.attributes.map(a => `\`${a}\``).join(', ')}`);
        }

        const content: MarkupContent = { kind: 'markdown', value: lines.join('\n') };
        return { contents: content };
    }

    /**
     * Renders a hover for a VIEW keyword. Pulls the descriptor populated by
     * `DocumentStructure.populateViewDescriptors` and formats the source file,
     * projected field count, and JOIN summary. Returns null when the cursor
     * isn't on a VIEW Structure token whose descriptor has been built.
     */
    private handleViewKeyword(
        position: { line: number; character: number },
        tokens: Token[],
        documentStructure: { getViewDescriptor(t: Token): import('../../tokenizer/ViewDescriptorParser').ViewDescriptor | undefined }
    ): Hover | null {
        const viewToken = tokens.find(t =>
            t.type === TokenType.Structure &&
            t.value.toUpperCase() === 'VIEW' &&
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length
        );
        if (!viewToken) return null;

        const desc = documentStructure.getViewDescriptor(viewToken);
        if (!desc) return null;

        const lines: string[] = [];
        const labelText = viewToken.label ? `${viewToken.label} ` : '';
        lines.push(`**${labelText}VIEW**`);
        if (desc.from) lines.push(`*Source file:* \`${desc.from}\``);

        const fieldCount = desc.projectedFields.length;
        if (fieldCount > 0) {
            const preview = desc.projectedFields.slice(0, 6).join(', ');
            const more = fieldCount > 6 ? `, …${fieldCount - 6} more` : '';
            lines.push('');
            lines.push(`**Projected fields (${fieldCount}):** ${preview}${more}`);
        }

        if (desc.joins.length) {
            lines.push('');
            const joinLines = desc.joins.map(j => {
                const side = j.side ? `${j.side} JOIN` : 'JOIN';
                return `- ${side} \`${j.joinedFile}\``;
            });
            lines.push(`**Joins (${desc.joins.length}):**`);
            lines.push(joinLines.join('\n'));
        }

        const content: MarkupContent = { kind: 'markdown', value: lines.join('\n') };
        return { contents: content };
    }

    /**
     * Handle hover over an END keyword — shows which structure/control-flow
     * block it closes and links back to that block's opening line.
     *
     * `DocumentStructure.handleEndStatementForStructure` already sets
     * `endToken.parent` to the opening token when it pops the structure stack
     * (RECORD/GROUP/QUEUE/CLASS/IF/LOOP/CASE/WINDOW/MAP/…, anything pushed by
     * `handleStructureToken`), so this only needs to read it back — no new
     * matching logic. Returns null (falling through to the generic END
     * keyword doc) when the END has no resolved opener: an inline terminator
     * on the same line as its structure (`IF x THEN y END`), a `.` terminator,
     * or an unmatched END in unparsable/error source.
     */
    private handleEndKeyword(
        position: { line: number; character: number },
        tokens: Token[],
        document: any
    ): Hover | null {
        const endToken = tokens.find(t =>
            t.type === TokenType.EndStatement &&
            t.value.toUpperCase() === 'END' &&
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length
        );
        if (!endToken || !endToken.parent) return null;
        return this.buildTerminatorHover(endToken, document, '**END**');
    }

    /**
     * Handle hover over an IF / LOOP / CASE / EXECUTE / BEGIN / ACCEPT — the reverse of the END
     * hover: shows the line of the END (or period) that closes the block, with a link to it.
     *
     * Reads `finishesAt` and the terminator's `parent` link, both set by
     * `DocumentStructure.handleEndStatementForStructure` when it pops the structure stack. That
     * pairing is the compiler's — an END closes the most recently opened block — so a nested
     * block missing its END is paired with its container's END. The card says so when that END
     * is lined up with an enclosing block instead, and says when the opener was never closed.
     * Returns null for a block closed on its own line (`IF x THEN y.`): the terminator is
     * already in view.
     */
    private handleBlockOpener(
        position: { line: number; character: number },
        tokens: Token[],
        document: any
    ): Hover | null {
        const opener = tokensOnLine(tokens, position.line).find(t =>
            t.type === TokenType.Structure &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length
        );
        if (!opener) return null;
        const keyword = opener.value.toUpperCase();
        const labelText = opener.label ? ` \`${opener.label}\`` : '';
        // The keyword's own description, kept under the card that replaces the keyword card.
        const description = this.keywordService.getKeyword(keyword)?.description;
        const withDescription = (lines: string[]): Hover =>
            ({ contents: { kind: 'markdown', value: (description ? [...lines, '', '---', '', description] : lines).join('\n') } });

        if (opener.finishesAt === undefined) {
            return withDescription([`**${keyword}**${labelText} — not terminated: no END or period closes this ${keyword}.`]);
        }
        if (opener.finishesAt === opener.line || opener.isSingleLineWithContinuation) return null;

        const terminator = this.findTerminator(tokens, opener);
        const word = terminator?.value === '.' ? 'period'
            : terminator?.type === TokenType.EndStatement ? 'END'
            : terminator ? terminator.value.toUpperCase()
            : 'END';

        if (keyword === 'CASE' && opener.branches && opener.branches.length > 0) {
            return this.buildCaseBranchList(opener, terminator, word, labelText, document, tokens);
        }

        const lines: string[] = [
            `**${keyword}**${labelText} — closed by ${word} on line ${opener.finishesAt + 1}`,
            '',
            this.formatter.locationLink(document.uri, opener.finishesAt)
        ];

        if (terminator && word === 'END') {
            const outer = this.findEnclosingBlockAlignedWith(document, tokens, opener, terminator);
            if (outer) {
                lines.push('', `⚠️ This END is lined up with the ${outer.value.toUpperCase()} on line ${outer.line + 1}, not with this ${keyword} — a block nested inside it may be missing its END.`);
            }
        }

        return withDescription(lines);
    }

    /**
     * The CASE card as a quick-navigation list: one row per OF / OROF / ELSE branch — its line
     * number (a link to it) and the branch's own source line, comment included — so a long
     * `CASE EVENT()` or `CASE FIELD()` can be jumped through without scrolling. Reads the
     * `branches` that `DocumentStructure.populateBranches()` records, which leave out a nested
     * CASE's own branches. No keyword description: the card is for navigating, and the generic
     * CASE text would push the list down.
     *
     * Each line link carries the title `Go to branch`, which a client may key styling on (e.g.
     * limiting the list's height and scrolling it).
     */
    private buildCaseBranchList(
        opener: Token,
        terminator: Token | undefined,
        word: string,
        labelText: string,
        document: any,
        tokens: Token[]
    ): Hover {
        const branches = opener.branches!;
        const count = `${branches.length} branch${branches.length === 1 ? '' : 'es'}`;
        const lines: string[] = [
            `**CASE**${labelText} — ${count} · ${word} on line ${this.formatter.lineLink(document.uri, opener.finishesAt!, `Go to ${word}`)}`,
            '',
            ...this.caseBranchTable(opener, document)
        ];

        if (terminator && word === 'END') {
            const outer = this.findEnclosingBlockAlignedWith(document, tokens, opener, terminator);
            if (outer) {
                lines.push('', `⚠️ This END is lined up with the ${outer.value.toUpperCase()} on line ${outer.line + 1}, not with this CASE — a block nested inside it may be missing its END.`);
            }
        }
        return { contents: { kind: 'markdown', value: lines.join('\n') } };
    }

    /** Most branch rows in a CASE's branch list, unless the client asked for all of them. */
    private static readonly CASE_BRANCH_LIST_CAP = 40;
    /** Longest source text in a branch-list row, `…` included. */
    private static readonly CASE_BRANCH_TEXT_MAX = 100;

    /**
     * The branch table of a CASE (markdown lines, header included): one row per OF / OROF / ELSE,
     * the line number linked (title `Go to branch`) and the branch's source line with its comment.
     * `current` is the index (in `branches`) of the branch being hovered, marked with ▸ so the reader
     * sees where they are in the list; an index rather than a line, because `OF 1 OROF 2` puts two
     * branches on one line. `withOpener` puts the CASE line itself first (title `Go to CASE`): the
     * branch and END cards show it there instead of a separate code block and link, which keeps them
     * short enough for the list to fit the hover. Empty when the CASE has no recorded branches.
     *
     * The list is capped at CASE_BRANCH_LIST_CAP branches (a generated `CASE EVENT()` can have
     * hundreds) unless the client announced `clarionCaseBranchListAll`. A capped list always keeps
     * the hovered branch and ends with a `…N more` row whose line number links to the first branch
     * left out. Each row's text is cut at CASE_BRANCH_TEXT_MAX characters.
     */
    private caseBranchTable(caseToken: Token, document: any, current?: number, withOpener = false): string[] {
        const branches = caseToken.branches;
        if (!branches || branches.length === 0) return [];
        const sourceLines: string[] = document.getText().split(/\r?\n/);
        const cell = (line: number) => this.tableCode(this.clipRowText((sourceLines[line] ?? '').trim()));
        const rows = ['| Line | Branch |', '|---:|:---|'];
        if (withOpener) {
            rows.push(`| ${this.formatter.lineLink(document.uri, caseToken.line, 'Go to CASE')} | ${cell(caseToken.line)} |`);
        }
        const shown = this.caseBranchesShown(branches.length, current);
        for (const i of shown) {
            const line = branches[i].keywordToken.line;
            const mark = i === current ? '▸ ' : '';
            rows.push(`| ${mark}${this.formatter.lineLink(document.uri, line, 'Go to branch')} | ${cell(line)} |`);
        }
        const left = branches.length - shown.length;
        if (left > 0) {
            const firstLeft = shown.findIndex((index, at) => index !== at);
            const line = branches[firstLeft === -1 ? shown.length : firstLeft].keywordToken.line;
            rows.push(`| ${this.formatter.lineLink(document.uri, line, 'Go to branch')} | …${left} more |`);
        }
        return rows;
    }

    /**
     * Indexes of the branches a CASE's branch list shows, in order: all of them when the client asked
     * for every branch or there are no more than the cap; otherwise the first CASE_BRANCH_LIST_CAP,
     * the last of those giving way to the hovered branch when it lies further down.
     */
    private caseBranchesShown(count: number, current?: number): number[] {
        const cap = HoverRouter.CASE_BRANCH_LIST_CAP;
        const all = Array.from({ length: count }, (_v, i) => i);
        if (clientFeatures.caseBranchListAll || count <= cap) return all;
        if (current === undefined || current < cap) return all.slice(0, cap);
        return [...all.slice(0, cap - 1), current];
    }

    /** A branch-list row's source text, cut at CASE_BRANCH_TEXT_MAX characters with `…`. */
    private clipRowText(text: string): string {
        const max = HoverRouter.CASE_BRANCH_TEXT_MAX;
        return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
    }

    /**
     * Source text as inline code inside a markdown table cell: `|` escaped (it would end the cell
     * otherwise), and a longer backtick fence when the text itself holds a backtick. A backslash
     * already before a `|` (`'\|'` in a string) gets a zero-width space after it: the markdown
     * renderer VS Code and Monaco use (marked) counts the backslashes before a pipe, so `\\|` would
     * read as an escaped backslash and an unescaped pipe, and end the cell there.
     */
    private tableCode(text: string): string {
        if (!text) return '';
        const escaped = text.replace(/(\\*)\|/g, (_m, slashes: string) => `${slashes}${slashes ? '​' : ''}\\|`);
        const runs = escaped.match(/`+/g);
        const fence = '`'.repeat(runs ? Math.max(...runs.map(r => r.length)) + 1 : 1);
        const pad = runs ? ' ' : '';
        return `${fence}${pad}${escaped}${pad}${fence}`;
    }

    /**
     * Handle hover over BREAK / CYCLE — shows the LOOP or ACCEPT it acts on, as the END hover
     * shows the structure it closes: the opening line and a link to it, and for BREAK the line
     * of the END (or UNTIL / WHILE) that execution continues after.
     *
     * `BREAK Label` / `CYCLE Label` acts on the innermost enclosing LOOP or ACCEPT with that
     * label (read as the BREAK/CYCLE diagnostic reads it, though matched by position rather
     * than by line range); a bare BREAK / CYCLE on the
     * innermost enclosing LOOP or ACCEPT. Returns null (falling through to the generic keyword
     * card) when there is none, which the diagnostic already reports, and for a REPORT's BREAK
     * structure, which is not a keyword token.
     */
    private handleLoopExitKeyword(
        word: string,
        position: { line: number; character: number },
        tokens: Token[],
        document: any
    ): Hover | null {
        const onLine = tokensOnLine(tokens, position.line);
        const index = onLine.findIndex(t =>
            t.type === TokenType.Keyword &&
            t.value.toUpperCase() === word &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length
        );
        if (index === -1) return null;
        const keyword = onLine[index];
        const next = onLine[index + 1];
        const target = next && (next.type === TokenType.Variable || next.type === TokenType.Label)
            ? next.value.toUpperCase() : undefined;

        // A LOOP or ACCEPT contains the keyword when it opens before it and its terminator
        // (or the end of the file, when it has none) comes after it.
        const before = (a: Token, b: Token) => a.line < b.line || (a.line === b.line && a.start < b.start);
        const contains = (loop: Token) => {
            if (!before(loop, keyword)) return false;
            if (loop.finishesAt === undefined || loop.finishesAt > keyword.line) return true;
            const terminator = this.findTerminator(tokens, loop);
            return loop.finishesAt === keyword.line && terminator !== undefined && before(keyword, terminator);
        };
        let loop: Token | undefined;
        for (const t of tokens) {
            if (t.type !== TokenType.Structure) continue;
            const kind = t.value.toUpperCase();
            if (kind !== 'LOOP' && kind !== 'ACCEPT') continue;
            if (target !== undefined && t.label?.toUpperCase() !== target) continue;
            if (contains(t) && (!loop || before(loop, t))) loop = t;
        }
        if (!loop) return null;

        const kind = loop.value.toUpperCase();
        const labelText = loop.label ? ` \`${loop.label}\`` : '';
        const lines: string[] = [`**${word}** — ${word === 'BREAK' ? 'leaves' : 'returns to the top of'} ${kind}${labelText}`];

        const openerLine: string = document.getText({ start: { line: loop.line, character: 0 }, end: { line: loop.line + 1, character: 0 } }).replace(/\r?\n$/, '');
        if (openerLine && openerLine.trim()) {
            lines.push('', '```clarion', openerLine.trim(), '```');
        }
        lines.push(this.formatter.locationLink(document.uri, loop.line));

        if (word === 'BREAK') {
            if (loop.finishesAt === undefined) {
                lines.push('', `This ${kind} is not terminated: no END or period closes it.`);
            } else {
                const terminator = this.findTerminator(tokens, loop);
                const ends = terminator?.value === '.' ? 'period'
                    : terminator?.type === TokenType.Keyword ? terminator.value.toUpperCase()
                    : 'END';
                lines.push('', `Continues after the ${ends} on line ${loop.finishesAt + 1}`, '', this.formatter.locationLink(document.uri, loop.finishesAt));
            }
        }

        const description = this.keywordService.getKeyword(word)?.description;
        if (description) lines.push('', '---', '', description);
        return { contents: { kind: 'markdown', value: lines.join('\n') } };
    }

    /**
     * The END or period the parser paired with a structure, if any; for a LOOP ended by UNTIL or
     * WHILE (`DocumentStructure.handleLoopTerminator`, which links no parent), that keyword.
     */
    private findTerminator(tokens: Token[], opener: Token): Token | undefined {
        if (opener.finishesAt === undefined) return undefined;
        const onLine = tokensOnLine(tokens, opener.finishesAt);
        return onLine.find(t => t.parent === opener && (t.type === TokenType.EndStatement || t.value === '.'))
            ?? onLine.find(t => t.type === TokenType.Keyword && /^(UNTIL|WHILE)$/i.test(t.value));
    }

    /**
     * The enclosing structure an END is lined up with, when that is the signature of a nested
     * block missing its END: the parser hands the container's END to the inner block, and the
     * container is left without an END of its own — never closed, or closed by an END that is
     * itself lined up further out. Lined up means the END starts at the structure keyword's
     * column or at its line's indentation.
     *
     * Not reported: an END merely indented like the container while the container still has
     * its own lined-up END (both ENDs are there, one is just indented wrong); sloppy
     * indentation matching nothing (an END a column off); an END after other code on its line;
     * and tab-indented lines, whose column means nothing without a tab width. A container
     * closed by an END after other code on its line (`END ; END`) has its own END: its column
     * is not judged either.
     */
    private findEnclosingBlockAlignedWith(document: any, tokens: Token[], opener: Token, end: Token): Token | null {
        const indentOf = (line: number) =>
            (document.getText({ start: { line, character: 0 }, end: { line: line + 1, character: 0 } }) as string).match(/^[ \t]*/)![0];
        const judged = (e: Token) => {
            const endIndent = indentOf(e.line);
            return endIndent.length === e.start && !endIndent.includes('\t');
        };
        const linedUp = (e: Token, s: Token) => {
            const indent = indentOf(s.line);
            return judged(e) && !indent.includes('\t') && (e.start === s.start || e.start === indent.length);
        };
        if (!judged(end) || indentOf(opener.line).includes('\t')) return null;
        if (linedUp(end, opener)) return null;
        for (let outer = opener.parent; outer; outer = outer.parent) {
            if (outer.type !== TokenType.Structure || !linedUp(end, outer)) continue;
            const outerEnd = this.findTerminator(tokens, outer);
            const outerHasOwnEnd = outerEnd !== undefined &&
                (outerEnd.value === '.' || !judged(outerEnd) || linedUp(outerEnd, outer));
            return outerHasOwnEnd ? null : outer;
        }
        return null;
    }

    /**
     * The "closes …" card for a structure terminator — END (#575) or a period (#582): the structure
     * it closes with its label, the opening line, and a link to it. Null when the parser recorded no
     * opener (a one-line structure's terminator, or an unmatched one).
     */
    buildTerminatorHover(terminator: Token, document: any, title: string): Hover | null {
        const opener = terminator.parent;
        if (!opener) return null;
        const keyword = opener.value.toUpperCase();
        const labelText = opener.label ? ` \`${opener.label}\`` : '';
        const lines: string[] = [`${title} — closes ${keyword}${labelText}`];

        // Closing a CASE: its branches as the quick-navigation list, the CASE line as its first row.
        const table = keyword === 'CASE' ? this.caseBranchTable(opener, document, undefined, true) : [];
        if (table.length) {
            lines.push('', ...table);
            return { contents: { kind: 'markdown', value: lines.join('\n') } };
        }

        try {
            const openerLine = document.getText().split(/\r?\n/)[opener.line];
            if (openerLine && openerLine.trim()) {
                lines.push('');
                lines.push('```clarion');
                lines.push(openerLine.trim());
                lines.push('```');
            }
        } catch { /* best-effort source preview */ }

        lines.push(this.formatter.locationLink(document.uri, opener.line));

        return { contents: { kind: 'markdown', value: lines.join('\n') } };
    }

    /**
     * Handle hover over an OF / OROF / ELSE / ELSIF branch keyword — shows
     * which CASE/IF it belongs to (with label, if any), its position among
     * sibling branches, its condition (when it has one), and a link back to
     * the opening CASE/IF line.
     *
     * Reads `DocumentStructure.populateBranches()`'s existing `branches`
     * array (BranchInfo[]) off the CASE/IF Structure token — the same data
     * source, and the same reasoning, as the fix that made ELSE hover
     * correctly resolve its owner: a backward token scan misattributes a
     * branch keyword when an unrelated nested CASE/IF appears earlier in the
     * same block, but `branches` already excludes a nested block's own
     * branch keywords from its container's list, so reading it back is
     * correct even then. Returns null (falling through to the generic
     * keyword doc) when no container's `branches` records this position —
     * e.g. word "OF" used somewhere that isn't actually a CASE branch.
     */
    private handleBranchKeyword(
        word: string,
        position: { line: number; character: number },
        tokens: Token[],
        document: any
    ): Hover | null {
        const found = this.findBranchAt(tokens, position);
        if (!found) return null;
        const { container, branch, index } = found;

        const containerKind = container.value.toUpperCase();
        const ordinal = `${index + 1} of ${container.branches!.length}`;
        const labelText = container.label ? ` \`${container.label}\`` : '';
        const lines: string[] = [`**${word.toUpperCase()}** — branch ${ordinal} in ${containerKind}${labelText}`];

        if (branch.kind === 'OF') {
            lines.push('', branch.valueExpr ? `Matches when equal to: \`${branch.valueExpr}\`` : 'Matches when equal to the value above.');
        } else if (branch.kind === 'OROF') {
            lines.push('', branch.valueExpr ? `Also matches when equal to: \`${branch.valueExpr}\`` : 'Also matches when equal to the value above.');
        } else if (branch.kind === 'ELSIF') {
            lines.push('', branch.valueExpr
                ? `Runs when every preceding condition was false, and: \`${branch.valueExpr}\``
                : 'Runs when every preceding condition was false.');
        } else if (branch.kind === 'ELSE') {
            lines.push('', containerKind === 'CASE'
                ? 'Runs when no OF/OROF option matched.'
                : 'Runs when the IF condition (and every ELSIF) evaluated false.');
        }

        // A CASE's branches as the quick-navigation list, this branch marked and the CASE line as the
        // first row, in place of the opener preview below (IF keeps the preview).
        const table = containerKind === 'CASE'
            ? this.caseBranchTable(container, document, index, true) : [];
        if (table.length) {
            lines.push('', ...table);
            return { contents: { kind: 'markdown', value: lines.join('\n') } };
        }

        try {
            const openerLine = document.getText().split(/\r?\n/)[container.line];
            if (openerLine && openerLine.trim()) {
                lines.push('');
                lines.push('```clarion');
                lines.push(openerLine.trim());
                lines.push('```');
            }
        } catch { /* best-effort source preview */ }

        lines.push(this.formatter.locationLink(document.uri, container.line));

        return { contents: { kind: 'markdown', value: lines.join('\n') } };
    }

    /**
     * Finds the CASE/IF Structure token whose `branches` array records an
     * OF/OROF/ELSE/ELSIF clause at `position`, along with that specific
     * `BranchInfo` entry and its 0-based position among sibling branches.
     */
    private findBranchAt(
        tokens: Token[],
        position: { line: number; character: number }
    ): { container: Token; branch: BranchInfo; index: number } | null {
        for (const t of tokens) {
            if (t.type !== TokenType.Structure || !t.branches) continue;
            const upper = t.value.toUpperCase();
            if (upper !== 'CASE' && upper !== 'IF') continue;

            const index = t.branches.findIndex(b =>
                b.keywordToken.line === position.line &&
                position.character >= b.keywordToken.start &&
                position.character <= b.keywordToken.start + b.keywordToken.value.length
            );
            if (index >= 0) return { container: t, branch: t.branches[index], index };
        }
        return null;
    }

    /**
     * Handle hover over interface name inside IMPLEMENTS(InterfaceName)
     */
    private handleImplementsHover(line: string, position: { character: number }, tokens: Token[]): Hover | null {
        const implementsRe = /\bIMPLEMENTS\s*\(\s*(\w+)\s*\)/gi;
        let match: RegExpExecArray | null;
        while ((match = implementsRe.exec(line)) !== null) {
            const ifaceName = match[1];
            const nameStart = match.index + match[0].indexOf(ifaceName);
            const nameEnd = nameStart + ifaceName.length;
            if (position.character < nameStart || position.character > nameEnd) continue;

            // Search current doc tokens first
            let declFile: string | null = null;
            const ifaceToken = tokens.find(t =>
                t.type === TokenType.Structure &&
                (t as any).subType === TokenType.Interface &&
                t.label?.toLowerCase() === ifaceName.toLowerCase()
            );

            if (!ifaceToken) {
                // Search all TokenCache entries
                const cache = TokenCache.getInstance();
                for (const uri of cache.getAllCachedUris()) {
                    const cached = cache.getTokensByUri(uri);
                    if (!cached) continue;
                    const found = cached.find(t =>
                        t.type === TokenType.Structure &&
                        (t as any).subType === TokenType.Interface &&
                        t.label?.toLowerCase() === ifaceName.toLowerCase()
                    );
                    if (found) {
                        try {
                            declFile = path.basename(decodeURIComponent(uri.replace(/^file:\/\/\//i, '')));
                        } catch {
                            declFile = uri;
                        }
                        break;
                    }
                }
            }

            const lines: string[] = [`**INTERFACE** \`${ifaceName}\``];
            if (declFile) lines.push(declFile);
            const content: MarkupContent = { kind: 'markdown', value: lines.join('\n\n') };
            return { contents: content };
        }
        return null;
    }

    /**
     * #791 — the card for an attribute of a MAP/MODULE prototype: the word sits at the top level
     * of the prototype's attribute list (after its parameter list, never inside it), on the
     * prototype's own line or a line continued from it with `|`. Only attributes that apply to a
     * PROCEDURE qualify, and the card takes the procedure meaning where one is recorded (NAME).
     */
    private handlePrototypeAttribute(
        word: string,
        line: string,
        wordRange: any,
        document: any,
        position: { line: number; character: number },
        tokens: Token[]
    ): Hover | null {
        const attribute = this.attributeService.getAttribute(word);
        if (!attribute?.applicableTo?.includes('PROCEDURE')) return null;

        const at = tokens.findIndex(t => t.line === position.line &&
            position.character >= t.start && position.character <= t.start + t.value.length);
        if (at < 0) return null;

        // Back to the start of the statement, across `|` continuations (comments skipped).
        let start = at;
        for (;;) {
            while (start > 0 && tokens[start - 1].line === tokens[start].line) start--;
            if (!continuesPreviousLine(tokens, start)) break;
            start--;
        }

        // The prototype's name (or PROCEDURE keyword), then a word at paren depth 0 after it.
        const anchor = tokens.slice(start, at).findIndex(t => t.subType === TokenType.MapProcedure);
        if (anchor < 0) return null;
        let depth = 0;
        for (let i = start + anchor + 1; i < at; i++) {
            if (tokens[i].value === '(') depth++;
            else if (tokens[i].value === ')') depth--;
        }
        if (depth !== 0) return null;

        const paramCount = this.countFunctionParameters(line, word, wordRange, document);
        return this.formatter.formatAttribute(word, attribute, paramCount, 'PROCEDURE');
    }

    /**
     * Handle Clarion attributes
     */
    private handleAttribute(
        word: string,
        line: string,
        wordRange: any,
        document: any,
        position: { line: number; character: number },
        documentStructure: { getControlContextAt(line: number, character: number): { structureType: string | null; controlType: string | null; controlToken: Token | null } },
        isInClassBlock: boolean,
        tokens: Token[]
    ): Hover | null {
        if (!this.attributeService.isAttribute(word)) {
            return null;
        }

        // Declaration-label guard (shared with handleBuiltin below — see
        // AttributeContextGuards.ts): a field/variable being DECLARED with a name
        // that happens to match an attribute keyword (e.g. a `Create` field inside
        // a CLASS body) is not an attribute application — inDeclarationContext
        // below only checks "is this line inside a declaration", not "is this word
        // the thing being declared", so it doesn't catch this on its own.
        if (isDeclarationLabel(tokens, position.line, position.character)) {
            return null;
        }

        // Dot-suffix / dot-base guards (shared with AttributeDiagnostics — see
        // AttributeContextGuards.ts): a word that matches an attribute keyword but
        // is actually one end of a dotted member-access chain (e.g. the `Filter`
        // in `USE(Filter.Type)`) is a variable/field reference, not an attribute
        // application — let downstream variable/member-access hover handle it
        // instead of showing the unrelated builtin attribute's doc card.
        if (isDotSuffix(line, wordRange.start.character) || isDotBase(line, wordRange.start.character, word.length)) {
            return null;
        }

        const controlContext = documentStructure.getControlContextAt(position.line, position.character);
        const inDeclarationContext = isInClassBlock || controlContext.structureType !== null || controlContext.controlType !== null;
        if (!inDeclarationContext) {
            return null;
        }

        // Paren-nesting guard (shared with AttributeDiagnostics): a word matching an
        // attribute keyword but sitting inside another attribute's argument list
        // (e.g. a bare `USE(Filter)` with no dotted suffix at all) is the VALUE
        // passed to that attribute, not a second, standalone attribute application.
        if (controlContext.controlToken) {
            const tokenIndex = tokens.findIndex(t =>
                t.line === position.line &&
                position.character >= t.start &&
                position.character <= t.start + t.value.length
            );
            if (tokenIndex >= 0 && isNestedInsideAttributeArgs(tokens, tokenIndex, controlContext.controlToken)) {
                return null;
            }
        }

        logger.info(`Found Clarion attribute: ${word}`);
        const attribute = this.attributeService.getAttribute(word);
        const paramCount = this.countFunctionParameters(line, word, wordRange, document);
        logger.info(`Attribute parameter count: ${paramCount}`);

        return this.formatter.formatAttribute(word, attribute, paramCount, controlContext.controlType);
    }

    /**
     * A control card hovered on the keyword of its own declaration
     * (`TEXT,AT(...),HVSCROLL`) lists that declaration's attributes instead of
     * the generic "Common Attributes". Any other control card is returned as is.
     * Inside a REPORT the report definition decides: a report's TEXT accepts a
     * different set (RESIZE, not the scroll bars), and a STRING with a picture
     * (`STRING(@n9)`) takes the totals a constant one does not (SUM, PAGENO...).
     */
    private withDeclaredAttributes(
        hover: Hover,
        word: string,
        position: { line: number; character: number },
        documentStructure: {
            getLogicalLine?(line: number): LogicalLine | undefined;
            getStructureContextAt?(line: number): { inWindow: boolean; inReport: boolean };
        } | undefined,
        document: { uri: string; getText(): string }
    ): Hover {
        const logical = documentStructure?.getLogicalLine?.(position.line);
        if (!logical) return hover;
        const keywordToken = logical.tokens.find(t =>
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length);
        if (!keywordToken) return hover;
        const keyword = findControlKeyword(logical, keywordToken.line, keywordToken.start);
        if (!keyword) return hover;
        const accepted = controlDefinitionFor(logical, keyword, documentStructure?.getStructureContextAt?.(position.line));
        if (!accepted) return hover;
        const links = this.editLinkContext(document, position, logical);
        const section = formatDeclaredAttributes(accepted, readDeclaredAttributes(logical, keyword), links);
        if (!section) return hover;
        return { contents: { kind: 'markdown', value: this.controlService.getControlDocumentation(word, section) } };
    }

    /**
     * A client that applies attribute edit links gets a declaration card's names as links (#731),
     * except in a generated module: the next generate would undo the edit, as with rename (#549).
     */
    private editLinkContext(
        document: { uri: string; getText(): string },
        position: { line: number; character: number },
        logical: LogicalLine
    ): EditLinkContext | undefined {
        return clientFeatures.attributeEditLinks &&
            !isGeneratedFile(decodeURIComponent(document.uri.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\'))
            ? { lines: document.getText().split(/\r?\n/), anchorLine: position.line, logical }
            : undefined;
    }

    /**
     * The attribute section of a WINDOW / APPLICATION / REPORT header card: the header's own
     * compiler-checked list (#740) formatted as on a control card, links included. Empty when the
     * hovered keyword does not open its declaration or the structure has no list.
     */
    private headerAttributeSection(
        keyword: Token,
        position: { line: number; character: number },
        documentStructure: { getLogicalLine?(line: number): LogicalLine | undefined },
        document: { uri: string; getText(): string } | undefined
    ): string {
        const logical = documentStructure.getLogicalLine?.(keyword.line);
        if (!logical || !document) return '';
        const declaration = findDeclarationKeyword(logical, keyword.line, keyword.start);
        if (!declaration) return '';
        const def = this.controlService.getContainerStructure(declaration.value);
        if (!def?.attributes) return '';
        return formatDeclaredAttributes(def, readDeclaredAttributes(logical, declaration), this.editLinkContext(document, position, logical));
    }

    /**
     * Whether the hovered word sits in executable code where a data type cannot (#752). In a CODE
     * section a data type names a type only as the operand of NEW (`Ref &= NEW(LONG)`, and
     * `NEW LONG`, which builds too); anywhere else there, `Key` or `Memo` is a variable, whatever
     * the data type it is spelled like.
     */
    private isNameInCode(context: HoverContext): boolean {
        const { position, tokens, currentScope, line, wordRange } = context;
        if (/\bNEW\s*\(?\s*$/i.test(line.slice(0, wordRange.start.character))) return false;
        if (currentScope) {
            if (currentScope.executionMarker) return position.line > currentScope.executionMarker.line;
            // a ROUTINE without DATA has no CODE marker: its whole body is code
            return currentScope.subType === TokenType.Routine && position.line > currentScope.line;
        }
        // Outside every procedure: the PROGRAM's own CODE section, which the structure records on
        // no token. The nearest CODE above is the PROGRAM's when no procedure or routine owns it.
        let code: Token | undefined;
        for (const t of tokens) {
            if (t.line >= position.line) break;
            if (t.type === TokenType.ExecutionMarker && t.value.toUpperCase() === 'CODE') code = t;
        }
        return !!code && !tokens.some(t => t.executionMarker === code);
    }

    /**
     * #820 — whether the hovered word is the NAME of a parameter in a prototype's parameter list:
     * `PROCEDURE(STRING pUser, <*STRING Password>, &MyQ Key, LONG Hide=1)`, on the PROCEDURE's
     * line or a `|` continuation of it. The word follows exactly one type word at the start of its
     * parameter (after `(`, `,` or `<`) and ends the parameter (`,` `)` `>` `=`), inside the
     * brackets that follow PROCEDURE/FUNCTION or a MAP prototype's own label (`Name(LONG x)`).
     */
    private namesPrototypeParameter(context: HoverContext): boolean {
        const { position, documentStructure } = context;
        const logical: LogicalLine | undefined = documentStructure.getLogicalLine?.(position.line);
        if (!logical) return false;
        const toks = logical.tokens;
        const i = toks.findIndex(t =>
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length);
        if (i < 2) return false;
        const isWord = (t: Token) => /^[A-Za-z_][\w:]*$/.test(t.value);
        if (!isWord(toks[i])) return false;
        const next = toks[i + 1];
        if (next && ![',', ')', '>', '='].includes(next.value)) return false;
        // the type before it: a word, `*TYPE` or `&TYPE` (one token each), at the parameter's start;
        // an array parameter's `[]` or `[,]` after the type is skipped
        let t = i - 1;
        if (toks[t].value === ']' || toks[t].value === '[]') {
            while (t > 0 && !toks[t].value.startsWith('[')) t--;
            t--;
        }
        if (t < 1) return false;
        const type = toks[t];
        if (!/^[*&]?\s*[A-Za-z_][\w:.]*$/.test(type.value)) return false;
        const opener = toks[t - 1];
        if (!['(', ',', '<'].includes(opener.value)) return false;
        // the bracket that holds the list: PROCEDURE( / FUNCTION( or a MAP prototype's `Label(`
        let depth = 0;
        for (let j = i - 1; j >= 0; j--) {
            const v = toks[j].value;
            if (v === ')') depth++;
            else if (v === '(') {
                if (depth > 0) { depth--; continue; }
                const before = toks[j - 1];
                if (!before) return false;
                if (/^(PROCEDURE|FUNCTION)$/i.test(before.value)) return true;
                return j === 1 && before.start === 0 && before.type === TokenType.Label && context.isInMapBlock;
            }
        }
        return false;
    }

    /**
     * Whether the hovered word opens a parameter of a prototype (#753): inside its brackets, right
     * after `(`, `,`, `*`, `<` or `&` (`PROCEDURE(LONG pX, *STRING pS, <BYTE pB>)`), or opening a
     * `|` continuation line of the list. A data type there is the parameter's type.
     */
    private opensParameter(context: HoverContext): boolean {
        const { line, wordRange, document, position } = context;
        const before = line.slice(0, wordRange.start.character);
        let depth = 0;
        let inString = false;
        for (const ch of before) {
            if (ch === "'") inString = !inString;
            else if (!inString && ch === '(') depth++;
            else if (!inString && ch === ')' && depth > 0) depth--;
        }
        if (depth > 0) return /[(,<*&]\s*$/.test(before);
        // a continuation line: the list opened on a line above that ends in `|`
        if (!/^\s*[<*&]?\s*$/.test(before) || position.line === 0) return false;
        const above = document.getText({ start: { line: position.line - 1, character: 0 }, end: { line: position.line, character: 0 } });
        return /\|\s*(!.*)?\r?\n?$/.test(above);
    }

    /**
     * A FILE declaration hovered on its keyword (#746): `Customer FILE,DRIVER(...)`, or the KEY,
     * INDEX, MEMO or BLOB keyword of a declaration inside it. The card lists that declaration's
     * attributes from its compiler-checked list, as a control card does, links included. The
     * label keeps its own card (the file summary), and the same word anywhere else is not a
     * declaration.
     */
    private handleFileDeclarationKeyword(
        position: { line: number; character: number },
        documentStructure: { getLogicalLine?(line: number): LogicalLine | undefined },
        document: { uri: string; getText(): string }
    ): Hover | null {
        const logical = documentStructure.getLogicalLine?.(position.line);
        if (!logical) return null;
        const hovered = logical.tokens.find(t =>
            t.line === position.line &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length);
        const declaration = hovered && findDeclarationKeyword(logical, hovered.line, hovered.start);
        if (!declaration) return null;
        const keyword = (/^\w+/.exec(declaration.value)?.[0] ?? '').toUpperCase();
        const def = FILE_DECLARATIONS.has(keyword) ? this.controlService.getDeclarationStructure(keyword) : undefined;
        if (!def?.attributes) return null;
        const section = formatDeclaredAttributes(def, readDeclaredAttributes(logical, declaration), this.editLinkContext(document, position, logical));
        const label = logical.tokens[0].value;
        const lines = [`**${label} ${keyword}** — ${def.description}`];
        if (section) lines.push('', section);
        return { contents: { kind: 'markdown', value: lines.join('\n') } };
    }

    /**
     * An attribute on a WINDOW/APPLICATION header (`MyWindow WINDOW('T'),AT(...),HIDE`), or on a
     * FILE, KEY, INDEX, MEMO or BLOB declaration (#746): its attribute card, plus a warning when
     * the declaration does not accept it.
     */
    private handleHeaderAttribute(
        word: string,
        position: { line: number; character: number },
        documentStructure: { getLogicalLine?(line: number): LogicalLine | undefined } | undefined
    ): Hover | null {
        const logical = documentStructure?.getLogicalLine?.(position.line);
        if (!logical) return null;
        const first = logical.tokens.find(t => t.type !== TokenType.Label);
        const keyword = first && findDeclarationKeyword(logical, first.line, first.start);
        if (!keyword) return null;
        const keywordName = /^\w+/.exec(keyword.value)?.[0] ?? keyword.value;
        const def = this.controlService.getDeclarationStructure(keywordName);
        const declared = readDeclaredAttributes(logical, keyword);
        const hit = declared.find(d =>
            d.name === word.toUpperCase() &&
            d.token.line === position.line &&
            position.character >= d.token.start &&
            position.character <= d.token.start + d.token.value.length);
        if (!hit) return null;

        const attribute = this.attributeService.getAttribute(hit.name);
        // #843: a CLASS, a QUEUE or a variable of a data type has no list of its own to check
        // against, so its attributes take the catalogue's card as they are.
        if (!def?.attributes) {
            return attribute ? this.formatter.formatAttribute(hit.name, attribute, null, keywordName.toUpperCase()) : null;
        }
        let value = '';
        if (attribute) {
            const card = this.formatter.formatAttribute(hit.name, attribute, null, def.name ?? keyword.value).contents as MarkupContent;
            value = card.value;
        }
        const problems = findAttributeProblems(def, declared).filter(p => p.attribute === hit);
        for (const problem of problems) {
            value = `${problem.alternative ? 'ℹ' : '⚠'} ${problem.message}\n\n` + value;
        }
        return value ? { contents: { kind: 'markdown', value: value.trimEnd() } } : null;
    }

    /**
     * Handle PROP: runtime property equates (e.g. PROP:Enabled, PROP:Handle)
     */
    private handlePropEquate(word: string, line: string, wordStart: number, tokens: Token[]): Hover | null {
        const entry = this.propertyService.getPropEntry(word);
        if (!entry) return null;
        logger.info(`Found PROP: equate: ${word}`);
        const target = entry.targets ? this.propTarget(line, wordStart, tokens) : undefined;
        return this.formatter.formatPropEquate(entry, target);
    }

    /**
     * #823: what `target{PROP:x}` is applied to, for a property with a meaning per target.
     * `?Name` (optionally `window $ ?Name`) is a control; a label declared as a FILE in this
     * document is a FILE. Anything else - a variable holding a field equate, a FILE declared
     * elsewhere, an expression - is not known, and the card shows every meaning.
     */
    private propTarget(line: string, wordStart: number, tokens: Token[]): PropTarget | undefined {
        const brace = line.lastIndexOf('{', wordStart);
        if (brace < 0 || line.slice(brace + 1, wordStart).trim() !== '') return undefined;
        const before = /(\?)?([A-Za-z_][A-Za-z0-9_:]*)\s*$/.exec(line.slice(0, brace));
        if (!before) return undefined;
        if (before[1]) return 'control';
        const name = before[2].toUpperCase();
        const label = tokens.find(t => t.type === TokenType.Label && t.label?.toUpperCase() === name && t.structureType !== undefined);
        return label?.structureType?.toUpperCase() === 'FILE' ? 'file' : undefined;
    }

    /**
     * Handle EVENT: equates (e.g. EVENT:Accepted, EVENT:CloseWindow)
     */
    private handleEventEquate(word: string): Hover | null {
        const entry = this.eventService.getEventEntry(word);
        if (!entry) return null;
        logger.info(`Found EVENT: equate: ${word}`);
        return this.formatter.formatEventEquate(entry);
    }

    /**
     * Handle compiler directives (EQUATE, INCLUDE, COMPILE, OMIT, ASSERT, etc.)
     */
    private handleDirective(word: string): Hover | null {
        const entry = this.directiveService.getDirective(word);
        if (!entry) return null;
        logger.info(`Found compiler directive: ${word}`);
        return this.formatter.formatDirective(entry);
    }

    /**
     * Handle language keywords (IF, CASE, PROCEDURE, SELF, NEW, etc.).
     */
    private handleKeyword(word: string, tokens: Token[], position: { line: number; character: number }): Hover | null {
        if (HANDLED_BY_SPECIAL_KEYWORDS.has(word.toUpperCase())) return null;
        // A declaration label is the name being declared, not the keyword it is spelled
        // like: CODE, MAP, SELF and PARENT may label data (`Code  STRING(128)`). Same guard
        // as handleAttribute/handleBuiltin; variable resolution gives the label its card.
        // A reserved word is never a label: at column 0 it starts a statement (`RETURN`,
        // `IF X = 1`) and keeps its card. A bare column-0 CODE is an ExecutionMarker token.
        if (!RESERVED_WORDS.has(word.toUpperCase()) &&
            isDeclarationLabel(tokens, position.line, position.character)) return null;
        const entry = this.keywordService.getKeyword(word);
        if (!entry) return null;
        logger.info(`Found language keyword: ${word}`);
        return this.formatter.formatKeyword(entry);
    }

    /**
     * #963 — the card of a built-in written bare that cannot be called bare (NULL in
     * `a &= NULL`): the last resort of hover, once nothing the program declares answers.
     */
    builtinConstantHover(word: string, document: TextDocument, lineNo: number, wordStart: number): Hover | null {
        if (!this.builtinService.isBuiltin(word) || HANDLED_BY_SPECIAL_KEYWORDS.has(word.toUpperCase())) return null;
        if (this.builtinService.canCallWithoutArguments(word)) return null;
        const lines = documentLines(document);
        const line = lines(lineNo) ?? '';
        if (isMemberStart(lines, lineNo, wordStart) || isDotBase(line, wordStart, word.length)) return null;
        if (isWrittenAsCall(line, wordStart, word)) return null;
        const doc = this.builtinService.getSignatures(word)[0]?.documentation;
        const description = typeof doc === 'string' ? doc : (doc?.value ?? '');
        return this.formatter.formatKeyword({
            name: word.toUpperCase(),
            category: 'Built-in constant',
            description,
            syntax: word.toUpperCase()
        });
    }

    /**
     * #967 — whether the call of `word` at the cursor means the built-in by its argument count:
     * the built-in takes that many arguments and no prototype of the program's procedure does.
     * Only a built-in name written as a call that the built-in can take is looked up further.
     */
    private async builtinByArgumentCount(word: string, line: string, wordRange: any, document: TextDocument): Promise<boolean> {
        return this.procedureResolver.userPrototypes.builtinByArgumentCount(word, line, wordRange.start.character, document);
    }

    /**
     * Handle built-in functions
     */
    private async handleBuiltin(
        word: string,
        line: string,
        wordRange: any,
        document: any,
        position: any,
        tokens: Token[],
        documentStructure: { getControlContextAt(line: number, character: number): { controlToken: Token | null } },
        /** #967 — the argument count already chose the built-in over a procedure of the program. */
        builtinChosen = false
    ): Promise<Hover | null> {
        if (!this.builtinService.isBuiltin(word)) {
            return null;
        }

        if (HANDLED_BY_SPECIAL_KEYWORDS.has(word.toUpperCase())) return null;

        // Declaration-label guard (shared with handleAttribute above — see
        // AttributeContextGuards.ts): a variable being DECLARED with a name that
        // happens to match a builtin function (e.g. `Name LONG`, `Clip STRING(10)`)
        // is not a call to that builtin. Without this, the "not an actual call"
        // fallback below had no context check at all and showed the builtin's
        // bare-constant card for the declaration itself.
        if (isDeclarationLabel(tokens, position.line, position.character)) {
            return null;
        }

        // Check if it's preceded by a dot (would be a class method call)
        const textBeforeWord = document.getText({
            start: { line: position.line, character: 0 },
            end: { line: position.line, character: wordRange.start.character }
        });

        if (textBeforeWord.trimEnd().endsWith('.')) {
            logger.info(`Word ${word} is preceded by dot - treating as class method, not built-in`);
            return null;
        }

        // Dot-base guard (shared with AttributeDiagnostics/handleAttribute — see
        // AttributeContextGuards.ts): a word matching a builtin function name but
        // immediately followed by '.' is the BASE of a dotted member-access chain
        // (e.g. the `Name` in `Name.First`), not a call to the builtin.
        if (isDotBase(line, wordRange.start.character, word.length)) {
            logger.info(`Word ${word} is the base of a dotted reference - treating as a variable, not built-in`);
            return null;
        }

        // Paren-nesting guard (shared with AttributeDiagnostics/handleAttribute):
        // a word matching a builtin function name (e.g. NAME, which is both the
        // NAME attribute AND the NAME(file) builtin) but sitting inside another
        // attribute's argument list on a control declaration (e.g. `USE(Name)`
        // with no dotted suffix at all) is the VALUE passed to that attribute,
        // not a call to the builtin.
        const controlContext = documentStructure.getControlContextAt(position.line, position.character);
        if (controlContext.controlToken) {
            const tokenIndex = tokens.findIndex(t =>
                t.line === position.line &&
                position.character >= t.start &&
                position.character <= t.start + t.value.length
            );
            if (tokenIndex >= 0 && isNestedInsideAttributeArgs(tokens, tokenIndex, controlContext.controlToken)) {
                logger.info(`Word ${word} is nested inside another attribute's argument list - treating as a variable, not built-in`);
                return null;
            }
        }

        // #963 — a procedure of this name in the MEMBER parent's MAP is what the program calls.
        if (!builtinChosen && await this.procedureResolver.memberParentMapDeclares(word, document, line)) {
            return null;
        }

        const signatures = this.builtinService.getSignatures(word);

        // Some built-ins (NULL is the prototypical case) are legitimately BOTH a function
        // call (NULL(field) -> LONG) and a bare constant/keyword (a &= NULL, IF a &= NULL).
        // Showing the function-call signature card for the bare usage is misleading — only
        // render it when the word is actually immediately followed by '(' (skipping
        // whitespace); otherwise fall back to a plain constant-style card using the same
        // description text (clarion-builtins.json descriptions already cover both meanings).
        const isActualCall = /^\s*\(/.test(line.slice(wordRange.end.character));
        // #784 — Clarion calls a built-in that needs no arguments without parentheses (YIELD,
        // COMMIT, TODAY, ERRORCODE): bare, it is that call, not a constant, and gets its own card.
        const callableBare = this.builtinService.canCallWithoutArguments(word);
        const kind = callableBare && !this.builtinService.returnsValue(word) ? 'statement' as const : 'function' as const;
        if (!isActualCall && callableBare) {
            // #974 — only as the whole statement (`YIELD`) or a call continued past a line break.
            // As a value (`X = Today`, `IF ERRORCODE THEN`) the name is an ordinary one: the
            // variable tiers answer, and nothing does when the program declares none.
            if (!isBuiltinCallOrStatementAt(documentLines(document), position.line, wordRange.start.character, word)) return null;
            return this.formatter.formatBuiltin(word, signatures, 0, undefined, undefined, kind);
        }
        if (!isActualCall) {
            // #963 — not a call, and the built-in cannot be called bare: a variable or field
            // the program declares under this name is what is meant, so the variable tiers
            // answer first. builtinConstantHover gives NULL its card if nothing declares it.
            return null;
        }

        logger.info(`Found built-in function: ${word}`);
        const paramCount = this.countFunctionParameters(line, word, wordRange, document);
        logger.info(`Parameter count in call: ${paramCount}`);

        // #272 — resolve WHICH overload applies from the call-site argument types, converging
        // on the same classifier/resolver stack signature help uses. Only overrides the legacy
        // narrowing when the arguments actually carry a resolvable type.
        const resolvedIndices = await this.resolveBuiltinOverloadIndices(word, signatures, document, position, tokens);
        if (resolvedIndices) {
            return this.formatter.formatBuiltin(word, signatures, paramCount, undefined, resolvedIndices, kind);
        }

        // Legacy fallback: narrow by first argument's structureType (e.g. OPEN(Names) → 'FILE').
        const firstArgType = this.resolveFirstArgStructureType(line, word, tokens);
        return this.formatter.formatBuiltin(word, signatures, paramCount, firstArgType ?? undefined, undefined, kind);
    }

    /**
     * #272 — classify the built-in call's arguments and resolve which overload(s) apply,
     * reusing the shared `CallSiteArgumentClassifier` → `ArgumentTypeResolver` →
     * `MethodOverloadResolver` stack that signature help / go-to-definition use. Returns:
     *   - `[uniqueIndex]` when the argument types pick one overload;
     *   - the compatible-family indices when they narrow but don't uniquely disambiguate;
     *   - `null` when there is nothing to resolve (too few typed overloads, no argument
     *     list, no resolvable argument type, or no narrowing) — caller keeps legacy behaviour.
     */
    private async resolveBuiltinOverloadIndices(
        word: string,
        signatures: any[],
        document: any,
        position: { line: number; character: number },
        tokens: Token[]
    ): Promise<number[] | null> {
        // Need at least two parameter-bearing overloads to disambiguate.
        const typedOverloadCount = signatures.filter(s => (s.parameters?.length ?? 0) > 0).length;
        if (typedOverloadCount < 2) return null;

        // Locate the call's name token under the cursor.
        const callNameIdx = tokens.findIndex(t =>
            t.line === position.line &&
            t.value.toUpperCase() === word.toUpperCase() &&
            position.character >= t.start &&
            position.character <= t.start + t.value.length
        );
        if (callNameIdx < 0) return null;

        const args = this.argClassifier.classifyArguments(tokens, callNameIdx);
        if (!args || args.length === 0) return null; // no argument list → nothing to resolve

        // Fill in types that need real resolution (dotted members, references, typed locals).
        await this.argTypeResolver.enrichArgs(args, tokens, document, position);

        // Only override the legacy path when at least one argument carries a resolvable type
        // (literal, EQUATE, implicit var, or a resolved variable/structure kind); otherwise a
        // conservative match-all would add nothing over the existing behaviour.
        const hasTypedArg = args.some(a => a.inferredType !== undefined || a.structureKind !== undefined);
        if (!hasTypedArg) return null;

        // Reshape built-in signatures into PROCEDURE(...) form so the shared resolver's type
        // extraction (which expects PROCEDURE/FUNCTION) accepts them (mirrors SignatureHelpProvider).
        const procShaped = signatures.map(s =>
            `PROCEDURE(${(s.parameters ?? []).map((p: any) => (typeof p.label === 'string' ? p.label : '')).join(', ')})`
        );

        // Unique, most-specific pick first.
        const unique = this.overloadResolver.findOverloadByArgClassifications(args, procShaped);
        if (!unique.matchedAll && unique.matchedIndex >= 0) {
            return [unique.matchedIndex];
        }

        // Otherwise narrow to the arg-type-compatible family (still hides unrelated kinds).
        const compatible = this.overloadResolver.filterOverloadsByArgClassifications(args, procShaped);
        if (compatible.length > 0 && compatible.length < signatures.length) {
            return compatible;
        }

        return null; // couldn't narrow — fall back to legacy behaviour
    }

    /**
     * Extracts the first argument name from a builtin call on the given line,
     * then looks it up in tokens to find its structureType (e.g. 'FILE', 'VIEW').
     * Returns null if the type cannot be determined.
     */
    private resolveFirstArgStructureType(line: string, word: string, tokens: Token[]): string | null {
        const callMatch = line.match(new RegExp(`\\b${word}\\s*\\(\\s*([A-Za-z_][A-Za-z0-9_:]*)`, 'i'));
        if (!callMatch) return null;
        const firstArgName = callMatch[1].toUpperCase();

        const labelToken = tokens.find(t =>
            t.type === TokenType.Label &&
            t.label?.toUpperCase() === firstArgName &&
            t.structureType !== undefined
        );
        return labelToken?.structureType ?? null;
    }

    /**
     * Count parameters in a function/attribute call
     * Returns null if unable to parse, 0 if empty parentheses
     */
    private countFunctionParameters(line: string, word: string, wordRange: any, document: any): number | null {
        // Check if there's an opening paren after the word
        const textAfterWord = document.getText({
            start: { line: wordRange.start.line, character: wordRange.end.character },
            end: { line: wordRange.start.line, character: Math.min(wordRange.end.character + 10, line.length) }
        }).trimStart();

        if (textAfterWord.startsWith('(')) {
            // There's a paren, count the actual parameters
            return this.countParametersInCall(line, word);
        } else {
            // No paren after word - assume no parameters
            return 0;
        }
    }

    /**
     * Counts parameters in a function/procedure call
     * Returns null if empty, number of parameters otherwise
     */
    private countParametersInCall(line: string, procedureName: string): number | null {
        const callMatch = line.match(new RegExp(`${procedureName}\\s*\\(([^)]*)\\)`, 'i'));
        if (!callMatch) return null;

        const params = callMatch[1].trim();
        if (params === '') return null;

        // Simple comma count (doesn't handle nested parentheses perfectly, but works for most cases)
        const paramCount = params.split(',').length;
        const isEmpty = params.trim() === '';

        return isEmpty ? null : paramCount;
    }
}
