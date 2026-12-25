import {admitProviderCall,releaseProviderCall,type AdmissionInput} from "./ai-admission";
import {settleCleanup} from "../worker-context";
import { database } from "@/db";

import { z } from "zod";
import { loadCourseExam } from "./catalog";
import { config, bucket, FinalsError } from "./db";
import { trackedFetch } from "../subrequest-budget";
import { askTerms, ftsTerms, tokens, excerpt, overlappingPassages } from "./evidence";
import { ftsQuery } from "../fts-query";
import { DEFAULT_SEARCH_PURPOSES, selectedSearchPurposes } from "./search-purposes";
import { availableFiles } from "./files";
import { examDocumentId, isMockVersion, practiceVersionIn } from "./premade";
import { finalTeachingPage } from "./final-scope";
import { canonicalQuote, normalizedQuote, quoteMatchesSource } from "./source-quote";
import type { Evidence } from "./evidence";
import type { CourseData, Question, Source } from "./types";

type CorpusScope = { user?:string; clientIp?:string; anonymous?:boolean; course: string; data: CourseData; customOnly?: boolean };
type PracticeReference = { version: string; question?: string; wantsKey?: boolean };
type RetrievalOptions = {
  survey?: boolean;
  purpose?: "tutor" | "generation" | "materials" | "hint" | "teaching" | "course-ask" | "owner-ask";
  practiceReference?: PracticeReference;
  anchorSources?: Source[];
  maxExcerptChars?: number;
  signal?: AbortSignal;
  materialsGroup?: string;
  documentIds?: string[];
};
const model = config.FINALS_EMBEDDING_MODEL?.trim() || "Qwen3 VL Embedding 8B";
const embeddingEndpoint = config.FINALS_EMBEDDING_ENDPOINT?.trim() || config.OU_LITELLM_BASE_URL?.replace(/\/$/,"") + "/embeddings";
const requestedDimensions = Math.max(128, Math.min(1_024,
  Number.parseInt(config.FINALS_EMBEDDING_DIMENSIONS ?? "512", 10) || 512));
const maxCorpusBytes = 9_000_000;
const purposes = ["teaching", "reference", "formula", "practice", "key", "noncontent"] as const;
const pageSchema = z.object({
  documentId: z.string(), page: z.number().int().positive(), text: z.string().max(80_000), purpose: z.enum(purposes),
});
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const schema = z.object({
  course: z.string(),
  documents: z.array(z.object({ id: z.string(), sha256: z.string(), pages: z.number().int() })),
  pages: z.array(pageSchema),
  manifest: z.string().regex(SHA256_PATTERN).optional(),
});
type Corpus = z.infer<typeof schema>;
type SearchPage = Corpus["pages"][number] & { terms: Uint32Array; headLower: string };
type Index = {
  revision: string;
  manifest?: string;
  documents: number;
  pages: SearchPage[];
  termIds: Map<string, number>;
  frequencies: Uint32Array;
  estimatedBytes: number;
};
const maxCacheEntries = 6;
const maxCacheBytes = 64 * 1024 * 1024;
const cacheTtlMs = 30_000;
const cache = new Map<string, { index: Index; until: number }>();
let cacheBytes = 0;
let queryEmbeddingCooldownUntil = 0;

function snapshotKey(course: string, revision: string) {
  return `finals/${course}/corpus-${revision}.json`;
}

function snapshotPayload(corpus: Corpus): string {
  const ordered = {
    course: corpus.course,
    ...(corpus.manifest !== undefined ? { manifest: corpus.manifest } : {}),
    documents: corpus.documents,
    pages: corpus.pages,
  };
  return JSON.stringify(ordered);
}

