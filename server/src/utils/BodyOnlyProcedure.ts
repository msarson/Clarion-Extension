/**
 * #929 — a procedure whose only declaration is its body.
 *
 * When no MAP prototype is found for a call, Go to Definition still answers: its last tiers
 * (SymbolFinderService.findSymbol) reach a body in this file, or one the procedure index
 * knows. Hover and Go to Implementation resolve a call through the MAP prototype and had
 * nothing to start from, so the card was empty and Ctrl+F12 went nowhere.
 *
 * This takes Go to Definition's own answer, so the three agree by construction (a prototype
 * in the MEMBER parent's MAP, a parameter, a local or module data of the name still wins, in
 * Go to Definition's order), and answers only when that answer is a body: a procedure line
 * with its CODE.
 */
import * as fs from 'fs';
import { CancellationToken, Location, Position } from 'vscode-languageserver-protocol';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token, TokenType } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { DefinitionProvider } from '../providers/DefinitionProvider';
import { StructureDeclarationIndexer } from './StructureDeclarationIndexer';
import { readSourceText } from './SourceText';

/** The body token of the procedure named `nameLower`: a column-0 procedure line that has its CODE. */
function bodyToken(tokens: Token[], nameLower: string, line?: number): Token | undefined {
    return tokens.find(t =>
        t.subType === TokenType.GlobalProcedure &&
        t.label?.toLowerCase() === nameLower &&
        t.executionMarker !== undefined &&
        (line === undefined || t.line === line));
}

function tokensOf(uri: string, document: TextDocument): Token[] | null {
    const cache = TokenCache.getInstance();
    if (uri.toLowerCase() === document.uri.toLowerCase()) return cache.getTokens(document);
    const cached = cache.getTokensByUriCaseInsensitive(uri);
    if (cached) return cached;
    try {
        const filePath = decodeURIComponent(uri.replace(/^file:\/\/\/?/i, '')).replace(/\//g, '\\');
        if (!fs.existsSync(filePath)) return null;
        return cache.getTokens(TextDocument.create(uri, 'clarion', 1, readSourceText(filePath)));
    } catch {
        return null;
    }
}

/**
 * The body Go to Definition opens for `word` at `position`, when that is where it goes; null
 * when the word resolves to anything else, or to nothing.
 *
 * Go to Definition's cross-file tiers are not cheap, so it is asked only when a body of the
 * name is in this file or the procedure index holds the name: an unresolved call that is a
 * built-in, a method or a typing error costs one map lookup.
 */
export async function findBodyOnlyProcedure(
    word: string,
    document: TextDocument,
    position: Position,
    token?: CancellationToken
): Promise<Location | null> {
    if (!word || word.includes('.')) return null;
    const nameLower = word.toLowerCase();
    const ownTokens = TokenCache.getInstance().getTokens(document);
    if (!bodyToken(ownTokens, nameLower) &&
        StructureDeclarationIndexer.getInstance().findProcedure(word).length === 0) {
        return null;
    }

    if (token?.isCancellationRequested) return null;
    const definition = await new DefinitionProvider().provideDefinition(document, position, token);
    if (token?.isCancellationRequested) return null;
    const first = (Array.isArray(definition) ? definition[0] : definition) as any;
    const uri: string | undefined = first?.uri ?? first?.targetUri;
    const range = first?.range ?? first?.targetSelectionRange ?? first?.targetRange;
    if (!uri || !range) return null;

    const tokens = tokensOf(uri, document);
    const body = tokens && bodyToken(tokens, nameLower, range.start.line);
    if (!body) return null;
    return Location.create(uri, {
        start: { line: body.line, character: 0 },
        end: { line: body.line, character: word.length }
    });
}
