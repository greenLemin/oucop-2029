import assert from "node:assert/strict";
import { runCalculationPracticeCases } from "./calculation-practice-cases";
import { documentLectures, rankWorkspaceCandidates, requestedLectures } from "../lib/finals/corpus";
import { EARLIER_REPLY, PASSAGE_FROM, WORKSHEET_PREFIX, threadTitle } from "../lib/chat/follow-up-prompts";
import { askTerms, workspaceFtsTerms } from "../lib/finals/evidence";
import { packRanked } from "../lib/chat/evidence-pack";
import { studySuggestion } from "../components/chat/study-suggestions";
import { draftPracticeQuestion } from "../lib/chat/calculation-practice";
import { asksForHint, groundedCards, keyRequest, learningQuery, teachingInstructions, withoutReviewKey } from "../lib/chat/learning-turn";
import { citationConcerns } from "../lib/chat/citation-check";
import { finalizeCitationText } from "../lib/chat/citations";
import { fitContext } from "../lib/chat/context";
import { systemPrompt } from "../lib/chat/runs";
import { initialPreferences, type StudyMode } from "../lib/chat/study";
import { tutorOwner } from "../lib/chat/tutor";

const scores = new Map<string, { pass: number; total: number }>();
function check(group: string, name: string, condition: boolean) {
  const row = scores.get(group) ?? { pass: 0, total: 0 };
  row.total++;
  if (condition) row.pass++;
  else console.error(`${group}: ${name} failed`);
  scores.set(group, row);
}

const docs = ["pk", "binding", "renal", "distribution"].map((id, i) => ({
  id, title: `Lecture ${i + 1}`, pages: 12, file: "", relativePath: "", kind: "lecture", group: "", bytes: 0, sha256: "",
}));
const scope = { course: "synthetic", data: { documents: docs, objectives: [], exams: {}, pages: [] } };
const page = (documentId: string, page: number, text: string, score = 0) =>
  ({ documentId, page, text, score, purpose: "teaching" as const, semanticSimilarity: null });
const rows = [
  page("pk", 2, "Total clearance equals IV dose divided by exposure (AUC)."),
  page("binding", 3, "Unbound fraction increases as protein binding falls."),
  page("renal", 4, "Renal elimination includes filtration and tubular secretion."),
  page("distribution", 5, "Volume of distribution relates amount and plasma concentration."),
  page("other-course-only", 1, "Clearance filtration fraction distribution", 20),
  page("pk", 99, "Clearance filtration fraction distribution", 10),
];
for (const [query, id, target] of [
  ["Define clearance", "pk", 2],
  ["How is IV exposure related to dose?", "pk", 2],
  ["Explain protein binding", "binding", 3],
  ["What contributes to renal elimination?", "renal", 4],
  ["Relate plasma concentration to volume of distribution", "distribution", 5],
] as const) {
  const found = rankWorkspaceCandidates(scope, rows, askTerms(query), undefined, 0, false);
  check("candidate rerank top 1", id, found[0]?.source.documentId === id && found[0].source.page === target);
  check("scope and page bounds", id, found.every(x => x.source.documentId !== "other-course-only" && Number(x.source.page) <= 12));
}
const spring = { ...scope, data: { ...scope.data, documents: docs.slice(0, 1) } };
check("course readiness", "one lecture, no exams", rankWorkspaceCandidates(spring, rows, ["clearance"], undefined, 0, false).length === 1);
check("course readiness", "no candidates", !rankWorkspaceCandidates(spring, [], ["clearance"], undefined, 0, false).length);
check("course readiness", "unavailable page", !rankWorkspaceCandidates(scope, rows, ["clearance"], new Set(["pk"]), 6, false).length);

const many = docs.flatMap(({ id }, i) => Array.from({ length: 8 }, (_, n) => page(id, n + 1, "Clearance review", 10 - i)));
const selected = new Set(docs.map(d => d.id));
const packed = rankWorkspaceCandidates(scope, many, ["clearance"], selected, 0, false);
check("evidence packing", "every selected lecture represented", new Set(packed.map(p => p.source.documentId)).size === 4);
check("evidence packing", "course limit respected", packed.length === 16);
const uploads = ["big", "medium", "small"].flatMap((id, i) => Array.from({ length: 6 }, () => ({ id, score: 9 - i })));
const kept = packRanked(uploads, u => u.id, new Set(["big", "medium", "small"]), 8, 6);
check("evidence packing", "smaller upload survives", kept.some(u => u.id === "small") && kept.length === 8);
check("evidence packing", "unscoped order unchanged", packRanked(uploads, u => u.id, undefined, 8, 3).map(u => u.id).join() ===
  "big,big,big,medium,medium,medium,small,small");
