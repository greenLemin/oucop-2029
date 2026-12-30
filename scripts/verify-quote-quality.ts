import assert from "node:assert/strict";
import { register } from "node:module";
import type { BuildState } from "../lib/finals/custom-store";
import { excerpt, overlappingPassages } from "../lib/finals/evidence";
import {
  extractMatchedSourceQuote,
  normalizedQuote,
  quoteMatchesSource,
  quoteQualityIssue,
  validNormalizedQuote,
} from "../lib/finals/source-quote";
import { stripCitationMarkers } from "../lib/chat/citations";

register("./verify-quote-quality-hooks.mjs", import.meta.url);

const mockGlobal = globalThis as Record<string, unknown> & {
  __mockEnv?: Record<string, string | undefined>;
  __mockCorrections?: { course: string; id: string; question_id: string; revision: string }[];
  __mockAdmission?: { admitted: boolean; scope?: string; kind?: string };
  __mockDocuments?: { id: string; sha256: string; pages: number }[];
  __mockKeyPages?: { documentId: string; page: number; purpose: string; text: string }[];
  __mockPageReads?: number;
  __mockManifest?: string;
  __mockRevision?: string;
};
mockGlobal.__mockCorrections = [];

const { OuError, parseOuJson } = await import("../lib/finals/ou-provider");
const { manifestDigest, verifyTeachingQuotes } = await import("../lib/finals/corpus");
const { parseTutorReply, validateTutorCitations } = await import("../lib/finals/tutor-output");
const { builderBudget, runBuildStep } = await import("../lib/finals/custom-generator");
const { isFinalsError } = await import("../lib/finals/db");
const { jsonOutput } = await import("../lib/chat/context");
const { NATIVE_MEDIA_PLACEHOLDER, verifyQuiz } = await import("../lib/chat/quiz-check");
const {
  formatVerifiedFlashcards,
  parseFlashcardCandidates,
  verifyFlashcards,
} = await import("../lib/chat/flashcard-check");
const { parseFlashcardSegments } = await import("../components/chat/flashcards");
const { normalizeQuizChoiceKey, quizOutput } = await import("../lib/chat/runs");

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

// Targeted NFC + canonical folding (standalone fractions, micro sign, math italics)
const nfkcSource = "Administer 10 µL of ½-strength solution when 𝐶max exceeds threshold.";
assert.equal(quoteMatchesSource(nfkcSource, "Administer 10 μL of 1⁄2-strength solution when Cmax exceeds threshold."), true);
assert.equal(quoteMatchesSource(nfkcSource, "10 µL of ½-strength"), true);
assert.equal(
  extractMatchedSourceQuote(nfkcSource, "10 μL of 1/2-strength solution when Cmax exceeds"),
  "10 µL of ½-strength solution when 𝐶max exceeds",
);
assert.equal(overlappingPassages(nfkcSource)[0], excerpt(nfkcSource, []));

// Preserve vulgar fractions and Unicode super/subscripts in display/excerpts and reject altered numbers
const clinicalNotationSource =
  "Infuse D5½NS at 20 mL/hr IV; eGFR 48 mL/min/1.73 m²; scale 10² to 10⁻³ at 0.5 h⁻¹ (Ca²⁺, A₂, LTA₄).";
