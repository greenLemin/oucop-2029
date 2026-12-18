import { courseLink } from "./links";
import type { StudyItem } from "./study-items";

export type CourseStudySnapshot = {
  course: string;
  dueQuestions: number;
  dueCards: number;
  examDate?: string;
};

export type TodayStudySummary = {
  courses: CourseStudySnapshot[];
  hasAttempts: boolean;
  generatedAt: number;
};

export type TodayStudyCourseInfo = {
  id: string;
  title: string;
  code?: string;
  customOnly?: boolean;
  exams: number;
};

export type ExamCountdown = {
  course: string;
  title: string;
  examDate: string;
  days: number;
};

export type UrgentCourseTarget = {
  course: string;
  title: string;
  dueQuestions: number;
  dueCards: number;
  dueTotal: number;
  examDays: number | null;
  href: string;
};

export type TodayStudyView = {
  totalDueQuestions: number;
  totalDueCards: number;
  totalDue: number;
  dueCourseCount: number;
  nearestExam: ExamCountdown | null;
  passedExam: ExamCountdown | null;
  urgentCourse: UrgentCourseTarget | null;
  hasAnyExamDate: boolean;
  hasHistory: boolean;
  isFirstRun: boolean;
};

const DAY_MS = 86_400_000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function examDaysRemaining(examDate: string | undefined, now: number): number | null {
  if (!examDate || !ISO_DATE_RE.test(examDate) || !Number.isFinite(now) || now <= 0) return null;
  const target = new Date(`${examDate}T23:59:59.999`).getTime();
  if (Number.isNaN(target)) return null;
  return Math.floor((target - now) / DAY_MS);
}

export function extractStudyItemsMetrics(
  items: StudyItem[],
  now: number,
): { dueCards: number; examDate?: string } {
  let dueCards = 0;
  let latestPlan: StudyItem | undefined;

  for (const item of items) {
    if (item.deleted) continue;
    if (item.kind === "card") {
      if (!item.suspended && (!item.dueAt || item.dueAt <= now)) {
        dueCards++;
      }
    } else if (item.kind === "plan" && item.examDate && ISO_DATE_RE.test(item.examDate)) {
      if (!latestPlan || item.updatedAt > latestPlan.updatedAt) {
        latestPlan = item;
      }
    }
  }

  return {
    dueCards,
    ...(latestPlan?.examDate ? { examDate: latestPlan.examDate } : {}),
  };
}

export function reviewQueueHref(courseId: string): string {
  return `${courseLink(courseId)}?view=review&section=queue`;
}

export function diagnosticDrillHref(course: Pick<TodayStudyCourseInfo, "id" | "exams">): string {
  return `${courseLink(course.id)}${course.exams > 0 ? "?tool=drills" : "?tool=ai"}`;
}

export function formatExamCountdown(days: number): string {
  if (days < 0) return "Exam date passed";
  if (days === 0) return "Exam today";
  if (days === 1) return "1 day left";
  return `${days} days left`;
}

export function summarizeTodayStudy(
  summary: TodayStudySummary | null | undefined,
  courses: TodayStudyCourseInfo[],
  now = summary?.generatedAt ?? Date.now(),
): TodayStudyView {
  const byCourse = new Map<string, CourseStudySnapshot>();
  for (const entry of summary?.courses ?? []) {
    byCourse.set(entry.course, entry);
  }

  let totalDueQuestions = 0;
  let totalDueCards = 0;
  let dueCourseCount = 0;
  let hasAnyExamDate = false;
  let nearestExam: ExamCountdown | null = null;
  let passedExam: ExamCountdown | null = null;

  const candidates: (UrgentCourseTarget & { order: number })[] = [];

  courses.forEach((course, order) => {
    const snap = byCourse.get(course.id);
    const dueQuestions = Math.max(0, snap?.dueQuestions ?? 0);
    const dueCards = Math.max(0, snap?.dueCards ?? 0);
    const dueTotal = dueQuestions + dueCards;
    const examDate = snap?.examDate;
    const examDays = examDaysRemaining(examDate, now);

    totalDueQuestions += dueQuestions;
    totalDueCards += dueCards;
    if (dueTotal > 0) dueCourseCount++;

    if (examDate && examDays !== null) {
      hasAnyExamDate = true;
      if (examDays >= 0) {
        if (
          !nearestExam ||
          examDays < nearestExam.days ||
          (examDays === nearestExam.days &&
            dueTotal > (byCourse.get(nearestExam.course)?.dueQuestions ?? 0) + (byCourse.get(nearestExam.course)?.dueCards ?? 0))
        ) {
          nearestExam = { course: course.id, title: course.title, examDate, days: examDays };
        }
      } else if (!passedExam || examDays > passedExam.days) {
        passedExam = { course: course.id, title: course.title, examDate, days: examDays };
      }
    }

    candidates.push({
      course: course.id,
      title: course.title,
      dueQuestions,
      dueCards,
      dueTotal,
      examDays,
      href: reviewQueueHref(course.id),
      order,
    });
  });

  const totalDue = totalDueQuestions + totalDueCards;

  // Pick the most urgent course:
  // 1. Prefer courses with due items. Among those, nearest upcoming exam wins;
  //    if neither has an upcoming exam, highest dueTotal (then dueQuestions) wins.
  // 2. If no due items, prefer nearest upcoming exam.
  // 3. Otherwise fallback to most recently passed exam or first active course.
  const dueCandidates = candidates.filter((c) => c.dueTotal > 0);
  let urgentCourse: UrgentCourseTarget | null = null;

  if (dueCandidates.length > 0) {
    dueCandidates.sort((a, b) => {
      const aUpcoming = a.examDays !== null && a.examDays >= 0 ? a.examDays : Number.POSITIVE_INFINITY;
      const bUpcoming = b.examDays !== null && b.examDays >= 0 ? b.examDays : Number.POSITIVE_INFINITY;
      if (aUpcoming !== bUpcoming) return aUpcoming - bUpcoming;
      if (a.dueTotal !== b.dueTotal) return b.dueTotal - a.dueTotal;
      if (a.dueQuestions !== b.dueQuestions) return b.dueQuestions - a.dueQuestions;
      return a.order - b.order;
    });
    urgentCourse = dueCandidates[0];
  } else if (nearestExam) {
    const target = nearestExam as ExamCountdown;
    urgentCourse = candidates.find((c) => c.course === target.course) ?? null;
  } else if (passedExam) {
    const target = passedExam as ExamCountdown;
    urgentCourse = candidates.find((c) => c.course === target.course) ?? null;
  } else if (candidates.length > 0) {
    urgentCourse = candidates[0];
  }

  const hasAttempts = Boolean(summary?.hasAttempts);
  const hasHistory = hasAttempts || hasAnyExamDate || totalDue > 0;
  const isFirstRun = !hasHistory;

  return {
    totalDueQuestions,
    totalDueCards,
    totalDue,
    dueCourseCount,
    nearestExam,
    passedExam,
    urgentCourse,
    hasAnyExamDate,
    hasHistory,
    isFirstRun,
  };
}
