import { scorePercent } from "./decimal-compare";
import type { AttemptTrend, AttemptTrendPoint } from "./types";

export const ATTEMPT_TREND_MAX_POINTS = 20;
export const ATTEMPT_TREND_RECENT_WINDOW = 5;

export type AttemptTrendInput = {
  id: string;
  title: string;
  submittedAt: number | null;
  mode: "exam" | "study";
  kind?: "premade" | "drill" | "ai";
  version?: string | null;
  customExamId?: string | null;
  score: number | null;
  total: number;
  needsRefresh?: boolean;
};

export type AttemptTrendModeTotal = {
  mode: "exam" | "study";
  count: number;
  correct: number;
  total: number;
};

function weightedPercent(correct: number, total: number): number | null {
  if (!Number.isFinite(correct) || !Number.isFinite(total) || total <= 0) return null;
  return scorePercent(correct, total);
}

function resolveKind(item: Pick<AttemptTrendInput, "kind" | "version" | "customExamId">): "premade" | "drill" | "ai" {
  if (item.kind) return item.kind;
  if (item.customExamId) return "ai";
  if (item.version) return "premade";
  return "drill";
}

function toPoint(item: AttemptTrendInput): AttemptTrendPoint | null {
  if (item.needsRefresh) return null;
  if (item.submittedAt === null || !Number.isFinite(item.submittedAt)) return null;
  if (item.score === null || !Number.isFinite(item.score)) return null;
  if (!Number.isFinite(item.total) || item.total <= 0) return null;
  if (item.mode !== "exam" && item.mode !== "study") return null;
  const score = Math.max(0, Math.min(item.total, item.score));
  return {
    id: item.id,
    title: item.title,
    submittedAt: item.submittedAt,
    mode: item.mode,
    kind: resolveKind(item),
    score,
    total: item.total,
    percent: scorePercent(score, item.total),
  };
}

export function buildAttemptTrendFromParts(
  recentDescending: AttemptTrendInput[],
  modeTotals: AttemptTrendModeTotal[],
): AttemptTrend {
  const recentValid: AttemptTrendPoint[] = [];
  for (const item of recentDescending) {
    const point = toPoint(item);
    if (point) recentValid.push(point);
  }
  recentValid.sort((a, b) => b.submittedAt - a.submittedAt || b.id.localeCompare(a.id));
  const points = recentValid.slice(0, ATTEMPT_TREND_MAX_POINTS).reverse();

  let examCount = 0;
  let examCorrect = 0;
  let examTotal = 0;
  let studyCount = 0;
  let studyCorrect = 0;
  let studyTotal = 0;

  for (const bucket of modeTotals) {
    const count = Number(bucket.count) || 0;
    const correct = Number(bucket.correct) || 0;
    const total = Number(bucket.total) || 0;
    if (count <= 0 || total <= 0) continue;
    if (bucket.mode === "exam") {
      examCount += count;
      examCorrect += correct;
      examTotal += total;
    } else if (bucket.mode === "study") {
      studyCount += count;
      studyCorrect += correct;
      studyTotal += total;
    }
  }

  const submittedCount = examCount + studyCount;
  const overallPercent = weightedPercent(examCorrect + studyCorrect, examTotal + studyTotal);
  const recentSlice = points.slice(-ATTEMPT_TREND_RECENT_WINDOW);
  let recentCorrect = 0;
  let recentTotal = 0;
  for (const point of recentSlice) {
    recentCorrect += point.score;
    recentTotal += point.total;
  }
  const recentFivePercent = weightedPercent(recentCorrect, recentTotal);
  const recentFiveDelta =
    recentFivePercent !== null && overallPercent !== null
      ? recentFivePercent - overallPercent
      : null;

  return {
    points,
    summary: {
      submittedCount,
      overallPercent,
      recentFivePercent,
      recentFiveDelta,
      examPercent: weightedPercent(examCorrect, examTotal),
      examCount,
      studyPercent: weightedPercent(studyCorrect, studyTotal),
      studyCount,
    },
  };
}

export function computeAttemptTrend(attempts: AttemptTrendInput[]): AttemptTrend {
  const validPoints: AttemptTrendPoint[] = [];
  const exam = { mode: "exam" as const, count: 0, correct: 0, total: 0 };
  const study = { mode: "study" as const, count: 0, correct: 0, total: 0 };

  for (const attempt of attempts) {
    const point = toPoint(attempt);
    if (!point) continue;
    validPoints.push(point);
    const bucket = point.mode === "exam" ? exam : study;
    bucket.count += 1;
    bucket.correct += point.score;
    bucket.total += point.total;
  }

  return buildAttemptTrendFromParts(validPoints, [exam, study]);
}