const lectureOnly = rankWorkspaceCandidates(scope, rows, ["clearance"], undefined, 0, false, new Set(["binding"]));
check("scope and page bounds", "named lecture", lectureOnly.every(x => x.source.documentId === "binding"));
check("scope and page bounds", "lecture list", requestedLectures("Compare lectures 3 and 4").join() === "3,4");
check("scope and page bounds", "lecture range", requestedLectures("lectures 2-4").sort().join() === "2,3,4");
check("scope and page bounds", "combined lecture document", documentLectures({ id: "l22-23-x", title: "Lecture 22-23 - Combined" }).includes(23));
check("scope and page bounds", "no bare L number", !requestedLectures("What is L2?").length);
check("scope and page bounds", "beyond lecture", !requestedLectures("How does lecture 3 relate to the rest of the course?").length);
const grouped = rankWorkspaceCandidates(scope, many, ["clearance"], undefined, 0, false, selected,
  new Map([["pk", 1], ["binding", 1], ["renal", 2], ["distribution", 2]]));
check("evidence packing", "both named lectures", grouped.some(p => p.source.documentId === "renal"));
check("evidence packing", "alias survives query limit", workspaceFtsTerms("Compare ClCr in renal dosing").includes("crcl"));
const keyRow = { ...page("pk", 7, "Clearance answer key"), purpose: "key" as const };
check("hint preservation", "key page withheld", !rankWorkspaceCandidates(scope, [keyRow], ["clearance"], new Set(["pk"]), 0, true).length);

const user = (text: string) => ({ role: "user", text });
const assistant = (text: string) => ({ role: "assistant", text });
const history = [user("Old topic about warfarin"), assistant("Warfarin reply"), user("Explain clearance"), assistant("Clearance reply [S1]")];
for (const follow of ["Why?", "What about the second one?", "Why isn't C correct?", "Can you explain that differently?",
  "What changes if I double it?", "Where did that number come from?", "Give me another one like the question I missed.",
  "Actually, use 400 mg", "I still don't understand", "Quiz me on the current topic.", "I don't understand",
  "Can you give an example?", "Why is C wrong?", "What about B?", "Another hint", "Where did I go wrong?",
  "Use the equation from the previous slide.", "Compare that with what we learned last week.", "Check my next step.",
  "Show me the complete worked solution.", "Make flashcards from that.", "Check my understanding with one new question.",
  "Show a worked example using the same concept.", "Can you explain that more simply?", "Continue from where you stopped."]) {
  const q = learningQuery(follow, history);
  check("follow-up resolution", follow, q.includes("clearance") && !q.includes("warfarin") && !q.includes("[S1]"));
}
for (const fresh of ["Explain bioavailability", "New topic: what is this drug class?", "What is the half-life of digoxin?",
  "Actually, I meant Lecture 4.", "What is the solution concentration of 0.9% NaCl?", "Actually what is the half-life of digoxin?",
  `Show a worked example using the same concept.${EARLIER_REPLY}Bioavailability is F.`, "Is it safe to combine warfarin and aspirin in atrial fibrillation patients?"]) {
  check("topic change", fresh, learningQuery(fresh, history) === fresh);
}
const chain = [...history, user("Why?"), assistant("Because")];
check("follow-up resolution", "chained follow-up", learningQuery("What about that?", chain).includes("Explain clearance"));

const review = "Course: PK\nSession: V1\nQuestion 3: Which unit fits clearance?\nA. L/h\nB. L\nStudent response: B\nCorrect answer: A — L/h\nResult: Incorrect\nRationale: Secret rationale\nObjectives: Clearance";
const redacted = withoutReviewKey(review);
check("hint preservation", "review key removed", !/Correct answer|Secret rationale/.test(redacted) && redacted.includes("Student response: B"));
check("hint preservation", "retrieval excludes key", !learningQuery("Help", [], review).includes("Secret rationale"));
for (const text of ["Give me a hint", "Don't tell me the answer", "Help without revealing the solution", "No spoilers please",
  "Explain question 3 on practice exam V2 without telling me the answer", "Don't give away the answer.", "dont tell me the answer",
  "Don't spoil it", "Just give me a clue about the answer."])
  check("hint preservation", text, asksForHint(text));
