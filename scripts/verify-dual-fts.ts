import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { askTerms, excerpt, ftsTerms, tokens } from "../lib/finals/evidence";
import { ftsQuery, quoteFtsLexeme } from "../lib/fts-query";
import {
  CHUNKABLE_PURPOSES,
  DEFAULT_SEARCH_PURPOSES,
  FULL_SELECTED_SEARCH_PURPOSES,
  HINT_SELECTED_SEARCH_PURPOSES,
  selectedSearchPurposes,
} from "../lib/finals/search-purposes";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export const env = {};", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { fullTextQuery } = await import("../lib/chat/store");

// 1. All 12 audited clinical tokens + Unicode t½ variants
const clinicalCases: [string, string][] = [
  ["t1/2", "t1/2"],
  ["T1/2", "t1/2"],
  ["t½", "t1/2"],
  ["T½", "t1/2"],
  ["t₁/₂", "t1/2"],
  ["t1⁄2", "t1/2"],
  ["Cp", "cp"],
  ["GI", "gi"],
  ["pH", "ph"],
  ["BP", "bp"],
  ["V1", "v1"],
  ["V2", "v2"],
  ["C0", "c0"],
  ["MI", "mi"],
  ["HF", "hf"],
  ["PE", "pe"],
  ["SQ", "sq"],
];

for (const [input, expected] of clinicalCases) {
  assert.deepEqual(tokens(input), [expected], `tokens(${input}) should include ${expected}`);
  assert.deepEqual(askTerms(input), [expected], `askTerms(${input}) should include ${expected}`);
  assert.deepEqual(ftsTerms(input), [expected], `ftsTerms(${input}) should include ${expected}`);
}

// Existing allowlisted short terms still work
for (const existing of ["cl", "er", "h1", "h2", "im", "ir", "iv", "ka", "ke", "km", "pk", "pd", "po", "sc", "vd", "xr"]) {
  assert.deepEqual(tokens(existing.toUpperCase()), [existing]);
  assert.deepEqual(ftsTerms(existing.toUpperCase()), [existing]);
}

// Expanded two-character clinical, chemistry, element, and dosing queries
const expandedClinicalQueries: [string, string][] = [
  ["What is Na+?", "na"],
  ["What is T4?", "t4"],
  ["What is m²?", "m2"],
  ["Explain Fe", "fe"],
  ["What is O2?", "o2"],
  ["What is QT?", "qt"],
];
for (const [query, expected] of expandedClinicalQueries) {
  const asked = askTerms(query);
  const fts = ftsTerms(query);
  assert.ok(asked.length > 0 && asked.includes(expected), `askTerms(${JSON.stringify(query)}) should include ${expected}, got ${JSON.stringify(asked)}`);
  assert.ok(fts.length > 0 && fts.includes(expected), `ftsTerms(${JSON.stringify(query)}) should include ${expected}, got ${JSON.stringify(fts)}`);
}

// 2. No broad 2-letter noise from in-memory scoring tokenizer
for (const noise of ["in", "of", "to", "is", "at", "by", "on", "up", "no", "an", "as", "be", "do", "go", "if", "it", "my", "or", "so", "we"]) {
  assert.deepEqual(tokens(noise), [], `tokens(${noise}) should be empty`);
  assert.deepEqual(askTerms(noise), [], `askTerms(${noise}) should be empty`);
  assert.deepEqual(ftsTerms(noise), [], `ftsTerms(${noise}) should be empty`);
}

// 3. Unstemmed ftsTerms vs stemmed askTerms on inflected pharmacy words
const inflectedQuery = "eliminating dosed metabolizing ionized pharmacokinetics";
assert.deepEqual(
  ftsTerms(inflectedQuery),
  ["eliminating", "dosed", "metabolizing", "ionized", "pharmacokinetics"],
  "ftsTerms should preserve whole unstemmed normalized words",
);
assert.deepEqual(
  askTerms(inflectedQuery),
  ["eliminat", "dos", "metaboliz", "ioniz", "pharmacokinetic"],
  "askTerms should retain existing stemming for in-memory scoring",
);

// Hyphenated, slashed, and Unicode pharmacy terms are preserved as lexemes.
assert.deepEqual(ftsTerms("beta-lactams t½ t₁/₂ T1/2"), ["beta-lactams", "t1/2"]);
assert.deepEqual(tokens("beta-lactams"), ["beta-lactam"]);
assert.deepEqual(ftsTerms("β-lactams Gram-negative"), ["β-lactams", "gram-negative"]);

// Synonym expansions and leading verb stripping preserved in ftsTerms
assert.ok(ftsTerms("State the structural template of beta-lactams").includes("pharmacophore"));
assert.ok(ftsTerms("Compare biosimilars to the approved biologic").includes("reference"));
assert.ok(!ftsTerms("State vancomycin dosing").includes("state"));

