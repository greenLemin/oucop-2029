import type { CitationTab } from "./citation-navigation";

export const DEFAULT_PDF_DOCUMENT_CACHE_LIMIT = 4;
export const DEFAULT_PAGE_TEXT_CACHE_LIMIT = 50;

export type DisposablePdfDocument = {
  cleanup: () => Promise<void> | void;
  destroy?: () => Promise<void> | void;
  loadingTask?: { destroy: () => Promise<void> | void };
};

function normalizeMaxEntries(maxEntries: number, fallback: number): number {
  if (!Number.isFinite(maxEntries) || maxEntries < 1) return fallback;
  return Math.floor(maxEntries);
}

/**
 * Generic bounded LRU cache backed by JavaScript Map insertion order.
 */
export class LruCache<K, V> {
  private readonly maxEntries: number;
  private readonly entries = new Map<K, V>();

  constructor(maxEntries: number) {
    this.maxEntries = normalizeMaxEntries(maxEntries, 1);
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: K): boolean {
    return this.entries.has(key);
  }

  /**
   * Read-only lookup that does not mutate LRU recency (safe during render).
   */
  peek(key: K): V | undefined {
    return this.entries.get(key);
  }

  /**
   * Lookup that promotes the entry to most-recently-used.
   */
  get(key: K): V | undefined {
    if (!this.entries.has(key)) return undefined;
    const value = this.entries.get(key) as V;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

function disposePdfDocument(doc: DisposablePdfDocument): void {
  try {
    void Promise.resolve(doc.cleanup()).catch(() => {});
  } catch {
    // Ignore synchronous cleanup failures
  }
  try {
    if (typeof doc.destroy === "function") {
      void Promise.resolve(doc.destroy()).catch(() => {});
    } else if (doc.loadingTask && typeof doc.loadingTask.destroy === "function") {
      void Promise.resolve(doc.loadingTask.destroy()).catch(() => {});
    }
  } catch {
    // Ignore synchronous destroy failures
  }
}

/**
 * Bounded LRU cache for parsed `PDFDocumentProxy` instances keyed by URL.
 * Supports reference-counted active-document pinning so the currently active
 * document is never evicted while displayed, and calls both `cleanup()` and
 * `destroy()` when an inactive entry is evicted.
 */
export class PdfDocumentCache<T extends DisposablePdfDocument> {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, T>();
  private readonly activePins = new Map<string, number>();

  constructor(maxEntries = DEFAULT_PDF_DOCUMENT_CACHE_LIMIT) {
    this.maxEntries = normalizeMaxEntries(maxEntries, DEFAULT_PDF_DOCUMENT_CACHE_LIMIT);
  }

  get size(): number {
    return this.entries.size;
  }

  has(url: string): boolean {
    return this.entries.has(url);
  }

  isPinned(url: string): boolean {
    return (this.activePins.get(url) ?? 0) > 0;
  }

  pin(url: string): void {
    this.activePins.set(url, (this.activePins.get(url) ?? 0) + 1);
  }

  unpin(url: string): void {
    const next = (this.activePins.get(url) ?? 0) - 1;
    if (next > 0) {
      this.activePins.set(url, next);
    } else {
      this.activePins.delete(url);
    }
    this.evictIfNeeded();
  }

  /**
   * Read-only lookup that does not mutate LRU recency (safe during render).
   */
  peek(url: string): T | undefined {
    return this.entries.get(url);
  }

  /**
   * Lookup that promotes the document to most-recently-used.
   */
  get(url: string): T | undefined {
    const existing = this.entries.get(url);
    if (!existing) return undefined;
    this.entries.delete(url);
    this.entries.set(url, existing);
    return existing;
  }

  set(url: string, doc: T): void {
    const existing = this.entries.get(url);
    if (existing) {
      this.entries.delete(url);
      if (existing !== doc) {
        disposePdfDocument(existing);
      }
    }
    this.entries.set(url, doc);
    this.evictIfNeeded();
  }

  clear(force = false): void {
    for (const [url, doc] of Array.from(this.entries.entries())) {
      if (!force && this.isPinned(url)) continue;
      this.entries.delete(url);
      disposePdfDocument(doc);
    }
    if (force) {
      this.activePins.clear();
    }
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries) {
      let evictedKey: string | null = null;
      for (const candidateKey of this.entries.keys()) {
        if (!this.isPinned(candidateKey)) {
          evictedKey = candidateKey;
          break;
        }
      }
      if (evictedKey === null) {
        // All cached entries are currently pinned; defer eviction until unpin().
        return;
      }
      const evictedDoc = this.entries.get(evictedKey);
      this.entries.delete(evictedKey);
      if (evictedDoc) {
        disposePdfDocument(evictedDoc);
      }
    }
  }
}

/**
 * Returns true only when `CitationDrawer` should issue a network request to
 * `/api/finals/<course>?view=page`.
 */
export function shouldFetchPageText(
  hasActiveCitation: boolean,
  tab: CitationTab,
  hasCachedEntry: boolean,
): boolean {
  return hasActiveCitation && tab === "text" && !hasCachedEntry;
}
