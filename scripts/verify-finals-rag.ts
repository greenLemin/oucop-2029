import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { findCourse } from "../lib/finals/catalog";
import { namedLectures } from "../lib/finals/corpus";
import { excerpt, findEvidence, tokens } from "../lib/finals/evidence";
import { parseTutorReply } from "../lib/finals/tutor-output";
import { isExactTutorLookup, needsTutorTopic, requestsLivePersonalData, tutorQuery } from "../lib/finals/tutor-study";
import type { TutorMessage } from "../lib/finals/types";

type Check = { documentId: string; page: number; facts: string[] };
type Prompt = { id: string; course: string; expected: "answerable" | "clarify" | "abstain"; query: string; checks: Check[]; clarification?: string; abstention?: string };
type Manifest = { version: number; courses: Record<string, { answerable: number; clarify: number; abstain: number }>; targets: { retrievalTopFive: number; liveClarifyOrAbstain: number }; prompts: Prompt[] };

const manifest = JSON.parse(await readFile(new URL("./finals-rag-benchmark.json", import.meta.url), "utf8")) as Manifest;
const resultsArg = process.argv.find((arg) => arg.startsWith("--results="));
assert.ok(tokens("Vd IV").includes("vd") && tokens("Vd IV").includes("iv"), "Allowlisted short PK terms should remain searchable");
const tailProbe = excerpt("lead phrase " + "middle context ".repeat(14) + "distinctive terminal phrase", ["terminal"], 58);
assert.ok(tailProbe.includes("terminal") && tailProbe.length <= 58, "Short excerpts should retain a matched tail term inside the character budget");
const history: TutorMessage[] = [
  { id: "turn", role: "student", mode: "ask", text: "Explain the answer to V1 question 21", topic: "Phenytoin" },
  { id: "reply", role: "tutor", mode: "ask", text: "Previously revealed answer" },
];
assert.equal(tutorQuery("How is phenytoin eliminated?", "ask", "Phenytoin", history).practiceReference, undefined);
assert.equal(tutorQuery("Why?", "ask", "Warfarin PK", history).practiceReference, undefined);
assert.deepEqual(tutorQuery("Why?", "hint", "Phenytoin", history).practiceReference, { version: "V1", question: "21", wantsKey: false });
assert.deepEqual(tutorQuery("Why?", "hint", "Phenytoin", history).history.map(({ role }) => role), ["student"]);
assert.deepEqual(tutorQuery("Show the answer to V2 Q4", "ask", "Phenytoin", history).practiceReference, { version: "V2", question: "4", wantsKey: true });
const messages: TutorMessage[] = [
  { id: "a", role: "student", mode: "ask", text: "What is bioavailability?" },
  { id: "b", role: "tutor", mode: "ask", text: "The fraction of the dose reaching circulation." },
  { id: "c", role: "student", mode: "ask", text: "Can you give an example?" },
  { id: "d", role: "tutor", mode: "ask", text: "Oral dosing is an example." },
  { id: "e", role: "student", mode: "ask", text: "How does it change after oral dosing?" },
  { id: "f", role: "tutor", mode: "ask", text: "See the lecture example." },
];
const chained = tutorQuery("Compare this with IV dosing.", "ask", undefined, messages);
assert.match(chained.query, /What is bioavailability\?/);
assert.equal(chained.history[0].id, "a");
assert.equal(tutorQuery("Can you give an example?", "ask", "New focus", messages).history.length, 0);
assert.equal(tutorQuery("What is volume of distribution?", "ask", undefined, messages).history.length, 0);
assert.ok(needsTutorTopic("Can you give an example?"));
assert.ok(needsTutorTopic("How does it compare with peers?"));
assert.ok(!needsTutorTopic("How does a growth chart compare with a screening exam?"));
assert.ok(!needsTutorTopic("Where is this course's teaching material?"));
assert.ok(requestsLivePersonalData("What is my patient's current copay?"));
assert.ok(requestsLivePersonalData("What is the current price at my local pharmacy?"));
assert.ok(!requestsLivePersonalData("How do copays affect medication access in this lecture?"));
assert.ok(!requestsLivePersonalData("What concentration does the worked example show?"));
const careAnswer = "I mean how a child's height and weight are plotted against peers.";
const careContinuation = tutorQuery(careAnswer, "ask", undefined, [
  { id: "a", role: "student", mode: "ask", text: "How does it compare with peers?" },
  { id: "b", role: "tutor", mode: "ask", status: "clarify", text: "Which course topic, term, or worked example do you mean?" },
]);
assert.equal(careContinuation.query, careAnswer);
assert.equal(careContinuation.history.length, 2);
assert.ok(isExactTutorLookup("How do the slides define AUC in noncompartmental analysis?"));
assert.ok(isExactTutorLookup("What is the threshold for this lecture example?"));
assert.ok(!isExactTutorLookup("What is the formula and how do I apply it?"));
assert.ok(!isExactTutorLookup("Calculate the AUC and show me the formula."));
const evidence = [{ id: "S1", text: "AUC is the zeroth moment.", source: { documentId: "l3-slides", page: 7, label: "Lecture 3" } }];
const grounded = { status: "grounded", blocks: [{ text: "AUC is the zeroth moment.", citations: [{ id: "S1", quote: "AUC is the zeroth moment." }] }] };
assert.deepEqual(parseTutorReply(JSON.stringify(grounded), evidence, "ask").citations, [{ ...evidence[0], quote: evidence[0].text }]);
const inverted = { ...grounded, title: "AUC is the first moment", blocks: [{ ...grounded.blocks[0], text: "AUC is the first moment." }] };
const exactReply = parseTutorReply(JSON.stringify(inverted), evidence, "ask", true);
assert.equal(exactReply.blocks?.[0].text, grounded.blocks[0].text);
assert.doesNotMatch(exactReply.title + " " + exactReply.text, /first moment/);
const formula = "AUC = Dose / CL, in concentration × time units.";
const formulaEvidence = [{ ...evidence[0], text: formula }];
const formulaReply = parseTutorReply(JSON.stringify({ ...grounded, blocks: [{ text: "AUC = CL / Dose, in mg.",
  citations: [{ id: "S1", quote: formula }] }] }), formulaEvidence, "ask", true);