// 4. Excerpt anchoring on t1/2 and t½
const longSlide = "Intro ".repeat(90) + "The elimination half-life t½ relates to Cp and V1 via t1/2 = 0.693 / ke. " + "Tail ".repeat(90);
const snippet = excerpt(longSlide, tokens("t1/2 Cp V1"), 200);
assert.ok(snippet.includes("t1⁄2") && snippet.includes("t1/2") && snippet.includes("Cp") && snippet.includes("V1"), "excerpt should anchor on t1/2, Cp, and V1");

// 5. fullTextQuery emits safely quoted Postgres websearch_to_tsquery OR-expressions
const ftqClinical = fullTextQuery("How does t½ affect Cp, pH, GI absorption, and metabolizing?");
assert.ok(!ftqClinical.includes("*"), "fullTextQuery must not emit SQLite-style asterisks");
const ftqClinicalParts = ftqClinical.split(" OR ");
assert.ok(ftqClinicalParts.length > 0);
assert.ok(
  ftqClinicalParts.every((part) => /^"[^"]+"$/.test(part)),
  "every fullTextQuery lexeme must be double-quoted for websearch_to_tsquery",
);
assert.ok(ftqClinicalParts.includes('"t1/2"'), "fullTextQuery should normalize t½ to t1/2");
assert.ok(ftqClinicalParts.includes('"cp"'));
assert.ok(ftqClinicalParts.includes('"ph"'));
assert.ok(ftqClinicalParts.includes('"gi"'));
assert.ok(ftqClinicalParts.includes('"metabolizing"'));

// Hyphenated, slashed, Unicode, and operator-like terms stay quoted.
assert.equal(
  fullTextQuery("beta-lactams t½ Gram-negative 2-4 mg/kg β-lactam"),
  '"beta-lactams" OR "t1/2" OR "gram-negative" OR "2-4" OR "mg" OR "kg" OR "β-lactam"',
);
assert.equal(
  ftsQuery(ftsTerms("beta-lactams t½")),
  '"beta-lactams" OR "t1/2"',
);
assert.equal(ftsQuery([]), "");
assert.equal(quoteFtsLexeme("foo\"bar\\baz"), '"foobarbaz"');

// Quoting prevents embedded quotes, backslashes, dashes, and OR from changing syntax.
const ftqOperators = fullTextQuery('beta-lactams "quoted" -- -neg OR');
assert.equal(ftqOperators, '"beta-lactams" OR "quoted" OR "neg" OR "or"');
assert.ok(
  ftqOperators.split(" OR ").every((part) => /^"[^"]+"$/.test(part)),
  "operator-like input must still be emitted as quoted lexemes only",
);

// fullTextQuery with ftsTerms output
const ftqFromFtsTerms = fullTextQuery(ftsTerms("How is vancomycin eliminated with t1/2 and V1?").join(" "));
assert.equal(ftqFromFtsTerms, '"vancomycin" OR "eliminated" OR "t1/2" OR "v1"');
assert.ok(!ftqFromFtsTerms.includes("*"));

