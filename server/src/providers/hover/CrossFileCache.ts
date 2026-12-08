import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token } from '../../ClarionTokenizer';
import { TokenCache } from '../../TokenCache';
import * as fs from 'fs';
import * as path from 'path';
import LoggerManager from '../../logger';
import { pathToCanonicalUri } from '../../utils/UriUtils';
import { readSourceTextAsync } from '../../utils/SourceText'; // #879

const logger = LoggerManager.getLogger("CrossFileCache");
logger.setLevel("error");

export interface CachedDocument {
    document: TextDocument;
    lastModified: number;
}

/**
 * Caches cross-file reads to reduce redundant file I/O operations.
 * Tracks file modification times to invalidate stale cache entries.
 *
 * #937: what is kept is the document (the file's text), not its tokens. The document is a
 * closed-file document, so its tokens are asked of the token cache on every hit: a stat and a
 * map lookup while the closed-file cache holds the file, a tokenize when it has let it go.
 * Tokens kept here would outlive that cache's bound, and would not be the array a lookup
 * handed the same document is answered with.
 */
export class CrossFileCache {
    private documentCache: Map<string, CachedDocument> = new Map();
    private tokenCache: TokenCache;
    
    constructor(tokenCache: TokenCache) {
        this.tokenCache = tokenCache;
    }

    /**
     * #420: is `filePath` already cached AND still fresh (mtime unchanged)? A cheap
     * `stat` — never reads or tokenizes. Lets a caller decide whether a text-level
     * pre-check is worth doing before paying for a full load.
     */
    hasFresh(filePath: string): boolean {
        const normalizedPath = path.normalize(filePath);
        const cached = this.documentCache.get(normalizedPath);
        if (!cached) return false;
        try {
            return fs.statSync(normalizedPath).mtimeMs === cached.lastModified;
        } catch {
            return false;
        }
    }
    
    /**
     * Get or load a document from the cache.
     * Checks file modification time and invalidates stale entries.
     */
    async getOrLoadDocument(filePath: string): Promise<{ document: TextDocument; tokens: Token[] } | null> {
        const normalizedPath = path.normalize(filePath);

        // #715 — a file the token cache holds (an open buffer, edited or not) is answered
        // from it, as moduleSourceDocument does since #711. Read from disk instead, an
        // edited module's saved text was tokenized under its own uri and replaced the
        // buffer's tokens, so the next request re-tokenized the buffer in full: a hover on
        // a procedure call took 2-5 s after each edit of a 60k-line module.
        const uri = pathToCanonicalUri(normalizedPath);
        const liveText = this.tokenCache.getDocumentText(uri);
        const liveTokens = liveText !== null ? this.tokenCache.getTokensByUri(uri) : null;
        if (liveText !== null && liveTokens) {
            return { document: TextDocument.create(uri, 'clarion', 1, liveText), tokens: liveTokens };
        }

        // Check if file exists
        if (!fs.existsSync(normalizedPath)) {
            logger.warn(`File not found: ${normalizedPath}`);
            return null;
        }
        
        try {
            const stats = fs.statSync(normalizedPath);
            const currentMtime = stats.mtimeMs;
            
            // Check cache
            const cached = this.documentCache.get(normalizedPath);
            if (cached && cached.lastModified === currentMtime) {
                logger.info(`✅ Cache HIT for: ${path.basename(normalizedPath)} (${this.documentCache.size} entries cached)`);
                return {
                    document: cached.document,
                    tokens: this.tokenCache.getTokens(cached.document)
                };
            }
            
            // Cache miss or stale - read file
            logger.info(`❌ Cache MISS for: ${path.basename(normalizedPath)} (reading from disk)`);
            // #937: a provider made for one request starts with none of these; the text the
            // closed-file cache holds serves it without a read.
            const documentUri = `file:///${normalizedPath.replace(/\\/g, '/')}`;
            const document = this.tokenCache.closedFileDocumentFor(documentUri)
                ?? this.tokenCache.closedFileDocument(documentUri, await readSourceTextAsync(normalizedPath));
            const tokens = this.tokenCache.getTokens(document);

            // Store in cache
            this.documentCache.set(normalizedPath, {
                document,
                lastModified: currentMtime
            });
            logger.info(`📦 Cached document: ${path.basename(normalizedPath)} (cache size: ${this.documentCache.size})`);
            
            return { document, tokens };
        } catch (error) {
            logger.error(`Error loading document: ${normalizedPath}`, error);
            return null;
        }
    }
    
    /**
     * Invalidate a specific file from the cache
     */
    invalidate(filePath: string): void {
        const normalizedPath = path.normalize(filePath);
        const existed = this.documentCache.delete(normalizedPath);
        if (existed) {
            logger.info(`🗑️ Invalidated cache for: ${path.basename(normalizedPath)} (cache size: ${this.documentCache.size})`);
        }
    }
    
    /**
     * Clear the entire cache
     */
    clear(): void {
        this.documentCache.clear();
        logger.debug('Cache cleared');
    }
    
    /**
     * Get cache statistics
     */
    getStats(): { size: number; entries: string[] } {
        return {
            size: this.documentCache.size,
            entries: Array.from(this.documentCache.keys())
        };
    }
}
