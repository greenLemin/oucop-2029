export type MediaKind = "image" | "video";

export type Thread = {
  pinned?:number;
  id: string;
  title: string;
  headId?: string;
  updatedAt: string;
  threadSkillIds?: string[];
};

export type QuizQuestion = {
  id: string;
  prompt: string;
  choices: string[];
};

export type QuizAttempt = {
  answers: Record<string, number>;
  score: number;
  total: number;
  results: {
    id: string;
    correct: boolean;
    answer: number;
    rationale: string;
    source?:{label:string;href:string;excerpt?:string};
  }[];
};

export type MessageUsage = {
  input: number;
  output?: number;
  context: number;
  estimated: boolean;
};

export type Message = {
  studyContext?: { label: string; context: string };
  id: string;
  parentId?: string | null;
  role: string;
  text: string;
  status?: string;
  reasoning?: string;
  reasoningSummary?: string;
  citations?: { id: string; label: string; href: string; excerpt?:string }[];
  usage?: MessageUsage;
  quizEligible?: boolean;
  thinkingSeconds?: number;
  quiz?: {
    id: string;
    title: string;
    questions: QuizQuestion[];
    attempt?: QuizAttempt;
  };
};

export type BranchRef = {
  id: string;
  parentId?: string | null;
  role: string;
  text: string;
};

export type Model = {
  key: string;
  label: string;
  efforts: string[];
  defaultEffort: string;
  context: number;
  status: string;
  reason?: string;
  media?: MediaKind[];
};

export type EmbeddingInfo = {
  alias?: string;
  media?: MediaKind[];
  reason?: string;
};

export type Checkpoint = {
  id: string;
  messageId: string;
  summary: string;
  inputTokens: number;
  createdAt: string;
};

export type Skill = {
  id: string;
  name: string;
  slug: string;
  description: string;
  instructions: string;
};

export type CourseSource = {
  id: string;
  label: string;
  course: string;
  kind?: string;
  pages?: number;
};

const DOCUMENT_KIND_LABELS: Record<string, string> = {
  slide: "Slides",
  handout: "Handout",
  assignment: "Assignment",
  "assignment-key": "Assignment key",
  reference: "Reference",
  case: "Case",
  supplement: "Study pack",
  drugs: "Drug reference",
  exam: "Practice exam",
  "exam-key": "Answer key",
  "scope-guide": "Scope guide",
  "calculation-reference": "Calculation reference",
  "study-guide": "Final exam notes",
};

export function documentKindLabel(kind?: string) {
  if (!kind) return "";
  return DOCUMENT_KIND_LABELS[kind] ?? kind.replace(/-/g, " ");
}

export type AttachmentItem = {
  id: string;
  name: string;
  status: string;
  mimeType: string;
};

export const EFFORT_LABELS: Record<string, string> = {
  off: "Fast",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export function effortLabel(effort: string) {
  return EFFORT_LABELS[effort] ?? effort;
}

export function modelCapabilityNote(model: Model) {
  const media = model.media ?? [];
  if (media.includes("image") && media.includes("video"))
    return "Text, images & video";
  if (media.includes("image")) return "Text & images";
  return "Text";
}

export function compactModelName(label: string) {
  if (label === "DeepSeek V4.1 Flash 1017") return "DeepSeek V4.1 Flash 1214";
  return label
    .replace(/\s+1017$/i, "")
    .replace(/\s+Next$/i, "")
    .replace(/\s+Flash$/i, "")
    .trim();
}

export function skillSlug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/**
 * Group sibling branches sharing the same parentId and role, ordered oldest->newest
 * (branches arrives newest->oldest from SQL).
 */
export function buildSiblingMap(branches: BranchRef[]) {
  const groups = new Map<string, BranchRef[]>();
  for (let i = branches.length - 1; i >= 0; i--) {
    const b = branches[i];
    const key = `${b.parentId ?? "root"}::${b.role}`;
    const list = groups.get(key);
    if (list) list.push(b);
    else groups.set(key, [b]);
  }
  const byId = new Map<string, { index: number; siblings: BranchRef[] }>();
  for (const siblings of groups.values()) {
    if (siblings.length <= 1) continue;
    siblings.forEach((b, index) => {
      byId.set(b.id, { index, siblings });
    });
  }
  return byId;
}

/** Walk newest descendant from a branch node so switching branches restores full sub-thread. */
export function findBranchLeaf(branches: BranchRef[], nodeId: string) {
  let cursor = nodeId;
  const visited = new Set<string>([cursor]);
  for (;;) {
    const child = branches.find(
      (b) => b.parentId === cursor && !visited.has(b.id),
    );
    if (!child) return cursor;
    visited.add(child.id);
    cursor = child.id;
  }
}
