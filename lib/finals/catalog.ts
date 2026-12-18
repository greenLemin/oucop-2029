import pharmacyPractice from "../../data/pharmacy-practice-iii.json";
import pharmacokinetics from "../../data/pharmacokinetics.json";
import biotechnology from "../../data/pharmaceutical-biotechnology.json";
import healthModule from "../../data/pharmaceutical-care-i-health-module.json";
import publicHealth from "../../data/public-health-policy.json";
import drugAction from "../../data/principles-of-drug-action-ii.json";
import { fieldCorrect, gradeAnswer } from "./answers";
import { choices } from "./types";
import { featuredVersions } from "./premade";
import { finalObjectives } from "./final-scope";
export { versionTitle } from "./premade";
import type { AttemptState, CourseData, CourseSummary, Objective, Question, QuestionReview, QuestionView } from "./types";

export const courses: CourseSummary[] = [
  { id: "pharmacy-practice-iii", code: "PHAR 7214", title: "Pharmacy Practice III", term: "Fall final" },
  { id: "pharmacokinetics", code: "PHAR 7834", title: "Pharmacokinetics", term: "Fall final", suggestedMinutes: 120 },
  { id: "pharmaceutical-biotechnology", code: "Biotech", title: "Pharmaceutical Biotechnology", term: "Fall final", customOnly: true },
  { id: "pharmaceutical-care-i-health-module", code: "PHAR 7813", title: "Pharmaceutical Care I - Health Module", term: "Fall final", customOnly: true },
  { id: "public-health-policy", title: "Public Health & Policy", term: "Fall final" },
  { id: "principles-of-drug-action-ii", code: "PHAR 7422", title: "Principles of Drug Action II", term: "Fall final", suggestedMinutes: 100, customOnly: true },
];

export const activeCourses = courses.filter((course) => course.id !== "public-health-policy");

const dataByCourse: Readonly<Record<string, CourseData>> = {
  "pharmacy-practice-iii": pharmacyPractice as CourseData,
  pharmacokinetics: pharmacokinetics as CourseData,
  "pharmaceutical-biotechnology": biotechnology as CourseData,
  "pharmaceutical-care-i-health-module": healthModule as CourseData,
  "public-health-policy": publicHealth as CourseData,
  "principles-of-drug-action-ii": drugAction as CourseData,
};

export function findCourse(id: string) {
  const summary = courses.find((course) => course.id === id);
  const data = Object.hasOwn(dataByCourse, id) ? dataByCourse[id] : undefined;
  if (!summary || !data) return;
  return { ...summary, data };
}

export function allQuestions(data: CourseData) {
  return Object.values(data.exams).flat();
}

export function questionBank(data: CourseData) {
  return [...allQuestions(data), ...(data.drills ?? [])];
}

export function questionBankMap(data: CourseData): ReadonlyMap<string, Question> {
  const bank = new Map<string, Question>();
  for (const question of questionBank(data)) bank.set(question.id, question);
  return bank;
}

export function drillPool(data: CourseData) {
  if (data.finalScope) {
    const active = new Set(finalObjectives(data).map(({ id }) => id));
    const exams = featuredVersions(Object.keys(data.exams)).flatMap((version) => data.exams[version]);
    return [...exams, ...(data.drills ?? [])].filter((question) =>
      !question.archived && question.objectiveIds.every((id) => active.has(id)));
  }
  return questionBank(data).filter((question) => !question.archived);
}

export function resolveQuestions(data: CourseData, ids: string[], bank?: ReadonlyMap<string, Question>) {
  const questionMap = bank ?? questionBankMap(data);
  return ids.map((id) => {
    const question = questionMap.get(id);
    if (!question) throw new Error("A saved question is unavailable.");
    return question;
  });
}

export function publicQuestion({ id, number, stem, options, fields, figures, provenance }: Question): QuestionView {
  return {
    id, number, stem, options,
    ...(provenance ? { provenance } : {}),
    ...(figures?.length ? { figures: figures.map(({ id, alt, documentId, page }) => ({ id, alt, documentId, page })) } : {}),
    ...(fields?.length ? { fields: fields.map(({ id: field, label, unit, decimals }) => ({ id: field, label, unit, decimals })) } : {}),
  };
}

