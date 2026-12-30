import {admitProviderCall,releaseProviderCall,type AdmissionInput} from "./ai-admission";
import { logInfo, logWarn } from "../observability/logger";
import {settleCleanup} from "../worker-context";
import { database } from "@/db";

import { z } from "zod";
import { loadCourseExam } from "./catalog";
import { config, bucket, FinalsError } from "./db";
import { readUtf8Text } from "../ai-transport";
import { trackedFetch } from "../subrequest-budget";
import { askTerms, ftsTerms, tokens, excerpt, overlappingPassageWindows, tokenSpansInCompact } from "./evidence";
import { ftsQuery } from "../fts-query";
import {
  DEFAULT_SEARCH_PURPOSES,
  FULL_SELECTED_SEARCH_PURPOSES,
  HINT_SELECTED_SEARCH_PURPOSES,
  selectedSearchPurposes,
} from "./search-purposes";
import { availableFiles } from "./files";
import { examDocumentId, isMockVersion, practiceVersionIn } from "./premade";
import { finalTeachingPage } from "./final-scope";
import { DEFAULT_MIN_QUOTE_LENGTH, quoteMatchesSource, validNormalizedQuote } from "./source-quote";
import type { Evidence } from "./evidence";
import type { CourseData, Question, Source } from "./types";

type CorpusScope = { user?:string; clientIp?:string; anonymous?:boolean; course: string; data: CourseData; customOnly?: boolean };
type PracticeReference = { version: string; question?: string; wantsKey?: boolean };
type RetrievalOptions = {
  survey?: boolean;
  purpose?: "tutor" | "generation" | "materials" | "hint" | "teaching" | "course-ask";
  practiceReference?: PracticeReference;
  anchorSources?: Source[];
  maxExcerptChars?: number;
  signal?: AbortSignal;
  materialsGroup?: string;
  documentIds?: string[];
};
export const DEFAULT_EMBEDDING_MODEL = "Qwen3 VL Embedding 8B";
const model = config.FINALS_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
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
type PagePurpose = (typeof purposes)[number];
type PageRow = { documentId: string; page: number; purpose: PagePurpose; text: string; score: number; semanticSimilarity: number | null };
type WorkspacePageRow = PageRow & { course: string };
type CandidatePage = PageRow & { terms: Set<string>; headLower: string };
type PageKey = { documentId: string; page: number };
type WorkspaceEvidenceResult = { source: Source; text: string; score: number };
const SEMANTIC_SIMILARITY_BASELINE = 0.22;
const SEMANTIC_MEANING_SCALE = 12;
const MIN_SEMANTIC_MEANING = 2;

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

async function hashBytes(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type ManifestDigestCacheEntry = {
  documents: CourseData["documents"];
  length: number;
  promise: Promise<string>;
};

const manifestDigestCache = new WeakMap<CourseData, ManifestDigestCacheEntry>();

export function manifestDigest(data: CourseData) {
  const cached = manifestDigestCache.get(data);
  if (cached && cached.documents === data.documents && cached.length === data.documents.length) {
    return cached.promise;
  }
  const identity = [...data.documents].sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  const promise = hashBytes(new TextEncoder().encode(JSON.stringify(identity)));
  const entry: ManifestDigestCacheEntry = {
    documents: data.documents,
    length: data.documents.length,
    promise,
  };
  manifestDigestCache.set(data, entry);
  promise.catch(() => {
    if (manifestDigestCache.get(data) === entry) {
      manifestDigestCache.delete(data);
    }
  });
  return promise;
}

function normalizePageRow(raw: Record<string, unknown>): PageRow | null {
  const documentId = typeof raw.document_id === "string"
    ? raw.document_id
    : typeof raw.documentId === "string"
      ? raw.documentId
      : "";
  const page = Number(raw.page);
  const purpose = typeof raw.purpose === "string" && (purposes as readonly string[]).includes(raw.purpose)
    ? raw.purpose as PagePurpose
    : null;
  const text = typeof raw.body === "string"
    ? raw.body
    : typeof raw.text === "string"
      ? raw.text
      : null;
  if (!documentId || !Number.isInteger(page) || page < 1 || !purpose || text === null) return null;
  const score = Number(raw.score ?? 0);
  const rawSemantic = raw.semantic_similarity ?? raw.semanticSimilarity;
  const parsedSemantic = typeof rawSemantic === "number"
    ? rawSemantic
    : typeof rawSemantic === "string" && rawSemantic.trim() !== ""
      ? Number(rawSemantic)
      : NaN;
  return {
    documentId,
    page,
    purpose,
    text,
    score: Number.isFinite(score) ? score : 0,
    semanticSimilarity: Number.isFinite(parsedSemantic) ? parsedSemantic : null,
  };
}

function normalizePageRows(rows: unknown): PageRow[] {
  if (!Array.isArray(rows)) return [];
  const result: PageRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const normalized = normalizePageRow(row as Record<string, unknown>);
    if (normalized) result.push(normalized);
  }
  return result;
}

function normalizeWorkspacePageRows(rows: unknown): WorkspacePageRow[] {
  if (!Array.isArray(rows)) return [];
  const result: WorkspacePageRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const course = typeof record.course === "string" ? record.course : "";
    const normalized = normalizePageRow(record);
    if (course && normalized) result.push({ ...normalized, course });
  }
  return result;
}

