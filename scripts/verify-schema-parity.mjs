import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATION_FILENAME_RE = /^(\d{12})_[a-z0-9_]+\.sql$/;
const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL("../supabase/migrations", import.meta.url),
);

/**
 * Known out-of-band remote migrations already recorded on production project
 * `yeixenfglbqgzbyxfsoe` that predate automated CI/CD deploys. These are
 * acknowledged as expected remote-only entries rather than missing local files.
 */
export const EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS = new Map([
  ["20261218075810", "chat_passages"],
  ["20261218080606", "chat_term_ranking"],
]);

/**
 * Required RPC signatures that active Cloudflare Worker code depends on.
 * Argument types are matched against PostgreSQL `format_type(proargtypes, NULL)`.
 */
export const REQUIRED_RPCS = [
  {
    schema: "public",
    name: "study_batch",
    argTypes: ["jsonb", "text[]"],
    description: "2-argument study_batch with scoped lock_keys (202612180021)",
  },
  {
    schema: "public",
    name: "admit_ai_call",
    argTypes: [
      "text",
      "text",
      "integer",
      "integer",
      "text",
      "integer",
      "integer",
      "integer",
      "integer",
      "bigint",
      "bigint",
      "bigint",
      "bigint",
      "text",
      "integer",
      "integer",
      "integer",
      "integer",
      "text",
      "text",
      "text",
    ],
    description: "21-argument admit_ai_call with usage logging (202612180019)",
  },
  {
    schema: "public",
    name: "admit_rate_scopes",
    argTypes: ["text", "jsonb", "bigint", "bigint", "bigint"],
    description: "atomic multi-scope rate admission RPC (202612180021)",
  },
  {
    schema: "public",
    name: "course_has_drill_pool",
    argTypes: ["text", "text[]", "text[]"],
    description: "lightweight drill pool lookup RPC (202612180016)",
  },
  {
    schema: "public",
    name: "sweep_expired_ai_admissions",
    argTypes: ["bigint", "integer", "boolean", "text"],
    description: "atomic AI storage sweep RPC (202612180018)",
  },
];

/**
 * Legacy RPC overloads that must be dropped so callers resolve unambiguously
 * to the current signatures.
 */
export const FORBIDDEN_LEGACY_RPCS = [
  {
    schema: "public",
    name: "study_batch",
    argTypes: ["jsonb"],
    description: "legacy 1-argument study_batch with global lock 290010",
  },
];

export const REQUIRED_COLUMNS = [
  {
    schema: "public",
    table: "chunks",
    column: "purpose",
    description: "denormalized chunk purpose (202612180011)",
  },
  {
    schema: "study",
    table: "chat_messages",
    column: "search",
    dataType: "tsvector",
    isGenerated: "ALWAYS",
    description: "stored generated FTS tsvector on chat_messages (202612180015)",
  },
  {
    schema: "study",
    table: "chat_attachment_chunks",
    column: "search",
    dataType: "tsvector",
    isGenerated: "ALWAYS",
    description:
      "stored generated FTS tsvector on chat_attachment_chunks (202612180015)",
  },
  {
    schema: "study",
    table: "finals_custom_exams",
    column: "summary_json",
    description: "materialized custom exam library summary (202612180017)",
  },
];

export const REQUIRED_INDEXES = [
  {
    schema: "public",
    table: "pages",
    name: "pages_course_purpose_search_gin",
    accessMethod: "gin",
  },
  {
    schema: "public",
    table: "chunks",
    name: "chunks_embedding_pharmaceutical_biotechnology",
    accessMethod: "hnsw",
  },
  {
    schema: "public",
    table: "chunks",
    name: "chunks_embedding_pharmaceutical_care_i_health_module",
    accessMethod: "hnsw",
  },
  {
    schema: "public",
    table: "chunks",
    name: "chunks_embedding_pharmacokinetics",
    accessMethod: "hnsw",
  },
  {
    schema: "public",
    table: "chunks",
    name: "chunks_embedding_pharmacy_practice_iii",
    accessMethod: "hnsw",
  },
  {
    schema: "public",
    table: "chunks",
    name: "chunks_embedding_principles_of_drug_action_ii",
    accessMethod: "hnsw",
  },
  {
    schema: "public",
    table: "chunks",
    name: "chunks_embedding_public_health_policy",
    accessMethod: "hnsw",
  },
  {
    schema: "study",
    table: "finals_ai_admissions",
    name: "finals_ai_admissions_expires_at",
  },
  {
    schema: "study",
    table: "finals_question_reports",
    name: "finals_question_reports_reporter_created_at",
  },
  {
    schema: "study",
    table: "finals_question_corrections",
    name: "finals_question_corrections_report_id",
  },
  {
    schema: "study",
    table: "finals_attempts",
    name: "finals_attempts_course_submitted_id",
  },
];

