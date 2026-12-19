import { z } from "zod";
import type { AttemptState } from "./types";
import type { CalculationImportItem } from "./calculation-templates";

export const calculationImportItemSchema = z
  .object({
    id: z
      .string()
      .regex(
        /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    templateId: z.string().min(1).max(100),
    inputs: z.record(z.string().min(1).max(100), z.number().finite()),
    objectiveIds: z.array(z.string().min(1).max(100)).min(1).max(20),
  })
  .strict();

export type GuestDrillExportRecord = {
  id: string;
  course: string;
  kind: "catalog" | "calculation" | "review";
  reviewSources?: string[];
  title: string;
  dueDrill?: boolean;
  mode: "exam" | "study";
  createdAt: number;
  updatedAt: number;
  deadline: number | null;
  submittedAt: number | null;
  answers: Record<string, string | Record<string, string>>;
  flags: string[];
  checked: string[];
  cursor: number;
} & (
  | { questionIds: string[]; calculations?: never }
  | { calculations: CalculationImportItem[]; questionIds?: never }
);

export type GuestDrillIdentity = Omit<
  GuestDrillExportRecord,
  "questionIds" | "calculations"
>;
export type StoredGuestDrill = {
  id: string;
  course: string;
  version: string | null;
  custom_exam_id: string | null;
  title: string;
  mode: string;
  created_at: number;
  updated_at: number;
  deadline: number | null;
  submitted_at: number | null;
  state: string;
};

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(record[key]))
      .join(",") +
    "}"
  );
}
function canonicalState(state: AttemptState) {
  return canonical({
    questionIds: state.questionIds,
    answers: state.answers,
    flags: state.flags,
    checked: state.checked,
    cursor: state.cursor,
    requiredFields: state.requiredFields,
    snapshot: state.snapshot,
  });
}

export function isSameGuestDrill(
  row: StoredGuestDrill,
  record: GuestDrillIdentity,
  state: AttemptState,
) {
  return (
    row.id === record.id &&
    row.course === record.course &&
    row.version === null &&
    row.custom_exam_id === null &&
    row.title === record.title &&
    row.mode === record.mode &&
    row.created_at === record.createdAt &&
    row.updated_at === record.updatedAt &&
    row.deadline === record.deadline &&
    row.submitted_at === record.submittedAt &&
    canonicalState(JSON.parse(row.state) as AttemptState) ===
      canonicalState(state)
  );
}
