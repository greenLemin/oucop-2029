import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase", "migrations");

export const LIVE_PARITY_SQL = `
SELECT 'migrations' AS section, coalesce(json_agg(t), '[]'::json) AS data FROM (
  SELECT version, name
  FROM supabase_migrations.schema_migrations
  ORDER BY version
) t
UNION ALL
SELECT 'procs' AS section, coalesce(json_agg(t), '[]'::json) AS data FROM (
  SELECT
    n.nspname AS schema,
    p.proname AS name,
    pg_get_function_identity_arguments(p.oid) AS args,
    (p.proname = 'study_batch' AND p.prosrc LIKE '%result_items%' AND p.prosrc LIKE '%pg_advisory_xact_lock(290010)%') AS is_lean_study_batch
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
  ORDER BY p.proname, args
) t
UNION ALL
SELECT 'indexes' AS section, coalesce(json_agg(t), '[]'::json) AS data FROM (
  SELECT schemaname, tablename, indexname
  FROM pg_indexes
  WHERE schemaname IN ('public', 'study')
  ORDER BY schemaname, tablename, indexname
) t
UNION ALL
SELECT 'pages_search' AS section, coalesce(json_agg(t), '[]'::json) AS data FROM (
  SELECT a.attname, pg_get_expr(d.adbin, d.adrelid) AS expr
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = 'public.pages'::regclass AND a.attname = 'search'
) t;
`.trim();

function stripSqlComments(sql) {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalizeArgType(typeRaw) {
  return typeRaw
    .trim()
    .toLowerCase()
    .replace(/\bextensions\./g, "")
    .replace(/\bpublic\./g, "")
    .replace(/\bhalfvec\s*\(\s*\d+\s*\)/g, "halfvec")
    .replace(/\bint4\b/g, "integer")
    .replace(/\bint\b/g, "integer")
    .replace(/\bint8\b/g, "bigint")
    .replace(/\s+/g, " ");
}

function normalizeIdentityArgs(argListRaw) {
  const trimmed = argListRaw.trim();
  if (!trimmed) return "";
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of trimmed) {
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current);

  return parts
    .map((part) => {
      const noDefault = part.replace(/\bdefault\b[\s\S]*$/i, "").trim();
      const tokens = noDefault.replace(/\s+/g, " ").split(" ");
      if (tokens.length === 1) {
        return normalizeArgType(tokens[0]);
      }
      const paramName = tokens[0].toLowerCase();
      const paramType = normalizeArgType(tokens.slice(1).join(" "));
      return `${paramName} ${paramType}`;
    })
    .join(", ");
}

function normalizeLiveArgs(argsRaw) {
  return normalizeIdentityArgs(argsRaw ?? "");
}

function defaultSchemaFromSql(sql) {
  const match = sql.match(/\bset\s+search_path\s*=\s*([a-z0-9_,\s]+)/i);
  if (!match) return "public";
  const first = match[1].split(",")[0]?.trim().toLowerCase();
  return first === "study" ? "study" : "public";
}

function extractBalancedParens(sql, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return sql.slice(openParenIndex + 1, i);
      }
    }
  }
  return "";
}

function findFunctionHeaders(sql, pattern) {
  const results = [];
  for (const match of sql.matchAll(pattern)) {
    const openParenIndex = match.index + match[0].length - 1;
    const rawArgs = extractBalancedParens(sql, openParenIndex);
    results.push({
      schema: (match[1] ?? "public").toLowerCase(),
      name: match[2].toLowerCase(),
      rawArgs,
    });
  }
  return results;
}

