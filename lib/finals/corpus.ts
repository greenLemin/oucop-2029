import {admitProviderCall,releaseProviderCall,type AdmissionInput} from "./ai-admission";
import { edition, editionPages } from "./editions";
import { findCourse } from "./catalog";
import { z } from "zod";
import { bucket, config, FinalsError, isFinalsError } from "./db";
import { askTerms, findEvidence, tokens, excerpt, overlappingPassages } from "./evidence";
import { fileAvailable } from "./files";
import { examDocumentId, isMockVersion, practiceVersionIn } from "./premade";
import { finalTeachingPage } from "./final-scope";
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
const embeddingEndpoint = config.FINALS_EMBEDDING_ENDPOINT?.trim() || "https://litellm.lib.ou.edu/v1/embeddings";
const requestedDimensions = Math.max(128, Math.min(1_024,
  Number.parseInt(config.FINALS_EMBEDDING_DIMENSIONS ?? "512", 10) || 512));
function shortDigest(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
const embeddingNamespace = model.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") +
  "-" + requestedDimensions + "-" + shortDigest([embeddingEndpoint, model, requestedDimensions, "text-page-v2"].join("\n"));
const batchSize = 32;
const maxEmbeddingPageChars = 1_800;
const maxCorpusBytes = 9_000_000;
const purposes = ["teaching", "reference", "formula", "practice", "key", "noncontent"] as const;
const pageSchema = z.object({
  documentId: z.string(), page: z.number().int().positive(), text: z.string().max(80_000), purpose: z.enum(purposes),
});
const schema = z.object({
  course: z.string(), documents: z.array(z.object({ id: z.string(), sha256: z.string(), pages: z.number().int() })),
  pages: z.array(pageSchema),
});
type Corpus = z.infer<typeof schema>;
type SearchPage = Corpus["pages"][number] & { terms: Set<string>; lower: string };
type Index = { revision: string; manifest?: string; documents: number; pages: SearchPage[]; frequencies: Map<string, number> };
const cache = new Map<string, { index: Index; until: number }>();
const vectorCache = new Map<string, { revision: string; value: Float32Array | null; until: number }>();
let queryEmbeddingCooldownUntil = 0;
const root = (course: string) => "finals-index/" + course + "/";
const corpusKey = (course: string) => root(course) + "corpus.json";
const vectorKey = (course: string, revision: string) => root(course) + revision + "/" + embeddingNamespace + "-vectors.bin";
const draftVectorKey = (course: string, revision: string) => root(course) + revision + "/" + embeddingNamespace + "-draft.bin";

async function hashBytes(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function manifestDigest(data: CourseData) {
  const identity = [...data.documents].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  return hashBytes(new TextEncoder().encode(JSON.stringify(identity)));
}

// Apply only to the exact preceding R2 catalog. A fresh full import takes precedence.
async function readCorpus(course: string, head = false) {
  const object = head ? await bucket().head(corpusKey(course)) : await bucket().get(corpusKey(course));
  const update = edition(course);
  const previous = object?.customMetadata;
  const patch = update && previous?.manifest === update.before && previous.revision ? update : undefined;
  if (!object) return null;
  return {
    size: object.size,
    customMetadata: patch ? { manifest: patch.after, revision: await hashBytes(new TextEncoder().encode(previous?.revision + patch.after)) } : previous,
    async json(): Promise<Corpus> {
      const base = await (object as R2ObjectBody).json<Corpus>();
      if (!patch || base.course !== course) return base;
      const data = findCourse(course)!.data;
      if (await manifestDigest(data) !== patch.after) throw new Error("Mismatched course edition");
      return { course, documents: data.documents.map(({id, sha256, pages}) => ({id, sha256, pages})),
        pages: [...base.pages.filter(p => !Object.hasOwn(patch.files, p.documentId)), ...editionPages(data, patch)] };
    },
  };
}

async function currentCorpusRevision(course: string, manifest: string) {
  const object = await readCorpus(course, true);
  if (object && object.size <= maxCorpusBytes && object.customMetadata?.manifest === manifest)
    return object.customMetadata.revision || undefined;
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
  const normalize = (text: string) => text.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const expected = normalize(quote);
  if (!expected) return false;
  try {
    const manifest = await manifestDigest(scope.data);
    const revision = await waitForRead(currentCorpusRevision(scope.course, manifest), signal);
    if (!revision) return false;
    const index = await waitForRead(getIndex(scope.course, manifest, revision), signal);
    signal?.throwIfAborted();
    const page = index?.pages.find((entry) => entry.documentId === source.documentId && entry.page === source.page);
    return Boolean(page && !["noncontent", "practice", "key"].includes(page.purpose) && normalize(page.text).includes(expected));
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
    const bundled = scope.customOnly ? undefined : scope.data.pages.find(({ documentId, page }) =>
      documentId === source.documentId && page === source.page);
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
  await bucket().put(corpusKey(scope.course), bytes, { customMetadata: { revision, manifest }, httpMetadata: { contentType: "application/json" } });
  cache.delete(scope.course);
  vectorCache.delete(scope.course);
  return { documents: originals.size, pages: pageKeys.size, revision };
}

async function getIndex(course: string, manifest?: string, currentRevision?: string): Promise<Index | null> {
  const prior = cache.get(course);
  if (prior && prior.until > Date.now() && (!manifest || prior.index.manifest === manifest) &&
    (!currentRevision || prior.index.revision === currentRevision)) return prior.index;
  const object = await readCorpus(course);
  const revision = object?.customMetadata?.revision;
  if (!object || !revision || object.size > maxCorpusBytes || (manifest && object.customMetadata?.manifest !== manifest) ||
    (currentRevision && revision !== currentRevision)) return null;
  const corpus = await object.json();
  if (corpus.course !== course) return null;
  const frequencies = new Map<string, number>();
  const pages = corpus.pages.map((page) => {
    const terms = new Set(tokens(page.text));
    for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    return { ...page, terms, lower: page.text.toLowerCase() };
  });
  const index = { revision, manifest: object.customMetadata?.manifest, documents: corpus.documents.length, pages, frequencies };
  cache.set(course, { index, until: Date.now() + 30_000 });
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
  const secret = config.STUDY_AI_API_KEY?.trim();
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
  if (!endpoint || !config.STUDY_AI_API_KEY?.trim()) return unavailable;
  try {
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: "Bearer " + config.STUDY_AI_API_KEY.trim(), Accept: "application/json" },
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
  if(!config.STUDY_AI_API_KEY?.trim()||config.FINALS_LIVE_AI==="false"||(timeoutMs<=10_000&&queryEmbeddingCooldownUntil>Date.now()))throw new EmbeddingError();
  const lease=await admitProviderCall(user);
  try{return await requestEmbeddings(input,signal,timeoutMs)}finally{await releaseProviderCall(lease).catch(()=>{})}
}
async function requestEmbeddings(input: string[], signal: AbortSignal|undefined, timeoutMs:number): Promise<EmbeddingResult> {
  signal?.throwIfAborted();
  if (config.FINALS_LIVE_AI === "false" || !config.STUDY_AI_API_KEY?.trim()) throw new EmbeddingError();
  const query = timeoutMs <= 10_000;
  if (query && queryEmbeddingCooldownUntil > Date.now()) throw new EmbeddingError();
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(embeddingEndpoint, {
      method: "POST", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: "Bearer " + config.STUDY_AI_API_KEY.trim(), "Content-Type": "application/json" },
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

type Progress = { next: number; dimensions: number };
function readProgress(object: R2Object | null): Progress | null {
  const next = Number(object?.customMetadata?.next);
  const dimensions = Number(object?.customMetadata?.dimensions);
  return Number.isInteger(next) && next > 0 && Number.isInteger(dimensions) && dimensions >= 128 && dimensions <= 1_024
    ? { next, dimensions } : null;
}

export async function corpusStatus(course: string) {
  const index = await getIndex(course);
  if (!index) return null;
  const vector = await bucket().head(vectorKey(course, index.revision));
  const current = vector ? null : readProgress(await bucket().head(draftVectorKey(course, index.revision)));
  return {
    documents: index.documents, pages: index.pages.length, searchable: index.pages.filter(({ text, purpose }) => text.trim() && purpose !== "noncontent").length,
    embedded: vector ? index.pages.length : current?.next ?? 0, vectorReady: Boolean(vector),
  };
}

export async function indexEmbeddingBatch(course: string) {
  const index = await getIndex(course);
  if (!index) throw new FinalsError("Import the course corpus first.");
  const target = vectorKey(course, index.revision);
  if (await bucket().head(target)) return corpusStatus(course);
  const key = draftVectorKey(course, index.revision);
  const draft = await bucket().get(key);
  const current = readProgress(draft);
  const start = current?.next ?? 0;
  try {
    if (start < index.pages.length) {
      const pages = index.pages.slice(start, start + batchSize);
      const { vectors: values } = await embeddings(pages.map((page) =>
        page.text.replace(/\s+/g, " ").slice(0, maxEmbeddingPageChars) || "Blank course page."));
      const dimensions = values[0].length;
      if (values.some(({ length }) => length !== dimensions) || current && current.dimensions !== dimensions) throw new EmbeddingError();
      const previous = draft ? new Float32Array(await draft.arrayBuffer()) : new Float32Array();
      if (previous.length !== start * dimensions) throw new EmbeddingError();
      const batch = new Float32Array((start + pages.length) * dimensions);
      batch.set(previous);
      values.forEach((value, i) => batch.set(value, (start + i) * dimensions));
      const next = start + pages.length;
      // A conditional write keeps concurrent owner requests from stepping backwards.
      const saved = await bucket().put(key, batch.buffer, {
        onlyIf: draft ? { etagMatches: draft.etag } : { etagDoesNotMatch: "*" },
        customMetadata: { next: String(next), dimensions: String(dimensions) },
      });
      return saved ? { embedded: next, pages: index.pages.length, vectorReady: false } : corpusStatus(course);
    }
    if (!current || !draft) throw new EmbeddingError();
    const destination = await draft.arrayBuffer();
    if (destination.byteLength !== index.pages.length * current.dimensions * Float32Array.BYTES_PER_ELEMENT) throw new EmbeddingError();
    await bucket().put(target, destination, {
      customMetadata: { model, dimensions: String(current.dimensions) },
    });
    vectorCache.delete(course);
    return corpusStatus(course);
  } catch (error) {
    if (isFinalsError(error)) throw error;
    const status = error instanceof EmbeddingError && error.status;
    throw new FinalsError("OU embeddings are unavailable" + (status ? " (HTTP " + status + ")" : "") + ". Full-text search remains active.", 503);
  }
}

async function semanticQuery(course: string, index: Index, query: string, signal?: AbortSignal, identity?:AdmissionInput) {
  signal?.throwIfAborted();
  const prior = vectorCache.get(course);
  let value = prior?.value ?? null;
  if (!prior || prior.revision !== index.revision || prior.until < Date.now()) {
    const object = await waitForRead(bucket().get(vectorKey(course, index.revision)), signal);
    value = object ? new Float32Array(await waitForRead(object.arrayBuffer(), signal)) : null;
    vectorCache.set(course, { value, revision: index.revision, until: Date.now() + 30_000 });
  }
  signal?.throwIfAborted();
  if (!value || !query.trim()) return null;
  const dimensions = value.length / index.pages.length;
  if (dimensions < 128 || dimensions > 1_024 || !Number.isInteger(dimensions)) return null;
  const { vectors: [vector] } = await embeddings([query.slice(0, 1100)], signal, 6_000,identity);
  if (vector.length !== dimensions) return null;
  const vectors = value;
  return (pageIndex: number) => {
    const start = pageIndex * dimensions;
    let score = 0;
    for (let i = 0; i < dimensions; i++) score += vectors[start + i] * vector[i];
    return Math.max(0, score - 0.22) * 12;
  };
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
  const proof = (text: string) => text.normalize("NFKC").toLowerCase().replace(/-\s*\n\s*/g, "").replace(/\s+/g, "");
  const expected = proof(rationale);
  if (!expected) return;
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
    if (proof(boundary < 0 ? section : section.slice(0, boundary)).includes(expected)) {
      return { documentId: document.id, page: page.page, label: document.title + " · p. " + page.page };
    }
    if (boundary >= 0) break;
  }
}

function practiceQuestion(
  index: Pick<Corpus, "pages">, scope: CorpusScope, version: string, question: string,
  { includeKey, wantsKey, maxExcerptChars, physicalOnly }: {
    includeKey: boolean; wantsKey: boolean; maxExcerptChars?: number; physicalOnly: boolean;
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
  const item = scope.data.exams[version]?.find((entry) => entry.number === number);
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
  function result(strategy: "bundled" | "lexical" | "hybrid" | "exact" | "empty", evidence: Evidence[]) {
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
  // Exam generation may fall back to bundled text and then to the verifier
  // backed general-knowledge path. Tutor and materials views still require
  // a current source index because they present citations directly.
  const requiresCurrentIndex = courseAsk || (scope.customOnly && purpose === "materials");
  const manifest = requiresCurrentIndex || purpose==="generation" ? await manifestDigest(scope.data) : undefined;
  const currentRevision = courseAsk && manifest
    ? await waitForRead(currentCorpusRevision(scope.course, manifest), signal).catch(() => undefined) : undefined;
  const index = courseAsk && !currentRevision ? null : await waitForRead(getIndex(scope.course, manifest, currentRevision), signal).catch(() => null);
  signal?.throwIfAborted();
  if (!index) {
    if (courseAsk) {
      console.warn("finals_retrieval_unavailable", { course: scope.course, purpose, elapsedMs: Date.now() - started });
      throw new FinalsError("Course materials are still being prepared. You can open your saved exams from Practice.", 503);
    }
    if (requiresCurrentIndex) throw new FinalsError("Course materials are still being prepared. Your saved exams are available.", 503);
    if (question && !inferReference) return result("empty", []);
    return result("bundled", findEvidence(scope.data, query, topic, opts.survey, {
      maxExcerptChars,
      includeDocument: (doc) => (!opts.documentIds?.length||opts.documentIds.includes(doc.id)) && (purpose!=="generation"||!["exam","exam-key","scope-guide"].includes(doc.kind)) && (includeAssignmentKeys || doc.kind !== "assignment-key") &&
        (purpose !== "materials" || !opts.materialsGroup || doc.group === opts.materialsGroup),
      includePage: ({ documentId, page }) => (!activeTeaching || finalTeachingPage(scope.data, documentId, page)) &&
        (!lectureDocs || lectureDocs.has(documentId) && (!Number.isFinite(requestedPage) || page === requestedPage)),
    }));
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
    const exact = practiceQuestion(index, scope, variant, question, { includeKey: allowKey, wantsKey, maxExcerptChars, physicalOnly: ownerAsk });
    if (exact.length || !inferReference) return result("exact", exact);
  }
  const semantic = purpose === "materials" || variant || !words.length
    ? null
    : await semanticQuery(scope.course, index, query, signal,scope.user?{user:scope.user,clientIp:scope.clientIp,pool:scope.anonymous?"anonymous":"learner"}:undefined).catch(() => null);
  signal?.throwIfAborted();
  const weight = (term: string) => Math.log(1 + index.pages.length / (2 + (index.frequencies.get(term) ?? 0)));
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
    const hits = words.filter((term) => page.terms.has(term));
    const objectiveMatches = objectiveTerms ? [...objectiveTerms].filter((term) => page.terms.has(term) && weight(term) > 1.55) : [];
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
      for (const candidate of relevant.slice(0, 32)) {
        if (practiceFormula(candidate)) continue;
        const { page, doc, score } = candidate;
        if (!missing.some((term) => page.terms.has(term))) continue;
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

// The site-wide workspace searches one existing index at a time without
// populating the course tutor's decoded-index cache.
export async function retrieveWorkspaceCourseEvidence(
  scope: CorpusScope, query: string, selected: ReadonlySet<string> | undefined,
  embedding: { alias: string; values: number[] } | undefined, signal: AbortSignal,
  tutorPrompt?: string,
) {
  signal.throwIfAborted();
  const required = await manifestDigest(scope.data);
  const requestedPage=Number(/\b(?:page|slide|p\.)\s*#?\s*(\d{1,4})\b/i.exec(query)?.[1]);
  const revision=await waitForRead(currentCorpusRevision(scope.course,required),signal);
  const corpus=revision?await waitForRead(getIndex(scope.course,required,revision),signal):null;
  if(!corpus){
    // Only the catalog's own versioned text can be used during index downtime.
    return findEvidence(scope.data,query,undefined,false,{
      includeDocument:d=>(!selected||selected.has(d.id))&&!["exam","exam-key","assignment-key","scope-guide"].includes(d.kind),
      includePage:p=>(!requestedPage||selected?.size!==1||p.page===requestedPage)&&finalTeachingPage(scope.data,p.documentId,p.page),maxExcerptChars:1250
    }).map(({source,text},i)=>({source,text,score:6-i}));
  }

  // A named practice item is different from a general search of the
  // teaching slides. Use the exact booklet and key from this same corpus.
  const reference = tutorPrompt && !selected ? inferredPracticeReference(tutorPrompt) : undefined;
  const exact = reference?.question ? practiceQuestion(corpus, scope, reference.version, reference.question, {
    includeKey: reference.wantsKey && !/\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt!),
    wantsKey: reference.wantsKey, physicalOnly: true,
  }) : [];
  const terms = askTerms([query, ...exact.map(({ text }) => text)].join(" ")).slice(0, 24);
  const documents = new Map(scope.data.documents.map((document) => [document.id, document]));
  let vector: Float32Array | undefined;
  let values: Float32Array | undefined;
  if (revision && embedding?.alias === model && embedding.values.length >= requestedDimensions) {
    const stored = await waitForRead(bucket().get(vectorKey(scope.course, revision)), signal);
    if (stored?.size === corpus.pages.length * requestedDimensions * 4) {
      vector = Float32Array.from(embedding.values.slice(0, requestedDimensions));
      const norm = Math.hypot(...vector) || 1;
      for (let i = 0; i < vector.length; i++) vector[i] /= norm;
      values = new Float32Array(await waitForRead(stored.arrayBuffer(), signal));
    }
  }

  const hint=/\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt??query);
  const weights=new Map(terms.map(term=>[term,Math.min(5,Math.log(1+corpus.pages.length/(1+(corpus.frequencies.get(term)??0))))]));
  const titles=new Map(scope.data.documents.map(d=>[d.id,new Set(tokens(d.title))]));
  const teaching = corpus.pages.flatMap((page, i) => {
    const document = documents.get(page.documentId);
    if (!document || page.purpose === "noncontent" || !page.text.trim() ||
        (hint&&(page.purpose==="key"||document.kind.endsWith("-key")))||
        (selected ? !selected.has(page.documentId) :
          !finalTeachingPage(scope.data, page.documentId, page.page)||["exam","exam-key","assignment-key","scope-guide"].includes(document.kind))) return [];
    if(selected?.size===1&&requestedPage&&page.page!==requestedPage)return [];
    const title=titles.get(document.id)!;
    let score=0,hits=0;
    for(const term of terms){
      const weight=weights.get(term)!;
      if(page.terms.has(term)){score+=weight;hits++;}
      if(title.has(term))score+=0.3*weight;
      if(terms.length<=3&&page.lower.slice(0,48).includes(term)&&term.length>4)score+=weight;
    }
    score+=hits*hits/Math.max(terms.length,1);
    if(requestedPage===page.page&&(selected||score>0))score+=12;
    if (values && vector) {
      let similarity = 0;
      for (let j = 0; j < vector.length; j++) similarity += values[i * vector.length + j] * vector[j];
      score += Math.max(0, similarity - 0.26) * 8;
    }
    if (!score && !selected) return [];
    return [{ page, document, score }];
  }).sort((a, b) => b.score - a.score);
  const counts=new Map<string,number>();
  const passages=teaching.filter(({document})=>{
    const count=counts.get(document.id)??0;
    counts.set(document.id,count+1);
    return count<(selected?8:4);
  }).sort((a,b)=>b.score-a.score).slice(0,selected?16:10).map(({ page, document, score }) => ({
    score,
    text: excerpt(page.text, terms, 1250),
    source: { documentId: document.id, page: page.page, label: document.title + " · p. " + page.page },
  }));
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
  const index = await waitForRead(getIndex(scope.course, manifest), signal).catch(() => null);
  signal.throwIfAborted();
  const pages: Evidence[] = [];
  for (const p of index?.pages ?? data.pages) {
    const doc = docs.get(p.documentId);
    if (!doc || !p.text.trim() || !finalTeachingPage(data, doc.id, p.page) ||
        ("purpose" in p && ["practice", "key", "noncontent"].includes(String(p.purpose)))) continue;
    pages.push({ id: "S" + (pages.length + 1), text: p.text,
      source: { documentId: doc.id, page: p.page, label: doc.title + " · p. " + p.page } });
  }
  return { pages, revision: index?.revision ?? manifest };
}
