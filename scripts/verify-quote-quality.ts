import assert from "node:assert/strict";
import { register } from "node:module";
import { excerpt, overlappingPassages } from "../lib/finals/evidence";
import { normalizedQuote, quoteMatchesSource, quoteQualityIssue, validNormalizedQuote } from "../lib/finals/source-quote";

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
const { manifestDigest, verifyTeachingQuote, verifyTeachingQuotes } = await import("../lib/finals/corpus");
const { parseTutorReply, validateTutorCitations } = await import("../lib/finals/tutor-output");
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

// verifyTeachingQuote & verifyTeachingQuotes reject padded/malformed/short quotes before DB page reads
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
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, spacePadded24), false);
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, spacePaddedThreeWords24), false);
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, pipePadded25), false);
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, "Vancomycin | inhibits bacterial cell wall synthesis"), false);
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, "Give 10 mg IV"), false);
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, "   "), false);
assert.equal(mockGlobal.__mockPageReads, 0, "verifyTeachingQuote must reject invalid quotes before querying pages");

const batchRejected = await verifyTeachingQuotes(teachingScope, [
  { source: teachingSource, quote: spacePadded24 },
  { source: teachingSource, quote: spacePaddedThreeWords24 },
  { source: teachingSource, quote: pipePadded25 },
  { source: teachingSource, quote: "Give 10 mg IV" },
]);
assert.deepEqual(batchRejected, [false, false, false, false]);
assert.equal(mockGlobal.__mockPageReads, 0, "verifyTeachingQuotes must reject invalid quotes before querying pages");

assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, "Give 10 mg IV q8h"), true);
assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, "Vancomycin inhibits bacterial cell wall synthesis"), true);
assert.equal(mockGlobal.__mockPageReads, 2);

assert.equal(await verifyTeachingQuote(teachingScope, teachingSource, "Give 10 mg IV q8h", undefined, 24), false);
assert.equal(mockGlobal.__mockPageReads, 2, "verifyTeachingQuote must enforce custom minQuoteLength before querying pages");

const batchMixed = await verifyTeachingQuotes(teachingScope, [
  { source: teachingSource, quote: spacePadded24 },
  { source: teachingSource, quote: "Vancomycin inhibits bacterial cell wall synthesis" },
  { source: teachingSource, quote: pipePadded25 },
]);
assert.deepEqual(batchMixed, [false, true, false]);
assert.equal(mockGlobal.__mockPageReads, 3);

console.log("Quote quality checks passed.");
