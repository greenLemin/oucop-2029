import { courseExamVersions, findCourse, hydrateCourseData, isInactiveCourseStub, loadCourseExam } from "@/lib/finals/catalog";
import { errorResponse, FinalsError, json } from "@/lib/finals/db";
import { guestDrillPool, guestQuestions, healthExamsUnavailable } from "@/lib/finals/guest-bank";
import { guestBankDigest } from "@/lib/finals/guest-practice";
import { loadQuestionCorrections } from "@/lib/finals/question-grading";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ course: string }> }) {
  try {
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const { data } = catalog;
    if (isInactiveCourseStub(data)) throw new FinalsError("This course is unavailable.", 404);
    const versions = courseExamVersions(data);
    const query = new URL(request.url).searchParams;
    const version = query.get("version");
    const pool = query.get("pool");
    if (query.size !== 1 || !(pool === "drills" || version && versions.includes(version))) {
      throw new FinalsError("Choose an available exam or quick drill.", 404);
    }

    if (version) {
      const [unavailableResult, correctionsResult, examResult] = await Promise.allSettled([
        healthExamsUnavailable(course, data),
        loadQuestionCorrections({ course, user: "" }),
        loadCourseExam(course, version, data),
      ]);
      if (unavailableResult.status === "rejected") throw unavailableResult.reason;
      if (unavailableResult.value) throw new FinalsError("Practice PDFs are temporarily unavailable. Try again soon.", 503);
      if (correctionsResult.status === "rejected") throw correctionsResult.reason;
      if (examResult.status === "rejected") throw examResult.reason;
      const exam = examResult.value;
      if (!exam?.length) throw new FinalsError("Course questions are temporarily unavailable. Try again soon.", 503);
      const questions = await guestQuestions(course, exam, correctionsResult.value);
      return json({ version, revision: await guestBankDigest(questions), questions });
    }
    const [unavailable, corrections, hydrated] = await Promise.all([
      healthExamsUnavailable(course, data),
      loadQuestionCorrections({ course, user: "" }),
      hydrateCourseData(course, data),
    ]);
    if (!unavailable && versions.some((item) => !hydrated.exams[item]?.length)) {
      throw new FinalsError("Course questions are temporarily unavailable. Try again soon.", 503);
    }
    const questions = guestDrillPool(hydrated, unavailable ? [] : versions);
    return json({ questions: await guestQuestions(course, questions, corrections) });
  } catch (error) {
    return errorResponse(error);
  }
}