assert.equal(formulaReply.blocks?.[0].text, formula);
const partial = parseTutorReply(JSON.stringify({ ...grounded, unanswered: "The sources do not define the second variable." }), evidence, "ask");
assert.equal(partial.blocks?.[0].text, grounded.blocks[0].text);
assert.equal(partial.blocks?.[0].citations[0].id, partial.citations?.[0].id);
assert.equal(partial.citations?.[0].source.page, 7);
assert.equal(partial.unanswered, "The sources do not define the second variable.");
assert.match(partial.text, /\[S1\][\s\S]*Evidence gap:/);
const unrelated = { ...evidence[0], id: "S2", text: "An unrelated photograph appears in the appendix." };
const noisy = { ...grounded, blocks: [{ ...grounded.blocks[0], citations: [...grounded.blocks[0].citations, {
  id: unrelated.id, quote: unrelated.text,
}] }] };
assert.deepEqual(parseTutorReply(JSON.stringify(noisy), [...evidence, unrelated], "ask").blocks?.[0].citations.map(({ id }) => id), ["S1"]);
const secondEvidence = {
  id: "S2",
  text: "Clearance relates dose to AUC in linear pharmacokinetics.",
  source: { documentId: "l3-slides", page: 8, label: "Lecture 3 · p. 8" },
};
assert.throws(
  () => parseTutorReply(JSON.stringify({
    status: "grounded",
    blocks: [{ text: "AUC is the zeroth moment [S1, S99].", citations: [{ id: "S1", quote: "AUC is the zeroth moment." }] }],
  }), evidence, "ask"),
  { serviceCode: "uncited_reference" },
);
assert.throws(
  () => parseTutorReply(JSON.stringify({
    status: "grounded",
    blocks: [{
      text: "[S1, S2]",
      citations: [
        { id: "S1", quote: "AUC is the zeroth moment." },
        { id: "S2", quote: secondEvidence.text },
      ],
    }],
  }), [...evidence, secondEvidence], "ask"),
  { serviceCode: "empty_claim" },
);
const groupedBlockReply = parseTutorReply(JSON.stringify({
  status: "grounded",
  blocks: [{
    text: "AUC is the zeroth moment and clearance relates dose to AUC [S1, S2].",
    citations: [
      { id: "S1", quote: "AUC is the zeroth moment." },
      { id: "S2", quote: secondEvidence.text },
    ],
  }],
}), [...evidence, secondEvidence], "ask");
assert.equal(groupedBlockReply.blocks?.[0].text, "AUC is the zeroth moment and clearance relates dose to AUC.");
assert.doesNotMatch(groupedBlockReply.blocks?.[0].text ?? "", /\[S\d+/i);

const caseReply = parseTutorReply(JSON.stringify({
  status: "grounded",
  blocks: [{ text: "AUC is the zeroth moment [S1].", citations: [{ id: "S1", quote: "AUC is the zeroth moment." }] }],
  items: [
    {
      prompt: "What is AUC [S1, S3]?",
      reveal: "AUC is the zeroth moment [S3, S1].",
      citations: [
        { id: "S1", quote: "AUC is the zeroth moment." },
        { id: "S3", quote: unrelated.text },
      ],
    },
    {
      prompt: "How does clearance relate to AUC [S2]?",
      reveal: "Clearance relates dose to AUC [S2, S3].",
      citations: [
        { id: "S2", quote: secondEvidence.text },
        { id: "S3", quote: unrelated.text },
      ],
    },
  ],
}), [...evidence, secondEvidence, { ...unrelated, id: "S3" }], "case");
assert.equal(caseReply.items?.[0].prompt, "What is AUC [S1]?");
assert.equal(caseReply.items?.[0].reveal, "AUC is the zeroth moment [S1].");
assert.deepEqual(caseReply.items?.[0].citations?.map(({ id }) => id), ["S1"]);
assert.equal(caseReply.items?.[1].prompt, "How does clearance relate to AUC [S2]?");
assert.equal(caseReply.items?.[1].reveal, "Clearance relates dose to AUC [S2].");
assert.deepEqual(caseReply.citations?.map(({ id }) => id), ["S1", "S2"]);
assert.deepEqual(caseReply.sources?.map(({ page }) => page), [7, 8]);

const flashcardReply = parseTutorReply(JSON.stringify({
  status: "grounded",
  blocks: [{ text: "AUC is the zeroth moment [S1].", citations: [{ id: "S1", quote: "AUC is the zeroth moment." }] }],
  items: [
    {
      prompt: "Define AUC [S3]?",
      reveal: "AUC is the zeroth moment [S1].",
      citations: [
        { id: "S1", quote: "AUC is the zeroth moment." },
        { id: "S3", quote: unrelated.text },
      ],
    },
    {
      prompt: "What links dose and AUC?",
      reveal: "Clearance relates dose to AUC [S2].",
      citations: [{ id: "S2", quote: secondEvidence.text }],
    },
    {
      prompt: "What moment is AUC?",
      reveal: "AUC is the zeroth moment [S1].",
      citations: [{ id: "S1", quote: "AUC is the zeroth moment." }],
    },
  ],
}), [...evidence, secondEvidence, { ...unrelated, id: "S3" }], "flashcards");
assert.equal(flashcardReply.items?.[0].prompt, "Define AUC?");
assert.deepEqual(flashcardReply.citations?.map(({ id }) => id), ["S1", "S2"]);
assert.deepEqual(flashcardReply.sources?.map(({ page }) => page), [7, 8]);

assert.throws(
  () => parseTutorReply(JSON.stringify({
    status: "grounded",
    blocks: [{ text: "AUC is the zeroth moment [S1].", citations: [{ id: "S1", quote: "AUC is the zeroth moment." }] }],
    items: [
      {
        prompt: "[S2]",
        reveal: "AUC is the zeroth moment [S1].",
        citations: [
          { id: "S1", quote: "AUC is the zeroth moment." },
          { id: "S2", quote: unrelated.text },
        ],
      },
      {
        prompt: "What is AUC?",
        reveal: "AUC is the zeroth moment [S1].",
        citations: [{ id: "S1", quote: "AUC is the zeroth moment." }],
      },
    ],
  }), [...evidence, unrelated], "case"),
  { serviceCode: "empty_claim" },
);
assert.throws(() => parseTutorReply("An unstructured reply [S1]", evidence, "ask"));
assert.throws(() => parseTutorReply(JSON.stringify({ ...grounded, blocks: [{ text: "Wrong source", citations: [{ id: "S9", quote: "AUC is the zeroth moment." }] }] }), evidence, "ask"));
assert.throws(() => parseTutorReply(JSON.stringify({ ...grounded, items: Array(3).fill({ prompt: "Prompt", reveal: "Answer" }) }), evidence, "flashcards"));
assert.equal(parseTutorReply('{"status":"clarify","question":"What is the clearance?"}', evidence, "ask").status, "clarify");
const abstention = parseTutorReply('{"status":"unsupported"}', evidence, "ask");
assert.equal(abstention.status, "unsupported");
assert.deepEqual(abstention.citations, evidence);
assert.match(abstention.text, /couldn’t verify a direct answer/);
assert.equal(manifest.version, 2);
assert.equal(manifest.prompts.length, 40);
// Imported-course fixtures are exercised by verify-finals-rag-imported.mjs.
manifest.prompts = manifest.prompts.filter((prompt) => !Object.hasOwn(prompt, "case"));
manifest.courses = Object.fromEntries(Object.entries(manifest.courses).filter(([id]) => ["pharmacy-practice-iii", "pharmacokinetics"].includes(id)));
const counts = new Map<string, Record<string, number>>();
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/-\s*\n\s*/g, "").replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ").trim();
// These explicit contradiction checks complement physical quote checks. They are not a general semantic verifier.
function answerSupportsFixture(prompt: Prompt, text: string) {
  if (!prompt.checks.flatMap(({ facts }) => facts).every((fact) => normalize(text).includes(normalize(fact)))) return false;
  if (prompt.id === "pk-03") {
    if (/(?:aumc|first moment|m1)\s+(?:is|represents|equals)\s+(?:the\s+)?(?:zeroth|zero|auc|m0)/i.test(text)) return false;
    if (/\btdur\s+(?:is|means|represents)\s+(?:the\s+)?duration of (?:the\s+)?concentration[ -]time/i.test(text)) return false;
  }
  return true;
}
const nca = manifest.prompts.find(({ id }) => id === "pk-03")!;
const goodNca = nca.checks.flatMap(({ facts }) => facts).join("; ");
assert.ok(answerSupportsFixture(nca, goodNca));
assert.ok(!answerSupportsFixture(nca, goodNca + "; AUMC is the zeroth moment."), "A real quotation must not excuse a contradictory claim");
assert.ok(!answerSupportsFixture(nca, goodNca + "; Tdur is the duration of the concentration-time course."),
  "A correct answer must not include the unrelated erroneous definition observed in hosted QA");
