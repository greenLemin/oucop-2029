export const GENERAL_STUDY_COURSE = "general";

export const STUDY_COURSE_TITLES: Readonly<Record<string, string>> = {
  [GENERAL_STUDY_COURSE]: "General",
  "pharmacy-practice-iii": "Pharmacy Practice III",
  pharmacokinetics: "Pharmacokinetics",
  "pharmaceutical-biotechnology": "Pharmaceutical Biotechnology",
  "pharmaceutical-care-i-health-module": "Pharmaceutical Care I - Health Module",
  "public-health-policy": "Public Health & Policy",
  "principles-of-drug-action-ii": "Principles of Drug Action II",
};

export function studyCourseTitle(course: string): string {
  return STUDY_COURSE_TITLES[course] ?? course;
}

export type StudyItem = {
  id:string; kind:"card"|"guide"|"quiz"|"note"|"plan"; title:string; body:string;
  href?:string; sources?:{label:string;href:string}[]; objectiveIds?:string[];
  dueAt?:number; streak?:number; ease?:number; intervalDays?:number; lapses?:number; stepIndex?:number;
  suspended?:boolean; category?:string; confidence?:number;
  completed?:string[]; examDate?:string; minutes?:number; dailyReviewCap?:number; updatedAt:number; deleted?:boolean;
};

export function isNotebookItem(item: StudyItem): boolean {
  return !item.deleted && item.kind !== "plan" && !item.id.startsWith("confidence:");
}

export function safeStudyLink(value:string) {
  return /^\/(?:courses\/|api\/finals\/|chat(?:\?|\/))/.test(value) && !/[\\\r\n]/.test(value);
}
