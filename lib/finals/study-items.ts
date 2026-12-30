export type StudySource = { id?: string; label: string; href: string; excerpt?: string };

export type OcclusionMask = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
};

export type StudyOcclusion = {
  documentId: string;
  page: number;
  mode: "hide_all_guess_one";
  activeMaskId: string;
  masks: OcclusionMask[];
};

export type StudyItem = {
  id:string; kind:"card"|"guide"|"quiz"|"note"|"plan"|"bookmark"; title:string; body:string;
  href?:string; sources?:StudySource[]; objectiveIds?:string[];
  occlusion?:StudyOcclusion;
  dueAt?:number; streak?:number; ease?:number; intervalDays?:number; lapses?:number; lastReviewedAt?:number;
  suspended?:boolean; category?:string; confidence?:number;
  completed?:string[]; examDate?:string; minutes?:number; updatedAt:number; deleted?:boolean;
};
export function safeStudyLink(value:string) {
  return /^\/(?:courses\/|api\/finals\/|chat(?:\?|\/))/.test(value) && !/[\\\r\n]/.test(value);
}
const MISTAKE_PREFIX = "mistake:";

function parseMistakeQuestionId(id: string): string | null {
  if (!id.startsWith(MISTAKE_PREFIX)) return null;
  const rest = id.slice(MISTAKE_PREFIX.length);
  if (!rest) return null;
  const sep = rest.indexOf(":");
  if (sep === -1) return rest;
  if (sep === 0 || sep === rest.length - 1) return null;
  const questionId = rest.slice(sep + 1);
  return questionId || null;
}

export function countStudyDeskBadge(items: readonly StudyItem[], now: number): number {
  let count = 0;
  const mistakeQuestionIds = new Set<string>();
  for (const item of items) {
    if (item.deleted) continue;
    if (item.kind === "card") {
      if (!item.suspended && (!item.dueAt || item.dueAt <= now)) count++;
    } else if (item.kind === "guide" || item.kind === "quiz") {
      count++;
    } else if (item.kind === "note") {
      if (!item.body?.trim() && !item.category?.trim()) continue;
      const questionId = parseMistakeQuestionId(item.id);
      if (questionId) mistakeQuestionIds.add(questionId);
    }
  }
  return count + mistakeQuestionIds.size;
}