function buildCandidates(rows: PageRow[], totalCorpusPages: number) {
  const frequencies = new Map<string, number>();
  const pages: CandidatePage[] = rows.map((row) => {
    const terms = new Set(tokens(row.text));
    for (const term of terms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    return { ...row, terms, headLower: row.text.slice(0, 48).toLowerCase() };
  });
  return {
    pages,
    totalPages: Math.max(totalCorpusPages, pages.length, 1),
    termFrequency: (term: string) => frequencies.get(term) ?? 0,
  };
}

function documentAllowedInFinalScope(data: CourseData, documentId: string) {
  if (!data.finalScope) return true;
  const allowed = data.finalScope.teaching[documentId];
  return allowed === true || (Array.isArray(allowed) && allowed.length > 0);
}

function parseRequestedPage(query: string) {
  const value = Number(/\b(?:page|slide|p\.)\s*#?\s*(\d{1,4})\b/i.exec(query)?.[1]);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export function workspaceQueryVector(embedding: { alias: string; values: number[] } | undefined) {
  if (!embedding) return undefined;
  if (embedding.alias !== model) {
    logWarn("finals_workspace_embedding_alias_mismatch", {
      chatAlias: embedding.alias,
      corpusModel: model,
    });
    return undefined;
  }
  return embedding.values.length >= requestedDimensions
    ? Array.from(embedding.values.slice(0, requestedDimensions))
    : undefined;
}

async function fetchExactPage(
  course: string,
  documentId: string,
  page: number,
  signal?: AbortSignal,
): Promise<PageRow | null> {
  signal?.throwIfAborted();
  let query = database()
    .from("pages")
    .select("document_id,page,purpose,body")
    .eq("course", course)
    .eq("document_id", documentId)
    .eq("page", page);
  if (signal) query = query.abortSignal(signal);
  const { data, error } = await query.maybeSingle();
  signal?.throwIfAborted();
  if (error) throw new FinalsError("Course index unavailable.", 503);
  if (!data || typeof data !== "object") return null;
  return normalizePageRow(data as Record<string, unknown>);
}

async function fetchPagesByKeys(
  course: string,
  keys: PageKey[],
  signal?: AbortSignal,
): Promise<PageRow[]> {
  signal?.throwIfAborted();
  if (!keys.length) return [];
  let query = database().rpc("corpus_pages_by_keys", {
    course_id: course,
    page_keys: keys,
  });
  if (signal) query = query.abortSignal(signal);
  const { data, error } = await query;
  signal?.throwIfAborted();
  if (error) throw new FinalsError("Course index unavailable.", 503);
  return normalizePageRows(data);
}

const DOCUMENT_PAGE_BATCH_SIZE = 1000;
const LECTURE_PAGE_BATCH_SIZE = 500;
const EXCLUDED_LECTURE_PURPOSES = "(practice,key,noncontent)";

export async function fetchDocumentPages(
  course: string,
  documentIds: string[],
  allowedPurposes: readonly string[],
  signal?: AbortSignal,
): Promise<PageRow[]> {
  signal?.throwIfAborted();
  if (!documentIds.length || !allowedPurposes.length) return [];
  const client = database();
  const rows: PageRow[] = [];
  for (let offset = 0; ; offset += DOCUMENT_PAGE_BATCH_SIZE) {
    signal?.throwIfAborted();
    let query = client
      .from("pages")
      .select("document_id,page,purpose,body")
      .eq("course", course);
    query = documentIds.length === 1
      ? query.eq("document_id", documentIds[0])
      : query.in("document_id", documentIds);
    query = allowedPurposes.length === 1
      ? query.eq("purpose", allowedPurposes[0])
      : query.in("purpose", [...allowedPurposes]);
    query = documentIds.length === 1
      ? query.order("page")
      : query.order("document_id").order("page");
    query = query.range(offset, offset + DOCUMENT_PAGE_BATCH_SIZE - 1);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    signal?.throwIfAborted();
    if (error) throw new FinalsError("Course index unavailable.", 503);
    const batch = Array.isArray(data) ? data : [];
    rows.push(...normalizePageRows(batch));
    if (batch.length < DOCUMENT_PAGE_BATCH_SIZE) break;
  }
  return rows;
}

async function searchCandidatePages(input: {
  course: string;
  keywords: string;
  vector?: number[];
  docIds?: string[];
  limit: number;
  allowedPurposes?: string[];
  extraPages?: PageKey[];
  requestedPage?: number;
  includeScopedFallback?: boolean;
  respectFinalScope?: boolean;
  signal?: AbortSignal;
}): Promise<PageRow[]> {
  input.signal?.throwIfAborted();
  const { allowedPurposes } = input;
  let query = database().rpc("search_course_pages", {
    course_id: input.course,
    keywords: input.keywords,
    query_vector: input.vector ?? null,
    doc_ids: input.docIds ?? null,
    limit_count: input.limit,
    ...(allowedPurposes ? { allowed_purposes: allowedPurposes } : {}),
    extra_pages: input.extraPages ?? [],
    requested_page: input.requestedPage ?? null,
    include_scoped_fallback: Boolean(input.includeScopedFallback),
    respect_final_scope: input.respectFinalScope ?? true,
  });
  if (input.signal) query = query.abortSignal(input.signal);
  const { data, error } = await query;
  input.signal?.throwIfAborted();
  if (error) throw new FinalsError("Course index unavailable.", 503);
  return normalizePageRows(data);
}

async function surveyCandidatePages(input: {
  course: string;
  docIds?: string[];
  allowedPurposes?: string[];
  perDocLimit: number;
  totalLimit: number;
  extraPages?: PageKey[];
  respectFinalScope?: boolean;
  signal?: AbortSignal;
}): Promise<PageRow[]> {
  input.signal?.throwIfAborted();
  const { allowedPurposes } = input;
  let query = database().rpc("survey_course_pages", {
    course_id: input.course,
    doc_ids: input.docIds ?? null,
    ...(allowedPurposes ? { allowed_purposes: allowedPurposes } : {}),
    per_doc_limit: input.perDocLimit,
    total_limit: input.totalLimit,
    extra_pages: input.extraPages ?? [],
    respect_final_scope: input.respectFinalScope ?? true,
  });
  if (input.signal) query = query.abortSignal(input.signal);
  const { data, error } = await query;
  input.signal?.throwIfAborted();
  if (error) throw new FinalsError("Course index unavailable.", 503);
  return normalizePageRows(data);
}

async function workspaceHybridCandidates(input: {
  courseIds: string[];
  keywords: string;
  vector?: number[];
  docIds?: string[];
  docIdsByCourse?: ReadonlyMap<string, string[]>;
  allowedPurposes?: string[];
  requestedPage?: number;
  limit: number;
  signal: AbortSignal;
}): Promise<WorkspacePageRow[]> {
  input.signal.throwIfAborted();
  if (!input.courseIds.length || (!input.keywords && !input.vector)) return [];
  const { allowedPurposes } = input;
  let query = database().rpc("workspace_hybrid_search", {
    course_ids: input.courseIds,
    keywords: input.keywords,
    query_vector: input.vector ?? null,
    doc_ids: input.docIds ?? null,
    limit_count: input.limit,
    ...(allowedPurposes ? { allowed_purposes: allowedPurposes } : {}),
    requested_page: input.requestedPage ?? null,
  });
  query = query.abortSignal(input.signal);
  const { data, error } = await query;
  input.signal.throwIfAborted();
  if (!error) return normalizeWorkspacePageRows(data);
  const missingRpc = error.code === "PGRST202" || /workspace_hybrid_search/i.test(error.message ?? "");
  if (!missingRpc) throw new FinalsError("Course index unavailable.", 503);
  const perCourseLimit = Math.max(10, Math.min(60, Math.ceil(input.limit / input.courseIds.length)));
  const perCourse = await Promise.all(
    input.courseIds.map(async (course) => {
      const rows = await searchCandidatePages({
        course,
        keywords: input.keywords,
        vector: input.vector,
        docIds: input.docIdsByCourse?.get(course) ?? input.docIds,
        limit: perCourseLimit,
        allowedPurposes,
        requestedPage: input.requestedPage,
        respectFinalScope: true,
        signal: input.signal,
      });
      return rows.map((row) => ({ ...row, course }));
    }),
  );
  return perCourse.flat();
}

export async function currentCorpusRevisions(
  scopes: { course: string; manifest: string }[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const result = new Map<string, string>();
  if (!scopes.length) return result;
  const manifestByCourse = new Map(scopes.map(({ course, manifest }) => [course, manifest]));
  const client = database();
  let query = client
    .from("courses")
    .select("id,manifest,revision")
    .in("id", [...manifestByCourse.keys()]);
  if (signal) query = query.abortSignal(signal);
  const { data, error } = await query;
  signal?.throwIfAborted();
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

export async function currentCorpusRevision(course: string, manifest: string, signal?: AbortSignal) {
  const revisions = await currentCorpusRevisions([{ course, manifest }], signal);
  return revisions.get(course);
}

export async function fetchActiveCorpusPageText(
  scope: Pick<CorpusScope, "course" | "data">,
  documentId: string,
  page: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const manifest = await manifestDigest(scope.data);
  const revision = await currentCorpusRevision(scope.course, manifest, signal);
  if (!revision) {
    throw new FinalsError("That page is temporarily unavailable.", 503);
  }
  let query = database()
    .from("pages")
    .select("body")
    .eq("course", scope.course)
    .eq("document_id", documentId)
    .eq("page", page);
  if (signal) query = query.abortSignal(signal);
  const { data: row, error } = await query.maybeSingle();
  signal?.throwIfAborted();
  if (error) throw new FinalsError("That page is temporarily unavailable.", 503);
  return row?.body ?? "";
}

export async function generationCorpusReady(scope: CorpusScope) {
  return Boolean(await currentCorpusRevision(scope.course, await manifestDigest(scope.data)));
}

// A graded custom question may supply a quotation only from the currently
// active teaching corpus, with the same exclusions as ordinary course Ask.
export async function verifyTeachingQuotes(
  scope: CorpusScope,
  items: { source: Source; quote: string }[],
  signal?: AbortSignal,
  minQuoteLength = DEFAULT_MIN_QUOTE_LENGTH,
): Promise<boolean[]> {
  signal?.throwIfAborted();
  if (!items.length) return [];
  const documents = new Map(scope.data.documents.map((doc) => [doc.id, doc]));
  const eligible = new Array<boolean>(items.length).fill(false);
  const uniqueKeys = new Map<string, PageKey>();
  for (let i = 0; i < items.length; i++) {
    const { source, quote } = items[i];
    const document = documents.get(source.documentId);
    if (!document || ["scope-guide", "exam", "exam-key", "assignment-key"].includes(document.kind) || !source.page ||
        !finalTeachingPage(scope.data, source.documentId, source.page)) continue;
    if (!validNormalizedQuote(quote, minQuoteLength)) continue;
    eligible[i] = true;
    const key = source.documentId + ":" + source.page;
    if (!uniqueKeys.has(key)) uniqueKeys.set(key, { documentId: source.documentId, page: source.page });
  }
  if (!uniqueKeys.size) return eligible;
  try {
    const manifest = await manifestDigest(scope.data);
    const revision = await currentCorpusRevision(scope.course, manifest, signal);
    if (!revision) return items.map(() => false);
    const rows = await fetchPagesByKeys(scope.course, [...uniqueKeys.values()], signal);
    signal?.throwIfAborted();
    const byKey = new Map(rows.map((row) => [row.documentId + ":" + row.page, row]));
    return items.map(({ source, quote }, index) => {
      if (!eligible[index] || !source.page) return false;
      const page = byKey.get(source.documentId + ":" + source.page);
      return Boolean(page && !["noncontent", "practice", "key"].includes(page.purpose) && quoteMatchesSource(page.text, quote));
    });
  } catch {
    signal?.throwIfAborted();
    return items.map(() => false);
  }
}

export async function questionTeachingPages(scope: CorpusScope, sources: Source[], query: string, signal?: AbortSignal): Promise<Evidence[]> {
  signal?.throwIfAborted();
  const eligible = sources.slice(0, 12).filter((source): source is Source & { page: number } => {
    const doc = scope.data.documents.find(({ id }) => id === source.documentId);
    return Boolean(
      source.page &&
      doc &&
      !["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind) &&
      finalTeachingPage(scope.data, source.documentId, source.page),
    );
  });
  if (!eligible.length) return [];
  const manifest = await manifestDigest(scope.data);
  const revision = await currentCorpusRevision(scope.course, manifest, signal).catch(() => undefined);
  signal?.throwIfAborted();
  if (!revision) return [];
  const rows = await fetchPagesByKeys(
    scope.course,
    eligible.map(({ documentId, page }) => ({ documentId, page })),
    signal,
  ).catch(() => []);
  signal?.throwIfAborted();
  const byKey = new Map(rows.map((row) => [row.documentId + ":" + row.page, row]));
  const words = tokens(query);
  return eligible.flatMap((source) => {
    const page = byKey.get(source.documentId + ":" + source.page);
    const text = page && !["noncontent", "practice", "key"].includes(page.purpose) ? page.text : undefined;
    return text ? [{ id: "", source, text: excerpt(text, words, 1450) }] : [];
  }).slice(0, 4);
}

function sanitizeCorpusText(text: string): string {
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

function replaceCorpusError(error: unknown): FinalsError {
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    const code = typeof record.code === "string" ? record.code : "";
    const message = typeof record.message === "string" ? record.message : "";
    if (/catalog mismatch/i.test(message)) {
      return new FinalsError("The index manifest does not match this course.", 400);
    }
    if (/missing page/i.test(message)) {
      return new FinalsError("The index must match every original and physical page in the course catalog.", 400);
    }
    if (
      /^(?:22|23)[0-9A-Z]{3}$/.test(code) ||
      code === "P0001" ||
      /unsupported unicode escape sequence|invalid byte sequence/i.test(message)
    ) {
      return new FinalsError("The selected course index is invalid.", 400);
    }
  }
  return new FinalsError("Course update failed.", 503);
}

const LOWERCASE_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_REVISION_HISTORY_LIMIT = 10;
const MAX_REVISION_HISTORY_LIMIT = 50;
const CORPUS_RETENTION_HOURS = 24;

export type CorpusRevisionEntry = {
  id: string;
  courseId: string;
  revision: string;
  previousRevision: string | null;
  manifest: string;
  snapshotKey: string;
  documentsCount: number;
  pagesCount: number;
  actorId: string;
  sourceAction: "import-corpus" | "rollback-corpus";
  createdAt: string;
  active: boolean;
  snapshotAvailable: boolean;
};

export type CourseCorpusRevisionsResult = {
  activeRevision: string | null;
  retentionHours: number;
  revisions: CorpusRevisionEntry[];
};

async function readCurrentCourseRevision(course: string, signal?: AbortSignal): Promise<string | null> {
  let query = database().from("courses").select("revision").eq("id", course);
  if (signal) query = query.abortSignal(signal);
  const { data, error } = await query.maybeSingle();
  if (error || !data) return null;
  const revision = typeof (data as { revision?: unknown }).revision === "string"
    ? (data as { revision: string }).revision.trim()
    : "";
  return revision.length > 0 ? revision : null;
}

async function recordCourseCorpusRevision(input: {
  courseId: string;
  revision: string;
  previousRevision: string | null;
  manifest: string;
  snapshotKey: string;
  documentsCount: number;
  pagesCount: number;
  actorId: string;
  sourceAction: "import-corpus" | "rollback-corpus";
}): Promise<void> {
  const { error } = await database().from("course_corpus_revisions").insert({
    course_id: input.courseId,
    revision: input.revision,
    previous_revision: input.previousRevision,
    manifest: input.manifest,
    snapshot_key: input.snapshotKey,
    documents_count: input.documentsCount,
    pages_count: input.pagesCount,
    actor_id: input.actorId,
    source_action: input.sourceAction,
  });
  if (error) {
    throw new FinalsError("Course revision history update failed.", 503);
  }
}

export async function importCorpus(scope: CorpusScope, request: Request, actorId?: string) {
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
  const pages = corpus.pages.map((page) => {
    const text = sanitizeCorpusText(page.text);
    return text === page.text ? page : { ...page, text };
  });
  const catalog = new Map(scope.data.documents.map((doc) => [doc.id, doc]));
  const originals = new Set(corpus.documents.map(({ id }) => id));
  const pageKeys = new Set(pages.map(({ documentId, page }) => documentId + ":" + page));
  if (catalog.size !== originals.size || originals.size !== corpus.documents.length ||
    corpus.documents.some((doc) => catalog.get(doc.id)?.sha256 !== doc.sha256 || catalog.get(doc.id)?.pages !== doc.pages) ||
    pages.length !== corpus.documents.reduce((sum, doc) => sum + doc.pages, 0) ||
    pageKeys.size !== pages.length || pages.some(({ documentId, page }) => page > (catalog.get(documentId)?.pages ?? 0)))
    throw new FinalsError("The index must match every original and physical page in the course catalog.");
  if (scope.customOnly) {
    const files = await availableFiles(scope.course, scope.data.documents);
    if (files.some(({ available }) => !available))
      throw new FinalsError("Upload all matching course PDFs before activating the course index.", 409);
    if (!pages.some(({ text, purpose }) => purpose !== "noncontent" && text.trim()))
      throw new FinalsError("The course index must contain searchable teaching material.");
  }
  const manifest = await manifestDigest(scope.data);
  if (corpus.manifest !== undefined && corpus.manifest !== manifest)
    throw new FinalsError("The index manifest does not match this course.");
  const snapshotCorpus: Corpus = {
    course: scope.course,
    manifest,
    documents: corpus.documents,
    pages,
  };
  const bytes = new TextEncoder().encode(snapshotPayload(snapshotCorpus));
  const revision = await hashBytes(bytes);
  const key = snapshotKey(scope.course, revision);
  const previousRevision = await readCurrentCourseRevision(scope.course);
  const r2 = bucket();
  let createdSnapshot = false;
  if (r2) {
    let existed: boolean;
    try {
      existed = Boolean(await r2.head(key));
    } catch {
      throw new FinalsError("Course update failed.", 503);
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
      items: pages,
    });
    if (error) replaceError = error;
  } catch (error) {
    replaceError = error;
  }
  if (replaceError) {
    if (r2 && createdSnapshot) await r2.delete(key).catch(() => {});
    throw replaceCorpusError(replaceError);
  }
  await recordCourseCorpusRevision({
    courseId: scope.course,
    revision,
    previousRevision,
    manifest,
    snapshotKey: key,
    documentsCount: originals.size,
    pagesCount: pageKeys.size,
    actorId: actorId?.trim() || "system",
    sourceAction: "import-corpus",
  });
  return { documents: originals.size, pages: pageKeys.size, revision, previousRevision };
}

export async function rollbackCorpus(scope: CorpusScope, revision: string, actorId?: string) {
  if (!LOWERCASE_SHA256_PATTERN.test(revision)) {
    throw new FinalsError("Invalid corpus revision.", 400);
  }
  const r2 = bucket();
  if (!r2) {
    throw new FinalsError("Corpus snapshot storage is unavailable.", 503);
  }
  const key = snapshotKey(scope.course, revision);
  const object = await r2.get(key);
  if (!object) {
    throw new FinalsError("That corpus snapshot is no longer available for rollback.", 404);
  }
  const rawBuffer = await object.arrayBuffer();
  const bytes = new Uint8Array(rawBuffer);
  const actualDigest = await hashBytes(bytes);
  if (actualDigest !== revision) {
    throw new FinalsError("Stored corpus snapshot failed SHA-256 verification.", 409);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new FinalsError("Stored corpus snapshot is corrupted.", 409);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success || parsed.data.course !== scope.course) {
    throw new FinalsError("Stored corpus snapshot does not match this course.", 409);
  }
  const corpus = parsed.data;
  const manifest = await manifestDigest(scope.data);
  if (corpus.manifest !== manifest) {
    throw new FinalsError("Stored corpus snapshot manifest does not match the current course catalog.", 409);
  }
  const pages = corpus.pages.map((page) => {
    const text = sanitizeCorpusText(page.text);
    return text === page.text ? page : { ...page, text };
  });
  const catalog = new Map(scope.data.documents.map((doc) => [doc.id, doc]));
  const originals = new Set(corpus.documents.map(({ id }) => id));
  const pageKeys = new Set(pages.map(({ documentId, page }) => documentId + ":" + page));
  if (
    catalog.size !== originals.size ||
    originals.size !== corpus.documents.length ||
    corpus.documents.some(
      (doc) => catalog.get(doc.id)?.sha256 !== doc.sha256 || catalog.get(doc.id)?.pages !== doc.pages,
    ) ||
    pages.length !== corpus.documents.reduce((sum, doc) => sum + doc.pages, 0) ||
    pageKeys.size !== pages.length ||
    pages.some(({ documentId, page }) => page > (catalog.get(documentId)?.pages ?? 0))
  ) {
    throw new FinalsError("Stored corpus snapshot does not match the current course catalog.", 409);
  }
  const previousRevision = await readCurrentCourseRevision(scope.course);
  let replaceError: unknown;
  try {
    const { error } = await database().rpc("replace_corpus", {
      course_id: scope.course,
      expected_manifest: manifest,
      new_revision: revision,
      items: pages,
    });
    if (error) replaceError = error;
  } catch (error) {
    replaceError = error;
  }
  if (replaceError) {
    throw replaceCorpusError(replaceError);
  }
  await recordCourseCorpusRevision({
    courseId: scope.course,
    revision,
    previousRevision,
    manifest,
    snapshotKey: key,
    documentsCount: originals.size,
    pagesCount: pageKeys.size,
    actorId: actorId?.trim() || "system",
    sourceAction: "rollback-corpus",
  });
  return { documents: originals.size, pages: pageKeys.size, revision, previousRevision };
}

export async function listCourseCorpusRevisions(
  course: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<CourseCorpusRevisionsResult> {
  const rawLimit = options.limit ?? DEFAULT_REVISION_HISTORY_LIMIT;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw new FinalsError("Invalid revision history limit.", 400);
  }
  const limit = Math.min(MAX_REVISION_HISTORY_LIMIT, rawLimit);

  let query = database()
    .from("course_corpus_revisions")
    .select("id,course_id,revision,previous_revision,manifest,snapshot_key,documents_count,pages_count,actor_id,source_action,created_at")
    .eq("course_id", course)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);
  if (options.signal) query = query.abortSignal(options.signal);

  const [activeRevision, { data, error }] = await Promise.all([
    readCurrentCourseRevision(course, options.signal),
    query,
  ]);
  if (error || !Array.isArray(data)) {
    throw new FinalsError("Corpus revision history is unavailable.", 503);
  }

  const r2 = bucket();
  const uniqueKeys = [...new Set(
    data
      .map((row) => (typeof (row as Record<string, unknown>).snapshot_key === "string"
        ? (row as Record<string, unknown>).snapshot_key as string
        : ""))
      .filter(Boolean),
  )];
  const availability = new Map<string, boolean>();
  if (r2 && uniqueKeys.length) {
    await Promise.all(
      uniqueKeys.map(async (key) => {
        try {
          availability.set(key, Boolean(await r2.head(key)));
        } catch {
          availability.set(key, false);
        }
      }),
    );
  }

  const revisions: CorpusRevisionEntry[] = data.map((row) => {
    const record = row as Record<string, unknown>;
    const rev = String(record.revision ?? "");
    const key = String(record.snapshot_key ?? snapshotKey(course, rev));
    const sourceAction = record.source_action === "rollback-corpus" ? "rollback-corpus" : "import-corpus";
    return {
      id: String(record.id ?? ""),
      courseId: String(record.course_id ?? course),
      revision: rev,
      previousRevision: typeof record.previous_revision === "string" ? record.previous_revision : null,
      manifest: String(record.manifest ?? ""),
      snapshotKey: key,
      documentsCount: Number(record.documents_count ?? 0),
      pagesCount: Number(record.pages_count ?? 0),
      actorId: String(record.actor_id ?? ""),
      sourceAction,
      createdAt: String(record.created_at ?? ""),
      active: activeRevision !== null && rev === activeRevision,
      snapshotAvailable: availability.get(key) === true,
    };
  });

  return {
    activeRevision,
    retentionHours: CORPUS_RETENTION_HOURS,
    revisions,
  };
}

export class EmbeddingError extends Error {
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
  if(!config.OU_LITELLM_API_KEY?.trim()||config.FINALS_LIVE_AI==="false")throw new EmbeddingError();
  const lease=await admitProviderCall(user);
  try{return await requestEmbeddings(input,signal,timeoutMs)}finally{await settleCleanup(()=>releaseProviderCall(lease))}
}
export async function requestEmbeddings(input: string[], signal: AbortSignal|undefined, timeoutMs:number): Promise<EmbeddingResult> {
  signal?.throwIfAborted();
  if (config.FINALS_LIVE_AI === "false" || !config.OU_LITELLM_API_KEY?.trim()) throw new EmbeddingError();
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await trackedFetch(embeddingEndpoint, {
      method: "POST", signal: requestSignal,
      headers: { "User-Agent": "P2-Finals-Launcher/1.0", "X-Request-Id": crypto.randomUUID(), Authorization: "Bearer " + config.OU_LITELLM_API_KEY.trim(), "Content-Type": "application/json" },
      body: JSON.stringify({ model, input }),
    });
  } catch {
    signal?.throwIfAborted();
    throw new EmbeddingError();
  }
  const contentType = safeContentType(response);
  if (!response.ok) {
    const diagnostic = await providerDiagnostic(response);
    throw new EmbeddingError(response.status, diagnostic.contentType, diagnostic.providerCode, diagnostic.messageCategory);
  }
  let payload: { data?: { index: number; embedding: number[] }[] };
  try {
    if (!response.body) throw new Error("empty_embedding_body");
    const text = await readUtf8Text(response.body, {
      signal: requestSignal,
      maxBytes: 1_500_000,
    });
    payload = JSON.parse(text) as { data?: { index: number; embedding: number[] }[] };
  } catch {
    signal?.throwIfAborted();
    throw new EmbeddingError(response.status, contentType);
  }
  signal?.throwIfAborted();
  const sorted = payload?.data?.sort((a, b) => a.index - b.index);
  if (!sorted || sorted.length !== input.length || sorted.some(({ index, embedding }, i) => index !== i ||
      !Array.isArray(embedding) || embedding.length < 128 || !embedding.slice(0, requestedDimensions).every(Number.isFinite))) {
    throw new EmbeddingError(undefined, contentType);
  }
  const vectors = sorted.map(({ embedding }) => {
    const vector = new Float32Array(embedding.slice(0, requestedDimensions));
    const norm = Math.hypot(...vector);
    if (!norm) {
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
  const { data, error } = await database().rpc("corpus_status", { course_id: course });
  if (error) throw new FinalsError("Index unavailable.", 503);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const documents = Number(record.documents);
  const pages = Number(record.pages);
  const searchable = Number(record.searchable);
  const chunks = Number(record.chunks);
  const embedded = Number(record.embedded);
  if (![documents, pages, searchable, chunks, embedded].every(Number.isFinite)) {
    throw new FinalsError("Index unavailable.", 503);
  }
  return {
    documents,
    pages,
    searchable,
    chunks,
    embedded,
    vectorReady: chunks > 0 && embedded === chunks,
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
    const savedCount = typeof saved.data === "number" || typeof saved.data === "string"
      ? Number(saved.data)
      : Number.NaN;
    if(!Number.isFinite(savedCount)||savedCount<=0){
      throw new FinalsError("Embedding save did not update any chunks. Refresh status and try again.",503);
    }
  }
  return corpusStatus(course);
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

async function practiceQuestion(
  scope: CorpusScope, version: string, question: string,
  { includeKey, wantsKey, maxExcerptChars, physicalOnly, examQuestions, signal }: {
    includeKey: boolean; wantsKey: boolean; maxExcerptChars?: number; physicalOnly: boolean; examQuestions?: Question[]; signal?: AbortSignal;
  },
) {
  const number = Number(question);
  const header = questionLabel(number);
  const next = questionLabel(number + 1);
  const keyHeading = /^[ \t]*(?:correct answer|answer and rationale)\b[ \t:]*/im;
  const evidence: Evidence[] = [];
  const add = (page: PageRow, title: string, text: string) => {
    if (text.trim()) evidence.push({
      id: "S" + (evidence.length + 1), text: excerpt(text, [], maxExcerptChars ?? text.length),
      source: { documentId: page.documentId, page: page.page, label: title + " · p. " + page.page },
    });
  };
  const book = examDocumentId(version);
  const key = examDocumentId(version, true);
  const item = (examQuestions ?? scope.data.exams[version])?.find((entry) => entry.number === number);
  const documentIds = includeKey ? wantsKey ? [key, book] : [book, key] : [book];
  const existingDocumentIds = documentIds.filter((id) => scope.data.documents.some((entry) => entry.id === id));
  if (!existingDocumentIds.length) return evidence;
  const allPages = await fetchDocumentPages(scope.course, existingDocumentIds, ["key", "practice"], signal);
  signal?.throwIfAborted();
  for (const id of existingDocumentIds) {
    const document = scope.data.documents.find((entry) => entry.id === id);
    if (!document) continue;
    const pages = allPages.filter(({ documentId, purpose }) => documentId === id && (purpose === "key" || purpose === "practice"));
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

const MAX_LECTURE_RANGE_SPAN = 20;
const LECTURE_REF_RE = /(?:^|[^\p{L}\p{N}-])((lec(?:tures?)?\.?\s*|l)(\d{1,3})(?:[-–](\d{1,3}))?)\b/giu;
const PARENTHESIZED_GENE_PAIR_RE = /\([^()]*\b[A-Za-z]\d{1,3}\s*(?:,|\/|&|\band\b)\s*[A-Za-z]\d{1,3}\b[^()]*\)/gi;
const BIO_CHAIN_BEFORE_RE = /\b(?:light|heavy|kappa|lambda|polypeptide|protein|peptide|antibody|immunoglobulin)[\s-]+chains?(?:\s+genes?)?\s+(?:l\d{1,3}\s+(?:and|or|&)\s+)?$/i;
const BIO_CLAUSE_CONTEXT_RE = /\b(?:heavy|light|chain|chains|heterodimer\w*|homodimer\w*|mispair\w*|crossmab|bispecific|antibody|igg)\b/i;

function isBiologicalBareLToken(
  query: string,
  token: string,
  tokenStart: number,
  tokenEnd: number,
  bioSpans: [number, number][],
  bioSymbols: Set<string>,
) {
  if (bioSpans.some(([start, end]) => tokenStart >= start && tokenEnd <= end)) return true;
  if (bioSymbols.has(token.toLowerCase())) return true;
  const beforeSlice = query.slice(Math.max(0, tokenStart - 60), tokenStart);
  const afterSlice = query.slice(tokenEnd, Math.min(query.length, tokenEnd + 60));
  const beforeClause = beforeSlice.slice(beforeSlice.search(/[,;.:?!()\n][^,;.:?!()\n]*$/) + 1);
  const afterBreak = afterSlice.search(/[,;.:?!()\n]/);
  const afterClause = afterBreak < 0 ? afterSlice : afterSlice.slice(0, afterBreak);
  if (BIO_CHAIN_BEFORE_RE.test(beforeClause)) return true;
  const clause = beforeClause + token + afterClause;
  return /\bH\d{1,2}\b/.test(clause) && BIO_CLAUSE_CONTEXT_RE.test(clause);
}

export function namedLectures(query: string) {
  const bioSpans: [number, number][] = [];
  const bioSymbols = new Set<string>();
  for (const match of query.matchAll(PARENTHESIZED_GENE_PAIR_RE)) {
    if (match.index === undefined) continue;
    const spanText = match[0];
    bioSpans.push([match.index, match.index + spanText.length]);
    for (const symbol of spanText.matchAll(/\b(l\d{1,3})\b/gi)) {
      bioSymbols.add(symbol[1].toLowerCase());
    }
  }
  const lectures = new Set<number>();
  for (const match of query.matchAll(LECTURE_REF_RE)) {
    if (match.index === undefined) continue;
    const token = match[1];
    const prefix = match[2];
    const start = Number(match[3]);
    const end = match[4] ? Number(match[4]) : undefined;
    const explicitLecture = prefix.length > 1;
    const tokenStart = match.index + match[0].length - token.length;
    const tokenEnd = match.index + match[0].length;
    if (!explicitLecture && end === undefined &&
        isBiologicalBareLToken(query, token, tokenStart, tokenEnd, bioSpans, bioSymbols)) {
      continue;
    }
    lectures.add(start);
    if (end !== undefined && end > start && end - start + 1 <= MAX_LECTURE_RANGE_SPAN) {
      for (let number = start + 1; number <= end; number++) lectures.add(number);
    }
  }
  return [...lectures];
}

export async function retrieveEvidence(
  scope: CorpusScope, query: string, topic?: string, opts: RetrievalOptions = {},
): Promise<Evidence[]> {
  const { purpose, signal, maxExcerptChars } = opts;
  const started = Date.now();
  signal?.throwIfAborted();
  function result(strategy: "lexical" | "hybrid" | "exact" | "empty", evidence: Evidence[]) {
    logInfo("finals_retrieval", {
      course: scope.course, purpose, objectiveId: topic, strategy, count: evidence.length, elapsedMs: Date.now() - started,
    });
    return evidence;
  }
  const inferReference = purpose === "materials" || purpose === undefined;
  const courseAsk = purpose === "course-ask";
  const teachingOnly = purpose === "generation" || purpose === "teaching" || courseAsk;
  const activeTeaching = Boolean(scope.data.finalScope && !inferReference);
  const earlierExam = scope.course === "pharmacokinetics" ? /\bexam\s+[1-4]\b/i :
    scope.course === "pharmaceutical-biotechnology" ? /\bexam\s+[1-3]\b/i : undefined;
  if (activeTeaching && earlierExam?.test(query)) return result("empty", []);
  const explicitHealthKey = courseAsk && scope.course === "pharmaceutical-care-i-health-module" &&
    Boolean(opts.practiceReference?.question && opts.practiceReference.wantsKey);
  const explicitMock = opts.practiceReference && isMockVersion(opts.practiceReference.version);
  const reference = teachingOnly && !explicitHealthKey && !explicitMock ? undefined : opts.practiceReference
    ? normalizePracticeReference(opts.practiceReference)
    : inferReference ? inferredPracticeReference(query) : undefined;
  const variant = reference?.version;
  const question = reference?.question;
  const isOrdinaryAsk = (courseAsk || purpose === "tutor") && !variant && !opts.survey;
  const words = isOrdinaryAsk ? askTerms(query) : tokens(query);
  const extraFtsTerms: string[] = [];
  const lectureNumbers = activeTeaching ? namedLectures(query) : [];
  const matchedLectureDocs = lectureNumbers.length
    ? scope.data.documents.filter((doc) =>
      documentAllowedInFinalScope(scope.data, doc.id) &&
      namedLectures(doc.title + " " + doc.id).some((number) => lectureNumbers.includes(number)))
    : [];
  const lectureDocs = matchedLectureDocs.length ? new Set(matchedLectureDocs.map(({ id }) => id)) : undefined;
  const requestedPage = lectureDocs ? Number(/\b(?:page\s+|p\.\s*)(\d+)\b/i.exec(query)?.[1]) : NaN;
  // Course-specific synonyms bridge common student phrasing to lecture terms.
  if (isOrdinaryAsk) {
    if (scope.course === "pharmacy-practice-iii" &&
        /\b(?:dry|scaly)\b/i.test(query) && /\b(?:skin|plaque|lesion)\b/i.test(query) && /\b(?:moisture|seal|retain)\b/i.test(query)) {
      const additions = ["ointment", "occlusive"].filter((word) => !words.includes(word));
      words.push(...additions);
      extraFtsTerms.push(...additions);
    }
    if (scope.course === "pharmacokinetics" && /\bvancomycin\b/i.test(query) && /\bkidneys?\b/i.test(query)) {
      const additions = ["renal", "elimination", "glomerular", "filtration"].filter((word) => !words.includes(word));
      words.push(...additions);
      extraFtsTerms.push(...additions);
    }
  }
  const wantsKey = Boolean(reference?.wantsKey || inferReference && keyIntent.test(query));
  const allowKey = purpose !== "hint" && (wantsKey || Boolean(variant && inferReference));
  const includeAssignmentKeys = inferReference;
  if (!courseAsk && !opts.survey && !words.length && !variant) return result("empty", []);
  const manifest = await manifestDigest(scope.data);
  const currentRevision = await currentCorpusRevision(scope.course, manifest, signal).catch(() => undefined);
  signal?.throwIfAborted();
  if (!currentRevision) {
    if (courseAsk) {
      logWarn("finals_retrieval_unavailable", { course: scope.course, purpose, elapsedMs: Date.now() - started });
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
  const allowedDocIds = opts.documentIds?.length ? new Set(opts.documentIds) : undefined;
  if (variant && question) {
    const bookDocId = examDocumentId(variant);
    const keyDocId = examDocumentId(variant, true);
    const allowExactBook = !allowedDocIds || allowedDocIds.has(bookDocId);
    const allowExactKey = !allowedDocIds || allowedDocIds.has(keyDocId);
    if (allowExactBook || (allowKey && allowExactKey)) {
      const examQuestions = await loadCourseExam(scope.course, variant, scope.data, { signal }).catch(() => undefined);
      signal?.throwIfAborted();
      if (scope.course === "pharmaceutical-care-i-health-module" && wantsKey && allowExactKey) {
        const item = examQuestions?.find(({ number }) => number === Number(question));
        const source = item?.sources.find(({ documentId }) => documentId === keyDocId);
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
      const exactRaw = await practiceQuestion(scope, variant, question, {
        includeKey: allowKey && allowExactKey, wantsKey, maxExcerptChars, physicalOnly: false, examQuestions, signal,
      });
      const exact = allowedDocIds
        ? exactRaw
            .filter((item) => allowedDocIds.has(item.source.documentId))
            .map((item, index) => ({ ...item, id: "S" + (index + 1) }))
        : exactRaw;
      if (exact.length || (!inferReference && !allowedDocIds)) return result("exact", exact);
    }
  }
  const versionTitle = variant && !isMockVersion(variant) ? new RegExp("\\b(?:version\\s*|v)" + variant.slice(1) + "\\b", "i") : null;
  const eligibleDocs = scope.data.documents.filter((doc) => {
    if (opts.documentIds?.length && !opts.documentIds.includes(doc.id)) return false;
    if (purpose === "materials" && opts.materialsGroup && doc.group !== opts.materialsGroup) return false;
    if (lectureDocs && !lectureDocs.has(doc.id)) return false;
    if (activeTeaching && !documentAllowedInFinalScope(scope.data, doc.id)) return false;
    if ((purpose === "generation" || courseAsk) && doc.kind === "scope-guide") return false;
    if (courseAsk && doc.kind === "exam") return false;
    if (doc.kind === "assignment-key" && !includeAssignmentKeys) return false;
    if (doc.kind === "exam-key" && !allowKey) return false;
    const docIsKey = doc.kind === "exam-key";
    const docIsPractice = docIsKey || doc.kind === "exam";
    const versionMatch = Boolean(variant && docIsPractice && (doc.id === examDocumentId(variant, docIsKey) ||
      (!doc.id.startsWith("mock-") && versionTitle?.test(doc.title))));
    if (group && doc.group !== group && !versionMatch && !lectureDocs) return false;
    return true;
  });
  const eligibleDocIds = eligibleDocs.map((doc) => doc.id);
  const extraPageMap = new Map<string, PageKey>();
  for (const entry of objective?.evidencePages ?? []) {
    extraPageMap.set(entry.documentId + ":" + entry.page, { documentId: entry.documentId, page: entry.page });
  }
  for (const entry of opts.anchorSources ?? []) {
    if (entry.page) extraPageMap.set(entry.documentId + ":" + entry.page, { documentId: entry.documentId, page: entry.page });
  }
  if (opts.survey && activeTeaching && scope.data.finalScope) {
    for (const doc of eligibleDocs) {
      const allowed = scope.data.finalScope.teaching[doc.id];
      if (Array.isArray(allowed)) {
        for (const page of allowed.slice(0, 3)) {
          extraPageMap.set(doc.id + ":" + page, { documentId: doc.id, page });
        }
      }
    }
  }
  const extraPages = [...extraPageMap.values()];
  if (!eligibleDocIds.length && !extraPages.length) return result("empty", []);
  const needsPractice = Boolean(variant || (inferReference && !variant && wantsKey));
  const allowedPurposes: string[] = allowKey
    ? [...FULL_SELECTED_SEARCH_PURPOSES]
    : needsPractice
      ? [...HINT_SELECTED_SEARCH_PURPOSES]
      : [...DEFAULT_SEARCH_PURPOSES];
  const wantsSemantic = purpose !== "materials" && !variant && words.length > 0;
  let candidateRows: PageRow[];
  let ranSemantic = false;
  if (opts.survey && !words.length) {
    candidateRows = await surveyCandidatePages({
      course: scope.course,
      docIds: eligibleDocIds,
      allowedPurposes,
      perDocLimit: group ? 4 : 3,
      totalLimit: 48,
      extraPages,
      respectFinalScope: activeTeaching,
      signal,
    });
  } else {
    const queryVector = wantsSemantic
      ? await embeddings(
        [query.slice(0, 1100)],
        signal,
        6000,
        scope.user ? { user: scope.user, clientIp: scope.clientIp, pool: scope.anonymous ? "anonymous" : "learner" } : undefined,
      ).then((r) => Array.from(r.vectors[0])).catch(() => undefined)
      : undefined;
    signal?.throwIfAborted();
    ranSemantic = Boolean(queryVector?.length);
    const rawKeywords = [
      ...ftsTerms(query),
      ...extraFtsTerms,
      ...(objective ? ftsTerms(objective.title) : []),
    ];
    const searchKeywords = ftsQuery([...new Set(rawKeywords)].slice(0, 24));
    candidateRows = await searchCandidatePages({
      course: scope.course,
      keywords: searchKeywords,
      vector: ranSemantic ? queryVector : undefined,
      docIds: eligibleDocIds,
      limit: 80,
      allowedPurposes,
      extraPages,
      requestedPage: Number.isFinite(requestedPage) ? requestedPage : undefined,
      includeScopedFallback: Boolean(lectureDocs || variant || opts.survey),
      respectFinalScope: activeTeaching,
      signal,
    });
  }
  signal?.throwIfAborted();
  const totalCorpusPages = scope.data.documents.reduce((sum, doc) => sum + doc.pages, 0);
  const candidates = buildCandidates(candidateRows, totalCorpusPages);
  const hasSemantic = ranSemantic && candidates.pages.some((page) => page.semanticSimilarity !== null);
  const weight = (term: string) => Math.log(1 + candidates.totalPages / (2 + candidates.termFrequency(term)));
  const objectiveTermList = objectiveTerms
    ? [...objectiveTerms].filter((term) => weight(term) > 1.55)
    : null;
  const wantsMatzkeResult = isOrdinaryAsk && scope.course === "pharmacokinetics" && /\bmatzke\b/i.test(query) &&
    /\b(?:worked|example|schedule)\b/i.test(query) && /\b(?:dose|daily|amount|schedule|deliver|result)\b/i.test(query);
  const numberedQuestion = question ? questionLabel(Number(question)) : null;
  const relevant = candidates.pages.flatMap((page) => {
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
    const objectiveMatches = objectiveTermList
      ? objectiveTermList.filter((term) => page.terms.has(term))
      : [];
    const meaning = ranSemantic && page.semanticSimilarity !== null
      ? Math.max(0, page.semanticSimilarity - SEMANTIC_SIMILARITY_BASELINE) * SEMANTIC_MEANING_SCALE
      : 0;
    const anchor = anchorPages.has(page.documentId + ":" + page.page);
    if (purpose === "generation" && objectiveTerms && !objectiveMatches.length && !verified && meaning < MIN_SEMANTIC_MEANING) return [];
    if (!hits.length && !opts.survey && !versionMatch && !verified && !anchor && !lectureDocs && meaning < MIN_SEMANTIC_MEANING) return [];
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
      const wordSet = new Set(words);
      const missingSet = new Set(missing);
      const passageLimit = Math.min(limit, 560);
      for (const candidate of relevant.slice(0, 32)) {
        if (practiceFormula(candidate)) continue;
        const { page, doc, score } = candidate;
        if (!missing.some((term) => page.terms.has(term))) continue;
        const sameDoc = anchors.filter(({ source }) => source.documentId === doc.id);
        if (sameDoc.length >= 3 && !sameDoc.some(({ source }) => source.page === page.page)) continue;
        const { compact, passages } = overlappingPassageWindows(page.text, passageLimit);
        const spans = tokenSpansInCompact(compact, wordSet);
        const counts = new Map<string, number>();
        let novelCount = 0;
        let left = 0;
        let right = 0;
        for (const passage of passages) {
          while (right < spans.length && spans[right].end <= passage.end) {
            const term = spans[right].term;
            const prev = counts.get(term) ?? 0;
            counts.set(term, prev + 1);
            if (prev === 0 && missingSet.has(term)) novelCount += 1;
            right += 1;
          }
          while (left < right && spans[left].start < passage.start) {
            const term = spans[left].term;
            const next = (counts.get(term) ?? 1) - 1;
            if (next <= 0) {
              counts.delete(term);
              if (missingSet.has(term)) novelCount -= 1;
            } else {
              counts.set(term, next);
            }
            left += 1;
          }
          if (novelCount === 0) continue;
          const novelWeight = missing.reduce((sum, term) => sum + (counts.has(term) ? weight(term) : 0), 0);
          const allWeight = words.reduce((sum, term) => sum + (counts.has(term) ? weight(term) : 0), 0);
          const passageScore = novelWeight * 2 + allWeight + score * 0.3;
          if (passageScore <= bestScore) continue;
          bestScore = passageScore;
          supplemental = { text: passage.text, source: { documentId: doc.id, page: page.page, label: doc.title + " · p. " + page.page } };
        }
      }
    }
    if (supplemental) evidence.splice(5, 1, supplemental);
  }
  return result(hasSemantic ? "hybrid" : "lexical", evidence.map((entry, i) => ({ id: "S" + (i + 1), ...entry })));
}

function rankWorkspaceCandidates(
  scope: CorpusScope,
  candidateRows: PageRow[],
  terms: string[],
  selected: ReadonlySet<string> | undefined,
  requestedPage: number,
  hint: boolean,
  ranSemantic = false,
  allowBroadFallback = false,
): WorkspaceEvidenceResult[] {
  const totalCorpusPages = scope.data.documents.reduce((sum, doc) => sum + doc.pages, 0);
  const candidates = buildCandidates(candidateRows, totalCorpusPages);
  const documents = new Map(scope.data.documents.map((document) => [document.id, document]));
  const termEntries = terms.map((term) => ({
    term,
    weight: Math.min(5, Math.log(1 + candidates.totalPages / (1 + candidates.termFrequency(term)))),
  }));
  const titles = new Map(scope.data.documents.map((d) => [d.id, new Set(tokens(d.title))]));
  const teaching = candidates.pages.flatMap((page) => {
    const document = documents.get(page.documentId);
    if (!document || page.purpose === "noncontent" || !page.text.trim() ||
        (hint && (page.purpose === "key" || document.kind.endsWith("-key"))) ||
        (selected ? !selected.has(page.documentId) :
          !finalTeachingPage(scope.data, page.documentId, page.page) || ["exam", "exam-key", "assignment-key", "scope-guide"].includes(document.kind))) return [];
    if (selected?.size === 1 && requestedPage && page.page !== requestedPage) return [];
    const title = titles.get(document.id)!;
    let score = 0, hits = 0;
    for (const { term, weight } of termEntries) {
      if (page.terms.has(term)) { score += weight; hits++; }
      if (title.has(term)) score += 0.3 * weight;
      if (terms.length <= 3 && page.headLower.includes(term) && term.length > 4) score += weight;
    }
    score += hits * hits / Math.max(terms.length, 1);
    const meaning = ranSemantic && page.semanticSimilarity !== null
      ? Math.max(0, page.semanticSimilarity - SEMANTIC_SIMILARITY_BASELINE) * SEMANTIC_MEANING_SCALE
      : 0;
    const matchedRequestedPage =
      requestedPage > 0 &&
      requestedPage === page.page &&
      (Boolean(selected) || hits > 0 || meaning >= MIN_SEMANTIC_MEANING);
    if (matchedRequestedPage) score += 12;
    score += meaning;
    if (!hits && !matchedRequestedPage && meaning < MIN_SEMANTIC_MEANING && !(allowBroadFallback && selected?.size)) return [];
    return [{ page, document, score }];
  }).sort((a, b) => b.score - a.score || a.page.page - b.page.page);
  const counts = new Map<string, number>();
  return teaching.filter(({ document }) => {
    const count = counts.get(document.id) ?? 0;
    counts.set(document.id, count + 1);
    return count < (selected ? 8 : 4);
  }).slice(0, selected ? 16 : 10).map(({ page, document, score }) => ({
    score,
    text: excerpt(page.text, terms, 1250),
    source: { documentId: document.id, page: page.page, label: document.title + " · p. " + page.page },
  }));
}

// The site-wide workspace searches Postgres directly via bounded candidate
// retrieval without downloading full public.pages tables or populating a cache.
export async function retrieveWorkspaceCourseEvidence(
  scope: CorpusScope, query: string, selected: ReadonlySet<string> | undefined,
  embedding: { alias: string; values: number[] } | undefined, signal: AbortSignal,
  tutorPrompt?: string,
  knownRevision?: string | null,
  options?: { allowBroadFallback?: boolean },
) {
  signal.throwIfAborted();
  if (knownRevision === null) throw new FinalsError("Course index unavailable.", 503);
  const requestedPage = parseRequestedPage(query);
  // A named practice item is different from a general search of the
  // teaching slides. Use the exact booklet and key from this same corpus.
  const reference = tutorPrompt && !selected ? inferredPracticeReference(tutorPrompt) : undefined;
  const documents = new Map(scope.data.documents.map((document) => [document.id, document]));
  const hint = /\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt ?? query);
  const selectedDocs = selected ? [...selected] : undefined;
  const allowBroadFallback = Boolean(selectedDocs?.length && options?.allowBroadFallback);
  const queryVector = workspaceQueryVector(embedding);
  const ranSemantic = Boolean(queryVector?.length);
  const allowedPurposes = selectedDocs
    ? selectedSearchPurposes(selectedDocs.map((id) => documents.get(id)?.kind), hint)
    : undefined;
  const eligibleDocIds = selectedDocs
    ? selectedDocs.filter((id) => {
        const doc = documents.get(id);
        return Boolean(doc && !(hint && doc.kind.endsWith("-key")));
      })
    : scope.data.documents
        .filter((doc) =>
          !["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind) &&
          !(hint && doc.kind.endsWith("-key")) &&
          documentAllowedInFinalScope(scope.data, doc.id),
        )
        .map((doc) => doc.id);

  const revisionPromise = (async () => {
    if (knownRevision !== undefined) return knownRevision;
    const required = await manifestDigest(scope.data);
    signal.throwIfAborted();
    return currentCorpusRevision(scope.course, required, signal);
  })();

  if (reference?.question) {
    const [revision, examQuestions] = await Promise.all([
      revisionPromise,
      loadCourseExam(scope.course, reference.version, scope.data, { signal }).catch(() => undefined),
    ]);
    signal.throwIfAborted();
    if (!revision) throw new FinalsError("Course index unavailable.", 503);
    const exact = await practiceQuestion(scope, reference.version, reference.question, {
      includeKey: reference.wantsKey && !/\b(?:hint|without revealing|without giving)\b/i.test(tutorPrompt!),
      wantsKey: reference.wantsKey, physicalOnly: true, examQuestions, signal,
    });
    if (!eligibleDocIds.length) {
      return exact.map(({ source, text }) => ({ source, text, score: 100 }));
    }
    const searchQuery = exact.length ? [query, ...exact.map(({ text }) => text)].join(" ") : query;
    const terms = askTerms(searchQuery).slice(0, 24);
    const keywords = ftsQuery(ftsTerms(searchQuery).slice(0, 16));
    const candidateRows = await searchCandidatePages({
      course: scope.course,
      keywords,
      vector: queryVector,
      docIds: eligibleDocIds,
      limit: 60,
      allowedPurposes,
      requestedPage: requestedPage > 0 ? requestedPage : undefined,
      includeScopedFallback: allowBroadFallback,
      respectFinalScope: !selectedDocs,
      signal,
    });
    signal.throwIfAborted();
    const passages = rankWorkspaceCandidates(scope, candidateRows, terms, selected, requestedPage, hint, ranSemantic, allowBroadFallback);
    return [...exact.map(({ source, text }) => ({ source, text, score: 100 })), ...passages];
  }

  if (!eligibleDocIds.length) {
    const revision = await revisionPromise;
    signal.throwIfAborted();
    if (!revision) throw new FinalsError("Course index unavailable.", 503);
    return [];
  }

  const terms = askTerms(query).slice(0, 24);
  const candidatesPromise: Promise<PageRow[]> = selected?.size === 1 && requestedPage > 0
    ? (() => {
        const [singleDocId] = selected;
        return eligibleDocIds.includes(singleDocId)
          ? fetchExactPage(scope.course, singleDocId, requestedPage, signal).then((row) => (row ? [row] : []))
          : Promise.resolve([]);
      })()
    : searchCandidatePages({
        course: scope.course,
        keywords: ftsQuery(ftsTerms(query).slice(0, 16)),
        vector: queryVector,
        docIds: eligibleDocIds,
        limit: 60,
        allowedPurposes,
        requestedPage: requestedPage > 0 ? requestedPage : undefined,
        includeScopedFallback: allowBroadFallback,
        respectFinalScope: !selectedDocs,
        signal,
      });

  const [revision, candidateRows] = await Promise.all([revisionPromise, candidatesPromise]);
  signal.throwIfAborted();
  if (!revision) throw new FinalsError("Course index unavailable.", 503);
  const passages = rankWorkspaceCandidates(scope, candidateRows, terms, selected, requestedPage, hint, ranSemantic, allowBroadFallback);
  return passages;
}

// Execute unselected multi-course site-wide search in one bounded Postgres
// hybrid query across all validated courses.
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
  const keywords = ftsQuery(ftsTerms(query).slice(0, 16));
  const queryVector = workspaceQueryVector(embedding);
  const ranSemantic = Boolean(queryVector?.length);
  const docIdsByCourse = new Map(scopes.map((scope) => [
    scope.course,
    scope.data.documents.filter((doc) =>
      !["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind) &&
      documentAllowedInFinalScope(scope.data, doc.id),
    ).map((doc) => doc.id),
  ]));
  const candidates = await workspaceHybridCandidates({
    courseIds: scopes.map((scope) => scope.course),
    keywords,
    vector: queryVector,
    docIdsByCourse,
    allowedPurposes: [...DEFAULT_SEARCH_PURPOSES],
    requestedPage: requestedPage > 0 ? requestedPage : undefined,
    limit: Math.min(100, Math.max(40, scopes.length * 12)),
    signal,
  });
  signal?.throwIfAborted();
  const byCourse = new Map<string, PageRow[]>();
  for (const candidate of candidates) {
    const list = byCourse.get(candidate.course);
    if (list) list.push(candidate);
    else byCourse.set(candidate.course, [candidate]);
  }
  for (const scope of scopes) {
    result.set(
      scope.course,
      rankWorkspaceCandidates(scope, byCourse.get(scope.course) ?? [], terms, undefined, requestedPage, hint, ranSemantic, false),
    );
  }
  return result;
}

// Keep lecture order and page boundaries intact. Search rankings are inappropriate
// here: the author needs the surrounding material as well as the citation.
export async function lecturePages(scope: CorpusScope, objectives: CourseData["objectives"], ids: string[] | undefined, signal: AbortSignal) {
  signal?.throwIfAborted();
  const { data } = scope;
  const topics = new Set(objectives.map((o) => o.topic));
  const linked = new Set(objectives.flatMap((o) => o.evidencePages?.map((p) => p.documentId) ?? []));
  const docs = new Map(data.documents.filter((d) =>
    !["exam", "exam-key", "assignment-key", "scope-guide"].includes(d.kind) &&
    (ids?.length ? ids.includes(d.id) : topics.has(d.group) || linked.has(d.id))
  ).map((d) => [d.id, d]));
  const manifest = await manifestDigest(data);
  const unavailable = () => new FinalsError("Full lecture text is temporarily unavailable. Resume when the index is ready.", 503);
  if (!docs.size) {
    const revision = await currentCorpusRevision(scope.course, manifest, signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (!revision) throw unavailable();
    return { pages: [], revision };
  }

  // Exam generation needs every selected teaching page in order, but no search ranking.
  // Push purpose exclusion into SQL so Postgres skips TOASTed bodies for non-teaching rows,
  // pair the single corpus revision check with the page reads, and verify completeness via
  // a head-only index count without fetching excluded page bodies.
  signal?.throwIfAborted();
  const client = database();
  const documentIds = [...docs.keys()];
  const count = [...docs.values()].reduce((n, doc) => n + doc.pages, 0);
  let totalCountQuery = client.from("pages")
    .select("page", { count: "exact", head: true })
    .eq("course", scope.course)
    .in("document_id", documentIds);
  if (signal) totalCountQuery = totalCountQuery.abortSignal(signal);
  const [revision, totalCountResult, ...batches] = await Promise.all([
    currentCorpusRevision(scope.course, manifest, signal).catch(() => undefined),
    totalCountQuery,
    ...Array.from({ length: Math.ceil(count / LECTURE_PAGE_BATCH_SIZE) }, async (_, i) => {
      signal?.throwIfAborted();
      let batchQuery = client.from("pages")
        .select("documentId:document_id,page,purpose,text:body")
        .eq("course", scope.course)
        .in("document_id", documentIds)
        .not("purpose", "in", EXCLUDED_LECTURE_PURPOSES)
        .order("document_id")
        .order("page")
        .range(i * LECTURE_PAGE_BATCH_SIZE, i * LECTURE_PAGE_BATCH_SIZE + LECTURE_PAGE_BATCH_SIZE - 1);
      if (signal) batchQuery = batchQuery.abortSignal(signal);
      const { data: rows, error } = await batchQuery;
      signal?.throwIfAborted();
      if (error || !rows) throw unavailable();
      return normalizePageRows(rows);
    }),
  ]);
  signal?.throwIfAborted();
  if (!revision || totalCountResult.error || totalCountResult.count !== count) {
    throw unavailable();
  }
  const rows = batches.flat();
  const pages: Evidence[] = [];
  for (const p of rows) {
    const doc = docs.get(p.documentId);
    if (!doc || !p.text.trim() || !finalTeachingPage(data, doc.id, p.page) ||
        ["practice", "key", "noncontent"].includes(p.purpose)) continue;
    pages.push({ id: "S" + (pages.length + 1), text: p.text,
      source: { documentId: doc.id, page: p.page, label: doc.title + " · p. " + p.page } });
  }
  return { pages, revision };
}
