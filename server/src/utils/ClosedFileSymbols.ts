import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token } from '../ClarionTokenizer';
import { TokenCache } from '../TokenCache';
import { ClarionDocumentSymbol, ClarionDocumentSymbolProvider } from '../providers/ClarionDocumentSymbolProvider';
import { readSourceText } from './SourceText';

/**
 * The outline of a file the editor does not have open, for the request that asks for a
 * file's symbols by uri (the solution tree). `foundPath` is where the file was found;
 * `askedUri` is what the request named, and what the provider is told the symbols are of.
 * Throws as the read does when the file cannot be read.
 */
export function documentSymbolsOfClosedFile(
    askedUri: string,
    foundPath: string,
    provider: ClarionDocumentSymbolProvider,
    tokenCache: TokenCache = TokenCache.getInstance(),
): ClarionDocumentSymbol[] {
    const document = TextDocument.create(askedUri, 'clarion', 1, readSourceText(foundPath));
    let tokens: Token[] = [];
    // A project or other XML file is not tokenized.
    if (!/\.(xml|cwproj)$/i.test(askedUri)) {
        try { tokens = tokenCache.getTokens(document); } catch { tokens = []; }
    }
    return provider.provideDocumentSymbols(tokens, askedUri, document);
}