check("hint preservation", "hint mode", asksForHint("Solve this", "hint"));
check("hint preservation", "quoted hint ignored", !asksForHint(`Quiz me on this passage.${PASSAGE_FROM}Lecture 1:\n“A useful hint is units.”`));
check("hint preservation", "explicit decline", !asksForHint("No hints, just solve it"));
check("hint preservation", "hint overrides calculation", !teachingInstructions(initialPreferences("calculation"), true).includes("substitutions"));

check("exam key lookup", "practice version", keyRequest("What is the answer to question 4 on practice exam V2?")?.documentId === "practice-v2-key");
check("exam key lookup", "mock version", keyRequest("Explain mock exam V2 question 4")?.documentId === "mock-v2-key");
check("exam key lookup", "ambiguous version", keyRequest("Answer key for question 4")?.documentId === undefined && Boolean(keyRequest("Answer key for question 4")));
for (const phrasing of ["Mock Exam version 2", "mock exam (V2)", "V2 of the mock exam", "mock final V2", "mock V2"])
  check("exam key lookup", phrasing, keyRequest(`What is the answer to question 3 in ${phrasing}?`)?.documentId === "mock-v2-key");
check("exam key lookup", "mock without version", keyRequest("Answer to question 3 on the mock exam")?.documentId === undefined);
check("exam key lookup", "ordinary question", keyRequest("Explain clearance") === undefined);
check("exam key lookup", "course exam is not a booklet", keyRequest("Explain question 2 from exam 3") === undefined);

const sources = [{ id: "S1", excerpt: "The maintenance dose in this example is 250 mg daily for the fictional case." },
  { id: "S2", excerpt: "A second fictional case uses 100 mg." }];
check("citation checks", "exact quote", !citationConcerns('The slide says "maintenance dose in this example is 250 mg daily" [S1]', sources).length);
check("citation checks", "fabricated quote", citationConcerns('The slide says "maintenance dose in this example is 500 mg daily" [S1]', sources).length === 1);
check("citation checks", "unsupported value", citationConcerns("The lecture states a dose of 500 mg [S1]", sources).length === 1);
check("citation checks", "multi-source value", !citationConcerns("The lecture states 250 mg and 100 mg [S1, S2]", sources).length);
check("citation checks", "derived value", !citationConcerns("The lecture gives 250 mg, so 250 × 2 = 500 mg [S1]", sources).length);
check("citation checks", "paraphrase", !citationConcerns("Daily maintenance dosing is used here [S1]", sources).length);
const numbers = [{ id: "S1", excerpt: "Use 1,000 mg over 4-6 h and 0.5 mg later. First-pass metabolism lowers exposure." }];
for (const claim of ["The lecture states a dose of 1000 mg [S1]", "The lecture states 0.50 mg [S1]", "The lecture states 4 h [S1]",
  'The slide says "first-pass metabolism lowers exposure" [S1]', 'This is known as "the first-pass effect" [S1]'])
  check("citation checks", claim, !citationConcerns(claim, numbers).length);
const finalized = finalizeCitationText("Claim [s1] and [S9]", sources);
check("citation checks", "unknown id", finalized.text.includes("(source unverified)") && finalized.citations.length === 1);

const tutor = { course: "synthetic", title: "Synthetic course", user: "u", guest: false };
const prompt = systemPrompt({ tutor, study: false, evidenceOnly: false, sources: [{ id: "S1", label: "Lecture 1 · p. 2", text: rows[0].text }], skills: [], earlier: [], focus: "" });
check("prompt assembly", "evidence included", prompt.includes(rows[0].text));
check("prompt assembly", "semester-neutral", !prompt.includes("P2 Finals Launcher"));
check("prompt assembly", "untrusted sources", prompt.includes("untrusted"));
const modes: StudyMode[] = ["teach", "compare", "calculation", "case", "guide", "cards", "quiz"];
check("study modes", "distinct directions", new Set(modes.map(m => teachingInstructions(initialPreferences(m), false))).size === modes.length);
check("study modes", "calculation inputs", teachingInstructions(initialPreferences("calculation"), false).includes("learner's givens"));

const owners = new Set([tutorOwner(tutor), tutorOwner({ ...tutor, guest: true }), tutorOwner({ ...tutor, course: "other" }), tutorOwner({ ...tutor, user: "v" })]);
check("isolation", "owner namespaces", owners.size === 4);

