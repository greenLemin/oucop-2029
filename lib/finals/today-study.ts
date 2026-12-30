import { courseLink } from "./links";
import type { CourseReadiness, CourseStudySummary } from "./types";

export type TodayStudyCourse = {
  id: string;
  title: string;
};

export type TodayStudyShortcutKind = "upcoming" | "due" | "past-exam";

export type TodayStudyShortcut = {
  id: string;
  title: string;
  shortTitle: string;
  kind: TodayStudyShortcutKind;
  examDays: number | null;
  due: number;
  href: string;
  label: string;
};

export type TodayStudySummary = {
  mode: "upcoming" | "due-only" | "past-exam" | "empty";
  headline: string;
  subtitle: string;
  totalDueReviews: number;
  totalDueCards: number;
  totalDue: number;
  primaryCourseId: string | null;
  primaryHref: string | null;
  primaryLabel: string | null;
  reviewAllCardsHref: string | null;
  reviewAllCardsLabel: string | null;
  shortcuts: TodayStudyShortcut[];
  examDaysByCourse: Record<string, number | null>;
};

const ISO_DATE_RX = /^(\d{4})-(\d{2})-(\d{2})$/;

const SHORT_TITLES: Readonly<Record<string, string>> = {
  "pharmacy-practice-iii": "Pharmacy Practice III",
  pharmacokinetics: "Pharmacokinetics",
  "pharmaceutical-biotechnology": "Biotech",
  "pharmaceutical-care-i-health-module": "Pharm Care I",
  "public-health-policy": "Public Health",
  "principles-of-drug-action-ii": "Drug Action II",
};

export function shortCourseTitle(course: TodayStudyCourse): string {
  return SHORT_TITLES[course.id] ?? course.title;
}