assert.equal(normalizedQuote(clinicalNotationSource), clinicalNotationSource);
assert.equal(validNormalizedQuote(clinicalNotationSource), clinicalNotationSource);
assert.equal(excerpt(clinicalNotationSource, []), clinicalNotationSource);
assert.equal(overlappingPassages(clinicalNotationSource)[0], clinicalNotationSource);
for (const verbatimQuote of [
  "Infuse D5½NS at 20 mL/hr IV",
  "eGFR 48 mL/min/1.73 m²",
  "scale 10² to 10⁻³ at 0.5 h⁻¹",
]) {
  assert.equal(normalizedQuote(verbatimQuote), verbatimQuote);
  assert.equal(validNormalizedQuote(verbatimQuote), verbatimQuote);
  assert.equal(quoteMatchesSource(clinicalNotationSource, verbatimQuote), true);
  assert.equal(extractMatchedSourceQuote(clinicalNotationSource, verbatimQuote), verbatimQuote);
}
for (const alteredQuote of [
  "Infuse D51/2NS at 20 mL/hr IV",
  "Infuse D51⁄2NS at 20 mL/hr IV",
  "eGFR 48 mL/min/1.73 m2",
  "scale 102 to 10⁻³",
  "scale 10² to 10-3",
  "at 0.5 h-1",
]) {
  assert.equal(
    quoteMatchesSource(clinicalNotationSource, alteredQuote),
    false,
    `quoteMatchesSource must reject numerically altered quote: ${alteredQuote}`,
  );
  assert.equal(
    quoteMatchesSource(clinicalNotationSource, alteredQuote, { caseInsensitive: true }),
    false,
    `case-insensitive quoteMatchesSource must reject numerically altered quote: ${alteredQuote}`,
  );
}
// Offset parity when length-changing folds (½, 𝐶) precede a compacted soft wrap
const foldedBeforeWrap = "Use ½-strength 𝐶max for obser- vational monitoring.";
assert.equal(
  extractMatchedSourceQuote(foldedBeforeWrap, "1/2-strength Cmax for observational monitoring"),
  "½-strength 𝐶max for observational monitoring",
);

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
  ["S2", {
    id: "S2",
    text: "Monitor renal function before repeating the dose.",
    source: { documentId: "doc-1", page: 2, label: "Lecture 1 · p. 2" },
  }],
]);
const validated = validateTutorCitations(
  [{ id: "S1", quote: "10 μL Give as a 1-hour infusion of 1⁄2-strength" }],
  "Use a 1-hour infusion [S1].",
  tutorEvidence,
);
assert.equal(validated.length, 1);
const validatedGrouped = validateTutorCitations(
  [
    { id: "S1", quote: "10 μL Give as a 1-hour infusion of 1⁄2-strength" },
    { id: "S2", quote: "Monitor renal function before repeating the dose." },
  ],
  "Use a 1-hour infusion and monitor renal function [S1, S2].",
  tutorEvidence,
);
assert.deepEqual(validatedGrouped.map(({ id }) => id), ["S1", "S2"]);
assert.throws(
  () => validateTutorCitations(
    [{ id: "S1", quote: "10 μL Give as a 1-hour infusion of 1⁄2-strength" }],
    "Use a 1-hour infusion [S1, S99].",
    tutorEvidence,
  ),
  { serviceCode: "uncited_reference" },
);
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
let capturedVerifierPayload: {
  questions: { index: number; prompt: string; choices: string[]; rationale?: string; answer?: number }[];
  evidence: { id: string; text: string }[];
} | undefined;
const verifiedQuiz = await verifyQuiz(
  quizQuestions,
  quizEvidence,
  async (messages) => {
    capturedVerifierPayload = JSON.parse(String(messages[1]?.content ?? "{}"));
    return JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: "vancomycin administer as a 1-hour infusion",
      }],
    });
  },
);
assert.equal(verifiedQuiz.length, 1);
assert.equal(verifiedQuiz[0].source?.id, "S1");
assert.equal(verifiedQuiz[0].source?.excerpt, "Vancomycin Administer as a 1-hour infusion");
assert.equal(capturedVerifierPayload?.questions[0]?.rationale, quizQuestions[0].rationale);
assert.equal(capturedVerifierPayload?.questions[0]?.answer, undefined);

// extractMatchedSourceQuote preserves original source casing across direct, pipe, and line-wrap matches
assert.equal(
  extractMatchedSourceQuote(
    "Administer 5 mg IV or 10 mL oral solution every 8 hours.",
    "administer 5 Mg iv or 10 ML oral solution",
    { caseInsensitive: true },
  ),
  "Administer 5 mg IV or 10 mL oral solution",
);
assert.equal(
  extractMatchedSourceQuote(
    "Searches targeted controlled clinical trials, obser-\nvational studies, and meta-\nanalyses.",
    "controlled clinical trials, observational studies, and meta-analyses",
    { caseInsensitive: true },
  ),
  "controlled clinical trials, observational studies, and meta-analyses",
);
assert.equal(
  extractMatchedSourceQuote(
    "Evaluate first- generation antihistamines with 5 mg IV dose.",
    "first-generation antihistamines with 5 Mg iv dose",
    { caseInsensitive: true },
  ),
  "first-generation antihistamines with 5 mg IV dose",
);
assert.equal(
  extractMatchedSourceQuote(
    "Administer 5 mg IV over 1 hour.",
    "administer 50 mg iv over 1 hour",
    { caseInsensitive: true },
  ),
  null,
);

const isFinalsStatus = (status: number) => (error: unknown) =>
  isFinalsError(error) && error.status === status;

await assert.rejects(
  verifyQuiz(
    quizQuestions,
    quizEvidence,
    async () => JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: "vancomycin administer as a 4-hour infusion",
      }],
    }),
  ),
  isFinalsStatus(422),
);

// jsonOutput strips <think> blocks case-insensitively and throws FinalsError on malformed JSON
assert.deepEqual(
  jsonOutput('<think>\nreasoning step\n</think>\n```json\n{"ok":true}\n```'),
  { ok: true },
);
assert.deepEqual(
  jsonOutput('<THINK>draft</THINK>{"count":2}'),
  { count: 2 },
);
assert.throws(
  () => jsonOutput("<think>oops</think>not valid json", "Custom JSON failure", 503),
  (error: unknown) =>
    isFinalsError(error) &&
    error.status === 503 &&
    error.message === "Custom JSON failure",
);
assert.throws(
  () => jsonOutput("{broken"),
  isFinalsStatus(502),
);

// verifyQuiz accepts <think>-prefixed JSON and converts malformed verifier output into FinalsError 422
const thinkVerified = await verifyQuiz(
  quizQuestions,
  quizEvidence,
  async () =>
    '<think>checking evidence</think>\n```json\n' +
    JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: "vancomycin administer as a 1-hour infusion",
      }],
    }) +
    "\n```",
);
assert.equal(thinkVerified.length, 1);

await assert.rejects(
  verifyQuiz(quizQuestions, quizEvidence, async () => "<think>broken</think>not-json"),
  isFinalsStatus(422),
);

