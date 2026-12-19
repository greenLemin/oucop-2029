import {
  courseExamVersions,
  findCourse,
  hydrateCourseData,
  isInactiveCourseStub,
  loadCourseExam,
} from "@/lib/finals/catalog";
import { errorResponse, FinalsError, json } from "@/lib/finals/db";
import {
  guestDrillPool,
  guestQuestions,
  healthExamsUnavailable,
} from "@/lib/finals/guest-bank";
import { guestBankDigest } from "@/lib/finals/guest-practice";
import { loadQuestionCorrections } from "@/lib/finals/question-grading";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ course: string }> },
) {
  try {
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const { data } = catalog;
    if (isInactiveCourseStub(data))
      throw new FinalsError("This course is unavailable.", 404);
    const versions = courseExamVersions(data);
    const query = new URL(request.url).searchParams;
    const version = query.get("version");
    const pool = query.get("pool");
    if (
      query.size !== 1 ||
      !(pool === "drills" || (version && versions.includes(version)))
    ) {
      throw new FinalsError("Choose an available exam or quick drill.", 404);
    }

    const unavailable = await healthExamsUnavailable(course, data);
    if (version && unavailable)
      throw new FinalsError(
        "Practice PDFs are temporarily unavailable. Try again soon.",
        503,
      );
    const corrections = await loadQuestionCorrections({ course, user: "" });
    if (version) {
      const exam = await loadCourseExam(course, version, data);
      if (!exam?.length)
        throw new FinalsError(
          "Course questions are temporarily unavailable. Try again soon.",
          503,
        );
      const questions = await guestQuestions(course, exam, corrections);
      return json({
        version,
        revision: await guestBankDigest(questions),
        questions,
      });
    }
    const hydrated = await hydrateCourseData(course, data);
    if (
      !unavailable &&
      versions.some((version) => !hydrated.exams[version]?.length)
    ) {
      throw new FinalsError(
        "Course questions are temporarily unavailable. Try again soon.",
        503,
      );
    }
    const questions = guestDrillPool(hydrated, unavailable ? [] : versions);
    return json({
      questions: await guestQuestions(course, questions, corrections),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
