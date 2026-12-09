import { TextDocument } from 'vscode-languageserver-textdocument';
import { TokenCache } from '../TokenCache';
import { ClarionDocumentSymbol, ClarionDocumentSymbolProvider } from '../providers/ClarionDocumentSymbolProvider';
import { readSourceText } from './SourceText';
import { pathToCanonicalUri } from './UriUtils';

/**
 * The outline of a file the editor does not have open, for the request that asks for a
 * file's symbols by uri (the solution tree). `foundPath` is where the file was found;
 * `askedUri` is what the request named, and what the provider is told the symbols are of.
 *
 * #941: the file is read through the closed-file cache of the path it was found at, which is
 * bounded and checks the file's date, and it is not registered in the open-document map. A
 * file the map does hold (open under another spelling of the uri) is answered as the editor
 * holds it. Empty when the file cannot be read; throws as the read does for a project file.
 */
export function documentSymbolsOfClosedFile(
    askedUri: string,
    foundPath: string,
    provider: ClarionDocumentSymbolProvider,
    tokenCache: TokenCache = TokenCache.getInstance(),
): ClarionDocumentSymbol[] {
    // A project or other XML file is not tokenized.
    if (TokenCache.isUntokenized(askedUri)) {
        return provider.provideDocumentSymbols([], askedUri, TextDocument.create(askedUri, 'clarion', 1, readSourceText(foundPath)));
    }
    const document = tokenCache.closedFileDocumentFor(pathToCanonicalUri(foundPath));
    if (!document) return [];
    return provider.provideDocumentSymbols(tokenCache.getTokens(document), askedUri, document);
}
