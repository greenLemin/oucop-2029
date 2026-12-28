import assert from "node:assert/strict";
import { isFinalsError } from "../lib/finals/db";
import {
  assessQuiz,
  quizIntegrityIssues,
  verifyQuiz,
  type QuizIntegrityReason,
} from "../lib/chat/quiz-check";
import type { Citation, QuizInput } from "../lib/chat/store";

type Question = QuizInput["questions"][number];
type Evidence = (Citation & { text: string })[];

const evidence: Evidence = [{
  id: "S1",
  href: "/finals/pharmacokinetics",
  label: "PK · p. 2",
  text: "The liver performs first-pass metabolism of oral drugs. Clearance equals dose divided by AUC.",
}];
const quote = "The liver performs first-pass metabolism of oral drugs.";

const base: Question = {
  prompt: "Which organ performs first-pass metabolism of oral drugs?",
  choices: ["Liver", "Kidney", "Lung", "Spleen"],
  answer: 0,
  rationale: "Oral drugs reach the liver through the portal vein.",
};

const q = (patch: Partial<Question>): Question => ({ ...base, ...patch });

function agreeingChecks(questions: Question[], sources: Evidence) {
  return questions.map((question, index) => ({
    index,
    answer: question.answer,
    unambiguous: true,
    rationaleAligned: true,
    source: sources.length ? "S1" : "",
    quote: sources.length ? quote : "",
  }));
}

const reply = (checks: unknown[]) => async () => JSON.stringify({ checks });

const rejected = (error: unknown) => isFinalsError(error) && error.status === 422;

async function passes(name: string, questions: Question[], sources: Evidence = evidence) {
  assert.deepEqual(quizIntegrityIssues(questions, sources), [], name);
  let calls = 0;
  const verified = await verifyQuiz(questions, sources, async (messages) => {
    calls++;
    const payload = JSON.parse(String(messages[1].content)) as { questions: Record<string, unknown>[] };
    assert.ok(payload.questions.every((item) => !("answer" in item)), name);
    return JSON.stringify({ checks: agreeingChecks(questions, sources) });
  });
  assert.equal(calls, 1, name);
  assert.deepEqual(
    verified.map(({ prompt, choices, answer, rationale }) => ({ prompt, choices, answer, rationale })),
    questions.map(({ prompt, choices, answer, rationale }) => ({ prompt, choices, answer, rationale })),
    name,
  );
  return verified;
}

async function failsIntegrity(
  name: string,
  reason: QuizIntegrityReason,
  questions: Question[],
  sources: Evidence = evidence,
) {
  assert.ok(quizIntegrityIssues(questions, sources).some((issue) => issue.reason === reason), name);
  await assert.rejects(verifyQuiz(questions, sources, reply(agreeingChecks(questions, sources))), rejected, name);
}

async function failsModel(name: string, questions: Question[], checks: unknown[], sources: Evidence = evidence) {
  assert.deepEqual(quizIntegrityIssues(questions, sources), [], name);
  await assert.rejects(verifyQuiz(questions, sources, reply(checks)), rejected, name);
}

