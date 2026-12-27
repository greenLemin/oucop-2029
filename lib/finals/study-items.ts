export type StudyItem = {
  id:string; kind:"card"|"guide"|"quiz"|"note"|"plan"; title:string; body:string;
  href?:string; sources?:{label:string;href:string}[]; objectiveIds?:string[];
  dueAt?:number; streak?:number; ease?:number; intervalDays?:number; lapses?:number; lastReviewedAt?:number;
  suspended?:boolean; category?:string; confidence?:number;
  completed?:string[]; examDate?:string; minutes?:number; updatedAt:number; deleted?:boolean;
};
export function safeStudyLink(value:string) {
  return /^\/(?:courses\/|api\/finals\/|chat(?:\?|\/))/.test(value) && !/[\\\r\n]/.test(value);
}
export function countStudyDeskBadge(items: readonly StudyItem[], now: number): number {
  let count = 0;
  for (const item of items) {
    if (item.deleted) continue;
    if (item.kind === "card") {
      if (!item.suspended && (!item.dueAt || item.dueAt <= now)) count++;
    } else if (item.kind === "guide" || item.kind === "quiz") {
      count++;
    }
  }
  return count;
}
