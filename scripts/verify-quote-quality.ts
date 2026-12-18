import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { excerpt, overlappingPassages } from "../lib/finals/evidence";
import { normalizedQuote, quoteMatchesSource, quoteQualityIssue } from "../lib/finals/source-quote";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export const env = {};", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { validateTutorCitations } = await import("../lib/finals/tutor-output");
const { verifyQuiz } = await import("../lib/chat/quiz-check");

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

// Pipe separators
const pipeSource = "Drug | Mechanism | Adverse Effect\nVancomycin | Inhibits cell wall synthesis | Nephrotoxicity";
assert.equal(quoteMatchesSource(pipeSource, "Vancomycin Inhibits cell wall synthesis Nephrotoxicity"), true);
assert.equal(quoteMatchesSource(pipeSource, "Vancomycin | Inhibits cell wall synthesis"), true);
assert.equal(quoteQualityIssue("Vancomycin | Inhibits cell wall synthesis"), "column-separator");
assert.equal(excerpt(pipeSource, []), overlappingPassages(pipeSource)[0]);
assert.ok(!overlappingPassages(pipeSource)[0].includes("|"));

// NFKC symbols (fractions, micro sign, math italics)
const nfkcSource = "Administer 10 µL of ½-strength solution when 𝐶max exceeds threshold.";
assert.equal(quoteMatchesSource(nfkcSource, "Administer 10 μL of 1⁄2-strength solution when Cmax exceeds threshold."), true);
assert.equal(quoteMatchesSource(nfkcSource, "10 µL of ½-strength"), true);
assert.equal(overlappingPassages(nfkcSource)[0], excerpt(nfkcSource, []));

// Hyphen-newline wraps (raw source and already-compacted excerpts)
const rawWrapped = "Review vancomycin-mechanism-of-\naction and give as a 1-\nhour infusion for vitamin-\nK-dependent factors.";
assert.equal(quoteMatchesSource(rawWrapped, "vancomycin-mechanism-ofaction"), true);
assert.equal(quoteMatchesSource(rawWrapped, "vancomycin-mechanism-of-action"), true);
assert.equal(quoteMatchesSource(rawWrapped, "give as a 1-hour infusion"), true);
assert.equal(quoteMatchesSource(rawWrapped, "give as a 1- hour infusion"), true);
assert.equal(quoteMatchesSource(rawWrapped, "vitamin-K-dependent factors"), true);

const compactedWrapped = excerpt(rawWrapped, []);
assert.ok(compactedWrapped.includes("1- hour"));
assert.equal(quoteMatchesSource(compactedWrapped, "give as a 1-hour infusion"), true);
assert.equal(quoteMatchesSource(compactedWrapped, "vancomycin-mechanism-ofaction"), true);
assert.equal(quoteMatchesSource(compactedWrapped, "vitamin-K-dependent factors"), true);

// Case sensitivity
assert.equal(quoteMatchesSource(pipeSource, "vancomycin inhibits cell wall synthesis"), false);
assert.equal(quoteMatchesSource(pipeSource, "vancomycin inhibits cell wall synthesis", { caseInsensitive: true }), true);

// Negative and boundary cases
assert.equal(quoteMatchesSource(rawWrapped, ""), false);
assert.equal(quoteMatchesSource(rawWrapped, "   |   "), false);
assert.equal(quoteMatchesSource(rawWrapped, "give as a 2-hour infusion"), false);
assert.equal(quoteMatchesSource(pipeSource, "Vancomycin activates cell wall synthesis"), false);
assert.equal(quoteMatchesSource("Phase I - clinical trials evaluate safety.", "Phase I clinical trials"), false);
assert.equal(quoteMatchesSource("Phase I - clinical trials evaluate safety.", "Phase I -clinical trials"), false);

// Tutor citation validation with NFKC, pipes, and hyphen-newline wraps
const tutorEvidence = new Map([
  ["S1", {
    id: "S1",
    text: overlappingPassages("Dose | 10 µL | Give as a 1-\nhour infusion of ½-strength solution.")[0],
    source: { documentId: "doc-1", page: 1, label: "Lecture 1 · p. 1" },
  }],
]);
const validated = validateTutorCitations(
  [{ id: "S1", quote: "10 μL Give as a 1-hour infusion of 1⁄2-strength" }],
  "Use a 1-hour infusion [S1].",
  tutorEvidence,
);
assert.equal(validated.length, 1);
assert.throws(
  () => validateTutorCitations(
    [{ id: "S1", quote: "Give as a 2-hour infusion of full-strength" }],
    "Use a 2-hour infusion [S1].",
    tutorEvidence,
  ),
  /invalid_output|quote_mismatch/,
);

// Chat quiz verification with case-insensitive matching across pipes and hyphen-newline wraps
const quizEvidence = [{
  id: "S1",
  href: "/finals/pharmacokinetics",
  label: "PK · p. 4",
  text: "Vancomycin | Administer as a 1-\nhour infusion to reduce infusion reactions.",
}];
const quizQuestions = [{
  prompt: "How should vancomycin be infused?",
  choices: ["Over 1 hour", "As an IV push", "Intramuscularly", "Subcutaneously"],
  answer: 0,
  rationale: "Give as a 1-hour infusion.",
}];
const verifiedQuiz = await verifyQuiz(
  quizQuestions,
  quizEvidence,
  async () => JSON.stringify({
    checks: [{
      index: 0,
      answer: 0,
      unambiguous: true,
      source: "S1",
      quote: "vancomycin administer as a 1-hour infusion",
    }],
  }),
);
assert.equal(verifiedQuiz.length, 1);
assert.equal(verifiedQuiz[0].source?.id, "S1");

await assert.rejects(
  verifyQuiz(
    quizQuestions,
    quizEvidence,
    async () => JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        source: "S1",
        quote: "vancomycin administer as a 4-hour infusion",
      }],
    }),
  ),
  (error: unknown) => error instanceof Error && "status" in error && (error as { status: number }).status === 422,
);

console.log("Quote quality checks passed.");
