import {
  integer,
  sqliteTable,
  text,
  index,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
export const attempts = sqliteTable(
  "attempts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    version: text("version").notNull(),
    startedAt: integer("started_at").notNull(),
    deadline: integer("deadline"),
    revision: integer("revision").notNull().default(0),
    answers: text("answers").notNull().default("{}"),
    flags: text("flags").notNull().default("[]"),
    result: text("result"),
    extra: text("extra").notNull().default("{}"),
  },
  (table) => [index("attempts_user_idx").on(table.userId)],
);

export const studyArtifacts = sqliteTable(
  "study_artifacts",
  {
    id: text("id").notNull(),
    owner: text("owner").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
    title: text("title").notNull(),
    model: text("model"),
    sourceIds: text("source_ids").notNull().default("[]"),
    payload: text("payload"),
    error: text("error"),
  },
  (table) => [
    primaryKey({ columns: [table.owner, table.id] }),
    index("study_owner_idx").on(table.owner),
  ],
);

export const explanationQuota = sqliteTable("explanation_quota", {
  userId: text("user_id").primaryKey(),
  requestedAt: text("requested_at").notNull(),
});

export const guidedSessions = sqliteTable(
  "guided_sessions",
  {
    id: text("id").primaryKey(),
    owner: text("owner").notNull(),
    updatedAt: integer("updated_at").notNull(),
    finished: integer("finished").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    state: text("state").notNull(),
    lease: text("lease"),
    leaseUntil: integer("lease_until").notNull().default(0),
  },
  (table) => [
    index("guided_owner_activity_idx").on(table.owner, table.updatedAt),
  ],
);

export const guidedQuota = sqliteTable(
  "guided_quota",
  {
    owner: text("owner").notNull(),
    day: text("day").notNull(),
    count: integer("count").notNull(),
  },
  (table) => [primaryKey({ columns: [table.owner, table.day] })],
);

export const finalsAttempts = sqliteTable(
  "finals_attempts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    course: text("course").notNull(),
    version: text("version"),
    customExamId: text("custom_exam_id"),
    title: text("title").notNull(),
    mode: text("mode").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deadline: integer("deadline"),
    submittedAt: integer("submitted_at"),
    score: integer("score"),
    reviewSynced: integer("review_synced").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    state: text("state").notNull(),
  },
  (table) => [
    index("finals_attempt_saved_exam").on(
      table.customExamId,
      table.userId,
      table.course,
      table.updatedAt,
    ),
    index("finals_attempt_learner_activity").on(
      table.userId,
      table.course,
      table.updatedAt,
    ),
    index("finals_attempt_learner_submitted").on(
      table.userId,
      table.course,
      table.submittedAt,
    ),
    index("finals_attempt_review_sync").on(
      table.userId,
      table.course,
      table.reviewSynced,
      table.submittedAt,
      table.id,
    ),
  ],
);

export const finalsChats = sqliteTable(
  "finals_chats",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    course: text("course").notNull(),
    title: text("title").notNull(),
    updatedAt: integer("updated_at").notNull(),
    messages: text("messages").notNull().default("[]"),
    runId: text("run_id"),
    runUntil: integer("run_until").notNull().default(0),
  },
  (table) => [
    index("finals_chat_learner_activity").on(
      table.userId,
      table.course,
      table.updatedAt,
    ),
  ],
);

export const finalsAiCalls = sqliteTable(
  "finals_ai_calls",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    day: text("day").notNull(),
    pool: text("pool").notNull(),
  },
  (table) => [
    index("finals_ai_calls_site_day").on(table.pool, table.day),
    index("finals_ai_calls_learner_day").on(
      table.pool,
      table.day,
      table.userId,
    ),
    index("finals_ai_calls_day").on(table.day),
  ],
);

export const finalsCustomExams = sqliteTable(
  "finals_custom_exams",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    course: text("course").notNull(),
    title: text("title").notNull(),
    status: text("status").notNull(),
    state: text("state").notNull(),
    updatedAt: integer("updated_at").notNull(),
    revision: integer("revision").notNull().default(0),
    lease: text("lease"),
    leaseUntil: integer("lease_until").notNull().default(0),
  },
  (table) => [
    index("finals_saved_exam_learner").on(
      table.userId,
      table.course,
      table.updatedAt,
    ),
  ],
);

