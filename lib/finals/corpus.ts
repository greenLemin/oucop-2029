import {admitProviderCall,releaseProviderCall,type AdmissionInput} from "./ai-admission";
import { database } from "@/db";

import { z } from "zod";
import { bucket, config, FinalsError } from "./db";
import { askTerms, tokens, excerpt, overlappingPassages } from "./evidence";
import { fileAvailable } from "./files";
import {
  buildCompactIndexArtifact,
  CompactIndexCache,
  CORPUS_PURPOSES,
  decodeCompactIndex,
  forEachHeadPosting,
  forEachPosting,
  isCompactIndexArtifact,
  lexicalIndexKey,
  pageDocumentId,
  pageHasTerm,
  pageHasText,
  pageNumber,
  pagePurpose,
  serializeCompactIndex,
  termFrequency,
  type CompactIndex,
  type CompactIndexCacheStats,
} from "./lexical-index";
import { examDocumentId, isMockVersion, practiceVersionIn } from "./premade";
import { finalTeachingPage } from "./final-scope";
import { canonicalQuote, normalizedQuote, quoteMatchesSource } from "./source-quote";
import type { Evidence } from "./evidence";
import type { CourseData, Source } from "./types";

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
const maxCacheBytes = 12 * 1024 * 1024;
const pageSchema = z.object({
  documentId: z.string(), page: z.number().int().positive(), text: z.string().max(80_000), purpose: z.enum(CORPUS_PURPOSES),
});
const schema = z.object({
  course: z.string(), documents: z.array(z.object({ id: z.string(), sha256: z.string(), pages: z.number().int() })),
  pages: z.array(pageSchema),
});
type Corpus = z.infer<typeof schema>;
type FetchedPage = { documentId: string; page: number; purpose: string; text: string };
const cache = new CompactIndexCache(maxCacheBytes);
let queryEmbeddingCooldownUntil = 0;

export function indexCacheStats(): CompactIndexCacheStats {
  return cache.stats();
}

export function clearIndexCache() {
  cache.clear();
}

