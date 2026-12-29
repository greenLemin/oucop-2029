import assert from "node:assert/strict";
import {
  buildTodayStudySummary,
  daysBetweenIsoDates,
  formatExamCountdownBadge,
  isValidExamDate,
  shortCourseTitle,
  type TodayStudyCourse,
} from "../lib/finals/today-study";
import {
  readGuestStudySummary,
  readMultiCourseGuestItems,
} from "../components/finals/useStudy";
import {
  filterDueUnifiedCards,
  sortUnifiedDueCards,
  unifiedCardKey,
  type UnifiedFlashcard,
} from "../lib/finals/unified-review";
import type { StudyItem } from "../lib/finals/study-items";

const courses: TodayStudyCourse[] = [
  { id: "pharmacy-practice-iii", title: "Pharmacy Practice III" },
  { id: "pharmacokinetics", title: "Pharmacokinetics" },
  { id: "pharmaceutical-biotechnology", title: "Pharmaceutical Biotechnology" },
  { id: "pharmaceutical-care-i-health-module", title: "Pharmaceutical Care I - Health Module" },
  { id: "principles-of-drug-action-ii", title: "Principles of Drug Action II" },
];

// 1. Date validation & calendar-day math
assert.equal(isValidExamDate("2026-12-31"), true);
assert.equal(isValidExamDate("2026-02-29"), false);
assert.equal(isValidExamDate("not-a-date"), false);
assert.equal(daysBetweenIsoDates("2026-12-31", "2026-12-27"), 4);
assert.equal(daysBetweenIsoDates("2026-12-27", "2026-12-27"), 0);
assert.equal(daysBetweenIsoDates("2026-12-25", "2026-12-27"), -2);
assert.equal(formatExamCountdownBadge(4), "4d to exam");
assert.equal(formatExamCountdownBadge(0), "Exam today");
assert.equal(formatExamCountdownBadge(-1), null);
assert.equal(formatExamCountdownBadge(null), null);
assert.equal(shortCourseTitle(courses[2]!), "Biotech");

// 2. Upcoming exams + due reviews + due flashcards + minutes (course-scoped subtitle + separated other-course due count)
{
  const summary = buildTodayStudySummary(
    courses,
    {
      pharmacokinetics: { due: 9, latestPercent: 84 },
      "pharmacy-practice-iii": { due: 3, latestPercent: 90 },
    },
    {
      pharmacokinetics: { examDate: "2026-12-31", minutes: 20, dueCards: 5 },
      "pharmacy-practice-iii": { examDate: "2027-01-03", minutes: 30, dueCards: 3 },
      "pharmaceutical-biotechnology": { examDate: "2027-01-07", minutes: 15, dueCards: 0 },
      "pharmaceutical-care-i-health-module": { examDate: "2027-01-10", minutes: 10, dueCards: 0 },
      "principles-of-drug-action-ii": { examDate: "2027-01-14", minutes: 10, dueCards: 0 },
    },
    "2026-12-27",
  );
  assert.equal(summary.mode, "upcoming");
  assert.equal(summary.headline, "Pharmacokinetics exam in 4 days");
  assert.equal(summary.subtitle, "9 due reviews · 5 due cards · 20 min plan · 6 due in other courses");
  assert.equal(summary.primaryCourseId, "pharmacokinetics");
  assert.equal(summary.primaryHref, "/courses/pharmacokinetics?view=review");
  assert.equal(summary.primaryLabel, "Start Pharmacokinetics review");
  assert.equal(summary.reviewAllCardsHref, "/review");
  assert.equal(summary.reviewAllCardsLabel, "Review all due cards");
  assert.equal(summary.shortcuts.length, 3, "At most 3 course exam shortcuts");
  assert.deepEqual(
    summary.shortcuts.map((s) => s.label),
    ["Pharmacy Practice III · 7d · 6 due", "Biotech · 11d", "Pharm Care I · 14d"],
  );
  assert.deepEqual(
    summary.shortcuts.map((s) => s.href),
    [
      "/courses/pharmacy-practice-iii?view=review",
      "/courses/pharmaceutical-biotechnology?view=review&section=plan",
      "/courses/pharmaceutical-care-i-health-module?view=review&section=plan",
    ],
  );
  assert.equal(summary.examDaysByCourse.pharmacokinetics, 4);
  assert.equal(summary.examDaysByCourse["pharmacy-practice-iii"], 7);
}

