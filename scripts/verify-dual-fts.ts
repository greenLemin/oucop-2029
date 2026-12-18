import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { askTerms, excerpt, ftsTerms, tokens } from "../lib/finals/evidence";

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

// 2. No broad 2-letter noise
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

// Synonym expansions and leading verb stripping preserved in ftsTerms
assert.ok(ftsTerms("State the structural template of beta-lactams").includes("pharmacophore"));
assert.ok(ftsTerms("Compare biosimilars to the approved biologic").includes("reference"));
assert.ok(!ftsTerms("State vancomycin dosing").includes("state"));

// 4. Excerpt anchoring on t1/2 and t½
const longSlide = "Intro ".repeat(90) + "The elimination half-life t½ relates to Cp and V1 via t1/2 = 0.693 / ke. " + "Tail ".repeat(90);
const snippet = excerpt(longSlide, tokens("t1/2 Cp V1"), 200);
assert.ok(snippet.includes("t1⁄2") && snippet.includes("t1/2") && snippet.includes("Cp") && snippet.includes("V1"), "excerpt should anchor on t1/2, Cp, and V1");

// 5. fullTextQuery emits clean Postgres websearch_to_tsquery OR-expressions without '*'
const ftqClinical = fullTextQuery("How does t½ affect Cp, pH, GI absorption, and metabolizing?");
assert.ok(!ftqClinical.includes("*"), "fullTextQuery must not emit SQLite-style asterisks");
assert.ok(!ftqClinical.includes('"'), "fullTextQuery should emit clean unquoted tokens");
assert.ok(ftqClinical.split(" OR ").includes("t1/2"), "fullTextQuery should normalize t½ to t1/2");
assert.ok(ftqClinical.split(" OR ").includes("cp"));
assert.ok(ftqClinical.split(" OR ").includes("ph"));
assert.ok(ftqClinical.split(" OR ").includes("gi"));
assert.ok(ftqClinical.split(" OR ").includes("metabolizing"));

// fullTextQuery with ftsTerms output
const ftqFromFtsTerms = fullTextQuery(ftsTerms("How is vancomycin eliminated with t1/2 and V1?").join(" "));
assert.equal(ftqFromFtsTerms, "vancomycin OR eliminated OR t1/2 OR v1");
assert.ok(!ftqFromFtsTerms.includes("*"));

// Edge cases: empty, 1-char, uppercase OR, deduplication, 18-term cap
assert.equal(fullTextQuery(""), "");
assert.equal(fullTextQuery("a b c"), "");
assert.equal(fullTextQuery("OR"), "or");
assert.equal(fullTextQuery("t1/2 t½ T1/2"), "t1/2");
assert.equal(
  fullTextQuery(Array.from({ length: 25 }, (_, i) => `drug${i + 1}`).join(" ")).split(" OR ").length,
  18,
);

console.log("Dual FTS and pharmacy tokenizer unit checks passed.");
