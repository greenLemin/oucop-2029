import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDatabaseUrl } from "./verify-schema-parity.mjs";

const PROJECT_REF_RE = /^[a-z0-9]{10,32}$/;
const POSTGRES_URI_RE = /^postgres(?:ql)?:\/\//i;
const VALID_MODES = new Set(["push", "parity"]);

export const HEAVY_DDL_MIGRATIONS = Object.freeze([
  {
    version: "202612180011",
    summary: "builds six partial HNSW vector indexes on public.chunks",
  },
  {
    version: "202612180012",
    summary: "regenerates the stored generated FTS column public.pages.search",
  },
]);

const VERIFY_SCHEMA_PARITY_SCRIPT = fileURLToPath(
  new URL("./verify-schema-parity.mjs", import.meta.url),
);

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : "";
}

export function redactSecrets(text, env = process.env) {
  let output = String(text ?? "");
  const secretValues = new Set();
  for (const key of [
    "SUPABASE_ACCESS_TOKEN",
    "SUPABASE_DB_PASSWORD",
    "SUPABASE_DB_URL",
    "DATABASE_URL",
  ]) {
    const val = nonEmpty(env?.[key]);
    if (val) {
      secretValues.add(val);
      const encoded = encodeURIComponent(val);
      if (encoded && encoded !== val) {
        secretValues.add(encoded);
      }
    }
  }
  const orderedSecrets = [...secretValues].sort((a, b) => b.length - a.length);
  for (const secret of orderedSecrets) {
    output = output.split(secret).join("[REDACTED]");
  }
  return output;
}

export function defaultProbeCommand(command, args = ["--version"]) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: "pipe",
  });
  return !result.error && result.status === 0;
}

export function runPreflight(options = {}) {
  const {
    env = process.env,
    mode = "push",
    cliDatabaseUrl = null,
    probeCommand = defaultProbeCommand,
    allowNpxFallback = true,
  } = options;

  if (!VALID_MODES.has(mode)) {
    throw new Error(
      `Invalid preflight mode "${mode}". Expected one of: ${[...VALID_MODES].join(", ")}.`,
    );
  }

  const missingEnv = [];
  const invalidEnv = [];
  const missingTools = [];
  const notes = [];

  const accessToken = nonEmpty(env.SUPABASE_ACCESS_TOKEN);
  const dbPassword = nonEmpty(env.SUPABASE_DB_PASSWORD);
  const projectRef = nonEmpty(env.SUPABASE_PROJECT_REF);
  const explicitDbUrl =
    nonEmpty(cliDatabaseUrl) ||
    nonEmpty(env.DATABASE_URL) ||
    nonEmpty(env.SUPABASE_DB_URL);

  if (explicitDbUrl && !POSTGRES_URI_RE.test(explicitDbUrl)) {
    const sourceVar = nonEmpty(cliDatabaseUrl)
      ? "--database-url"
      : nonEmpty(env.DATABASE_URL)
        ? "DATABASE_URL"
        : "SUPABASE_DB_URL";
    invalidEnv.push({
      name: sourceVar,
      reason: "must be a PostgreSQL connection URI starting with postgresql:// or postgres://",
    });
  }

  if (projectRef && !PROJECT_REF_RE.test(projectRef)) {
    invalidEnv.push({
      name: "SUPABASE_PROJECT_REF",
      reason:
        "must be the 20-character lowercase alphanumeric project ref (for example, yeixenfglbqgzbyxfsoe), not a full URL",
    });
  }

  if (mode === "push") {
    if (!accessToken) {
      missingEnv.push({
        name: "SUPABASE_ACCESS_TOKEN",
        format:
          "Supabase Personal Access Token (sbp_...) from https://supabase.com/dashboard/account/tokens",
      });
    } else if (/\s/.test(accessToken)) {
      invalidEnv.push({
        name: "SUPABASE_ACCESS_TOKEN",
        reason: "must not contain whitespace",
      });
    }

    if (!dbPassword) {
      missingEnv.push({
        name: "SUPABASE_DB_PASSWORD",
        format:
          "Supabase Postgres database password (used by 'supabase link --password' and psql fallback)",
      });
    }

    if (!projectRef) {
      missingEnv.push({
        name: "SUPABASE_PROJECT_REF",
        format:
          "20-character lowercase project ref (for example, yeixenfglbqgzbyxfsoe)",
      });
    }
  } else {
    // mode === "parity" (read-only schema parity check via psql)
    const hasUrl = Boolean(explicitDbUrl);
    const hasRefAndPassword = Boolean(projectRef && dbPassword);
    if (!hasUrl && !hasRefAndPassword) {
      if (!explicitDbUrl) {
        if (!projectRef && !dbPassword) {
          missingEnv.push({
            name: "SUPABASE_DB_URL",
            format:
              "PostgreSQL connection URI (postgresql://...) — recommended session pooler URI, OR provide both SUPABASE_PROJECT_REF and SUPABASE_DB_PASSWORD",
          });
        }
        if (!projectRef) {
          missingEnv.push({
            name: "SUPABASE_PROJECT_REF",
            format:
              "20-character lowercase project ref (required when SUPABASE_DB_URL / DATABASE_URL is not set)",
          });
        }
        if (!dbPassword) {
          missingEnv.push({
            name: "SUPABASE_DB_PASSWORD",
            format:
              "Supabase Postgres database password (required when SUPABASE_DB_URL / DATABASE_URL is not set)",
          });
        }
      }
    }
  }

  const hasPsql = Boolean(probeCommand("psql", ["--version"]));
  if (!hasPsql) {
    missingTools.push({
      name: "psql",
      remediation:
        "Install PostgreSQL client tools (e.g. 'brew install libpq' on macOS or 'sudo apt-get install -y postgresql-client' on Ubuntu/Debian).",
    });
  }

  let supabaseRunner = null;
  if (mode === "push") {
    if (probeCommand("supabase", ["--version"])) {
      supabaseRunner = { command: "supabase", prefixArgs: [] };
    } else if (allowNpxFallback && probeCommand("npx", ["--version"])) {
      supabaseRunner = { command: "npx", prefixArgs: ["--yes", "supabase@2"] };
      notes.push(
        "Supabase CLI binary 'supabase' is not on PATH; using 'npx --yes supabase@2' fallback.",
      );
    } else {
      missingTools.push({
        name: "supabase",
        remediation:
          "Install the Supabase CLI (e.g. 'brew install supabase/tap/supabase' or 'npm install -g supabase') or ensure 'npx' is available on PATH.",
      });
    }
  }

  const ok =
    missingEnv.length === 0 &&
    invalidEnv.length === 0 &&
    missingTools.length === 0;

  return {
    ok,
    mode,
    missingEnv,
    invalidEnv,
    missingTools,
    notes,
    supabaseRunner,
  };
}

