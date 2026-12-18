import { courses, findCourse } from "./catalog";
import { finalObjectives } from "./final-scope";

export type CourseDocumentMeta = {
  id: string;
  title: string;
};

export type CourseMeta = {
  exams: number;
  documentCount: number;
  objectives: number;
  documents: readonly CourseDocumentMeta[];
};

// Runtime fallback for vite dev and tsx scripts. In Vite `rsc` builds,
// scripts/vite/course-data.ts replaces this module with static metadata
// extracted from data/*.json at build time so cold requests avoid brotli decode.
export const courseMeta: Readonly<Record<string, CourseMeta>> = Object.fromEntries(
  courses.flatMap(({ id }) => {
    const course = findCourse(id);
    if (!course) return [];
    const { data } = course;
    return [[id, {
      exams: Object.keys(data.exams).length,
      documentCount: data.documents.length,
      objectives: finalObjectives(data).length,
      documents: data.documents.map(({ id: documentId, title }) => ({ id: documentId, title })),
    } satisfies CourseMeta]];
  }),
);

export function findCourseMeta(id: string): CourseMeta | undefined {
  return Object.hasOwn(courseMeta, id) ? courseMeta[id] : undefined;
}