// 2b. Upcoming mode with due-card-only primary course and due-card-only shortcut routes to ?view=review&section=desk
{
  const cardsOnlyUpcoming = buildTodayStudySummary(
    courses,
    {},
    {
      pharmacokinetics: { examDate: "2026-12-31", minutes: 20, dueCards: 5 },
      "pharmacy-practice-iii": { examDate: "2027-01-03", minutes: 30, dueCards: 6 },
      "pharmaceutical-biotechnology": { examDate: "2027-01-07", minutes: 15, dueCards: 0 },
    },
    "2026-12-27",
  );
  assert.equal(cardsOnlyUpcoming.mode, "upcoming");
  assert.equal(cardsOnlyUpcoming.headline, "Pharmacokinetics exam in 4 days");
  assert.equal(cardsOnlyUpcoming.subtitle, "5 due cards · 20 min plan · 6 due in other courses");
  assert.equal(cardsOnlyUpcoming.primaryHref, "/courses/pharmacokinetics?view=review&section=desk");
  assert.equal(cardsOnlyUpcoming.primaryLabel, "Review Pharmacokinetics cards");
  assert.deepEqual(
    cardsOnlyUpcoming.shortcuts.map((s) => ({ label: s.label, href: s.href })),
    [
      {
        label: "Pharmacy Practice III · 7d · 6 due",
        href: "/courses/pharmacy-practice-iii?view=review&section=desk",
      },
      {
        label: "Biotech · 11d",
        href: "/courses/pharmaceutical-biotechnology?view=review&section=plan",
      },
    ],
  );
}

// 3. Same exam date tie-breaks by total due count; primary with 0 due opens ?view=review&section=plan
{
  const summary = buildTodayStudySummary(
    courses,
    { "pharmacy-practice-iii": { due: 2, latestPercent: null } },
    {
      pharmacokinetics: { examDate: "2026-12-27", minutes: 20, dueCards: 0 },
      "pharmacy-practice-iii": { examDate: "2026-12-27", minutes: 10, dueCards: 0 },
    },
    "2026-12-27",
  );
  assert.equal(summary.primaryCourseId, "pharmacy-practice-iii");
  assert.equal(summary.headline, "Pharmacy Practice III exam is today");
  assert.equal(summary.subtitle, "2 due reviews · 10 min plan");
  assert.equal(summary.shortcuts[0]?.label, "Pharmacokinetics · Today");
  assert.equal(summary.shortcuts[0]?.href, "/courses/pharmacokinetics?view=review&section=plan");

  const zeroDueUpcoming = buildTodayStudySummary(
    courses,
    {},
    { pharmacokinetics: { examDate: "2026-12-28", minutes: 30, dueCards: 0 } },
    "2026-12-27",
  );
  assert.equal(zeroDueUpcoming.headline, "Pharmacokinetics exam in 1 day");
  assert.equal(zeroDueUpcoming.subtitle, "30 min plan");
  assert.equal(zeroDueUpcoming.primaryHref, "/courses/pharmacokinetics?view=review&section=plan");
  assert.equal(zeroDueUpcoming.primaryLabel, "Open Pharmacokinetics study plan");
  assert.equal(zeroDueUpcoming.reviewAllCardsHref, null);
  assert.equal(zeroDueUpcoming.reviewAllCardsLabel, null);

  const zeroDuePrimaryWithOtherDue = buildTodayStudySummary(
    courses,
    { "pharmacy-practice-iii": { due: 4, latestPercent: 80 } },
    { pharmacokinetics: { examDate: "2026-12-28", minutes: null, dueCards: 0 } },
    "2026-12-27",
  );
  assert.equal(zeroDuePrimaryWithOtherDue.subtitle, "4 due in other courses");
  assert.equal(
    zeroDuePrimaryWithOtherDue.primaryHref,
    "/courses/pharmacokinetics?view=review&section=plan",
  );
  assert.equal(zeroDuePrimaryWithOtherDue.primaryLabel, "Open Pharmacokinetics study plan");
}

