import assert from "node:assert/strict";
import {
  coverageLimitation,
  coveragePreview,
  difficultyBrief,
  intendedDifficulty,
  mcqOptionWidth,
  multipleChoiceObjectiveTargets,
} from "../lib/finals/assessment-blueprint";
import { fieldCorrect } from "../lib/finals/answers";
import { applyBlueprintPreset } from "../lib/finals/exam-builder-state";
import { balancedObjectiveTargets } from "../lib/finals/custom-types";
import { findCourse } from "../lib/finals/catalog";
import {
  foldChoice,
  inspectMcqItem,
  isNovelStem,
  quoteConflictsWithDistractor,
  shuffleChoices,
  stemWords,
} from "../lib/finals/item-quality";
import { MASTERY_MIN_ANSWERS, objectiveStatus } from "../lib/finals/objectives-mastery";
import { shuffleQuizQuestion } from "../lib/chat/quiz-shuffle";
import type { CourseData, Objective } from "../lib/finals/types";

const valid = {
  stem: "Which organ performs first-pass metabolism of orally absorbed drugs?",
  options: ["Liver", "Kidney", "Spleen", "Lung"],
  answer: 0,
};

assert.equal(inspectMcqItem(valid.stem, valid.options, valid.answer), undefined, "valid nearby control remains accepted");
assert.notEqual(foldChoice("10.0"), foldChoice("100"), "decimal points stay significant in choice identity");
assert.notEqual(foldChoice("-5 °C"), foldChoice("5 °C"), "numeric signs stay significant in choice identity");
assert.notEqual(foldChoice("50%"), foldChoice("50"), "percent signs stay significant in choice identity");
assert.notEqual(foldChoice("10²"), foldChoice("102"), "superscripts stay significant in choice identity");
assert.equal(
  inspectMcqItem("Which value is reported?", ["1.0", "2.5", "3.25", "4"], 0),
  undefined,
  "distinct numeric choices remain accepted",
);

const flawed: Array<[string, string, string[], number]> = [
  ["duplicate choices", valid.stem, ["Liver", "liver", "Kidney", "Lung"], 0],
  ["all of the above", valid.stem, ["Liver", "Kidney", "Spleen", "All of the above"], 0],
  ["none of the above", valid.stem, ["Liver", "Kidney", "Spleen", "None of the above"], 3],
  ["giveaway mark", valid.stem, ["Liver ✓", "Kidney", "Spleen", "Lung"], 0],
  ["meta objective", "What does the learning objective say about first-pass metabolism?", valid.options, 0],
  ["multi-select", "Select all that apply for first-pass metabolism.", valid.options, 0],
  ["overlapping numeric", "Which clearance value is reported?", ["10", "10.0", "12", "14"], 0],
  ["overlapping numeric with same unit", "Which dose is reported?", ["10 mg", "10.0 mg", "12 mg", "14 mg"], 0],
  ["stem echo", "The liver performs first-pass metabolism of oral drugs.", ["The liver performs first-pass metabolism of oral drugs", "Renal filtration of plasma water", "Pulmonary excretion of volatile drugs", "Biliary storage of bile acids"], 0],
];

for (const [name, stem, options, answer] of flawed) {
  assert.ok(inspectMcqItem(stem, options, answer), `flawed item should be rejected: ${name}`);
}

assert.equal(
  inspectMcqItem(
    "Which finding is most consistent with reduced hepatic extraction?",
    ["Higher oral bioavailability", "Lower oral bioavailability", "Unchanged oral bioavailability", "Absent oral absorption"],
    0,
  ),
  undefined,
  "parallel clinical choices remain accepted",
);
assert.equal(
  inspectMcqItem(
    "Which enzyme class is responsible for this reaction?",
    ["CYP3A4", "CYP2D6", "CYP2C9", "CYP1A2"],
    0,
  ),
  undefined,
  "short related enzyme names remain accepted",
);
assert.equal(
  inspectMcqItem(
    "Which immunoglobulin class is discussed?",
    ["IgG subclass II", "IgG subclass VII", "IgA", "IgM"],
    0,
  ),
  undefined,
  "roman-numeral distinctions remain accepted",
);
assert.equal(
  inspectMcqItem(
    "Which statement is accurate?",
    ["The metabolite is not renally cleared", "The metabolite is renally cleared", "The metabolite is exhaled unchanged", "The metabolite is stored in bile"],
    0,
  ),
  undefined,
  "negated and affirmative statements remain distinct",
);
assert.equal(
  inspectMcqItem("Which dose is reported?", ["10 mg", "10 g", "12 mg", "14 mg"], 0),
  undefined,
  "identical numbers with different units remain accepted",
);
assert.equal(
  inspectMcqItem("How is clearance calculated?", ["Dose divided by AUC", "AUC divided by dose", "Dose times AUC", "AUC minus dose"], 0),
  undefined,
  "reversed relationships remain accepted as distinct choices",
);
assert.equal(
  inspectMcqItem(
    "Which process is primarily hepatic metabolism?",
    ["Hepatic metabolism", "Renal excretion", "Pulmonary exhalation", "Biliary storage"],
    0,
  ),
  undefined,
  "ordinary recall choices that share stem terms remain accepted",
);

const prior = [stemWords(valid.stem)];
assert.equal(isNovelStem(valid.stem, prior), false, "identical stem is not novel");
assert.equal(
  isNovelStem("Which organ performs first pass metabolism of orally absorbed drugs?", prior),
  false,
  "cosmetic paraphrase is not novel",
);
assert.equal(
  isNovelStem("How does enzyme induction change oral bioavailability?", prior),
  true,
  "a different reasoning task remains novel",
);

