export const choices = ["A", "B", "C", "D", "E"] as const;
export type Choice = typeof choices[number];
export type Answer = Choice | Record<string, string>;
export type WrittenField = {
  id: string;
  label: string;
  unit: string;
  expected: string;
  decimals?: number;
  exactPrecision?: boolean;
  accepted?: string[];
};
export type WrittenFieldView = Omit<WrittenField, "expected" | "accepted">;
export type WrittenFieldResult = WrittenFieldView & { expected: string; response: string; correct: boolean };

export type CourseSummary = {
  id: string;
  code?: string;
  title: string;
  term: string;
  suggestedMinutes?: number;
  customOnly?: boolean;
};

export type CourseReadiness = {
  due: number;
  latestPercent: number | null;
};

export type CourseStudySummary = {
  examDate: string | null;
  minutes: number | null;
  dueCards: number;
};

export type PracticeFormat = {
  versions: Record<string, { total: number; written: number }>;
  suggestedMinutes?: number;
  formulaPages: Record<string, number>;
  pointsPerQuestion?: number;
};

export type Document = {
  id: string;
  title: string;
  file: string;
  bytes: number;
  sha256: string;
  pages: number;
  group: string;
  kind: string;
  relativePath: string;
  formulaPage?: number;
};

export type DocumentSummary = Pick<Document, "id" | "title" | "pages" | "group" | "kind"> & {teaching?:boolean};
export type Source = { documentId: string; page: number | null; label: string };
export type Objective = {
  id: string;
  title: string;
  topic: string;
  coveragePriority?: boolean;
  evidencePages?: { documentId: string; page: number }[];
};
export type CoursePage = { documentId: string; page: number; text: string };
export type QuestionFigure = { id: string; alt: string; documentId: string; page: number; image: string };
export type QuestionProvenance = "course-evidence" | "general-knowledge";
export type Question = {
  id: string;
  number: number;
  stem: string;
  options: string[];
  figures?: QuestionFigure[];
  fields?: WrittenField[];
  answer?: Choice;
  answerText?: string;
  rationale: string;
  objectiveIds: string[];
  sources: Source[];
  calculationSource?: { templateId: string; inputs: Record<string, number> };
  provenance?: QuestionProvenance;
  archived?: boolean;
};

export type QuestionView = Pick<Question, "id" | "number" | "stem" | "options" | "provenance"> & {
  fields?: WrittenFieldView[];
  figures?: Omit<QuestionFigure, "image">[];
};
export type QuestionReview = {
  id: string;
  answer?: Choice;
  answerText?: string;
  response: Answer | null;
  fieldResults?: WrittenFieldResult[];
  correct: boolean;
  rationale: string;
  rationaleSource?: Source;
  objectiveIds: string[];
  sources: Source[];
  provenance?: QuestionProvenance;
};

export type CourseData = {
  documents: Document[];
  pages: CoursePage[];
  objectives: Objective[];
  exams: Record<string, Question[]>;
  drills?: Question[];
  examMeta?: Record<string, { total: number; written: number }>;
  /** Explicit marker for inactive courses stripped from the default Worker bundle. */
  inactive?: boolean;
  finalScope?: {
    teaching: Record<string, true | number[]>;
    excludedObjectiveIds: string[];
    topics: { title: string; count: number; objectiveIds: string[]; math?: number; concept?: number }[];
  };
};

export type AttemptState = {
  questionIds: string[];
  answers: Record<string, Answer>;
  flags: string[];
  checked: string[];
  cursor: number;
  requiredFields?: Record<string, string[]>;
  snapshot?: Question[];
  gradingRevisions?: Record<string, string>;
  dueDrill?: boolean;
};

export type AttemptSummary = {
  id: string;
  version: string | null;
  customExamId?: string | null;
  kind?: "premade" | "drill" | "ai";
  title: string;
  mode: "exam" | "study";
  createdAt: number;
  updatedAt: number;
  deadline: number | null;
  submittedAt: number | null;
  score: number | null;
  total: number;
  answered: number;
};

export type AttemptTrendPoint = {
  id: string;
  title: string;
  submittedAt: number;
  mode: "exam" | "study";
  kind: "premade" | "drill" | "ai";
  score: number;
  total: number;
  percent: number;
};

export type AttemptTrendSummary = {
  submittedCount: number;
  overallPercent: number | null;
  recentFivePercent: number | null;
  recentFiveDelta: number | null;
  examPercent: number | null;
  examCount: number;
  studyPercent: number | null;
  studyCount: number;
};

export type AttemptTrend = {
  points: AttemptTrendPoint[];
  summary: AttemptTrendSummary;
};

export type VersionActivity = Pick<AttemptSummary, "id" | "version" | "submittedAt">;

export type QuestionCorrectionNotice = {
  correctionId: string;
  answer: Choice;
  rationale: string;
  sources: Source[];
};

export type Attempt = AttemptSummary & {
  gradingDeferred?: boolean;
  serverTime: number;
  revision: number;
  questions: QuestionView[];
  answers: AttemptState["answers"];
  flags: string[];
  cursor: number;
  feedback: Record<string, QuestionReview>;
  correctionNotices?: Record<string, QuestionCorrectionNotice>;
  objectives: (Objective & { correct: number; total: number })[];
};
export type SaveAttemptAck = {
  kind: "ack";
  id: string;
  revision: number;
  updatedAt: number;
  serverTime: number;
  deadline: number | null;
  submittedAt: null;
  cursor: number;
  answered: number;
  flags: string[];
  qid?: string;
  answer?: Answer | null;
  feedback?: QuestionReview;
};
export type SaveAttemptResponse = SaveAttemptAck | Attempt;
export type ReviewItem = { dueAt?:number; response?:string; rationale?:string; sourceLabel?:string; sourceHref?:string; id: string; stem: string; missed: boolean; flagged: boolean; unsure?: boolean; unsurePendingSync?: boolean; objectiveIds: string[]; attemptId: string };

export const tutorModes = ["ask", "hint", "summary", "flashcards", "case", "quiz", "plan", "explain"] as const;
export type TutorMode = typeof tutorModes[number];
export type TutorCitation = { id: string; text: string; source: Source; quote?: string };
export type TutorBlock = { text: string; citations: Pick<TutorCitation, "id" | "quote">[]; basis?: "course" | "general" | "conversation" };
export type TutorPracticeReference = { version: string; question?: string; wantsKey?: boolean };
export type TutorItem = {
  prompt: string;
  questionId?: string;
  options?: string[];
  answer?: number;
  explanation?: string;
  reveal?: string;
  selected?: number;
  sources: Source[];
  citations?: TutorCitation[];
};
export type TutorMessage = {
  id: string;
  role: "student" | "tutor";
  text: string;
  mode: TutorMode;
  title?: string;
  items?: TutorItem[];
  sources?: Source[];
  citations?: TutorCitation[];
  status?: "grounded" | "clarify" | "unsupported" | "unavailable";
  basis?: TutorBlock["basis"] | "mixed";
  blocks?: TutorBlock[];
  unanswered?: string;
  retryable?: boolean;
  retryAt?: number;
  graded?: { question: QuestionView; feedback: QuestionReview };
  topic?: string;
  practiceReference?: TutorPracticeReference;
  explanation?: { attemptId: string; qid: string };
};
export type TutorState = {
  id: string;
  title: string;
  updatedAt: number;
  messages: TutorMessage[];
};
export type TutorSummary = Omit<TutorState, "messages">;