// verifyQuiz rejects contradictory rationales
await assert.rejects(
  verifyQuiz(
    quizQuestions,
    quizEvidence,
    async () => JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: false,
        source: "S1",
        quote: "vancomycin administer as a 1-hour infusion",
      }],
    }),
  ),
  isFinalsStatus(422),
);

// verifyQuiz rejects fabricated [S99] citations (single, grouped, and ungrounded) while accepting known IDs
const validCitedQuiz = await verifyQuiz(
  [{ ...quizQuestions[0], rationale: "Give as a 1-hour infusion [S1]." }],
  quizEvidence,
  async () => JSON.stringify({
    checks: [{
      index: 0,
      answer: 0,
      unambiguous: true,
      rationaleAligned: true,
      source: "S1",
      quote: "vancomycin administer as a 1-hour infusion",
    }],
  }),
);
assert.equal(validCitedQuiz.length, 1);

// verifyQuiz accepts lowercase/trimmed check.source and stores source-cased clinical units from cited.text
const multiQuizEvidence = [
  {
    id: "S1",
    href: "/finals/pharmacokinetics",
    label: "PK · p. 4",
    text: "Administer 5 mg IV or 10 mL oral solution as a 1-\nhour infusion to reduce reactions.",
  },
  {
    id: "S2",
    href: "/finals/pharmacokinetics",
    label: "PK · p. 5",
    text: "Monitor serum creatinine daily during therapy.",
  },
];
const lowercaseSourceQuiz = await verifyQuiz(
  [{
    prompt: "Which dose is recommended for [15-20 mg/L] target?",
    choices: ["5 mg IV [15-20 mg/L]", "10 mg IV", "20 mg IV", "50 mg IV"],
    answer: 0,
    rationale: "Give 5 mg IV to maintain [15-20 mg/L] [s1].",
  }],
  multiQuizEvidence,
  async () => JSON.stringify({
    checks: [{
      index: 0,
      answer: 0,
      unambiguous: true,
      rationaleAligned: true,
      source: " s1 ",
      quote: "administer 5 Mg iv or 10 ML oral solution as a 1-hour infusion",
    }],
  }),
);
assert.equal(lowercaseSourceQuiz.length, 1);
assert.equal(lowercaseSourceQuiz[0].source?.id, "S1");
assert.equal(
  lowercaseSourceQuiz[0].source?.excerpt,
  "Administer 5 mg IV or 10 mL oral solution as a 1-hour infusion",
);

// verifyQuiz rejects [S#] markers in prompts, choices, and unbound turn evidence IDs in rationales
for (const badQuestion of [
  { ...quizQuestions[0], prompt: "How should vancomycin be infused [S99]?" },
  { ...quizQuestions[0], prompt: "How should vancomycin be infused [S1]?" },
  { ...quizQuestions[0], choices: ["Over 1 hour [S88]", "As an IV push", "Intramuscularly", "Subcutaneously"] },
  { ...quizQuestions[0], choices: ["Over 1 hour [s1]", "As an IV push", "Intramuscularly", "Subcutaneously"] },
  { ...quizQuestions[0], rationale: "Give as a 1-hour infusion [S2]." },
  { ...quizQuestions[0], rationale: "Give as a 1-hour infusion [S1, S2]." },
]) {
  await assert.rejects(
    verifyQuiz(
      [badQuestion],
      multiQuizEvidence,
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: "administer 5 Mg iv or 10 ML oral solution",
        }],
      }),
    ),
    isFinalsStatus(422),
  );
}

// stripCitationMarkers removes dangling [S#] tags while preserving clinical bracket ranges
assert.equal(
  stripCitationMarkers("Maintain target [15-20 mg/L] during therapy [S1, S2]."),
  "Maintain target [15-20 mg/L] during therapy.",
);

for (const badRationale of [
  "Give as a 1-hour infusion [S99].",
  "Give as a 1-hour infusion [S1, S99].",
  "Give as a 1-hour infusion [s99].",
]) {
  await assert.rejects(
    verifyQuiz(
      [{ ...quizQuestions[0], rationale: badRationale }],
      quizEvidence,
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: "vancomycin administer as a 1-hour infusion",
        }],
      }),
    ),
    isFinalsStatus(422),
  );
}

// Ungrounded quizzes skip quote checks but still reject fabricated [S#] citations in rationale
const ungroundedVerified = await verifyQuiz(
  quizQuestions,
  [],
  async () => JSON.stringify({
    checks: [{
      index: 0,
      answer: 0,
      unambiguous: true,
      rationaleAligned: true,
      source: "",
      quote: "",
    }],
  }),
);
assert.equal(ungroundedVerified.length, 1);
assert.equal(ungroundedVerified[0].source, undefined);

for (const badUngrounded of [
  { ...quizQuestions[0], prompt: "How should vancomycin be infused [S99]?" },
  { ...quizQuestions[0], choices: ["Over 1 hour [S88]", "As an IV push", "Intramuscularly", "Subcutaneously"] },
  { ...quizQuestions[0], rationale: "Give as a 1-hour infusion [S99]." },
]) {
  await assert.rejects(
    verifyQuiz(
      [badUngrounded],
      [],
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "",
          quote: "",
        }],
      }),
    ),
    isFinalsStatus(422),
  );
}

