import { z } from "zod";
import { loadCourseExam, loadDrillPool, loadQuestionBank } from "./catalog";
import { reconstructCalculationQuestion } from "./calculation-templates";
import { calculationImportItemSchema } from "./guest-drill-contract";
import type { CourseData, Question } from "./types";

export const guestReportSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("premade"), version: z.string().regex(/^V[1-9][0-9]?$/), qid: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("drill"), qid: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("calculation"), calculation: calculationImportItemSchema }).strict(),
  z.object({ kind: z.literal("ai"), artifact: z.string().min(1).max(1_400_000), artifactId: z.string().uuid(),
    qid: z.string().min(1).max(100) }).strict(),
]);

export type GuestReportSource = z.infer<typeof guestReportSourceSchema>;

export class GuestReportSourceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function resolveGuestReportSource(params: {
  course: string;
  data: CourseData;
  source: GuestReportSource;
  verifyArtifact: (artifact: string, course: string) => Promise<{ id: string; questions: Question[] }>;
}): Promise<{ question: Question; identity: string }> {
  const { course, data, source, verifyArtifact } = params;
  let question: Question | undefined;
  let identity = "";

  if (source.kind === "premade") {
    question = (await loadCourseExam(course, source.version, data))?.find(({ id }) => id === source.qid);
  } else if (source.kind === "drill") {
    question = (await loadDrillPool(course, data)).find(({ id }) => id === source.qid)
      ?? (await loadQuestionBank(course, data)).find(({ id }) => id === source.qid);
  } else if (source.kind === "calculation") {
    try {
      question = reconstructCalculationQuestion(course, source.calculation, data, 1);
    } catch (error) {
      throw new GuestReportSourceError(
        error instanceof Error ? error.message : "This calculation question is invalid.",
        422,
      );
    }
    identity = "calc:" + question.id;
  } else {
    const verifiedArtifact = await verifyArtifact(source.artifact, course);
    if (verifiedArtifact.id !== source.artifactId)
      throw new GuestReportSourceError("This generated exam does not match the selected attempt.", 422);
    identity = "ai:" + verifiedArtifact.id;
    question = verifiedArtifact.questions.find(({ id }) => id === source.qid);
  }

  if (!question) throw new GuestReportSourceError("This question is not available in the current course.", 404);
  return { question, identity };
}