export const SCHEMA_SNAPSHOT_SQL = `
SELECT json_build_object(
  'extensions', COALESCE((
    SELECT json_agg(e.extname ORDER BY e.extname)
    FROM pg_catalog.pg_extension e
  ), '[]'::json),
  'schemas', COALESCE((
    SELECT json_agg(s.schema_name ORDER BY s.schema_name)
    FROM information_schema.schemata s
  ), '[]'::json),
  'roles', COALESCE((
    SELECT json_agg(r.rolname ORDER BY r.rolname)
    FROM pg_catalog.pg_roles r
    WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
  ), '[]'::json),
  'migrationsTableExists', (to_regclass('supabase_migrations.schema_migrations') IS NOT NULL),
  'functions', COALESCE((
    SELECT json_agg(
      json_build_object(
        'schema', n.nspname,
        'name', p.proname,
        'signature', p.oid::regprocedure::text,
        'argTypes', COALESCE((
          SELECT array_agg(pg_catalog.format_type(u.arg_type, NULL) ORDER BY u.ord)
          FROM unnest(p.proargtypes) WITH ORDINALITY AS u(arg_type, ord)
        ), ARRAY[]::text[]),
        'argCount', p.pronargs,
        'serviceRoleExecute', CASE
          WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role')
          THEN has_function_privilege('service_role', p.oid, 'EXECUTE')
          ELSE false
        END,
        'anonExecute', CASE
          WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon')
          THEN has_function_privilege('anon', p.oid, 'EXECUTE')
          ELSE false
        END,
        'authenticatedExecute', CASE
          WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated')
          THEN has_function_privilege('authenticated', p.oid, 'EXECUTE')
          ELSE false
        END,
        'publicExecute', EXISTS (
          SELECT 1
          FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
          WHERE acl.grantee = 0
            AND acl.privilege_type = 'EXECUTE'
        )
      )
      ORDER BY p.oid::regprocedure::text
    )
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass
          AND d.objid = p.oid
          AND d.deptype = 'e'
      )
  ), '[]'::json),
  'columns', COALESCE((
    SELECT json_agg(
      json_build_object(
        'schema', c.table_schema,
        'table', c.table_name,
        'column', c.column_name,
        'dataType', c.data_type,
        'isGenerated', c.is_generated
      )
      ORDER BY c.table_schema, c.table_name, c.column_name
    )
    FROM information_schema.columns c
    WHERE c.table_schema IN ('public', 'study')
  ), '[]'::json),
  'indexes', COALESCE((
    SELECT json_agg(
      json_build_object(
        'schema', n.nspname,
        'table', t.relname,
        'name', i.relname,
        'isValid', idx.indisvalid,
        'isReady', idx.indisready,
        'accessMethod', am.amname
      )
      ORDER BY n.nspname, i.relname
    )
    FROM pg_catalog.pg_index idx
    JOIN pg_catalog.pg_class i ON i.oid = idx.indexrelid
    JOIN pg_catalog.pg_class t ON t.oid = idx.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = i.relnamespace
    JOIN pg_catalog.pg_am am ON am.oid = i.relam
    WHERE n.nspname IN ('public', 'study')
  ), '[]'::json)
)::text AS snapshot;
`.trim();

export const APPLIED_MIGRATIONS_SQL = `
SELECT COALESCE(
  json_agg(version::text ORDER BY version::text),
  '[]'::json
)::text AS versions
FROM supabase_migrations.schema_migrations;
`.trim();

export async function loadLocalMigrations(
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
) {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const migrations = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = MIGRATION_FILENAME_RE.exec(entry.name);
    if (!match) continue;
    migrations.push({
      version: match[1],
      filename: entry.name,
    });
  }

  migrations.sort((a, b) =>
    a.version < b.version ? -1 : a.version > b.version ? 1 : 0,
  );
  return migrations;
}