export function formatPreflightFailure(result) {
  const lines = [
    `Supabase ${result.mode} preflight check failed. Resolve the following before continuing:`,
  ];

  if (result.missingEnv.length > 0) {
    lines.push("Missing required environment variables:");
    for (const item of result.missingEnv) {
      lines.push(`  - ${item.name}: ${item.format}`);
    }
  }

  if (result.invalidEnv.length > 0) {
    lines.push("Invalid environment variable format:");
    for (const item of result.invalidEnv) {
      lines.push(`  - ${item.name}: ${item.reason}`);
    }
  }

  if (result.missingTools.length > 0) {
    lines.push("Missing required CLI tools:");
    for (const tool of result.missingTools) {
      lines.push(`  - ${tool.name}: ${tool.remediation}`);
    }
  }

  if (result.mode === "push") {
    lines.push(
      "Remediation: export SUPABASE_ACCESS_TOKEN, SUPABASE_DB_PASSWORD, and SUPABASE_PROJECT_REF (plus optional SUPABASE_DB_URL for IPv4 session pooler), or configure them as GitHub Environment secrets in 'production'.",
    );
  } else {
    lines.push(
      "Remediation: export SUPABASE_DB_URL (or DATABASE_URL), or both SUPABASE_PROJECT_REF and SUPABASE_DB_PASSWORD, and ensure 'psql' is installed.",
    );
  }

  return lines.join("\n");
}

export function detectHeavyDdlMigrations(planOutputOrVersions) {
  const text = Array.isArray(planOutputOrVersions)
    ? planOutputOrVersions.join("\n")
    : String(planOutputOrVersions ?? "");

  const matched = [];
  for (const item of HEAVY_DDL_MIGRATIONS) {
    if (text.includes(item.version)) {
      matched.push(item);
    }
  }
  return matched;
}

