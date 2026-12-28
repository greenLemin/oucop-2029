import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { btree_gin } from "@electric-sql/pglite/contrib/btree_gin";
import {
  collectMigrationData,
  findCourseCorpus,
  listCourseDataFiles,
  parseCollectArgs,
} from "./migration/collect";
import {
  OCR_TEACHING_PAGE_OVERRIDES,
  PAGE_TEXT_OVERRIDES,
  applyPageOverrides,
  pageArtifactKey,
  pageKey,
  seedDatabase,
  warnLegacyOcrArtifacts,
} from "./migration/seed.mjs";
import { parseEmbedConfig, runEmbed } from "./migration/embed.mjs";
import {
  DEFAULT_VERIFY_COURSE,
  parseVerifyArgs,
  resolveSupabaseUrl,
} from "./migration/verify.mjs";
import {
  ALL_COURSE_IDS,
  resolveSmokeCourses,
  resolveTargetUrl,
} from "./lib/smoke-config.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function adaptForPglite(sql: string) {
  return sql
    .replace(/halfvec\(512\)/g, "halfvec")
    .replace(/set\s+hnsw\.iterative_scan\s*=\s*'[^']*'/gi, "")
    .replace(/create index if not exists chunks_embedding_[\s\S]*?;/g, "");
}

// 1. Deterministic lexicographical sorting in collect.ts & override catalog validation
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
} finally {
  await pg.close();
}