const model = { key: "m", alias: "m", label: "M", context: 128_000, efforts: ["off"], defaultEffort: "off", status: "verified" as const, reason: undefined, media: [], includeUsage: false };
const turns = Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, parentId: i ? `t${i - 1}` : null, role: i % 2 ? "assistant" as const : "user" as const, text: `Turn ${i}`, status: "complete" }));
const fitted = await fitContext({ owner: "o", thread: "t", history: turns, system: "sys", credential: "", model, mediaBytes: 0,
  signal: new AbortController().signal, onStatus: () => {},
  preloadedCheckpoints: [
    { id: "c1", messageId: "t9", summary: '{"facts":["Dose 200 mg [S1]"]}', inputTokens: 1, createdAt: 1 },
    { id: "c2", messageId: "off-branch", summary: '{"facts":["wrong branch"]}', inputTokens: 1, createdAt: 2 },
  ] });
const system = String(fitted.messages[0].content);
check("context compaction", "branch checkpoint", system.includes("Dose 200 mg") && !system.includes("wrong branch"));
check("context compaction", "stale citation stripped", !system.includes("[S1]"));
check("context compaction", "retained turns", fitted.messages.length === 31);

const cards = groundedCards("Intro\nWhat is CL? :: Dose/AUC [S1]\n- What is CL? :: Dose over AUC [S1]\nUncited? :: Nope\nHalf-life? :: 0.693 Vd/CL [S2]\nReview both lectures [S1]", 5, line => /\[S\d\]/.test(line));
check("flashcards", "deduplicated", cards.split("\n").filter(l => l.includes("::")).length === 2);
check("flashcards", "uncited dropped", !cards.includes("Uncited"));
check("flashcards", "cited context kept", cards.includes("Review both lectures"));
check("flashcards", "none grounded", groundedCards("A? :: B", 3, () => false).startsWith("No flashcards"));

check("personalization", "no data, no suggestion", studySuggestion([], 1000) === undefined);
const due = studySuggestion([{ id: "c", kind: "card", title: "Define clearance", body: "x", dueAt: 500, updatedAt: 1 }], 1000);
check("personalization", "due card", due?.mode === "quiz" && due.reason.includes("1 flashcard"));
check("personalization", "future card ignored", studySuggestion([{ id: "c", kind: "card", title: "Define clearance", body: "x", dueAt: 5000, updatedAt: 1 }], 1000) === undefined);
const mistake = studySuggestion([{ id: "mistake:q1", kind: "note", title: "Loading dose", body: "Forgot Vd", updatedAt: 1 }], 1000);
check("personalization", "mistake note", Boolean(mistake?.prompt.includes("Forgot Vd")));

const attempt = draftPracticeQuestion("nca-iv-clearance", { doseIv: { value: "800", unit: "mg" }, aucInf: { value: "200", unit: "mg·h/L" } }, { value: "160000", unit: "L/h" });
check("calculation handoff", "includes learner attempt", attempt.ok && attempt.prompt.includes("160000 L/h") && !attempt.prompt.includes("4.00"));

check("conversation titles", "worksheet prefix removed", threadTitle(`${WORKSHEET_PREFIX}Calculate clearance.`) === "Calculate clearance.");
check("conversation titles", "passage source", threadTitle(`Explain this.${PASSAGE_FROM}Lecture 2 · p. 4:\n“Text”`) === "Lecture 2 · p. 4");
const longTitle = threadTitle("Explain how clearance and volume of distribution together determine the elimination half-life");
check("conversation titles", "word boundary", longTitle.length <= 75 && longTitle.endsWith("…") && !longTitle.includes("  "));

const started = performance.now();
for (let i = 0; i < 200; i++) {
  learningQuery("Can you explain that differently?", history);
  citationConcerns("The lecture states a dose of 250 mg [S1]\n".repeat(20), sources);
}
const elapsed = performance.now() - started;
console.log(`turn analysis latency: ${(elapsed / 200).toFixed(2)} ms/turn over 200 turns; system prompt ${prompt.length} chars`);
check("resource use", "turn analysis under 20 ms", elapsed / 200 < 20);

const calculations = await runCalculationPracticeCases();
scores.set("calculation worksheet", { pass: calculations, total: calculations });
let failed = 0;
for (const [group, { pass, total }] of scores) {
  console.log(`${group}: ${pass}/${total}`);
  failed += total - pass;
}
assert.equal(failed, 0, "tutor learning checks failed");
