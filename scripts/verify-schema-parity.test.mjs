import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { btree_gin as btreeGin } from "@electric-sql/pglite/contrib/btree_gin";
import {
  APPLIED_MIGRATIONS_SQL,
  EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  REQUIRED_RPCS,
  SCHEMA_SNAPSHOT_SQL,
  evaluateSchemaParity,
  loadLocalMigrations,
  resolveDatabaseUrl,
  verifySchemaParity,
} from "./verify-schema-parity.mjs";

function buildPassingSnapshot(localMigrations, extraVersions = []) {
  return {
    extensions: ["btree_gin", "plpgsql", "vector"],
    schemas: ["information_schema", "pg_catalog", "public", "study", "supabase_migrations"],
    roles: ["anon", "authenticated", "service_role"],
    migrationsTableExists: true,
    appliedMigrations: [
      ...localMigrations.map((m) => m.version),
      ...extraVersions,
    ],
    functions: REQUIRED_RPCS.map((rpc) => ({
      schema: rpc.schema,
      name: rpc.name,
      signature: `${rpc.schema}.${rpc.name}(${rpc.argTypes.join(",")})`,
      argTypes: [...rpc.argTypes],
      argCount: rpc.argTypes.length,
      serviceRoleExecute: true,
      anonExecute: false,
      authenticatedExecute: false,
      publicExecute: false,
    })),
    columns: REQUIRED_COLUMNS.map((col) => ({
      schema: col.schema,
      table: col.table,
      column: col.column,
      dataType: col.dataType ?? "text",
      isGenerated: col.isGenerated ?? "NEVER",
    })),
    indexes: REQUIRED_INDEXES.map((idx) => ({
      schema: idx.schema,
      table: idx.table,
      name: idx.name,
      isValid: true,
      isReady: true,
      accessMethod: idx.accessMethod ?? "btree",
    })),
  };
}

test("loadLocalMigrations loads all 22 repository migrations in sorted order", async () => {
  const migrations = await loadLocalMigrations();
  assert.ok(
    migrations.length >= 22,
    `Expected at least 22 migrations, found ${migrations.length}`,
  );
  assert.equal(migrations[0].version, "202612180001");
  assert.ok(migrations.some((m) => m.version === "202612180022"));
  for (let i = 1; i < migrations.length; i += 1) {
    assert.ok(
      migrations[i].version > migrations[i - 1].version,
      "Migrations must be strictly sorted by version",
    );
  }
});

test("resolveDatabaseUrl prioritizes CLI flag, DATABASE_URL, SUPABASE_DB_URL, and project ref fallback", () => {
  assert.equal(
    resolveDatabaseUrl(
      { DATABASE_URL: "postgresql://env", SUPABASE_DB_URL: "postgresql://supa" },
      "postgresql://cli",
    ),
    "postgresql://cli",
  );
  assert.equal(
    resolveDatabaseUrl({
      DATABASE_URL: "postgresql://env",
      SUPABASE_DB_URL: "postgresql://supa",
    }),
    "postgresql://env",
  );
  assert.equal(
    resolveDatabaseUrl({ SUPABASE_DB_URL: "postgresql://supa" }),
    "postgresql://supa",
  );
  assert.equal(
    resolveDatabaseUrl({
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
      SUPABASE_DB_PASSWORD: "p@ss/word#1",
    }),
    "postgresql://postgres:p%40ss%2Fword%231@db.yeixenfglbqgzbyxfsoe.supabase.co:5432/postgres?sslmode=require",
  );
  assert.equal(resolveDatabaseUrl({}), null);
});

test("passes when all local migrations, RPCs, columns, indexes, privileges, and known out-of-band remote migrations match", async () => {
  const localMigrations = await loadLocalMigrations();
  const snapshot = buildPassingSnapshot(localMigrations, [
    ...EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS.keys(),
  ]);

  const result = evaluateSchemaParity(snapshot, localMigrations);
  assert.equal(result.ok, true, `Unexpected errors: ${result.errors.join("; ")}`);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.info.length, 2);
  assert.ok(result.info.some((line) => line.includes("20261218075810")));
  assert.ok(result.info.some((line) => line.includes("20261218080606")));
});