// 5. OCR & seed: deterministic content-key parity, TSV confidence floor, timeout, legacy warnings
function testOcrAndSeed(): void {
  const samples: Array<[string, string, number]> = [
    ["pharmacokinetics", "l1-vancomycin", 4],
    ["pharmaceutical-care-i-health-module", "doc with spaces/1", 12],
    ["pharmacy-practice-iii", "r2_guide", 1],
  ];

  const pyOut = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-B",
      "-c",
      `
import io, json, pathlib, sys, tempfile
sys.path.insert(0, "scripts/migration")
import ocr

samples = json.loads(sys.argv[1])
keys = [ocr.page_artifact_key(c, d, p) for c, d, p in samples]

# High-confidence TSV (>= 55)
high_tsv = "\\n".join([
    "level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext",
    "4\\t1\\t1\\t1\\t1\\t0\\t0\\t0\\t100\\t20\\t-1\\t",
    "5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t40\\t20\\t80\\tRenal",
    "5\\t1\\t1\\t1\\t1\\t2\\t45\\t0\\t55\\t20\\t90\\tclearance",
    "5\\t1\\t1\\t1\\t2\\t1\\t0\\t25\\t60\\t20\\t70\\tformula",
])
text_hi, conf_hi = ocr.parse_tesseract_tsv(high_tsv)
assert text_hi == "Renal clearance\\nformula", f"unexpected text: {text_hi!r}"
assert abs(conf_hi - 80.0) < 1e-6, f"unexpected conf: {conf_hi}"

# Low-confidence TSV (< 55)
low_tsv = "\\n".join([
    "level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext",
    "5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t40\\t20\\t30\\tnoise",
    "5\\t1\\t1\\t1\\t1\\t2\\t45\\t0\\t55\\t20\\t40\\tgarbled",
])
text_lo, conf_lo = ocr.parse_tesseract_tsv(low_tsv)
assert text_lo == "noise garbled"
assert conf_lo < 55.0

# Timeout enforcement with a sleeping stub binary
with tempfile.TemporaryDirectory() as tmp:
    tmp_path = pathlib.Path(tmp)
    if sys.platform == "win32":
        slow_bin = tmp_path / "slow-tesseract.cmd"
        slow_bin.write_text('@echo off\\n"' + sys.executable + '" -c "import time; time.sleep(5)"\\n', encoding="utf-8")
    else:
        slow_bin = tmp_path / "slow-tesseract.sh"
        slow_bin.write_text("#!/bin/sh\\nsleep 5\\n", encoding="utf-8")
    slow_bin.chmod(0o755)
    try:
        ocr.run_tesseract(b"img", timeout=0.1, page_label="pk/l1#p2", tesseract_bin=str(slow_bin))
        raise AssertionError("Expected TimeoutError")
    except TimeoutError as exc:
        assert "pk/l1#p2" in str(exc), str(exc)

    # Legacy artifact warning
    (tmp_path / "0.txt").write_text("legacy", encoding="utf-8")
    (tmp_path / "42.png").write_bytes(b"png")
    (tmp_path / f"{keys[0]}.txt").write_text("modern", encoding="utf-8")
    buf = io.StringIO()
    legacy = ocr.warn_legacy_artifacts(tmp_path, stream=buf)
    assert legacy == ["0.txt", "42.png"], legacy
    assert "legacy positional OCR" in buf.getvalue()

print(json.dumps(keys))
`,
      JSON.stringify(samples),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(
    pyOut.status,
    0,
    `ocr.py test failed:\n${pyOut.stdout}\n${pyOut.stderr}`,
  );
  const pyKeys = JSON.parse(pyOut.stdout.trim()) as string[];
  const jsKeys = samples.map(([c, d, p]) => pageArtifactKey(c, d, p));
  assert.deepEqual(
    jsKeys,
    pyKeys,
    "JS seed.mjs and Python ocr.py artifact keys must match exactly",
  );
  assert.equal(new Set(jsKeys).size, samples.length);

  // Verify seed.mjs legacy artifact detection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oucop-seed-legacy-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "7.txt"), "legacy");
    fs.writeFileSync(path.join(tmpDir, `${jsKeys[0]}.txt`), "modern");
    const legacy = warnLegacyOcrArtifacts(tmpDir);
    assert.deepEqual(legacy, ["7.txt"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 6. Upload: ValueError under python3 -O, retry logging with attempt+key, --force and --verify-remote
function testUpload(): void {
  const pyOut = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    [
      "-B",
      "-O",
      "-c",
      `
import contextlib, hashlib, io, json, pathlib, sys, tempfile
sys.path.insert(0, "scripts/migration")
import upload

assert not __debug__, "Expected python3 -O to disable assertions"

with tempfile.TemporaryDirectory() as tmp:
    tmp_path = pathlib.Path(tmp)
    pdf_bytes = b"%PDF-1.4 sample content"
    sha = hashlib.sha256(pdf_bytes).hexdigest()
    src_pdf = tmp_path / "sample.pdf"
    src_pdf.write_bytes(pdf_bytes)

    bad_pdf = tmp_path / "bad.pdf"
    bad_pdf.write_bytes(b"corrupted")

    # 1) Explicit ValueError even under python -O
    try:
        upload.verify_file_sha256(bad_pdf, sha, "course-pdfs/finals/pk/d1/x.pdf")
        raise AssertionError("Expected ValueError under python -O")
    except ValueError as exc:
        assert "SHA-256 mismatch" in str(exc)

    # Mock wrangler script backed by a local state directory
    state_dir = tmp_path / "r2-state"
    state_dir.mkdir()
    mock_wrangler = tmp_path / "mock_wrangler.py"
    mock_wrangler.write_text(
        """
import pathlib, sys
state_dir = pathlib.Path(sys.argv[1])
# args: r2 object <action> <key> --file <path> --remote [--content-type ...]
action = sys.argv[4]
key = sys.argv[5]
file_idx = sys.argv.index("--file") + 1
file_path = pathlib.Path(sys.argv[file_idx])
obj_file = state_dir / (key.replace("/", "__"))
fail_once = state_dir / "fail_once"
if action == "put":
    if fail_once.exists():
        fail_once.unlink()
        print("transient network error", file=sys.stderr)
        sys.exit(1)
    obj_file.write_bytes(file_path.read_bytes())
elif action == "get":
    if not obj_file.exists():
        print("object not found", file=sys.stderr)
        sys.exit(1)
    file_path.write_bytes(obj_file.read_bytes())
""",
        encoding="utf-8",
    )
    wrangler_cmd = [sys.executable, str(mock_wrangler), str(state_dir)]

    doc = {
        "r2_key": f"finals/pharmacokinetics/l1/{sha}.pdf",
        "sha256": sha,
        "source": str(src_pdf),
    }

    # 2) Retry logs attempt number + document key, then succeeds on attempt 2
    (state_dir / "fail_once").write_text("1", encoding="utf-8")
    stderr_buf = io.StringIO()
    with contextlib.redirect_stderr(stderr_buf):
        status = upload.upload_document(
            doc,
            root=tmp_path,
            max_attempts=3,
            wrangler_cmd=wrangler_cmd,
            sleep_fn=lambda _: None,
        )
    assert status == "uploaded", status
    err_log = stderr_buf.getvalue()
    assert "attempt 1/3" in err_log, err_log
    assert f"course-pdfs/{doc['r2_key']}" in err_log, err_log
    assert (tmp_path / sha).read_text(encoding="utf-8") == f"course-pdfs/{doc['r2_key']}"

    # 3) Default mode skips when local marker matches
    assert upload.upload_document(doc, root=tmp_path, wrangler_cmd=wrangler_cmd) == "skipped"

    # 4) --verify-remote confirms intact remote object without re-uploading
    assert upload.upload_document(doc, root=tmp_path, verify_remote=True, wrangler_cmd=wrangler_cmd) == "verified"

    # 5) --verify-remote detects missing/corrupt remote object and re-uploads
    obj_file = state_dir / (f"course-pdfs/{doc['r2_key']}".replace("/", "__"))
    obj_file.write_bytes(b"stale-corrupt")
    stderr_buf2 = io.StringIO()
    with contextlib.redirect_stderr(stderr_buf2):
        status2 = upload.upload_document(
            doc,
            root=tmp_path,
            verify_remote=True,
            wrangler_cmd=wrangler_cmd,
            sleep_fn=lambda _: None,
        )
    assert status2 == "uploaded", status2
    assert "remote verification failed" in stderr_buf2.getvalue()
    assert obj_file.read_bytes() == pdf_bytes

    # 6) --force ignores local marker and re-uploads
    assert upload.upload_document(doc, root=tmp_path, force=True, wrangler_cmd=wrangler_cmd, sleep_fn=lambda _: None) == "uploaded"

print("upload checks ok")
`,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(
    pyOut.status,
    0,
    `upload.py test failed:\n${pyOut.stdout}\n${pyOut.stderr}`,
  );
}

// 7. Collect: parameterized paths, dynamic corpus.json discovery, manifest-derived & opt-in count checks
function testCollect(): void {
  assert.throws(
    () => parseCollectArgs([], {}),
    /Missing export directory/,
    "collect.ts should fail fast when neither --export-dir nor P2_EXPORT is set",
  );

  const parsedEnv = parseCollectArgs([], { P2_EXPORT: "/tmp/example-export" });
  assert.equal(parsedEnv.exportDir, "/tmp/example-export");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oucop-collect-test-"));
  try {
    const exportDir = path.join(tmpRoot, "exports");
    const dataDir = path.join(tmpRoot, "data");
    const outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(path.join(exportDir, "alpha-bucket", "course-a"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(exportDir, "beta-bucket", "course-b"), {
      recursive: true,
    });
    fs.mkdirSync(dataDir, { recursive: true });

    const pdfA = Buffer.from("%PDF-1.4 course-a");
    const pdfB = Buffer.from("%PDF-1.4 course-b-longer");
    const shaA = createHash("sha256").update(pdfA).digest("hex");
    const shaB = createHash("sha256").update(pdfB).digest("hex");
    fs.writeFileSync(path.join(exportDir, "alpha-bucket", "a.pdf"), pdfA);
    fs.writeFileSync(path.join(exportDir, "beta-bucket", "b.pdf"), pdfB);

    fs.writeFileSync(
      path.join(exportDir, "alpha-bucket", "course-a", "corpus.json"),
      JSON.stringify({
        documents: [{ id: "d1", sha256: shaA }],
        pages: [
          { documentId: "d1", page: 1, text: "Page 1", purpose: "teaching" },
          { documentId: "d1", page: 2, text: "Page 2", purpose: "teaching" },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(exportDir, "beta-bucket", "course-b", "corpus.json"),
      JSON.stringify({
        documents: [{ id: "d2", sha256: shaB }],
        pages: [
          { documentId: "d2", page: 1, text: "Only page", purpose: "teaching" },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(dataDir, "course-a.json"),
      JSON.stringify({
        documents: [
          { id: "d1", file: "a.pdf", sha256: shaA, bytes: pdfA.length, pages: 2 },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, "course-b.json"),
      JSON.stringify({
        documents: [
          { id: "d2", file: "b.pdf", sha256: shaB, bytes: pdfB.length, pages: 1 },
        ],
      }),
    );
    // Non-course JSON file without `documents` should be skipped
    fs.writeFileSync(
      path.join(dataDir, "meta.json"),
      JSON.stringify({ version: 1 }),
    );

    const summary = collectMigrationData({
      exportDir,
      dataDir,
      outDir,
    });
    assert.deepEqual(summary, {
      docsCount: 2,
      pagesCount: 3,
      manifestDocs: 2,
      manifestPages: 3,
    });

    // Opt-in count flags succeed when matching and fail when mismatched
    collectMigrationData({
      exportDir,
      dataDir,
      outDir,
      expectedDocs: 2,
      expectedPages: 3,
    });
    assert.throws(
      () =>
        collectMigrationData({
          exportDir,
          dataDir,
          outDir,
          expectedDocs: 99,
        }),
      /--expected-docs/,
    );
    assert.throws(
      () =>
        collectMigrationData({
          exportDir,
          dataDir,
          outDir,
          expectedPages: 99,
        }),
      /--expected-pages/,
    );

    // Ambiguous corpus.json across two subdirectories fails fast unless --subdirs disambiguates
    fs.mkdirSync(path.join(exportDir, "gamma-bucket", "course-a"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(exportDir, "gamma-bucket", "course-a", "corpus.json"),
      JSON.stringify({ documents: [], pages: [] }),
    );
    assert.throws(
      () => findCourseCorpus(exportDir, "course-a"),
      /Ambiguous corpus\.json/,
    );
    assert.equal(
      findCourseCorpus(exportDir, "course-a", ["alpha-bucket"]),
      path.join(exportDir, "alpha-bucket", "course-a", "corpus.json"),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function makeEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", ...overrides };
}

// 8. Verify: parameterized SUPABASE_URL / EXPECTED_SUPABASE_URL and --course / --all-courses
function testVerify(): void {
  // Staging & local URLs accepted without hardcoded production project
  assert.equal(
    resolveSupabaseUrl({
      env: makeEnv({ SUPABASE_URL: "https://staging-project.supabase.co/" }),
    }),
    "https://staging-project.supabase.co",
  );
  assert.equal(
    resolveSupabaseUrl({
      env: makeEnv({ SUPABASE_URL: "http://127.0.0.1:54321" }),
    }),
    "http://127.0.0.1:54321",
  );
  assert.throws(
    () => resolveSupabaseUrl({ env: makeEnv() }),
    /Missing required SUPABASE_URL/,
  );
  assert.equal(
    resolveSupabaseUrl({
      env: makeEnv({
        SUPABASE_URL: "https://staging-project.supabase.co/",
        EXPECTED_SUPABASE_URL: "https://staging-project.supabase.co",
      }),
    }),
    "https://staging-project.supabase.co",
  );
  assert.throws(
    () =>
      resolveSupabaseUrl({
        env: makeEnv({
          SUPABASE_URL: "https://staging-project.supabase.co",
          EXPECTED_SUPABASE_URL: "https://prod-project.supabase.co",
        }),
      }),
    /does not match EXPECTED_SUPABASE_URL/,
  );

  // Backward-compatible default: pharmacokinetics
  const defaultParsed = parseVerifyArgs({ argv: ["--embedding"], env: makeEnv() });
  assert.deepEqual(defaultParsed.courses, [DEFAULT_VERIFY_COURSE]);
  assert.equal(defaultParsed.embedding, true);

  // Explicit --course and URL separation
  const previewUrl =
    "https://pr-42-oucop-2029.jacobalmeida200211.workers.dev";
  const singleCourse = parseVerifyArgs({
    argv: ["--course", "pharmacy-practice-iii", previewUrl, "--ai"],
    env: makeEnv(),
  });
  assert.deepEqual(singleCourse.courses, ["pharmacy-practice-iii"]);
  assert.equal(singleCourse.ai, true);
  assert.equal(
    (
      resolveTargetUrl as (opts: {
        mode: "read-only" | "mutating";
        argv?: string[];
        env?: Record<string, string | undefined>;
      }) => string
    )({
      mode: "mutating",
      argv: singleCourse.urlArgs,
      env: makeEnv(),
    }),
    previewUrl,
  );

  // --all-courses matches resolveSmokeCourses
  const allActive = parseVerifyArgs({ argv: ["--all-courses"], env: makeEnv() });
  assert.deepEqual(allActive.courses, resolveSmokeCourses({ env: makeEnv() }));

  const allIncludingInactive = parseVerifyArgs({
    argv: ["--all-courses"],
    env: makeEnv({ INCLUDE_INACTIVE_COURSES: "1" }),
  });
  assert.deepEqual(allIncludingInactive.courses, [...ALL_COURSE_IDS]);

  // Inactive course rejected unless INCLUDE_INACTIVE_COURSES=1
  assert.throws(
    () =>
      parseVerifyArgs({
        argv: ["--course=public-health-policy"],
        env: makeEnv(),
      }),
    /INCLUDE_INACTIVE_COURSES=1/,
  );
  assert.deepEqual(
    parseVerifyArgs({
      argv: ["--course=public-health-policy"],
      env: makeEnv({ INCLUDE_INACTIVE_COURSES: "1" }),
    }).courses,
    ["public-health-policy"],
  );

  // Conflicting flags rejected
  assert.throws(
    () =>
      parseVerifyArgs({
        argv: ["--all-courses", "--course", "pharmacokinetics"],
        env: makeEnv(),
      }),
    /Cannot combine --all-courses with --course/,
  );
  assert.throws(
    () =>
      parseVerifyArgs({
        argv: ["--course", "nonexistent-course"],
        env: makeEnv(),
      }),
    /Unknown course/,
  );
}

testOcrAndSeed();
testUpload();
testCollect();
testVerify();
console.log(
  "Verified collect.ts lexicographical sorting & CLI discovery, seed.mjs content-keyed OCR/overrides & replace_corpus chunking, embed.mjs unbounded keyset pagination, upload.py, and verify.mjs.",
);
