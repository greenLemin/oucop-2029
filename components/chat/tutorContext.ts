import { getData } from "@/components/finals/client";
import {
  getGuestTutorAttempt,
  listGuestTutorAttemptContexts,
} from "@/lib/finals/guest-store";
import type { Attempt, Objective } from "@/lib/finals/types";

export type TutorCourse = {
  id: string;
  title: string;
  signedIn: boolean;
  mode?: string;
  documents?: { id: string; title: string }[];
  page?: number;
  thread?: string;
  objective?: string;
  attempt?: string;
  question?: string;
  focus?: string;
  objectives: Objective[];
};
type TutorContext = { label: string; prompt: string; context: string };
const printable = (value: unknown) =>
  typeof value === "string"
    ? value
    : value == null
      ? "No response"
      : JSON.stringify(value);
const limit = (value: string) => value.slice(0, 16000);

export async function loadTutorContext(
  course: TutorCourse,
): Promise<TutorContext | undefined> {
  if (course.question && !course.attempt)
    throw new Error(
      "This question link is missing its study session. Please open it again from your review.",
    );
  if (course.attempt) {
    let attempt: Attempt | undefined;
    try {
      attempt = course.signedIn
        ? await getData<Attempt>(course.id, {
            view: "attempt",
            id: course.attempt,
          })
        : await getGuestTutorAttempt(
            course.id,
            course.attempt,
            course.objectives,
          );
    } catch {
      throw new Error(
        "This study session could not be opened. Please return to your review and try again.",
      );
    }
    if (!attempt)
      throw new Error(
        "This study session is unavailable in this course or browser.",
      );
    if (course.question) {
      const question = attempt.questions.find((q) => q.id === course.question);
      const feedback = attempt.feedback[course.question];
      if (!question || !feedback)
        throw new Error(
          "This question is unavailable or has not been checked yet. Check it or submit the session first.",
        );
      const lines = [
        `Course: ${course.title}`,
        `Session: ${attempt.title}`,
        `Question ${question.number}: ${question.stem}`,
        ...question.options.map(
          (option, i) => `${String.fromCharCode(65 + i)}. ${option}`,
        ),
        `Student response: ${printable(feedback.response)}`,
        `Correct answer: ${[feedback.answer, feedback.answerText].filter(Boolean).join(" — ") || (feedback.fieldResults?.length ? "See fields below" : "Not provided")}`,
        ...(feedback.fieldResults ?? []).map(
          (field) =>
            `${field.label}: response ${field.response || "blank"}; expected ${field.expected} ${field.unit}; ${field.correct ? "correct" : "incorrect"}`,
        ),
        `Result: ${feedback.correct ? "Correct" : "Incorrect"}`,
        `Rationale: ${feedback.rationale}`,
        `Objectives: ${feedback.objectiveIds.map((id) => course.objectives.find((o) => o.id === id)?.title ?? id).join(", ")}`,
      ];
      return {
        label: `Question ${question.number} · ${attempt.title}`,
        prompt: feedback.correct
          ? "Explain the reasoning behind the correct answer."
          : "Explain how to solve this question and where my reasoning went wrong.",
        context: limit(lines.join("\n")),
      };
    }
    if (course.focus === "plan") {
      if (attempt.submittedAt === null)
        throw new Error(
          "Submit this session before building a study plan from its results.",
        );
      const scores = attempt.objectives.map(
        (o) => `${o.title}: ${o.correct}/${o.total} correct`,
      );
      return {
        label: `Study plan · ${attempt.title}`,
        prompt: "Help me make a study plan based on these results.",
        context: limit(
          [
            `Course: ${course.title}`,
            `Session: ${attempt.title}`,
            `Score: ${attempt.score ?? "unavailable"}/${attempt.total}`,
            ...scores,
          ].join("\n"),
        ),
      };
    }
  }
  const objective = course.objectives.find((o) => o.id === course.objective);
  if (course.documents?.length || objective) {
    const label =
      course.documents?.map((d) => d.title).join(" vs ") || objective!.title;
    const topic = label + (course.page ? " · page " + course.page : "");
    return {
      label: topic,
      context: limit(topic),
      prompt:
        ({
          guide: "Build a study guide for ",
          cards: "Make flashcards for ",
          quiz: "Quiz me on ",
          compare: "Compare the main ideas in ",
          teach: "Teach me ",
        }[course.mode ?? ""] ?? "Explain the key points in ") +
        topic +
        ".",
    };
  }
  if (course.focus !== "plan") return undefined;
  let scores: { id: string; correct: number; total: number }[];
  if (course.signedIn) {
    const review = await getData<{
      coverage: { id: string; correct: number; answered: number }[];
    }>(course.id, { view: "review" });
    scores = review.coverage
      .filter((o) => o.answered > 0)
      .map((o) => ({ id: o.id, correct: o.correct, total: o.answered }));
  } else {
    const attempts = (
      await listGuestTutorAttemptContexts(course.id, course.objectives)
    ).filter((a) => a.submittedAt !== null);
    const totals = new Map<
      string,
      { id: string; correct: number; total: number }
    >();
    for (const attempt of attempts)
      for (const score of attempt.objectives) {
        const current = totals.get(score.id) ?? {
          id: score.id,
          correct: 0,
          total: 0,
        };
        current.correct += score.correct;
        current.total += score.total;
        totals.set(score.id, current);
      }
    scores = [...totals.values()];
  }
  if (!scores.length) return undefined;
  return {
    label: "Study plan · Review",
    prompt: "Help me make a study plan based on my objective performance.",
    context: limit(
      [
        `Course: ${course.title}`,
        ...scores.map(
          (o) =>
            `${course.objectives.find((item) => item.id === o.id)?.title ?? o.id}: ${o.correct}/${o.total} correct`,
        ),
      ].join("\n"),
    ),
  };
}
