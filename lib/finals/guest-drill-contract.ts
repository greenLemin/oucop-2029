import { z } from "zod";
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
