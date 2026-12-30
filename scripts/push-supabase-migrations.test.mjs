import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectHeavyDdlMigrations,
  formatHeavyDdlWarning,
  formatPreflightFailure,
  parseCliArgs,
  pushSupabaseMigrations,
  redactSecrets,
  runPreflight,
} from "./push-supabase-migrations.mjs";

const SCRIPT_PATH = fileURLToPath(
  new URL("./push-supabase-migrations.mjs", import.meta.url),
);

function createMockLogger() {
  const entries = [];
  return {
    entries,
    log: (...args) => entries.push({ level: "log", text: args.join(" ") }),
    warn: (...args) => entries.push({ level: "warn", text: args.join(" ") }),
    error: (...args) => entries.push({ level: "error", text: args.join(" ") }),
  };
}

test("runPreflight fails and names every missing env var in push mode without leaking secret values", () => {
  const partialSecret = "sbp_super_secret_token_do_not_print_12345";
  const result = runPreflight({
    mode: "push",
    env: {
      SUPABASE_ACCESS_TOKEN: partialSecret,
    },
    probeCommand: () => true,
  });

  assert.equal(result.ok, false);
  const missingNames = result.missingEnv.map((item) => item.name);
  assert.deepEqual(missingNames, ["SUPABASE_DB_PASSWORD", "SUPABASE_PROJECT_REF"]);

  const formatted = formatPreflightFailure(result);
  assert.match(formatted, /SUPABASE_DB_PASSWORD/);
  assert.match(formatted, /SUPABASE_PROJECT_REF/);
  assert.match(formatted, /Remediation:/);
  assert.equal(
    formatted.includes(partialSecret),
    false,
    "Preflight output must never print raw secret values",
  );
});

test("runPreflight fails when all push env vars are missing and names all three", () => {
  const result = runPreflight({
    mode: "push",
    env: {},
    probeCommand: () => true,
  });

  assert.equal(result.ok, false);
  assert.deepEqual(
    result.missingEnv.map((item) => item.name),
    ["SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_PASSWORD", "SUPABASE_PROJECT_REF"],
  );
});

test("runPreflight validates env formats and checks psql and supabase CLI availability", () => {
  const result = runPreflight({
    mode: "push",
    env: {
      SUPABASE_ACCESS_TOKEN: "sbp_valid_token",
      SUPABASE_DB_PASSWORD: "secret-password",
      SUPABASE_PROJECT_REF: "https://yeixenfglbqgzbyxfsoe.supabase.co",
      SUPABASE_DB_URL: "http://not-postgres.example.com",
    },
    probeCommand: () => false,
  });

  assert.equal(result.ok, false);
  assert.ok(result.invalidEnv.some((i) => i.name === "SUPABASE_PROJECT_REF"));
  assert.ok(result.invalidEnv.some((i) => i.name === "SUPABASE_DB_URL"));
  assert.deepEqual(
    result.missingTools.map((t) => t.name),
    ["psql", "supabase"],
  );

  const formatted = formatPreflightFailure(result);
  assert.match(formatted, /postgresql-client/);
  assert.match(formatted, /Supabase CLI/);
  assert.equal(formatted.includes("sbp_valid_token"), false);
  assert.equal(formatted.includes("secret-password"), false);
  assert.equal(formatted.includes("http://not-postgres.example.com"), false);
});