export function formatHeavyDdlWarning(heavyMigrations) {
  if (!Array.isArray(heavyMigrations) || heavyMigrations.length === 0) {
    return null;
  }
  const details = heavyMigrations
    .map((m) => `  - ${m.version}: ${m.summary}`)
    .join("\n");
  return [
    "WARNING: Pending heavy DDL migration(s) detected:",
    details,
    "Schedule this rollout during a low-traffic or maintenance window (e.g. FINALS_MAINTENANCE=true) to avoid statement timeouts or lock contention.",
  ].join("\n");
}

export function parseCliArgs(argv) {
  const parsed = {
    apply: false,
    preflightOnly: false,
    mode: "push",
    databaseUrl: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      parsed.apply = true;
    } else if (arg === "--preflight-only") {
      parsed.preflightOnly = true;
    } else if (arg.startsWith("--mode=")) {
      parsed.mode = arg.slice("--mode=".length);
    } else if (arg === "--mode") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value after --mode (expected 'push' or 'parity').");
      }
      parsed.mode = next;
      i += 1;
    } else if (arg === "--database-url") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing PostgreSQL URI after --database-url.");
      }
      parsed.databaseUrl = next;
      i += 1;
    } else if (arg.startsWith("--database-url=")) {
      parsed.databaseUrl = arg.slice("--database-url=".length);
    } else if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_MODES.has(parsed.mode)) {
    throw new Error(
      `Invalid --mode "${parsed.mode}". Expected one of: ${[...VALID_MODES].join(", ")}.`,
    );
  }
  if (parsed.apply && parsed.preflightOnly) {
    throw new Error("--apply and --preflight-only cannot be combined.");
  }
  if (parsed.apply && parsed.mode !== "push") {
    throw new Error("--apply requires --mode=push.");
  }

  return parsed;
}

export function formatUsage() {
  return `Usage: node scripts/push-supabase-migrations.mjs [options]

Preflights Supabase credentials/CLI tools, previews pending migrations
(default dry-run), and optionally applies them, reloads PostgREST, and
verifies live schema parity.

Options:
  --apply                 Apply pending migrations (--include-all --yes),
                          reload PostgREST schema cache, and run verify:schema-parity.
                          Without --apply, runs dry-run preview only (no mutations).
  --preflight-only        Validate required env vars and CLI tools, then exit.
  --mode <push|parity>    Preflight mode (default: push). Use 'parity' for read-only
                          psql schema parity checks without SUPABASE_ACCESS_TOKEN.
  --database-url <url>    Optional PostgreSQL URI override for PostgREST reload & parity.
  -h, --help              Show this help message.

Environment variables (never logged):
  SUPABASE_ACCESS_TOKEN   Required for push/dry-run (Supabase Personal Access Token)
  SUPABASE_DB_PASSWORD    Required for push/dry-run (and parity fallback)
  SUPABASE_PROJECT_REF    Required for push/dry-run (e.g. yeixenfglbqgzbyxfsoe)
  SUPABASE_DB_URL         Optional session pooler PostgreSQL URI (recommended for IPv4)`;
}

function defaultRunCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: "pipe",
    env: options.env ?? process.env,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  };
}

