import { db } from "./db";
import type { Choice, Question, Source } from "./types";

export const publicHealthRepair = {
  course: "public-health-policy",
  questionId: "php-v1-q11",
  revision: "php-v1-q11-key-c",
  answer: "C",
} as const;

export type CorrectionValue = { answer: Choice; rationale: string; sources: Source[] };
type Scope = { course: string; user: string };
export type ActiveCorrection = { seq?: number | string; id: string; question_id: string; revision: string };
export type ParsedActiveCorrection = {
  seq: number;
  id: string;
  question_id: string;
  revision: string;
  parsed: CorrectionValue;
};
export type Corrections = Map<string, ParsedActiveCorrection>;

export function originalRevision(course: string, questionId: string) {
  return course === publicHealthRepair.course && questionId === publicHealthRepair.questionId
    ? publicHealthRepair.revision
    : "original";
}

export function questionCorrectionsStatement(scope: Scope) {
  return db().prepare(`SELECT c.seq,c.id,c.question_id,c.revision FROM finals_question_corrections c
    WHERE c.course=? AND c.subject IN ('',?)
      AND c.seq=(SELECT MAX(p.seq) FROM finals_question_corrections p
        WHERE p.course=c.course AND p.subject=c.subject AND p.question_id=c.question_id)
    ORDER BY c.subject`).bind(scope.course, scope.user);
}

export function correctionsMap(rows: ActiveCorrection[]): Corrections {
  const map: Corrections = new Map();
  for (const row of rows) {
    map.set(row.question_id, {
      ...row,
      seq: Number(row.seq ?? 0) || 0,
      parsed: JSON.parse(row.revision) as CorrectionValue,
    });
  }
  return map;
}

export function maxCorrectionSeq(corrections: Corrections): number {
  let max = 0;
  for (const correction of corrections.values()) {
    if (correction.seq > max) max = correction.seq;
  }
  return max;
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
      return { ...question, ...correction.parsed };
    }
    const baseline = originalRevision(scope.course, question.id);
    if (baseline === "original") return question;
    revisions[question.id] = baseline;
    return { ...question, answer: publicHealthRepair.answer };
  });
  return { questions: effective, revisions, correctionSeq: maxCorrectionSeq(current) };
}