export const finalsQuestionReports = sqliteTable(
  "finals_question_reports",
  {
    id: text("id").primaryKey(),
    course: text("course").notNull(),
    subject: text("subject").notNull(),
    questionId: text("question_id").notNull(),
    reporterId: text("reporter_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    basedOn: text("based_on").notNull(),
    category: text("category").notNull(),
    status: text("status").notNull(),
    lease: text("lease"),
    leaseUntil: integer("lease_until").notNull().default(0),
    detail: text("detail"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("finals_question_report_revision").on(
      table.course,
      table.subject,
      table.questionId,
      table.basedOn,
    ),
    index("finals_question_report_queue").on(table.status, table.updatedAt),
  ],
);

export const finalsQuestionCorrections = sqliteTable(
  "finals_question_corrections",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    course: text("course").notNull(),
    subject: text("subject").notNull(),
    questionId: text("question_id").notNull(),
    previousRevision: text("previous_revision").notNull(),
    reportId: text("report_id"),
    prior: text("prior").notNull(),
    revision: text("revision").notNull(),
    proofs: text("proofs").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("finals_question_correction_revision").on(
      table.course,
      table.subject,
      table.questionId,
      table.previousRevision,
    ),
    index("finals_question_current").on(
      table.course,
      table.subject,
      table.questionId,
      table.seq,
    ),
  ],
);

export const finalsReviewState = sqliteTable(
  "finals_review_state",
  {
    userId: text("user_id").notNull(),
    course: text("course").notNull(),
    questionId: text("question_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    flagged: integer("flagged").notNull().default(0),
    explicitFlag: integer("explicit_flag").notNull().default(0),
    missed: integer("missed").notNull().default(0),
    dueAt: integer("due_at"),
    dueFromFlag: integer("due_from_flag").notNull().default(0),
    streak: integer("streak").notNull().default(0),
    lastSubmissionAt: integer("last_submission_at").notNull().default(0),
    lastSubmissionId: text("last_submission_id").notNull().default(""),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.course, table.questionId] }),
    index("finals_review_due").on(
      table.userId,
      table.course,
      table.dueAt,
      table.questionId,
    ),
  ],
);

export const finalsGuestSteps = sqliteTable(
  "finals_guest_steps",
  {
    sessionHash: text("session_hash").notNull(),
    buildId: text("build_id").notNull(),
    stepId: text("step_id").notNull(),
    operation: text("operation").notNull(),
    continuationHash: text("continuation_hash").notNull(),
    leaseToken: text("lease_token"),
    leaseUntil: integer("lease_until").notNull().default(0),
    resultKey: text("result_key"),
    resultBytes: integer("result_bytes"),
    expiresAt: integer("expires_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionHash, table.buildId, table.stepId] }),
    uniqueIndex("finals_guest_step_continuation").on(
      table.sessionHash,
      table.buildId,
      table.continuationHash,
    ),
    index("finals_guest_step_build").on(
      table.sessionHash,
      table.buildId,
      table.expiresAt,
    ),
  ],
);

export const finalsAiAdmissions = sqliteTable(
  "finals_ai_admissions",
  {
    callId: text("call_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    windowStart: integer("window_start").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.callId, table.scopeKey] }),
    index("finals_ai_admission_scope").on(
      table.scopeKey,
      table.windowStart,
      table.expiresAt,
    ),
  ],
);

export const finalsAiActive = sqliteTable(
  "finals_ai_active",
  {
    callId: text("call_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.callId, table.scopeKey] }),
    index("finals_ai_active_scope").on(table.scopeKey, table.expiresAt),
  ],
);

export const finalsBuilderCanaries = sqliteTable("finals_builder_canaries", {
  profileKey: text("profile_key").primaryKey(),
  model: text("model").notNull(),
  reasoningProfile: text("reasoning_profile").notNull(),
  policyVersion: integer("policy_version").notNull(),
  streak: integer("streak").notNull().default(0),
  sampleHash: text("sample_hash").notNull(),
  lastPassedAt: integer("last_passed_at"),
  lastFailedAt: integer("last_failed_at"),
  expiresAt: integer("expires_at").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});