// 4. Past exam dates show calm prompt and never negative day counts
{
  const past = buildTodayStudySummary(
    courses,
    {},
    { pharmacokinetics: { examDate: "2026-12-20", minutes: 20, dueCards: 0 } },
    "2026-12-27",
  );
  assert.equal(past.mode, "past-exam");
  assert.equal(past.headline, "Pharmacokinetics exam date has passed");
  assert.match(past.subtitle, /Choose a new date/i);
  assert.equal(past.primaryHref, "/courses/pharmacokinetics?view=review&section=plan");
  assert.equal(past.shortcuts.length, 0);
  assert.equal(formatExamCountdownBadge(past.examDaysByCourse.pharmacokinetics), null);
}

// 5. Due items without exam dates
{
  const dueOnly = buildTodayStudySummary(
    courses,
    { "pharmacy-practice-iii": { due: 4, latestPercent: 75 } },
    { "pharmacy-practice-iii": { examDate: null, minutes: null, dueCards: 2 } },
    "2026-12-27",
  );
  assert.equal(dueOnly.mode, "due-only");
  assert.equal(dueOnly.headline, "6 items due for review");
  assert.equal(dueOnly.subtitle, "4 due reviews · 2 due cards");
  assert.equal(dueOnly.primaryHref, "/courses/pharmacy-practice-iii?view=review");
  assert.equal(dueOnly.primaryLabel, "Start Pharmacy Practice III review");

  const cardsOnly = buildTodayStudySummary(
    courses,
    {},
    { pharmacokinetics: { examDate: null, minutes: 15, dueCards: 3 } },
    "2026-12-27",
  );
  assert.equal(cardsOnly.mode, "due-only");
  assert.equal(cardsOnly.headline, "3 items due for review");
  assert.equal(cardsOnly.subtitle, "3 due cards · 15 min plan");
  assert.equal(cardsOnly.primaryHref, "/courses/pharmacokinetics?view=review&section=desk");
  assert.equal(cardsOnly.primaryLabel, "Review Pharmacokinetics cards");
  assert.equal(cardsOnly.reviewAllCardsHref, "/review");
  assert.equal(cardsOnly.reviewAllCardsLabel, "Review all due cards");
}

// 6. First-time student with no exam dates or due items
{
  const empty = buildTodayStudySummary(courses, {}, {}, "2026-12-27");
  assert.equal(empty.mode, "empty");
  assert.equal(empty.primaryHref, "/courses/pharmacy-practice-iii?view=review&section=plan");
  assert.equal(empty.primaryLabel, "Open Pharmacy Practice III study plan");
  assert.equal(empty.reviewAllCardsHref, null);
  assert.equal(empty.reviewAllCardsLabel, null);

  const noCourses = buildTodayStudySummary([], {}, {}, "2026-12-27");
  assert.equal(noCourses.mode, "empty");
  assert.equal(noCourses.primaryCourseId, null);
  assert.equal(noCourses.primaryHref, null);
  assert.equal(noCourses.primaryLabel, null);
}

