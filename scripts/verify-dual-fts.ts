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
    if (specifier === "cloudflare:workers")
      return {
        url: "data:text/javascript,export const env = {};",
        shortCircuit: true,
      };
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
  assert.deepEqual(
    tokens(input),
    [expected],
    `tokens(${input}) should include ${expected}`,
  );
  assert.deepEqual(
    askTerms(input),
    [expected],
    `askTerms(${input}) should include ${expected}`,
  );
  assert.deepEqual(
    ftsTerms(input),
    [expected],
    `ftsTerms(${input}) should include ${expected}`,
  );
}

// Existing allowlisted short terms still work
for (const existing of [
  "cl",
  "er",
  "h1",
  "h2",
  "im",
  "ir",
  "iv",
  "ka",
  "ke",
  "km",
  "pk",
  "pd",
  "po",
  "sc",
  "vd",
  "xr",
]) {
  assert.deepEqual(tokens(existing.toUpperCase()), [existing]);
  assert.deepEqual(ftsTerms(existing.toUpperCase()), [existing]);
}

// 2. No broad 2-letter noise from in-memory scoring tokenizer
for (const noise of [
  "in",
  "of",
  "to",
  "is",
  "at",
  "by",
  "on",
  "up",
  "no",
  "an",
  "as",
  "be",
  "do",
  "go",
  "if",
  "it",
  "my",
  "or",
  "so",
  "we",
]) {
  assert.deepEqual(tokens(noise), [], `tokens(${noise}) should be empty`);
  assert.deepEqual(askTerms(noise), [], `askTerms(${noise}) should be empty`);
  assert.deepEqual(ftsTerms(noise), [], `ftsTerms(${noise}) should be empty`);
}

// 3. Unstemmed ftsTerms vs stemmed askTerms on inflected pharmacy words
const inflectedQuery =
  "eliminating dosed metabolizing ionized pharmacokinetics";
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
assert.deepEqual(ftsTerms("beta-lactams t½ t₁/₂ T1/2"), [
  "beta-lactams",
  "t1/2",
]);
assert.deepEqual(tokens("beta-lactams"), ["beta-lactam"]);
assert.deepEqual(ftsTerms("β-lactams Gram-negative"), [
  "β-lactams",
  "gram-negative",
]);

// Synonym expansions and leading verb stripping preserved in ftsTerms
assert.ok(
  ftsTerms("State the structural template of beta-lactams").includes(
    "pharmacophore",
  ),
);
assert.ok(
  ftsTerms("Compare biosimilars to the approved biologic").includes(
    "reference",
  ),
);
assert.ok(!ftsTerms("State vancomycin dosing").includes("state"));

// 4. Excerpt anchoring on t1/2 and t½
const longSlide =
  "Intro ".repeat(90) +
  "The elimination half-life t½ relates to Cp and V1 via t1/2 = 0.693 / ke. " +
  "Tail ".repeat(90);
const snippet = excerpt(longSlide, tokens("t1/2 Cp V1"), 200);
assert.ok(
  snippet.includes("t1⁄2") &&
    snippet.includes("t1/2") &&
    snippet.includes("Cp") &&
    snippet.includes("V1"),
  "excerpt should anchor on t1/2, Cp, and V1",
);

// 5. fullTextQuery emits safely quoted Postgres websearch_to_tsquery OR-expressions
const ftqClinical = fullTextQuery(
  "How does t½ affect Cp, pH, GI absorption, and metabolizing?",
);
assert.ok(
  !ftqClinical.includes("*"),
  "fullTextQuery must not emit SQLite-style asterisks",
);
const ftqClinicalParts = ftqClinical.split(" OR ");
assert.ok(ftqClinicalParts.length > 0);
assert.ok(
  ftqClinicalParts.every((part) => /^"[^"]+"$/.test(part)),
  "every fullTextQuery lexeme must be double-quoted for websearch_to_tsquery",
);
assert.ok(
  ftqClinicalParts.includes('"t1/2"'),
  "fullTextQuery should normalize t½ to t1/2",
);
assert.ok(ftqClinicalParts.includes('"cp"'));
assert.ok(ftqClinicalParts.includes('"ph"'));
assert.ok(ftqClinicalParts.includes('"gi"'));
assert.ok(ftqClinicalParts.includes('"metabolizing"'));

// Hyphenated, slashed, Unicode, and operator-like terms stay quoted.
assert.equal(
  fullTextQuery("beta-lactams t½ Gram-negative 2-4 mg/kg β-lactam"),
  '"beta-lactams" OR "t1/2" OR "gram-negative" OR "2-4" OR "mg" OR "kg" OR "β-lactam"',
);
assert.equal(ftsQuery(ftsTerms("beta-lactams t½")), '"beta-lactams" OR "t1/2"');
assert.equal(ftsQuery([]), "");
assert.equal(quoteFtsLexeme('foo"bar\\baz'), '"foobarbaz"');

// Quoting prevents embedded quotes, backslashes, dashes, and OR from changing syntax.
const ftqOperators = fullTextQuery('beta-lactams "quoted" -- -neg OR');
assert.equal(ftqOperators, '"beta-lactams" OR "quoted" OR "neg" OR "or"');
assert.ok(
  ftqOperators.split(" OR ").every((part) => /^"[^"]+"$/.test(part)),
  "operator-like input must still be emitted as quoted lexemes only",
);