// requireGrounded: true throws FinalsError 422 on empty evidence without calling complete
let groundedQuizCalled = false;
await assert.rejects(
  verifyQuiz(
    quizQuestions,
    [],
    async () => {
      groundedQuizCalled = true;
      return "{}";
    },
    undefined,
    { requireGrounded: true },
  ),
  isFinalsStatus(422),
);
assert.equal(groundedQuizCalled, false, "verifyQuiz(requireGrounded: true) must reject empty evidence before calling provider");

// verifyFlashcards checks claim support, clinical contradictions, source IDs, quote quality, and formatting
const flashcardEvidence = [{
  id: "S1",
  href: "/api/finals/pk/file/pk1#page=3",
  label: "PK Lecture 1 · p. 3",
  text: "Vancomycin inhibits bacterial cell wall synthesis and should be administered as a 1-hour infusion to reduce infusion reactions.",
}];
const parsedLineCards = parseFlashcardCandidates([
  "How should vancomycin be infused? :: Administer over 1 hour [s1]",
  "How should vancomycin be infused? (contradicted) :: Administer as rapid IV push [S1]",
  "What is the fabricated card? :: Unsupported claim [S99]",
].join("\n"));
assert.equal(parsedLineCards.length, 3);
const verifiedCards = await verifyFlashcards(
  parsedLineCards,
  flashcardEvidence,
  async () => JSON.stringify({
    checks: [
      {
        index: 0,
        supported: true,
        contradicted: false,
        source: "S1",
        quote: "should be administered as a 1-hour infusion to reduce infusion reactions",
      },
      {
        index: 1,
        supported: false,
        contradicted: true,
        source: "S1",
        quote: "should be administered as a 1-hour infusion to reduce infusion reactions",
      },
      {
        index: 2,
        supported: true,
        contradicted: false,
        source: "S1",
        quote: "should be administered as a 1-hour infusion to reduce infusion reactions",
      },
    ],
  }),
);
assert.equal(verifiedCards.length, 1, "verifyFlashcards keeps supported card and rejects contradicted [S1] and fabricated [S99] cards");
assert.equal(verifiedCards[0].source.id, "S1");
const formattedCards = formatVerifiedFlashcards(verifiedCards);
assert.equal(formattedCards, "How should vancomycin be infused? :: Administer over 1 hour [S1]");
const parsedUiSegments = parseFlashcardSegments(formattedCards);
assert.equal(parsedUiSegments.length, 1);
assert.equal(parsedUiSegments[0].kind, "cards");
if (parsedUiSegments[0].kind === "cards") {
  assert.equal(parsedUiSegments[0].cards.length, 1);
  assert.equal(parsedUiSegments[0].cards[0].title, "How should vancomycin be infused?");
  assert.equal(parsedUiSegments[0].cards[0].body, "Administer over 1 hour [S1]");
}

// verifyFlashcards rejects non-verbatim, short, or pipe-separated quotes
const badQuoteCards = await verifyFlashcards(
  [{ question: "How should vancomycin be infused?", answer: "Over 1 hour" }],
  flashcardEvidence,
  async () => JSON.stringify({
    checks: [{
      index: 0,
      supported: true,
      contradicted: false,
      source: "S1",
      quote: "Vancomycin | rapid push",
    }],
  }),
);
assert.equal(badQuoteCards.length, 0, "verifyFlashcards rejects pipe-separated / non-verbatim quotes");

// verifyQuiz rejects 20-hyphen divider quotes and pipe-separator quotes via quoteQualityIssue
const dividerEvidence = [{
  id: "S1",
  href: "/finals/pharmacokinetics",
  label: "PK · p. 5",
  text: "Header -------------------- Vancomycin | Administer as a 1-hour infusion to reduce reactions.",
}];
await assert.rejects(
  verifyQuiz(
    quizQuestions,
    dividerEvidence,
    async () => JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: "--------------------",
      }],
    }),
  ),
  isFinalsStatus(422),
);
await assert.rejects(
  verifyQuiz(
    quizQuestions,
    dividerEvidence,
    async () => JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: "Vancomycin | Administer as a 1-hour infusion",
      }],
    }),
  ),
  isFinalsStatus(422),
);

// Native media quiz verification: reject placeholder quotes, fail closed when mediaParts is missing, and verify with attached mediaParts
const nativeSlideEvidence = [{
  id: "S1",
  href: "/api/chat/threads/t1/attachments/att-slide",
  label: "pharmacology-slide.png",
  text: NATIVE_MEDIA_PLACEHOLDER,
  nativeMedia: "image" as const,
}];
const nativeSlideMediaParts = [
  { type: "text" as const, text: "Attached source [S1]: pharmacology-slide.png" },
  {
    type: "image_url" as const,
    image_url: { media: { mime: "image/png", bytes: new Uint8Array([137, 80, 78, 71]) } },
  },
];
const mrsaQuestions = [{
  prompt: "Which route of vancomycin is appropriate for MRSA bacteremia?",
  choices: ["Intravenous vancomycin", "Oral vancomycin", "Topical vancomycin", "Inhaled vancomycin"],
  answer: 0,
  rationale: "Systemic MRSA bacteremia requires IV vancomycin because oral vancomycin is not absorbed [S1].",
}];

