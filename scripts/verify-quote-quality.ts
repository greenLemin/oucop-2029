import assert from "node:assert/strict";
import { overlappingPassages } from "../lib/finals/evidence";
import { normalizedQuote, quoteQualityIssue } from "../lib/finals/source-quote";

assert.equal(quoteQualityIssue(normalizedQuote("reversed acute kidney1986-transplant rejection")), "glued-metadata");
assert.equal(quoteQualityIssue(normalizedQuote("causing cytokine storm | followed by T-cell depletion")), undefined);
assert.equal(normalizedQuote("causing cytokine storm | followed by T-cell depletion"),
  "causing cytokine storm followed by T-cell depletion");
assert.equal(quoteQualityIssue("reversed acute kidney-transplant rejection."), undefined);
assert.equal(quoteQualityIssue("1986"), "fragment");

const rawTablePassage = "Half-life 𝑡½ = 0.693 / ke | Dose = 50 µg/mL | Initial concentration 𝐶0\rnext line";
const passages = overlappingPassages(rawTablePassage, 560);
assert.equal(passages.length, 1);
assert.equal(passages[0], "Half-life t1⁄2 = 0.693 / ke Dose = 50 μg/mL Initial concentration C0 next line");
assert.ok(!passages[0].includes("|"), "overlappingPassages should strip pipe column separators");
assert.equal(passages[0], passages[0].normalize("NFKC"), "overlappingPassages should apply NFKC normalization");
assert.equal(quoteQualityIssue(passages[0]), undefined);

console.log("Quote quality checks passed.");