export function reviewQuestion(question: Question, state: AttemptState): QuestionReview {
  const response = state.answers[question.id] ?? null;
  const fieldResults = question.fields?.map(({ id, label, unit, decimals, expected, ...rest }) => {
    const value = response && typeof response === "object" ? response[id] ?? "" : "";
    return { id, label, unit, decimals, expected, response: value, correct: fieldCorrect({ id, label, unit, decimals, expected, ...rest }, value) };
  });
  return {
    id: question.id,
    ...(question.answer ? { answer: question.answer } : {}),
    ...(question.answerText ? { answerText: question.answerText } : {}),
    ...(fieldResults ? { fieldResults } : {}),
    response,
    correct: fieldResults ? fieldResults.every(({ correct }) => correct) : gradeAnswer(question, response ?? undefined),
    rationale: question.rationale,
    objectiveIds: question.objectiveIds,
    sources: question.sources,
    ...(question.provenance ? { provenance: question.provenance } : {}),
  };
}
export function objectiveScores(objectives: Objective[], reviews: QuestionReview[]) {
  const counts = new Map<string, { total: number; correct: number }>();
  for (const review of reviews) {
    const objectiveIds = review.objectiveIds.length > 1 ? new Set(review.objectiveIds) : review.objectiveIds;
    for (const id of objectiveIds) {
      const entry = counts.get(id);
      if (entry) {
        entry.total++;
        if (review.correct) entry.correct++;
      } else {
        counts.set(id, { total: 1, correct: review.correct ? 1 : 0 });
      }
    }
  }
  return objectives.flatMap((objective) => {
    const entry = counts.get(objective.id);
    return entry ? [{ ...objective, total: entry.total, correct: entry.correct }] : [];
  });
}

export function drillQuestions(data: CourseData, objective: string, count = 10, progress?: ReadonlyMap<string, boolean>) {
  const objectives = new Set(data.objectives.filter((item) => item.id === objective || item.topic === objective).map((item) => item.id));
  const bank = drillPool(data).filter((question) => objective === "mixed" || question.objectiveIds.some((id) => objectives.has(id)));
  const byStem = new Map<string, { question: Question; rank: number }>();
  for (const question of bank) {
    const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    const missed = progress?.get(question.id);
    const rank = missed === undefined ? 0 : missed ? 1 : 2;
    const existing = byStem.get(key);
    if (!existing || rank >= existing.rank) byStem.set(key, { question, rank });
  }
  const sample = [...byStem.values()].map((item) => ({ ...item, tie: Math.random() }));
  return sample.sort((a, b) => a.rank - b.rank || a.tie - b.tie).slice(0, count).map(({ question }) => question);
}

export function findDocument(data: Pick<CourseData, "documents">, id: string) {
  return data.documents.find((document) => document.id === id);
}

export function validateCourse(data: CourseData) {
  const questions = questionBank(data);
  const documentIds = new Set(data.documents.map(({ id }) => id));
  const objectiveIds = new Set(data.objectives.map(({ id }) => id));
  const ids = new Set(questions.map(({ id }) => id));
  for (const [version, exam] of Object.entries(data.exams)) {
    if (!exam.length || exam.some((question, index) => question.number !== index + 1))
      throw new Error("Invalid question numbering in " + version);
  }
  if (ids.size !== questions.length || documentIds.size !== data.documents.length || objectiveIds.size !== data.objectives.length)
    throw new Error("Duplicate course IDs.");
  for (const objective of data.objectives) {
    if (objective.evidencePages?.some(({ documentId, page }) => {
      const document = findDocument(data, documentId);
      return !document || document.kind === "scope-guide" || !Number.isInteger(page) || page < 1 || page > document.pages;
    })) throw new Error("Invalid source page for " + objective.id);
  }
  for (const question of questions) {
    const fields = question.fields;
    const validAnswer = fields?.length
      ? !question.options.length && question.answer === undefined && new Set(fields.map(({ id }) => id)).size === fields.length &&
        fields.every((field) => field.id && field.label && field.expected && fieldCorrect(field, field.expected))
      : [4, 5].includes(question.options.length) && question.answer !== undefined &&
        choices.slice(0, question.options.length).includes(question.answer);
    if (!validAnswer || !question.stem.trim() || !question.rationale.trim() ||
      !question.objectiveIds.length || question.objectiveIds.some((id) => !objectiveIds.has(id)) ||
      !question.sources.length || question.sources.some((source) => {
        const document = findDocument(data, source.documentId);
        return !document || (source.page !== null && (source.page < 1 || source.page > document.pages));
      })) throw new Error("Invalid question " + question.id);
  }
}