// Edge cases: empty, 1-char, uppercase OR, deduplication, 18-term cap
assert.equal(fullTextQuery(""), "");
assert.equal(fullTextQuery("a b c"), "");
assert.equal(fullTextQuery("OR"), '"or"');
assert.equal(fullTextQuery("t1/2 t½ T1/2"), '"t1/2"');
const capped = fullTextQuery(Array.from({ length: 25 }, (_, i) => `drug${i + 1}`).join(" ")).split(" OR ");
assert.equal(capped.length, 18);
assert.ok(capped.every((part) => /^"[^"]+"$/.test(part)));

// 6. Purpose policy: default hybrid_search excludes key/practice noise, while
// chunks are retained for explicitly selected exam/key documents.
assert.deepEqual([...DEFAULT_SEARCH_PURPOSES], ["teaching", "reference", "formula"]);
assert.deepEqual([...FULL_SELECTED_SEARCH_PURPOSES], [...CHUNKABLE_PURPOSES]);
assert.deepEqual(
  [...HINT_SELECTED_SEARCH_PURPOSES],
  [...CHUNKABLE_PURPOSES.filter((purpose) => purpose !== "key")],
);
assert.ok(!(CHUNKABLE_PURPOSES as readonly string[]).includes("noncontent"));
assert.equal(selectedSearchPurposes(["slide"], false), undefined);
assert.equal(selectedSearchPurposes(["scope-guide"], true), undefined);
assert.equal(selectedSearchPurposes([undefined], false), undefined);
assert.deepEqual(selectedSearchPurposes(["exam"], false), [...FULL_SELECTED_SEARCH_PURPOSES]);
assert.deepEqual(selectedSearchPurposes(["exam-key"], false), [...FULL_SELECTED_SEARCH_PURPOSES]);
assert.deepEqual(selectedSearchPurposes(["assignment-key"], false), [...FULL_SELECTED_SEARCH_PURPOSES]);
assert.deepEqual(selectedSearchPurposes(["exam-key"], true), [...HINT_SELECTED_SEARCH_PURPOSES]);

// 7. Migration static checks: safe quoting, idempotent signatures/column, policy.
const migration = readFileSync(
  new URL("../supabase/migrations/202612180006_dual_fts_purpose_filter.sql", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
assert.ok(migration.includes("create or replace function public.pharmacy_search_text(input text)"));
assert.ok(migration.includes("create or replace function public.fts_websearch_query(cfg regconfig, keywords text)"));
assert.ok(migration.includes("string_agg('\"' || cleaned || '\"', ' OR ' order by ord)"));
assert.ok(migration.includes("drop function if exists public.hybrid_search(text,text,halfvec,text[],int);"));
assert.ok(migration.includes("drop function if exists public.hybrid_search(text,text,halfvec,text[],int,text[]);"));
assert.ok(migration.includes("alter table public.pages drop column if exists search;"));
assert.ok(migration.includes("array['teaching','reference','formula']"));
assert.ok(migration.includes("public.fts_websearch_query('english'::regconfig, keywords)"));
assert.ok(migration.includes("public.fts_websearch_query('simple'::regconfig, keywords)"));
const parsePurposes = (clause: string) => [...clause.matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
const deletedPurposes = migration.match(/p\.purpose not in \(([^)]+)\)/)?.[1];
const chunkedPurposes = migration.match(/p\.purpose in \(([^)]+)\)/)?.[1];
assert.deepEqual(parsePurposes(deletedPurposes ?? ""), [...CHUNKABLE_PURPOSES], "migration should delete only non-chunkable purposes");
assert.deepEqual(parsePurposes(chunkedPurposes ?? ""), [...CHUNKABLE_PURPOSES], "replace_corpus should chunk all searchable purposes");

// 8. NFKC migration static checks: public.pharmacy_search_text, fts_websearch_query, and pages.search rebuild.
const nfkcMigration = readFileSync(
  new URL("../supabase/migrations/202612180012_nfkc_fts_normalization.sql", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
assert.ok(nfkcMigration.includes("create or replace function public.pharmacy_search_text(input text)"));
assert.ok(nfkcMigration.includes("replace(normalize(input, NFKC), '⁄', '/')"));
assert.ok(nfkcMigration.includes("public.pharmacy_search_text(coalesce(keywords, ''))"));
assert.ok(nfkcMigration.includes("create extension if not exists btree_gin with schema extensions;"));
assert.ok(nfkcMigration.includes("drop index if exists public.pages_search;"));
assert.ok(nfkcMigration.includes("drop index if exists public.pages_course_purpose_search_gin;"));
assert.ok(nfkcMigration.includes("alter table public.pages drop column if exists search;"));
assert.ok(nfkcMigration.includes("alter table public.pages alter column search set storage main;"));
assert.ok(nfkcMigration.includes("create index if not exists pages_search on public.pages using gin(search);"));
assert.ok(
  nfkcMigration.includes(
    "create index if not exists pages_course_purpose_search_gin\n  on public.pages using gin (course, purpose, search);",
  ),
);
assert.ok(
  !/^\s*(?:create|drop)\s+index\s+concurrently\b/im.test(nfkcMigration),
  "NFKC migration must stay transaction-safe (no concurrent index builds)",
);
assert.ok(nfkcMigration.includes("revoke all on function public.pharmacy_search_text(text) from public,anon,authenticated;"));
assert.ok(nfkcMigration.includes("revoke all on function public.fts_websearch_query(regconfig,text) from public,anon,authenticated;"));
assert.ok(nfkcMigration.includes("grant execute on function public.pharmacy_search_text(text) to service_role;"));
assert.ok(nfkcMigration.includes("grant execute on function public.fts_websearch_query(regconfig,text) to service_role;"));

// 9. NFKC tokenization parity for subscripts, superscripts, micro signs, and half-life variants.
assert.deepEqual(ftsTerms("LTB₄ IP₃ 5-HT₃ Ca²⁺ K⁺-ATPase 10-20µg/mL (>15µg/mL) t½ t₁/₂ t1⁄2"), [
  "ltb4",
  "ip3",
  "5-ht3",
  "ca2",
  "atpase",
  "10-20μg",
  "ml",
  "15μg",
  "t1/2",
]);
assert.equal(
  fullTextQuery("LTB₄ IP₃ 5-HT₃ Ca²⁺ Na⁺ K⁺-ATPase m² 10-20µg/mL 13,600/µL (>15µg/mL) t½ t₁/₂ t1⁄2"),
  '"ltb4" OR "ip3" OR "5-ht3" OR "ca2" OR "na" OR "atpase" OR "m2" OR "10-20μg" OR "ml" OR "13" OR "600" OR "μl" OR "15μg" OR "t1/2"',
);

// 10. Chat FTS migration & SQL static checks: stored search columns, composite
// btree_gin indexes, direct base-table queries, and study_batch SQL guard compatibility.
const chatFtsMigration = readFileSync(
  new URL("../supabase/migrations/202612180015_chat_fts_indexes.sql", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
assert.ok(chatFtsMigration.includes("create extension if not exists btree_gin with schema extensions;"));
assert.ok(chatFtsMigration.includes("alter table study.chat_messages"));
assert.ok(chatFtsMigration.includes("to_tsvector('english', public.pharmacy_search_text(text))"));
assert.ok(chatFtsMigration.includes("to_tsvector('simple', public.pharmacy_search_text(text))"));
assert.ok(chatFtsMigration.includes("alter table study.chat_messages alter column search set storage main;"));
assert.ok(chatFtsMigration.includes("alter table study.chat_attachment_chunks"));
assert.ok(chatFtsMigration.includes("to_tsvector('english', public.pharmacy_search_text(content))"));
assert.ok(chatFtsMigration.includes("to_tsvector('simple', public.pharmacy_search_text(content))"));
assert.ok(chatFtsMigration.includes("alter table study.chat_attachment_chunks alter column search set storage main;"));
assert.ok(
  chatFtsMigration.includes("create index if not exists chat_messages_thread_search_gin\n  on study.chat_messages using gin (thread_id, search);"),
);
assert.ok(
  chatFtsMigration.includes(
    "create index if not exists chat_attachment_chunks_attachment_search_gin\n  on study.chat_attachment_chunks using gin (attachment_id, search);",
  ),
);
assert.ok(
  !/^\s*(?:create|drop)\s+index\s+concurrently\b/im.test(chatFtsMigration),
  "chat FTS migration must stay transaction-safe (no concurrent index builds)",
);

for (const relative of ["../lib/chat/store.ts", "../lib/chat/retrieval.ts"]) {
  const source = readFileSync(new URL(relative, import.meta.url), "utf8");
  const ftsLines = source.split("\n").filter((line) => line.includes("websearch_to_tsquery"));
  assert.ok(ftsLines.length > 0, `${relative} should contain FTS queries`);
  assert.match(source, /\bchat_[a-z_]+\b/, `${relative} should query private chat tables`);
  assert.ok(
    !source.includes("translate(replace("),
    `${relative} should not use inline translate(replace(...))`,
  );
  assert.ok(
    !source.includes("chat_search"),
    `${relative} should query chat_messages / chat_attachment_chunks directly instead of chat_search`,
  );
  for (const line of ftsLines) {
    assert.ok(
      /\bsearch\s+@@\s+\(websearch_to_tsquery\('english',\s*\?\)\s*\|\|\s*websearch_to_tsquery\('simple',\s*\?\)\)/.test(line),
      `${relative} FTS query must combine english and simple websearch_to_tsquery with || against stored search column`,
    );
    assert.ok(
      !/\bsearch\s+@@\s+websearch_to_tsquery\([^)]+\)\s+OR\s+[\w.]*search\s+@@/i.test(line),
      `${relative} FTS query must not split english/simple @@ checks with OR`,
    );
    assert.ok(
      !line.includes("to_tsvector("),
      `${relative} FTS query must use stored search column instead of runtime to_tsvector(...)`,
    );
    assert.ok(!/(;|--|\/\*)/.test(line), `${relative} FTS query must not contain SQL guard delimiters`);
  }
}
const storeSource = readFileSync(new URL("../lib/chat/store.ts", import.meta.url), "utf8");
assert.ok(
  storeSource.includes("EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id = chat_threads.id AND m.search @@ (websearch_to_tsquery('english',?) || websearch_to_tsquery('simple',?)))"),
  "listThreads must use correlated EXISTS scoped to chat_threads.id with combined || tsquery",
);

// 11. PGlite end-to-end verification of NFKC normalization across pages.search,
// public.fts_websearch_query, and chat_search queries executed via public.study_batch.
const { PGlite } = await import("@electric-sql/pglite");
const { btree_gin: btreeGin } = await import("@electric-sql/pglite/contrib/btree_gin");
const studySchemaMigration = readFileSync(
  new URL("../supabase/migrations/202612180002_study.sql", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const studyBatchMigration = readFileSync(
  new URL("../supabase/migrations/202612180007_ai_admission_and_study_batch.sql", import.meta.url),
  "utf8",
).replaceAll("\r\n", "\n");
const pg = new PGlite({ extensions: { btree_gin: btreeGin } });
try {
  await pg.exec(`
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
    end $$;
    create schema if not exists extensions;
    create extension if not exists btree_gin with schema extensions;
    create table public.pages(
      course text not null,
      document_id text not null,
      page int not null,
      purpose text not null,
      body text not null,
      search tsvector generated always as (to_tsvector('simple', body)) stored,
      primary key(course, document_id, page)
    );
    create index pages_search on public.pages using gin(search);
    -- Simulate PR 219's composite GIN existing before the NFKC rebuild.
    create index pages_course_purpose_search_gin on public.pages using gin (course, purpose, search);
  `);
  await pg.exec(studySchemaMigration);

  // Seed pages BEFORE applying the NFKC migration to confirm column rebuild backfills existing rows.
  const nfkcPages: {
    doc: string;
    page: number;
    body: string;
    rawQuery: string;
    nfkcQuery: string;
    chatMatch: string;
  }[] = [
    { doc: "pda", page: 1, body: "Leukotriene LTB₄ mediates neutrophil chemotaxis.", rawQuery: "LTB₄", nfkcQuery: "LTB4", chatMatch: fullTextQuery("LTB₄") },
    { doc: "pda", page: 2, body: "Phospholipase C generates IP₃ to release intracellular calcium.", rawQuery: "IP₃", nfkcQuery: "IP3", chatMatch: fullTextQuery("IP₃") },
    { doc: "pda", page: 3, body: "Ondansetron antagonizes the 5-HT₃ receptor.", rawQuery: "5-HT₃", nfkcQuery: "5-HT3", chatMatch: fullTextQuery("5-HT₃") },
    { doc: "pda", page: 4, body: "Voltage-gated Ca²⁺ influx triggers exocytosis.", rawQuery: "Ca²⁺", nfkcQuery: "Ca2+", chatMatch: fullTextQuery("Ca²⁺") },
    { doc: "pda", page: 5, body: "Lidocaine blocks voltage-gated Na⁺ channels.", rawQuery: "Na⁺", nfkcQuery: "Na+", chatMatch: fullTextQuery("Na⁺") },
    { doc: "pda", page: 6, body: "Digoxin inhibits the myocardial Na⁺/K⁺-ATPase pump.", rawQuery: "Na⁺/K⁺-ATPase", nfkcQuery: "Na+/K+-ATPase", chatMatch: fullTextQuery("K⁺-ATPase") },
    { doc: "pp3", page: 7, body: "Body surface area is measured in m² for chemotherapy dosing.", rawQuery: "m²", nfkcQuery: "m2", chatMatch: fullTextQuery("m²") },
    { doc: "pk", page: 8, body: "Therapeutic phenytoin concentration is 10-20µg/mL in plasma.", rawQuery: "10-20µg/mL", nfkcQuery: "10-20μg/mL", chatMatch: fullTextQuery("10-20µg/mL") },
    { doc: "pk", page: 9, body: "Baseline WBC count was 13,600/µL prior to therapy.", rawQuery: "13,600/µL", nfkcQuery: "13,600/μL", chatMatch: fullTextQuery("13,600/µL") },
    { doc: "pk", page: 10, body: "Toxicity risk rises at trough (>15µg/mL) for vancomycin.", rawQuery: "(>15µg/mL)", nfkcQuery: "15μg/mL", chatMatch: '"15μg/ml"' },
    { doc: "pk", page: 11, body: "Elimination half-life t½ equals 0.693 / ke.", rawQuery: "t½", nfkcQuery: "t1/2", chatMatch: fullTextQuery("t½") },
    { doc: "pk", page: 12, body: "Steady state is reached after 4 to 5 t₁/₂ intervals.", rawQuery: "t₁/₂", nfkcQuery: "t1/2", chatMatch: fullTextQuery("t₁/₂") },
    { doc: "pk", page: 13, body: "Fraction-slash variant t1⁄2 also normalizes cleanly.", rawQuery: "t1⁄2", nfkcQuery: "t1/2", chatMatch: fullTextQuery("t1⁄2") },
  ];

  for (const row of nfkcPages) {
    await pg.query(
      "insert into public.pages(course, document_id, page, purpose, body) values ('test', $1, $2, 'teaching', $3)",
      [row.doc, row.page, row.body],
    );
  }

  // Apply NFKC migration twice to verify idempotency and backfill.
  await pg.exec(nfkcMigration);
  await pg.exec(nfkcMigration);
  await pg.exec(studyBatchMigration);

  // Both plain and PR 219 composite GIN indexes must survive/recreate, and
  // pages.search must retain PR 219's MAIN storage.
  const pageIndexes = await pg.query<{ indexname: string; indexdef: string }>(
    `select indexname, indexdef
     from pg_indexes
     where schemaname = 'public' and tablename = 'pages'
     order by indexname`,
  );
  const pageIndexNames = pageIndexes.rows.map((row) => row.indexname);
  assert.ok(pageIndexNames.includes("pages_search"), "plain pages_search GIN must be recreated");
  assert.ok(
    pageIndexNames.includes("pages_course_purpose_search_gin"),
    "PR 219 pages_course_purpose_search_gin composite GIN must be recreated",
  );
  const compositeIndex = pageIndexes.rows.find((row) => row.indexname === "pages_course_purpose_search_gin");
  assert.equal(
    compositeIndex?.indexdef,
    "CREATE INDEX pages_course_purpose_search_gin ON public.pages USING gin (course, purpose, search)",
    "composite GIN must keep PR 219's exact name, column order, and no predicate",
  );
  const storage = await pg.query<{ attstorage: string }>(
    `select attstorage from pg_attribute
     where attrelid = 'public.pages'::regclass and attname = 'search'`,
  );
  assert.equal(storage.rows[0].attstorage, "m", "pages.search storage must remain MAIN ('m')");

  // Direct pharmacy_search_text normalization checks.
  const normCases: [string, string][] = [
    ["LTB₄", "LTB4"],
    ["IP₃", "IP3"],
    ["5-HT₃", "5-HT3"],
    ["Ca²⁺", "Ca2+"],
    ["Na⁺", "Na+"],
    ["K⁺-ATPase", "K+-ATPase"],
    ["m²", "m2"],
    ["10-20µg/mL", "10-20μg/mL"],
    ["13,600/µL", "13,600/μL"],
    ["(>15µg/mL)", "(>15μg/mL)"],
    ["t½", "t1/2"],
    ["t₁/₂", "t1/2"],
    ["t1⁄2", "t1/2"],
  ];
  for (const [raw, expected] of normCases) {
    const res = await pg.query<{ out: string }>("select public.pharmacy_search_text($1) as out", [raw]);
    assert.equal(res.rows[0].out, expected, `pharmacy_search_text(${raw}) should equal ${expected}`);
  }

  // Backfilled pages.search must match raw Unicode, NFKC-normalized, and JS FTS queries via fts_websearch_query.
  for (const row of nfkcPages) {
    for (const keywords of [row.rawQuery, row.nfkcQuery, row.chatMatch]) {
      const matched = await pg.query<{ page: number }>(
        `select p.page
         from public.pages p,
           lateral (
             select public.fts_websearch_query('english'::regconfig, $1)
               || public.fts_websearch_query('simple'::regconfig, $1) as q
           ) tq
         where p.course = 'test' and p.page = $2 and p.search @@ tq.q`,
        [keywords, row.page],
      );
      assert.equal(
        matched.rows.length,
        1,
        `pages.search should match page ${row.page} (${row.body}) for keywords=${keywords}`,
      );
    }
  }

  // Verify direct chat FTS queries (listThreads, chunksAtStatement, historyLexicalIdx) through public.study_batch.
  // Seed chat rows BEFORE applying chatFtsMigration to confirm stored tsvector backfill and idempotency.
  await pg.exec(`
    insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values
      ('t1', 'u1', 'Pharmacology notes', 1, 1),
      ('t2', 'u2', 'Other student notes', 2, 2);
    insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values
      ('a1', 't1', 'u1', 'notes.pdf', 'application/pdf', 100, 'k1', 'ready', 1),
      ('a2', 't2', 'u2', 'other.pdf', 'application/pdf', 100, 'k2', 'ready', 2);
  `);
  for (const row of nfkcPages) {
    await pg.query(
      "insert into study.chat_messages(id, thread_id, role, created_at, text) values ($1, 't1', 'assistant', $2, $3)",
      [`m-${row.page}`, row.page, row.body],
    );
    await pg.query(
      "insert into study.chat_attachment_chunks(id, attachment_id, ordinal, content, locator) values ($1, 'a1', $2, $3, '{}')",
      [`c-${row.page}`, row.page, row.body],
    );
  }
  await pg.query(
    "insert into study.chat_messages(id, thread_id, role, created_at, text) values ('m-other', 't2', 'assistant', 99, 'Exclusive rifampin induction and t½ discussion for u2 only.')",
  );

  // Apply chat FTS migration twice to verify idempotency and backfill.
  await pg.exec(chatFtsMigration);
  await pg.exec(chatFtsMigration);

  // Verify MAIN storage and composite btree_gin indexes on chat_messages and chat_attachment_chunks.
  const chatStorage = await pg.query<{ tbl: string; attstorage: string }>(
    `select attrelid::regclass::text as tbl, attstorage
     from pg_attribute
     where attrelid in ('study.chat_messages'::regclass, 'study.chat_attachment_chunks'::regclass)
       and attname = 'search'
     order by tbl`,
  );
  assert.deepEqual(chatStorage.rows, [
    { tbl: "study.chat_attachment_chunks", attstorage: "m" },
    { tbl: "study.chat_messages", attstorage: "m" },
  ]);
  const chatIndexes = await pg.query<{ indexname: string; indexdef: string }>(
    `select indexname, indexdef
     from pg_indexes
     where schemaname = 'study'
       and indexname in ('chat_messages_thread_search_gin', 'chat_attachment_chunks_attachment_search_gin')
     order by indexname`,
  );
  assert.deepEqual(chatIndexes.rows, [
    {
      indexname: "chat_attachment_chunks_attachment_search_gin",
      indexdef: "CREATE INDEX chat_attachment_chunks_attachment_search_gin ON study.chat_attachment_chunks USING gin (attachment_id, search)",
    },
    {
      indexname: "chat_messages_thread_search_gin",
      indexdef: "CREATE INDEX chat_messages_thread_search_gin ON study.chat_messages USING gin (thread_id, search)",
    },
  ]);

  // Verify study.chat_search view remains available for backward compatibility.
  const viewCheck = await pg.query<{ n: string }>("select count(*)::text as n from study.chat_search");
  assert.equal(Number(viewCheck.rows[0].n), nfkcPages.length * 2 + 1, "study.chat_search view should remain intact");

  async function runStudyBatch(query: string, args: unknown[]) {
    const res = await pg.query<{ out: Array<{ results: Array<Record<string, unknown>> }> }>(
      "select public.study_batch($1::jsonb) as out",
      [JSON.stringify([{ query, args }])],
    );
    return res.rows[0].out[0].results;
  }

  for (const row of nfkcPages) {
    const match = row.chatMatch;
    assert.ok(match.length > 0, `chatMatch for ${row.rawQuery} should be non-empty`);

    // 1) listThreads pattern (correlated EXISTS using stored m.search)
    const threads = await runStudyBatch(
      "SELECT id FROM chat_threads WHERE owner_id=($1->>0) AND (title ILIKE ($1->>1) ESCAPE '\\' OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id = chat_threads.id AND m.search @@ (websearch_to_tsquery('english',($1->>2)) || websearch_to_tsquery('simple',($1->>3))))) ORDER BY pinned DESC,updated_at DESC LIMIT 200",
      ["u1", "%nomatch%", match, match],
    );
    assert.deepEqual(
      threads.map((r) => r.id),
      ["t1"],
      `listThreads via study_batch should match only u1's thread for ${row.rawQuery}`,
    );

    // 2) chunksAtStatement pattern (direct join using stored c.search)
    const chunks = await runStudyBatch(
      "SELECT c.id FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE c.search @@ (websearch_to_tsquery('english',($1->>0)) || websearch_to_tsquery('simple',($1->>1))) AND a.thread_id=($1->>2) AND a.user_id=($1->>3) AND c.attachment_id IN (($1->>4)) ORDER BY c.id LIMIT 36",
      [match, match, "t1", "u1", "a1"],
    );
    assert.ok(
      chunks.some((r) => r.id === `c-${row.page}`),
      `chunksAtStatement via study_batch should match chunk c-${row.page} for ${row.rawQuery}`,
    );

    // 3) historyLexicalIdx pattern (direct query using stored search)
    const history = await runStudyBatch(
      "SELECT id FROM chat_messages WHERE thread_id=($1->>0) AND search @@ (websearch_to_tsquery('english',($1->>1)) || websearch_to_tsquery('simple',($1->>2))) ORDER BY id LIMIT 30",
      ["t1", match, match],
    );
    assert.ok(
      history.some((r) => r.id === `m-${row.page}`),
      `historyLexicalIdx via study_batch should match message m-${row.page} for ${row.rawQuery}`,
    );
  }

  // Stopword regression test: when websearch_to_tsquery('english', ?) returns an empty
  // tsquery, ''::tsquery || websearch_to_tsquery('simple', ?) must still match via simple.
  const stopwordMatch = fullTextQuery("the and");
  assert.equal(stopwordMatch, '"the" OR "and"');
  const stopwordCheck = await pg.query<{ en: string; combined: string }>(
    `select websearch_to_tsquery('english', $1)::text as en,
            (websearch_to_tsquery('english', $1) || websearch_to_tsquery('simple', $1))::text as combined`,
    [stopwordMatch],
  );
  assert.equal(stopwordCheck.rows[0].en, "", "english websearch_to_tsquery should be empty for English stopwords");
  assert.ok(stopwordCheck.rows[0].combined.length > 0, "combined || tsquery should remain non-empty via simple");

  const stopwordThreads = await runStudyBatch(
    "SELECT id FROM chat_threads WHERE owner_id=($1->>0) AND (title ILIKE ($1->>1) ESCAPE '\\' OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id = chat_threads.id AND m.search @@ (websearch_to_tsquery('english',($1->>2)) || websearch_to_tsquery('simple',($1->>3))))) ORDER BY pinned DESC,updated_at DESC LIMIT 200",
    ["u1", "%nomatch%", stopwordMatch, stopwordMatch],
  );
  assert.deepEqual(stopwordThreads.map((r) => r.id), ["t1"], "listThreads should still match English stopwords via simple");

  const stopwordChunks = await runStudyBatch(
    "SELECT c.id FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE c.search @@ (websearch_to_tsquery('english',($1->>0)) || websearch_to_tsquery('simple',($1->>1))) AND a.thread_id=($1->>2) AND a.user_id=($1->>3) AND c.attachment_id IN (($1->>4)) ORDER BY c.id LIMIT 36",
    [stopwordMatch, stopwordMatch, "t1", "u1", "a1"],
  );
  assert.ok(stopwordChunks.length > 0, "chunksAtStatement should still match English stopwords via simple");

  const stopwordHistory = await runStudyBatch(
    "SELECT id FROM chat_messages WHERE thread_id=($1->>0) AND search @@ (websearch_to_tsquery('english',($1->>1)) || websearch_to_tsquery('simple',($1->>2))) ORDER BY id LIMIT 30",
    ["t1", stopwordMatch, stopwordMatch],
  );
  assert.ok(stopwordHistory.length > 0, "historyLexicalIdx should still match English stopwords via simple");

  // Regression test: listThreads must scope by owner_id before scanning messages,
  // never returning or scanning another owner's messages.
  const otherOwnerMatch = fullTextQuery("rifampin");
  const u1Rifampin = await runStudyBatch(
    "SELECT id FROM chat_threads WHERE owner_id=($1->>0) AND (title ILIKE ($1->>1) ESCAPE '\\' OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id = chat_threads.id AND m.search @@ (websearch_to_tsquery('english',($1->>2)) || websearch_to_tsquery('simple',($1->>3))))) ORDER BY pinned DESC,updated_at DESC LIMIT 200",
    ["u1", "%nomatch%", otherOwnerMatch, otherOwnerMatch],
  );
  assert.equal(u1Rifampin.length, 0, "listThreads for u1 must not match u2's messages");

  const collectNodes = (node: Record<string, unknown>, acc: Array<Record<string, unknown>> = []) => {
    acc.push(node);
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) collectNodes(child as Record<string, unknown>, acc);
    }
    return acc;
  };

  const u3Explain = await pg.query<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(
    `EXPLAIN (ANALYZE, FORMAT JSON)
     SELECT id FROM study.chat_threads
     WHERE owner_id = 'u3'
       AND (title ILIKE '%nomatch%' ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM study.chat_messages m
              WHERE m.thread_id = study.chat_threads.id
                AND m.search @@ (websearch_to_tsquery('english', '"rifampin"')
                                 || websearch_to_tsquery('simple', '"rifampin"'))
            ))
     ORDER BY pinned DESC, updated_at DESC LIMIT 200`,
  );
  const planNodes = collectNodes(u3Explain.rows[0]["QUERY PLAN"][0].Plan);
  const msgScanNode = planNodes.find((n) => n["Relation Name"] === "chat_messages");
  assert.ok(msgScanNode, "EXPLAIN plan should reference study.chat_messages");
  assert.equal(
    msgScanNode["Actual Loops"],
    0,
    "listThreads for owner u3 (0 threads) must not scan any rows in chat_messages from other owners",
  );

  // Verify combined || tsqueries use a single GIN Bitmap Index Scan with no BitmapOr node.
  // Seed enough filler rows and ANALYZE so Postgres chooses the composite GIN indexes over btree+filter.
  await pg.exec(`
    insert into study.chat_messages(id, thread_id, role, created_at, text)
    select 'm-fill-' || g, 't1', 'assistant', 1000 + g,
           'filler' || g || ' ' || repeat('alpha beta gamma delta ', 25)
    from generate_series(1, 300) g;
    insert into study.chat_attachment_chunks(id, attachment_id, ordinal, content, locator)
    select 'c-fill-' || g, 'a1', 1000 + g,
           'filler' || g || ' ' || repeat('alpha beta gamma delta ', 25), '{}'
    from generate_series(1, 300) g;
    analyze study.chat_messages;
    analyze study.chat_attachment_chunks;
    set enable_seqscan = off;
  `);
  try {
    const historyExplain = await pg.query<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(
      `EXPLAIN (ANALYZE, FORMAT JSON)
       SELECT id FROM study.chat_messages
       WHERE thread_id = 't1'
         AND search @@ (websearch_to_tsquery('english', '"eliminating"')
                        || websearch_to_tsquery('simple', '"eliminating"'))
       ORDER BY id LIMIT 30`,
    );
    const historyNodes = collectNodes(historyExplain.rows[0]["QUERY PLAN"][0].Plan);
    assert.ok(
      !historyNodes.some((n) => n["Node Type"] === "BitmapOr"),
      "combined || history query must not plan a BitmapOr node",
    );
    const historyGinScans = historyNodes.filter(
      (n) => n["Node Type"] === "Bitmap Index Scan" && n["Index Name"] === "chat_messages_thread_search_gin",
    );
    assert.equal(
      historyGinScans.length,
      1,
      "combined || history query should use chat_messages_thread_search_gin via a single Bitmap Index Scan",
    );

    const chunksExplain = await pg.query<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(
      `EXPLAIN (ANALYZE, FORMAT JSON)
       SELECT c.id, c.attachment_id, c.content, c.locator
       FROM study.chat_attachment_chunks c
       JOIN study.chat_attachments a ON a.id = c.attachment_id
       WHERE c.search @@ (websearch_to_tsquery('english', '"eliminating"')
                          || websearch_to_tsquery('simple', '"eliminating"'))
         AND a.thread_id = 't1'
         AND a.user_id = 'u1'
         AND c.attachment_id IN ('a1')
       ORDER BY c.id LIMIT 36`,
    );
    const chunksNodes = collectNodes(chunksExplain.rows[0]["QUERY PLAN"][0].Plan);
    assert.ok(
      !chunksNodes.some((n) => n["Node Type"] === "BitmapOr"),
      "combined || attachment chunks query must not plan a BitmapOr node",
    );
    const chunksGinScans = chunksNodes.filter(
      (n) =>
        n["Node Type"] === "Bitmap Index Scan" &&
        n["Index Name"] === "chat_attachment_chunks_attachment_search_gin",
    );
    assert.equal(
      chunksGinScans.length,
      1,
      "combined || attachment chunks query should use chat_attachment_chunks_attachment_search_gin via a single Bitmap Index Scan",
    );
  } finally {
    await pg.exec("reset enable_seqscan;");
  }
} finally {
  await pg.close();
}

console.log("Dual FTS, pharmacy tokenizer, NFKC normalization, and purpose filter checks passed.");