assert.equal(
  quoteConflictsWithDistractor("The kidney filters plasma and does not perform first-pass metabolism.", valid.options, "A"),
  false,
  "a negated quote that mentions a distractor remains accepted",
);
assert.equal(
  quoteConflictsWithDistractor("The spleen is the primary site of first-pass metabolism of oral drugs.", valid.options, "A"),
  true,
  "quote that uniquely supports a distractor is rejected",
);
assert.equal(
  quoteConflictsWithDistractor("The liver performs first-pass metabolism of oral drugs.", valid.options, "A"),
  false,
  "quote aligned with the keyed option remains accepted",
);

const identity = ["A", "B", "C", "D"].map((text, index) => ({ text, correct: index === 2 }));
for (let seed = 1; seed <= 24; seed += 1) {
  let n = seed;
  const random = () => {
    n = (n * 16807) % 2147483647;
    return n / 2147483647;
  };
  const shuffled = shuffleChoices(identity, random);
  assert.equal(shuffled.filter(({ correct }) => correct).length, 1);
  assert.equal(shuffled.find(({ correct }) => correct)?.text, "C");
}

const five = ["A", "B", "C", "D", "E"].map((text, index) => ({ text, correct: index === 4 }));
const shuffledFive = shuffleChoices(five, () => 0.3);
assert.equal(shuffledFive.find(({ correct }) => correct)?.text, "E");

let quizSeed = 0;
const quiz = shuffleQuizQuestion({
  choices: ["Liver", "Kidney", "Lung"],
  answer: 0,
  rationale: "Option A is correct because the liver handles first-pass metabolism.",
}, () => [0.9, 0.2, 0.5][quizSeed++] ?? 0);
assert.equal(quiz.choices[quiz.answer], "Liver");
assert.notEqual(quiz.answer, 0, "quiz shuffle moved the keyed choice");
assert.match(quiz.rationale ?? "", new RegExp(`Option ${"ABC"[quiz.answer]} is correct`));

const liveShuffle = shuffleQuizQuestion({ choices: ["Liver", "Kidney", "Lung", "Spleen"], answer: 2 });
assert.equal(liveShuffle.choices[liveShuffle.answer], "Lung");

assert.equal(intendedDifficulty({ difficulty: "mixed" }, 0), "applied");
assert.equal(intendedDifficulty({ difficulty: "mixed" }, 1), "challenging");
assert.equal(intendedDifficulty({ difficulty: "mixed" }, 2), "foundational");
assert.equal(intendedDifficulty({ difficulty: "challenging" }, 0), "challenging");
assert.match(difficultyBrief.challenging, /two linked inferences/);
assert.equal(mcqOptionWidth("pharmaceutical-biotechnology", true), 5);
assert.equal(mcqOptionWidth("pharmacokinetics", true), 4);
assert.equal(mcqOptionWidth("spring-lecture-lab", true), 4);

const pk = findCourse("pharmacokinetics");
assert.ok(pk);
const pkTargets = multipleChoiceObjectiveTargets(pk.data, pk.data.objectives, 10, { kind: "all" });
assert.equal(pkTargets.reduce((sum, item) => sum + item.target, 0), 10);
const even = balancedObjectiveTargets(pk.data.objectives.slice(0, 3), 5);
assert.equal(even.reduce((sum, item) => sum + item.target, 0), 5);

const springObjectives: Objective[] = [
  { id: "S1-LO1", title: "Describe first-pass metabolism", topic: "Week 1" },
];
const spring: CourseData = {
  documents: [],
  pages: [],
  objectives: springObjectives,
  exams: {},
};
const springPreview = coveragePreview(spring, { focus: { kind: "all" }, multipleChoice: 10 });
assert.equal(springPreview.lectureCount, 1);
assert.equal(springPreview.objectiveCount, 1);
assert.match(coverageLimitation(spring, { focus: { kind: "all" }, multipleChoice: 10 }) ?? "", /too narrow|reuse the same objectives/);
assert.equal(coverageLimitation(spring, { focus: { kind: "all" }, multipleChoice: 3 }), null);

const preserved = applyBlueprintPreset(
  "pharmacokinetics",
  {
    total: 12,
    multipleChoice: 10,
    calculations: 2,
    mode: "exam",
    focus: { kind: "lectures", ids: ["Absorption"] },
  },
  "focused",
  [],
);
assert.deepEqual(preserved.focus, { kind: "lectures", ids: ["Absorption"] });

assert.equal(MASTERY_MIN_ANSWERS, 3);
assert.equal(objectiveStatus({ answered: 1, correct: 1 }), "needs-review");
assert.equal(objectiveStatus({ answered: 3, correct: 3 }), "mastered");
assert.equal(objectiveStatus({ answered: 0, correct: 0 }), "unpracticed");

assert.ok(fieldCorrect({ id: "dose", label: "Dose", unit: "mg IV q12h", expected: "1000", decimals: 0 }, "1000 mg"));
assert.ok(!fieldCorrect({ id: "dose", label: "Dose", unit: "mg IV q12h", expected: "1000", decimals: 0 }, "1000 g"));

console.log("Verified assessment quality gates, novelty, quote-distractor conflicts, shuffle identity, blueprint totals, Spring one-lecture limits, mastery sample size, and clinical unit grading.");