test("runPreflight falls back to npx supabase@2 when supabase binary is absent but npx is present", () => {
  const result = runPreflight({
    mode: "push",
    env: {
      SUPABASE_ACCESS_TOKEN: "sbp_valid_token",
      SUPABASE_DB_PASSWORD: "secret-password",
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
    },
    probeCommand: (cmd) => cmd === "psql" || cmd === "npx",
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.supabaseRunner, {
    command: "npx",
    prefixArgs: ["--yes", "supabase@2"],
  });
  assert.equal(result.notes.length, 1);
});

test("runPreflight parity mode accepts SUPABASE_DB_URL or project ref + password and rejects missing credentials", () => {
  const withUrl = runPreflight({
    mode: "parity",
    env: {
      SUPABASE_DB_URL: "postgresql://postgres:pw@db.yeixenfglbqgzbyxfsoe.supabase.co:5432/postgres",
    },
    probeCommand: (cmd) => cmd === "psql",
  });
  assert.equal(withUrl.ok, true);

  const withRefAndPassword = runPreflight({
    mode: "parity",
    env: {
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
      SUPABASE_DB_PASSWORD: "secret-password",
    },
    probeCommand: (cmd) => cmd === "psql",
  });
  assert.equal(withRefAndPassword.ok, true);

  const missingAll = runPreflight({
    mode: "parity",
    env: {},
    probeCommand: (cmd) => cmd === "psql",
  });
  assert.equal(missingAll.ok, false);
  assert.deepEqual(
    missingAll.missingEnv.map((item) => item.name),
    ["SUPABASE_DB_URL", "SUPABASE_PROJECT_REF", "SUPABASE_DB_PASSWORD"],
  );
});

test("redactSecrets masks raw and URL-encoded secret values", () => {
  const env = {
    SUPABASE_ACCESS_TOKEN: "sbp_abc123",
    SUPABASE_DB_PASSWORD: "p@ss/word#1",
    SUPABASE_DB_URL: "postgresql://postgres:p%40ss%2Fword%231@db.example.supabase.co:5432/postgres",
  };
  const redacted = redactSecrets(
    `token=${env.SUPABASE_ACCESS_TOKEN} pw=${env.SUPABASE_DB_PASSWORD} enc=${encodeURIComponent(env.SUPABASE_DB_PASSWORD)} url=${env.SUPABASE_DB_URL}`,
    env,
  );
  assert.equal(redacted.includes("sbp_abc123"), false);
  assert.equal(redacted.includes("p@ss/word#1"), false);
  assert.equal(redacted.includes("p%40ss%2Fword%231"), false);
  assert.equal(redacted.includes("db.example.supabase.co"), false);
});

test("detectHeavyDdlMigrations warns when 202612180011 or 202612180012 are pending", () => {
  const matched = detectHeavyDdlMigrations(
    "Would push these migrations:\n • 202612180011_chunks_hnsw.sql\n • 202612180012_pages_search_generated.sql\n",
  );
  assert.deepEqual(
    matched.map((m) => m.version),
    ["202612180011", "202612180012"],
  );
  const warning = formatHeavyDdlWarning(matched);
  assert.match(warning, /202612180011/);
  assert.match(warning, /202612180012/);
  assert.match(warning, /low-traffic or maintenance window/i);
  assert.equal(detectHeavyDdlMigrations(" • 202612180031_ai_admissions_sweep.sql").length, 0);
});

test("pushSupabaseMigrations defaults to dry-run preview without mutating the database", () => {
  const calls = [];
  const logger = createMockLogger();
  const env = {
    SUPABASE_ACCESS_TOKEN: "sbp_test_token",
    SUPABASE_DB_PASSWORD: "test-db-password",
    SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
  };

  const result = pushSupabaseMigrations({
    apply: false,
    env,
    logger,
    probeCommand: () => true,
    runCommand: (command, args) => {
      calls.push({ command, args });
      if (args.includes("--dry-run")) {
        return {
          status: 0,
          stdout: "Would push:\n  • 202612180011_course_hnsw.sql\n  • 202612180031_sweep.sql\n",
          stderr: "",
          error: null,
        };
      }
      return { status: 0, stdout: "ok\n", stderr: "", error: null };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.stage, "dry-run");
  assert.equal(result.heavyDdlWarnings.length, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], {
    command: "supabase",
    args: ["link", "--project-ref", "yeixenfglbqgzbyxfsoe", "--password", "test-db-password"],
  });
  assert.deepEqual(calls[1], {
    command: "supabase",
    args: ["migration", "list", "--linked"],
  });
  assert.deepEqual(calls[2], {
    command: "supabase",
    args: ["db", "push", "--linked", "--dry-run", "--include-all"],
  });
  assert.equal(
    calls.some((c) => c.args.includes("--yes") || c.command === "psql"),
    false,
    "Dry-run must not push migrations or run psql mutations",
  );
  assert.ok(
    logger.entries.some((e) => e.level === "warn" && e.text.includes("202612180011")),
    "Dry-run must warn when heavy DDL migration 202612180011 is pending",
  );
  assert.equal(
    logger.entries.some(
      (e) => e.text.includes("sbp_test_token") || e.text.includes("test-db-password"),
    ),
    false,
    "Dry-run logs must never contain raw secrets",
  );
});

test("pushSupabaseMigrations with --apply pushes migrations, reloads PostgREST, and runs verify-schema-parity", () => {
  const calls = [];
  const logger = createMockLogger();
  const env = {
    SUPABASE_ACCESS_TOKEN: "sbp_test_token",
    SUPABASE_DB_PASSWORD: "p@ss/word",
    SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
    SUPABASE_DB_URL: "postgresql://postgres:p%40ss%2Fword@aws-0.pooler.supabase.com:5432/postgres",
  };

  const result = pushSupabaseMigrations({
    apply: true,
    env,
    logger,
    probeCommand: () => true,
    runCommand: (command, args, opts) => {
      calls.push({ command, args, env: opts?.env });
      return { status: 0, stdout: "ok\n", stderr: "", error: null };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.stage, "apply");
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[3], {
    command: "supabase",
    args: ["db", "push", "--linked", "--include-all", "--yes"],
    env,
  });
  assert.equal(calls[4].command, "psql");
  assert.deepEqual(calls[4].args, [
    env.SUPABASE_DB_URL,
    "-v",
    "ON_ERROR_STOP=1",
    "-X",
    "-c",
    "NOTIFY pgrst, 'reload schema';",
  ]);
  assert.equal(calls[5].command, process.execPath);
  assert.match(calls[5].args[0], /verify-schema-parity\.mjs$/);
  assert.equal(calls[5].env.DATABASE_URL, env.SUPABASE_DB_URL);
});

test("pushSupabaseMigrations with --apply throws when verify-schema-parity fails", () => {
  const logger = createMockLogger();
  const env = {
    SUPABASE_ACCESS_TOKEN: "sbp_test_token",
    SUPABASE_DB_PASSWORD: "test-db-password",
    SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
  };

  assert.throws(
    () =>
      pushSupabaseMigrations({
        apply: true,
        env,
        logger,
        probeCommand: () => true,
        runCommand: (command, args) => {
          if (args[0]?.endsWith("verify-schema-parity.mjs")) {
            return {
              status: 1,
              stdout: "",
              stderr: "Missing applied migration 202612180031\n",
              error: null,
            };
          }
          return { status: 0, stdout: "", stderr: "", error: null };
        },
      }),
    /verify-schema-parity exited with status 1/,
  );
});

test("pushSupabaseMigrations exits early before invoking Supabase CLI when preflight fails", () => {
  let runCalled = false;
  const logger = createMockLogger();
  const result = pushSupabaseMigrations({
    apply: true,
    env: {},
    logger,
    probeCommand: () => true,
    runCommand: () => {
      runCalled = true;
      return { status: 0, stdout: "", stderr: "", error: null };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.stage, "preflight");
  assert.equal(runCalled, false, "Supabase CLI must not be invoked when preflight fails");
});

test("parseCliArgs rejects invalid flag combinations", () => {
  assert.deepEqual(parseCliArgs([]), {
    apply: false,
    preflightOnly: false,
    mode: "push",
    databaseUrl: null,
    help: false,
  });
  assert.deepEqual(parseCliArgs(["--apply"]), {
    apply: true,
    preflightOnly: false,
    mode: "push",
    databaseUrl: null,
    help: false,
  });
  assert.throws(() => parseCliArgs(["--apply", "--preflight-only"]), /cannot be combined/);
  assert.throws(() => parseCliArgs(["--apply", "--mode=parity"]), /requires --mode=push/);
  assert.throws(() => parseCliArgs(["--mode=bogus"]), /Invalid --mode/);
});

test("CLI preflight exits non-zero on missing env vars without printing secret values", () => {
  const secretToken = "sbp_cli_secret_value_never_log";
  const run = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--preflight-only", "--mode=push"],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        SUPABASE_ACCESS_TOKEN: secretToken,
      },
    },
  );

  assert.notEqual(run.status, 0);
  const combined = `${run.stdout}\n${run.stderr}`;
  assert.match(combined, /SUPABASE_DB_PASSWORD/);
  assert.match(combined, /SUPABASE_PROJECT_REF/);
  assert.equal(
    combined.includes(secretToken),
    false,
    "CLI output must never leak SUPABASE_ACCESS_TOKEN",
  );
});

test("production-deploy.yml calls shared preflight script in both deploy-migrations and scheduled-drift-check", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/production-deploy.yml", import.meta.url),
    "utf8",
  );
  assert.match(
    workflow,
    /scheduled-drift-check:[\s\S]*?node scripts\/push-supabase-migrations\.mjs --preflight-only --mode=parity/,
    "scheduled-drift-check job must invoke shared preflight script in parity mode",
  );
  assert.match(
    workflow,
    /deploy-migrations:[\s\S]*?node scripts\/push-supabase-migrations\.mjs --preflight-only --mode=push/,
    "deploy-migrations job must invoke shared preflight script in push mode",
  );
});