function quoteFilterValue(value: string) {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

async function fetchPageBodies(
  course: string,
  targets: ReadonlyArray<{ documentId: string; page: number }>,
): Promise<Map<string, FetchedPage>> {
  const unique = new Map<string, { documentId: string; page: number }>();
  for (const target of targets) {
    const key = target.documentId + ":" + target.page;
    if (!unique.has(key)) unique.set(key, target);
  }
  const items = [...unique.values()];
  const result = new Map<string, FetchedPage>();
  if (!items.length) return result;
  const client = database();
  if (items.length === 1) {
    const [{ documentId, page }] = items;
    const { data, error } = await client
      .from("pages")
      .select("documentId:document_id,page,purpose,text:body")
      .eq("course", course)
      .eq("document_id", documentId)
      .eq("page", page)
      .maybeSingle();
    if (error) throw new FinalsError("Course pages unavailable.", 503);
    if (data) result.set(data.documentId + ":" + data.page, data as FetchedPage);
    return result;
  }
  const batchSize = 40;
  const batches = await Promise.all(
    Array.from({ length: Math.ceil(items.length / batchSize) }, async (_, i) => {
      const slice = items.slice(i * batchSize, (i + 1) * batchSize);
      const filter = slice
        .map(({ documentId, page }) => `and(document_id.eq.${quoteFilterValue(documentId)},page.eq.${page})`)
        .join(",");
      const { data, error } = await client
        .from("pages")
        .select("documentId:document_id,page,purpose,text:body")
        .eq("course", course)
        .or(filter);
      if (error || !data) throw new FinalsError("Course pages unavailable.", 503);
      return data as FetchedPage[];
    }),
  );
  for (const rows of batches) {
    for (const row of rows) result.set(row.documentId + ":" + row.page, row);
  }
  return result;
}
async function hashBytes(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function manifestDigest(data: CourseData) {
  const identity = [...data.documents].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  return hashBytes(new TextEncoder().encode(JSON.stringify(identity)));
}

async function readCorpusMeta(course: string): Promise<{ manifest: string; revision: string } | null> {
  const { data, error } = await database().from("courses").select("manifest,revision").eq("id", course).maybeSingle();
  if (error) throw new FinalsError("Course index unavailable.", 503);
  if (!data) return null;
  return { manifest: String(data.manifest), revision: String(data.revision) };
}

async function readCorpusFromDb(course: string): Promise<Corpus> {
  const client = database();
  const { data: documents, error } = await client.from("documents").select("id,sha256,pages").eq("course", course);
  if (error || !documents) throw Error("Missing documents");
  const total = documents.reduce((sum, d) => sum + d.pages, 0);
  const groups = await Promise.all(Array.from({ length: Math.ceil(total / 500) }, async (_, i) => {
    const { data, error } = await client.from("pages").select("documentId:document_id,page,purpose,text:body").eq("course", course)
      .order("document_id").order("page").range(i * 500, i * 500 + 499);
    if (error || !data) throw Error("Missing pages");
    return data;
  }));
  const pages = groups.flat();
  if (pages.length !== total) throw Error("Incomplete index");
  return { course, documents, pages };
}

async function currentCorpusRevision(course: string, manifest: string) {
  const meta = await readCorpusMeta(course);
  if (meta && meta.manifest === manifest) return meta.revision || undefined;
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
    const { data: page, error } = await waitForRead(
      Promise.resolve(
        database()
          .from("pages")
          .select("purpose,text:body")
          .eq("course", scope.course)
          .eq("document_id", source.documentId)
          .eq("page", source.page)
          .maybeSingle(),
      ),
      signal,
    );
    signal?.throwIfAborted();
    if (error || !page) return false;
    return Boolean(!["noncontent", "practice", "key"].includes(page.purpose) && quoteMatchesSource(page.text, quote));
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function questionTeachingPages(scope: CorpusScope, sources: Source[], query: string, signal?: AbortSignal): Promise<Evidence[]> {
  const candidates = sources.slice(0, 12).flatMap((source) => {
    const doc = scope.data.documents.find(({ id }) => id === source.documentId);
    if (!source.page || !doc || ["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind) ||
        !finalTeachingPage(scope.data, source.documentId, source.page)) return [];
    return [{ source, documentId: source.documentId, page: source.page }];
  });
  const manifest = await manifestDigest(scope.data);
  const revision = candidates.length
    ? await waitForRead(currentCorpusRevision(scope.course, manifest), signal).catch(() => undefined)
    : undefined;
  const fetched = revision
    ? await waitForRead(fetchPageBodies(scope.course, candidates), signal).catch(() => new Map<string, FetchedPage>())
    : new Map<string, FetchedPage>();
  const words = tokens(query);
  return candidates.flatMap(({ source, documentId, page: pageNum }) => {
    const page = fetched.get(documentId + ":" + pageNum);
    const bundled = scope.customOnly ? undefined : scope.data.pages.find(({ documentId: id, page }) =>
      id === documentId && page === pageNum);
    const text = page && !["noncontent", "practice", "key"].includes(page.purpose) ? page.text : bundled?.text;
    return text ? [{ id: "", source, text: excerpt(text, words, 1450) }] : [];
  }).slice(0, 4);
}

function waitForRead<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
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
    const files = await Promise.all(scope.data.documents.map((document) => fileAvailable(scope.course, document)));
    if (files.some((available) => !available))
      throw new FinalsError("Upload all matching course PDFs before activating the course index.", 409);
    if (!corpus.pages.some(({ text, purpose }) => purpose !== "noncontent" && text.trim()))
      throw new FinalsError("The course index must contain searchable teaching material.");
  }
  const bytes = new TextEncoder().encode(JSON.stringify(corpus));
  const revision = await hashBytes(bytes);
  const manifest = await manifestDigest(scope.data);
  const artifact = buildCompactIndexArtifact({
    course: scope.course,
    revision,
    manifest,
    documents: corpus.documents.length,
    pages: corpus.pages,
  });
  await bucket().put(lexicalIndexKey(scope.course, revision), serializeCompactIndex(artifact), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { course: scope.course, revision, manifest },
  });
  const {error}=await database().rpc("replace_corpus",{course_id:scope.course,expected_manifest:manifest,new_revision:revision,items:corpus.pages});
  if(error)throw new FinalsError("Course update failed.",503);
  cache.delete(scope.course);
  return { documents: originals.size, pages: pageKeys.size, revision };
}

async function getIndex(course: string, manifest?: string, currentRevision?: string): Promise<CompactIndex | null> {
  const prior = cache.get(course, manifest, currentRevision);
  if (prior) return prior;

  const meta = manifest && currentRevision
    ? { manifest, revision: currentRevision }
    : await readCorpusMeta(course);
  if (!meta || !meta.revision || (manifest && meta.manifest !== manifest) ||
      (currentRevision && meta.revision !== currentRevision)) return null;

  // If the cache entry's TTL elapsed without a revision change, reuse it directly.
  const unchanged = cache.peek(course, meta.manifest, meta.revision);
  if (unchanged) return unchanged;

  const r2Key = lexicalIndexKey(course, meta.revision);
  try {
    const r2Object = await bucket().get(r2Key);
    if (r2Object && r2Object.size <= maxCorpusBytes) {
      const parsed: unknown = await r2Object.json();
      if (isCompactIndexArtifact(parsed) && parsed.course === course &&
          parsed.revision === meta.revision && parsed.manifest === meta.manifest) {
        const index = decodeCompactIndex(parsed);
        cache.set(course, index);
        return index;
      }
    }
  } catch {
    // Fall back to PostgreSQL if the R2 lexical artifact is missing or unreadable.
  }

  // Explicit fallback to PostgreSQL: build the compact index and discard page bodies immediately.
  const corpus = await readCorpusFromDb(course);
  if (corpus.course !== course) return null;
  const artifact = buildCompactIndexArtifact({
    course,
    revision: meta.revision,
    manifest: meta.manifest,
    documents: corpus.documents.length,
    pages: corpus.pages,
  });
  const index = decodeCompactIndex(artifact);
  cache.set(course, index);
  const store = bucket();
  if (store && typeof store.put === "function") {
    void Promise.resolve(store.put(r2Key, serializeCompactIndex(artifact), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { course, revision: meta.revision, manifest: meta.manifest },
    })).catch(() => {});
  }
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
    const response = await fetch(endpoint, {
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
  try{return await requestEmbeddings(input,signal,timeoutMs)}finally{await releaseProviderCall(lease).catch(()=>{})}
}
async function requestEmbeddings(input: string[], signal: AbortSignal|undefined, timeoutMs:number): Promise<EmbeddingResult> {
  signal?.throwIfAborted();
  if (config.FINALS_LIVE_AI === "false" || !config.OU_LITELLM_API_KEY?.trim()) throw new EmbeddingError();
  const query = timeoutMs <= 10_000;
  if (query && queryEmbeddingCooldownUntil > Date.now()) throw new EmbeddingError();
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(embeddingEndpoint, {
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
  const meta = await readCorpusMeta(course);
  if (!meta?.revision) return null;
  const client = database();
  const [documents, pages, searchable, total, pending] = await Promise.all([
    client.from("documents").select("id", { count: "exact", head: true }).eq("course", course),
    client.from("pages").select("page", { count: "exact", head: true }).eq("course", course),
    client.from("pages").select("page", { count: "exact", head: true }).eq("course", course)
      .neq("purpose", "noncontent").filter("body", "match", "\\S"),
    client.from("chunks").select("id", { count: "exact", head: true }).eq("course", course),
    client.from("chunks").select("id", { count: "exact", head: true }).eq("course", course).is("embedding", null),
  ]);
  if (documents.count === null || pages.count === null || searchable.count === null ||
      total.count === null || pending.count === null) throw new FinalsError("Index unavailable.", 503);
  return {
    documents: documents.count,
    pages: pages.count,
    searchable: searchable.count,
    chunks: total.count,
    embedded: total.count - pending.count,
    vectorReady: total.count > 0 && !pending.count,
  };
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

async function hybridRanks(course:string,index:CompactIndex,query:string,vector?:number[],docs?:string[]) {
  const {data,error}=await database().rpc("hybrid_search",{course_id:course,keywords:askTerms(query).slice(0,16).join(" OR "),
    query_vector:vector??null,doc_ids:docs??null,limit_count:60});
  if(error||!data?.length)return null;
  const scores=new Map<string,number>();
  for(const hit of data)scores.set(hit.document_id+":"+hit.page,Number(hit.score)*140);
  return (i:number)=>scores.get(pageDocumentId(index,i)+":"+pageNumber(index,i))??0;
}

async function semanticQuery(course:string,index:CompactIndex,query:string,signal?:AbortSignal,identity?:AdmissionInput) {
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
  const { data: pages, error } = await waitForRead(
    Promise.resolve(
      database()
        .from("pages")
        .select("page,text:body")
        .eq("course", scope.course)
        .eq("document_id", document.id)
        .eq("purpose", "key")
        .order("page"),
    ),
    signal,
  ).catch(() => ({ data: null, error: true }));
  signal?.throwIfAborted();
  if (error || !pages?.length) return;
  const heading = questionLabel(Number(normalized.question));
  const next = questionLabel(Number(normalized.question) + 1);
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

async function practiceQuestion(
  scope: CorpusScope, version: string, question: string,
  { includeKey, wantsKey, maxExcerptChars, physicalOnly, signal }: {
    includeKey: boolean; wantsKey: boolean; maxExcerptChars?: number; physicalOnly: boolean; signal?: AbortSignal;
  },
) {
  const number = Number(question);
  const header = questionLabel(number);
  const next = questionLabel(number + 1);
  const keyHeading = /^[ \t]*(?:correct answer|answer and rationale)\b[ \t:]*/im;
  const evidence: Evidence[] = [];
  const add = (page: FetchedPage, title: string, text: string) => {
    if (text.trim()) evidence.push({
      id: "S" + (evidence.length + 1), text: excerpt(text, [], maxExcerptChars ?? text.length),
      source: { documentId: page.documentId, page: page.page, label: title + " · p. " + page.page },
    });
  };
  const book = examDocumentId(version);
  const key = examDocumentId(version, true);
  const item = scope.data.exams[version]?.find((entry) => entry.number === number);
  const documentIds = (includeKey ? wantsKey ? [key, book] : [book, key] : [book])
    .filter((id) => scope.data.documents.some((doc) => doc.id === id));
  if (!documentIds.length) return evidence;
  const { data: fetchedPages, error } = await waitForRead(
    Promise.resolve(
      database()
        .from("pages")
        .select("documentId:document_id,page,purpose,text:body")
        .eq("course", scope.course)
        .in("document_id", documentIds)
        .in("purpose", ["key", "practice"])
        .order("document_id")
        .order("page"),
    ),
    signal,
  );
  signal?.throwIfAborted();
  if (error || !fetchedPages?.length) return evidence;
  const byDoc = new Map<string, FetchedPage[]>();
  for (const row of fetchedPages as FetchedPage[]) {
    let list = byDoc.get(row.documentId);
    if (!list) {
      list = [];
      byDoc.set(row.documentId, list);
    }
    list.push(row);
  }
  for (const id of documentIds) {
    const document = scope.data.documents.find((entry) => entry.id === id);
    if (!document) continue;
    const pages = byDoc.get(id) ?? [];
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
    if (!ownerAsk && scope.course === "pharmaceutical-care-i-health-module" && wantsKey) {
      const item = scope.data.exams[variant]?.find(({ number }) => number === Number(question));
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
    const exact = await practiceQuestion(scope, variant, question, { includeKey: allowKey, wantsKey, maxExcerptChars, physicalOnly: ownerAsk, signal });
    if (exact.length || !inferReference) return result("exact", exact);
  }
  const semantic = purpose === "materials" || variant || !words.length
    ? null
    : await semanticQuery(scope.course, index, query, signal,scope.user?{user:scope.user,clientIp:scope.clientIp,pool:scope.anonymous?"anonymous":"learner"}:undefined).catch(() => null);
  signal?.throwIfAborted();
  const pageCount = index.pageCount;
  const weight = (term: string) => Math.log(1 + pageCount / (2 + termFrequency(index, term)));
  const wantsMatzkeResult = isOrdinaryAsk && scope.course === "pharmacokinetics" && /\bmatzke\b/i.test(query) &&
    /\b(?:worked|example|schedule)\b/i.test(query) && /\b(?:dose|daily|amount|schedule|deliver|result)\b/i.test(query);
  const numberedQuestion = question ? questionLabel(Number(question)) : null;
  const versionTitle = variant && !isMockVersion(variant) ? new RegExp("\\b(?:version\\s*|v)" + variant.slice(1) + "\\b", "i") : null;

  // Stage 1: Score page ordinals against the compact in-memory inverted index.
  const wordScore = new Float64Array(pageCount);
  const wordHits = new Uint16Array(pageCount);
  for (const term of words) {
    const w = weight(term);
    forEachPosting(index, term, (ordinal) => {
      wordScore[ordinal] += w;
      wordHits[ordinal] += 1;
    });
  }
  const objScore = objectiveTerms ? new Float64Array(pageCount) : null;
  const objHits = objectiveTerms ? new Uint16Array(pageCount) : null;
  if (objectiveTerms && objScore && objHits) {
    for (const term of objectiveTerms) {
      const w = weight(term);
      if (w > 1.55) {
        forEachPosting(index, term, (ordinal) => {
          objScore[ordinal] += w;
          objHits[ordinal] += 1;
        });
      }
    }
  }
  const matzkePages = wantsMatzkeResult ? new Uint8Array(pageCount) : null;
  if (matzkePages) {
    forEachPosting(index, "matzke", (ordinal) => { matzkePages[ordinal] = 1; });
  }

  type ScoredCandidate = {
    ordinal: number;
    documentId: string;
    page: number;
    purpose: string;
    doc: CourseData["documents"][number];
    score: number;
    questionAt: number;
    versionMatch: boolean;
    maybeMatzke: boolean;
  };
  const relevant: ScoredCandidate[] = [];
  for (let i = 0; i < pageCount; i++) {
    const documentId = pageDocumentId(index, i);
    const pageNum = pageNumber(index, i);
    const pageKind = pagePurpose(index, i);
    const doc = docs.get(documentId);
    if (!doc || !pageHasText(index, i) || pageKind === "noncontent") continue;
    if (opts.documentIds?.length && !opts.documentIds.includes(doc.id)) continue;
    if (purpose === "materials" && opts.materialsGroup && doc.group !== opts.materialsGroup) continue;
    if (lectureDocs && (!lectureDocs.has(doc.id) || (Number.isFinite(requestedPage) && pageNum !== requestedPage))) continue;
    if (activeTeaching && !finalTeachingPage(scope.data, doc.id, pageNum)) continue;
    if ((purpose === "generation" || courseAsk) && doc.kind === "scope-guide") continue;
    if (courseAsk && doc.kind === "exam") continue;
    if (doc.kind === "assignment-key" && !includeAssignmentKeys) continue;
    if (doc.kind === "exam-key" && !allowKey) continue;
    const key = pageKind === "key" || doc.kind === "exam-key" && pageKind !== "formula";
    const practice = key || pageKind === "practice" || doc.kind === "exam" && pageKind !== "formula";
    const versionMatch = Boolean(variant && practice && (doc.id === examDocumentId(variant, key) ||
      (!doc.id.startsWith("mock-") && versionTitle?.test(doc.title))));
    const verified = verifiedPages.has(documentId + ":" + pageNum);
    if (group && doc.group !== group && !versionMatch && !lectureDocs && !verified) continue;
    if (key && !allowKey || practice && !versionMatch && !(inferReference && !variant && wantsKey)) continue;
    if (teachingOnly && pageKind === "formula" && (doc.kind === "exam" || doc.kind === "exam-key")) continue;
    const meaning = semantic?.(i) ?? 0;
    const anchor = anchorPages.has(documentId + ":" + pageNum);
    if (purpose === "generation" && objectiveTerms && !(objHits?.[i] ?? 0) && !verified && meaning < 2) continue;
    if (!wordHits[i] && !opts.survey && !versionMatch && !verified && !anchor && !lectureDocs && meaning < 2) continue;
    const score = wordScore[i] + (objScore?.[i] ?? 0) +
      meaning + (pageKind === "teaching" ? 1 : 0) + (versionMatch ? 24 : 0) + (versionMatch && wantsKey && key ? 14 : 0) +
      (verified ? 50 : 0) + (anchor ? 85 : 0);
    relevant.push({
      ordinal: i,
      documentId,
      page: pageNum,
      purpose: pageKind,
      doc,
      score,
      questionAt: -1,
      versionMatch,
      maybeMatzke: Boolean(matzkePages?.[i]),
    });
  }
  relevant.sort((a, b) => b.score - a.score || a.page - b.page);

  // Stage 2: Fetch bodies from PostgreSQL only for shortlisted candidates.
  const fetchedBodies = new Map<string, FetchedPage>();
  const ensureBodies = async (targets: ReadonlyArray<{ documentId: string; page: number }>) => {
    const missingTargets = targets.filter(({ documentId, page }) => !fetchedBodies.has(documentId + ":" + page));
    if (!missingTargets.length) return;
    const loaded = await waitForRead(fetchPageBodies(scope.course, missingTargets), signal);
    signal?.throwIfAborted();
    for (const [k, v] of loaded) fetchedBodies.set(k, v);
  };

  if (wantsMatzkeResult || (numberedQuestion && relevant.some((c) => c.versionMatch))) {
    const refineTargets = relevant.filter((c) => c.maybeMatzke || (numberedQuestion && c.versionMatch));
    if (refineTargets.length) {
      await ensureBodies(refineTargets);
      for (const candidate of refineTargets) {
        const text = fetchedBodies.get(candidate.documentId + ":" + candidate.page)?.text ?? "";
        if (numberedQuestion && candidate.versionMatch) {
          candidate.questionAt = text.search(numberedQuestion);
          if (candidate.questionAt >= 0) candidate.score += 30;
        }
        // The Matzke worked example spans several nearly identical slides; prefer
        // its completed calculation when the student asks for the worked result.
        if (wantsMatzkeResult && candidate.maybeMatzke && /\bmatzke\b/i.test(text)) {
          const workedText = text.normalize("NFKC");
          if (/\bcalculated\s*(?:\|\s*)?daily\s+dose\b/i.test(workedText) && /\bdeliver\s+as\b/i.test(workedText)) {
            candidate.score += 25;
          }
        }
      }
      relevant.sort((a, b) => b.score - a.score || a.page - b.page);
    }
  }

  const selected: ScoredCandidate[] = [];
  const perDocument = opts.survey && !group ? 2 : lectureDocs?.size === 1 ? 6 : 3;
  const practiceFormula = ({ doc, purpose: pageKind }: ScoredCandidate) => doc.kind === "exam" && pageKind === "formula";
  for (const candidate of relevant) {
    if (isOrdinaryAsk && practiceFormula(candidate) && selected.some(practiceFormula)) continue;
    if (selected.filter(({ doc }) => opts.survey && !group ? doc.group === candidate.doc.group : doc.id === candidate.doc.id).length >= perDocument) continue;
    selected.push(candidate);
    if (selected.length === 6) break;
  }

  await ensureBodies(selected);
  const limit = maxExcerptChars ?? 850;
  const evidence = selected.flatMap(({ documentId, page, doc, questionAt }) => {
    const text = fetchedBodies.get(documentId + ":" + page)?.text;
    if (!text) return [];
    return [{
      text: questionAt >= 0 ? excerpt(text.slice(questionAt), [], limit) : excerpt(text, words, limit),
      source: { documentId: doc.id, page, label: doc.title + " · p. " + page },
    }];
  });
  if (isOrdinaryAsk && evidence.length) {
    // Keep the strongest page matches, then use the last slot for missing terms
    // that would otherwise fall outside their local excerpts.
    const anchors = evidence.slice(0, 5);
    const covered = new Set(anchors.flatMap(({ text }) => tokens(text)));
    const missing = words.filter((term) => !covered.has(term));
    let supplemental: (typeof evidence)[number] | undefined;
    let bestScore = 0;
    if (missing.length) {
      const supplementalCandidates = relevant.slice(0, 32).filter((candidate) => {
        if (practiceFormula(candidate)) return false;
        if (!missing.some((term) => pageHasTerm(index, term, candidate.ordinal))) return false;
        const sameDoc = anchors.filter(({ source }) => source.documentId === candidate.doc.id);
        return !(sameDoc.length >= 3 && !sameDoc.some(({ source }) => source.page === candidate.page));
      });
      await ensureBodies(supplementalCandidates);
      for (const candidate of supplementalCandidates) {
        const { documentId, page, doc, score } = candidate;
        const body = fetchedBodies.get(documentId + ":" + page)?.text;
        if (!body) continue;
        for (const text of overlappingPassages(body, Math.min(limit, 560))) {
          const terms = new Set(tokens(text));
          const novel = missing.filter((term) => terms.has(term));
          if (!novel.length) continue;
          const passageScore = novel.reduce((sum, term) => sum + weight(term), 0) * 2 +
            words.filter((term) => terms.has(term)).reduce((sum, term) => sum + weight(term), 0) + score * 0.3;
          if (passageScore <= bestScore) continue;
          bestScore = passageScore;
          supplemental = { text, source: { documentId: doc.id, page, label: doc.title + " · p. " + page } };
        }
      }
    }
    if (supplemental) evidence.splice(5, 1, supplemental);
  }
  return result(semantic ? "hybrid" : "lexical", evidence.map((entry, i) => ({ id: "S" + (i + 1), ...entry })));
}

// The site-wide workspace scores compact in-memory inverted indexes and fetches
// only the winning page bodies from PostgreSQL.
export async function retrieveWorkspaceCourseEvidence(
  scope: CorpusScope, query: string, selected: ReadonlySet<string> | undefined,
  embedding: { alias: string; values: number[] } | undefined, signal: AbortSignal,
  tutorPrompt?: string,
) {
  signal.throwIfAborted();
  const required = await manifestDigest(scope.data);
  const requestedPage = Number(/\b(?:page|slide|p\.)\s*#?\s*(\d{1,4})\b/i.exec(query)?.[1]);
  const revision = await waitForRead(currentCorpusRevision(scope.course, required), signal);
  const corpus = revision ? await waitForRead(getIndex(scope.course, required, revision), signal) : null;
  if (!corpus) throw new FinalsError("Course index unavailable.", 503);
  // A named practice item is different from a general search of the
  // teaching slides. Use the exact booklet and key from this same corpus.
  const reference = tutorPrompt && !selected ? inferredPracticeReference(tutorPrompt) : undefined;
  const exact = reference?.question ? await practiceQuestion(scope, reference.version, reference.question, {
    includeKey: reference.wantsKey && !/\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt!),
    wantsKey: reference.wantsKey, physicalOnly: true, signal,
  }) : [];
  const terms = askTerms([query, ...exact.map(({ text }) => text)].join(" ")).slice(0, 24);
  const documents = new Map(scope.data.documents.map((document) => [document.id, document]));
  const ranks = await hybridRanks(scope.course, corpus, query, embedding?.alias === model && embedding.values.length >= requestedDimensions
    ? Array.from(embedding.values.slice(0, requestedDimensions)) : undefined, selected ? [...selected] : undefined).catch(() => null);
  const hint = /\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt ?? query);
  const pageCount = corpus.pageCount;
  const weights = new Map(terms.map((term) => [term, Math.min(5, Math.log(1 + pageCount / (1 + termFrequency(corpus, term))))]));
  const titleScores = new Map(scope.data.documents.map((d) => {
    const titleTerms = new Set(tokens(d.title));
    let total = 0;
    for (const term of terms) {
      if (titleTerms.has(term)) total += 0.3 * weights.get(term)!;
    }
    return [d.id, total];
  }));

  // Stage 1: Score page ordinals against the compact inverted index.
  const termScore = new Float64Array(pageCount);
  const termHits = new Uint16Array(pageCount);
  const headScore = terms.length <= 3 ? new Float64Array(pageCount) : null;
  for (const term of terms) {
    const w = weights.get(term)!;
    forEachPosting(corpus, term, (ordinal) => {
      termScore[ordinal] += w;
      termHits[ordinal] += 1;
    });
    if (headScore && term.length > 4) {
      forEachHeadPosting(corpus, term, (ordinal) => {
        headScore[ordinal] += w;
      });
    }
  }

  const termDivisor = Math.max(terms.length, 1);
  const teaching: Array<{ documentId: string; page: number; document: CourseData["documents"][number]; score: number }> = [];
  for (let i = 0; i < pageCount; i++) {
    const documentId = pageDocumentId(corpus, i);
    const pageNum = pageNumber(corpus, i);
    const pageKind = pagePurpose(corpus, i);
    const document = documents.get(documentId);
    if (!document || pageKind === "noncontent" || !pageHasText(corpus, i) ||
        (hint && (pageKind === "key" || document.kind.endsWith("-key"))) ||
        (selected ? !selected.has(documentId) :
          !finalTeachingPage(scope.data, documentId, pageNum) || ["exam", "exam-key", "assignment-key", "scope-guide"].includes(document.kind))) continue;
    if (selected?.size === 1 && requestedPage && pageNum !== requestedPage) continue;
    const hits = termHits[i];
    let score = termScore[i] + (titleScores.get(document.id) ?? 0) + (headScore?.[i] ?? 0);
    score += hits * hits / termDivisor;
    if (requestedPage === pageNum && (selected || score > 0)) score += 12;
    score += ranks?.(i) ?? 0;
    if (!score && !selected) continue;
    teaching.push({ documentId, page: pageNum, document, score });
  }
  teaching.sort((a, b) => b.score - a.score);

  const counts = new Map<string, number>();
  const winners = teaching.filter(({ document }) => {
    const count = counts.get(document.id) ?? 0;
    counts.set(document.id, count + 1);
    return count < (selected ? 8 : 4);
  }).sort((a, b) => b.score - a.score).slice(0, selected ? 16 : 10);

  // Stage 2: Fetch body text from PostgreSQL only for the top winning pages.
  const bodies = await waitForRead(fetchPageBodies(scope.course, winners), signal);
  signal.throwIfAborted();
  const passages = winners.flatMap(({ documentId, page, document, score }) => {
    const text = bodies.get(documentId + ":" + page)?.text;
    if (!text) return [];
    return [{
      score,
      text: excerpt(text, terms, 1250),
      source: { documentId: document.id, page, label: document.title + " · p. " + page },
    }];
  });
  return [...exact.map(({ source, text }) => ({ source, text, score: 100 })), ...passages];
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
  const revision = await waitForRead(currentCorpusRevision(scope.course, manifest), signal).catch(() => undefined);
  signal?.throwIfAborted();
  if (!revision) throw new FinalsError("Full lecture text is temporarily unavailable. Resume when the index is ready.", 503);
  const pages: Evidence[] = [];
  const docIds = [...docs.keys()];
  if (!docIds.length) return { pages, revision };
  const client = database();
  const batchSize = 500;
  for (let offset = 0; ; offset += batchSize) {
    const { data: rows, error } = await waitForRead(
      Promise.resolve(
        client
          .from("pages")
          .select("documentId:document_id,page,purpose,text:body")
          .eq("course", scope.course)
          .in("document_id", docIds)
          .not("purpose", "in", '("practice","key","noncontent")')
          .order("document_id")
          .order("page")
          .range(offset, offset + batchSize - 1),
      ),
      signal,
    );
    signal?.throwIfAborted();
    if (error || !rows) throw new FinalsError("Full lecture text is temporarily unavailable. Resume when the index is ready.", 503);
    for (const p of rows as FetchedPage[]) {
      const doc = docs.get(p.documentId);
      if (!doc || !p.text.trim() || !finalTeachingPage(data, doc.id, p.page) ||
          ["practice", "key", "noncontent"].includes(String(p.purpose))) continue;
      pages.push({
        id: "S" + (pages.length + 1),
        text: p.text,
        source: { documentId: doc.id, page: p.page, label: doc.title + " · p. " + p.page },
      });
    }
    if (rows.length < batchSize) break;
  }
  return { pages, revision };
}