export function resolveDatabaseUrl(env = process.env, cliDatabaseUrl = null) {
  if (cliDatabaseUrl && cliDatabaseUrl.trim()) {
    return cliDatabaseUrl.trim();
  }
  if (env.DATABASE_URL && env.DATABASE_URL.trim()) {
    return env.DATABASE_URL.trim();
  }
  if (env.SUPABASE_DB_URL && env.SUPABASE_DB_URL.trim()) {
    return env.SUPABASE_DB_URL.trim();
  }
  const ref = env.SUPABASE_PROJECT_REF?.trim();
  const password = env.SUPABASE_DB_PASSWORD?.trim();
  if (ref && password) {
    return `postgresql://postgres:${encodeURIComponent(password)}@db.${ref}.supabase.co:5432/postgres?sslmode=require`;
  }
  return null;
}

function runPsqlScalar(databaseUrl, sql) {
  const result = spawnSync(
    "psql",
    [
      databaseUrl,
      "-v",
      "ON_ERROR_STOP=1",
      "-X",
      "-q",
      "-t",
      "-A",
      "-c",
      sql,
    ],
    {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    },
  );

  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new Error(
        "psql is required to run verify:schema-parity (install postgresql-client).",
      );
    }
    throw new Error(`Failed to execute psql: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim();
    throw new Error(
      `psql exited with status ${result.status}${stderr ? `: ${stderr}` : ""}`,
    );
  }

  return (result.stdout || "").trim();
}

export function fetchSchemaSnapshotViaPsql(databaseUrl) {
  const rawSnapshot = runPsqlScalar(databaseUrl, SCHEMA_SNAPSHOT_SQL);
  if (!rawSnapshot) {
    throw new Error("Schema snapshot query returned empty output.");
  }
  const snapshot = JSON.parse(rawSnapshot);
  if (snapshot.migrationsTableExists) {
    const rawVersions = runPsqlScalar(databaseUrl, APPLIED_MIGRATIONS_SQL);
    snapshot.appliedMigrations = rawVersions ? JSON.parse(rawVersions) : [];
  } else {
    snapshot.appliedMigrations = [];
  }
  return snapshot;
}

function formatRpcSignature(schema, name, argTypes) {
  return `${schema}.${name}(${argTypes.join(", ")})`;
}

function sameArgTypes(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (String(actual[i]).toLowerCase() !== String(expected[i]).toLowerCase()) {
      return false;
    }
  }
  return true;
}

export function evaluateSchemaParity(snapshot, localMigrations, options = {}) {
  const {
    allowedRemoteMigrations = EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS,
    strictRemote = false,
    requireVectorExtension = true,
  } = options;

  const errors = [];
  const warnings = [];
  const info = [];

  const extensions = new Set(snapshot.extensions ?? []);
  const schemas = new Set(snapshot.schemas ?? []);
  const roles = new Set(snapshot.roles ?? []);
  const appliedMigrations = new Set(
    (snapshot.appliedMigrations ?? []).map((v) => String(v)),
  );
  const functions = snapshot.functions ?? [];
  const columns = snapshot.columns ?? [];
  const indexes = snapshot.indexes ?? [];

  if (localMigrations.length === 0) {
    errors.push("No local SQL migrations found in supabase/migrations/.");
  }

  // 1. Core schema & extension checks (matching scripts/replay-supabase-migrations.sh)
  if (requireVectorExtension && !extensions.has("vector")) {
    errors.push("Expected PostgreSQL extension 'vector' to be installed.");
  }
  if (!schemas.has("study")) {
    errors.push("Expected private schema 'study' to exist.");
  }
  for (const requiredRole of ["anon", "authenticated", "service_role"]) {
    if (!roles.has(requiredRole)) {
      errors.push(`Expected Supabase role '${requiredRole}' to exist.`);
    }
  }

  // 2. Migration history parity
  if (!snapshot.migrationsTableExists) {
    errors.push(
      "Expected table 'supabase_migrations.schema_migrations' to exist.",
    );
  } else {
    const localVersionSet = new Set(localMigrations.map((m) => m.version));
    const missingMigrations = localMigrations.filter(
      (m) => !appliedMigrations.has(m.version),
    );
    for (const missing of missingMigrations) {
      errors.push(
        `Missing applied migration ${missing.version} (${missing.filename}) in supabase_migrations.schema_migrations.`,
      );
    }

    const remoteOnly = [...appliedMigrations]
      .filter((version) => !localVersionSet.has(version))
      .sort();

    for (const version of remoteOnly) {
      const knownLabel =
        allowedRemoteMigrations instanceof Map
          ? allowedRemoteMigrations.get(version)
          : allowedRemoteMigrations.has?.(version)
            ? "allowed"
            : undefined;
      if (knownLabel !== undefined) {
        info.push(
          `Expected out-of-band remote migration recorded: ${version}${knownLabel && knownLabel !== "allowed" ? ` (${knownLabel})` : ""}.`,
        );
      } else {
        const message = `Unexpected remote-only migration recorded in supabase_migrations.schema_migrations: ${version}.`;
        if (strictRemote) {
          errors.push(message);
        } else {
          warnings.push(message);
        }
      }
    }
  }

  // 3. Required RPC signatures
  for (const required of REQUIRED_RPCS) {
    const matched = functions.find(
      (fn) =>
        fn.schema === required.schema &&
        fn.name === required.name &&
        sameArgTypes(fn.argTypes, required.argTypes),
    );
    if (!matched) {
      const existingOverloads = functions
        .filter(
          (fn) => fn.schema === required.schema && fn.name === required.name,
        )
        .map((fn) => formatRpcSignature(fn.schema, fn.name, fn.argTypes ?? []));
      const foundSuffix =
        existingOverloads.length > 0
          ? ` (found: ${existingOverloads.join("; ")})`
          : " (not found)";
      errors.push(
        `Missing required RPC signature ${formatRpcSignature(required.schema, required.name, required.argTypes)} — ${required.description}${foundSuffix}.`,
      );
    }
  }

  // 4. Forbidden legacy RPC overloads
  for (const forbidden of FORBIDDEN_LEGACY_RPCS) {
    const matched = functions.find(
      (fn) =>
        fn.schema === forbidden.schema &&
        fn.name === forbidden.name &&
        sameArgTypes(fn.argTypes, forbidden.argTypes),
    );
    if (matched) {
      errors.push(
        `Forbidden legacy RPC overload still present: ${formatRpcSignature(forbidden.schema, forbidden.name, forbidden.argTypes)} — ${forbidden.description}.`,
      );
    }
  }

  // 5. Required columns
  const columnMap = new Map(
    columns.map((col) => [`${col.schema}.${col.table}.${col.column}`, col]),
  );
  for (const required of REQUIRED_COLUMNS) {
    const key = `${required.schema}.${required.table}.${required.column}`;
    const col = columnMap.get(key);
    if (!col) {
      errors.push(
        `Missing required column ${key} — ${required.description}.`,
      );
      continue;
    }
    if (
      required.dataType &&
      String(col.dataType).toLowerCase() !== required.dataType.toLowerCase()
    ) {
      errors.push(
        `Column ${key} has data_type '${col.dataType}', expected '${required.dataType}'.`,
      );
    }
    if (
      required.isGenerated &&
      String(col.isGenerated).toUpperCase() !==
        required.isGenerated.toUpperCase()
    ) {
      errors.push(
        `Column ${key} has is_generated '${col.isGenerated}', expected '${required.isGenerated}'.`,
      );
    }
  }

  // 6. Required indexes (must exist, be valid, and be ready)
  const indexMap = new Map(
    indexes.map((idx) => [`${idx.schema}.${idx.name}`, idx]),
  );
  for (const required of REQUIRED_INDEXES) {
    const key = `${required.schema}.${required.name}`;
    const idx = indexMap.get(key);
    if (!idx) {
      errors.push(
        `Missing required index ${key} on ${required.schema}.${required.table}.`,
      );
      continue;
    }
    if (idx.table !== required.table) {
      errors.push(
        `Index ${key} is attached to table '${idx.table}', expected '${required.table}'.`,
      );
    }
    if (!idx.isValid || !idx.isReady) {
      errors.push(
        `Index ${key} is not valid/ready (indisvalid=${idx.isValid}, indisready=${idx.isReady}).`,
      );
    }
    if (
      required.accessMethod &&
      String(idx.accessMethod).toLowerCase() !==
        required.accessMethod.toLowerCase()
    ) {
      errors.push(
        `Index ${key} uses access method '${idx.accessMethod}', expected '${required.accessMethod}'.`,
      );
    }
  }

  // 7. Strict service_role-only EXECUTE boundaries on all public routines
  if (functions.length === 0) {
    errors.push("Expected at least one public routine to exist.");
  }
  for (const fn of functions) {
    const sig =
      fn.signature ||
      formatRpcSignature(fn.schema, fn.name, fn.argTypes ?? []);
    if (!fn.serviceRoleExecute) {
      errors.push(`Expected service_role to have EXECUTE on ${sig}.`);
    }
    if (fn.anonExecute) {
      errors.push(`anon must not have EXECUTE on ${sig}.`);
    }
    if (fn.authenticatedExecute) {
      errors.push(`authenticated must not have EXECUTE on ${sig}.`);
    }
    if (fn.publicExecute) {
      errors.push(`PUBLIC must not have EXECUTE on ${sig}.`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    info,
    summary: {
      localMigrationCount: localMigrations.length,
      appliedMigrationCount: appliedMigrations.size,
      publicRoutineCount: functions.length,
      checkedRpcCount: REQUIRED_RPCS.length,
      checkedColumnCount: REQUIRED_COLUMNS.length,
      checkedIndexCount: REQUIRED_INDEXES.length,
    },
  };
}

export async function verifySchemaParity(options = {}) {
  const {
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    databaseUrl = resolveDatabaseUrl(),
    querySnapshot = null,
    allowedRemoteMigrations = EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS,
    strictRemote = false,
    requireVectorExtension = true,
  } = options;

  const localMigrations = await loadLocalMigrations(migrationsDir);
  let snapshot;
  if (typeof querySnapshot === "function") {
    snapshot = await querySnapshot();
  } else {
    if (!databaseUrl) {
      throw new Error(
        "Database connection URL is required. Set DATABASE_URL, SUPABASE_DB_URL, or SUPABASE_PROJECT_REF + SUPABASE_DB_PASSWORD.",
      );
    }
    snapshot = fetchSchemaSnapshotViaPsql(databaseUrl);
  }

  return evaluateSchemaParity(snapshot, localMigrations, {
    allowedRemoteMigrations,
    strictRemote,
    requireVectorExtension,
  });
}

function parseCliArgs(argv) {
  const parsed = {
    migrationsDir: DEFAULT_MIGRATIONS_DIR,
    databaseUrl: null,
    strictRemote: false,
    allowedRemoteMigrations: new Map(EXPECTED_OUT_OF_BAND_REMOTE_MIGRATIONS),
  };

  const envAllowed = process.env.SCHEMA_PARITY_ALLOWED_REMOTE_MIGRATIONS;
  if (envAllowed) {
    for (const raw of envAllowed.split(",")) {
      const version = raw.trim();
      if (version && !parsed.allowedRemoteMigrations.has(version)) {
        parsed.allowedRemoteMigrations.set(version, "allowed via env");
      }
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--strict-remote") {
      parsed.strictRemote = true;
    } else if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing path argument after --dir");
      parsed.migrationsDir = path.resolve(next);
      i += 1;
    } else if (arg === "--database-url") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing URL argument after --database-url");
      parsed.databaseUrl = next;
      i += 1;
    } else if (arg === "--allow-remote-migrations") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(
          "Missing comma-separated version list after --allow-remote-migrations",
        );
      }
      for (const raw of next.split(",")) {
        const version = raw.trim();
        if (version && !parsed.allowedRemoteMigrations.has(version)) {
          parsed.allowedRemoteMigrations.set(version, "allowed via flag");
        }
      }
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      console.log(`Usage: node scripts/verify-schema-parity.mjs [options]

Verifies that a live Supabase/PostgreSQL database matches all committed
migrations in supabase/migrations/, required RPC signatures, generated columns,
indexes, and service_role-only EXECUTE privilege boundaries.

Options:
  --database-url <url>                PostgreSQL connection URI (or set DATABASE_URL / SUPABASE_DB_URL)
  --dir <path>                        Migrations directory (default: supabase/migrations)
  --allow-remote-migrations <csv>     Additional expected remote-only migration versions
  --strict-remote                     Fail on unexpected remote-only migration versions
  -h, --help                          Show this help message`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const databaseUrl = resolveDatabaseUrl(process.env, cli.databaseUrl);
    const result = await verifySchemaParity({
      migrationsDir: cli.migrationsDir,
      databaseUrl,
      allowedRemoteMigrations: cli.allowedRemoteMigrations,
      strictRemote: cli.strictRemote,
    });

    for (const line of result.info) {
      console.log(`[info] ${line}`);
    }
    for (const line of result.warnings) {
      console.warn(`[warn] ${line}`);
    }

    if (!result.ok) {
      console.error("Supabase schema parity verification failed:");
      for (const error of result.errors) {
        console.error(`  - ${error}`);
      }
      process.exit(1);
    }

    console.log(
      `Schema parity OK: ${result.summary.localMigrationCount} repository migrations applied, ` +
        `${result.summary.checkedRpcCount} required RPC signatures, ` +
        `${result.summary.checkedColumnCount} required columns, ` +
        `${result.summary.checkedIndexCount} required indexes, and ` +
        `${result.summary.publicRoutineCount} public routines verified (service_role-only EXECUTE).`,
    );
  } catch (error) {
    console.error(
      `Supabase schema parity verification error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