export function isValidExamDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATE_RX.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    !Number.isNaN(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function localIsoDate(now: number): string {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function daysBetweenIsoDates(
  targetIso: string | null | undefined,
  baseIso: string | null | undefined,
): number | null {
  if (!isValidExamDate(targetIso) || !isValidExamDate(baseIso)) return null;
  const [ty, tm, td] = targetIso.trim().split("-").map(Number);
  const [by, bm, bd] = baseIso.trim().split("-").map(Number);
  const targetUtc = Date.UTC(ty, tm - 1, td);
  const baseUtc = Date.UTC(by, bm - 1, bd);
  const diff = Math.round((targetUtc - baseUtc) / 86_400_000);
  return diff === 0 ? 0 : diff;
}

export function formatExamCountdownBadge(examDays: number | null | undefined): string | null {
  if (examDays === null || examDays === undefined || examDays < 0) return null;
  return examDays === 0 ? "Exam today" : `${examDays}d to exam`;
}

function formatDueSummaryParts(
  totalDueReviews: number,
  totalDueCards: number,
  minutes: number | null,
): string[] {
  const parts: string[] = [];
  if (totalDueReviews > 0) {
    parts.push(`${totalDueReviews} due ${totalDueReviews === 1 ? "review" : "reviews"}`);
  }
  if (totalDueCards > 0) {
    parts.push(`${totalDueCards} due ${totalDueCards === 1 ? "card" : "cards"}`);
  }
  if (minutes !== null && minutes > 0) {
    parts.push(`${minutes} min plan`);
  }
  return parts;
}

type CourseEntry = {
  course: TodayStudyCourse;
  index: number;
  dueReviews: number;
  dueCards: number;
  totalDue: number;
  examDays: number | null;
  minutes: number | null;
};

type CourseActionKind = "review" | "cards" | "plan";

function courseActionKind(entry: Pick<CourseEntry, "dueReviews" | "dueCards">): CourseActionKind {
  if (entry.dueReviews > 0) return "review";
  if (entry.dueCards > 0) return "cards";
  return "plan";
}

function courseActionHref(courseId: string, kind: CourseActionKind): string {
  const base = courseLink(courseId);
  if (kind === "review") return `${base}?view=review&filter=due`;
  if (kind === "cards") return `${base}?view=review&section=desk`;
  return `${base}?view=review&section=plan`;
}

function courseActionLabel(shortTitle: string, kind: CourseActionKind): string {
  if (kind === "review") return `Start ${shortTitle} review`;
  if (kind === "cards") return `Review ${shortTitle} cards`;
  return `Open ${shortTitle} study plan`;
}

const MAX_SHORTCUTS = 3;

function makeUpcomingShortcut(entry: CourseEntry): TodayStudyShortcut {
  const shortTitle = shortCourseTitle(entry.course);
  const dayBadge = entry.examDays === 0 ? "Today" : `${entry.examDays}d`;
  const labelParts = [shortTitle, dayBadge];
  if (entry.totalDue > 0) {
    labelParts.push(`${entry.totalDue} due`);
  }
  return {
    id: entry.course.id,
    title: entry.course.title,
    shortTitle,
    kind: "upcoming",
    examDays: entry.examDays,
    due: entry.totalDue,
    href: courseActionHref(entry.course.id, courseActionKind(entry)),
    label: labelParts.join(" · "),
  };
}

function makeDueShortcut(entry: CourseEntry): TodayStudyShortcut {
  const shortTitle = shortCourseTitle(entry.course);
  return {
    id: entry.course.id,
    title: entry.course.title,
    shortTitle,
    kind: "due",
    examDays: entry.examDays,
    due: entry.totalDue,
    href: courseActionHref(entry.course.id, courseActionKind(entry)),
    label: `${shortTitle} · ${entry.totalDue} due`,
  };
}

function makePastExamShortcut(entry: CourseEntry): TodayStudyShortcut {
  const shortTitle = shortCourseTitle(entry.course);
  return {
    id: entry.course.id,
    title: entry.course.title,
    shortTitle,
    kind: "past-exam",
    examDays: entry.examDays,
    due: entry.totalDue,
    href: courseActionHref(entry.course.id, "plan"),
    label: `${shortTitle} · Update exam date`,
  };
}

export function todayStudyChipsLabel(shortcuts: readonly TodayStudyShortcut[]): string {
  const hasUpcoming = shortcuts.some((shortcut) => shortcut.kind === "upcoming");
  const hasDue = shortcuts.some((shortcut) => shortcut.kind === "due");
  const hasPastExam = shortcuts.some((shortcut) => shortcut.kind === "past-exam");
  if (hasUpcoming && !hasDue && !hasPastExam) return "Other upcoming exams";
  if (hasDue && !hasUpcoming && !hasPastExam) return "Other courses with due items";
  if (hasPastExam && !hasUpcoming && !hasDue) return "Update past exam date";
  return "Other course study shortcuts";
}

export function buildTodayStudySummary(
  courses: readonly TodayStudyCourse[],
  readiness: Readonly<Record<string, CourseReadiness>>,
  study: Readonly<Record<string, CourseStudySummary>>,
  todayIso: string,
): TodayStudySummary {
  const examDaysByCourse: Record<string, number | null> = {};
  let totalDueReviews = 0;
  let totalDueCards = 0;

  const entries: CourseEntry[] = courses.map((course, index) => {
    const dueReviews = Math.max(0, readiness[course.id]?.due ?? 0);
    const courseStudy = study[course.id];
    const dueCards = Math.max(0, courseStudy?.dueCards ?? 0);
    const examDays = daysBetweenIsoDates(courseStudy?.examDate ?? null, todayIso);
    const minutes =
      courseStudy?.minutes && Number.isFinite(courseStudy.minutes) && courseStudy.minutes > 0
        ? Math.round(courseStudy.minutes)
        : null;
    examDaysByCourse[course.id] = examDays;
    totalDueReviews += dueReviews;
    totalDueCards += dueCards;
    return {
      course,
      index,
      dueReviews,
      dueCards,
      totalDue: dueReviews + dueCards,
      examDays,
      minutes,
    };
  });

  const totalDue = totalDueReviews + totalDueCards;
  const reviewAllCardsHref = totalDueCards > 0 ? "/review" : null;
  const reviewAllCardsLabel = totalDueCards > 0 ? "Review all due cards" : null;

  const upcoming = entries
    .filter((entry) => entry.examDays !== null && entry.examDays >= 0)
    .sort((a, b) => {
      if (a.examDays! !== b.examDays!) return a.examDays! - b.examDays!;
      if (a.totalDue !== b.totalDue) return b.totalDue - a.totalDue;
      return a.index - b.index;
    });

  const withDue = entries
    .filter((entry) => entry.totalDue > 0)
    .sort((a, b) => {
      if (a.totalDue !== b.totalDue) return b.totalDue - a.totalDue;
      return a.index - b.index;
    });

  const pastExams = entries
    .filter((entry) => entry.examDays !== null && entry.examDays < 0)
    .sort((a, b) => {
      if (a.examDays! !== b.examDays!) return b.examDays! - a.examDays!;
      if (a.totalDue !== b.totalDue) return b.totalDue - a.totalDue;
      return a.index - b.index;
    });

  if (upcoming.length > 0) {
    const primary = upcoming[0]!;
    const primaryShort = shortCourseTitle(primary.course);
    const headline =
      primary.examDays === 0
        ? `${primary.course.title} exam is today`
        : `${primary.course.title} exam in ${primary.examDays} ${primary.examDays === 1 ? "day" : "days"}`;
    const otherDue = totalDue - primary.totalDue;
    const parts = formatDueSummaryParts(primary.dueReviews, primary.dueCards, primary.minutes);
    if (otherDue > 0) {
      parts.push(`${otherDue} due in other courses`);
    }
    const subtitle =
      parts.length > 0
        ? parts.join(" · ")
        : "No due items yet · open your study plan";
    const primaryKind = courseActionKind(primary);
    const primaryHref = courseActionHref(primary.course.id, primaryKind);
    const primaryLabel = courseActionLabel(primaryShort, primaryKind);
    const secondaryUpcoming = upcoming.slice(1);
    const otherDueCourses = withDue.filter(
      (entry) => entry.course.id !== primary.course.id && (entry.examDays === null || entry.examDays < 0),
    );
    const reservedForOtherDue = otherDueCourses.length > 0 ? 1 : 0;
    const upcomingLimit = Math.min(secondaryUpcoming.length, MAX_SHORTCUTS - reservedForOtherDue);
    const chosenUpcoming = secondaryUpcoming.slice(0, upcomingLimit);
    const chosenOtherDue = otherDueCourses.slice(0, MAX_SHORTCUTS - chosenUpcoming.length);
    const shortcuts: TodayStudyShortcut[] = [
      ...chosenUpcoming.map(makeUpcomingShortcut),
      ...chosenOtherDue.map(makeDueShortcut),
    ];
    return {
      mode: "upcoming",
      headline,
      subtitle,
      totalDueReviews,
      totalDueCards,
      totalDue,
      primaryCourseId: primary.course.id,
      primaryHref,
      primaryLabel,
      reviewAllCardsHref,
      reviewAllCardsLabel,
      shortcuts,
      examDaysByCourse,
    };
  }

  if (pastExams.length > 0 && totalDue === 0) {
    const primary = pastExams[0]!;
    const primaryShort = shortCourseTitle(primary.course);
    return {
      mode: "past-exam",
      headline: `${primary.course.title} exam date has passed`,
      subtitle: "Choose a new date for your next exam in Study desk.",
      totalDueReviews,
      totalDueCards,
      totalDue,
      primaryCourseId: primary.course.id,
      primaryHref: courseActionHref(primary.course.id, "plan"),
      primaryLabel: `Update ${primaryShort} exam date`,
      reviewAllCardsHref,
      reviewAllCardsLabel,
      shortcuts: [],
      examDaysByCourse,
    };
  }

  if (withDue.length > 0) {
    const primary = withDue[0]!;
    const primaryShort = shortCourseTitle(primary.course);
    const primaryKind = courseActionKind(primary);
    const parts = formatDueSummaryParts(totalDueReviews, totalDueCards, primary.minutes);
    const secondaryDue = withDue.slice(1);
    const firstPastExam = pastExams[0] ?? null;
    const reservedForPastExam = firstPastExam ? 1 : 0;
    const dueLimit = Math.min(secondaryDue.length, MAX_SHORTCUTS - reservedForPastExam);
    const shortcuts: TodayStudyShortcut[] = secondaryDue.slice(0, dueLimit).map(makeDueShortcut);
    if (firstPastExam) {
      shortcuts.push(makePastExamShortcut(firstPastExam));
    }
    return {
      mode: "due-only",
      headline: `${totalDue} ${totalDue === 1 ? "item" : "items"} due for review`,
      subtitle: parts.join(" · "),
      totalDueReviews,
      totalDueCards,
      totalDue,
      primaryCourseId: primary.course.id,
      primaryHref: courseActionHref(primary.course.id, primaryKind),
      primaryLabel: courseActionLabel(primaryShort, primaryKind),
      reviewAllCardsHref,
      reviewAllCardsLabel,
      shortcuts,
      examDaysByCourse,
    };
  }

  const firstCourse = courses[0] ?? null;
  return {
    mode: "empty",
    headline: "Set an exam date in any course Study desk",
    subtitle: "Add your exam date and daily minutes to track countdowns here.",
    totalDueReviews: 0,
    totalDueCards: 0,
    totalDue: 0,
    primaryCourseId: firstCourse?.id ?? null,
    primaryHref: firstCourse ? courseActionHref(firstCourse.id, "plan") : null,
    primaryLabel: firstCourse ? courseActionLabel(shortCourseTitle(firstCourse), "plan") : null,
    reviewAllCardsHref: null,
    reviewAllCardsLabel: null,
    shortcuts: [],
    examDaysByCourse,
  };
}
