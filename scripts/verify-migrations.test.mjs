import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyMigrations } from "./verify-migrations.mjs";

async function runVerify(files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "verify-migrations-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(dir, name), content);
    }
    return await verifyMigrations(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("accepts valid migrations, overloads, normalized types, and table-only DO blocks", async () => {
  const result = await runVerify({
    "202612250001_valid.sql": `
create function public.save_embeddings(items jsonb) returns int language sql set search_path=public,extensions as $$
select 1
$$;
revoke all on function public.save_embeddings(jsonb) from public, anon, authenticated;
grant execute on function public.save_embeddings(jsonb) to service_role;

create or replace function public.hybrid_search(
  course_id text,
  query_vector halfvec(512) default null,
  limit_count int default 30,
  purposes text[] default array['teaching','reference']
) returns void language sql as $body$
select null
$body$;
revoke all on function public.hybrid_search(text, halfvec, integer, text[]) from public,anon,authenticated;
grant execute on function public.hybrid_search(text, halfvec, integer, text[]) to service_role;

create function public.overloaded(value text) returns void language sql as $$ select null $$;
create function public.overloaded(value jsonb) returns void language sql as $$ select null $$;
revoke all on function public.overloaded(text) from public, anon, authenticated;
grant execute on function public.overloaded(text) to service_role;
revoke all on function public.overloaded(jsonb) from public, anon, authenticated;
grant execute on function public.overloaded(jsonb) to service_role;

create function public.legacy() returns void language sql as $$ select null $$;
revoke all on function public.legacy from public,anon,authenticated;
grant execute on function public.legacy to service_role;

do $$
declare t text := 'courses';
begin
  execute format('alter table %I enable row level security', t);
  execute format('revoke all on %I from public,anon,authenticated', t);
  execute format('grant select,insert,update,delete on %I to service_role', t);
end $$;

do $$
begin
  alter table public.chunks alter column purpose set not null;
end $$;
`,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.count, 1);
});

test("rejects duplicate prefixes, malformed filenames, and empty migrations", async () => {
  const result = await runVerify({
    "202612250001_first.sql": "select 1;",
    "202612250001_duplicate.sql": "select 2;",
    "202612250002_empty.sql": "-- comment only\n/* block comment */\n",
    "not-a-migration.sql": "select 3;",
  });
  assert.ok(
    result.errors.some((error) =>
      /Duplicate 12-digit migration prefix 202612250001/.test(error),
    ),
  );
  assert.ok(
    result.errors.some((error) =>
      /Invalid migration filename "not-a-migration.sql"/.test(error),
    ),
  );
  assert.ok(
    result.errors.some((error) =>
      /Migration "202612250002_empty.sql" is empty/.test(error),
    ),
  );
});

test("requires REVOKE and GRANT boundaries for every created function", async () => {
  const result = await runVerify({
    "202612250001_missing.sql": `
create function public.no_boundaries(value text) returns void language sql as $$ select null $$;
`,
    "202612250002_partial.sql": `
create function public.partial(value text) returns void language sql as $$ select null $$;
revoke all on function public.partial(text) from public, anon, authenticated;
`,
  });
  assert.ok(
    result.errors.some(
      (error) =>
        error.includes("public.no_boundaries(text)") &&
        error.includes("missing REVOKE"),
    ),
  );
  assert.ok(
    result.errors.some(
      (error) =>
        error.includes("public.no_boundaries(text)") &&
        error.includes("missing GRANT EXECUTE TO service_role"),
    ),
  );
  assert.ok(
    result.errors.some(
      (error) =>
        error.includes("public.partial(text)") &&
        error.includes("missing GRANT EXECUTE TO service_role"),
    ),
  );
  assert.ok(
    !result.errors.some(
      (error) =>
        error.includes("public.partial(text)") && error.includes("missing REVOKE"),
    ),
  );
});

test("rejects execute grants to public, anon, and authenticated", async () => {
  const result = await runVerify({
    "202612250001_restricted.sql": `
create function public.restricted(value text) returns void language sql as $$ select null $$;
revoke all on function public.restricted(text) from public, anon, authenticated;
grant execute on function public.restricted(text) to service_role, public, anon, authenticated;
`,
  });
  for (const role of ["public", "anon", "authenticated"]) {
    assert.ok(
      result.errors.some((error) =>
        error.includes(`must not grant execute to ${role}`),
      ),
    );
  }
});

test("tracks overload identity arguments separately", async () => {
  const result = await runVerify({
    "202612250001_overload.sql": `
create function public.overloaded(value text) returns void language sql as $$ select null $$;
create function public.overloaded(value jsonb) returns void language sql as $$ select null $$;
revoke all on function public.overloaded(text) from public, anon, authenticated;
grant execute on function public.overloaded(text) to service_role;
`,
  });
  assert.ok(
    result.errors.some(
      (error) =>
        error.includes("public.overloaded(jsonb)") &&
        error.includes("missing REVOKE"),
    ),
  );
  assert.ok(
    result.errors.some(
      (error) =>
        error.includes("public.overloaded(jsonb)") &&
        error.includes("missing GRANT EXECUTE TO service_role"),
    ),
  );
  assert.ok(
    !result.errors.some(
      (error) =>
        error.includes("public.overloaded(text)") &&
        (error.includes("missing REVOKE") || error.includes("missing GRANT")),
    ),
  );
});

test("rejects unqualified privilege statements when overloads are ambiguous", async () => {
  const result = await runVerify({
    "202612250001_ambiguous.sql": `
create function public.overloaded(value text) returns void language sql as $$ select null $$;
create function public.overloaded(value jsonb) returns void language sql as $$ select null $$;
revoke all on function public.overloaded from public, anon, authenticated;
grant execute on function public.overloaded to service_role;
`,
  });
  assert.ok(
    result.errors.some((error) =>
      /unqualified REVOKE\/GRANT on function public\.overloaded is ambiguous across 2 overloads/.test(
        error,
      ),
    ),
  );
});

test("rejects GRANT ON ALL FUNCTIONS and ALTER DEFAULT PRIVILEGES", async () => {
  const result = await runVerify({
    "202612250001_broad.sql": `
grant execute on all functions in schema public to anon;
alter default privileges in schema public grant execute on functions to public;
`,
  });
  assert.ok(
    result.errors.some((error) =>
      error.includes("broad routine privilege statement"),
    ),
  );
  assert.ok(
    result.errors.some((error) =>
      error.includes("ALTER DEFAULT PRIVILEGES is not allowed"),
    ),
  );
});

test("rejects direct DDL/DCL inside DO blocks", async () => {
  const result = await runVerify({
    "202612250001_do.sql": `
do $$
begin
  create function public.hidden() returns void language sql as $fn$ select null $fn$;
  revoke all on function public.hidden() from public, anon, authenticated;
  grant execute on function public.hidden() to service_role;
end $$;
`,
  });
  assert.ok(
    result.errors.some((error) =>
      error.includes("DO block contains top-level DDL/DCL"),
    ),
  );
});

test("rejects dynamic routine DDL/DCL inside DO blocks", async () => {
  const result = await runVerify({
    "202612250001_dynamic.sql": `
do $$
begin
  execute 'create function public.hidden_dynamic() returns void language sql as ''select null''';
  execute 'grant execute on function public.hidden_dynamic() to anon';
end $$;
`,
  });
  assert.ok(
    result.errors.filter((error) =>
      error.includes("dynamic routine DDL/DCL"),
    ).length >= 2,
  );
});

test("rejects dollar-quoted strings containing routine privilege DDL", async () => {
  const result = await runVerify({
    "202612250001_dollar.sql": `
select $payload$grant execute on all functions in schema public to anon$payload$;
`,
  });
  assert.ok(
    result.errors.some((error) =>
      error.includes("dynamic routine DDL/DCL"),
    ),
  );
});

test("ignores privilege keywords inside function bodies when boundaries are explicit", async () => {
  const result = await runVerify({
    "202612250001_body.sql": `
create function public.safe_body() returns void language plpgsql as $$
begin
  execute 'grant execute on function public.other() to anon';
end $$;
revoke all on function public.safe_body() from public, anon, authenticated;
grant execute on function public.safe_body() to service_role;
`,
  });
  assert.deepEqual(result.errors, []);
});