test("fails when migration 202612180022 is missing from supabase_migrations.schema_migrations", async () => {
  const localMigrations = await loadLocalMigrations();
  const snapshot = buildPassingSnapshot(localMigrations);
  snapshot.appliedMigrations = snapshot.appliedMigrations.filter(
    (v) => v !== "202612180022",
  );

  const result = evaluateSchemaParity(snapshot, localMigrations);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => e.includes("Missing applied migration 202612180022")),
  );
});

test("fails when admit_rate_scopes RPC is missing or legacy 1-arg study_batch exists", async () => {
  const localMigrations = await loadLocalMigrations();
  const snapshot = buildPassingSnapshot(localMigrations);
  snapshot.functions = snapshot.functions.filter(
    (fn) => fn.name !== "admit_rate_scopes",
  );
  snapshot.functions.push({
    schema: "public",
    name: "study_batch",
    signature: "public.study_batch(jsonb)",
    argTypes: ["jsonb"],
    argCount: 1,
    serviceRoleExecute: true,
    anonExecute: false,
    authenticatedExecute: false,
    publicExecute: false,
  });

  const result = evaluateSchemaParity(snapshot, localMigrations);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => e.includes("public.admit_rate_scopes")),
  );
  assert.ok(
    result.errors.some((e) =>
      e.includes("Forbidden legacy RPC overload still present: public.study_batch(jsonb)"),
    ),
  );
});

test("fails when admit_ai_call has 18 arguments instead of 21", async () => {
  const localMigrations = await loadLocalMigrations();
  const snapshot = buildPassingSnapshot(localMigrations);
  const admitFn = snapshot.functions.find((fn) => fn.name === "admit_ai_call");
  admitFn.argTypes = admitFn.argTypes.slice(0, 18);
  admitFn.argCount = 18;

  const result = evaluateSchemaParity(snapshot, localMigrations);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => e.includes("Missing required RPC signature public.admit_ai_call")),
  );
});

test("fails when required columns, valid indexes, or service_role privilege boundaries are violated", async () => {
  const localMigrations = await loadLocalMigrations();
  const snapshot = buildPassingSnapshot(localMigrations);
  snapshot.columns = snapshot.columns.filter(
    (c) => !(c.schema === "study" && c.table === "finals_custom_exams" && c.column === "summary_json"),
  );
  const pkIndex = snapshot.indexes.find(
    (i) => i.name === "chunks_embedding_pharmacokinetics",
  );
  pkIndex.isValid = false;
  snapshot.functions[0].anonExecute = true;
  snapshot.functions[0].publicExecute = true;

  const result = evaluateSchemaParity(snapshot, localMigrations);
  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some((e) => e.includes("study.finals_custom_exams.summary_json")),
  );
  assert.ok(
    result.errors.some((e) =>
      e.includes("chunks_embedding_pharmacokinetics") && e.includes("not valid/ready"),
    ),
  );
  assert.ok(result.errors.some((e) => e.includes("anon must not have EXECUTE")));
  assert.ok(result.errors.some((e) => e.includes("PUBLIC must not have EXECUTE")));
});

test("warns on unexpected remote-only migrations by default and fails with strictRemote", async () => {
  const localMigrations = await loadLocalMigrations();
  const snapshot = buildPassingSnapshot(localMigrations, ["20261299999999"]);

  const nonStrict = evaluateSchemaParity(snapshot, localMigrations, {
    strictRemote: false,
  });
  assert.equal(nonStrict.ok, true);
  assert.equal(nonStrict.warnings.length, 1);
  assert.ok(nonStrict.warnings[0].includes("20261299999999"));

  const strict = evaluateSchemaParity(snapshot, localMigrations, {
    strictRemote: true,
  });
  assert.equal(strict.ok, false);
  assert.ok(strict.errors.some((e) => e.includes("20261299999999")));
});