// Reject exact placeholder quote and variants even when mediaParts is present or nativeMedia metadata is absent
for (const placeholderQuote of [
  NATIVE_MEDIA_PLACEHOLDER,
  "native attachment supplied in this request",
  "S1: Native attachment supplied in this request.",
  "Native attachment supplied in this",
]) {
  await assert.rejects(
    verifyQuiz(
      mrsaQuestions,
      nativeSlideEvidence,
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: placeholderQuote,
        }],
      }),
      nativeSlideMediaParts,
    ),
    isFinalsStatus(422),
  );
  await assert.rejects(
    verifyQuiz(
      mrsaQuestions,
      [{ ...nativeSlideEvidence[0], nativeMedia: undefined }],
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: placeholderQuote,
        }],
      }),
    ),
    isFinalsStatus(422),
  );
}

// Fail closed with 422 when citing a native media source without matching mediaParts
for (const badMediaParts of [
  undefined,
  [],
  [{ type: "text" as const, text: "Attached source [S1]: pharmacology-slide.png" }],
  [
    { type: "text" as const, text: "Attached source [S2]: other-slide.png" },
    {
      type: "image_url" as const,
      image_url: { media: { mime: "image/png", bytes: new Uint8Array([137, 80, 78, 71]) } },
    },
  ],
]) {
  await assert.rejects(
    verifyQuiz(
      mrsaQuestions,
      nativeSlideEvidence,
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: "IV vancomycin is first-line for MRSA bacteremia; oral vancomycin is for C. difficile only.",
        }],
      }),
      badMediaParts,
    ),
    isFinalsStatus(422),
  );
}

// Accept valid native-media question when mediaParts is forwarded with matching [S1] label and save observed excerpt
let capturedNativeMessages: import("../lib/chat/provider").ProviderMessage[] = [];
const observedSlideExcerpt =
  "Slide table: IV vancomycin is indicated for MRSA bacteremia; oral vancomycin is not systemically absorbed.";
const verifiedNativeQuiz = await verifyQuiz(
  mrsaQuestions,
  nativeSlideEvidence,
  async (messages) => {
    capturedNativeMessages = messages;
    return JSON.stringify({
      checks: [{
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: observedSlideExcerpt,
      }],
    });
  },
  nativeSlideMediaParts,
);
assert.equal(verifiedNativeQuiz.length, 1);
assert.equal(verifiedNativeQuiz[0].source?.id, "S1");
assert.equal(verifiedNativeQuiz[0].source?.excerpt, observedSlideExcerpt);
assert.ok(Array.isArray(capturedNativeMessages[1]?.content), "verifyQuiz must forward mediaParts as multimodal content");
const nativeUserParts = capturedNativeMessages[1].content as import("../lib/chat/provider").ChatContent[];
assert.equal(nativeUserParts.length, 3);
assert.equal(nativeUserParts[0]?.type, "text");
assert.equal(nativeUserParts[1]?.type, "text");
if (nativeUserParts[1]?.type === "text") {
  assert.ok(nativeUserParts[1].text.includes("[S1]"));
}
assert.equal(nativeUserParts[2]?.type, "image_url");
if (nativeUserParts[0]?.type === "text") {
  const nativePayload = JSON.parse(nativeUserParts[0].text) as {
    evidence: { id: string; text?: string; nativeMedia?: string }[];
  };
  assert.equal(nativePayload.evidence[0]?.nativeMedia, "image");
  assert.equal(nativePayload.evidence[0]?.text, undefined);
}

// Reject short or low-quality quotes on native-media evidence
for (const lowQualityQuote of [
  "Too short quote",
  "Vancomycin | IV only for MRSA bacteremia",
  "--------------------",
]) {
  await assert.rejects(
    verifyQuiz(
      mrsaQuestions,
      nativeSlideEvidence,
      async () => JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: lowQualityQuote,
        }],
      }),
      nativeSlideMediaParts,
    ),
    isFinalsStatus(422),
  );
}

// Mixed native-media + text evidence: enforce quoteMatchesSource on text sources while verifying native media against mediaParts
const mixedEvidence = [
  nativeSlideEvidence[0],
  {
    id: "S2",
    href: "/finals/pharmacokinetics",
    label: "PK · p. 4",
    text: "Vancomycin | Administer as a 1-\nhour infusion to reduce infusion reactions.",
  },
];
const mixedQuestions = [mrsaQuestions[0], quizQuestions[0]];
const verifiedMixedQuiz = await verifyQuiz(
  mixedQuestions,
  mixedEvidence,
  async () => JSON.stringify({
    checks: [
      {
        index: 0,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S1",
        quote: observedSlideExcerpt,
      },
      {
        index: 1,
        answer: 0,
        unambiguous: true,
        rationaleAligned: true,
        source: "S2",
        quote: "vancomycin administer as a 1-hour infusion",
      },
    ],
  }),
  nativeSlideMediaParts,
);
assert.equal(verifiedMixedQuiz.length, 2);
assert.equal(verifiedMixedQuiz[0].source?.excerpt, observedSlideExcerpt);
assert.equal(verifiedMixedQuiz[1].source?.id, "S2");