export async function loadExpectedContract(migrationsDir = MIGRATIONS_DIR) {
  const entries = (await readdir(migrationsDir))
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const migrations = [];
  const seenVersions = new Set();
  const indexes = new Map();
  const procs = new Map();
  let expectDualFtsPagesSearch = false;

  for (const file of entries) {
    const match = file.match(/^(\d+)_([a-z0-9_]+)\.sql$/);
    if (!match) {
      throw new Error(`Invalid migration filename (expected <version>_<name>.sql): ${file}`);
    }
    const [, version, name] = match;
    if (seenVersions.has(version)) {
      throw new Error(`Duplicate migration version ${version} in ${migrationsDir}`);
    }
    seenVersions.add(version);
    migrations.push({ version, name, file });

    const rawSql = await readFile(path.join(migrationsDir, file), "utf8");
    const sql = stripSqlComments(rawSql);
    const defaultSchema = defaultSchemaFromSql(sql);

    // Track dropped indexes before recreated indexes in the same file.
    for (const dropMatch of sql.matchAll(/\bdrop\s+index\s+(?:if\s+exists\s+)?(?:([a-z0-9_]+)\.)?([a-z0-9_]+)/gi)) {
      const schema = (dropMatch[1] ?? defaultSchema).toLowerCase();
      const indexname = dropMatch[2].toLowerCase();
      for (const key of [...indexes.keys()]) {
        if (key.startsWith(`${schema}.`) && key.endsWith(`:${indexname}`)) {
          indexes.delete(key);
        }
      }
    }

    for (const idxMatch of sql.matchAll(
      /\bcreate\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?([a-z0-9_]+)\s+on\s+(?:([a-z0-9_]+)\.)?([a-z0-9_]+)/gi,
    )) {
      const indexname = idxMatch[1].toLowerCase();
      const schemaname = (idxMatch[2] ?? defaultSchema).toLowerCase();
      const tablename = idxMatch[3].toLowerCase();
      indexes.set(`${schemaname}.${tablename}:${indexname}`, { schemaname, tablename, indexname });
    }

    // Track dropped functions (by normalized argument type signature) before recreated ones.
    for (const dropFn of findFunctionHeaders(
      sql,
      /\bdrop\s+function\s+(?:if\s+exists\s+)?(?:([a-z0-9_]+)\.)?([a-z0-9_]+)\s*\(/gi,
    )) {
      const typeSig = normalizeIdentityArgs(dropFn.rawArgs)
        .split(",")
        .map((part) => part.trim().split(" ").slice(-1)[0] ?? "")
        .filter(Boolean)
        .join(",");
      for (const [key, entry] of [...procs.entries()]) {
        if (entry.schema === dropFn.schema && entry.name === dropFn.name && entry.typeSig === typeSig) {
          procs.delete(key);
        }
      }
    }

    for (const fn of findFunctionHeaders(
      sql,
      /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:([a-z0-9_]+)\.)?([a-z0-9_]+)\s*\(/gi,
    )) {
      const args = normalizeIdentityArgs(fn.rawArgs);
      const typeSig = args
        .split(",")
        .map((part) => part.trim().split(" ").slice(-1)[0] ?? "")
        .filter(Boolean)
        .join(",");
      procs.set(`${fn.schema}.${fn.name}(${typeSig})`, {
        schema: fn.schema,
        name: fn.name,
        args,
        typeSig,
      });
    }

    if (
      /alter\s+table\s+public\.pages\s+add\s+column\s+search\s+tsvector\s+generated\s+always\s+as/i.test(sql) &&
      /to_tsvector\s*\(\s*'english'/i.test(sql) &&
      /to_tsvector\s*\(\s*'simple'/i.test(sql)
    ) {
      expectDualFtsPagesSearch = true;
    }
  }

  return {
    migrations,
    procs: [...procs.values()].sort((a, b) => `${a.name}:${a.args}`.localeCompare(`${b.name}:${b.args}`)),
    indexes: [...indexes.values()].sort((a, b) =>
      `${a.schemaname}.${a.tablename}.${a.indexname}`.localeCompare(`${b.schemaname}.${b.tablename}.${b.indexname}`),
    ),
    expectDualFtsPagesSearch,
  };
}

export function compareSchemaParity(expected, live) {
  const errors = [];

  // 1. Migration history parity
  const expectedVersions = new Map(expected.migrations.map((m) => [m.version, m]));
  const liveMigrations = Array.isArray(live.migrations) ? live.migrations : [];
  const liveVersions = new Map(liveMigrations.map((m) => [String(m.version), m]));

  for (const [version, migration] of expectedVersions) {
    if (!liveVersions.has(version)) {
      errors.push(`Unapplied repository migration: ${migration.file} (version ${version} missing from schema_migrations)`);
    }
  }
  for (const [version, migration] of liveVersions) {
    if (!expectedVersions.has(version)) {
      errors.push(`Untracked live migration: ${version} (${migration.name ?? "unnamed"}) not found in supabase/migrations/`);
    }
  }

  // 2. Public RPC signature parity
  const liveProcs = Array.isArray(live.procs) ? live.procs : [];
  const liveProcMap = new Map();
  for (const proc of liveProcs) {
    const schema = String(proc.schema ?? "public").toLowerCase();
    const name = String(proc.name).toLowerCase();
    const args = normalizeLiveArgs(proc.args);
    const key = `${schema}.${name}(${args})`;
    liveProcMap.set(key, proc);
  }

  for (const proc of expected.procs) {
    const key = `${proc.schema}.${proc.name}(${proc.args})`;
    if (!liveProcMap.has(key)) {
      const actualOverloads = liveProcs
        .filter((p) => String(p.name).toLowerCase() === proc.name)
        .map((p) => `${p.name}(${p.args})`);
      const detail = actualOverloads.length > 0 ? `found: ${actualOverloads.join("; ")}` : "function missing";
      errors.push(`Missing or mismatched RPC ${proc.schema}.${proc.name}(${proc.args}) — ${detail}`);
    }
  }

  // Guard against stale 5-arg hybrid_search overload lingering alongside 6-arg signature.
  const hybridOverloads = liveProcs.filter((p) => String(p.name).toLowerCase() === "hybrid_search");
  if (hybridOverloads.length !== 1) {
    errors.push(
      `Expected exactly 1 public.hybrid_search overload (6-argument), found ${hybridOverloads.length}: ` +
        hybridOverloads.map((p) => `hybrid_search(${p.args})`).join("; "),
    );
  }

  // Guard against legacy quadratic study_batch implementation.
  const studyBatchProc = liveProcs.find((p) => String(p.name).toLowerCase() === "study_batch");
  if (studyBatchProc && studyBatchProc.is_lean_study_batch !== true) {
    errors.push("public.study_batch is not the lean migration 202612180007 implementation");
  }

  // 3. Index parity across public and study schemas
  const liveIndexes = Array.isArray(live.indexes) ? live.indexes : [];
  const liveIndexSet = new Set(
    liveIndexes.map((idx) => `${String(idx.schemaname).toLowerCase()}.${String(idx.tablename).toLowerCase()}:${String(idx.indexname).toLowerCase()}`),
  );
  for (const idx of expected.indexes) {
    const key = `${idx.schemaname}.${idx.tablename}:${idx.indexname}`;
    if (!liveIndexSet.has(key)) {
      errors.push(`Missing index ${idx.indexname} on ${idx.schemaname}.${idx.tablename}`);
    }
  }

  // 4. Dual-dictionary public.pages.search expression
  if (expected.expectDualFtsPagesSearch) {
    const pagesSearchRows = Array.isArray(live.pages_search) ? live.pages_search : [];
    const expr = String(pagesSearchRows[0]?.expr ?? "");
    const normalizedExpr = expr.toLowerCase().replace(/\s+/g, " ");
    const hasEnglish = /to_tsvector\('english'(?:::regconfig)?,\s*(?:public\.)?pharmacy_search_text\(body\)\)/.test(normalizedExpr);
    const hasSimple = /to_tsvector\('simple'(?:::regconfig)?,\s*(?:public\.)?pharmacy_search_text\(body\)\)/.test(normalizedExpr);
    if (!hasEnglish || !hasSimple) {
      errors.push(
        `public.pages.search does not use dual english + simple pharmacy_search_text(body) tsvector (actual: ${expr || "missing"})`,
      );
    }
  }

  return errors;
}

function rowsToLiveSnapshot(rows) {
  const snapshot = { migrations: [], procs: [], indexes: [], pages_search: [] };
  for (const row of rows) {
    if (row && typeof row.section === "string" && row.section in snapshot) {
      snapshot[row.section] = Array.isArray(row.data) ? row.data : [];
    }
  }
  return snapshot;
}

async function fetchLiveSnapshot() {
  const projectRef = process.env.SUPABASE_PROJECT_REF?.trim();
  const accessToken = process.env.SUPABASE_ACCESS_TOKEN?.trim();
  if (!projectRef || !accessToken) {
    throw new Error(
      "Missing SUPABASE_PROJECT_REF or SUPABASE_ACCESS_TOKEN. " +
        "Set both environment variables for live verification, or run with --self-test / --snapshot <file>.",
    );
  }

  const response = await fetch(`https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/database/query`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: LIVE_PARITY_SQL }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Supabase Management API query failed (${response.status}): ${text.slice(0, 500)}`);
  }

  const rows = await response.json();
  if (!Array.isArray(rows)) {
    throw new Error(`Unexpected response from Supabase Management API: ${JSON.stringify(rows).slice(0, 300)}`);
  }
  return rowsToLiveSnapshot(rows);
}

async function runSelfTest() {
  const expected = await loadExpectedContract();

  // Verify expected contract extracted from supabase/migrations/ includes all critical objects.
  const expectedVersions = new Set(expected.migrations.map((m) => m.version));
  for (const requiredVersion of [
    "202612180001",
    "202612180006",
    "202612180007",
    "202612180008",
    "202612180009",
    "20261218075810",
    "20261218080606",
  ]) {
    assert.ok(expectedVersions.has(requiredVersion), `Expected migration ${requiredVersion} in supabase/migrations/`);
  }

  const expectedProcByName = new Map(expected.procs.map((p) => [p.name, p]));
  for (const requiredProc of [
    "admit_ai_call",
    "hybrid_search",
    "course_question_bank",
    "pharmacy_search_text",
    "fts_websearch_query",
    "replace_corpus",
    "save_embeddings",
    "study_batch",
    "chat_passages",
  ]) {
    assert.ok(expectedProcByName.has(requiredProc), `Expected RPC ${requiredProc} in migration contract`);
  }
  assert.equal(
    expectedProcByName.get("hybrid_search")?.args,
    "course_id text, keywords text, query_vector halfvec, doc_ids text[], limit_count integer, allowed_purposes text[]",
    "Expected 6-argument hybrid_search signature",
  );
  assert.equal(
    expectedProcByName.get("chat_passages")?.args,
    "scopes jsonb, keywords text, query_embedding halfvec",
    "Expected 3-argument chat_passages signature",
  );

  const expectedIndexNames = new Set(expected.indexes.map((i) => i.indexname));
  for (const requiredIndex of [
    "pages_search",
    "chunks_embedding",
    "finals_ai_admissions_expires_at",
    "finals_ai_active_expires_at",
    "chat_runs_active_reconcile",
    "finals_guest_step_expires",
  ]) {
    assert.ok(expectedIndexNames.has(requiredIndex), `Expected index ${requiredIndex} in migration contract`);
  }
  assert.equal(expected.expectDualFtsPagesSearch, true, "Expected dual-FTS pages.search contract");

  const makeHealthySnapshot = () => ({
    migrations: expected.migrations.map(({ version, name }) => ({ version, name })),
    procs: expected.procs.map((p) => ({
      schema: p.schema,
      name: p.name,
      args: p.args,
      is_lean_study_batch: p.name === "study_batch",
    })),
    indexes: expected.indexes.map((i) => ({ ...i })),
    pages_search: [
      {
        attname: "search",
        expr: "(to_tsvector('english'::regconfig, pharmacy_search_text(body)) || to_tsvector('simple'::regconfig, pharmacy_search_text(body)))",
      },
    ],
  });

  // Healthy snapshot must pass with zero errors.
  assert.deepEqual(compareSchemaParity(expected, makeHealthySnapshot()), []);

  // Drift case 1: missing admit_ai_call RPC
  const missingAdmit = makeHealthySnapshot();
  missingAdmit.procs = missingAdmit.procs.filter((p) => p.name !== "admit_ai_call");
  const admitErrors = compareSchemaParity(expected, missingAdmit);
  assert.ok(admitErrors.some((e) => e.includes("admit_ai_call")), "Should detect missing admit_ai_call");

  // Drift case 2: stale 5-arg hybrid_search
  const staleHybrid = makeHealthySnapshot();
  staleHybrid.procs = staleHybrid.procs.map((p) =>
    p.name === "hybrid_search"
      ? { ...p, args: "course_id text, keywords text, query_vector halfvec, doc_ids text[], limit_count integer" }
      : p,
  );
  const hybridErrors = compareSchemaParity(expected, staleHybrid);
  assert.ok(hybridErrors.some((e) => e.includes("hybrid_search")), "Should detect 5-arg hybrid_search mismatch");

  // Drift case 3: missing chat_passages RPC
  const missingChatPassages = makeHealthySnapshot();
  missingChatPassages.procs = missingChatPassages.procs.filter((p) => p.name !== "chat_passages");
  const chatErrors = compareSchemaParity(expected, missingChatPassages);
  assert.ok(chatErrors.some((e) => e.includes("chat_passages")), "Should detect missing chat_passages");

  // Drift case 4: legacy study_batch
  const legacyStudyBatch = makeHealthySnapshot();
  legacyStudyBatch.procs = legacyStudyBatch.procs.map((p) =>
    p.name === "study_batch" ? { ...p, is_lean_study_batch: false } : p,
  );
  const studyBatchErrors = compareSchemaParity(expected, legacyStudyBatch);
  assert.ok(studyBatchErrors.some((e) => e.includes("study_batch")), "Should detect legacy study_batch");

  // Drift case 5: missing required index
  const missingIndex = makeHealthySnapshot();
  missingIndex.indexes = missingIndex.indexes.filter((i) => i.indexname !== "finals_guest_step_expires");
  const indexErrors = compareSchemaParity(expected, missingIndex);
  assert.ok(indexErrors.some((e) => e.includes("finals_guest_step_expires")), "Should detect missing index");

  // Drift case 6: single-dictionary pages.search
  const singleFts = makeHealthySnapshot();
  singleFts.pages_search = [{ attname: "search", expr: "to_tsvector('simple'::regconfig, body)" }];
  const ftsErrors = compareSchemaParity(expected, singleFts);
  assert.ok(ftsErrors.some((e) => e.includes("public.pages.search")), "Should detect single-dictionary pages.search");

  // Drift case 7: unapplied repo migration and untracked live migration
  const driftedMigrations = makeHealthySnapshot();
  driftedMigrations.migrations = driftedMigrations.migrations.filter((m) => m.version !== "202612180009");
  driftedMigrations.migrations.push({ version: "20261299999999", name: "manual_hotfix" });
  const migrationErrors = compareSchemaParity(expected, driftedMigrations);
  assert.ok(migrationErrors.some((e) => e.includes("Unapplied repository migration") && e.includes("202612180009")));
  assert.ok(migrationErrors.some((e) => e.includes("Untracked live migration") && e.includes("20261299999999")));

  console.log(
    `Schema parity self-test passed (${expected.migrations.length} migrations, ${expected.procs.length} RPCs, ${expected.indexes.length} indexes, 7 drift failure cases verified).`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--print-query")) {
    console.log(LIVE_PARITY_SQL);
    return;
  }
  if (args.includes("--self-test")) {
    await runSelfTest();
    return;
  }

  const expected = await loadExpectedContract();
  let live;
  const snapshotIdx = args.indexOf("--snapshot");
  if (snapshotIdx !== -1) {
    const snapshotPath = args[snapshotIdx + 1];
    if (!snapshotPath) throw new Error("--snapshot requires a JSON file path");
    const raw = JSON.parse(await readFile(snapshotPath, "utf8"));
    live = Array.isArray(raw) ? rowsToLiveSnapshot(raw) : raw;
  } else {
    live = await fetchLiveSnapshot();
  }

  const errors = compareSchemaParity(expected, live);
  if (errors.length > 0) {
    console.error(`Schema parity check FAILED (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `Schema parity check passed: ${expected.migrations.length} migrations, ${expected.procs.length} public RPCs, ${expected.indexes.length} indexes, and dual-FTS public.pages.search match supabase/migrations/.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
