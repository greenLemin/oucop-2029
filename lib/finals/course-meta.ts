import type { CourseSummary } from "./types";

export const courses: CourseSummary[] = [
  {
    id: "pharmacy-practice-iii",
    code: "PHAR 7214",
    title: "Pharmacy Practice III",
    term: "Fall final",
  },
  {
    id: "pharmacokinetics",
    code: "PHAR 7834",
    title: "Pharmacokinetics",
    term: "Fall final",
    suggestedMinutes: 120,
  },
  {
    id: "pharmaceutical-biotechnology",
    title: "Pharmaceutical Biotechnology",
    term: "Fall final",
    customOnly: true,
  },
  {
    id: "pharmaceutical-care-i-health-module",
    code: "PHAR 7813",
    title: "Pharmaceutical Care I - Health Module",
    term: "Fall final",
    customOnly: true,
  },
  {
    id: "public-health-policy",
    title: "Public Health & Policy",
    term: "Fall final",
  },
  {
    id: "principles-of-drug-action-ii",
    title: "Principles of Drug Action II",
    term: "Fall final",
    suggestedMinutes: 100,
    customOnly: true,
  },
];

export const activeCourses = courses.filter(
  (course) => course.id !== "public-health-policy",
);

export function findCourseSummary(id: string | undefined) {
  if (!id) return undefined;
  return courses.find((course) => course.id === id);
}
