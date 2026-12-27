import { z } from "zod";
import { canonicalJson } from "./guest-import-utils";
import type { AttemptState } from "./types";
import type { CalculationImportItem } from "./calculation-templates";

export const calculationImportItemSchema = z.object({
  id: z.string().regex(/^custom-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
  templateId: z.string().min(1).max(100),
  inputs: z.record(z.string().min(1).max(100), z.number().finite()),
  objectiveIds: z.array(z.string().min(1).max(100)).min(1).max(20),
}).strict();

export type GuestDrillExportRecord = {
  id: string; course: string; kind: "catalog" | "calculation" | "review"; reviewSources?: string[]; title: string; dueDrill?: boolean; mode: "exam" | "study";
  createdAt: number; updatedAt: number; deadline: number | null; submittedAt: number | null;
  answers: Record<string, string | Record<string, string>>; flags: string[]; checked: string[]; cursor: number;
} & ({ questionIds: string[]; calculations?: never } | { calculations: CalculationImportItem[]; questionIds?: never });

export type GuestDrillIdentity = Omit<GuestDrillExportRecord, "questionIds" | "calculations">;
export type StoredGuestDrill = {
  id: string; course: string; version: string | null; custom_exam_id: string | null; title: string; mode: string;
  created_at: number; updated_at: number; deadline: number | null; submitted_at: number | null; state: string;
};

const CORRECTION_MUTABLE_SNAPSHOT_FIELDS = new Set(["answer", "rationale", "sources"]);

function normalizeSnapshot(snapshot: AttemptState["snapshot"]) {
  return snapshot?.map((question) =>
    Object.fromEntries(Object.entries(question).filter(([key]) => !CORRECTION_MUTABLE_SNAPSHOT_FIELDS.has(key))),
  );
}

function canonicalState(state: AttemptState) {
  return canonicalJson({
    questionIds: state.questionIds, answers: state.answers, flags: state.flags, checked: state.checked,
    cursor: state.cursor, requiredFields: state.requiredFields, snapshot: normalizeSnapshot(state.snapshot),
  });
}

export function isSameGuestDrill(
  row: StoredGuestDrill,
  record: GuestDrillIdentity,
  state: AttemptState,
  targetId = record.id,
) {
  return row.id === targetId && row.course === record.course && row.version === null && row.custom_exam_id === null &&
    row.title === record.title && row.mode === record.mode && row.created_at === record.createdAt && row.updated_at === record.updatedAt &&
    row.deadline === record.deadline && row.submitted_at === record.submittedAt &&
    canonicalState(JSON.parse(row.state) as AttemptState) === canonicalState(state);
}