function execStep(runCommand, command, args, options, env, label, logger) {
  const result = runCommand(command, args, options);
  const safeStdout = redactSecrets(result.stdout ?? "", env).trim();
  const safeStderr = redactSecrets(result.stderr ?? "", env).trim();

  if (safeStdout) {
    logger.log(safeStdout);
  }
  if (safeStderr) {
    logger.error(safeStderr);
  }

  if (result.error) {
    throw new Error(
      `${label} failed to execute: ${redactSecrets(result.error.message, env)}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`${label} exited with status ${result.status}.`);
  }

  return { stdout: safeStdout, stderr: safeStderr };
}

export function pushSupabaseMigrations(options = {}) {
  const {
    apply = false,
    preflightOnly = false,
    mode = "push",
    databaseUrl: cliDatabaseUrl = null,
    env = process.env,
    probeCommand = defaultProbeCommand,
    runCommand = defaultRunCommand,
    allowNpxFallback = true,
    logger = console,
  } = options;

  const preflight = runPreflight({
    env,
    mode,
    cliDatabaseUrl,
    probeCommand,
    allowNpxFallback,
  });

  for (const note of preflight.notes) {
    logger.log(`[preflight] ${note}`);
  }

  if (!preflight.ok) {
    const message = formatPreflightFailure(preflight);
    logger.error(message);
    return { ok: false, stage: "preflight", preflight, heavyDdlWarnings: [] };
  }

  if (preflightOnly) {
    logger.log(
      `[preflight] OK (${mode} mode): required environment variables and CLI tools are available.`,
    );
    return { ok: true, stage: "preflight", preflight, heavyDdlWarnings: [] };
  }

  const { command: supabaseCmd, prefixArgs: supabasePrefix } =
    preflight.supabaseRunner;
  const projectRef = nonEmpty(env.SUPABASE_PROJECT_REF);
  const dbPassword = nonEmpty(env.SUPABASE_DB_PASSWORD);

  logger.log(
    `[migrations] Linking Supabase project ${projectRef} (${apply ? "APPLY" : "DRY-RUN"} mode)...`,
  );
  execStep(
    runCommand,
    supabaseCmd,
    [
      ...supabasePrefix,
      "link",
      "--project-ref",
      projectRef,
      "--password",
      dbPassword,
    ],
    { env },
    env,
    "supabase link",
    logger,
  );

  logger.log("[migrations] Checking remote vs local migration list...");
  const listOutput = execStep(
    runCommand,
    supabaseCmd,
    [...supabasePrefix, "migration", "list", "--linked"],
    { env },
    env,
    "supabase migration list --linked",
    logger,
  );

  logger.log("[migrations] Running dry-run migration plan (--include-all)...");
  const dryRunOutput = execStep(
    runCommand,
    supabaseCmd,
    [...supabasePrefix, "db", "push", "--linked", "--dry-run", "--include-all"],
    { env },
    env,
    "supabase db push --linked --dry-run --include-all",
    logger,
  );

  const heavyDdlMigrations = detectHeavyDdlMigrations(
    `${listOutput.stdout}\n${dryRunOutput.stdout}`,
  );
  const heavyWarning = formatHeavyDdlWarning(heavyDdlMigrations);
  if (heavyWarning) {
    logger.warn(heavyWarning);
  }

  if (!apply) {
    logger.log(
      "[migrations] Dry-run preview complete. No database mutations were made. Re-run with --apply (or 'npm run migrations:push:apply') to apply pending migrations.",
    );
    return {
      ok: true,
      stage: "dry-run",
      preflight,
      heavyDdlWarnings: heavyWarning ? [heavyWarning] : [],
    };
  }

  logger.log("[migrations] Applying pending migrations (--include-all --yes)...");
  execStep(
    runCommand,
    supabaseCmd,
    [...supabasePrefix, "db", "push", "--linked", "--include-all", "--yes"],
    { env },
    env,
    "supabase db push --linked --include-all --yes",
    logger,
  );

  const resolvedDbUrl = resolveDatabaseUrl(env, cliDatabaseUrl);
  if (!resolvedDbUrl) {
    throw new Error(
      "Unable to resolve PostgreSQL connection URI for PostgREST reload and schema parity verification.",
    );
  }

  logger.log("[migrations] Reloading PostgREST schema cache...");
  execStep(
    runCommand,
    "psql",
    [
      resolvedDbUrl,
      "-v",
      "ON_ERROR_STOP=1",
      "-X",
      "-c",
      "NOTIFY pgrst, 'reload schema';",
    ],
    { env },
    env,
    "PostgREST schema cache reload",
    logger,
  );

  logger.log("[migrations] Verifying live schema parity...");
  execStep(
    runCommand,
    process.execPath,
    [VERIFY_SCHEMA_PARITY_SCRIPT],
    { env: { ...env, DATABASE_URL: resolvedDbUrl } },
    env,
    "verify-schema-parity",
    logger,
  );

  logger.log(
    "[migrations] Apply, PostgREST schema reload, and live schema parity verification succeeded.",
  );
  return {
    ok: true,
    stage: "apply",
    preflight,
    heavyDdlWarnings: heavyWarning ? [heavyWarning] : [],
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(formatUsage());
      process.exit(0);
    }
    const result = pushSupabaseMigrations({
      apply: cli.apply,
      preflightOnly: cli.preflightOnly,
      mode: cli.mode,
      databaseUrl: cli.databaseUrl,
      env: process.env,
    });
    if (!result.ok) {
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `Supabase migration push error: ${redactSecrets(message, process.env)}`,
    );
    process.exit(1);
  }
}
