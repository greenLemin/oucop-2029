import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { btree_gin } from "@electric-sql/pglite/contrib/btree_gin";
import { listCourseDataFiles } from "./migration/collect";
import {
  OCR_TEACHING_PAGE_OVERRIDES,
  PAGE_TEXT_OVERRIDES,
  applyPageOverrides,
  pageKey,
  seedDatabase,
} from "./migration/seed.mjs";
import {
  parseEmbedConfig,
  runEmbed,
} from "./migration/embed.mjs";

function adaptForPglite(sql: string) {
  return sql
    .replace(/halfvec\(512\)/g, "halfvec")
    .replace(/set\s+hnsw\.iterative_scan\s*=\s*'[^']*'/gi, "")
    .replace(/create index if not exists chunks_embedding_[\s\S]*?;/g, "");
}

// 1. Deterministic lexicographical sorting in collect.ts
{
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "verify-collect-sort-"));
  try {
    for (const name of ["z.json", "b-2.json", "a.json", "b-10.json", "m.json"]) {
      await writeFile(path.join(tmpDir, name), "{}");
    }
    assert.deepEqual(
      listCourseDataFiles(tmpDir),
      ["a.json", "b-10.json", "b-2.json", "m.json", "z.json"],
      "listCourseDataFiles must sort filenames lexicographically",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  const realDataFiles = listCourseDataFiles("data");
  assert.deepEqual(
    realDataFiles,
    [...realDataFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    "real data/ listing must be sorted lexicographically",
  );

  // Verify all 30 explicit overrides in seed.mjs map to valid (course, documentId, page) entries in data/*.json
  assert.equal(OCR_TEACHING_PAGE_OVERRIDES.length, 29);
  assert.equal(PAGE_TEXT_OVERRIDES.length, 1);

  const indexToKey = new Map<number, string>();
  const keyToIndex = new Map<string, number>();
  let idx = 0;
  for (const file of realDataFiles) {
    const data = JSON.parse(fs.readFileSync(path.join("data", file), "utf8"));
    if (!data.documents) continue;
    const course = file.slice(0, -5);
    for (const doc of data.documents) {
      for (let page = 1; page <= doc.pages; page++) {
        const key = pageKey(course, doc.id, page);
        indexToKey.set(idx, key);
        keyToIndex.set(key, idx);
        idx++;
      }
    }
  }
  assert.equal(idx, 5741, "catalog page count should remain 5741");

  const expectedLegacyOcrIndices = [
    2863, 5015, 5020, 5036, 5047, 5054, 5056, 5089, 5090, 5107, 5110, 5111,
    5112, 5113, 5121, 5122, 5123, 5125, 5126, 5131, 5132, 5144, 5150, 5176,
    5183, 5224, 5236, 5242, 5263,
  ];
  assert.deepEqual(
    OCR_TEACHING_PAGE_OVERRIDES.map(({ course, documentId, page }) =>
      keyToIndex.get(pageKey(course, documentId, page)),
    ),
    expectedLegacyOcrIndices,
    "OCR_TEACHING_PAGE_OVERRIDES must match the exact 29 historical lexicographical pages",
  );
  assert.equal(
    keyToIndex.get(
      pageKey(
        PAGE_TEXT_OVERRIDES[0].course,
        PAGE_TEXT_OVERRIDES[0].documentId,
        PAGE_TEXT_OVERRIDES[0].page,
      ),
    ),
    3634,
    "PAGE_TEXT_OVERRIDES must match historical page index 3634",
  );
  assert.ok(indexToKey.has(3634));
}

// 2. seed.mjs applies overrides by (course, documentId, page) regardless of array order
{
  const sampleRows = [
    {
      course: "pharmacokinetics",
      documentId: "l5-slides",
      page: 23,
      purpose: "noncontent",
      text: "Dose Selection and Adjustment",
    },
    {
      course: "public-health-policy",
      documentId: "l1-government-insurance",
      page: 9,
      purpose: "noncontent",
      text: "",
    },
    {
      course: "public-health-policy",
      documentId: "l1-government-insurance",
      page: 10,
      purpose: "noncontent",
      text: "Cover Slide",
    },
    {
      course: "pharmacy-practice-iii",
      documentId: "l4-slides",
      page: 31,
      purpose: "noncontent",
      text: "Questions?\0\nThis Photo by Unknown Author is licensed under CC BY-SA-NC",
    },
    {
      course: "pharmacokinetics",
      documentId: "l1-slides",
      page: 1,
      purpose: "teaching",
      text: "Hello\0World",
    },
  ];

  const ocrByKey = new Map<string, string>([
    [pageKey("pharmacokinetics", "l5-slides", 23), "OCR extracted table"],
    [pageKey("public-health-policy", "l1-government-insurance", 10), "OCR cover"],
  ]);

  const forward = applyPageOverrides(sampleRows, {
    readOcrText: (_i: number, p: { course: string; documentId: string; page: number }) =>
      ocrByKey.get(pageKey(p.course, p.documentId, p.page)) ?? null,
  });
  const reversed = applyPageOverrides([...sampleRows].reverse(), {
    readOcrText: (_i: number, p: { course: string; documentId: string; page: number }) =>
      ocrByKey.get(pageKey(p.course, p.documentId, p.page)) ?? null,
  }).reverse();

  assert.deepEqual(
    reversed,
    forward,
    "applyPageOverrides must produce identical results regardless of input order",
  );
  assert.equal(forward[0].purpose, "teaching", "override noncontent page with OCR must become teaching");
  assert.equal(forward[0].text, "Dose Selection and Adjustment\nOCR extracted table");
  assert.equal(forward[1].purpose, "noncontent", "override page without OCR stays noncontent");
  assert.equal(forward[2].purpose, "noncontent", "non-override noncontent page with OCR stays noncontent");
  assert.equal(forward[3].text, "Questions?", "text override applies by (course, documentId, page)");
  assert.equal(forward[4].text, "Hello World", "NUL bytes must be replaced with spaces");
}

// 3. seed.mjs routes chunk creation through replace_corpus and embed.mjs paginates unbounded IDs >= 1000000
const pg = new PGlite({ extensions: { btree_gin } });
try {
  const [migration0003, migration0006, migration0011] = await Promise.all([
    readFile(new URL("../supabase/migrations/202612180003_embeddings.sql", import.meta.url), "utf8"),
    readFile(new URL("../supabase/migrations/202612180006_dual_fts_purpose_filter.sql", import.meta.url), "utf8"),
    readFile(new URL("../supabase/migrations/202612180011_course_scoped_indexes.sql", import.meta.url), "utf8"),
  ]);

  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema if not exists extensions;
    create domain extensions.halfvec as real[];
    create function extensions.halfvec_cosine_distance(a extensions.halfvec, b extensions.halfvec)
    returns float8 language sql immutable strict as $$
      select 0.0::float8
    $$;
    create operator extensions.<=> (
      leftarg = extensions.halfvec,
      rightarg = extensions.halfvec,
      function = extensions.halfvec_cosine_distance
    );
    set search_path = public, extensions;
    create table public.courses(
      id text primary key,
      manifest text not null,
      revision text not null,
      final_scope jsonb
    );
    create table public.documents(
      course text references public.courses,
      id text,
      r2_key text unique not null,
      sha256 text not null,
      pages int not null,
      metadata jsonb not null,
      primary key(course, id)
    );
    create table public.pages(
      course text,
      document_id text,
      page int check(page > 0),
      purpose text not null,
      body text not null,
      search tsvector generated always as (to_tsvector('simple', body)) stored,
      primary key(course, document_id, page),
      foreign key(course, document_id) references public.documents
    );
    create index pages_search on public.pages using gin(search);
    create table public.chunks(
      id bigint primary key,
      course text not null,
      document_id text not null,
      page int not null,
      ordinal int not null,
      body text not null,
      embedding extensions.halfvec,
      foreign key(course, document_id, page) references public.pages,
      unique(course, document_id, page, ordinal)
    );
    create sequence public.new_chunk_id start with 1000000;
  `);

  await pg.exec(adaptForPglite(migration0003));
  await pg.exec(adaptForPglite(migration0006));
  await pg.exec(adaptForPglite(migration0011));

  const upsertedTables: string[] = [];
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];

  const seedDbShim = {
    from(table: string) {
      if (table === "chunks" || table === "pages") {
        throw new Error(`seed.mjs must not directly write to ${table}; use replace_corpus`);
      }
      return {
        async upsert(rows: Record<string, unknown>[]) {
          upsertedTables.push(table);
          if (table === "courses") {
            for (const r of rows) {
              await pg.query(
                `insert into public.courses(id, manifest, revision, final_scope)
                 values ($1, $2, $3, $4::jsonb)
                 on conflict (id) do update set manifest = excluded.manifest, revision = excluded.revision, final_scope = excluded.final_scope`,
                [r.id, r.manifest, r.revision, r.final_scope ? JSON.stringify(r.final_scope) : null],
              );
            }
          } else if (table === "documents") {
            for (const r of rows) {
              await pg.query(
                `insert into public.documents(course, id, r2_key, sha256, pages, metadata)
                 values ($1, $2, $3, $4, $5, $6::jsonb)
                 on conflict (course, id) do update set r2_key = excluded.r2_key, sha256 = excluded.sha256, pages = excluded.pages, metadata = excluded.metadata`,
                [r.course, r.id, r.r2_key, r.sha256, r.pages, JSON.stringify(r.metadata)],
              );
            }
          }
          return { error: null };
        },
      };
    },
    async rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      if (name === "replace_corpus") {
        await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
          args.course_id,
          args.expected_manifest,
          args.new_revision,
          JSON.stringify(args.items),
        ]);
        return { data: null, error: null };
      }
      throw new Error(`Unexpected rpc: ${name}`);
    },
  };

  const longText = "A".repeat(1700) + "B".repeat(400); // 2100 chars -> 2 chunks (0..1800, 1640..2100)
  const testPages = [
    { documentId: "doc-1", page: 1, purpose: "teaching", text: longText },
    { documentId: "doc-1", page: 2, purpose: "reference", text: "Reference dosing table" },
    { documentId: "doc-1", page: 3, purpose: "formula", text: "ke = 0.693 / t1/2" },
    { documentId: "doc-1", page: 4, purpose: "practice", text: "Practice question 1" },
    { documentId: "doc-1", page: 5, purpose: "key", text: "Answer key 1" },
    { documentId: "doc-1", page: 6, purpose: "noncontent", text: "Copyright cover slide" },
    { documentId: "doc-1", page: 7, purpose: "teaching", text: "     " },
  ];
  const tables = {
    courses: [{ id: "pharmacokinetics", manifest: "m-1", revision: "rev-1", final_scope: null }],
    documents: [{ course: "pharmacokinetics", id: "doc-1", r2_key: "finals/pk/doc-1.pdf", sha256: "sha-1", pages: 7, metadata: {} }],
    objectives: [],
    practice_exams: [],
    practice_questions: [],
    drills: [],
  };
  const snapshots = [
    {
      course: "pharmacokinetics",
      manifest: "m-1",
      revision: "rev-1",
      corpus: { pages: testPages },
    },
  ];

  await seedDatabase(seedDbShim, tables, snapshots, { log: () => {} });

  assert.ok(!upsertedTables.includes("chunks"), "seedDatabase must not upsert chunks directly");
  assert.ok(!upsertedTables.includes("pages"), "seedDatabase must not upsert pages directly");
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].name, "replace_corpus");

  const chunksRes = await pg.query<{
    id: string;
    page: number;
    ordinal: number;
    purpose: string | null;
    body: string;
  }>("select id, page, ordinal, purpose, body from public.chunks where course = 'pharmacokinetics' order by id");

  assert.equal(chunksRes.rows.length, 6, "5 chunkable pages (with 2 chunks for 2100-char page) and 0 for noncontent/blank");
  assert.ok(chunksRes.rows.every((r) => r.purpose !== null), "no chunk may have null purpose");
  assert.ok(chunksRes.rows.every((r) => r.purpose !== "noncontent"), "noncontent pages must not be chunked");
  assert.ok(chunksRes.rows.every((r) => Number(r.id) >= 1000000), "chunk IDs must come from new_chunk_id >= 1000000");
  assert.equal(chunksRes.rows[0].ordinal, 0);
  assert.equal(chunksRes.rows[0].body.length, 1800, "first window must be 1800 chars");
  assert.equal(chunksRes.rows[1].ordinal, 1);
  assert.equal(chunksRes.rows[1].body.length, 460, "second window must start at 1640 stride (2100 - 1640 = 460)");

  const firstRunMaxId = Math.max(...chunksRes.rows.map((r) => Number(r.id)));

  // Re-seeding the same course must not cause UNIQUE(course, document_id, page, ordinal) collisions
  await seedDatabase(seedDbShim, tables, snapshots, { log: () => {} });
  const reseededChunks = await pg.query<{ id: string }>(
    "select id from public.chunks where course = 'pharmacokinetics' order by id",
  );
  assert.equal(reseededChunks.rows.length, 6);
  assert.ok(
    Number(reseededChunks.rows[0].id) > firstRunMaxId,
    "re-seeding via replace_corpus must allocate fresh new_chunk_id values without collisions",
  );

  // 4. embed.mjs unbounded keyset pagination, optional COURSE / START_ID / END_ID, total logging, and 0-row failure
  await pg.exec("delete from public.chunks; delete from public.pages; delete from public.documents; delete from public.courses;");
  await pg.exec(`
    insert into public.courses(id, manifest, revision) values
      ('pharmacokinetics', 'm-pk', 'rev-pk'),
      ('public-health-policy', 'm-php', 'rev-php');
    insert into public.documents(course, id, r2_key, sha256, pages, metadata) values
      ('pharmacokinetics', 'pk-1', 'r2/pk-1', 'sha-pk', 50, '{}'),
      ('public-health-policy', 'php-1', 'r2/php-1', 'sha-php', 20, '{}');
  `);
  for (let i = 1; i <= 50; i++) {
    await pg.query(
      `insert into public.pages(course, document_id, page, purpose, body) values ('pharmacokinetics', 'pk-1', $1, 'teaching', $2)`,
      [i, `PK chunk text ${i}`],
    );
    await pg.query(
      `insert into public.chunks(id, course, document_id, page, ordinal, purpose, body) values ($1, 'pharmacokinetics', 'pk-1', $2, 0, 'teaching', $3)`,
      [1000000 + (i - 1), i, `PK chunk text ${i}`],
    );
  }
  for (let i = 1; i <= 20; i++) {
    await pg.query(
      `insert into public.pages(course, document_id, page, purpose, body) values ('public-health-policy', 'php-1', $1, 'reference', $2)`,
      [i, `PHP chunk text ${i}`],
    );
    await pg.query(
      `insert into public.chunks(id, course, document_id, page, ordinal, purpose, body) values ($1, 'public-health-policy', 'php-1', $2, 0, 'reference', $3)`,
      [2000000 + (i - 1), i, `PHP chunk text ${i}`],
    );
  }

  type QueryRecord = { gt?: number; lte?: number; course?: string; limit?: number };
  function makeEmbedDb(options: { forceZeroSave?: boolean } = {}) {
    const queries: QueryRecord[] = [];
    return {
      queries,
      from(table: string) {
        assert.equal(table, "chunks");
        const spec: QueryRecord = {};
        const builder = {
          select() { return builder; },
          gt(col: string, val: number) {
            assert.equal(col, "id");
            spec.gt = val;
            return builder;
          },
          lte(col: string, val: number) {
            assert.equal(col, "id");
            spec.lte = val;
            return builder;
          },
          eq(col: string, val: string) {
            assert.equal(col, "course");
            spec.course = val;
            return builder;
          },
          is(col: string, val: null) {
            assert.equal(col, "embedding");
            assert.equal(val, null);
            return builder;
          },
          order(col: string) {
            assert.equal(col, "id");
            return builder;
          },
          limit(n: number) {
            spec.limit = n;
            return builder;
          },
          async then(resolve: (val: unknown) => void, reject: (err: unknown) => void) {
            try {
              queries.push({ ...spec });
              const clauses = ["embedding is null"];
              const params: unknown[] = [];
              if (spec.gt !== undefined) {
                params.push(spec.gt);
                clauses.push(`id > $${params.length}`);
              }
              if (spec.lte !== undefined) {
                params.push(spec.lte);
                clauses.push(`id <= $${params.length}`);
              }
              if (spec.course !== undefined) {
                params.push(spec.course);
                clauses.push(`course = $${params.length}`);
              }
              params.push(spec.limit ?? 32);
              const res = await pg.query<{ id: string; body: string }>(
                `select id, body from public.chunks where ${clauses.join(" and ")} order by id limit $${params.length}`,
                params,
              );
              resolve({
                data: res.rows.map((r) => ({ id: Number(r.id), body: r.body })),
                error: null,
              });
            } catch (err) {
              reject(err);
            }
          },
        };
        return builder;
      },
      async rpc(name: string, args: { items: { id: number; embedding: number[] }[] }) {
        assert.equal(name, "save_embeddings");
        if (options.forceZeroSave) {
          return { data: 0, error: null };
        }
        const pgItems = args.items.map((item) => ({
          id: item.id,
          embedding: `{${item.embedding.join(",")}}`,
        }));
        const res = await pg.query<{ n: number }>(
          "select public.save_embeddings($1::jsonb) as n",
          [JSON.stringify(pgItems)],
        );
        return { data: Number(res.rows[0].n), error: null };
      },
    };
  }

  let fetchCalls = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    fetchCalls++;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input: string[] };
    const unit = Array.from({ length: 512 }, (_, idx) => (idx === 0 ? 1 : 0));
    return new Response(
      JSON.stringify({
        data: body.input.map((_, index) => ({ index, embedding: unit })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    OU_LITELLM_API_KEY: "test-key",
    FINALS_EMBEDDING_DIMENSIONS: "512",
    FINALS_EMBEDDING_ENDPOINT: "https://embeddings.example.test/v1/embeddings",
    FINALS_EMBEDDING_MODEL: "text-embedding-test",
  };

  // 4a. Unbounded keyset pagination across IDs >= 1000000 and >= 2000000
  {
    const embedDb = makeEmbedDb();
    const logs: unknown[][] = [];
    const result = await runEmbed({
      db: embedDb,
      env: baseEnv,
      fetchImpl: fakeFetch,
      sleep: async () => {},
      log: (...args: unknown[]) => logs.push(args),
      errorLog: () => {},
    });

    assert.equal(result.totalEmbedded, 70, "all 70 chunks above 1000000 must be embedded");
    assert.equal(result.lastId, 2000019);
    assert.ok(embedDb.queries.every((q) => q.lte === undefined), "unbounded run must not apply a default END_ID cap");
    assert.deepEqual(
      embedDb.queries.map((q) => q.gt),
      [0, 1000031, 2000013, 2000019],
      "keyset pagination must advance id > lastId across batches",
    );
    assert.deepEqual(logs.at(-1), ["embedded_total", 70], "must log total embedded chunk count");

    const remaining = await pg.query<{ n: string }>("select count(*) as n from public.chunks where embedding is null");
    assert.equal(Number(remaining.rows[0].n), 0, "all chunks must have embeddings persisted");
  }

  // 4b. Optional COURSE filter
  {
    await pg.exec("update public.chunks set embedding = null");
    const embedDb = makeEmbedDb();
    const result = await runEmbed({
      db: embedDb,
      env: { ...baseEnv, COURSE: "public-health-policy" },
      fetchImpl: fakeFetch,
      sleep: async () => {},
      log: () => {},
      errorLog: () => {},
    });
    assert.equal(result.totalEmbedded, 20);
    assert.ok(embedDb.queries.every((q) => q.course === "public-health-policy"));
    const pkPending = await pg.query<{ n: string }>(
      "select count(*) as n from public.chunks where course = 'pharmacokinetics' and embedding is null",
    );
    assert.equal(Number(pkPending.rows[0].n), 50, "other courses must remain untouched when COURSE is set");
  }

  // 4c. Optional START_ID and END_ID filters
  {
    const embedDb = makeEmbedDb();
    const result = await runEmbed({
      db: embedDb,
      env: { ...baseEnv, START_ID: "1000010", END_ID: "1000019" },
      fetchImpl: fakeFetch,
      sleep: async () => {},
      log: () => {},
      errorLog: () => {},
    });
    assert.equal(result.totalEmbedded, 10);
    assert.equal(embedDb.queries[0].gt, 1000009);
    assert.equal(embedDb.queries[0].lte, 1000019);
  }

  // 4d. Zero rows saved unexpectedly fails immediately without retrying
  {
    fetchCalls = 0;
    const embedDb = makeEmbedDb({ forceZeroSave: true });
    await assert.rejects(
      () =>
        runEmbed({
          db: embedDb,
          env: baseEnv,
          fetchImpl: fakeFetch,
          sleep: async () => {},
          log: () => {},
          errorLog: () => {},
        }),
      /save_embeddings saved 0 rows/,
      "must throw when save_embeddings saves zero rows unexpectedly",
    );
    assert.equal(fetchCalls, 1, "zero-row save failure must fail fast without retrying");
  }

  // 4e. Config validation and CLI non-zero exit code
  {
    assert.throws(
      () => parseEmbedConfig({ ...baseEnv, START_ID: "1000020", END_ID: "1000010" }),
      /Invalid ID range/,
    );
    assert.throws(
      () => parseEmbedConfig({ ...baseEnv, END_ID: "0" }),
      /Invalid END_ID/,
    );
    const cli = spawnSync(process.execPath, ["scripts/migration/embed.mjs"], {
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    assert.notEqual(cli.status, 0, "embed.mjs CLI must exit non-zero on error");
  }

  console.log(
    "Verified collect.ts lexicographical sorting, seed.mjs natural page overrides & replace_corpus chunking, and embed.mjs unbounded keyset pagination.",
  );
} finally {
  await pg.close();
}