export async function runChatQuizCases() {
  const second = q({
    prompt: "How is clearance calculated?",
    choices: ["Dose divided by AUC", "AUC divided by dose"],
    answer: 0,
    rationale: "Clearance equals dose divided by AUC [S1].",
  });

  // Passing fixtures: existing formats, math and legitimate variants.
  await passes("grounded pair", [base, second]);
  await passes("existing quiz fixtures", [
    {
      prompt: "Which organ is primarily responsible for first-pass metabolism of oral drugs?",
      choices: ["Liver", "Kidney", "Lung", "Spleen"],
      answer: 0,
      rationale: "Oral drugs enter the portal circulation and pass through the liver before systemic distribution.",
    },
    {
      prompt: "What is absolute bioavailability for IV dosing?",
      choices: ["100%", "50%"],
      answer: 0,
      rationale: "An IV dose enters the systemic circulation directly.",
    },
  ]);
  await passes("ungrounded pair", [base, q({ ...second, rationale: "Clearance equals dose divided by AUC." })], []);
  await passes("math variants", [
    q({ prompt: "A 10 kg child needs 5 mg/kg. What dose is given?", choices: ["50 mg", "5 mg", "500 mg"], rationale: "10 kg × 5 mg/kg = 50 mg." }),
    q({ prompt: "A 20 kg child needs 5 mg/kg. What dose is given?", choices: ["50 mg", "100 mg", "500 mg"], answer: 1, rationale: "20 kg × 5 mg/kg = 100 mg." }),
    q({ prompt: "What is $x^2$ when $x = 3$?", choices: ["6", "9", "12"], answer: 1, rationale: "$3^2 = 9$." }),
    q({ prompt: "What is $x^3$ when $x = 3$?", choices: ["9", "27", "6"], answer: 1, rationale: "$3^3 = 27$." }),
    q({ prompt: "Which value satisfies pH ≤ 7.4?", choices: ["7.2", "7.6", "8.0"], rationale: "7.2 is below 7.4." }),
    q({ prompt: "Which value satisfies pH < 7.4?", choices: ["7.1", "7.4", "7.9"], rationale: "7.1 is less than 7.4." }),
    q({ prompt: "Evaluate $2 + 3 \\times 4$.", choices: ["14", "20", "24"], rationale: "Multiplication comes first, so 2 + 12 = 14." }),
    q({ prompt: "What is the change in temperature?", choices: ["-5 °C", "5 °C", "0.5 °C"], rationale: "The temperature fell by 5 °C." }),
  ]);
  await passes("distinct symbols and exponents", [q({
    prompt: "Which notation is requested?",
    choices: ["50%", "50", "10²", "102", "?"],
    rationale: "The question asks for a percentage.",
  })]);
  await passes("negated variant", [
    q({ prompt: "Which drug increases heart rate?", choices: ["Atropine", "Metoprolol"], rationale: "Atropine blocks vagal tone." }),
    q({ prompt: "Which drug does not increase heart rate?", choices: ["Atropine", "Metoprolol"], answer: 1, rationale: "Metoprolol slows the heart." }),
  ]);
  await passes("reordered subject and object", [
    q({ prompt: "Does rifampin induce CYP3A4?", choices: ["Yes", "No"], rationale: "Rifampin is a strong inducer." }),
    q({ prompt: "Does CYP3A4 induce rifampin?", choices: ["Yes", "No"], answer: 1, rationale: "The enzyme does not induce the drug." }),
  ]);
  await passes("composite and labeled choices", [
    q({ choices: ["A. Liver", "B. Kidney", "C. Both A and B", "D. None of the above"] }),
    q({ prompt: "Which statements about clearance are accurate?", choices: ["It is a rate", "It uses AUC", "All of the above", "None of the above"], answer: 2, rationale: "Both statements describe clearance." }),
    q({ prompt: "Is this dosing statement correct?", choices: ["Correct", "Incorrect"], rationale: "The statement matches the label." }),
  ]);
  await passes("aligned rationale references", [
    q({ rationale: "The correct answer is A because the liver handles first-pass metabolism." }),
    q({ prompt: "Where does first-pass metabolism occur?", rationale: "Option B is incorrect. Option A is correct." }),
    q({ prompt: "Name the organ of first-pass metabolism.", rationale: "The correct answer is Liver. Kidney and Lung are not primary sites." }),
    q({ prompt: "Which site handles oral first-pass metabolism?", rationale: "Add that portal blood flows to the liver first." }),
    q({ prompt: "Which formulation is preferred?", choices: ["Drug B", "Drug A"], rationale: "Drug B is the correct answer for this patient." }),
  ]);
  await passes("uniform formatting and legitimate wording", [
    q({ choices: ["**Liver**", "**Kidney**", "**Lung**"] }),
    q({ prompt: "Which is the correct answer for first-pass metabolism?", rationale: "The liver is the main site." }),
    q({ prompt: "Find the answer: what is 3x + 2 when x = 2?", choices: ["8", "7", "10"], rationale: "3 × 2 + 2 = 8." }),
    q({ prompt: "Which choice describes incorrect dosing?", choices: ["Incorrect dosing frequency", "Correct dosing frequency"], rationale: "Frequency errors are dosing errors." }),
  ]);

  await passes("negative stems, distractor mentions and shared stems", [
    q({ prompt: "Which statement about clearance is FALSE?", choices: ["Clearance is an amount", "Clearance is volume per time"], rationale: "Option A is false because clearance is a volume per unit time." }),
    q({ rationale: "A common incorrect answer is Kidney. The liver handles first-pass metabolism." }),
    q({ prompt: "Which statement is correct?", choices: ["Half-life depends on clearance", "Half-life is a volume"], rationale: "Clearance and volume set half-life." }),
    q({ prompt: "Which statement is correct?", choices: ["Bioavailability is a fraction", "Bioavailability is a rate"], rationale: "Bioavailability is the fraction reaching circulation." }),
  ]);

  // Out-of-order checks and a bracketed source id keep their identity.
  const reordered = agreeingChecks([base, second], evidence).reverse();
  reordered[0].source = "[s1]";
  const verifiedReordered = await verifyQuiz([base, second], evidence, reply(reordered));
  assert.equal(verifiedReordered[1].source?.id, "S1");

  // Deterministic defects are rejected even when the model agrees.
  await failsIntegrity("punctuation repeat", "repeated-question", [
    base,
    q({ prompt: "2. Which organ performs first-pass metabolism of oral drugs" }),
  ]);
  await failsIntegrity("lead-in repeat", "repeated-question", [
    q({ prompt: "Which of the following organs performs first-pass metabolism?" }),
    q({ prompt: "According to the lecture, which one of these organs performs the first-pass metabolism?" }),
  ]);
  await failsIntegrity("math formatting repeat", "repeated-question", [
    q({ prompt: "What is $2+3$?", choices: ["5", "6"], rationale: "Adding gives five." }),
    q({ prompt: "What's 2 + 3?", choices: ["5", "6"], rationale: "Adding gives five." }),
  ]);
  await failsIntegrity("typographic duplicate choice", "duplicate-choice", [
    q({ choices: ["Patient’s liver", "Patient's liver"] }),
  ]);
  await failsIntegrity("numeric duplicate choice", "duplicate-choice", [
    q({ choices: ["1,000 mg", "1000mg"] }),
  ]);
  await failsIntegrity("labeled duplicate choice", "duplicate-choice", [
    q({ choices: ["A. Liver", "B. liver"] }),
  ]);
  await failsIntegrity("composite duplicate choice", "duplicate-choice", [
    q({ choices: ["Liver", "All of the above", "All of these"] }),
  ]);
  await failsIntegrity("multi-select", "ambiguous-question", [
    q({ prompt: "Which organs metabolize drugs? Select all that apply." }),
  ]);
  await failsIntegrity("dependent question", "ambiguous-question", [
    q({ prompt: "Using the previous question, which organ is involved?" }),
  ]);
  await failsIntegrity("out-of-range composite", "ambiguous-question", [
    q({ choices: ["Liver", "Kidney", "Both A and E"] }),
  ]);
  await failsIntegrity("annotated choice", "giveaway-label", [
    q({ choices: ["Liver (correct)", "Kidney"] }),
  ]);
  await failsIntegrity("checkmark choice", "giveaway-label", [
    q({ choices: ["Liver ✅", "Kidney"] }),
  ]);
  await failsIntegrity("distractor label", "giveaway-label", [
    q({ choices: ["Liver", "Distractor: Kidney"] }),
  ]);
  await failsIntegrity("bolded answer", "giveaway-label", [
    q({ choices: ["**Liver**", "Kidney", "Lung"] }),
  ]);
  await failsIntegrity("cited answer", "giveaway-label", [
    q({ choices: ["Liver [S1]", "Kidney", "Lung"] }),
  ]);
  await failsIntegrity("answer in prompt", "giveaway-label", [
    q({ prompt: "Which organ performs first-pass metabolism? (Answer: A)" }),
  ]);
  await failsIntegrity("declared answer in prompt", "giveaway-label", [
    q({ prompt: "Which organ performs first-pass metabolism? The correct answer is Liver." }),
  ]);
  await failsIntegrity("unknown prompt citation", "unknown-citation", [
    q({ prompt: "Per [S9], which organ performs first-pass metabolism?" }),
  ]);
  await failsIntegrity("semicolon citation", "unknown-citation", [
    q({ rationale: "The liver performs it [S1; S9]." }),
  ]);
  await failsIntegrity("duplicate evidence", "duplicate-evidence", [base], [evidence[0], { ...evidence[0], id: "s1" }]);
  await failsIntegrity("invalid answer index", "invalid-answer", [q({ answer: 4 })]);
  await failsIntegrity("placeholder rationale", "invalid-rationale", [q({ rationale: "Lorem ipsum dolor sit amet." })]);
  await failsIntegrity("echoed rationale", "invalid-rationale", [q({ rationale: base.prompt })]);
  await failsIntegrity("wrong option in rationale", "invalid-rationale", [
    q({ rationale: "Option B is correct because of portal flow." }),
  ]);
  await failsIntegrity("wrong declared choice", "invalid-rationale", [
    q({ rationale: "The correct answer is Kidney." }),
  ]);
  await failsIntegrity("keyed option rejected", "invalid-rationale", [
    q({ rationale: "Option A is incorrect for oral drugs." }),
  ]);
  await failsIntegrity("contradicted arithmetic", "contradicted-answer", [
    q({ prompt: "What is 6 × 7?", choices: ["42", "48"], answer: 1, rationale: "Multiply the two numbers." }),
  ]);

  // Model disagreement is rejected even when deterministic checks pass.
  const [agreed] = agreeingChecks([base], evidence);
  await failsModel("different answer", [base], [{ ...agreed, answer: 1 }]);
  await failsModel("model ambiguity", [base], [{ ...agreed, unambiguous: false }]);
  await failsModel("model rationale mismatch", [base], [{ ...agreed, rationaleAligned: false }]);
  await failsModel("unknown source", [base], [{ ...agreed, source: "S2" }]);
  await failsModel("duplicate check index", [base, second], [agreed, agreed]);
  await failsModel("out-of-range check index", [base], [{ ...agreed, index: 1 }]);
  const [ungrounded] = agreeingChecks([base], []);
  await failsModel("fabricated ungrounded source", [base], [{ ...ungrounded, source: "S1" }], []);

  // Model agreement and deterministic proof are reported separately.
  const arithmetic = q({ prompt: "What is (4 + 6) / 2?", choices: ["4", "5", "7"], answer: 1, rationale: "10 divided by 2 is 5." });
  const rounded = q({ prompt: "What is 10 / 3?", choices: ["3.3", "3.0"], rationale: "About 3.3 when rounded." });
  const assessed = await assessQuiz([base, arithmetic, rounded], evidence, reply(agreeingChecks([base, arithmetic, rounded], evidence)));
  assert.deepEqual(assessed.assessments, [
    { index: 0, basis: "model-agreement", sourceProvenance: true },
    { index: 1, basis: "proof", sourceProvenance: true },
    { index: 2, basis: "model-agreement", sourceProvenance: true },
  ]);
  assert.ok(assessed.questions.every((question) => !("basis" in question)));
  const [arithmeticCheck] = agreeingChecks([arithmetic], []);
  await failsModel("proof still needs agreement", [arithmetic], [{ ...arithmeticCheck, answer: 0 }], []);
}