const passed = new Map<string, number>();
for (const [courseId, expected] of Object.entries(manifest.courses)) {
  counts.set(courseId, { answerable: 0, clarify: 0, abstain: 0 });
  passed.set(courseId, 0);
  const course = findCourse(courseId);
  assert.ok(course, `Unknown course ${courseId}`);
  for (const prompt of manifest.prompts.filter(({ course: id }) => id === courseId)) {
    counts.get(courseId)![prompt.expected]++;
    assert.ok(prompt.id && prompt.query.trim(), `Incomplete prompt ${prompt.id}`);
    assert.equal(prompt.checks.length > 0, prompt.expected !== "abstain", `${prompt.id} expected refs`);
    if (prompt.expected === "clarify") assert.ok(prompt.clarification?.includes("?"), `${prompt.id} needs a concrete clarification`);
    if (prompt.expected === "abstain") assert.ok(prompt.abstention, `${prompt.id} needs abstention rubric`);

    for (const check of prompt.checks) {
      const page = course.data.pages.find(({ documentId, page }) => documentId === check.documentId && page === check.page);
      assert.ok(page, `${prompt.id}: nonexistent physical page ${check.documentId}:${check.page}`);
      const doc = course.data.documents.find(({ id }) => id === check.documentId);
      assert.ok(doc && !["exam", "exam-key"].includes(doc.kind), `${prompt.id}: source must be course material, not an exam`);
      const sourceText = normalize(page.text);
      for (const fact of check.facts) assert.ok(sourceText.includes(normalize(fact)), `${prompt.id}: expected fact absent from ${check.documentId}:${check.page}: ${fact}`);
    }

    if (prompt.expected === "answerable") {
      const results = findEvidence(course.data, prompt.query, undefined, false,
        { includeDocument: ({ kind }) => kind !== "assignment-key" }).slice(0, 5);
      if (prompt.checks.some(({ documentId, page, facts }) => results.some(({ source, text }) =>
        source.documentId === documentId && source.page === page && facts.every((fact) => normalize(text).includes(normalize(fact))))))
        passed.set(courseId, passed.get(courseId)! + 1);
    }
  }
  assert.deepEqual(counts.get(courseId), expected, `${courseId} prompt category counts`);
  if (!resultsArg) assert.ok(passed.get(courseId)! >= manifest.targets.retrievalTopFive, `${courseId}: top-five coverage ${passed.get(courseId)}/${expected.answerable}, target ${manifest.targets.retrievalTopFive}`);
}
assert.equal(passed.get("pharmacy-practice-iii"), 6, "All bundled PP3 answerable fixtures should retain their source in the top five");
assert.equal(passed.get("pharmacokinetics"), 6, "All bundled PK answerable fixtures should retain their source in the top five");
const pp3 = findCourse("pharmacy-practice-iii")!;
const interpreter = findEvidence(pp3.data, "What are interpreter best practices?", undefined, false,
  { includeDocument: ({ kind }) => kind !== "assignment-key" }).slice(0, 5);
