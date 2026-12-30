import { logError } from "../observability/logger";
import { courseExamVersions, hydrateCourseData, isInactiveCourseStub } from "./catalog";
import { listCoursePdfKeys } from "./files";
import { pdfObjectKey } from "./pdf-serving";
import { examDocumentId } from "./premade";
import { applyQuestionCorrections, loadQuestionCorrections } from "./question-grading";
import type { CourseData, Question } from "./types";
import { guestBankDigest, guestDrillPool, guestDrillRevisionKey } from "./guest-practice";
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

export async function healthExamsUnavailable(course: string, data: CourseData, version?: string) {
  if (course !== "pharmaceutical-care-i-health-module") return false;
  const allExamFiles = data.documents.filter((doc) => doc.kind === "exam" || doc.kind === "exam-key");
  const files = version
    ? (() => {
        const targetIds = new Set([examDocumentId(version, false), examDocumentId(version, true)]);
        return allExamFiles.filter((doc) => targetIds.has(doc.id));
      })()
    : allExamFiles;
  const expectedCount = version ? 2 : courseExamVersions(data).length * 2;
  if (files.length !== expectedCount) return true;
  const requiredKeys = files.map((doc) => pdfObjectKey(course, doc));
  // Pass every exam PDF key so a missing other-version PDF shortens the
  // isolate cache to the negative TTL even when this call only checks one version.
  const allExamKeys = allExamFiles.map((doc) => pdfObjectKey(course, doc));
  try {
    const keys = await listCoursePdfKeys(course, allExamKeys);
    if (!keys) return false;
    return requiredKeys.some((key) => !keys.has(key));
  } catch (error) {
    logError("health_exams_availability_check_failed", {
      course,
      version: version ?? null,
      name: error instanceof Error ? error.name : "Unknown",
    });
    return false;
  }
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
const drillRevisions = new WeakMap<CourseData, { key: string; digest: string }>();
const noQuestions: Question[] = [];

export async function guestRevisions(
  course: string,
  data: CourseData,
  versions: string[],
  preloadedCorrections?: Corrections,
) {
  if (isInactiveCourseStub(data)) {
    if (!versions.length) return {};
    const digest = await guestBankDigest([]);
    return {
      ...Object.fromEntries(versions.map((version) => [version, digest])),
      [guestDrillRevisionKey]: digest,
    };
  }
  const [active, hydrated] = await Promise.all([
    preloadedCorrections !== undefined
      ? Promise.resolve(preloadedCorrections)
      : loadQuestionCorrections({ course, user: "" }),
    hydrateCourseData(course, data),
  ]);
  const drillPoolQuestions = guestDrillPool(hydrated, versions);
  if (!versions.length && !drillPoolQuestions.length) return {};
  const entries = await Promise.all(versions.map(async version => {
    const questions = hydrated.exams[version] ?? noQuestions;
    const key = active.size ? JSON.stringify(questions.map(q => active.get(q.id)?.revision)) : "";
    const cached = revisions.get(questions);
    if (cached?.corrections === key) return [version, cached.digest] as const;
    const digest = await guestBankDigest(await guestQuestions(course, questions, active));
    revisions.set(questions, { corrections: key, digest });
    return [version, digest] as const;
  }));
  const drillCorrectionsKey = active.size ? JSON.stringify(drillPoolQuestions.map((q) => active.get(q.id)?.revision)) : "";
  const drillCacheKey = `${versions.join(",")}\0${drillCorrectionsKey}`;
  const cachedDrill = drillRevisions.get(hydrated);
  let drillDigest: string;
  if (cachedDrill?.key === drillCacheKey) {
    drillDigest = cachedDrill.digest;
  } else {
    drillDigest = await guestBankDigest(await guestQuestions(course, drillPoolQuestions, active));
    drillRevisions.set(hydrated, { key: drillCacheKey, digest: drillDigest });
  }
  return {
    ...Object.fromEntries(entries),
    [guestDrillRevisionKey]: drillDigest,
  };
}
