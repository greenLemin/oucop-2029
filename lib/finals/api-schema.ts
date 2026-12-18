import { z } from "zod";
import { choices, drillStatuses, reportCategories, tutorModes } from "./types";

export const uuidSchema = z.string().uuid();
export const versionSchema = z.string().regex(/^V[1-9][0-9]?$/);
export const topicSchema = z.string().trim().min(1).max(115);
export const qidSchema = z.string().min(1).max(100);
export const revisionSchema = z.number().int().nonnegative();
export const drillStatusSchema = z.enum(drillStatuses);
export const drillCountSchema = z.number().int().min(1).max(40);

export const finalsActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start"),
    id: uuidSchema,
    mode: z.enum(["exam", "study"]),
    version: versionSchema.optional(),
    focus: topicSchema.optional(),
    drillStatus: drillStatusSchema.optional(),
    drillCount: drillCountSchema.optional(),
    customExamId: uuidSchema.optional(),
    sourceAttemptId: uuidSchema.optional(),
    reviewFilter: z.enum(["all", "missed", "flagged"]).optional(),
    calculationFocus: topicSchema.optional(),
    minutes: z.number().int().min(1).max(240).optional(),
  }),
  z.object({
    action: z.literal("save"),
    id: uuidSchema,
    revision: revisionSchema,
    finalSync: z.boolean().optional(),
    qid: qidSchema.optional(),
    answer: z.union([z.enum(choices), z.record(z.string().min(1).max(40), z.string().max(140))]).optional(),
    flagged: z.boolean().optional(),
    check: z.boolean().optional(),
    cursor: z.number().int().min(0).max(999).optional(),
  }),
  z.object({ action: z.literal("submit"), id: uuidSchema, revision: revisionSchema }),
  z.object({ action: z.literal("review-flag"), attemptId: uuidSchema, qid: qidSchema, flagged: z.boolean() }),
  z.object({ action: z.literal("report-question"), attemptId: uuidSchema, qid: qidSchema, category: z.enum(reportCategories) }),
  z.object({
    action: z.literal("send"),
    chatId: uuidSchema,
    turnId: uuidSchema,
    runId: uuidSchema,
    mode: z.enum(tutorModes),
    text: z.string().trim().max(1100),
    topic: topicSchema.optional(),
    attemptId: uuidSchema.optional(),
    qid: qidSchema.optional(),
  }),
  z.object({ action: z.literal("stop"), chatId: uuidSchema, runId: uuidSchema }),
  z.object({ action: z.literal("deleteChat"), chatId: uuidSchema }),
  z.object({
    action: z.literal("gradeTutor"),
    chatId: uuidSchema,
    messageId: uuidSchema,
    index: z.number().int().min(0).max(5),
    choice: z.number().int().min(0).max(4),
  }),
]);