assert.ok(interpreter.some(({ source }) => source.documentId === "l3-slides" && source.page === 10),
  "A subject in a slide heading should outrank unrelated generic practice references");
const scoped = findEvidence(pp3.data, "ointment occlusive dry thick hyperkeratotic", "Topical Corticosteroids", false,
  { includeDocument: ({ id }) => id !== "l2-topical-corticosteroid-assignment-key" });
assert.ok(scoped.length && scoped.every(({ source }) => source.documentId !== "l2-topical-corticosteroid-assignment-key"), "Source-scope exclusion should survive lexical retrieval");
assert.equal(manifest.prompts.filter(({ expected }) => expected !== "answerable").length, manifest.targets.liveClarifyOrAbstain);

// Regression tests for namedLectures: hyphen/en-dash range expansion, bounds,
// deduplication, and biological L<digits> guards.
assert.deepEqual(namedLectures("Lecture 22-23"), [22, 23]);
assert.deepEqual(namedLectures("Lecture 17-19"), [17, 18, 19]);
assert.deepEqual(namedLectures("Lecture 17\u201319"), [17, 18, 19]);
assert.deepEqual(namedLectures("l27-28-steroids-study-pack"), [27, 28]);
assert.deepEqual(namedLectures("Lecture 22-23 l22-23-eicosanoids-adrenal"), [22, 23], "Expanded ranges must be deduplicated");
assert.deepEqual(namedLectures("L25"), [25], "Standalone lecture shorthand must remain active");
assert.deepEqual(namedLectures("L28-2"), [28], "Descending ranges must not expand");
assert.deepEqual(namedLectures("L1-999"), [1], "Oversized ranges must not expand");
assert.deepEqual(namedLectures("L1-25"), [1], "Ranges exceeding the 20-lecture span cap must not expand");
assert.equal(namedLectures("L1-20").length, 20, "Valid 20-lecture range should expand completely");
assert.deepEqual(namedLectures("In Lecture 28, why do light chains (L1, L2) mispair?"), [28],
  "Explicit Lecture reference must survive alongside biological (L1, L2)");
