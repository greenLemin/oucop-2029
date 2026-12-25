import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { excerpt, overlappingPassages } from "../lib/finals/evidence";
import { normalizedQuote, quoteMatchesSource, quoteQualityIssue } from "../lib/finals/source-quote";

const mockKeyPages = [
  {
    documentId: "practice-v1-key",
    page: 2,
    purpose: "key",
    text: "1. Answer and rationale:\nGive vancomycin as a 1-\nhour infusion — don’t administer as a rapid bolus of ½-strength solution.\n\n2. Answer and rationale:\nReview vancomycin-mechanism-of-\naction before dosing.",
  },
];

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: "data:text/javascript,export const env = (globalThis.__mockEnv ??= { OU_LITELLM_BASE_URL: 'https://mock.litellm.invalid' });",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith("/db/index.ts")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const study = {
            prepare(sql) {
              return {
                bind(...args) {
                  return {
                    all: async () => {
                      if (sql.includes("finals_question_corrections")) {
                        const course = args[0];
                        const rows = (globalThis.__mockCorrections ?? []).filter((row) => row.course === course);
                        return { results: rows };
                      }
                      return { results: [] };
                    },
                    first: async () => null,
                    run: async () => ({ success: true }),
                  };
                },
              };
            },
          };
          export const database = () => ({
            rpc(name) {
              if (name === "admit_ai_call") {
                const outcome = globalThis.__mockAdmission ?? { admitted: true };
                return Promise.resolve({ data: outcome, error: null });
              }
              return Promise.resolve({ data: null, error: null });
            },
            from(table) {
              return {
                select() {
                  return {
                    eq() {
                      if (table === "courses") {
                        return { maybeSingle: async () => ({ data: { manifest: globalThis.__mockManifest ?? "m1", revision: globalThis.__mockRevision ?? "r1" }, error: null }) };
                      }
                      if (table === "documents") {
                        return Promise.resolve({
                          data: globalThis.__mockDocuments ?? [{ id: "practice-v1-key", sha256: "abc", pages: 1 }],
                          error: null,
                        });
                      }
                      return {
                        order() {
                          return {
                            order() {
                              return {
                                range: async () => ({ data: globalThis.__mockKeyPages, error: null }),
                              };
                            },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          });
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const mockGlobal = globalThis as Record<string, unknown> & {
  __mockEnv?: Record<string, string | undefined>;
  __mockCorrections?: { course: string; id: string; question_id: string; revision: string }[];
  __mockAdmission?: { admitted: boolean; scope?: string; kind?: string };
  __mockKeyPages?: typeof mockKeyPages;
  __mockDocuments?: { id: string; sha256: string; pages: number }[];
  __mockManifest?: string;
  __mockRevision?: string;
};
mockGlobal.__mockKeyPages = mockKeyPages;
mockGlobal.__mockCorrections = [];

const { validateTutorCitations } = await import("../lib/finals/tutor-output");
const { verifyQuiz } = await import("../lib/chat/quiz-check");
const { verifiedPracticeKeySource } = await import("../lib/finals/corpus");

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

// Practice-key verification with wrapped hyphens (kept-hyphen and stripped-hyphen) and typographic punctuation
const mockScope = {
  course: "test-course",
  data: {
    documents: [{ id: "practice-v1-key", title: "Practice Exam V1 Key", kind: "exam-key", sha256: "abc", pages: 1 }],
  },
} as Parameters<typeof verifiedPracticeKeySource>[0];

const keptHyphenSource = await verifiedPracticeKeySource(
  mockScope,
  { version: "V1", question: "1", wantsKey: true },
  "Give vancomycin as a 1-hour infusion - don't administer as a rapid bolus of 1/2-strength solution.",
);
assert.deepEqual(keptHyphenSource, {
  documentId: "practice-v1-key",
  page: 2,
  label: "Practice Exam V1 Key · p. 2",
});

const strippedHyphenSource = await verifiedPracticeKeySource(
  mockScope,
  { version: "V1", question: "2", wantsKey: true },
  "Review vancomycin-mechanism-ofaction before dosing.",
);
assert.deepEqual(strippedHyphenSource, {
  documentId: "practice-v1-key",
  page: 2,
  label: "Practice Exam V1 Key · p. 2",
});

const mismatchedDoseSource = await verifiedPracticeKeySource(
  mockScope,
  { version: "V1", question: "1", wantsKey: true },
  "Give vancomycin as a 2-hour infusion.",
);
assert.equal(mismatchedDoseSource, undefined);

console.log("Quote quality checks passed.");