function pageHasTermId(terms: Uint32Array, target: number) {
  let lo = 0;
  let hi = terms.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = terms[mid];
    if (value === target) return true;
    if (value < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function termFrequency(index: Index, term: string) {
  const id = index.termIds.get(term);
  return id === undefined ? 0 : index.frequencies[id];
}

function evictCacheKey(key: string) {
  const entry = cache.get(key);
  if (!entry) return;
  cache.delete(key);
  cacheBytes = Math.max(0, cacheBytes - entry.index.estimatedBytes);
}

function storeInCache(course: string, index: Index) {
  const now = Date.now();
  evictCacheKey(course);
  for (const [key, entry] of cache) {
    if (entry.until <= now) evictCacheKey(key);
  }
  while (
    cache.size >= maxCacheEntries ||
    (cacheBytes + index.estimatedBytes > maxCacheBytes && cache.size > 0)
  ) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    evictCacheKey(oldest);
  }
  cache.set(course, { index, until: now + cacheTtlMs });
  cacheBytes += index.estimatedBytes;
}

async function hashBytes(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function manifestDigest(data: CourseData) {
  const identity = [...data.documents].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  return hashBytes(new TextEncoder().encode(JSON.stringify(identity)));
}

async function fetchCorpusFromDatabase(course: string): Promise<Corpus> {
  const client = database();
  const { data: documents, error } = await client.from("documents").select("id,sha256,pages").eq("course", course);
  if (error || !documents) throw new FinalsError("Course index unavailable.", 503);
  const total = documents.reduce((sum, d) => sum + d.pages, 0);
  const groups = await Promise.all(Array.from({ length: Math.ceil(total / 500) }, async (_, i) => {
    const { data, error } = await client.from("pages").select("documentId:document_id,page,purpose,text:body").eq("course", course)
      .order("document_id").order("page").range(i * 500, i * 500 + 499);
    if (error || !data) throw new FinalsError("Course index unavailable.", 503);
    return data;
  }));
  const pages = groups.flat();
  if (pages.length !== total) throw new FinalsError("Course index unavailable.", 503);
  return { course, documents, pages };
}

function validateSnapshot(raw: unknown, course: string): Corpus | null {
  const parsed = schema.safeParse(raw);
  if (!parsed.success || parsed.data.course !== course) return null;
  const corpus = parsed.data;
  const documents = new Map<string, { pages: number }>();
  for (const document of corpus.documents) {
    if (documents.has(document.id)) return null;
    documents.set(document.id, document);
  }
  const seen = new Set<string>();
  for (const page of corpus.pages) {
    const document = documents.get(page.documentId);
    if (!document || page.page < 1 || page.page > document.pages) return null;
    const key = page.documentId + ":" + page.page;
    if (seen.has(key)) return null;
    seen.add(key);
  }
  const expectedPages = [...documents.values()].reduce((sum, document) => sum + document.pages, 0);
  if (seen.size !== expectedPages) return null;
  return corpus;
}

async function readCorpus(course: string, head = false, known?: { manifest?: string; revision: string }) {
  let metadata = known;
  if (!metadata) {
    const client = database();
    const { data, error } = await client.from("courses").select("manifest,revision").eq("id", course).maybeSingle();
    if (error) throw new FinalsError("Course index unavailable.", 503);
    if (!data) return null;
    metadata = { manifest: data.manifest == null ? undefined : String(data.manifest), revision: String(data.revision) };
  }
  const revision = metadata.revision;
  return {
    size: 0,
    customMetadata: metadata,
    async json(): Promise<Corpus> {
      if (head) throw Error("Metadata only");
      const r2 = bucket();
      if (r2) {
        let snapshot: Awaited<ReturnType<typeof r2.get>> = null;
        try {
          snapshot = await r2.get(snapshotKey(course, revision));
        } catch (error) {
          console.warn("corpus_snapshot_read_failed", {
            course,
            revision,
            reason: error instanceof Error ? error.name : "unknown",
          });
        }
        if (snapshot) {
          try {
            if (typeof snapshot.size === "number" && snapshot.size > maxCorpusBytes)
              throw new Error("snapshot_too_large");
            const snapshotMeta = snapshot.customMetadata;
            const snapshotCourse = snapshotMeta?.course;
            if (snapshotCourse !== undefined && snapshotCourse !== course)
              throw new Error("snapshot_course_mismatch");
            const snapshotRevision = snapshotMeta?.revision;
            if (snapshotRevision !== undefined && snapshotRevision !== revision)
              throw new Error("snapshot_revision_mismatch");
            const snapshotManifest = snapshotMeta?.manifest;
            if (snapshotManifest !== undefined && metadata.manifest !== undefined && snapshotManifest !== metadata.manifest)
              throw new Error("snapshot_manifest_mismatch");
            const corpus = validateSnapshot(await snapshot.json(), course);
            if (!corpus) throw new Error("snapshot_invalid_structure");
            if (metadata.manifest !== undefined) {
              const computedManifest = await manifestDigest({ documents: corpus.documents } as CourseData);
              if (computedManifest !== metadata.manifest)
                throw new Error("snapshot_manifest_mismatch");
              if (corpus.manifest !== undefined && corpus.manifest !== computedManifest)
                throw new Error("snapshot_manifest_mismatch");
            }
            const contentRevision = await hashBytes(new TextEncoder().encode(snapshotPayload(corpus)));
            if (contentRevision !== revision)
              throw new Error("snapshot_content_hash_mismatch");
            return corpus;
          } catch (error) {
            console.warn("corpus_snapshot_invalid", {
              course,
              revision,
              reason: error instanceof Error ? error.message.slice(0, 120) : "invalid",
            });
          }
        } else {
          console.warn("corpus_snapshot_missing", { course, revision });
        }
      }
      return fetchCorpusFromDatabase(course);
    },
  };
}

export async function currentCorpusRevisions(scopes: { course: string; manifest: string }[]) {
  const result = new Map<string, string>();
  if (!scopes.length) return result;
  const manifestByCourse = new Map(scopes.map(({ course, manifest }) => [course, manifest]));
  const client = database();
  const { data, error } = await client
    .from("courses")
    .select("id,manifest,revision")
    .in("id", [...manifestByCourse.keys()]);
  if (error) throw new FinalsError("Course index unavailable.", 503);
  for (const row of data ?? []) {
    const id = String(row.id);
    const expected = manifestByCourse.get(id);
    const revision = row.revision ? String(row.revision) : "";
    if (expected && String(row.manifest) === expected && revision) {
      result.set(id, revision);
    }
  }
  return result;
}

async function currentCorpusRevision(course: string, manifest: string) {
  const revisions = await currentCorpusRevisions([{ course, manifest }]);
  return revisions.get(course);
}

export async function generationCorpusReady(scope: CorpusScope) {
  return Boolean(await currentCorpusRevision(scope.course, await manifestDigest(scope.data)));
}

// A graded custom question may supply a quotation only from the currently
// active teaching corpus, with the same exclusions as ordinary course Ask.
export async function verifyTeachingQuote(scope: CorpusScope, source: Source, quote: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const document = scope.data.documents.find(({ id }) => id === source.documentId);
  if (!document || ["scope-guide", "exam", "exam-key", "assignment-key"].includes(document.kind) || !source.page ||
      !finalTeachingPage(scope.data, source.documentId, source.page)) return false;
  if (!normalizedQuote(quote)) return false;
  try {
    const manifest = await manifestDigest(scope.data);
    const revision = await waitForRead(currentCorpusRevision(scope.course, manifest), signal);
    if (!revision) return false;
    const index = await waitForRead(getIndex(scope.course, manifest, revision), signal);
    signal?.throwIfAborted();
    const page = index?.pages.find((entry) => entry.documentId === source.documentId && entry.page === source.page);
    return Boolean(page && !["noncontent", "practice", "key"].includes(page.purpose) && quoteMatchesSource(page.text, quote));
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function questionTeachingPages(scope: CorpusScope, sources: Source[], query: string, signal?: AbortSignal): Promise<Evidence[]> {
  const manifest = await manifestDigest(scope.data);
  const revision = await waitForRead(currentCorpusRevision(scope.course, manifest), signal).catch(() => undefined);
  const index = revision ? await waitForRead(getIndex(scope.course, manifest, revision), signal).catch(() => null) : null;
  const words = tokens(query);
  return sources.slice(0, 12).flatMap((source) => {
    const doc = scope.data.documents.find(({ id }) => id === source.documentId);
    if (!source.page || !doc || ["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind) ||
        !finalTeachingPage(scope.data, source.documentId, source.page)) return [];
    const page = index?.pages.find(({ documentId, page }) => documentId === source.documentId && page === source.page);
    const text = page && !["noncontent", "practice", "key"].includes(page.purpose) ? page.text : undefined;
    return text ? [{ id: "", source, text: excerpt(text, words, 1450) }] : [];
  }).slice(0, 4);
}

function waitForRead<T>(promise: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  const task = Promise.resolve(promise);
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function importCorpus(scope: CorpusScope, request: Request) {
  if (!request.body || request.headers.get("Content-Type")?.split(";")[0] !== "application/json")
    throw new FinalsError("Choose the verified course corpus JSON.", 415);
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let content = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxCorpusBytes) {
        await reader.cancel();
        throw new FinalsError("This course index is too large.", 413);
      }
      content += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  let raw: unknown;
  try { raw = JSON.parse(content + decoder.decode()); }
  catch { throw new FinalsError("The selected course index is invalid."); }
  const parsed = schema.safeParse(raw);
  if (!parsed.success || parsed.data.course !== scope.course) throw new FinalsError("The index does not match this course.");
  const corpus = parsed.data;
  const catalog = new Map(scope.data.documents.map((doc) => [doc.id, doc]));
  const originals = new Set(corpus.documents.map(({ id }) => id));
  const pageKeys = new Set(corpus.pages.map(({ documentId, page }) => documentId + ":" + page));
  if (catalog.size !== originals.size || originals.size !== corpus.documents.length ||
    corpus.documents.some((doc) => catalog.get(doc.id)?.sha256 !== doc.sha256 || catalog.get(doc.id)?.pages !== doc.pages) ||
    corpus.pages.length !== corpus.documents.reduce((sum, doc) => sum + doc.pages, 0) ||
    pageKeys.size !== corpus.pages.length || corpus.pages.some(({ documentId, page }) => page > (catalog.get(documentId)?.pages ?? 0)))
    throw new FinalsError("The index must match every original and physical page in the course catalog.");
  if (scope.customOnly) {
    const files = await availableFiles(scope.course, scope.data.documents);
    if (files.some(({ available }) => !available))
      throw new FinalsError("Upload all matching course PDFs before activating the course index.", 409);
    if (!corpus.pages.some(({ text, purpose }) => purpose !== "noncontent" && text.trim()))
      throw new FinalsError("The course index must contain searchable teaching material.");
  }
  const manifest = await manifestDigest(scope.data);
  if (corpus.manifest !== undefined && corpus.manifest !== manifest)
    throw new FinalsError("The index manifest does not match this course.");
  const snapshotCorpus: Corpus = {
    course: scope.course,
    manifest,
    documents: corpus.documents,
    pages: corpus.pages,
  };
  const bytes = new TextEncoder().encode(snapshotPayload(snapshotCorpus));
  const revision = await hashBytes(bytes);
  const key = snapshotKey(scope.course, revision);
  const r2 = bucket();
  let createdSnapshot = false;
  if (r2) {
    let existed = true;
    try {
      existed = Boolean(await r2.head(key));
    } catch {
      existed = true;
    }
    await r2.put(key, bytes, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { course: scope.course, manifest, revision },
    });
    createdSnapshot = !existed;
  }
  let replaceError: unknown;
  try {
    const { error } = await database().rpc("replace_corpus", {
      course_id: scope.course,
      expected_manifest: manifest,
      new_revision: revision,
      items: corpus.pages,
    });
    if (error) replaceError = error;
  } catch (error) {
    replaceError = error;
  }
  if (replaceError) {
    if (r2 && createdSnapshot) await r2.delete(key).catch(() => {});
    throw new FinalsError("Course update failed.", 503);
  }
  evictCacheKey(scope.course);
  return { documents: originals.size, pages: pageKeys.size, revision };
}

async function getIndex(course: string, manifest?: string, currentRevision?: string): Promise<Index | null> {
  let revision = currentRevision;
  let expectedManifest = manifest;
  if (!revision) {
    const metadata = await readCorpus(course, true);
    if (!metadata) return null;
    const current = metadata.customMetadata;
    if (manifest && current?.manifest !== manifest) return null;
    expectedManifest = expectedManifest ?? current?.manifest;
    revision = current?.revision;
    if (!revision) return null;
  }
  const prior = cache.get(course);
  if (prior && prior.until > Date.now() && (!expectedManifest || prior.index.manifest === expectedManifest) &&
    prior.index.revision === revision) {
    cache.delete(course);
    cache.set(course, prior);
    return prior.index;
  }
  const object = await readCorpus(
    course,
    false,
    { manifest: expectedManifest, revision },
  );
  const objectRevision = object?.customMetadata?.revision;
  if (!object || !objectRevision || object.size > maxCorpusBytes ||
    (expectedManifest && object.customMetadata?.manifest !== expectedManifest) ||
    objectRevision !== revision) return null;
  const corpus = await object.json();
  if (corpus.course !== course) return null;
  const termIds = new Map<string, number>();
  const freqCounts: number[] = [];
  let estimatedBytes = 0;
  const pages: SearchPage[] = corpus.pages.map((page) => {
    const pageTokens = tokens(page.text);
    const ids = new Uint32Array(pageTokens.length);
    for (let i = 0; i < pageTokens.length; i++) {
      const term = pageTokens[i];
      let id = termIds.get(term);
      if (id === undefined) {
        id = termIds.size;
        termIds.set(term, id);
        freqCounts.push(0);
      }
      freqCounts[id]++;
      ids[i] = id;
    }
    ids.sort();
    const headLower = page.text.slice(0, 48).toLowerCase();
    estimatedBytes += page.text.length * 2 + headLower.length * 2 + ids.byteLength + 96;
    return { ...page, terms: ids, headLower };
  });
  const frequencies = Uint32Array.from(freqCounts);
  estimatedBytes += termIds.size * 64 + frequencies.byteLength;
  const index: Index = {
    revision,
    manifest: object.customMetadata?.manifest,
    documents: corpus.documents.length,
    pages,
    termIds,
    frequencies,
    estimatedBytes,
  };
  storeInCache(course, index);
  return index;
}

class EmbeddingError extends Error {
  constructor(
    readonly status?: number,
    readonly contentType: string | null = null,
    readonly providerCode: string | null = null,
    readonly messageCategory: string | null = null,
  ) {
    super("OU embedding unavailable");
  }
}

type ProviderDiagnostic = {
  contentType: string | null;
  providerCode: string | null;
  messageCategory: string | null;
};

type EmbeddingResult = {
  vectors: Float32Array[];
  contentType: string | null;
};

function safeContentType(response: Response) {
  const value = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return value && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(value) ? value : null;
}

function safeEndpoint(value: string) {
  try {
    const endpoint = new URL(value);
    endpoint.username = "";
    endpoint.password = "";
    endpoint.search = "";
    endpoint.hash = "";
    return endpoint.toString();
  } catch {
    return null;
  }
}

function safeProviderCode(value: unknown) {
  const code = (typeof value === "string" || typeof value === "number" ? String(value) : "").trim();
  const secret = config.OU_LITELLM_API_KEY?.trim();
  if (!code || code.length > 64 || !/^[a-z][a-z0-9_.:-]*$/i.test(code) || secret && code.includes(secret) ||
    !/(?:auth|api[-_]?key|permission|forbidden|model|not[-_]?found|rate[-_]?limit|quota|billing|invalid|bad[-_]?request|validation|upstream|server[-_]?error|service[-_]?unavailable|timeout|proxy)/i.test(code) ||
    /^(?:sk|bearer|api[-_]?key)[-_:]/i.test(code)) return null;
  return code;
}

function messageCategory(status: number | undefined, code: string | null, message: string | null) {
  const normalizedCode = code?.toLowerCase() ?? "";
  const signal = [code, message].filter(Boolean).join(" ").toLowerCase();
  if (/(?:permission|forbidden|access[_ -]?denied)/.test(normalizedCode)) return "permission";
  if (/(?:auth|unauthori[sz]ed|api[_ -]?key|credential|token)/.test(normalizedCode)) return "authentication";
  if (/(?:model[_ -]?(?:not[_ -]?found|missing)|invalid[_ -]?model|unsupported[_ -]?model)/.test(normalizedCode))
    return "model";
  if (/(?:rate[_ -]?limit|too[_ -]?many[_ -]?requests)/.test(normalizedCode)) return "rate_limit";
  if (/(?:quota|billing|credit)/.test(normalizedCode)) return "quota";
  if (/(?:invalid|bad[_ -]?request|validation|parameter)/.test(normalizedCode)) return "invalid_request";
  if (/(?:upstream|server[_ -]?error|service[_ -]?unavailable|timeout)/.test(normalizedCode)) return "upstream";
  if (status === 401 || /\b(?:auth|unauthori[sz]ed|api.?key|credential|invalid.*key|token)\b/.test(signal))
    return "authentication";
  if (status === 403 || /\b(?:permission|forbidden|access denied|not allowed)\b/.test(signal))
    return "permission";
  if (status === 404 || /\b(?:model|profile)\b.*\b(?:not found|missing|unsupported|not available|does not exist)\b/.test(signal) ||
    /\b(?:model_not_found|invalid_model|unsupported_model)\b/.test(signal)) return "model";
  if (status === 429 || /\b(?:rate.?limit|too many requests)\b/.test(signal)) return "rate_limit";
  if (/\b(?:quota|billing|credit)\b/.test(signal)) return "quota";
  if (status === 400 || /\b(?:invalid|bad request|validation|parameter)\b/.test(signal)) return "invalid_request";
  if (typeof status === "number" && status >= 500 || /\b(?:upstream|server error|service unavailable|timeout)\b/.test(signal))
    return "upstream";
  return "unknown";
}

function readProviderError(value: unknown) {
  const object = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const nested = object.error && typeof object.error === "object" ? object.error as Record<string, unknown> : object;
  const code = safeProviderCode(nested.code) ?? safeProviderCode(object.code) ??
    safeProviderCode(nested.type) ?? safeProviderCode(object.type);
  const message = [nested.message, object.message].find((item): item is string => typeof item === "string")?.slice(0, 1_000) ?? null;
  return { code, message };
}

async function providerDiagnostic(response: Response): Promise<ProviderDiagnostic> {
  const contentType = safeContentType(response);
  let providerCode: string | null = null;
  let providerMessage: string | null = null;
  try {
    const text = (await response.text()).slice(0, 16_384);
    if (text) {
      const parsed: unknown = JSON.parse(text);
      const details = readProviderError(parsed);
      providerCode = details.code;
      providerMessage = details.message;
    }
  } catch {
    // Provider error bodies are deliberately ignored unless a safe JSON field
    // can be extracted. Never return the raw body to the owner probe.
  }
  return { contentType, providerCode, messageCategory: messageCategory(response.status, providerCode, providerMessage) };
}

function modelsEndpoint() {
  try {
    const endpoint = new URL(embeddingEndpoint);
    if (!/\/embeddings\/?$/.test(endpoint.pathname)) return null;
    endpoint.pathname = endpoint.pathname.replace(/\/embeddings\/?$/, "/models");
    endpoint.search = "";
    endpoint.hash = "";
    return endpoint.toString();
  } catch {
    return null;
  }
}

function modelListed(value: unknown) {
  const object = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const entries = Array.isArray(object.data) ? object.data : Array.isArray(object.models) ? object.models : null;
  if (!entries) return null;
  return entries.some((entry) => {
    if (typeof entry === "string") return entry === model;
    if (!entry || typeof entry !== "object") return false;
    const item = entry as Record<string, unknown>;
    return ["id", "name", "model", "model_name", "profile", "profile_name"].some((key) => item[key] === model);
  });
}

type ModelDiscovery = ProviderDiagnostic & {
  endpoint: string | null;
  listed: boolean | null;
  status: number | null;
};

async function discoverEmbeddingModel(): Promise<ModelDiscovery> {
  const endpoint = modelsEndpoint();
  const unavailable = { endpoint, listed: null, status: null, contentType: null, providerCode: null, messageCategory: null };
  if (!endpoint || !config.OU_LITELLM_API_KEY?.trim()) return unavailable;
  try {
    const response = await trackedFetch(endpoint, {
      method: "GET",
      headers: { "User-Agent": "P2-Finals-Launcher/1.0", "X-Request-Id": crypto.randomUUID(), Authorization: "Bearer " + config.OU_LITELLM_API_KEY.trim(), Accept: "application/json" },
      signal: AbortSignal.timeout(6_000),
    });
    const contentType = safeContentType(response);
    if (!response.ok) {
      const details = await providerDiagnostic(response);
      return { endpoint, listed: null, status: response.status, ...details };
    }
    let listed: boolean | null = null;
    try { listed = modelListed(await response.json()); }
    catch { /* A successful response without a readable list is inconclusive. */ }
    return { endpoint, listed, status: response.status, contentType, providerCode: null, messageCategory: null };
  } catch {
    return unavailable;
  }
}

async function embeddings(input: string[], signal?: AbortSignal, timeoutMs = 25_000, identity?:AdmissionInput): Promise<EmbeddingResult> {
  const user=identity??{user:"index-service",pool:"diagnostic"};
  if(!config.OU_LITELLM_API_KEY?.trim()||config.FINALS_LIVE_AI==="false"||(timeoutMs<=10_000&&queryEmbeddingCooldownUntil>Date.now()))throw new EmbeddingError();
  const lease=await admitProviderCall(user);
  try{return await requestEmbeddings(input,signal,timeoutMs)}finally{await settleCleanup(releaseProviderCall(lease))}
}
async function requestEmbeddings(input: string[], signal: AbortSignal|undefined, timeoutMs:number): Promise<EmbeddingResult> {
  signal?.throwIfAborted();
  if (config.FINALS_LIVE_AI === "false" || !config.OU_LITELLM_API_KEY?.trim()) throw new EmbeddingError();
  const query = timeoutMs <= 10_000;
  if (query && queryEmbeddingCooldownUntil > Date.now()) throw new EmbeddingError();
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await trackedFetch(embeddingEndpoint, {
      method: "POST", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { "User-Agent": "P2-Finals-Launcher/1.0", "X-Request-Id": crypto.randomUUID(), Authorization: "Bearer " + config.OU_LITELLM_API_KEY.trim(), "Content-Type": "application/json" },
      body: JSON.stringify({ model, input }),
    });
  } catch {
    signal?.throwIfAborted();
    if (query) queryEmbeddingCooldownUntil = Date.now() + 60_000;
    throw new EmbeddingError();
  }
  const contentType = safeContentType(response);
  if (!response.ok) {
    const diagnostic = await providerDiagnostic(response);
    if (query) queryEmbeddingCooldownUntil = Date.now() + 60_000;
    throw new EmbeddingError(response.status, diagnostic.contentType, diagnostic.providerCode, diagnostic.messageCategory);
  }
  const payload = await response.json() as { data?: { index: number; embedding: number[] }[] };
  signal?.throwIfAborted();
  const sorted = payload.data?.sort((a, b) => a.index - b.index);
  if (!sorted || sorted.length !== input.length || sorted.some(({ index, embedding }, i) => index !== i ||
      !Array.isArray(embedding) || embedding.length < 128 || !embedding.slice(0, requestedDimensions).every(Number.isFinite))) {
    if (query) queryEmbeddingCooldownUntil = Date.now() + 60_000;
    throw new EmbeddingError(undefined, contentType);
  }
  if (query) queryEmbeddingCooldownUntil = 0;
  const vectors = sorted.map(({ embedding }) => {
    const vector = new Float32Array(embedding.slice(0, requestedDimensions));
    const norm = Math.hypot(...vector);
    if (!norm) {
      if (query) queryEmbeddingCooldownUntil = Date.now() + 60_000;
      throw new EmbeddingError();
    }
    return vector.map((number) => number / norm);
  });
  return { vectors, contentType };
}

export async function embeddingProbe() {
  const [embeddingAttempt, modelDiscovery] = await Promise.all([
    embeddings(["Study note about classroom pharmacokinetic calculations."])
      .then((value) => ({ value, error: null as EmbeddingError | null }))
      .catch((error: unknown) => ({ value: null, error: error instanceof EmbeddingError ? error : new EmbeddingError() })),
    discoverEmbeddingModel(),
  ]);
  if (embeddingAttempt.error || !embeddingAttempt.value) {
    const error = embeddingAttempt.error ?? new EmbeddingError();
    return {
      available: false,
      model,
      endpoint: safeEndpoint(embeddingEndpoint),
      status: error.status ?? null,
      contentType: error.contentType,
      providerCode: error.providerCode,
      messageCategory: error.messageCategory,
      modelDiscovery,
    };
  }
  return {
    available: true,
    dimensions: embeddingAttempt.value.vectors[0].length,
    model,
    endpoint: safeEndpoint(embeddingEndpoint),
    status: 200,
    contentType: embeddingAttempt.value.contentType,
    providerCode: null,
    messageCategory: null,
    modelDiscovery,
  };
}

export async function corpusStatus(course: string) {
  const index=await getIndex(course);
  if(!index)return null;
  const client=database();
  const [total,pending]=await Promise.all([client.from("chunks").select("id",{count:"exact",head:true}).eq("course",course),
    client.from("chunks").select("id",{count:"exact",head:true}).eq("course",course).is("embedding",null)]);
  if(total.count===null||pending.count===null)throw new FinalsError("Index unavailable.",503);
  return {documents:index.documents,pages:index.pages.length,searchable:index.pages.filter(p=>p.text.trim()&&p.purpose!=="noncontent").length,
    chunks:total.count,embedded:total.count-pending.count,vectorReady:total.count>0&&!pending.count};
}

export async function indexEmbeddingBatch(course: string) {
  const client=database();
  const {data,error}=await client.from("chunks").select("id,body").eq("course",course).is("embedding",null).order("id").limit(32);
  if(error||!data)throw new FinalsError("Index unavailable.",503);
  if(data.length){
    const {vectors}=await embeddings(data.map(row=>row.body));
    const saved=await client.rpc("save_embeddings",{items:data.map((row,i)=>({id:row.id,embedding:Array.from(vectors[i])}))});
    if(saved.error)throw new FinalsError("Embedding save failed.",503);
  }
  return corpusStatus(course);
}

async function hybridRanks(course:string,index:Index,query:string,vector?:number[],docs?:string[],allowedPurposes?:string[]) {
  const {data,error}=await database().rpc("hybrid_search",{course_id:course,keywords:ftsQuery(ftsTerms(query).slice(0,16)),
    query_vector:vector??null,doc_ids:docs??null,limit_count:60,...(allowedPurposes?{allowed_purposes:allowedPurposes}:{})});
  if(error||!data?.length)return null;
  const scores=new Map<string,number>();
  for(const hit of data)scores.set(hit.document_id+":"+hit.page,Number(hit.score)*140);
  return (i:number)=>scores.get(index.pages[i].documentId+":"+index.pages[i].page)??0;
}

async function semanticQuery(course:string,index:Index,query:string,signal?:AbortSignal,identity?:AdmissionInput) {
  const result=await embeddings([query.slice(0,1100)],signal,6000,identity).catch(()=>null);
  signal?.throwIfAborted();
  return hybridRanks(course,index,query,result?Array.from(result.vectors[0]):undefined);
}

function questionLabel(n: number) {
  return new RegExp(
    "^[ \\t]*(?:(?:Question[ \\t]+|Q[ \\t]*)0*" + n + "(?=[. :)\\t]|$)|0*" + n + "[.)](?=[ \\t]|[A-Z]))", "im",
  );
}

function normalizePracticeReference(reference: PracticeReference | undefined) {
  const version = /^v?([1-9]|10)$/i.exec(reference?.version.trim() ?? "")?.[1];
  if (!version) return;
  const number = /^\d{1,3}$/.test(reference?.question ?? "") ? Number(reference?.question) : 0;
  return { version: "V" + version, question: number >= 1 && number <= 100 ? String(number) : undefined, wantsKey: Boolean(reference?.wantsKey) };
}

const keyIntent = /\b(?:answer|key|solution|correct|rationale|explain|grade)\b/i;

function inferredPracticeReference(query: string) {
  const version = practiceVersionIn(query);
  const question = /(?:\b(?:question|q)|#)\s*(\d{1,3})\b/i.exec(query)?.[1];
  return version ? normalizePracticeReference({ version, question, wantsKey: keyIntent.test(query) }) : undefined;
}

export async function verifiedPracticeKeySource(
  scope: CorpusScope, reference: PracticeReference, rationale: string, signal?: AbortSignal,
): Promise<Source | undefined> {
  signal?.throwIfAborted();
  const normalized = normalizePracticeReference(reference);
  if (!normalized?.question) return;
  const document = scope.data.documents.find(({ id, kind }) => id === examDocumentId(normalized.version, true) && kind === "exam-key");
  if (!document) return;
  const compactProof = (text: string) => canonicalQuote(text).toLowerCase().replace(/\s+/gu, "");
  const proofVariants = (text: string) => {
    const variants = [compactProof(text)];
    if (/[-\u2010-\u2015\u2212]\s*\n\s*/u.test(text)) {
      variants.push(
        compactProof(text.replace(/[-\u2010-\u2015\u2212]\s*\n\s*/gu, "")),
        compactProof(text.replace(/[-\u2010-\u2015\u2212]\s*\n\s*/gu, "-")),
      );
    }
    return variants;
  };
  const expectedVariants = proofVariants(rationale).filter(Boolean);
  if (!expectedVariants.length) return;
  const index = await waitForRead(getIndex(scope.course), signal).catch(() => null);
  signal?.throwIfAborted();
  if (!index) return;
  const heading = questionLabel(Number(normalized.question));
  const next = questionLabel(Number(normalized.question) + 1);
  const pages = index.pages.filter(({ documentId, purpose }) => documentId === document.id && purpose === "key")
    .sort((a, b) => a.page - b.page);
  let inQuestion = false;
  for (const page of pages) {
    const start = inQuestion ? 0 : page.text.search(heading);
    if (start < 0) continue;
    inQuestion = true;
    const section = page.text.slice(start);
    const boundary = section.search(next);
    const slice = boundary < 0 ? section : section.slice(0, boundary);
    const sectionVariants = proofVariants(slice);
    if (expectedVariants.some((expected) => sectionVariants.some((candidate) => candidate.includes(expected)))) {
      return { documentId: document.id, page: page.page, label: document.title + " · p. " + page.page };
    }
    if (boundary >= 0) break;
  }
}

function practiceQuestion(
  index: Pick<Corpus, "pages">, scope: CorpusScope, version: string, question: string,
  { includeKey, wantsKey, maxExcerptChars, physicalOnly, examQuestions }: {
    includeKey: boolean; wantsKey: boolean; maxExcerptChars?: number; physicalOnly: boolean; examQuestions?: Question[];
  },
) {
  const number = Number(question);
  const header = questionLabel(number);
  const next = questionLabel(number + 1);
  const keyHeading = /^[ \t]*(?:correct answer|answer and rationale)\b[ \t:]*/im;
  const evidence: Evidence[] = [];
  const add = (page: Corpus["pages"][number], title: string, text: string) => {
    if (text.trim()) evidence.push({
      id: "S" + (evidence.length + 1), text: excerpt(text, [], maxExcerptChars ?? text.length),
      source: { documentId: page.documentId, page: page.page, label: title + " · p. " + page.page },
    });
  };
  const book = examDocumentId(version);
  const key = examDocumentId(version, true);
  const item = (examQuestions ?? scope.data.exams[version])?.find((entry) => entry.number === number);
  const documentIds = includeKey ? wantsKey ? [key, book] : [book, key] : [book];
  for (const id of documentIds) {
    const document = scope.data.documents.find((item) => item.id === id);
    if (!document) continue;
    const pages = index.pages.filter(({ documentId, purpose }) => documentId === id && (purpose === "key" || purpose === "practice"));
    const expectedPage = item?.sources.find(({ documentId }) => documentId === id)?.page;
    const first = pages.find((page) => page.page === expectedPage && header.test(page.text)) ??
      pages.find((page) => header.test(page.text));
    if (!first) continue;
    const heading = header.exec(first.text);
    if (!heading) continue;
    const questionText = first.text.slice(heading.index + heading[0].length);
    const boundary = questionText.search(next);
    const section = boundary < 0 ? questionText : questionText.slice(0, boundary);
    const solution = section.search(keyHeading);
    if (id.endsWith("-key") && solution >= 0) {
      const explanation = section.slice(solution, solution + 1340);
      add(first, document.title, physicalOnly ? explanation : "Question " + number + " · " +
        section.slice(0, Math.min(solution, 190)).trim() + " … " + explanation);
      continue;
    }
    if (id.endsWith("-key") && boundary < 0) {
      const following = pages.find(({ page }) => page === first.page + 1);
      const solutionAt = following?.text.search(keyHeading) ?? -1;
      const nextAt = following?.text.search(next) ?? -1;
      if (following && solutionAt >= 0 && (nextAt < 0 || solutionAt < nextAt)) {
        add(following, document.title, (physicalOnly ? "" : "Answer to question " + number + " · ") +
          following.text.slice(solutionAt, Math.min(solutionAt + 1420, nextAt < 0 ? Infinity : nextAt)));
      }
    }
    add(first, document.title, (physicalOnly ? "" : "Question " + number + " · ") +
      section.slice(0, id.endsWith("-key") ? 940 : 720));
  }
  return evidence;
}

export function namedLectures(query: string) {
  return [...query.matchAll(/(?:^|[^\p{L}\p{N}-])(?:lec(?:tures?)?\.?\s*|l)(\d{1,3})\b/giu)]
    .map((match) => Number(match[1]));
}

export async function retrieveEvidence(
  scope: CorpusScope, query: string, topic?: string, opts: RetrievalOptions = {},
): Promise<Evidence[]> {
  const { purpose, signal, maxExcerptChars } = opts;
  const started = Date.now();
  signal?.throwIfAborted();
  function result(strategy: "lexical" | "hybrid" | "exact" | "empty", evidence: Evidence[]) {
    console.info("finals_retrieval", {
      course: scope.course, purpose, objectiveId: topic, strategy, count: evidence.length, elapsedMs: Date.now() - started,
    });
    return evidence;
  }
  const inferReference = purpose === "materials" || purpose === undefined;
  const ownerAsk = purpose === "owner-ask";
  const courseAsk = purpose === "course-ask" || ownerAsk;
  const teachingOnly = purpose === "generation" || purpose === "teaching" || courseAsk;
  const activeTeaching = Boolean(scope.data.finalScope && !inferReference);
  const earlierExam = scope.course === "pharmacokinetics" ? /\bexam\s+[1-4]\b/i :
    scope.course === "pharmaceutical-biotechnology" ? /\bexam\s+[1-3]\b/i : undefined;
  if (activeTeaching && earlierExam?.test(query)) return result("empty", []);
  const explicitHealthKey = courseAsk && scope.course === "pharmaceutical-care-i-health-module" &&
    Boolean(opts.practiceReference?.question && opts.practiceReference.wantsKey);
  const explicitMock = opts.practiceReference && isMockVersion(opts.practiceReference.version);
  const reference = teachingOnly && !explicitHealthKey && !ownerAsk && !explicitMock ? undefined : opts.practiceReference
    ? normalizePracticeReference(opts.practiceReference)
    : inferReference ? inferredPracticeReference(query) : undefined;
  const variant = reference?.version;
  const question = reference?.question;
  const isOrdinaryAsk = (courseAsk || purpose === "tutor") && !variant && !opts.survey;
  const words = isOrdinaryAsk ? askTerms(query) : tokens(query);
  if (ownerAsk && /\bantibody[\s\p{Pd}]+drug[\s\p{Pd}]+conjugates?\b/iu.test(query) && !words.includes("adc")) words.push("adc");
  const lectureNumbers = ownerAsk || activeTeaching ? namedLectures(query) : [];
  const lectureDocs = lectureNumbers.length ? new Set(scope.data.documents.filter((doc) =>
    namedLectures(doc.title + " " + doc.id).some((number) => lectureNumbers.includes(number))).map(({ id }) => id)) : undefined;
  const requestedPage = lectureDocs ? Number(/\b(?:page\s+|p\.\s*)(\d+)\b/i.exec(query)?.[1]) : NaN;
  // Course-specific synonyms bridge common student phrasing to lecture terms.
  if (isOrdinaryAsk) {
    if (scope.course === "pharmacy-practice-iii" &&
        /\b(?:dry|scaly)\b/i.test(query) && /\b(?:skin|plaque|lesion)\b/i.test(query) && /\b(?:moisture|seal|retain)\b/i.test(query)) {
      words.push(...["ointment", "occlusive"].filter((word) => !words.includes(word)));
    }
    if (scope.course === "pharmacokinetics" && /\bvancomycin\b/i.test(query) && /\bkidneys?\b/i.test(query)) {
      words.push(...["renal", "elimination", "glomerular", "filtration"].filter((word) => !words.includes(word)));
    }
  }
  const wantsKey = Boolean(reference?.wantsKey || inferReference && keyIntent.test(query));
  const allowKey = purpose !== "hint" && (wantsKey || Boolean(variant && inferReference));
  const includeAssignmentKeys = inferReference;
  if (!courseAsk && !opts.survey && !words.length && !variant) return result("empty", []);
  const manifest = await manifestDigest(scope.data);
  const currentRevision = courseAsk && manifest
    ? await waitForRead(currentCorpusRevision(scope.course, manifest), signal).catch(() => undefined) : undefined;
  const index = courseAsk && !currentRevision ? null : await waitForRead(getIndex(scope.course, manifest, currentRevision), signal).catch(() => null);
  signal?.throwIfAborted();
  if (!index) {
    if (courseAsk) {
      console.warn("finals_retrieval_unavailable", { course: scope.course, purpose, elapsedMs: Date.now() - started });
      throw new FinalsError("Course materials are still being prepared. You can open your saved exams from Practice.", 503);
    }
    throw new FinalsError("Course materials are still being prepared. Your saved exams are available.", 503);
  }
  if (!opts.survey && !words.length && !variant) return result("empty", []);
  const objective = scope.data.objectives.find(({ id }) => id === topic);
  const group = objective?.topic ?? topic;
  const objectiveTerms = objective ? new Set(tokens(objective.title)) : null;
  const verifiedPages = new Set(objective?.evidencePages?.map(({ documentId, page }) => documentId + ":" + page));
  const anchorPages = new Set(opts.anchorSources?.map(({ documentId, page }) => documentId + ":" + page));
  const docs = new Map(scope.data.documents.map((document) => [document.id, document]));
  if (variant && question) {
    const examQuestions = await waitForRead(loadCourseExam(scope.course, variant, scope.data), signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (!ownerAsk && scope.course === "pharmaceutical-care-i-health-module" && wantsKey) {
      const item = examQuestions?.find(({ number }) => number === Number(question));
      const source = item?.sources.find(({ documentId }) => documentId === examDocumentId(variant, true));
      if (item && source) {
        const answer = item.answer
          ? item.answer + ". " + item.options["ABCDE".indexOf(item.answer)]
          : item.fields?.map(({ expected, unit }) => [expected, unit].filter(Boolean).join(" ")).join(", ");
        return result("exact", [{
          id: "S1", source,
          text: excerpt("Question " + question + " · Correct answer: " + answer + "\n" + item.rationale, [], maxExcerptChars ?? 1420),
        }]);
      }
    }
    const exact = practiceQuestion(index, scope, variant, question, { includeKey: allowKey, wantsKey, maxExcerptChars, physicalOnly: ownerAsk, examQuestions });
    if (exact.length || !inferReference) return result("exact", exact);
  }
  const semantic = purpose === "materials" || variant || !words.length
    ? null
    : await semanticQuery(scope.course, index, query, signal,scope.user?{user:scope.user,clientIp:scope.clientIp,pool:scope.anonymous?"anonymous":"learner"}:undefined).catch(() => null);
  signal?.throwIfAborted();
  const weight = (term: string) => Math.log(1 + index.pages.length / (2 + termFrequency(index, term)));
  const wordIds = words.map((term) => ({ term, id: index.termIds.get(term) }));
  const objectiveTermIds = objectiveTerms
    ? [...objectiveTerms]
        .filter((term) => weight(term) > 1.55)
        .map((term) => ({ term, id: index.termIds.get(term) }))
    : null;
  const wantsMatzkeResult = isOrdinaryAsk && scope.course === "pharmacokinetics" && /\bmatzke\b/i.test(query) &&
    /\b(?:worked|example|schedule)\b/i.test(query) && /\b(?:dose|daily|amount|schedule|deliver|result)\b/i.test(query);
  const numberedQuestion = question ? questionLabel(Number(question)) : null;
  const versionTitle = variant && !isMockVersion(variant) ? new RegExp("\\b(?:version\\s*|v)" + variant.slice(1) + "\\b", "i") : null;
  const relevant = index.pages.flatMap((page, i) => {
    const doc = docs.get(page.documentId);
    if (!doc || !page.text.trim() || page.purpose === "noncontent") return [];
    if(opts.documentIds?.length && !opts.documentIds.includes(doc.id))return [];
    if (purpose === "materials" && opts.materialsGroup && doc.group !== opts.materialsGroup) return [];
    if (lectureDocs && (!lectureDocs.has(doc.id) || (Number.isFinite(requestedPage) && page.page !== requestedPage))) return [];
    if (activeTeaching && !finalTeachingPage(scope.data, doc.id, page.page)) return [];
    if ((purpose === "generation" || courseAsk) && doc.kind === "scope-guide") return [];
    if (courseAsk && doc.kind === "exam") return [];
    if (doc.kind === "assignment-key" && !includeAssignmentKeys) return [];
    if (doc.kind === "exam-key" && !allowKey) return [];
    const key = page.purpose === "key" || doc.kind === "exam-key" && page.purpose !== "formula";
    const practice = key || page.purpose === "practice" || doc.kind === "exam" && page.purpose !== "formula";
    const versionMatch = Boolean(variant && practice && (doc.id === examDocumentId(variant, key) ||
      (!doc.id.startsWith("mock-") && versionTitle?.test(doc.title))));
    const verified = verifiedPages.has(page.documentId + ":" + page.page);
    if (group && doc.group !== group && !versionMatch && !lectureDocs && !verified) return [];
    if (key && !allowKey || practice && !versionMatch && !(inferReference && !variant && wantsKey)) return [];
    if (teachingOnly && page.purpose === "formula" && (doc.kind === "exam" || doc.kind === "exam-key")) return [];
    const hits = wordIds.filter(({ id }) => id !== undefined && pageHasTermId(page.terms, id)).map(({ term }) => term);
    const objectiveMatches = objectiveTermIds
      ? objectiveTermIds.filter(({ id }) => id !== undefined && pageHasTermId(page.terms, id)).map(({ term }) => term)
      : [];
    const meaning = semantic?.(i) ?? 0;
    const anchor = anchorPages.has(page.documentId + ":" + page.page);
    if (purpose === "generation" && objectiveTerms && !objectiveMatches.length && !verified && meaning < 2) return [];
    if (!hits.length && !opts.survey && !versionMatch && !verified && !anchor && !lectureDocs && meaning < 2) return [];
    const questionAt = numberedQuestion && versionMatch ? page.text.search(numberedQuestion) : -1;
    // The Matzke worked example spans several nearly identical slides; prefer
    // its completed calculation when the student asks for the worked result.
    const workedText = wantsMatzkeResult && /\bmatzke\b/i.test(page.text) ? page.text.normalize("NFKC") : "";
    const workedMatzke = /\bcalculated\s*(?:\|\s*)?daily\s+dose\b/i.test(workedText) && /\bdeliver\s+as\b/i.test(workedText);
    const score = hits.reduce((sum, term) => sum + weight(term), 0) + objectiveMatches.reduce((sum, term) => sum + weight(term), 0) +
      meaning + (page.purpose === "teaching" ? 1 : 0) + (versionMatch ? 24 : 0) + (versionMatch && wantsKey && key ? 14 : 0) +
      (questionAt >= 0 ? 30 : 0) + (verified ? 50 : 0) + (workedMatzke ? 25 : 0) + (anchor ? 85 : 0);
    return [{ page, doc, score, questionAt }];
  }).sort((a, b) => b.score - a.score || a.page.page - b.page.page);
  const selected: typeof relevant = [];
  const perDocument = opts.survey && !group ? 2 : lectureDocs?.size === 1 ? 6 : 3;
  const practiceFormula = ({ doc, page }: (typeof relevant)[number]) => doc.kind === "exam" && page.purpose === "formula";
  for (const candidate of relevant) {
    if (isOrdinaryAsk && practiceFormula(candidate) && selected.some(practiceFormula)) continue;
    if (selected.filter(({ doc }) => opts.survey && !group ? doc.group === candidate.doc.group : doc.id === candidate.doc.id).length >= perDocument) continue;
    selected.push(candidate);
    if (selected.length === 6) break;
  }
  const limit = maxExcerptChars ?? 850;
  const evidence = selected.map(({ page, doc, questionAt }) => ({
    text: questionAt >= 0 ? excerpt(page.text.slice(questionAt), [], limit) : excerpt(page.text, words, limit),
    source: { documentId: doc.id, page: page.page, label: doc.title + " · p. " + page.page },
  }));
  if (isOrdinaryAsk && evidence.length) {
    // Keep the strongest page matches, then use the last slot for missing terms
    // that would otherwise fall outside their local excerpts.
    const anchors = evidence.slice(0, 5);
    const covered = new Set(anchors.flatMap(({ text }) => tokens(text)));
    const missing = words.filter((term) => !covered.has(term));
    let supplemental: (typeof evidence)[number] | undefined;
    let bestScore = 0;
    if (missing.length) {
      const missingIds = missing.map((term) => index.termIds.get(term)).filter((id): id is number => id !== undefined);
      for (const candidate of relevant.slice(0, 32)) {
        if (practiceFormula(candidate)) continue;
        const { page, doc, score } = candidate;
        if (!missingIds.some((id) => pageHasTermId(page.terms, id))) continue;
        const sameDoc = anchors.filter(({ source }) => source.documentId === doc.id);
        if (sameDoc.length >= 3 && !sameDoc.some(({ source }) => source.page === page.page)) continue;
        for (const text of overlappingPassages(page.text, Math.min(limit, 560))) {
          const terms = new Set(tokens(text));
          const novel = missing.filter((term) => terms.has(term));
          if (!novel.length) continue;
          const passageScore = novel.reduce((sum, term) => sum + weight(term), 0) * 2 +
            words.filter((term) => terms.has(term)).reduce((sum, term) => sum + weight(term), 0) + score * 0.3;
          if (passageScore <= bestScore) continue;
          bestScore = passageScore;
          supplemental = { text, source: { documentId: doc.id, page: page.page, label: doc.title + " · p. " + page.page } };
        }
      }
    }
    if (supplemental) evidence.splice(5, 1, supplemental);
  }
  return result(semantic ? "hybrid" : "lexical", evidence.map((entry, i) => ({ id: "S" + (i + 1), ...entry })));
}

type WorkspaceCandidatePage = {
  course: string;
  documentId: string;
  page: number;
  purpose: string;
  text: string;
  rankScore: number;
};

type WorkspaceEvidenceResult = {
  source: Source;
  text: string;
  score: number;
};

function parseRequestedPage(query: string) {
  const value = Number(/\b(?:page|slide|p\.)\s*#?\s*(\d{1,4})\b/i.exec(query)?.[1]);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function workspaceQueryVector(embedding: { alias: string; values: number[] } | undefined) {
  return embedding?.alias === model && embedding.values.length >= requestedDimensions
    ? Array.from(embedding.values.slice(0, requestedDimensions))
    : undefined;
}

async function fetchPracticePages(course: string, documentIds: string[], signal: AbortSignal): Promise<Corpus["pages"]> {
  if (!documentIds.length) return [];
  const { data, error } = await waitForRead(
    database()
      .from("pages")
      .select("documentId:document_id,page,purpose,text:body")
      .eq("course", course)
      .in("document_id", documentIds)
      .in("purpose", ["practice", "key"])
      .order("document_id")
      .order("page"),
    signal,
  );
  if (error || !data) throw new FinalsError("Course index unavailable.", 503);
  return data as Corpus["pages"];
}

async function fetchSinglePage(course: string, documentId: string, page: number, signal: AbortSignal): Promise<WorkspaceCandidatePage[]> {
  const { data, error } = await waitForRead(
    database()
      .from("pages")
      .select("documentId:document_id,page,purpose,text:body")
      .eq("course", course)
      .eq("document_id", documentId)
      .eq("page", page)
      .limit(1),
    signal,
  );
  if (error || !data) throw new FinalsError("Course index unavailable.", 503);
  return data.map((row) => ({
    course,
    documentId: String(row.documentId),
    page: Number(row.page),
    purpose: String(row.purpose),
    text: String(row.text),
    rankScore: 0,
  }));
}

async function fetchSelectedPagesFallback(
  course: string,
  documentIds: string[],
  allowedPurposes: string[] | undefined,
  signal: AbortSignal,
): Promise<WorkspaceCandidatePage[]> {
  if (!documentIds.length) return [];
  const purposesFilter = allowedPurposes ?? [...DEFAULT_SEARCH_PURPOSES];
  const { data, error } = await waitForRead(
    database()
      .from("pages")
      .select("documentId:document_id,page,purpose,text:body")
      .eq("course", course)
      .in("document_id", documentIds)
      .in("purpose", purposesFilter)
      .order("document_id")
      .order("page")
      .limit(16),
    signal,
  );
  if (error || !data) throw new FinalsError("Course index unavailable.", 503);
  return data.map((row) => ({
    course,
    documentId: String(row.documentId),
    page: Number(row.page),
    purpose: String(row.purpose),
    text: String(row.text),
    rankScore: 0,
  }));
}

async function workspaceHybridCandidates(
  courseIds: string[],
  queryText: string,
  vector: number[] | undefined,
  docs: string[] | undefined,
  allowedPurposes: string[] | undefined,
  limitCount: number,
  signal: AbortSignal,
): Promise<WorkspaceCandidatePage[]> {
  if (!courseIds.length) return [];
  const keywords = ftsQuery(ftsTerms(queryText).slice(0, 16));
  if (!keywords && !vector) return [];
  const client = database();
  const { data, error } = await waitForRead(
    client.rpc("workspace_hybrid_search", {
      course_ids: courseIds,
      keywords,
      query_vector: vector ?? null,
      doc_ids: docs ?? null,
      limit_count: limitCount,
      ...(allowedPurposes ? { allowed_purposes: allowedPurposes } : {}),
    }),
    signal,
  );
  if (!error) {
    return ((data ?? []) as Array<{
      course: string;
      document_id: string;
      page: number;
      purpose: string;
      body: string;
      score: number;
    }>).map((row) => ({
      course: String(row.course),
      documentId: String(row.document_id),
      page: Number(row.page),
      purpose: String(row.purpose),
      text: String(row.body),
      rankScore: Number(row.score) || 0,
    }));
  }
  // Fallback when workspace_hybrid_search has not been applied yet: call
  // hybrid_search and fetch only the matched (document_id, page) rows.
  const missingRpc = error.code === "PGRST202" || /workspace_hybrid_search/i.test(error.message ?? "");
  if (!missingRpc) throw new FinalsError("Course index unavailable.", 503);
  const perCourseLimit = Math.max(10, Math.min(60, Math.ceil(limitCount / courseIds.length)));
  const perCourse = await Promise.all(
    courseIds.map(async (courseId) => {
      const hybrid = await waitForRead(
        client.rpc("hybrid_search", {
          course_id: courseId,
          keywords,
          query_vector: vector ?? null,
          doc_ids: docs ?? null,
          limit_count: perCourseLimit,
          ...(allowedPurposes ? { allowed_purposes: allowedPurposes } : {}),
        }),
        signal,
      );
      if (hybrid.error) throw new FinalsError("Course index unavailable.", 503);
      const hits = (hybrid.data ?? []) as Array<{ document_id: string; page: number; score: number }>;
      if (!hits.length) return [] as WorkspaceCandidatePage[];
      const hitScores = new Map<string, number>();
      const docSet = new Set<string>();
      const pageSet = new Set<number>();
      for (const hit of hits) {
        const docId = String(hit.document_id);
        const pageNo = Number(hit.page);
        hitScores.set(docId + ":" + pageNo, Number(hit.score) || 0);
        docSet.add(docId);
        pageSet.add(pageNo);
      }
      const pageRows = await waitForRead(
        client
          .from("pages")
          .select("documentId:document_id,page,purpose,text:body")
          .eq("course", courseId)
          .in("document_id", [...docSet])
          .in("page", [...pageSet]),
        signal,
      );
      if (pageRows.error || !pageRows.data) throw new FinalsError("Course index unavailable.", 503);
      const matched: WorkspaceCandidatePage[] = [];
      for (const row of pageRows.data) {
        const docId = String(row.documentId);
        const pageNo = Number(row.page);
        const rankScore = hitScores.get(docId + ":" + pageNo);
        if (rankScore === undefined) continue;
        matched.push({
          course: courseId,
          documentId: docId,
          page: pageNo,
          purpose: String(row.purpose),
          text: String(row.text),
          rankScore,
        });
      }
      return matched;
    }),
  );
  return perCourse.flat();
}

function rankWorkspaceCandidates(
  scope: CorpusScope,
  candidates: WorkspaceCandidatePage[],
  terms: string[],
  selected: ReadonlySet<string> | undefined,
  requestedPage: number,
  hint: boolean,
): WorkspaceEvidenceResult[] {
  const documents = new Map(scope.data.documents.map((document) => [document.id, document]));
  const titles = new Map(scope.data.documents.map((document) => [document.id, new Set(tokens(document.title))]));
  const teaching = candidates
    .flatMap((page) => {
      const document = documents.get(page.documentId);
      if (
        !document ||
        page.purpose === "noncontent" ||
        !page.text.trim() ||
        (hint && (page.purpose === "key" || document.kind.endsWith("-key"))) ||
        (selected
          ? !selected.has(page.documentId)
          : !finalTeachingPage(scope.data, page.documentId, page.page) ||
            ["exam", "exam-key", "assignment-key", "scope-guide"].includes(document.kind))
      ) {
        return [];
      }
      if (selected?.size === 1 && requestedPage && page.page !== requestedPage) return [];
      const title = titles.get(document.id)!;
      const pageTerms = new Set(tokens(page.text));
      const headLower = page.text.slice(0, 48).toLowerCase();
      let score = page.rankScore * 140;
      let hits = 0;
      for (const term of terms) {
        if (pageTerms.has(term)) {
          score += 1;
          hits++;
        }
        if (title.has(term)) score += 0.3;
        if (terms.length <= 3 && headLower.includes(term) && term.length > 4) score += 1;
      }
      score += (hits * hits) / Math.max(terms.length, 1);
      if (requestedPage === page.page && (selected || score > 0)) score += 12;
      if (!score && !selected) return [];
      return [{ page, document, score }];
    })
    .sort((a, b) => b.score - a.score || a.page.page - b.page.page);
  const counts = new Map<string, number>();
  return teaching
    .filter(({ document }) => {
      const count = counts.get(document.id) ?? 0;
      counts.set(document.id, count + 1);
      return count < (selected ? 8 : 4);
    })
    .slice(0, selected ? 16 : 10)
    .map(({ page, document, score }) => ({
      score,
      text: excerpt(page.text, terms, 1250),
      source: { documentId: document.id, page: page.page, label: document.title + " · p. " + page.page },
    }));
}

// The site-wide workspace searches PostgreSQL directly without populating or
// evicting the course tutor's decoded-index cache.
export async function retrieveWorkspaceCourseEvidence(
  scope: CorpusScope, query: string, selected: ReadonlySet<string> | undefined,
  embedding: { alias: string; values: number[] } | undefined, signal: AbortSignal,
  tutorPrompt?: string,
  knownRevision?: string | null,
) {
  signal.throwIfAborted();
  const required = await manifestDigest(scope.data);
  const requestedPage = parseRequestedPage(query);
  const revision = knownRevision !== undefined
    ? knownRevision ?? undefined
    : await waitForRead(currentCorpusRevision(scope.course, required), signal);
  if (!revision) throw new FinalsError("Course index unavailable.", 503);
  const documents = new Map(scope.data.documents.map((document) => [document.id, document]));
  const hint = /\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt ?? query);
  // A named practice item is different from a general search of the
  // teaching slides. Fetch only the target booklet/key pages from PostgreSQL.
  const reference = tutorPrompt && !selected ? inferredPracticeReference(tutorPrompt) : undefined;
  let exact: Evidence[] = [];
  if (reference?.question) {
    const includeKey = reference.wantsKey && !/\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt!);
    const targetDocIds = (includeKey
      ? [examDocumentId(reference.version), examDocumentId(reference.version, true)]
      : [examDocumentId(reference.version)]).filter((id) => documents.has(id));
    const [examQuestions, practicePages] = await Promise.all([
      waitForRead(loadCourseExam(scope.course, reference.version, scope.data), signal).catch(() => undefined),
      fetchPracticePages(scope.course, targetDocIds, signal),
    ]);
    signal.throwIfAborted();
    exact = practiceQuestion({ pages: practicePages }, scope, reference.version, reference.question, {
      includeKey,
      wantsKey: reference.wantsKey,
      physicalOnly: true,
      examQuestions,
    });
  }
  const searchQuery = exact.length ? [query, ...exact.map(({ text }) => text)].join(" ") : query;
  const terms = askTerms(searchQuery).slice(0, 24);
  const selectedDocs = selected ? [...selected] : undefined;
  const allowedPurposes = selectedDocs
    ? selectedSearchPurposes(selectedDocs.map((id) => documents.get(id)?.kind), hint)
    : undefined;
  let candidates: WorkspaceCandidatePage[];
  if (selected?.size === 1 && requestedPage > 0) {
    const [singleDocId] = selected;
    candidates = documents.has(singleDocId)
      ? await fetchSinglePage(scope.course, singleDocId, requestedPage, signal)
      : [];
  } else {
    candidates = await workspaceHybridCandidates(
      [scope.course],
      searchQuery,
      workspaceQueryVector(embedding),
      selectedDocs,
      allowedPurposes,
      selected ? 60 : 40,
      signal,
    );
    if (!candidates.length && selectedDocs?.length) {
      candidates = await fetchSelectedPagesFallback(scope.course, selectedDocs, allowedPurposes, signal);
    }
  }
  const passages = rankWorkspaceCandidates(scope, candidates, terms, selected, requestedPage, hint);
  return [...exact.map(({ source, text }) => ({ source, text, score: 100 })), ...passages];
}

// Execute unselected multi-course site-wide search in one bounded PostgreSQL
// hybrid query across all validated courses without touching the index cache.
export async function retrieveWorkspaceMultiCourseEvidence(
  scopes: readonly CorpusScope[],
  query: string,
  embedding: { alias: string; values: number[] } | undefined,
  signal: AbortSignal,
  tutorPrompt?: string,
): Promise<Map<string, WorkspaceEvidenceResult[]>> {
  signal.throwIfAborted();
  const result = new Map<string, WorkspaceEvidenceResult[]>();
  if (!scopes.length) return result;
  const requestedPage = parseRequestedPage(query);
  const terms = askTerms(query).slice(0, 24);
  const hint = /\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt ?? query);
  const candidates = await workspaceHybridCandidates(
    scopes.map((scope) => scope.course),
    query,
    workspaceQueryVector(embedding),
    undefined,
    undefined,
    Math.min(100, Math.max(40, scopes.length * 12)),
    signal,
  );
  const byCourse = new Map<string, WorkspaceCandidatePage[]>();
  for (const candidate of candidates) {
    const list = byCourse.get(candidate.course);
    if (list) list.push(candidate);
    else byCourse.set(candidate.course, [candidate]);
  }
  for (const scope of scopes) {
    result.set(
      scope.course,
      rankWorkspaceCandidates(scope, byCourse.get(scope.course) ?? [], terms, undefined, requestedPage, hint),
    );
  }
  return result;
}

// Keep lecture order and page boundaries intact. Search rankings are inappropriate
// here: the author needs the surrounding material as well as the citation.
export async function lecturePages(scope: CorpusScope, objectives: CourseData["objectives"], ids: string[] | undefined, signal: AbortSignal) {
  const { data } = scope;
  const topics = new Set(objectives.map(o => o.topic));
  const linked = new Set(objectives.flatMap(o => o.evidencePages?.map(p => p.documentId) ?? []));
  const docs = new Map(data.documents.filter(d =>
    !["exam", "exam-key", "assignment-key", "scope-guide"].includes(d.kind) &&
    (ids?.length ? ids.includes(d.id) : topics.has(d.group) || linked.has(d.id))
  ).map(d => [d.id, d]));
  const manifest = await manifestDigest(data);
  const revision = await waitForRead(currentCorpusRevision(scope.course, manifest), signal);
  const unavailable = () => new FinalsError("Full lecture text is temporarily unavailable. Resume when the index is ready.", 503);
  if (!revision) throw unavailable();

  // Exam generation needs every selected page in order, but no search ranking.
  // Avoid tokenizing the whole course (including exam keys) on a cold Worker.
  const client = database();
  const documentIds = [...docs.keys()];
  const count = [...docs.values()].reduce((n, doc) => n + doc.pages, 0);
  const batches = await waitForRead(Promise.all(Array.from({ length: Math.ceil(count / 500) }, async (_, i) => {
    const { data: rows, error } = await client.from("pages")
      .select("documentId:document_id,page,purpose,text:body")
      .eq("course", scope.course).in("document_id", documentIds)
      .order("document_id").order("page").range(i * 500, i * 500 + 499);
    if (error || !rows) throw unavailable();
    return rows as Corpus["pages"];
  })), signal);
  const rows = batches.flat();
  if (rows.length !== count || await waitForRead(currentCorpusRevision(scope.course, manifest), signal) !== revision)
    throw unavailable();
  const pages: Evidence[] = [];
  for (const p of rows) {
    const doc = docs.get(p.documentId);
    if (!doc || !p.text.trim() || !finalTeachingPage(data, doc.id, p.page) ||
        ("purpose" in p && ["practice", "key", "noncontent"].includes(String(p.purpose)))) continue;
    pages.push({ id: "S" + (pages.length + 1), text: p.text,
      source: { documentId: doc.id, page: p.page, label: doc.title + " · p. " + p.page } });
  }
  return { pages, revision };
}
