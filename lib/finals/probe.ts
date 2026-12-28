import { finalObjectives } from "./final-scope";
import type { CourseData } from "./types";

const EXCLUDED_PROBE_DOC_KINDS = new Set(["exam", "exam-key", "assignment-key", "scope-guide"]);

export const COURSE_PROBE_QUESTIONS: Readonly<Record<string, string>> = {
  "pharmacy-practice-iii": "What makes an ointment an occlusive vehicle in the course material?",
  pharmacokinetics: "How does the course define AUC in noncompartmental analysis?",
  "public-health-policy": "How does the course define the health production function in healthcare?",
  "pharmaceutical-biotechnology": "How does the course distinguish monoclonal antibody biosimilars from reference biologics and small-molecule generics?",
  "pharmaceutical-care-i-health-module": "How does the course define the anion gap and corrected sodium calculations on a metabolic panel?",
  "principles-of-drug-action-ii": "How does the course compare first-generation and second-generation H1 receptor blockers?",
};

export function courseProbeQuestion(course: { id: string; title: string; data: CourseData }): string {
  if (Object.hasOwn(COURSE_PROBE_QUESTIONS, course.id)) {
    return COURSE_PROBE_QUESTIONS[course.id];
  }
  const objective = finalObjectives(course.data).find((item) => item.title.trim().length > 0)
    ?? course.data.objectives.find((item) => item.title.trim().length > 0);
  if (objective) {
    return `Based on the course material, explain: ${objective.title.trim()}`;
  }
  const teachingDoc = course.data.documents.find(
    (doc) => !EXCLUDED_PROBE_DOC_KINDS.has(doc.kind) && doc.title.trim().length > 0,
  );
  if (teachingDoc) {
    return `What key concepts does the course cover in ${teachingDoc.title.trim()}?`;
  }
  return `What are the key foundational concepts covered in ${course.title}?`;
}
