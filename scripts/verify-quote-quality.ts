import assert from "node:assert/strict";
import { register } from "node:module";
import { excerpt, overlappingPassages } from "../lib/finals/evidence";
import { normalizedQuote, quoteMatchesSource, quoteQualityIssue } from "../lib/finals/source-quote";

register("./verify-quote-quality-hooks.mjs", import.meta.url);

const mockGlobal = globalThis as Record<string, unknown> & {
  __mockEnv?: Record<string, string | undefined>;
  __mockCorrections?: { course: string; id: string; question_id: string; revision: string }[];
  __mockAdmission?: { admitted: boolean; scope?: string; kind?: string };
  __mockDocuments?: { id: string; sha256: string; pages: number }[];
  __mockManifest?: string;
  __mockRevision?: string;
};
mockGlobal.__mockCorrections = [];

const { validateTutorCitations } = await import("../lib/finals/tutor-output");
const { verifyQuiz } = await import("../lib/chat/quiz-check");

assert.equal(quoteQualityIssue(normalizedQuote("reversed acute kidney1986-transplant rejection")), "glued-metadata");
assert.equal(quoteQualityIssue(normalizedQuote("causing cytokine storm | followed by T-cell depletion")), undefined);
assert.equal(normalizedQuote("causing cytokine storm | followed by T-cell depletion"),
  "causing cytokine storm followed by T-cell depletion");
assert.equal(quoteQualityIssue("reversed acute kidney-transplant rejection."), undefined);
assert.equal(quoteQualityIssue("1986"), "fragment");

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

// Per-boundary numeric ranges and suspended hyphens (raw and compacted)
const numericRangeRaw = "Most patients (>90%) with Ctrough of 15-\n20mg/L will have AUC >400mg*hr/L.";
const numericRangeCompacted = excerpt(numericRangeRaw, []);
assert.equal(quoteMatchesSource(numericRangeRaw, "Ctrough of 1520mg/L"), false);
assert.equal(quoteMatchesSource(numericRangeRaw, "Ctrough of 15-20mg/L"), true);
assert.equal(quoteMatchesSource(numericRangeCompacted, "Ctrough of 1520mg/L"), false);
assert.equal(quoteMatchesSource(numericRangeCompacted, "Ctrough of 15-20mg/L"), true);
assert.equal(quoteMatchesSource(rawWrapped, "give as a 1hour infusion"), false);
assert.equal(quoteMatchesSource(compactedWrapped, "give as a 1hour infusion"), false);

const suspendedHyphenRaw = "Evaluate middle- to late-stage disease\nand both short- and long- acting varieties.";
const suspendedHyphenCompacted = excerpt(suspendedHyphenRaw, []);
assert.equal(quoteMatchesSource(suspendedHyphenRaw, "middleto late-stage"), false);
assert.equal(quoteMatchesSource(suspendedHyphenRaw, "middle- to late-stage"), true);
assert.equal(quoteMatchesSource(suspendedHyphenCompacted, "middleto late-stage"), false);
assert.equal(quoteMatchesSource(suspendedHyphenCompacted, "middle- to late-stage"), true);
assert.equal(quoteMatchesSource(suspendedHyphenRaw, "shortand long-acting"), false);
assert.equal(quoteMatchesSource(suspendedHyphenRaw, "short- and long-acting"), true);
assert.equal(quoteMatchesSource(suspendedHyphenCompacted, "shortand long-acting"), false);
assert.equal(quoteMatchesSource(suspendedHyphenCompacted, "short- and long-acting"), true);

// Mixed soft word wraps and compound hyphens (raw and compacted)
const beersCriteriaRaw =
  "Searches targeted controlled clinical trials, obser-\nvational studies, and systematic reviews and meta-\nanalyses, with filters for human participants.";
const beersCriteriaCompacted = excerpt(beersCriteriaRaw, []);
assert.equal(
  quoteMatchesSource(
    beersCriteriaRaw,
    "controlled clinical trials, observational studies, and systematic reviews and meta-analyses",
  ),
  true,
);
assert.equal(
  quoteMatchesSource(
    beersCriteriaCompacted,
    "controlled clinical trials, observational studies, and systematic reviews and meta-analyses",
  ),
  true,
);