test("lib/schema-parity-contract.json expectedMigrations matches supabase/migrations/ 1-to-1", async () => {
  const localMigrations = await loadLocalMigrations();
  const contract = JSON.parse(
    await readFile(
      new URL("../lib/schema-parity-contract.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    contract.expectedMigrations,
    localMigrations,
    "lib/schema-parity-contract.json expectedMigrations must match supabase/migrations/*.sql",
  );
  assert.ok(
    localMigrations.some((m) => m.version === "202612180030"),
    "Expected migration 202612180030_schema_parity_status_rpc.sql to exist",
  );
});

test("SCHEMA_SNAPSHOT_SQL, APPLIED_MIGRATIONS_SQL, and public.schema_parity_status() execute cleanly against real PostgreSQL (PGlite)", async () => {
  const localMigrations = await loadLocalMigrations();
  const parityRpcMigrationSql = await readFile(
    new URL(
      "../supabase/migrations/202612180030_schema_parity_status_rpc.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const pg = new PGlite({ extensions: { btree_gin: btreeGin } });
  try {
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE SCHEMA IF NOT EXISTS study;
      CREATE SCHEMA IF NOT EXISTS supabase_migrations;
      CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA extensions;

      CREATE ROLE anon NOLOGIN;
      CREATE ROLE authenticated NOLOGIN;
      CREATE ROLE service_role NOLOGIN;
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;

      CREATE TABLE supabase_migrations.schema_migrations (
        version text PRIMARY KEY,
        name text
      );

      CREATE TABLE public.pages (
        course text NOT NULL,
        purpose text NOT NULL,
        search tsvector NOT NULL
      );
      CREATE INDEX pages_course_purpose_search_gin
        ON public.pages USING gin (course, purpose, search);

      CREATE TABLE public.chunks (
        id bigint PRIMARY KEY,
        course text NOT NULL,
        purpose text NOT NULL,
        embedding text
      );

      CREATE TABLE study.chat_messages (
        id text PRIMARY KEY,
        text text NOT NULL,
        search tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED
      );
      CREATE TABLE study.chat_attachment_chunks (
        id text PRIMARY KEY,
        content text NOT NULL,
        search tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED
      );
      CREATE TABLE study.finals_custom_exams (
        id text PRIMARY KEY,
        summary_json text
      );
      CREATE TABLE study.finals_ai_admissions (
        id text PRIMARY KEY,
        expires_at bigint NOT NULL
      );
      CREATE INDEX finals_ai_admissions_expires_at
        ON study.finals_ai_admissions (expires_at);

      CREATE TABLE study.finals_question_reports (
        id text PRIMARY KEY,
        reporter_id text NOT NULL,
        status text NOT NULL DEFAULT 'needs_owner',
        created_at bigint NOT NULL,
        updated_at bigint NOT NULL DEFAULT 0
      );
      CREATE INDEX finals_question_reports_reporter_created_at
        ON study.finals_question_reports (reporter_id, created_at);
      CREATE INDEX finals_question_reports_status_updated
        ON study.finals_question_reports (status, updated_at);

      CREATE TABLE study.chat_history_vectors (
        message_id text PRIMARY KEY,
        thread_id text NOT NULL,
        model text NOT NULL,
        "values" jsonb NOT NULL DEFAULT '[]'::jsonb,
        values_bin bytea
      );

      CREATE TABLE study.finals_question_corrections (
        id text PRIMARY KEY,
        report_id text
      );
      CREATE INDEX finals_question_corrections_report_id
        ON study.finals_question_corrections (report_id)
        WHERE report_id IS NOT NULL;

      CREATE TABLE study.finals_attempts (
        id text PRIMARY KEY,
        course text NOT NULL,
        submitted_at bigint
      );
      CREATE INDEX finals_attempts_course_submitted_id
        ON study.finals_attempts (course, id)
        WHERE submitted_at IS NOT NULL;

      CREATE FUNCTION public.study_batch(statements jsonb, lock_keys text[] DEFAULT NULL, gate jsonb DEFAULT NULL)
      RETURNS jsonb LANGUAGE sql AS $$ SELECT '[]'::jsonb $$;
      REVOKE ALL ON FUNCTION public.study_batch(jsonb, text[], jsonb) FROM public, anon, authenticated;
      GRANT EXECUTE ON FUNCTION public.study_batch(jsonb, text[], jsonb) TO service_role;

      CREATE FUNCTION public.admit_ai_call(
        text, text, integer, integer, text, integer, integer, integer, integer,
        bigint, bigint, bigint, bigint,
        text, integer, integer, integer, integer,
        text, text, text
      ) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      REVOKE ALL ON FUNCTION public.admit_ai_call(
        text, text, integer, integer, text, integer, integer, integer, integer,
        bigint, bigint, bigint, bigint,
        text, integer, integer, integer, integer,
        text, text, text
      ) FROM public, anon, authenticated;
      GRANT EXECUTE ON FUNCTION public.admit_ai_call(
        text, text, integer, integer, text, integer, integer, integer, integer,
        bigint, bigint, bigint, bigint,
        text, integer, integer, integer, integer,
        text, text, text
      ) TO service_role;

      CREATE FUNCTION public.admit_rate_scopes(text, jsonb, bigint, bigint, bigint)
      RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      REVOKE ALL ON FUNCTION public.admit_rate_scopes(text, jsonb, bigint, bigint, bigint) FROM public, anon, authenticated;
      GRANT EXECUTE ON FUNCTION public.admit_rate_scopes(text, jsonb, bigint, bigint, bigint) TO service_role;

      CREATE FUNCTION public.course_has_drill_pool(text, text[], text[])
      RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      REVOKE ALL ON FUNCTION public.course_has_drill_pool(text, text[], text[]) FROM public, anon, authenticated;
      GRANT EXECUTE ON FUNCTION public.course_has_drill_pool(text, text[], text[]) TO service_role;

      CREATE FUNCTION public.sweep_expired_ai_admissions(bigint, integer, boolean, text)
      RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      REVOKE ALL ON FUNCTION public.sweep_expired_ai_admissions(bigint, integer, boolean, text) FROM public, anon, authenticated;
      GRANT EXECUTE ON FUNCTION public.sweep_expired_ai_admissions(bigint, integer, boolean, text) TO service_role;
    `);
    await pg.exec(parityRpcMigrationSql);

    for (const migration of localMigrations) {
      await pg.query(
        "INSERT INTO supabase_migrations.schema_migrations(version, name) VALUES ($1, $2)",
        [migration.version, migration.filename],
      );
    }

    const querySnapshot = async () => {
      const snapRes = await pg.query(SCHEMA_SNAPSHOT_SQL);
      const snapshot = JSON.parse(snapRes.rows[0].snapshot);
      if (snapshot.migrationsTableExists) {
        const migRes = await pg.query(APPLIED_MIGRATIONS_SQL);
        snapshot.appliedMigrations = JSON.parse(migRes.rows[0].versions);
      } else {
        snapshot.appliedMigrations = [];
      }
      return snapshot;
    };

    const queryRpcSnapshot = async () => {
      const rpcRes = await pg.query("SELECT public.schema_parity_status() AS snapshot");
      const raw = rpcRes.rows[0].snapshot;
      return typeof raw === "string" ? JSON.parse(raw) : raw;
    };

    const rawResult = await verifySchemaParity({
      querySnapshot,
      requireVectorExtension: false,
    });
    // PGlite does not bundle pgvector/hnsw, so only the 6 HNSW chunk indexes
    // should be reported missing; migrations, RPC signatures, columns, btree/gin
    // indexes, and service_role privileges must all pass cleanly.
    const nonHnswErrors = rawResult.errors.filter(
      (e) => !e.includes("chunks_embedding_"),
    );
    assert.deepEqual(
      nonHnswErrors,
      [],
      `Expected zero non-HNSW errors in PGlite snapshot, got: ${nonHnswErrors.join("; ")}`,
    );

    const rpcResult = await verifySchemaParity({
      querySnapshot: queryRpcSnapshot,
      requireVectorExtension: false,
    });
    const nonHnswRpcErrors = rpcResult.errors.filter(
      (e) => !e.includes("chunks_embedding_"),
    );
    assert.deepEqual(
      nonHnswRpcErrors,
      [],
      `Expected zero non-HNSW errors from public.schema_parity_status(), got: ${nonHnswRpcErrors.join("; ")}`,
    );

    // Negative check against real Postgres: granting EXECUTE to anon and
    // deleting migration 202612180022 must be detected by both the CLI SQL query
    // and the runtime public.schema_parity_status() RPC.
    await pg.exec(`
      GRANT EXECUTE ON FUNCTION public.admit_rate_scopes(text, jsonb, bigint, bigint, bigint) TO anon;
      DELETE FROM supabase_migrations.schema_migrations WHERE version = '202612180022';
    `);
    for (const [label, fn] of [
      ["CLI snapshot", querySnapshot],
      ["schema_parity_status() RPC", queryRpcSnapshot],
    ]) {
      const failingResult = await verifySchemaParity({
        querySnapshot: fn,
        requireVectorExtension: false,
      });
      assert.equal(failingResult.ok, false, `${label} must report drift`);
      assert.ok(
        failingResult.errors.some((e) =>
          e.includes("anon must not have EXECUTE on") &&
          e.includes("admit_rate_scopes"),
        ),
        `${label} must detect anon EXECUTE privilege violation`,
      );
      assert.ok(
        failingResult.errors.some((e) =>
          e.includes("Missing applied migration 202612180022"),
        ),
        `${label} must detect missing migration 202612180022`,
      );
    }
  } finally {
    await pg.close();
  }
});

test("migration 202612180032 backfills legacy jsonb chat_history_vectors into lossless 1,024-byte bytea", async () => {
  const migrationSql = await readFile(
    new URL("../supabase/migrations/202612180032_compact_chat_history_vectors.sql", import.meta.url),
    "utf8",
  );
  const pg = new PGlite();
  try {
    await pg.exec(`
      CREATE SCHEMA study;
      CREATE TABLE study.chat_history_vectors (
        message_id TEXT PRIMARY KEY NOT NULL,
        thread_id TEXT NOT NULL,
        model TEXT NOT NULL,
        "values" jsonb NOT NULL
      );
      CREATE TABLE study.finals_question_reports (
        id TEXT PRIMARY KEY NOT NULL,
        status TEXT NOT NULL,
        updated_at bigint NOT NULL
      );
    `);

    const expected = Float32Array.from({ length: 256 }, (_, i) => Math.sin(i * 0.23) * 0.5);
    const rawBytes = new Uint8Array(expected.buffer);
    const legacyArray = Array.from(rawBytes);

    await pg.query(
      `INSERT INTO study.chat_history_vectors(message_id, thread_id, model, "values") VALUES ($1, $2, $3, $4::jsonb)`,
      ["msg-legacy", "thread-1", "embed-model", JSON.stringify(legacyArray)],
    );

    const beforeSize = await pg.query(
      `SELECT pg_column_size("values") AS col_bytes FROM study.chat_history_vectors WHERE message_id = 'msg-legacy'`,
    );

    await pg.exec(migrationSql);

    const after = await pg.query(
      `SELECT octet_length(values_bin) AS bin_len, encode(values_bin, 'base64') AS b64, "values" AS legacy_val
       FROM study.chat_history_vectors WHERE message_id = 'msg-legacy'`,
    );
    assert.equal(after.rows.length, 1);
    assert.equal(Number(after.rows[0].bin_len), 1024, "backfilled values_bin must be exactly 1,024 bytes");
    assert.deepEqual(after.rows[0].legacy_val, [], "backfilled row must clear legacy jsonb array to []");
    const decodedBytes = Uint8Array.from(Buffer.from(after.rows[0].b64, "base64"));
    const decodedFloats = new Float32Array(decodedBytes.buffer);
    assert.deepEqual(Array.from(decodedFloats), Array.from(expected), "backfilled Float32Array must be bit-for-bit identical");
    assert.ok(Number(beforeSize.rows[0].col_bytes) > 1024, "legacy jsonb column must have been larger than 1,024 bytes");

    // Verify new compact write via decode(($1->>3),'base64') stores exact 1,024 bytes
    const base64Input = Buffer.from(rawBytes).toString("base64");
    await pg.query(
      `INSERT INTO study.chat_history_vectors(message_id, thread_id, model, values_bin, "values")
       VALUES ($1, $2, $3, decode($4, 'base64'), '[]'::jsonb)`,
      ["msg-compact", "thread-1", "embed-model", base64Input],
    );
    const compactRow = await pg.query(
      `SELECT octet_length(values_bin) AS bin_len, encode(values_bin, 'base64') AS b64
       FROM study.chat_history_vectors WHERE message_id = 'msg-compact'`,
    );
    assert.equal(Number(compactRow.rows[0].bin_len), 1024);
    assert.equal(compactRow.rows[0].b64.replace(/\s+/g, ""), base64Input);
  } finally {
    await pg.close();
  }
});

const PSQL_VAR_PLACEHOLDER_RE =
  /(?<![:\w]):(?:'[A-Za-z_][A-Za-z0-9_]*'|"[A-Za-z_][A-Za-z0-9_]*"|[A-Za-z_][A-Za-z0-9_]*)/;

/**
 * Scans shell/YAML text for `psql` invocations that combine `-c` / `--command`
 * with psql variable placeholders (`:var`, `:'var'`, or `:"var"`). `psql` does
 * not expand variable placeholders in `-c` command strings; SQL requiring
 * variable interpolation must be passed via stdin or `-f`.
 */
function findPsqlCommandFlagVarInterpolation(content) {
  const normalized = content.replace(/\\\r?\n[ \t]*/g, " ");
  const violations = [];
  const psqlRe = /(?:^|[\s;&|(])psql(?=\s)/gm;

  let match;
  while ((match = psqlRe.exec(normalized)) !== null) {
    const cmdStart = match.index + (match[0].length - 4);
    const lineStart = normalized.lastIndexOf("\n", cmdStart) + 1;
    const prefixOnLine = normalized.slice(lineStart, cmdStart);
    if (/(?:^|\s)#/.test(prefixOnLine)) {
      continue;
    }

    const lineNumber = normalized.slice(0, cmdStart).split("\n").length;
    const tokens = [];
    let i = cmdStart + 4;

    while (i < normalized.length) {
      while (i < normalized.length && (normalized[i] === " " || normalized[i] === "\t")) {
        i += 1;
      }
      if (i >= normalized.length) break;

      const ch = normalized[i];
      if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|" || ch === "&" || ch === "#") {
        break;
      }

      let token = "";
      while (i < normalized.length) {
        const c = normalized[i];
        if (c === "'") {
          i += 1;
          while (i < normalized.length && normalized[i] !== "'") {
            token += normalized[i];
            i += 1;
          }
          if (i < normalized.length && normalized[i] === "'") {
            i += 1;
          }
        } else if (c === '"') {
          i += 1;
          while (i < normalized.length && normalized[i] !== '"') {
            if (normalized[i] === "\\" && i + 1 < normalized.length) {
              token += normalized[i + 1];
              i += 2;
            } else {
              token += normalized[i];
              i += 1;
            }
          }
          if (i < normalized.length && normalized[i] === '"') {
            i += 1;
          }
        } else if (
          c === " " ||
          c === "\t" ||
          c === "\n" ||
          c === "\r" ||
          c === ";" ||
          c === "|" ||
          c === "&"
        ) {
          break;
        } else {
          token += c;
          i += 1;
        }
      }

      if (token.length > 0) {
        tokens.push(token);
      }
    }

    for (let t = 0; t < tokens.length; t += 1) {
      const tok = tokens[t];
      let commandSql = null;
      if ((tok === "-c" || tok === "--command") && t + 1 < tokens.length) {
        commandSql = tokens[t + 1];
        t += 1;
      } else if (tok.startsWith("--command=")) {
        commandSql = tok.slice("--command=".length);
      } else if (tok.startsWith("-c") && tok.length > 2) {
        commandSql = tok.slice(2);
      }

      if (commandSql !== null && PSQL_VAR_PLACEHOLDER_RE.test(commandSql)) {
        violations.push({ line: lineNumber, commandSql });
      }
    }
  }

  return violations;
}

test("findPsqlCommandFlagVarInterpolation detects psql -c with :var placeholders and allows stdin heredocs or literal -c", () => {
  const brokenSingleLine = `
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X -v version="$version" -v name="$base" -c "INSERT INTO supabase_migrations.schema_migrations(version, name) VALUES (:'version', :'name') ON CONFLICT (version) DO NOTHING;"
  `;
  assert.equal(findPsqlCommandFlagVarInterpolation(brokenSingleLine).length, 1);

  const brokenMultilineContinuation = `
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X \\
      -v version="$version" -v name="$base" \\
      --command="INSERT INTO supabase_migrations.schema_migrations(version, name) VALUES (:version, :\\"name\\");"
  `;
  assert.equal(
    findPsqlCommandFlagVarInterpolation(brokenMultilineContinuation).length,
    1,
  );

  const brokenMultilineQuoted = `
    psql "$DATABASE_URL" -v version="$version" -c "
      INSERT INTO supabase_migrations.schema_migrations(version, name)
      VALUES (:'version', :'name');
    "
  `;
  assert.equal(findPsqlCommandFlagVarInterpolation(brokenMultilineQuoted).length, 1);

  const validScripts = `
    # psql "$DATABASE_URL" -c "SELECT :'ignored_comment';"
    psql "$DB_URL" -v ON_ERROR_STOP=1 -X -c "NOTIFY pgrst, 'reload schema';"
    psql "$DB_URL" -v ON_ERROR_STOP=1 -X -c "SELECT 'ok'::text, 'postgresql://localhost:5432/postgres';"
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X -v version="$version" -v name="$base" <<'SQL'
    INSERT INTO supabase_migrations.schema_migrations(version, name)
    VALUES (:'version', :'name')
    ON CONFLICT (version) DO NOTHING;
    SQL
  `;
  assert.deepEqual(findPsqlCommandFlagVarInterpolation(validScripts), []);
});

test("GitHub workflows and shell scripts never combine psql -c with :var placeholders", async () => {
  const workflowsDir = new URL("../.github/workflows/", import.meta.url);
  const scriptsDir = new URL("../scripts/", import.meta.url);

  const workflowFiles = (await readdir(workflowsDir))
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort()
    .map((f) => ({
      label: `.github/workflows/${f}`,
      url: new URL(f, workflowsDir),
    }));
  const shellScripts = (await readdir(scriptsDir))
    .filter((f) => f.endsWith(".sh"))
    .sort()
    .map((f) => ({
      label: `scripts/${f}`,
      url: new URL(f, scriptsDir),
    }));

  const targets = [...workflowFiles, ...shellScripts];
  assert.ok(
    targets.some((t) => t.label === ".github/workflows/production-deploy.yml"),
    "Expected .github/workflows/production-deploy.yml to be scanned",
  );
  assert.ok(
    targets.some((t) => t.label === "scripts/verify-replayed-schema-parity.sh"),
    "Expected scripts/verify-replayed-schema-parity.sh to be scanned",
  );

  const allViolations = [];
  for (const target of targets) {
    const content = await readFile(target.url, "utf8");
    for (const violation of findPsqlCommandFlagVarInterpolation(content)) {
      allViolations.push(
        `${target.label}:${violation.line} combines psql -c/--command with :var placeholder: ${violation.commandSql}`,
      );
    }
  }

  assert.deepEqual(
    allViolations,
    [],
    `Found psql -c invocations with :var placeholders (psql does not interpolate variables in -c strings; pipe SQL via stdin or -f instead):\n${allViolations.join("\n")}`,
  );

  // Confirm production-deploy.yml delegates to verify-replayed-schema-parity.sh
  // and that the seeding script pipes :'version' and :'name' to psql via stdin
  // with ON_ERROR_STOP=1 and -X.
  const prodDeploy = await readFile(
    new URL("../.github/workflows/production-deploy.yml", import.meta.url),
    "utf8",
  );
  assert.match(
    prodDeploy,
    /bash scripts\/verify-replayed-schema-parity\.sh/,
    "Expected production-deploy.yml validate-migrations job to run scripts/verify-replayed-schema-parity.sh",
  );

  const seedScript = await readFile(
    new URL("../scripts/verify-replayed-schema-parity.sh", import.meta.url),
    "utf8",
  );
  assert.match(
    seedScript,
    /psql\s+"\$\{DATABASE_URL\}"\s+-v\s+ON_ERROR_STOP=1\s+-X\s+-v\s+version="\$\{version\}"\s+-v\s+name="\$\{base\}"\s+<<'SQL'/,
    "Expected verify-replayed-schema-parity.sh to pipe schema_migrations seed SQL via stdin heredoc with -v ON_ERROR_STOP=1 -X",
  );
  assert.match(
    seedScript,
    /VALUES\s*\(:'version',\s*:'name'\)/,
    "Expected verify-replayed-schema-parity.sh to use safely quoted :'version' and :'name' psql placeholders",
  );
});
