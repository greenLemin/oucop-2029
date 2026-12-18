export type StudyItem = {
  id:string; kind:"card"|"guide"|"quiz"|"note"|"plan"; title:string; body:string;
  href?:string; sources?:{label:string;href:string}[]; objectiveIds?:string[];
  dueAt?:number; streak?:number; ease?:number; intervalDays?:number; lapses?:number; stepIndex?:number;
  suspended?:boolean; category?:string; confidence?:number;
  completed?:string[]; examDate?:string; minutes?:number; dailyReviewCap?:number; updatedAt:number; deleted?:boolean;
};
export function safeStudyLink(value:string) {
  return /^\/(?:courses\/|api\/finals\/|chat(?:\?|\/))/.test(value) && !/[\\\r\n]/.test(value);
}