// 7. readGuestStudySummary reads guest plans & due cards in one readonly IndexedDB transaction
{
  assert.deepEqual(await readGuestStudySummary(["pharmacokinetics"]), {}, "Returns empty when indexedDB is undefined");

  const now = 1_700_000_000_000;
  const rows: Array<{ key: string; owner: string; course: string; item: StudyItem; pending: boolean }> = [
    {
      key: JSON.stringify(["guest", "pharmacokinetics", "study-plan"]),
      owner: "guest",
      course: "pharmacokinetics",
      item: { id: "study-plan", kind: "plan", title: "Study plan", body: "", examDate: "2026-12-31", minutes: 20, updatedAt: now },
      pending: true,
    },
    {
      key: JSON.stringify(["guest", "pharmacokinetics", "card-due"]),
      owner: "guest",
      course: "pharmacokinetics",
      item: { id: "card-due", kind: "card", title: "Half-life", body: "0.693/k", dueAt: now - 1000, updatedAt: now },
      pending: true,
    },
    {
      key: JSON.stringify(["guest", "pharmacokinetics", "card-no-due"]),
      owner: "guest",
      course: "pharmacokinetics",
      item: { id: "card-no-due", kind: "card", title: "Vd", body: "Dose/C0", updatedAt: now },
      pending: true,
    },
    {
      key: JSON.stringify(["guest", "pharmacokinetics", "card-future"]),
      owner: "guest",
      course: "pharmacokinetics",
      item: { id: "card-future", kind: "card", title: "Future", body: "Later", dueAt: now + 60_000, updatedAt: now },
      pending: true,
    },
    {
      key: JSON.stringify(["guest", "pharmacokinetics", "card-suspended"]),
      owner: "guest",
      course: "pharmacokinetics",
      item: { id: "card-suspended", kind: "card", title: "Suspended", body: "Skip", suspended: true, updatedAt: now },
      pending: true,
    },
    {
      key: JSON.stringify(["guest", "pharmacokinetics", "card-deleted"]),
      owner: "guest",
      course: "pharmacokinetics",
      item: { id: "card-deleted", kind: "card", title: "", body: "", deleted: true, updatedAt: now },
      pending: true,
    },
    {
      key: JSON.stringify(["user-1", "pharmacokinetics", "study-plan"]),
      owner: "user-1",
      course: "pharmacokinetics",
      item: { id: "study-plan", kind: "plan", title: "Other owner", body: "", examDate: "2026-12-28", minutes: 60, updatedAt: now },
      pending: false,
    },
  ];

  let transactionsOpened = 0;
  let closed = false;
  const fakeIndexedDb = {
    open(name: string, version: number) {
      assert.equal(name, "finals-study-v1");
      assert.equal(version, 1);
      const openReq: Record<string, unknown> = {};
      queueMicrotask(() => {
        openReq.result = {
          objectStoreNames: { contains: () => true },
          transaction(storeName: string, mode: string) {
            assert.equal(storeName, "items");
            assert.equal(mode, "readonly");
            transactionsOpened++;
            const tx: Record<string, unknown> = {
              objectStore() {
                return {
                  index(indexName: string) {
                    assert.equal(indexName, "scope");
                    return {
                      getAll(scopeKey: [string, string]) {
                        const req: Record<string, unknown> = {};
                        queueMicrotask(() => {
                          req.result = rows.filter(
                            (r) => r.owner === scopeKey[0] && r.course === scopeKey[1],
                          );
                          if (typeof req.onsuccess === "function") req.onsuccess();
                        });
                        return req;
                      },
                    };
                  },
                };
              },
            };
            setTimeout(() => {
              if (typeof tx.oncomplete === "function") tx.oncomplete();
            }, 0);
            return tx;
          },
          close() {
            closed = true;
          },
        };
        if (typeof openReq.onsuccess === "function") openReq.onsuccess();
      });
      return openReq;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    value: fakeIndexedDb,
    configurable: true,
    writable: true,
  });
  try {
    const guestSummary = await readGuestStudySummary(
      ["pharmacokinetics", "pharmacy-practice-iii"],
      now,
    );
    assert.equal(transactionsOpened, 1, "readGuestStudySummary must use a single readonly transaction");
    assert.equal(closed, true, "readGuestStudySummary must close IndexedDB connection");
    assert.deepEqual(guestSummary, {
      pharmacokinetics: { examDate: "2026-12-31", minutes: 20, dueCards: 2 },
    });

    transactionsOpened = 0;
    closed = false;
    const multiItems = await readMultiCourseGuestItems([
      "pharmacokinetics",
      "pharmacy-practice-iii",
    ]);
    assert.equal(transactionsOpened, 1, "readMultiCourseGuestItems must use a single readonly transaction");
    assert.equal(closed, true, "readMultiCourseGuestItems must close IndexedDB connection");
    assert.deepEqual(
      (multiItems.pharmacokinetics ?? []).map((item) => item.id).sort(),
      ["card-due", "card-future", "card-no-due", "card-suspended", "study-plan"],
    );
    assert.deepEqual(multiItems["pharmacy-practice-iii"], []);
  } finally {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
}

// 8. Unified cross-course flashcard filtering and ordering (Interleaved vs By course + undo pin)
{
  const now = 1_700_000_000_000;
  const courseOrder = [
    "pharmacy-practice-iii",
    "pharmacokinetics",
    "pharmaceutical-biotechnology",
  ];
  const sampleCards: UnifiedFlashcard[] = [
    {
      course: "pharmacy-practice-iii",
      item: { id: "pp-late", kind: "card", title: "PP Late", body: "A", dueAt: now - 100, updatedAt: now },
    },
    {
      course: "pharmacokinetics",
      item: { id: "pk-earliest", kind: "card", title: "PK Earliest", body: "B", dueAt: now - 5000, updatedAt: now },
    },
    {
      course: "pharmaceutical-biotechnology",
      item: { id: "bio-new", kind: "card", title: "Bio New", body: "C", updatedAt: now },
    },
    {
      course: "pharmacokinetics",
      item: { id: "pk-suspended", kind: "card", title: "Suspended", body: "S", suspended: true, dueAt: now - 9000, updatedAt: now },
    },
    {
      course: "pharmacokinetics",
      item: { id: "pk-future", kind: "card", title: "Future", body: "F", dueAt: now + 60_000, updatedAt: now },
    },
  ];

  const due = filterDueUnifiedCards(sampleCards, now);
  assert.deepEqual(
    due.map((entry) => entry.item.id).sort(),
    ["bio-new", "pk-earliest", "pp-late"],
  );

  // Interleaved: no-dueAt (0) first, then earliest dueAt
  const interleaved = sortUnifiedDueCards(due, "interleaved", { courseOrder });
  assert.deepEqual(
    interleaved.map((entry) => `${entry.course}:${entry.item.id}`),
    [
      "pharmaceutical-biotechnology:bio-new",
      "pharmacokinetics:pk-earliest",
      "pharmacy-practice-iii:pp-late",
    ],
  );

  // By course: upcoming exam date first (pharmacokinetics in 2d, biotech in 5d), then catalog order (pharmacy-practice-iii)
  const byCourse = sortUnifiedDueCards(due, "by-course", {
    courseOrder,
    examDatesByCourse: {
      pharmacokinetics: "2026-12-29",
      "pharmaceutical-biotechnology": "2027-01-01",
      "pharmacy-practice-iii": null,
    },
    todayIso: "2026-12-27",
  });
  assert.deepEqual(
    byCourse.map((entry) => `${entry.course}:${entry.item.id}`),
    [
      "pharmacokinetics:pk-earliest",
      "pharmaceutical-biotechnology:bio-new",
      "pharmacy-practice-iii:pp-late",
    ],
  );

  // Pinned card (after Undo) moves to top of queue
  const pinned = sortUnifiedDueCards(due, "by-course", {
    courseOrder,
    examDatesByCourse: {
      pharmacokinetics: "2026-12-29",
      "pharmaceutical-biotechnology": "2027-01-01",
    },
    todayIso: "2026-12-27",
    pinnedKey: unifiedCardKey("pharmacy-practice-iii", "pp-late"),
  });
  assert.equal(pinned[0]?.item.id, "pp-late");
}

console.log("Today's Study verification passed.");
