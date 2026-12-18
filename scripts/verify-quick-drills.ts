import assert from "node:assert/strict";
import { finalsActionSchema, topicSchema } from "../lib/finals/api-schema";
import { drillPool, drillQuestions, drillStatusCounts, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { countGuestDrillQuestions, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import type { GuestReviewItem } from "../lib/finals/guest-store";

// 1. Signed-in catalog drillQuestions & drillStatusCounts
const pp3 = findCourse("pharmacy-practice-iii");
assert.ok(pp3, "pharmacy-practice-iii course exists");
const { data } = pp3;
const uniqueFour = drillPool(data).filter((q, idx, list) =>
  list.findIndex((other) => other.stem.toLowerCase().replace(/\s+/g, " ").trim() === q.stem.toLowerCase().replace(/\s+/g, " ").trim()) === idx
).slice(0, 4);
assert.equal(uniqueFour.length, 4);
const [unseen, missed, correct, alias] = uniqueFour;
const pool = { ...data, finalScope: undefined, drills: [], exams: { V1: [unseen, missed, correct, { ...alias, stem: correct.stem }] } };

// Backwards-compatible boolean progress map
const boolProgress = new Map([[missed.id, true], [correct.id, false]]);
assert.deepEqual(drillQuestions(pool, "mixed", 10, boolProgress).map(({ id }) => id), [unseen.id, missed.id, correct.id]);

// Rich progress + flag map with stem deduplication before counting or sampling
const richState = new Map([
  [missed.id, { missed: true, flagged: false }],
  [correct.id, { missed: false, flagged: false }],
  [alias.id, { flagged: true }],
]);
assert.deepEqual(drillStatusCounts(pool, "mixed", richState), { all: 3, unused: 1, incorrect: 1, flagged: 1 });
assert.deepEqual(drillQuestions(pool, "mixed", 10, richState, "unused").map(({ id }) => id), [unseen.id]);
assert.deepEqual(drillQuestions(pool, "mixed", 10, richState, "incorrect").map(({ id }) => id), [missed.id]);
assert.deepEqual(drillQuestions(pool, "mixed", 10, richState, "flagged").map(({ id }) => id), [correct.id]);
assert.equal(drillQuestions(pool, "mixed", 2, richState, "all").length, 2);
assert.equal(drillQuestions(pool, "mixed", 10, new Map(), "incorrect").length, 0);
assert.equal(drillQuestions(pool, "mixed", 10, new Map(), "flagged").length, 0);

// Length options 5 / 10 / 20 / 40 on full course bank
for (const length of [5, 10, 20, 40]) {
  assert.equal(drillQuestions(data, "mixed", length).length, length, `catalog drill supports length ${length}`);
}

// Topic & objective scoping updates counts accurately
const targetObj = unseen.objectiveIds[0];
const objCounts = drillStatusCounts(pool, targetObj, richState);
assert.ok(objCounts.all >= 1 && objCounts.all <= 3);
assert.equal(drillQuestions(pool, targetObj, 40, richState, "all").length, objCounts.all);
assert.equal(drillQuestions(pool, targetObj, 40, richState, "unused").length, objCounts.unused);
assert.equal(drillQuestions(pool, targetObj, 40, richState, "incorrect").length, objCounts.incorrect);
assert.equal(drillQuestions(pool, targetObj, 40, richState, "flagged").length, objCounts.flagged);

// 2. Guest selectGuestDrillQuestions & countGuestDrillQuestions
const pk = findCourse("pharmacokinetics");
assert.ok(pk, "pharmacokinetics course exists");
const pkAll = Object.values(pk.data.exams).flat();
const pkFour = pkAll.filter((q, idx, list) =>
  list.findIndex((other) => other.stem.toLowerCase().replace(/\s+/g, " ").trim() === q.stem.toLowerCase().replace(/\s+/g, " ").trim()) === idx
).slice(0, 4);
const [gUnused, gMissed, gCorrect, gFlagged] = pkFour;
const gDupOfCorrect = { ...gCorrect, id: "dup-correct", number: 999 };
const guestReviews: GuestReviewItem[] = [
  {
    question: gMissed,
    review: reviewQuestion(gMissed, { questionIds: [gMissed.id], answers: {}, flags: [], checked: [], cursor: 0 }),
    attemptId: "a1", flagged: false, missed: true, updatedAt: Date.now(),
  },
  {
    question: gFlagged,
    review: reviewQuestion(gFlagged, { questionIds: [gFlagged.id], answers: gFlagged.answer ? { [gFlagged.id]: gFlagged.answer } : {}, flags: [gFlagged.id], checked: [], cursor: 0 }),
    attemptId: "a2", flagged: true, missed: false, updatedAt: Date.now(),
  },
];
const answeredIds = new Set([gMissed.id, gCorrect.id, gFlagged.id]);
const flaggedIds = new Set([gFlagged.id]);
assert.deepEqual(
  countGuestDrillQuestions({ V1: pkFour }, [gDupOfCorrect], pk.data.objectives, "mixed", guestReviews, { answeredIds, flaggedIds }),
  { all: 4, unused: 1, incorrect: 1, flagged: 1 },
);
assert.deepEqual(
  selectGuestDrillQuestions({ V1: pkFour }, [gDupOfCorrect], pk.data.objectives, "mixed", guestReviews, { status: "unused", count: 10, answeredIds, flaggedIds }).map(({ id }) => id),
  [gUnused.id],
);
assert.deepEqual(
  selectGuestDrillQuestions({ V1: pkFour }, [gDupOfCorrect], pk.data.objectives, "mixed", guestReviews, { status: "incorrect", count: 10, answeredIds, flaggedIds }).map(({ id }) => id),
  [gMissed.id],
);
assert.deepEqual(
  selectGuestDrillQuestions({ V1: pkFour }, [gDupOfCorrect], pk.data.objectives, "mixed", guestReviews, { status: "flagged", count: 10, answeredIds, flaggedIds }).map(({ id }) => id),
  [gFlagged.id],
);
for (const length of [5, 10, 20, 40]) {
  assert.equal(selectGuestDrillQuestions({ V1: pkAll }, [], pk.data.objectives, "mixed", [], { status: "all", count: length }).length, length);
}

// 3. Zod validation for app/api/finals/[course]/route.ts
const startBase = { action: "start", id: "11111111-1111-4111-8111-111111111111", mode: "study", focus: "mixed" };
for (const drillStatus of ["all", "unused", "incorrect", "flagged"] as const) {
  assert.ok(finalsActionSchema.safeParse({ ...startBase, drillStatus, drillCount: 20 }).success, `accepts ${drillStatus}`);
}
assert.ok(finalsActionSchema.safeParse({ ...startBase, drillCount: 1 }).success);
assert.ok(finalsActionSchema.safeParse({ ...startBase, drillCount: 40 }).success);
assert.ok(!finalsActionSchema.safeParse({ ...startBase, drillCount: 0 }).success, "rejects drillCount 0");
assert.ok(!finalsActionSchema.safeParse({ ...startBase, drillCount: 41 }).success, "rejects drillCount 41");
assert.ok(!finalsActionSchema.safeParse({ ...startBase, drillCount: 10.5 }).success, "rejects non-integer drillCount");
assert.ok(!finalsActionSchema.safeParse({ ...startBase, drillStatus: "missed" }).success, "rejects invalid drillStatus");
assert.ok(topicSchema.safeParse("mixed").success);
assert.ok(!topicSchema.safeParse("   ").success, "rejects blank focus");

console.log("Quick Drills status filter, length picker, and Zod validation checks passed.");
