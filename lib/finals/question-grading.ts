import { db } from "./db";
import type { AttemptState, Choice, Question, QuestionCorrectionNotice, Source } from "./types";

export const publicHealthRepair = {
  course: "public-health-policy",
  questionId: "php-v1-q11",
  revision: "php-v1-q11-key-c",
  answer: "C",
} as const;

export type CorrectionValue = { answer: Choice; rationale: string; sources: Source[] };
type Scope = { course: string; user: string };
export type ActiveCorrection = { id: string; question_id: string; revision: string };
export type Corrections = Map<string, ActiveCorrection>;

export function originalRevision(course: string, questionId: string) {
  return course === publicHealthRepair.course && questionId === publicHealthRepair.questionId
    ? publicHealthRepair.revision
    : "original";
}

export function questionCorrectionsStatement(scope: Scope) {
  return db().prepare(`SELECT c.id,c.question_id,c.revision FROM finals_question_corrections c
    WHERE c.course=? AND c.subject IN ('',?)
      AND c.seq=(SELECT MAX(p.seq) FROM finals_question_corrections p
        WHERE p.course=c.course AND p.subject=c.subject AND p.question_id=c.question_id)
    ORDER BY c.subject`).bind(scope.course, scope.user);
}

export function correctionsMap(rows: ActiveCorrection[]): Corrections {
  return new Map(rows.map((row) => [row.question_id, row]));
}

export async function loadQuestionCorrections(scope: Scope): Promise<Corrections> {
  const rows = await questionCorrectionsStatement(scope).all<ActiveCorrection>();
  return correctionsMap(rows.results);
}

export async function applyQuestionCorrections(scope: Scope, questions: Question[], active?: Corrections) {
  const current = active ?? await loadQuestionCorrections(scope);
  const revisions: Record<string, string> = Object.create(null);
  const effective = questions.map((question) => {
    const correction = current.get(question.id);
    if (correction && !question.fields?.length) {
      revisions[question.id] = correction.id;
      return { ...question, ...JSON.parse(correction.revision) as CorrectionValue };
    }
    const baseline = originalRevision(scope.course, question.id);
    if (baseline === "original") return question;
    revisions[question.id] = baseline;
    return { ...question, answer: publicHealthRepair.answer };
  });
  return { questions: effective, revisions };
}

export function buildCorrectionNotices(
  questions: Question[],
  state: Pick<AttemptState, "gradingRevisions">,
  active?: Corrections,
): Record<string, QuestionCorrectionNotice> {
  const notices: Record<string, QuestionCorrectionNotice> = Object.create(null);
  if (!active?.size) return notices;
  for (const question of questions) {
    if (question.fields?.length) continue;
    const correction = active.get(question.id);
    if (!correction) continue;
    if (state.gradingRevisions?.[question.id] === correction.id) continue;
    try {
      const parsed = JSON.parse(correction.revision) as CorrectionValue;
      if (parsed.answer === question.answer && parsed.rationale === question.rationale) continue;
      notices[question.id] = {
        correctionId: correction.id,
        answer: parsed.answer,
        rationale: parsed.rationale,
        sources: parsed.sources,
      };
    } catch {
      // Ignore malformed correction payloads when building read-only notices.
    }
  }
  return notices;
}