await assert.rejects(
  verifyQuiz(
    mixedQuestions,
    mixedEvidence,
    async () => JSON.stringify({
      checks: [
        {
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S1",
          quote: observedSlideExcerpt,
        },
        {
          index: 1,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "S2",
          quote: "vancomycin administer as a 4-hour infusion",
        },
      ],
    }),
    nativeSlideMediaParts,
  ),
  isFinalsStatus(422),
);

// Choice deduplication rejects punctuation/whitespace-only duplicates while preserving semantic symbols & display strings
assert.equal(normalizeQuizChoiceKey("  Over   1 hour. "), "over 1 hour");
assert.equal(normalizeQuizChoiceKey("50%"), "50%");
assert.equal(normalizeQuizChoiceKey("50"), "50");
assert.equal(normalizeQuizChoiceKey("?"), "?");
assert.equal(normalizeQuizChoiceKey("!"), "!");

const duplicateChoicesCases = [
  ["Over 1 hour", "Over 1 hour."],
  ["Over  1 hour", "Over 1 hour!"],
  ["Over 1 hour;", "over 1 hour?"],
  ["50%", "50%."],
];
for (const choices of duplicateChoicesCases) {
  const parsed = quizOutput.safeParse({
    title: "PK Check",
    questions: [{
      prompt: "How should vancomycin be infused?",
      choices,
      answer: 0,
      rationale: "Give as a 1-hour infusion.",
    }],
  });
  assert.equal(parsed.success, false, `Expected duplicate choices to fail: ${JSON.stringify(choices)}`);
}

const distinctChoicesParsed = quizOutput.safeParse({
  title: "PK Check",
  questions: [{
    prompt: "Which value represents the fraction?",
    choices: ["50%", "50", "Over 1 hour.", "?", "!"],
    answer: 0,
    rationale: "50% is expressed as a percentage.",
  }],
});
assert.equal(distinctChoicesParsed.success, true);
if (distinctChoicesParsed.success) {
  assert.deepEqual(
    distinctChoicesParsed.data.questions[0].choices,
    ["50%", "50", "Over 1 hour.", "?", "!"],
  );
}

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

// parseOuJson: <think> blocks, code fences, and bracketed preambles
assert.deepEqual(
  parseOuJson('<think>Consider [S1] and {B}</think>{"verdict":"supported"}'),
  { verdict: "supported" },
);
assert.deepEqual(
  parseOuJson('<think>Reasoning with [S1]</think>\n```json\n{"verdict":"supported"}\n```'),
  { verdict: "supported" },
);
assert.deepEqual(
  parseOuJson('Based on [S1] and {B}: {"verdict":"supported"}'),
  { verdict: "supported" },
);
assert.deepEqual(
  parseOuJson('Note { unclosed preamble before {"verdict":"supported","note":"escaped \\"quote\\" and } brace"}'),
  { verdict: "supported", note: 'escaped "quote" and } brace' },
);
assert.deepEqual(
  parseOuJson('See [S1] and {B} for items: [{"id":"S1"}]'),
  [{ id: "S1" }],
);
assert.throws(
  () => parseOuJson("<think>Unclosed reasoning with [S1] and {B} but no valid json"),
  (error: unknown) => error instanceof OuError && error.kind === "invalid_output",
);
assert.throws(
  () => parseOuJson("Based on [S1] and {B} without any JSON object"),
  (error: unknown) => error instanceof OuError && error.kind === "invalid_output",
);
assert.throws(
  () => parseOuJson("plain text without delimiters"),
  (error: unknown) => error instanceof OuError && error.kind === "invalid_output",
);

// parseTutorReply relies on centralized <think> stripping in parseOuJson
const tutorReplyWithThink = parseTutorReply(
  '<think>Check [S1] and {B}</think>{"status":"grounded","blocks":[{"text":"Use a 1-hour infusion [S1].","citations":[{"id":"S1","quote":"10 μL Give as a 1-hour infusion of 1⁄2-strength"}]}]}',
  [...tutorEvidence.values()],
  "ask",
);
assert.equal(tutorReplyWithThink.status, "grounded");

// Shared validNormalizedQuote guard (raw quality -> normalize -> min length -> normalized quality)
const spacePadded24 = "a                      b";
const spacePaddedThreeWords24 = "a          b           c";
const pipePadded25 = "a | | | | | | | | | | | b";
assert.equal(spacePadded24.length, 24);
assert.equal(spacePaddedThreeWords24.length, 24);
assert.equal(pipePadded25.length, 25);
assert.equal(validNormalizedQuote(spacePadded24), null);
assert.equal(validNormalizedQuote(spacePadded24, 24), null);
assert.equal(validNormalizedQuote(spacePaddedThreeWords24), null);
assert.equal(validNormalizedQuote(spacePaddedThreeWords24, 24), null);
assert.equal(validNormalizedQuote(pipePadded25), null);
assert.equal(validNormalizedQuote(pipePadded25, 24), null);
assert.equal(validNormalizedQuote("Vancomycin | Inhibits cell wall synthesis", 24), null);
assert.equal(validNormalizedQuote("reversed acute kidney１９８６-transplant rejection", 24), null);
assert.equal(validNormalizedQuote("Give 10 mg IV"), null); // 13 chars < 15
assert.equal(validNormalizedQuote("Give 10 mg IV q8h"), "Give 10 mg IV q8h"); // 17 chars >= 15
assert.equal(validNormalizedQuote("Give 10 mg IV q8h", 24), null); // 17 chars < 24
assert.equal(
  validNormalizedQuote("Vancomycin inhibits bacterial cell wall synthesis", 24),
  "Vancomycin inhibits bacterial cell wall synthesis",
);

