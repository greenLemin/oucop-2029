import { courseExamVersions, hydrateCourseData, isInactiveCourseStub } from "./catalog";
import { allFilesAvailable } from "./files";
import { applyQuestionCorrections, loadQuestionCorrections } from "./question-grading";
import type { CourseData, Question } from "./types";
import { guestBankDigest } from "./guest-practice";
export { guestDrillPool } from "./guest-practice";

// Only submitted-result navigation skips hydrating the full course bank.
// section=history is also used by in-progress Resume links, so it cannot be
// treated as proof that an attempt is already submitted.
export function guestAttemptSkipsBank(params: {
  attemptId?: string | null;
  section?: string | null;
  result?: string | null;
}) {
  return Boolean(params.attemptId && (params.result || params.section === "queue" || params.section === "result"));
}

type Corrections = Awaited<ReturnType<typeof loadQuestionCorrections>>;

export async function healthExamsUnavailable(course: string, data: CourseData) {
  if (course !== "pharmaceutical-care-i-health-module") return false;
  const files = data.documents.filter(doc => doc.kind === "exam" || doc.kind === "exam-key");
  return files.length !== courseExamVersions(data).length * 2 || !await allFilesAvailable(course, files).catch(() => false);
}

export async function guestQuestions(course: string, questions: Question[], corrections: Corrections) {
  const effective = await applyQuestionCorrections({ course, user: "" }, questions, corrections);
  return effective.questions.map(question => ({
    ...question,
    figures: question.figures?.map(figure => ({ ...figure, image: "" })),
  }));
}

// Authored arrays are immutable for the lifetime of a Worker. Cache only a
// digest, never a student's data or an in-flight request from another context.
const revisions = new WeakMap<Question[], { corrections: string; digest: string }>();
const noQuestions: Question[] = [];

export async function guestRevisions(course: string, data: CourseData, versions: string[], corrections?: Corrections) {
  if (!versions.length) return {};
  if (isInactiveCourseStub(data)) {
    const digest = await guestBankDigest([]);
    return Object.fromEntries(versions.map((version) => [version, digest]));
  }
  const [active, hydrated] = await Promise.all([
    corrections !== undefined ? Promise.resolve(corrections) : loadQuestionCorrections({ course, user: "" }),
    versions.length ? hydrateCourseData(course, data) : Promise.resolve(data),
  ]);
  return Object.fromEntries(await Promise.all(versions.map(async version => {
    const questions = hydrated.exams[version] ?? noQuestions;
    const key = active.size ? JSON.stringify(questions.map(q => active.get(q.id)?.revision)) : "";
    const cached = revisions.get(questions);
    if (cached?.corrections === key) return [version, cached.digest] as const;
    const digest = await guestBankDigest(await guestQuestions(course, questions, active));
    revisions.set(questions, { corrections: key, digest });
    return [version, digest] as const;
  })));
}