const beersAlternativesRaw =
  "Rather than using a benzodiazepine or a non-\nbenzodiazepine benzodiazepine receptor agonist hypnotic\n(i.e., “Z- drugs”) or a sedating agent with anticholinergic prop-\nerties (e.g., first- generation antihistamines).";
const beersAlternativesCompacted = excerpt(beersAlternativesRaw, []);
assert.equal(
  quoteMatchesSource(
    beersAlternativesRaw,
    'non-benzodiazepine benzodiazepine receptor agonist hypnotic (i.e., "Z-drugs") or a sedating agent with anticholinergic properties (e.g., first-generation antihistamines)',
  ),
  true,
);
assert.equal(
  quoteMatchesSource(
    beersAlternativesCompacted,
    'non-benzodiazepine benzodiazepine receptor agonist hypnotic (i.e., "Z-drugs") or a sedating agent with anticholinergic properties (e.g., first-generation antihistamines)',
  ),
  true,
);

// Regex metacharacters and pre-existing sentinel characters in inputs
const metacharRaw = "Target [15-\n20mg/L] (AUC >400mg*hr/L) + $1.00? obser-\nvational^2.";
assert.equal(quoteMatchesSource(metacharRaw, "Target [15-20mg/L] (AUC >400mg*hr/L) + $1.00? observational^2."), true);
assert.equal(quoteMatchesSource(metacharRaw, "Target [1520mg/L] (AUC >400mg*hr/L) + $1.00? observational^2."), false);
assert.equal(quoteMatchesSource("obser-\nvational\uE000 meta-\nanalyses", "observational meta-analyses"), true);
assert.equal(quoteMatchesSource("obser-\nvational meta-\nanalyses", "observational\uE000 meta-analyses"), true);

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

// Allowlisted 4-digit pharmacy dosages, plural decades, and uppercase course codes
assert.equal(quoteQualityIssue("Acetaminophen 1000mg every 8 hours may be used."), undefined);
assert.equal(quoteQualityIssue("Do not exceed 3000mg per day in elderly patients."), undefined);
assert.equal(quoteQualityIssue("Loading dose of 1320mg IV over 60 minutes."), undefined);
assert.equal(quoteQualityIssue("Maintenance regimen of 2086mg/day in clinical study."), undefined);
assert.equal(quoteQualityIssue("Guidelines updated in the 1990s and 1980s for dosing."), undefined);
assert.equal(quoteQualityIssue("PHAR7834 covers pharmacokinetics and pharmacodynamics."), undefined);
assert.equal(quoteQualityIssue("See PHARM7422 notes on renal clearance."), undefined);

// Genuine glued metadata still rejected (including when paired with valid clinical tokens)
assert.equal(quoteQualityIssue("Administer 1000mg after kidney1986-transplant rejection."), "glued-metadata");
assert.equal(quoteQualityIssue("See reference 1998https for the original slide."), "glued-metadata");
assert.equal(quoteQualityIssue("Plans6324 summary of formulary tiers."), "glued-metadata");

// Canonical punctuation folding (ASCII vs curly quotes, dashes, Unicode minus, fraction slash / ½)
const typographicSource =
  "Patient’s “first-line” regimen – dose 500–1000mg — change −25% with ½-strength saline (pH ≤ 7.4, 10 µL).";
assert.equal(
  quoteMatchesSource(
    typographicSource,
    'Patient\'s "first-line" regimen - dose 500-1000mg - change -25% with 1/2-strength saline (pH ≤ 7.4, 10 µL).',
  ),
  true,
);
assert.equal(quoteMatchesSource("‘Single’ and “Double” quotes", "'Single' and \"Double\" quotes"), true);
assert.equal(quoteMatchesSource("Temperature −5 °C to 10 °C", "Temperature -5 °C to 10 °C"), true);
assert.equal(quoteMatchesSource("Administer ½ tablet daily", "Administer 1/2 tablet daily"), true);

// Display normalization preserves typographic punctuation
assert.equal(normalizedQuote("Patient’s “first-line” — 500–1000mg"), "Patient’s “first-line” — 500–1000mg");

// Distinct semantic symbols are NOT folded
assert.equal(quoteMatchesSource("Administer 10 µL of solution.", "Administer 10 mL of solution."), false);
assert.equal(quoteMatchesSource("Maintain pH ≤ 7.4 during infusion.", "Maintain pH < 7.4 during infusion."), false);

console.log("Quote quality checks passed.");