// verifyTeachingQuotes rejects padded/malformed/short quotes before DB page reads
const teachingCourseData: Parameters<typeof manifestDigest>[0] = {
  documents: [{
    id: "lec-1",
    title: "Lecture 1",
    group: "core",
    kind: "slide",
    file: "lec-1.pdf",
    bytes: 1024,
    relativePath: "lec-1.pdf",
    sha256: "abc",
    pages: 1,
  }],
  pages: [],
  objectives: [],
  exams: {},
};
const teachingScope = { course: "test-course", data: teachingCourseData, customOnly: true };
const teachingSource = { documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" };
mockGlobal.__mockManifest = await manifestDigest(teachingCourseData);
mockGlobal.__mockRevision = "r1";
mockGlobal.__mockKeyPages = [{
  documentId: "lec-1",
  page: 1,
  purpose: "teaching",
  text: "a b c Give 10 mg IV q8h. Vancomycin inhibits bacterial cell wall synthesis.",
}];

mockGlobal.__mockPageReads = 0;
const batchRejected = await verifyTeachingQuotes(teachingScope, [
  { source: teachingSource, quote: spacePadded24 },
  { source: teachingSource, quote: spacePaddedThreeWords24 },
  { source: teachingSource, quote: pipePadded25 },
  { source: teachingSource, quote: "Vancomycin | inhibits bacterial cell wall synthesis" },
  { source: teachingSource, quote: "Give 10 mg IV" },
  { source: teachingSource, quote: "   " },
]);
assert.deepEqual(batchRejected, [false, false, false, false, false, false]);
assert.equal(mockGlobal.__mockPageReads, 0, "verifyTeachingQuotes must reject invalid quotes before querying pages");

assert.deepEqual(
  await verifyTeachingQuotes(teachingScope, [
    { source: teachingSource, quote: "Give 10 mg IV q8h" },
    { source: teachingSource, quote: "Vancomycin inhibits bacterial cell wall synthesis" },
  ]),
  [true, true],
);
assert.equal(mockGlobal.__mockPageReads, 1);

assert.deepEqual(
  await verifyTeachingQuotes(teachingScope, [{ source: teachingSource, quote: "Give 10 mg IV q8h" }], undefined, 24),
  [false],
);
assert.equal(mockGlobal.__mockPageReads, 1, "verifyTeachingQuotes must enforce custom minQuoteLength before querying pages");

const batchMixed = await verifyTeachingQuotes(teachingScope, [
  { source: teachingSource, quote: spacePadded24 },
  { source: teachingSource, quote: "Vancomycin inhibits bacterial cell wall synthesis" },
  { source: teachingSource, quote: pipePadded25 },
]);
assert.deepEqual(batchMixed, [false, true, false]);
assert.equal(mockGlobal.__mockPageReads, 2);

// Regression tests: validateTutorCitations, parseTutorReply, and custom exam verification enforce validNormalizedQuote
const malformedPassage =
  "Header -------------------- Vancomycin | Inhibits cell wall synthesis. " +
  "Give as a 1-\nhour infusion. " +
  "Study reversed acute kidney1986-transplant rejection and reversed acute kidney１９８６-transplant rejection. " +
  "a                      b and a          b           c.";
const malformedQuotes = [
  { label: "pipe splice", quote: "Vancomycin | Inhibits cell wall synthesis" },
  { label: "20-hyphen divider", quote: "--------------------" },
  { label: "glued metadata (ASCII)", quote: "reversed acute kidney1986-transplant rejection" },
  { label: "glued metadata (NFKC fullwidth)", quote: "reversed acute kidney１９８６-transplant rejection" },
  { label: "space-padded two-word fragment", quote: spacePadded24 },
  { label: "space-padded three-word fragment", quote: spacePaddedThreeWords24 },
];
const malformedTutorEvidenceEntry = {
  id: "S1",
  text: malformedPassage,
  source: teachingSource,
};
const malformedTutorEvidence = new Map([["S1", malformedTutorEvidenceEntry]]);
const isQuoteMismatch = (error: unknown) =>
  error instanceof OuError && error.kind === "invalid_output" && error.serviceCode === "quote_mismatch";

for (const { label, quote } of malformedQuotes) {
  assert.throws(
    () => validateTutorCitations([{ id: "S1", quote }], "Vancomycin inhibits cell wall synthesis [S1].", malformedTutorEvidence),
    isQuoteMismatch,
    `validateTutorCitations must reject ${label}`,
  );
  assert.throws(
    () => parseTutorReply(
      JSON.stringify({
        status: "grounded",
        blocks: [{ text: "Vancomycin inhibits cell wall synthesis [S1].", citations: [{ id: "S1", quote }] }],
      }),
      [malformedTutorEvidenceEntry],
      "ask",
    ),
    isQuoteMismatch,
    `parseTutorReply must reject ${label}`,
  );
}

// Valid pipe-free quote matching pipe-delimited passage and line-wrap hyphen quote continue to pass tutor checks
const validPipeFreeQuote = "Vancomycin Inhibits cell wall synthesis";
const validTutorCitation = validateTutorCitations(
  [{ id: "S1", quote: validPipeFreeQuote }],
  "Vancomycin inhibits cell wall synthesis [S1].",
  malformedTutorEvidence,
);
assert.equal(validTutorCitation.length, 1);
assert.equal(validTutorCitation[0].quote, validPipeFreeQuote);
const validTutorReply = parseTutorReply(
  JSON.stringify({
    status: "grounded",
    blocks: [{ text: "Vancomycin inhibits cell wall synthesis [S1].", citations: [{ id: "S1", quote: validPipeFreeQuote }] }],
  }),
  [malformedTutorEvidenceEntry],
  "ask",
);
assert.equal(validTutorReply.status, "grounded");

// Custom exam verification (runBuildStep) enforces validNormalizedQuote while preserving pipe-free & line-wrap matching
const mockEnv = (mockGlobal.__mockEnv ??= {});
const previousBaseUrl = mockEnv.OU_LITELLM_BASE_URL;
const previousApiKey = mockEnv.OU_LITELLM_API_KEY;
const previousRateLimitKey = mockEnv.FINALS_RATE_LIMIT_KEY;
const originalFetch = globalThis.fetch;
mockEnv.OU_LITELLM_BASE_URL = "https://mock.litellm.invalid";
mockEnv.OU_LITELLM_API_KEY = "test-key";
mockEnv.FINALS_RATE_LIMIT_KEY = "test-rate-limit-key";
try {
  const customCourseData: Parameters<typeof manifestDigest>[0] = {
    ...teachingCourseData,
    objectives: [{ id: "OBJ-1", title: "Explain vancomycin mechanism of action", topic: "Antimicrobials" }],
  };
  const customScope = {
    user: "student-1",
    course: "test-course",
    courseTitle: "Test Course",
    data: customCourseData,
    customOnly: true,
  };
  const verifyCustomQuote = async (quote: string) => {
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          id: "chatcmpl_quote_quality",
          choices: [{
            message: { content: JSON.stringify({ items: [{ i: 0, answer: "A", quote }] }) },
            finish_reason: "stop",
          }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const state: BuildState = {
      settings: {
        total: 1,
        multipleChoice: 1,
        calculations: 0,
        focus: { kind: "all" as const },
        mode: "study" as const,
      },
      questions: [],
      pending: {
        items: [{
          id: "custom-q1",
          number: 1,
          stem: "How does vancomycin act on bacteria?",
          options: [
            "Inhibits cell wall synthesis",
            "Inhibits 30S ribosomal subunit",
            "Inhibits DNA gyrase",
            "Inhibits folate synthesis",
          ],
          answer: "A" as const,
          objectiveIds: ["OBJ-1"],
          sources: [teachingSource],
        }],
        evidence: [malformedTutorEvidenceEntry],
        provenance: "course-evidence" as const,
        requestedCount: 1,
      },
      stalls: 0,
      issue: null,
    };
    const budget = builderBudget(30_000, 1, 10_000, [{
      model: "fixture-model",
      reasoningOptions: false,
      jsonOnly: false,
    }]);
    await runBuildStep(customScope, state, new AbortController().signal, budget, async () => []);
    assert.equal(fetchCalls, 1, "Custom exam verifier must invoke provider fetch");
    return state.questions;
  };

  for (const { label, quote } of malformedQuotes) {
    const accepted = await verifyCustomQuote(quote);
    assert.equal(accepted.length, 0, `Custom exam verification must reject ${label}`);
  }

  const acceptedPipeFree = await verifyCustomQuote(validPipeFreeQuote);
  assert.equal(acceptedPipeFree.length, 1, "Custom exam verification must accept valid pipe-free quote on pipe-delimited source");
  assert.equal(acceptedPipeFree[0].rationale, `“${validPipeFreeQuote}”`);

  const acceptedLineWrap = await verifyCustomQuote("Give as a 1-hour infusion.");
  assert.equal(acceptedLineWrap.length, 1, "Custom exam verification must preserve raw line-wrap hyphen matching");
  assert.equal(acceptedLineWrap[0].rationale, "“Give as a 1-hour infusion.”");
} finally {
  globalThis.fetch = originalFetch;
  mockEnv.OU_LITELLM_BASE_URL = previousBaseUrl;
  mockEnv.OU_LITELLM_API_KEY = previousApiKey;
  mockEnv.FINALS_RATE_LIMIT_KEY = previousRateLimitKey;
}

console.log("Quote quality checks passed.");
