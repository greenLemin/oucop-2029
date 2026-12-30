import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

type Fixture = {
  config: Record<string, string | undefined>;
  bucket: {
    get(key: string): Promise<unknown>;
    head(key: string): Promise<unknown>;
    put(key: string, value: unknown, options?: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };
  courses: Map<string, { id: string; manifest: string; revision: string }>;
  documents: Map<string, { id: string; sha256: string; pages: number }[]>;
  pages: Map<string, { documentId: string; page: number; purpose: string; text: string }[]>;
  revisions: Record<string, unknown>[];
  auditLog: Record<string, unknown>[];
  courseQueries: number;
  pageRanges: [number, number][];
  rpc: (name: string, args: Record<string, unknown>) => Promise<{ data?: unknown; error?: { message?: string; code?: string } | null }>;
};

const globalFixture = globalThis as typeof globalThis & { __corpusFixture: Fixture };
globalFixture.__corpusFixture = {
  config: {},
  bucket: {
    get: async () => null,
    head: async () => null,
    put: async () => {},
    delete: async () => {},
  },
  courses: new Map(),
  documents: new Map(),
  pages: new Map(),
  revisions: [],
  auditLog: [],
  courseQueries: 0,
  pageRanges: [],
  rpc: async () => ({ data: null, error: null }),
};

const bundled = await build({
  stdin: {
    contents: `export { fetchDocumentPages, lecturePages, manifestDigest, retrieveEvidence, retrieveWorkspaceCourseEvidence, importCorpus, rollbackCorpus, listCourseCorpusRevisions, currentCorpusRevisions } from './lib/finals/corpus';\nexport { recordAdminAuditEvent, listAdminAuditLog, sanitizeAuditMetadata } from './lib/finals/admin-audit';\nexport { COURSE_PROBE_QUESTIONS, courseProbeQuestion } from './lib/finals/probe';`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "corpus-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/db$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "finals-db", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^@\/db$/ }, () => ({ path: "database", namespace: "fixture" }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/evidence.ts")) return { path: "catalog", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({ path: "admission", namespace: "fixture" }));
        builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__corpusFixture;
            export const config = new Proxy({}, { get: (_, key) => fixture().config[String(key)] });
            export const bucket = () => fixture().bucket;
            export const db = () => { throw new Error("Unexpected db() call"); };
            export class FinalsError extends Error {
              constructor(message, status = 400, headers) {
                super(message);
                this.status = status;
                this.headers = headers;
                this.isFinalsError = true;
              }
            }
            export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^database$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__corpusFixture;
            function query(table, columns) {
              const spec = { table, columns, options: null, equals: [], inFilters: [], notFilters: [], range: null, limitCount: null, insertPayload: null };
              const builder = {
                select(value, options) { spec.columns = value; spec.options = options ?? null; return builder; },
                insert(payload) { spec.insertPayload = payload; return builder; },
                eq(column, value) { spec.equals.push([column, value]); return builder; },
                in(column, values) { spec.inFilters.push([column, values]); return builder; },
                not(column, op, value) { spec.notFilters.push([column, op, value]); return builder; },
                order() { return builder; },
                limit(count) { spec.limitCount = count; return builder; },
                range(from, to) {
                  const docFiltered = spec.inFilters.some(([column]) => column === "document_id") ||
                    spec.equals.some(([column]) => column === "document_id");
                  if (spec.table !== "pages" || !docFiltered) {
                    throw new Error("Hot path must not issue unfiltered .range() full-corpus pagination");
                  }
                  spec.range = [from, to];
                  return builder;
                },
                abortSignal() { return builder; },
                async maybeSingle() {
                  const result = resolve();
                  return { data: result.data?.[0] ?? null, error: null };
                },
                then(resolvePromise, rejectPromise) {
                  return Promise.resolve(resolve()).then(resolvePromise, rejectPromise);
                },
              };
              function resolve() {
                const current = fixture();
                if (spec.insertPayload !== null) {
                  const items = Array.isArray(spec.insertPayload) ? spec.insertPayload : [spec.insertPayload];
                  for (const item of items) {
                    const row = { id: "row-" + Math.random().toString(16).slice(2), created_at: new Date().toISOString(), ...item };
                    if (spec.table === "course_corpus_revisions") current.revisions.unshift(row);
                    if (spec.table === "admin_content_audit_log") current.auditLog.unshift(row);
                  }
                  return { data: null, error: null };
                }
                if (spec.table === "course_corpus_revisions") {
                  let rows = [...current.revisions];
                  for (const [column, value] of spec.equals) {
                    if (column === "course_id") rows = rows.filter((row) => row.course_id === value);
                  }
                  if (spec.limitCount !== null) rows = rows.slice(0, spec.limitCount);
                  return { data: rows, error: null };
                }
                if (spec.table === "admin_content_audit_log") {
                  let rows = [...current.auditLog];
                  for (const [column, value] of spec.equals) {
                    if (column === "course_id") rows = rows.filter((row) => row.course_id === value);
                  }
                  if (spec.limitCount !== null) rows = rows.slice(0, spec.limitCount);
                  return { data: rows, error: null };
                }
                if (spec.table === "courses") {
                  current.courseQueries++;
                  let rows = [...current.courses.values()];
                  for (const [column, values] of spec.inFilters) {
                    if (column === "id") rows = rows.filter((row) => values.includes(row.id));
                  }
                  for (const [column, value] of spec.equals) if (column === "id") rows = rows.filter((row) => row.id === value);
                  return { data: rows.map(({ id, manifest, revision }) => ({ id, manifest, revision })), error: null };
                }
                if (spec.table === "documents") {
                  const course = spec.equals.find(([column]) => column === "course")?.[1];
                  return { data: current.documents.get(String(course)) ?? [], error: null };
                }
                if (spec.table === "pages") {
                  const course = spec.equals.find(([column]) => column === "course")?.[1];
                  let rows = current.pages.get(String(course)) ?? [];
                  for (const [column, value] of spec.equals) {
                    if (column === "document_id") rows = rows.filter((row) => row.documentId === value);
                    if (column === "purpose") rows = rows.filter((row) => row.purpose === value);
                  }
                  for (const [column, values] of spec.inFilters) {
                    if (column === "document_id") rows = rows.filter((row) => values.includes(row.documentId));
                    if (column === "purpose") rows = rows.filter((row) => values.includes(row.purpose));
                  }
                  for (const [column, op, value] of spec.notFilters) {
                    if (column === "purpose" && op === "in") {
                      const excluded = String(value).replace(/^\(|\)$/g, "").split(",").filter(Boolean);
                      rows = rows.filter((row) => !excluded.includes(row.purpose));
                    }
                  }
                  if (spec.options?.head && spec.options?.count === "exact") {
                    return { data: null, count: rows.length, error: null };
                  }
                  if (spec.range) {
                    current.pageRanges.push(spec.range);
                    rows = rows.slice(spec.range[0], spec.range[1] + 1);
                  }
                  return { data: rows, error: null };
                }
                return { data: [], error: null };
              }
              return builder;
            }
            export function database() {
              return {
                from(table) { return query(table); },
                rpc(name, args) {
                  const builder = {
                    abortSignal() { return builder; },
                    then(resolve, reject) {
                      return Promise.resolve(fixture().rpc(name, args)).then(resolve, reject);
                    },
                  };
                  return builder;
                },
              };
            }
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `export const findDocument = (data, id) => data.documents.find((document) => document.id === id);`,
          loader: "js",
        }));
        builder.onLoad({ filter: /^admission$/, namespace: "fixture" }, () => ({
          contents: `export async function admitProviderCall() { return "fixture-call"; } export async function releaseProviderCall() {}`,
          loader: "js",
        }));
      },
    },
  ],
});
const directory = await mkdtemp(join(tmpdir(), "verify-corpus-"));
try {
  const modulePath = join(directory, "corpus.mjs");
  await writeFile(modulePath, bundled.outputFiles[0].text);
  const corpusModule = await import(modulePath);
  const {
    manifestDigest,
    retrieveEvidence,
    retrieveWorkspaceCourseEvidence,
    importCorpus,
    rollbackCorpus,
    listCourseCorpusRevisions,
    recordAdminAuditEvent,
    listAdminAuditLog,
    sanitizeAuditMetadata,
  } = corpusModule as {
    manifestDigest(data: unknown): Promise<string>;
    retrieveEvidence(
      scope: { course: string; data: unknown },
      query: string,
      topic?: string,
      opts?: Record<string, unknown>,
    ): Promise<{ text: string; source: { documentId: string; page: number } }[]>;
    retrieveWorkspaceCourseEvidence(
      scope: { course: string; data: unknown },
      query: string,
      selected: ReadonlySet<string> | undefined,
      embedding: { alias: string; values: number[] } | undefined,
      signal: AbortSignal,
      tutorPrompt?: string,
      knownRevision?: string | null,
      options?: { allowBroadFallback?: boolean },
    ): Promise<{ text: string; source: { documentId: string; page: number } }[]>;
    importCorpus(scope: { course: string; data: unknown }, request: Request, actorId?: string): Promise<{ revision: string; previousRevision: string | null; documents: number; pages: number }>;
    rollbackCorpus(scope: { course: string; data: unknown }, revision: string, actorId?: string): Promise<{ revision: string; previousRevision: string | null; documents: number; pages: number }>;
    listCourseCorpusRevisions(course: string, options?: { limit?: number }): Promise<{
      activeRevision: string | null;
      retentionHours: number;
      revisions: { revision: string; active: boolean; snapshotAvailable: boolean; sourceAction: string; actorId: string }[];
    }>;
    recordAdminAuditEvent(input: Record<string, unknown>): Promise<void>;
    listAdminAuditLog(options?: { course?: string; limit?: number }): Promise<{
      entries: { actorId: string; action: string; courseId: string | null; status: string; metadata: Record<string, unknown> }[];
    }>;
    sanitizeAuditMetadata(raw: Record<string, unknown> | undefined): Record<string, unknown>;
  };

  const makeData = (texts: string[], sha = "a".repeat(64)) => ({
    documents: [{
      id: "doc-1",
      title: "Fixture Lecture",
      file: "doc-1.pdf",
      bytes: 10,
      sha256: sha,
      pages: texts.length,
      group: "fixture",
      kind: "slide",
      relativePath: "doc-1.pdf",
    }],
    pages: texts.map((text, index) => ({ documentId: "doc-1", page: index + 1, text })),
    objectives: [],
    finalScope: { teaching: { "doc-1": true }, excludedObjectiveIds: [], topics: [] },
  });
  const makeCorpus = (course: string, data: ReturnType<typeof makeData>) => ({
    course,
    documents: data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })),
    pages: data.documents.flatMap((document) =>
      data.pages
        .filter((page) => page.documentId === document.id)
        .map(({ documentId, page, text }) => ({ documentId, page, text, purpose: "teaching" as const })),
    ),
  });
  const snapshotBody = (
    course: string,
    data: ReturnType<typeof makeData>,
    manifest: string,
  ) => {
    const corpus = makeCorpus(course, data);
    return {
      course,
      manifest,
      documents: corpus.documents,
      pages: corpus.pages,
    };
  };
  const hashText = (text: string) =>
    createHash("sha256").update(text).digest("hex");
  const bodyRevision = (body: unknown) => hashText(JSON.stringify(body));
  const snapshotObject = (body: unknown, options: {
    size?: number;
    customMetadata?: Record<string, string>;
    json?: () => Promise<unknown>;
  } = {}) => {
    const serialized = JSON.stringify(body);
    return {
      size: options.size ?? Buffer.byteLength(serialized),
      customMetadata: options.customMetadata ?? {},
      json: options.json ?? (async () => JSON.parse(serialized)),
    };
  };
  const validSnapshot = (
    course: string,
    data: ReturnType<typeof makeData>,
    manifest: string,
    options: { omitMetadata?: boolean } = {},
  ) => {
    const body = snapshotBody(course, data, manifest);
    const revision = bodyRevision(body);
    return {
      body,
      revision,
      key: `finals/${course}/corpus-${revision}.json`,
      object: snapshotObject(
        body,
        options.omitMetadata
          ? {}
          : { customMetadata: { course, manifest, revision } },
      ),
    };
  };

  async function setupCourse(course: string, revision: string, data: ReturnType<typeof makeData>) {
    const manifest = await manifestDigest(data);
    globalFixture.__corpusFixture.courses.set(course, { id: course, manifest, revision });
    globalFixture.__corpusFixture.documents.set(
      course,
      data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })),
    );
    globalFixture.__corpusFixture.pages.set(
      course,
      data.pages.map(({ documentId, page, text }) => ({ documentId, page, purpose: "teaching", text })),
    );
    return manifest;
  }

  // A cold exam build must retain page 501 without reading any unselected documents.
  {
    const course = "lecture-pages";
    const data = makeData(Array.from({ length: 501 }, (_, n) => "Lecture " + (n + 1)));
    await setupCourse(course, "fixture-revision", data);
    const rows = globalFixture.__corpusFixture.pages.get(course)!;
    rows.unshift({ documentId: "other", page: 1, purpose: "teaching", text: "Not selected" });
    rows[10].purpose = "key";
    const read = () => corpusModule.lecturePages({ course, data }, [], ["doc-1"], new AbortController().signal);
    globalFixture.__corpusFixture.courseQueries = 0;
    const result = await read();
    assert.equal(result.pages.length, 500);
    assert.equal(result.pages.at(-1).text, "Lecture 501");
    assert.equal(result.revision, "fixture-revision");
    assert.equal(globalFixture.__corpusFixture.courseQueries, 1, "lecturePages checks corpus revision once");
    rows.pop();
    await assert.rejects(read(), /Full lecture text/);
  }

  // fetchDocumentPages paginates past PostgREST's 1,000-row cap without silent truncation.
  {
    const course = "paginated-doc-pages";
    const total = 1005;
    globalFixture.__corpusFixture.pages.set(
      course,
      Array.from({ length: total }, (_, index) => ({
        documentId: "big-doc",
        page: index + 1,
        purpose: "teaching",
        text: `Page ${index + 1}`,
      })),
    );
    globalFixture.__corpusFixture.pageRanges = [];
    const fetched = await corpusModule.fetchDocumentPages(course, ["big-doc"], ["teaching"], new AbortController().signal);
    assert.equal(fetched.length, total, "fetchDocumentPages returns all rows past 1,000");
    assert.equal(fetched[0].page, 1);
    assert.equal(fetched.at(-1).page, total);
    assert.deepEqual(
      globalFixture.__corpusFixture.pageRanges,
      [[0, 999], [1000, 1999]],
      "fetchDocumentPages issues explicit 1,000-row .range() batches",
    );
  }

  // 1. Hot retrieval paths query narrow Postgres RPCs directly with zero R2 snapshot reads.
  {
    const course = "narrow-pg-course";
    const data = makeData(["Postgres narrow candidate marker text."]);
    const manifest = await manifestDigest(data);
    const valid = validSnapshot(course, data, manifest);
    await setupCourse(course, valid.revision, data);
    const r2Reads: string[] = [];
    const rpcCalls: string[] = [];
    globalFixture.__corpusFixture.bucket = {
      get: async (key: string) => {
        r2Reads.push(key);
        return valid.object;
      },
      head: async () => null,
      put: async () => {},
      delete: async () => {},
    };
    globalFixture.__corpusFixture.rpc = async (name, args) => {
      rpcCalls.push(name);
      if (name === "search_course_pages") {
        const courseId = String(args.course_id ?? "");
        const pages = globalFixture.__corpusFixture.pages.get(courseId) ?? [];
        return {
          data: pages.map((page) => ({
            document_id: page.documentId,
            page: page.page,
            purpose: page.purpose,
            body: page.text,
            score: 0.05,
          })),
          error: null,
        };
      }
      return { data: null, error: null };
    };
    const workspaceFound = await retrieveWorkspaceCourseEvidence(
      { course, data },
      "postgres narrow candidate marker",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      valid.revision,
    );
    assert.equal(r2Reads.length, 0, "retrieveWorkspaceCourseEvidence must not read R2 snapshots");
    assert.ok(rpcCalls.includes("search_course_pages"), "workspace retrieval must call search_course_pages RPC");
    assert.ok(workspaceFound.some((entry) => entry.text.includes("Postgres narrow candidate marker")));

    const askFound = await retrieveEvidence(
      { course, data },
      "postgres narrow candidate marker",
      undefined,
      { purpose: "course-ask", signal: new AbortController().signal },
    );
    assert.equal(r2Reads.length, 0, "retrieveEvidence must not read R2 snapshots");
    assert.ok(askFound.some((entry) => entry.text.includes("Postgres narrow candidate marker")));
  }

  // 2. Immediate freshness: updated Postgres rows are reflected immediately without any 30s cache.
  {
    const course = "freshness-course";
    const dataV1 = makeData(["alpha-only marker"]);
    const manifestV1 = await manifestDigest(dataV1);
    const v1 = validSnapshot(course, dataV1, manifestV1);
    await setupCourse(course, v1.revision, dataV1);
    const r2Reads: string[] = [];
    globalFixture.__corpusFixture.bucket = {
      get: async (key: string) => {
        r2Reads.push(key);
        return null;
      },
      head: async () => null,
      put: async () => {},
      delete: async () => {},
    };
    globalFixture.__corpusFixture.rpc = async (name, args) => {
      if (name === "search_course_pages") {
        const pages = globalFixture.__corpusFixture.pages.get(String(args.course_id ?? "")) ?? [];
        return {
          data: pages.map((page) => ({
            document_id: page.documentId,
            page: page.page,
            purpose: page.purpose,
            body: page.text,
            score: 0.05,
          })),
          error: null,
        };
      }
      return { data: null, error: null };
    };
    const first = await retrieveWorkspaceCourseEvidence(
      { course, data: dataV1 },
      "alpha-only marker",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      v1.revision,
    );
    assert.ok(first.some((entry) => entry.text.includes("alpha-only marker")));
    const dataV2 = makeData(["beta-only replacement marker"]);
    const manifestV2 = await manifestDigest(dataV2);
    const v2 = validSnapshot(course, dataV2, manifestV2);
    await setupCourse(course, v2.revision, dataV2);
    const second = await retrieveWorkspaceCourseEvidence(
      { course, data: dataV2 },
      "beta-only replacement marker",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      v2.revision,
    );
    assert.ok(second.some((entry) => entry.text.includes("beta-only replacement marker")));
    assert.ok(!second.some((entry) => entry.text.includes("alpha-only marker")));
    assert.equal(r2Reads.length, 0, "freshness reads must not touch R2");
  }

  // 3. Failed re-import rollback preserves pre-existing snapshot, deletes newly created snapshot.
  {
    const data = makeData(["one", "two"]);
    const course = "rollback-course";
    const manifest = await manifestDigest(data);
    const expected = validSnapshot(course, data, manifest);
    await setupCourse(course, "rev-old", data);
    const corpus = makeCorpus(course, data);
    const revision = expected.revision;
    const key = expected.key;
    const existing = snapshotObject(expected.body, {
      customMetadata: { course, manifest, revision },
    });
    const makeBucket = (initial: Map<string, unknown>) => {
      const store = new Map(initial);
      const deletes: string[] = [];
      const puts: { key: string; options: unknown }[] = [];
      return {
        store,
        deletes,
        puts,
        bucket: {
          get: async () => null,
          head: async (keyName: string) => store.get(keyName) ?? null,
          put: async (keyName: string, value: unknown, options?: unknown) => {
            store.set(keyName, value);
            puts.push({ key: keyName, options });
          },
          delete: async (keyName: string) => { deletes.push(keyName); store.delete(keyName); },
        },
      };
    };
    const request = () => new Request("https://example.test/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(corpus),
    });

    const preserved = makeBucket(new Map([[key, existing]]));
    globalFixture.__corpusFixture.bucket = preserved.bucket;
    globalFixture.__corpusFixture.rpc = async () => ({ data: null, error: { message: "replace failed" } });
    await assert.rejects(() => importCorpus({ course, data }, request()), (error: unknown) =>
      Boolean(error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 503),
    );
    assert.equal(preserved.deletes.length, 0, "rollback must not delete a pre-existing snapshot");
    assert.ok(preserved.store.has(key), "pre-existing snapshot artifact must be preserved");
    const putMeta = (preserved.puts[0]?.options as { customMetadata?: Record<string, string> })?.customMetadata;
    assert.deepEqual(putMeta, { course, manifest, revision });

    const headFailed = makeBucket(new Map());
    let headFailedRpcCalls = 0;
    globalFixture.__corpusFixture.bucket = {
      ...headFailed.bucket,
      head: async () => {
        throw new Error("Simulated transient R2 head outage");
      },
    };
    globalFixture.__corpusFixture.rpc = async () => {
      headFailedRpcCalls += 1;
      return { data: null, error: null };
    };
    await assert.rejects(() => importCorpus({ course, data }, request()), (error: unknown) =>
      Boolean(
        error &&
        typeof error === "object" &&
        "status" in error &&
        (error as { status?: number }).status === 503 &&
        (error as { message?: string }).message === "Course update failed.",
      ),
    );
    assert.equal(headFailed.puts.length, 0, "transient r2.head failure must abort before r2.put");
    assert.equal(headFailed.deletes.length, 0, "transient r2.head failure must not issue r2.delete");
    assert.equal(headFailedRpcCalls, 0, "transient r2.head failure must abort before replace_corpus");
    assert.ok(!headFailed.store.has(key));

    const created = makeBucket(new Map());
    globalFixture.__corpusFixture.bucket = created.bucket;
    globalFixture.__corpusFixture.rpc = async () => ({ data: null, error: { message: "replace failed" } });
    await assert.rejects(() => importCorpus({ course, data }, request()));
    assert.deepEqual(created.deletes, [key], "rollback must delete a snapshot newly created by the failed import");
    assert.ok(!created.store.has(key));

    const succeeded = makeBucket(new Map());
    globalFixture.__corpusFixture.bucket = succeeded.bucket;
    globalFixture.__corpusFixture.rpc = async () => ({ data: null, error: null });
    const result = await importCorpus({ course, data }, request());
    assert.equal(result.revision, revision);
    assert.ok(succeeded.store.has(key));
    assert.equal(succeeded.deletes.length, 0);
  }

  // 3b. NUL-byte sanitization and validation error mapping (HTTP 400 vs 503).
  {
    const course = "nul-sanitize-course";
    const data = makeData(["Clean page one", "Clean page two"]);
    const manifest = await manifestDigest(data);
    const cleanCorpus = makeCorpus(course, data);
    const expected = validSnapshot(course, data, manifest);
    const dirtyCorpus = {
      ...cleanCorpus,
      pages: cleanCorpus.pages.map((page, index) =>
        index === 0 ? { ...page, text: "Clean\0 page\u0000 one" } : page,
      ),
    };
    const putPayloads: string[] = [];
    let rpcItems: { text: string }[] = [];
    globalFixture.__corpusFixture.bucket = {
      get: async () => null,
      head: async () => null,
      put: async (_key: string, value: unknown) => {
        putPayloads.push(new TextDecoder().decode(value as Uint8Array));
      },
      delete: async () => {},
    };
    globalFixture.__corpusFixture.rpc = async (name, args) => {
      if (name === "replace_corpus") {
        rpcItems = args.items as { text: string }[];
      }
      return { data: null, error: null };
    };
    const dirtyRequest = () => new Request("https://example.test/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dirtyCorpus),
    });
    const result = await importCorpus({ course, data }, dirtyRequest());
    assert.equal(result.revision, expected.revision, "sanitized corpus revision must match clean snapshot revision");
    assert.equal(rpcItems[0]?.text, "Clean page one", "replace_corpus must receive NUL-stripped page text");
    assert.ok(!putPayloads[0]?.includes("\0"), "R2 snapshot payload must not contain NUL bytes");

    for (const pgError of [
      { code: "22P05", message: "unsupported Unicode escape sequence" },
      { code: "23503", message: "insert or update on table pages violates foreign key constraint" },
      { code: "P0001", message: "Catalog mismatch" },
      { code: "P0001", message: "Missing page" },
    ]) {
      globalFixture.__corpusFixture.rpc = async () => ({ data: null, error: pgError });
      await assert.rejects(
        () => importCorpus({ course, data }, dirtyRequest()),
        (error: unknown) =>
          Boolean(error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 400),
        `replace_corpus validation error (${pgError.code}) must map to HTTP 400`,
      );
    }
  }

  // 3c. Course-scoped model probe prompts cover every catalog course without ointment fallback.
  {
    const { COURSE_PROBE_QUESTIONS, courseProbeQuestion } = corpusModule as {
      COURSE_PROBE_QUESTIONS: Record<string, string>;
      courseProbeQuestion(course: { id: string; title: string; data: unknown }): string;
    };
    const catalogIds = [
      "pharmacy-practice-iii",
      "pharmacokinetics",
      "pharmaceutical-biotechnology",
      "pharmaceutical-care-i-health-module",
      "public-health-policy",
      "principles-of-drug-action-ii",
    ];
    for (const id of catalogIds) {
      assert.ok(COURSE_PROBE_QUESTIONS[id], `missing probe question for catalog course ${id}`);
      const question = courseProbeQuestion({ id, title: id, data: makeData(["Page 1"]) });
      assert.equal(question, COURSE_PROBE_QUESTIONS[id]);
      if (id !== "pharmacy-practice-iii") {
        assert.ok(
          !/ointment/i.test(question),
          `course ${id} must not fall back to the Pharmacy Practice III ointment probe`,
        );
      }
    }
    const fallbackData = {
      ...makeData(["Page 1"]),
      objectives: [{ id: "L1-LO1", title: "Explain renal clearance mechanisms", topic: "Renal" }],
    };
    const fallbackPrompt = courseProbeQuestion({
      id: "future-elective",
      title: "Future Elective",
      data: fallbackData,
    });
    assert.match(fallbackPrompt, /Explain renal clearance mechanisms/);
    assert.ok(!/ointment/i.test(fallbackPrompt));
  }

  // 4. Batched revision query returns only courses whose manifests match.
  {
    const data = makeData(["query"]);
    const other = makeData(["query other"]);
    const manifest = await setupCourse("batch-a", "rev-a", data);
    await setupCourse("batch-b", "rev-b", other);
    const revisions = await (corpusModule as {
      currentCorpusRevisions(scopes: { course: string; manifest: string }[]): Promise<Map<string, string>>;
    }).currentCorpusRevisions([
      { course: "batch-a", manifest },
      { course: "batch-b", manifest: "wrong-manifest" },
    ]);
    assert.equal(revisions.get("batch-a"), "rev-a");
    assert.equal(revisions.has("batch-b"), false);
  }

  // 4b. Workspace semantic gating rejects low-similarity rows and score-0 selected fallbacks on factual queries.
  {
    const course = "workspace-semantic-gate";
    const data = makeData(["Vancomycin renal clearance dosing slide."]);
    const manifest = await manifestDigest(data);
    const valid = validSnapshot(course, data, manifest);
    await setupCourse(course, valid.revision, data);
    const embedding512 = {
      alias: "Qwen3 VL Embedding 8B",
      values: Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0)),
    };
    let lastIncludeScopedFallback: unknown = null;
    globalFixture.__corpusFixture.rpc = async (name, args) => {
      if (name === "search_course_pages") {
        lastIncludeScopedFallback = args.include_scoped_fallback;
        return {
          data: [
            {
              document_id: "doc-1",
              page: 1,
              purpose: "teaching",
              body: "Vancomycin renal clearance dosing slide.",
              score: 0.01639,
              semantic_similarity: args.query_vector ? 0.1 : null,
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    };
    const lowSim = await retrieveWorkspaceCourseEvidence(
      { course, data },
      "unrelated quantum gravity question",
      undefined,
      embedding512,
      new AbortController().signal,
      undefined,
      valid.revision,
    );
    assert.equal(lowSim.length, 0, "low semantic_similarity without lexical hits must be rejected");

    const selectedFactual = await retrieveWorkspaceCourseEvidence(
      { course, data },
      "unrelated quantum gravity question",
      new Set(["doc-1"]),
      undefined,
      new AbortController().signal,
      undefined,
      valid.revision,
    );
    assert.equal(selectedFactual.length, 0, "factual selected-source query must reject score-0 fallback");
    assert.equal(lastIncludeScopedFallback, false, "factual selected-source query must disable scoped fallback");

    const selectedBroad = await retrieveWorkspaceCourseEvidence(
      { course, data },
      "Summarize this lecture",
      new Set(["doc-1"]),
      undefined,
      new AbortController().signal,
      undefined,
      valid.revision,
      { allowBroadFallback: true },
    );
    assert.equal(selectedBroad.length, 1, "broad selected-source query must retain fallback pages");
    assert.equal(lastIncludeScopedFallback, true, "broad selected-source query must enable scoped fallback");

    globalFixture.__corpusFixture.rpc = async (name) => {
      if (name === "search_course_pages") {
        return {
          data: [
            {
              document_id: "doc-1",
              page: 1,
              purpose: "teaching",
              body: "Vancomycin renal clearance dosing slide.",
              score: 0.01639,
              semantic_similarity: 0.72,
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    };
    const highSim = await retrieveWorkspaceCourseEvidence(
      { course, data },
      "paraphrase about kidney drug elimination",
      undefined,
      embedding512,
      new AbortController().signal,
      undefined,
      valid.revision,
    );
    assert.equal(highSim.length, 1, "high semantic_similarity above calibrated floor must be kept");
  }

  // 4c. Corpus revision history, R2 snapshot rollback, and admin audit log verification.
  {
    const course = "rollback-course";
    const dataV1 = makeData(["First version pharmacology lecture"]);
    const dataV2 = makeData(["Second broken pharmacology lecture"]);
    const manifest = await manifestDigest(dataV1);
    globalFixture.__corpusFixture.revisions = [];
    globalFixture.__corpusFixture.auditLog = [];
    globalFixture.__corpusFixture.courses.set(course, { id: course, manifest, revision: "0".repeat(64) });
    const stored = new Map<string, Uint8Array>();
    let replaceCalls = 0;
    globalFixture.__corpusFixture.bucket = {
      head: async (key: string) => (stored.has(key) ? { key } : null),
      get: async (key: string) => {
        const bytes = stored.get(key);
        return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
      },
      put: async (key: string, value: unknown) => {
        stored.set(key, value instanceof Uint8Array ? value.slice() : new TextEncoder().encode(String(value)));
      },
      delete: async (key: string) => {
        stored.delete(key);
      },
    };
    globalFixture.__corpusFixture.rpc = async (name, args) => {
      if (name === "replace_corpus") {
        replaceCalls += 1;
        globalFixture.__corpusFixture.courses.set(course, {
          id: course,
          manifest: String(args.expected_manifest),
          revision: String(args.new_revision),
        });
      }
      return { data: null, error: null };
    };

    const reqFor = (d: ReturnType<typeof makeData>) =>
      new Request("https://example.test/api/finals-admin?action=import-corpus", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeCorpus(course, d)),
      });

    const imp1 = await importCorpus({ course, data: dataV1 }, reqFor(dataV1), "owner-alpha");
    assert.equal(imp1.previousRevision, "0".repeat(64));
    const imp2 = await importCorpus({ course, data: dataV2 }, reqFor(dataV2), "owner-beta");
    assert.equal(imp2.previousRevision, imp1.revision);
    assert.equal(globalFixture.__corpusFixture.revisions.length, 2);

    // Reject invalid revision hash (400) without calling replace_corpus
    const callsBeforeInvalid = replaceCalls;
    await assert.rejects(
      () => rollbackCorpus({ course, data: dataV1 }, "not-a-sha256", "owner-alpha"),
      (err: unknown) => Boolean(err && typeof err === "object" && (err as { status?: number }).status === 400),
    );
    assert.equal(replaceCalls, callsBeforeInvalid);

    // Reject missing snapshot (404)
    await assert.rejects(
      () => rollbackCorpus({ course, data: dataV1 }, "f".repeat(64), "owner-alpha"),
      (err: unknown) => Boolean(err && typeof err === "object" && (err as { status?: number }).status === 404),
    );
    assert.equal(replaceCalls, callsBeforeInvalid);

    // Reject tampered snapshot bytes (409)
    const tamperedKey = `finals/${course}/corpus-${"e".repeat(64)}.json`;
    stored.set(tamperedKey, new TextEncoder().encode(JSON.stringify({ tampered: true })));
    await assert.rejects(
      () => rollbackCorpus({ course, data: dataV1 }, "e".repeat(64), "owner-alpha"),
      (err: unknown) => Boolean(err && typeof err === "object" && (err as { status?: number }).status === 409),
    );
    assert.equal(replaceCalls, callsBeforeInvalid);

    // Reject manifest mismatch (409)
    const otherData = makeData(["Other doc"], "b".repeat(64));
    await assert.rejects(
      () => rollbackCorpus({ course, data: otherData }, imp1.revision, "owner-alpha"),
      (err: unknown) => Boolean(err && typeof err === "object" && (err as { status?: number }).status === 409),
    );
    assert.equal(replaceCalls, callsBeforeInvalid);

    // Roll back to V1 snapshot successfully
    const rolled = await rollbackCorpus({ course, data: dataV1 }, imp1.revision, "owner-gamma");
    assert.equal(rolled.revision, imp1.revision);
    assert.equal(rolled.previousRevision, imp2.revision);
    assert.equal(globalFixture.__corpusFixture.courses.get(course)?.revision, imp1.revision);
    assert.equal(globalFixture.__corpusFixture.revisions[0]?.source_action, "rollback-corpus");
    assert.equal(globalFixture.__corpusFixture.revisions[0]?.actor_id, "owner-gamma");

    // Simulate expired V2 snapshot and verify listCourseCorpusRevisions flags
    stored.delete(`finals/${course}/corpus-${imp2.revision}.json`);
    const listed = await listCourseCorpusRevisions(course, { limit: 10 });
    assert.equal(listed.activeRevision, imp1.revision);
    assert.equal(listed.retentionHours, 24);
    assert.equal(listed.revisions[0]?.active, true);
    assert.equal(listed.revisions[0]?.snapshotAvailable, true);
    const v2Row = listed.revisions.find((row) => row.revision === imp2.revision);
    assert.equal(v2Row?.active, false);
    assert.equal(v2Row?.snapshotAvailable, false);

    // Audit logger sanitizes secrets/PII and lists entries
    const cleanMeta = sanitizeAuditMetadata({
      documents: 3,
      pages: 42,
      secretToken: "leaked",
      studentEmail: "student@ou.edu",
      ok: true,
    });
    assert.deepEqual(cleanMeta, { documents: 3, pages: 42, ok: true });
    await recordAdminAuditEvent({
      actorId: "owner-gamma",
      action: "rollback-corpus",
      courseId: course,
      previousRevision: imp2.revision,
      newRevision: imp1.revision,
      status: "succeeded",
      metadata: { documents: 1, pages: 1, authorization: "Bearer nope" },
    });
    const audit = await listAdminAuditLog({ course, limit: 10 });
    assert.equal(audit.entries.length, 1);
    assert.equal(audit.entries[0]?.actorId, "owner-gamma");
    assert.equal(audit.entries[0]?.action, "rollback-corpus");
    assert.deepEqual(audit.entries[0]?.metadata, { documents: 1, pages: 1 });
  }

  // 5. Static guard: batched chat queries retain quoted dual FTS and purpose filtering.
  const retrievalSource = await (await import("node:fs/promises")).readFile(
    new URL("../lib/chat/retrieval.ts", import.meta.url),
    "utf8",
  );
  const corpusSource = await (await import("node:fs/promises")).readFile(
    new URL("../lib/finals/corpus.ts", import.meta.url),
    "utf8",
  );
  const storeSource = await (await import("node:fs/promises")).readFile(
    new URL("../lib/chat/store.ts", import.meta.url),
    "utf8",
  );
  assert.match(retrievalSource, /search @@ \(websearch_to_tsquery\('english',\s*\?\)\s*\|\|\s*websearch_to_tsquery\('simple',\s*\?\)\)/, "batched retrieval must use dual FTS");
  assert.match(corpusSource, /selectedSearchPurposes\(selectedDocs/, "purpose filtering must stay wired to selected docs");
  assert.match(corpusSource, /allowed_purposes\s*:\s*allowedPurposes/, "search RPC must pass purpose allowlist");
  assert.doesNotMatch(corpusSource, /\bgetIndex\b|\breadCorpus\b|\bfetchCorpusFromDatabase\b|\bmaxCacheBytes\b/, "hot paths must not retain in-Worker corpus cache or full-table pagination");
  assert.match(storeSource, /ftsQuery\(words\)/, "fullTextQuery must keep safely quoted FTS output");
  const seedSource = await (await import("node:fs/promises")).readFile(
    new URL("../scripts/migration/seed.mjs", import.meta.url),
    "utf8",
  );
  assert.match(seedSource, /\bmanifest,/, "seed snapshot payload includes manifest metadata");
  assert.match(seedSource, /const revision = hash\(corpus\)/, "seed revision hashes canonical snapshot content");
  const courseSetupSource = await (await import("node:fs/promises")).readFile(
    new URL("../components/finals/CourseSetup.tsx", import.meta.url),
    "utf8",
  );
  assert.match(courseSetupSource, /view=verify-files/, "CourseSetup must wire GET /api/finals-admin?view=verify-files");
  assert.match(courseSetupSource, /Verify PDF hashes/, "CourseSetup must render Verify PDF hashes button");
  assert.match(courseSetupSource, /view=corpus-revisions/, "CourseSetup must wire GET /api/finals-admin?view=corpus-revisions");
  assert.match(courseSetupSource, /view=audit-log/, "CourseSetup must wire GET /api/finals-admin?view=audit-log");
  assert.match(courseSetupSource, /action=rollback-corpus/, "CourseSetup must wire POST /api/finals-admin?action=rollback-corpus");
  assert.match(courseSetupSource, /Recent corpus revisions/, "CourseSetup must render Recent corpus revisions section");
  assert.match(courseSetupSource, /Recent admin activity/, "CourseSetup must render Recent admin activity section");
  const adminRouteSource = await (await import("node:fs/promises")).readFile(
    new URL("../app/api/finals-admin/route.ts", import.meta.url),
    "utf8",
  );
  for (const requiredAction of [
    "import-corpus",
    "rollback-corpus",
    "embed-corpus",
    "upload-pdf",
    "regrade-php-q11",
    "approve-question-report",
    "reject-question-report",
    "rollback-question-report",
    "retry-question-report",
  ]) {
    assert.ok(adminRouteSource.includes(requiredAction), `finals-admin route must handle ${requiredAction}`);
  }

  console.log("Corpus snapshot, freshness, rollback, and dual-FTS/purpose checks passed.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