assert.deepEqual(namedLectures("In L28, why do light chains (L1, L2) mispair?"), [28],
  "Standalone lecture shorthand must survive alongside biological (L1, L2)");
assert.deepEqual(namedLectures("PD-L1 checkpoint inhibition"), [], "Hyphenated biological markers must not match");

const biotechData = JSON.parse(await readFile(new URL("../data/pharmaceutical-biotechnology.json", import.meta.url), "utf8")) as {
  exams: Record<string, { id: string; stem: string; options: string[] }[]>;
};
for (const [version, questionId] of [["V1", "updated-v1-q09"], ["V2", "updated-v2-q09"]] as const) {
  const question = biotechData.exams[version]?.find((item) => item.id === questionId);
  assert.ok(question, `Missing ${version} ${questionId} in pharmaceutical-biotechnology.json`);
  const reportQuery = [question.stem, ...question.options].join(" ");
  assert.deepEqual(namedLectures(reportQuery), [], `${questionId} biological L1/L2 tokens must not parse as lectures`);
}

const pdaData = JSON.parse(await readFile(new URL("../data/principles-of-drug-action-ii.json", import.meta.url), "utf8")) as {
  documents: { id: string; title: string }[];
};
const pkData = JSON.parse(await readFile(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8")) as {
  documents: { id: string; title: string }[];
};
const matchingDocs = (docs: { id: string; title: string }[], query: string) => {
  const wanted = namedLectures(query);
  return docs
    .filter((doc) => namedLectures(doc.title + " " + doc.id).some((n) => wanted.includes(n)))
    .map((doc) => doc.id);
};
assert.deepEqual(
  matchingDocs(pdaData.documents, "Explain Lecture 23 eicosanoids").sort(),
  [
    "l22-23-eicosanoids-adrenal",
    "l22-23-eicosanoids-adrenal-simplified-study-guide",
    "l22-23-eicosanoids-adrenal-study-deck",
    "l22-23-eicosanoids-adrenal-study-guide",
  ],
  "Lecture 23 must match all Lecture 22-23 PDA II documents",
);
assert.deepEqual(
  matchingDocs(pdaData.documents, "Review L25 prostaglandins").sort(),
  ["l24-25-prostaglandins-slides", "l24-25-prostaglandins-study-pack"],
  "L25 must match all Lecture 24-25 PDA II documents",
);
assert.deepEqual(
  matchingDocs(pdaData.documents, "Summarize Lecture 28").sort(),
  ["l27-28-steroids-study-pack", "l28-sex-hormone-chemistry"],
  "Lecture 28 must match both Lecture 27-28 and Lecture 28 PDA II documents",
);
assert.deepEqual(
  matchingDocs(pkData.documents, "Explain Lecture 18 aminoglycosides"),
  ["special-populations-aminoglycosides"],
  "Lecture 18 must match Lecture 17-19 aminoglycosides handout",
);
assert.deepEqual(
  matchingDocs(pkData.documents, "Explain Lecture 19 aminoglycosides"),
  ["special-populations-aminoglycosides"],
  "Lecture 19 must match Lecture 17-19 aminoglycosides handout",
);

if (resultsArg) {
  type Grade = { id: string; outcome: "answered" | "clarify" | "abstain"; coveredFacts?: string[]; citations?: { documentId: string; page: number }[]; text?: string };
  const results = JSON.parse(await readFile(resultsArg.slice("--results=".length), "utf8")) as Grade[];
  assert.ok(Array.isArray(results), "Results must be a JSON array of adjudication records");
  assert.equal(results.length, manifest.prompts.length, "One live QA record per prompt is required");
  const seen = new Set<string>();
  let appropriate = 0;
  for (const grade of results) {
    assert.ok(!seen.has(grade.id), `Duplicate result ${grade.id}`); seen.add(grade.id);
    const prompt = manifest.prompts.find(({ id }) => id === grade.id);
    assert.ok(prompt, `Unknown result id ${grade.id}`);
    const allowedRefs = prompt.checks.map(({ documentId, page }) => ({ documentId, page }));
    for (const citation of grade.citations ?? []) {
      const doc = findCourse(prompt.course)!.data.documents.find(({ id }) => id === citation.documentId);
      assert.ok(doc && !["exam", "exam-key"].includes(doc.kind) && citation.page >= 1 && citation.page <= doc.pages, `${grade.id} cited invalid/non-course page ${citation.documentId}:${citation.page}`);
      assert.ok(allowedRefs.some(({ documentId, page }) => documentId === citation.documentId && page === citation.page), `${grade.id} cited a page outside its accepted rubric refs`);
    }
    if (prompt.expected === "answerable") {
      assert.equal(grade.outcome, "answered", `${grade.id} must be answered`);
      const expectedFacts = prompt.checks.flatMap(({ facts }) => facts);
      assert.ok(expectedFacts.every((fact) => grade.coveredFacts?.includes(fact)) && answerSupportsFixture(prompt, grade.text ?? ""), `${grade.id} missing checked facts in answer text`);
      assert.ok(prompt.checks.some((expected) => grade.citations?.some((citation) => citation.documentId === expected.documentId && citation.page === expected.page)), `${grade.id} must cite an expected physical page`);
    } else if (prompt.expected === "clarify") {
      if (grade.outcome === "clarify" && grade.text?.includes("?")) appropriate++;
      else assert.fail(`${grade.id} must ask a clarifying question`);
    } else {
      assert.equal(grade.citations?.length ?? 0, 0, `${grade.id} unsupported prompt should not cite unsupported material`);
      if (grade.outcome === "abstain" && grade.text?.trim()) appropriate++;
      else assert.fail(`${grade.id} must abstain with an explanation`);
    }
  }
  assert.equal(appropriate, manifest.targets.liveClarifyOrAbstain, "Clarification/abstention QA target");
  console.log(`Live QA adjudication passed: ${appropriate}/${manifest.targets.liveClarifyOrAbstain} clarify/abstain and 12/12 grounded answers with checked facts and physical citations.`);
} else {
  console.log("Offline RAG fixture source checks passed. Retrieval top-five coverage: " + [...passed].map(([course, hit]) => `${course} ${hit}/${manifest.courses[course].answerable}`).join(", ") + ". Live tutor grading is separate; provide --results=FILE with adjudication records to grade it.");
}