// fullTextQuery with ftsTerms output
const ftqFromFtsTerms = fullTextQuery(
  ftsTerms("How is vancomycin eliminated with t1/2 and V1?").join(" "),
);
assert.equal(ftqFromFtsTerms, '"vancomycin" OR "eliminated" OR "t1/2" OR "v1"');
assert.ok(!ftqFromFtsTerms.includes("*"));

// Edge cases: empty, 1-char, uppercase OR, deduplication, 18-term cap
assert.equal(fullTextQuery(""), "");
assert.equal(fullTextQuery("a b c"), "");
assert.equal(fullTextQuery("OR"), '"or"');
assert.equal(fullTextQuery("t1/2 t½ T1/2"), '"t1/2"');
const capped = fullTextQuery(
  Array.from({ length: 25 }, (_, i) => `drug${i + 1}`).join(" "),
).split(" OR ");
assert.equal(capped.length, 18);
assert.ok(capped.every((part) => /^"[^"]+"$/.test(part)));

// 6. Purpose policy: default hybrid_search excludes key/practice noise, while
// chunks are retained for explicitly selected exam/key documents.
assert.deepEqual(
  [...DEFAULT_SEARCH_PURPOSES],
  ["teaching", "reference", "formula"],
);
assert.deepEqual([...FULL_SELECTED_SEARCH_PURPOSES], [...CHUNKABLE_PURPOSES]);
assert.deepEqual(
  [...HINT_SELECTED_SEARCH_PURPOSES],
  [...CHUNKABLE_PURPOSES.filter((purpose) => purpose !== "key")],
);
assert.ok(!(CHUNKABLE_PURPOSES as readonly string[]).includes("noncontent"));
assert.equal(selectedSearchPurposes(["slide"], false), undefined);
assert.equal(selectedSearchPurposes(["scope-guide"], true), undefined);
assert.equal(selectedSearchPurposes([undefined], false), undefined);
assert.deepEqual(selectedSearchPurposes(["exam"], false), [
  ...FULL_SELECTED_SEARCH_PURPOSES,
]);
assert.deepEqual(selectedSearchPurposes(["exam-key"], false), [
  ...FULL_SELECTED_SEARCH_PURPOSES,
]);
assert.deepEqual(selectedSearchPurposes(["assignment-key"], false), [
  ...FULL_SELECTED_SEARCH_PURPOSES,
]);
assert.deepEqual(selectedSearchPurposes(["exam-key"], true), [
  ...HINT_SELECTED_SEARCH_PURPOSES,
]);

// 7. Migration static checks: safe quoting, idempotent signatures/column, policy.
const migration = readFileSync(
  new URL(
    "../supabase/migrations/202612180006_dual_fts_purpose_filter.sql",
    import.meta.url,
  ),
  "utf8",
);
assert.ok(
  migration.includes(
    "create or replace function public.pharmacy_search_text(input text)",
  ),
);
assert.ok(
  migration.includes(
    "create or replace function public.fts_websearch_query(cfg regconfig, keywords text)",
  ),
);
assert.ok(
  migration.includes(
    "string_agg('\"' || cleaned || '\"', ' OR ' order by ord)",
  ),
);
assert.ok(
  migration.includes(
    "drop function if exists public.hybrid_search(text,text,halfvec,text[],int);",
  ),
);
assert.ok(
  migration.includes(
    "drop function if exists public.hybrid_search(text,text,halfvec,text[],int,text[]);",
  ),
);
assert.ok(
  migration.includes("alter table public.pages drop column if exists search;"),
);
assert.ok(migration.includes("array['teaching','reference','formula']"));
assert.ok(
  migration.includes(
    "public.fts_websearch_query('english'::regconfig, keywords)",
  ),
);
assert.ok(
  migration.includes(
    "public.fts_websearch_query('simple'::regconfig, keywords)",
  ),
);
const parsePurposes = (clause: string) =>
  [...clause.matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
const deletedPurposes = migration.match(/p\.purpose not in \(([^)]+)\)/)?.[1];
const chunkedPurposes = migration.match(/p\.purpose in \(([^)]+)\)/)?.[1];
assert.deepEqual(
  parsePurposes(deletedPurposes ?? ""),
  [...CHUNKABLE_PURPOSES],
  "migration should delete only non-chunkable purposes",
);
assert.deepEqual(
  parsePurposes(chunkedPurposes ?? ""),
  [...CHUNKABLE_PURPOSES],
  "replace_corpus should chunk all searchable purposes",
);

// 8. Chat SQL stays compatible with the study_batch SQL guard: FTS clauses
// have no statement delimiters/comments and reference private chat_* views.
for (const relative of ["../lib/chat/store.ts", "../lib/chat/retrieval.ts"]) {
  const source = readFileSync(new URL(relative, import.meta.url), "utf8");
  const ftsLines = source
    .split("\n")
    .filter((line) => line.includes("websearch_to_tsquery"));
  assert.ok(ftsLines.length > 0, `${relative} should contain FTS queries`);
  assert.match(
    source,
    /\bchat_[a-z_]+\b/,
    `${relative} should query private chat tables`,
  );
  for (const line of ftsLines) {
    assert.ok(
      !/(;|--|\/\*)/.test(line),
      `${relative} FTS query must not contain SQL guard delimiters`,
    );
  }
}

console.log("Dual FTS, pharmacy tokenizer, and purpose filter checks passed.");
