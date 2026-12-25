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
  pages: Map<
    string,
    { documentId: string; page: number; purpose: string; text: string }[]
  >;
  rpc: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{
    data?: unknown;
    error?: { message?: string; code?: string } | null;
  }>;
};

const globalFixture = globalThis as typeof globalThis & {
  __corpusFixture: Fixture;
};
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
  rpc: async () => ({ data: null, error: null }),
};

const bundled = await build({
  stdin: {
    contents: `export { lecturePages, manifestDigest, retrieveWorkspaceCourseEvidence, importCorpus, currentCorpusRevisions } from './lib/finals/corpus';`,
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
          if (args.importer.includes("/lib/finals/"))
            return { path: "finals-db", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^@\/db$/ }, () => ({
          path: "database",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/evidence.ts"))
            return { path: "catalog", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({
          path: "admission",
          namespace: "fixture",
        }));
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
              const spec = { table, columns, equals: [], in: null, range: null };
              const builder = {
                select(value) { spec.columns = value; return builder; },
                eq(column, value) { spec.equals.push([column, value]); return builder; },
                in(column, values) { spec.in = [column, values]; return builder; },
                order() { return builder; },
                range(from, to) { spec.range = [from, to]; return builder; },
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
                if (spec.table === "courses") {
                  let rows = [...current.courses.values()];
                  if (spec.in) rows = rows.filter((row) => spec.in[1].includes(row.id));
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
                  if (spec.in) rows = rows.filter(row => spec.in[1].includes(row.documentId));
                  if (spec.range) rows = rows.slice(spec.range[0], spec.range[1] + 1);
                  return { data: rows, error: null };
                }
                return { data: [], error: null };
              }
              return builder;
            }
            export function database() {
              return {
                from(table) { return query(table); },
                rpc(name, args) { return fixture().rpc(name, args); },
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
  const { manifestDigest, retrieveWorkspaceCourseEvidence, importCorpus } =
    corpusModule as {
      manifestDigest(data: unknown): Promise<string>;
      retrieveWorkspaceCourseEvidence(
        scope: { course: string; data: unknown },
        query: string,
        selected: ReadonlySet<string> | undefined,
        embedding: undefined,
        signal: AbortSignal,
        tutorPrompt?: string,
        knownRevision?: string | null,
      ): Promise<
        { text: string; source: { documentId: string; page: number } }[]
      >;
      importCorpus(
        scope: { course: string; data: unknown },
        request: Request,
      ): Promise<{ revision: string }>;
    };

  const makeData = (texts: string[], sha = "a".repeat(64)) => ({
    documents: [
      {
        id: "doc-1",
        title: "Fixture Lecture",
        file: "doc-1.pdf",
        bytes: 10,
        sha256: sha,
        pages: texts.length,
        group: "fixture",
        kind: "slide",
        relativePath: "doc-1.pdf",
      },
    ],
    pages: texts.map((text, index) => ({
      documentId: "doc-1",
      page: index + 1,
      text,
    })),
    objectives: [],
    finalScope: {
      teaching: { "doc-1": true },
      excludedObjectiveIds: [],
      topics: [],
    },
  });
  const makeCorpus = (course: string, data: ReturnType<typeof makeData>) => ({
    course,
    documents: data.documents.map(({ id, sha256, pages }) => ({
      id,
      sha256,
      pages,
    })),
    pages: data.documents.flatMap((document) =>
      data.pages
        .filter((page) => page.documentId === document.id)
        .map(({ documentId, page, text }) => ({
          documentId,
          page,
          text,
          purpose: "teaching" as const,
        })),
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
  const snapshotObject = (
    body: unknown,
    options: {
      size?: number;
      customMetadata?: Record<string, string>;
      json?: () => Promise<unknown>;
    } = {},
  ) => {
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

  async function setupCourse(
    course: string,
    revision: string,
    data: ReturnType<typeof makeData>,
  ) {
    const manifest = await manifestDigest(data);
    globalFixture.__corpusFixture.courses.set(course, {
      id: course,
      manifest,
      revision,
    });
    globalFixture.__corpusFixture.documents.set(
      course,
      data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })),
    );
    globalFixture.__corpusFixture.pages.set(
      course,
      data.pages.map(({ documentId, page, text }) => ({
        documentId,
        page,
        purpose: "teaching",
        text,
      })),
    );
    return manifest;
  }

  // A cold exam build must retain page 501 without reading any unselected documents.
  {
    const course = "lecture-pages";
    const data = makeData(
      Array.from({ length: 501 }, (_, n) => "Lecture " + (n + 1)),
    );
    await setupCourse(course, "fixture-revision", data);
    const rows = globalFixture.__corpusFixture.pages.get(course)!;
    rows.unshift({
      documentId: "other",
      page: 1,
      purpose: "teaching",
      text: "Not selected",
    });
    rows[10].purpose = "key";
    const read = () =>
      corpusModule.lecturePages(
        { course, data },
        [],
        ["doc-1"],
        new AbortController().signal,
      );
    const result = await read();
    assert.equal(result.pages.length, 500);
    assert.equal(result.pages.at(-1).text, "Lecture 501");
    assert.equal(result.revision, "fixture-revision");
    rows.pop();
    await assert.rejects(read(), /Full lecture text/);
  }

  // 1. Corrupt, oversized, malformed, tampered, and mismatched snapshots fall back to Postgres.
  const fallbackCases: Array<{
    label: string;
    build: (
      course: string,
      manifest: string,
      revision: string,
      valid: ReturnType<typeof validSnapshot>,
    ) => unknown;
  }> = [
    {
      label: "corrupt-json",
      build: (_course, manifest, revision, valid) =>
        snapshotObject(valid.body, {
          customMetadata: { course: _course, manifest, revision },
          json: async () => {
            throw new SyntaxError("bad json");
          },
        }),
    },
    {
      label: "oversized",
      build: (course, manifest, revision, valid) =>
        snapshotObject(valid.body, {
          size: 9_000_001,
          customMetadata: { course, manifest, revision },
        }),
    },
    {
      label: "invalid-shape",
      build: (course, manifest, revision) =>
        snapshotObject(
          { course, manifest, documents: [], pages: [{ nope: true }] },
          { customMetadata: { course, manifest, revision } },
        ),
    },
    {
      label: "wrong-course",
      build: (course, manifest, revision, valid) =>
        snapshotObject(
          { ...valid.body, course: "other-course" },
          { customMetadata: { course, manifest, revision } },
        ),
    },
    {
      label: "wrong-revision",
      build: (course, manifest, _revision, valid) =>
        snapshotObject(valid.body, {
          customMetadata: { course, manifest, revision: "stale-revision" },
        }),
    },
    {
      label: "wrong-metadata-course",
      build: (_course, manifest, revision, valid) =>
        snapshotObject(valid.body, {
          customMetadata: { course: "other-course", manifest, revision },
        }),
    },
    {
      label: "tampered-content",
      build: (course, manifest, revision, valid) =>
        snapshotObject(
          {
            ...valid.body,
            pages: [
              {
                ...(valid.body as { pages: Record<string, unknown>[] })
                  .pages[0],
                text: "Tampered content not matching the revision hash.",
              },
            ],
          },
          { customMetadata: { course, manifest, revision } },
        ),
    },
    {
      label: "wrong-manifest",
      build: (course, manifest, revision, valid) =>
        snapshotObject(
          { ...valid.body, manifest: "b".repeat(64) },
          { customMetadata: { course, manifest, revision } },
        ),
    },
  ] as const;

  for (const { label, build } of fallbackCases) {
    const data = makeData(["Fallback database marker text."]);
    const manifest = await manifestDigest(data);
    const valid = validSnapshot(label, data, manifest);
    await setupCourse(label, valid.revision, data);
    const readBody = build(label, manifest, valid.revision, valid);
    const reads: string[] = [];
    globalFixture.__corpusFixture.bucket = {
      get: async (key: string) => {
        reads.push(key);
        assert.equal(key, `finals/${label}/corpus-${valid.revision}.json`);
        return readBody;
      },
      head: async () => null,
      put: async () => {},
      delete: async () => {},
    };
    const found = await retrieveWorkspaceCourseEvidence(
      { course: label, data },
      "fallback database marker",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      valid.revision,
    );
    assert.equal(reads.length, 1, `${label}: should attempt snapshot read`);
    assert.ok(
      found.some((entry) => entry.text.includes("Fallback database marker")),
      `${label}: invalid snapshot must fall back to Postgres corpus`,
    );
  }

  // Valid seed-style snapshot without customMetadata still validates manifest + content hash.
  {
    const course = "seed-style";
    const data = makeData(["Snapshot marker r2-only text."]);
    const manifest = await manifestDigest(data);
    const valid = validSnapshot(course, data, manifest, { omitMetadata: true });
    await setupCourse(course, valid.revision, data);
    globalFixture.__corpusFixture.pages.set(course, [
      {
        documentId: "doc-1",
        page: 1,
        purpose: "teaching",
        text: "Database fallback should not win.",
      },
    ]);
    globalFixture.__corpusFixture.bucket = {
      get: async (key: string) => {
        assert.equal(key, valid.key);
        return valid.object;
      },
      head: async () => null,
      put: async () => {},
      delete: async () => {},
    };
    const found = await retrieveWorkspaceCourseEvidence(
      { course, data },
      "snapshot marker r2 only",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      valid.revision,
    );
    assert.ok(
      found.some((entry) =>
        entry.text.includes("Snapshot marker r2-only text."),
      ),
    );
    assert.ok(
      !found.some((entry) =>
        entry.text.includes("Database fallback should not win"),
      ),
    );
  }

  // 2. Cache TTL/revision freshness: new revision bypasses warm cache and uses new snapshot.
  {
    const course = "freshness-course";
    const dataV1 = makeData(["alpha-only marker"]);
    const manifestV1 = await manifestDigest(dataV1);
    const v1 = validSnapshot(course, dataV1, manifestV1);
    await setupCourse(course, v1.revision, dataV1);
    const reads: string[] = [];
    let current = v1.object;
    globalFixture.__corpusFixture.bucket = {
      get: async (key: string) => {
        reads.push(key);
        return current;
      },
      head: async () => null,
      put: async () => {},
      delete: async () => {},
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
    assert.equal(reads.length, 1);
    // Warm cache with same revision avoids a second R2 read.
    await retrieveWorkspaceCourseEvidence(
      { course, data: dataV1 },
      "alpha-only marker",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      v1.revision,
    );
    assert.equal(
      reads.length,
      1,
      "warm snapshot cache should avoid duplicate R2 read",
    );
    // A new revision must bypass the 30s TTL cache immediately.
    const dataV2 = makeData(["beta-only replacement marker"]);
    const manifestV2 = await manifestDigest(dataV2);
    const v2 = validSnapshot(course, dataV2, manifestV2);
    globalFixture.__corpusFixture.courses.set(course, {
      id: course,
      manifest: manifestV2,
      revision: v2.revision,
    });
    globalFixture.__corpusFixture.pages.set(
      course,
      dataV2.pages.map(({ documentId, page, text }) => ({
        documentId,
        page,
        purpose: "teaching",
        text,
      })),
    );
    current = v2.object;
    const second = await retrieveWorkspaceCourseEvidence(
      { course, data: dataV2 },
      "beta-only replacement marker",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      v2.revision,
    );
    assert.equal(reads.length, 2, "new revision must read the new snapshot");
    assert.ok(
      second.some((entry) =>
        entry.text.includes("beta-only replacement marker"),
      ),
    );
    assert.ok(
      !second.some((entry) => entry.text.includes("alpha-only marker")),
    );
    // Also verify implicit revision lookup (no knownRevision) does not serve stale cache.
    globalFixture.__corpusFixture.courses.set(course, {
      id: course,
      manifest: manifestV1,
      revision: v1.revision,
    });
    globalFixture.__corpusFixture.pages.set(
      course,
      dataV1.pages.map(({ documentId, page, text }) => ({
        documentId,
        page,
        purpose: "teaching",
        text,
      })),
    );
    current = v1.object;
    const third = await retrieveWorkspaceCourseEvidence(
      { course, data: dataV1 },
      "alpha-only marker",
      undefined,
      undefined,
      new AbortController().signal,
    );
    assert.ok(third.some((entry) => entry.text.includes("alpha-only marker")));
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
          delete: async (keyName: string) => {
            deletes.push(keyName);
            store.delete(keyName);
          },
        },
      };
    };
    const request = () =>
      new Request("https://example.test/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(corpus),
      });

    const preserved = makeBucket(new Map([[key, existing]]));
    globalFixture.__corpusFixture.bucket = preserved.bucket;
    globalFixture.__corpusFixture.rpc = async () => ({
      data: null,
      error: { message: "replace failed" },
    });
    await assert.rejects(
      () => importCorpus({ course, data }, request()),
      (error: unknown) =>
        Boolean(
          error &&
          typeof error === "object" &&
          "status" in error &&
          (error as { status?: number }).status === 503,
        ),
    );
    assert.equal(
      preserved.deletes.length,
      0,
      "rollback must not delete a pre-existing snapshot",
    );
    assert.ok(
      preserved.store.has(key),
      "pre-existing snapshot artifact must be preserved",
    );
    const putMeta = (
      preserved.puts[0]?.options as { customMetadata?: Record<string, string> }
    )?.customMetadata;
    assert.deepEqual(putMeta, { course, manifest, revision });

    const created = makeBucket(new Map());
    globalFixture.__corpusFixture.bucket = created.bucket;
    await assert.rejects(() => importCorpus({ course, data }, request()));
    assert.deepEqual(
      created.deletes,
      [key],
      "rollback must delete a snapshot newly created by the failed import",
    );
    assert.ok(!created.store.has(key));

    const succeeded = makeBucket(new Map());
    globalFixture.__corpusFixture.bucket = succeeded.bucket;
    globalFixture.__corpusFixture.rpc = async () => ({
      data: null,
      error: null,
    });
    const result = await importCorpus({ course, data }, request());
    assert.equal(result.revision, revision);
    assert.ok(succeeded.store.has(key));
    assert.equal(succeeded.deletes.length, 0);
  }

  // 4. Batched revision query returns only courses whose manifests match.
  {
    const data = makeData(["query"]);
    const other = makeData(["query other"]);
    const manifest = await setupCourse("batch-a", "rev-a", data);
    await setupCourse("batch-b", "rev-b", other);
    const revisions = await (
      corpusModule as {
        currentCorpusRevisions(
          scopes: { course: string; manifest: string }[],
        ): Promise<Map<string, string>>;
      }
    ).currentCorpusRevisions([
      { course: "batch-a", manifest },
      { course: "batch-b", manifest: "wrong-manifest" },
    ]);
    assert.equal(revisions.get("batch-a"), "rev-a");
    assert.equal(revisions.has("batch-b"), false);
  }

  // 5. Static guard: batched chat queries retain quoted dual FTS and purpose filtering.
  const retrievalSource = await (
    await import("node:fs/promises")
  ).readFile(new URL("../lib/chat/retrieval.ts", import.meta.url), "utf8");
  const corpusSource = await (
    await import("node:fs/promises")
  ).readFile(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  const storeSource = await (
    await import("node:fs/promises")
  ).readFile(new URL("../lib/chat/store.ts", import.meta.url), "utf8");
  assert.match(
    retrievalSource,
    /to_tsvector\('english'[\s\S]*to_tsvector\('simple'/,
    "batched retrieval must use dual FTS",
  );
  assert.match(
    corpusSource,
    /selectedSearchPurposes\(selectedDocs/,
    "purpose filtering must stay wired to selected docs",
  );
  assert.match(
    corpusSource,
    /allowed_purposes\s*:\s*allowedPurposes/,
    "hybrid_search must pass purpose allowlist",
  );
  assert.match(
    storeSource,
    /ftsQuery\(words\)/,
    "fullTextQuery must keep safely quoted FTS output",
  );
  const seedSource = await (
    await import("node:fs/promises")
  ).readFile(new URL("../scripts/migration/seed.mjs", import.meta.url), "utf8");
  assert.match(
    seedSource,
    /\bmanifest,/,
    "seed snapshot payload includes manifest metadata",
  );
  assert.match(
    seedSource,
    /const revision = hash\(corpus\)/,
    "seed revision hashes canonical snapshot content",
  );

  console.log(
    "Corpus snapshot, freshness, rollback, and dual-FTS/purpose checks passed.",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
