import { z } from "zod";
import { choices } from "./types";

export class BuilderOutputError extends Error {
  constructor(readonly code: string, readonly path?: string) {
    super(code);
    this.name = "BuilderOutputError";
  }
}

const option = z.string().trim().min(1).max(100);
export const mcq = z.object({
  stem: z.string().trim().min(25).max(275),
  options: z.array(option).min(4).max(5),
  answer: z.number().int().min(0).max(4),
  citation: z.string().regex(/^S[1-9][0-9]{0,5}$/),
});
export const knowledgeMcq = z.strictObject({
  stem: z.string().trim().min(25).max(275),
  options: z.array(option).length(4),
  answer: z.number().int().min(0).max(3),
});
const modelBatch = z.object({ items: z.array(z.unknown()).max(5) });
export const itemIndex = z.object({ i: z.number().int().min(0).max(4) });
export const solved = itemIndex.extend({
  answer: z.enum(choices),
  quote: z.string().trim().min(15).max(240),
  reasoning:z.string().trim().min(12).max(600).optional(),
  trap:z.string().trim().min(6).max(350).optional(),
  explanations:z.array(z.string().trim().min(6).max(350)).min(4).max(5).optional(),
});
export function solvedSchema(detailed = false, width = 4) {
  if (!detailed) return solved;
  return itemIndex.extend({
    answer: z.enum(choices),
    quote: z.string().trim().min(15).max(240),
    reasoning: z.string().trim().min(12).max(600),
    trap: z.string().trim().min(6).max(350),
    explanations: z.array(z.string().trim().min(6).max(350)).length(width),
  });
}
export const knowledgeDecision = z.discriminatedUnion("decision", [
  z.strictObject({
    i: z.number().int().min(0).max(4), decision: z.literal("verified"), answer: z.enum(choices),
    confidence: z.number().min(0.9).max(1), rationale: z.string().trim().min(20).max(480),
  }),
  z.strictObject({ i: z.number().int().min(0).max(4), decision: z.literal("reject") }),
]);
export const calculationDecision = z.discriminatedUnion("decision", [
  z.strictObject({
    i: z.number().int().min(0).max(4),
    decision: z.literal("verified"),
    guidanceSatisfied: z.literal(true),
    targetAndUnitMatch: z.literal(true),
    noExtraFacts: z.literal(true),
    noAnswerLeak: z.literal(true),
  }),
  z.strictObject({
    i: z.number().int().min(0).max(4),
    decision: z.literal("reject"),
    reason: z.string().trim().min(1).max(240).optional(),
  }),
]);

function questionDefinition(citation: boolean, width:number) {
  return {
    type: "object",
    additionalProperties: false,
    required: citation ? ["stem", "options", "answer", "citation"] : ["stem", "options", "answer"],
    properties: {
      stem: { type: "string", minLength: 25, maxLength: 275 },
      options: { type: "array", minItems: width, maxItems: width, items: { type: "string", minLength: 1, maxLength: 100 } },
      answer: { type: "integer", minimum: 0, maximum: width-1 },
      ...(citation ? { citation: { type: "string", pattern: "^S[1-9][0-9]{0,5}$" } } : {}),
    },
  };
}

export function proposalDefinition(count: number, citation: boolean, width=4) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: { type: "array", minItems: 1, maxItems: Math.max(1, count), items: questionDefinition(citation,width) },
    },
  };
}

export function verificationDefinition(count: number, width=4, detailed=false) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        minItems: 0,
        maxItems: Math.max(1, count),
        items: {
          type: "object",
          additionalProperties: false,
          required: ["i", "answer", "quote",...(detailed?["reasoning","trap","explanations"]:[])],
          properties: {
            i: { type: "integer", minimum: 0, maximum: 4 },
            answer: { type: "string", enum: choices.slice(0, width) },
            ...(detailed?{reasoning:{type:"string"},trap:{type:"string"},explanations:{type:"array",minItems:width,maxItems:width,items:{type:"string"}}}:{}),
            quote: { type: "string", minLength: 15, maxLength: 240 },
          },
        },
      },
    },
  };
}

export function knowledgeVerificationDefinition(count: number) {
  const verified = {
    type: "object",
    additionalProperties: false,
    required: ["i", "decision", "answer", "confidence", "rationale"],
    properties: {
      i: { type: "integer", minimum: 0, maximum: 4 },
      decision: { type: "string", enum: ["verified"] },
      answer: { type: "string", enum: choices.slice(0, 4) },
      confidence: { type: "number", minimum: 0.9, maximum: 1 },
      rationale: { type: "string", minLength: 20, maxLength: 480 },
    },
  };
  const rejected = {
    type: "object",
    additionalProperties: false,
    required: ["i", "decision"],
    properties: {
      i: { type: "integer", minimum: 0, maximum: 4 },
      decision: { type: "string", enum: ["reject"] },
    },
  };
  return {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        minItems: 0,
        maxItems: Math.max(1, count),
        items: { oneOf: [verified, rejected] },
      },
    },
  };
}

export function calculationVerificationDefinition(count: number) {
  const verified = {
    type: "object",
    additionalProperties: false,
    required: ["i", "decision", "guidanceSatisfied", "targetAndUnitMatch", "noExtraFacts", "noAnswerLeak"],
    properties: {
      i: { type: "integer", minimum: 0, maximum: 4 },
      decision: { type: "string", enum: ["verified"] },
      guidanceSatisfied: { type: "boolean", enum: [true] },
      targetAndUnitMatch: { type: "boolean", enum: [true] },
      noExtraFacts: { type: "boolean", enum: [true] },
      noAnswerLeak: { type: "boolean", enum: [true] },
    },
  };
  const rejected = {
    type: "object",
    additionalProperties: false,
    required: ["i", "decision"],
    properties: {
      i: { type: "integer", minimum: 0, maximum: 4 },
      decision: { type: "string", enum: ["reject"] },
      reason: { type: "string", minLength: 1, maxLength: 240 },
    },
  };
  return {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        minItems: 0,
        maxItems: Math.max(1, count),
        items: { oneOf: [verified, rejected] },
      },
    },
  };
}

function normalizeBatch(value: unknown): unknown {
  if (Array.isArray(value)) return { items: value };
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.items)) return record;
  const alias = [record.questions, record.results].find(Array.isArray);
  if (alias) return { ...record, items: alias };
  if ("stem" in record || "decision" in record || "quote" in record) return { items: [record] };
  return value;
}

function normalizeAnswer(answer: unknown) {
  if (typeof answer === "string") {
    const trimmed = answer.trim();
    if (/^[A-E]$/i.test(trimmed)) return "ABCDE".indexOf(trimmed.toUpperCase());
    if (/^[0-4]$/.test(trimmed)) return Number(trimmed);
  }
  return answer;
}

function normalizeSolvedAnswer(answer: unknown) {
  if (typeof answer === "number" && answer >= 0 && answer <= 4) return choices[answer];
  if (typeof answer === "string") {
    const trimmed = answer.trim();
    if (/^[A-E]$/i.test(trimmed)) return trimmed.toUpperCase();
    if (/^[0-4]$/.test(trimmed)) return choices[Number(trimmed)];
  }
  return answer;
}

function normalizeProposalBatch(value: unknown) {
  const batch = normalizeBatch(value);
  if (!batch || typeof batch !== "object" || !Array.isArray((batch as Record<string, unknown>).items)) return batch;
  const record = batch as Record<string, unknown>;
  return {
    ...record,
    items: (record.items as unknown[]).map((candidate) => {
      if (!candidate || typeof candidate !== "object") return candidate;
      const item = { ...(candidate as Record<string, unknown>) };
      item.answer = normalizeAnswer(item.answer);
      if (item.options && typeof item.options === "object" && !Array.isArray(item.options)) {
        const keyed = item.options as Record<string, unknown>;
        if (["A", "B", "C", "D"].every((key) => typeof keyed[key] === "string"))
          item.options = choices.slice(0,typeof keyed.E==="string"?5:4).map((key) => keyed[key]);
      }
      if (item.citation && typeof item.citation === "object") {
        const citation = (item.citation as Record<string, unknown>).id;
        if (typeof citation === "string") item.citation = citation;
      }
      return item;
    }),
  };
}

function validationPath(error: z.ZodError) {
  return error.issues[0]?.path.join(".") || "root";
}

export function parseProposalItems(value: unknown, count: number, citation: boolean) {
  const parsed = modelBatch.safeParse(normalizeProposalBatch(value));
  if (!parsed.success) throw new BuilderOutputError(citation ? "proposal_shape" : "knowledge_proposal_shape", validationPath(parsed.error));
  if (!parsed.data.items.length) throw new BuilderOutputError(citation ? "proposal_empty" : "knowledge_proposal_empty", "items");
  const itemSchema = citation ? mcq : knowledgeMcq;
  const checked = parsed.data.items.slice(0, count).map((candidate) => itemSchema.safeParse(candidate));
  if (checked.length && checked.every((entry) => !entry.success))
    throw new BuilderOutputError(citation ? "proposal_item_shape" : "knowledge_proposal_item_shape", validationPath(checked[0].error));
  return parsed.data.items.slice(0, count);
}

export function parseSolvedItems(value: unknown, count: number, detailed = false, width = 4) {
  const batch = normalizeBatch(value);
  const normalized = batch && typeof batch === "object" && Array.isArray((batch as Record<string, unknown>).items)
    ? {
      ...(batch as Record<string, unknown>),
      items: ((batch as Record<string, unknown>).items as unknown[]).map((candidate) =>
        candidate && typeof candidate === "object"
          ? { ...(candidate as Record<string, unknown>), answer: normalizeSolvedAnswer((candidate as Record<string, unknown>).answer) }
          : candidate),
    }
    : batch;
  const parsed = modelBatch.safeParse(normalized);
  if (!parsed.success) throw new BuilderOutputError("verification_shape", validationPath(parsed.error));
  const itemSchema = solvedSchema(detailed, width);
  const checked = parsed.data.items.map((candidate) => ({
    index: itemIndex.safeParse(candidate), item: itemSchema.safeParse(candidate),
  }));
  const invalid = checked.find(({ index, item }) => !index.success || !item.success || index.data.i >= count);
  if (parsed.data.items.length && checked.every(({ index, item }) => !index.success || !item.success || index.data.i >= count) && invalid) {
    const path = !invalid.index.success ? validationPath(invalid.index.error)
      : !invalid.item.success ? validationPath(invalid.item.error) : "i";
    throw new BuilderOutputError("verification_item_shape", path);
  }
  return parsed.data.items;
}

export function parseKnowledgeDecisionItems(value: unknown) {
  const parsed = modelBatch.safeParse(normalizeBatch(value));
  if (!parsed.success) throw new BuilderOutputError("knowledge_verification_shape", validationPath(parsed.error));
  const checked = parsed.data.items.map((candidate) => knowledgeDecision.safeParse(candidate));
  if (checked.length && checked.every((entry) => !entry.success))
    throw new BuilderOutputError("knowledge_verification_item_shape", validationPath(checked[0].error));
  return parsed.data.items;
}

export function parseCalculationDecisionItems(value: unknown, count: number) {
  const parsed = modelBatch.safeParse(normalizeBatch(value));
  if (!parsed.success) throw new BuilderOutputError("calculation_verification_shape", validationPath(parsed.error));
  const checked = parsed.data.items.map((candidate) => ({
    index: itemIndex.safeParse(candidate),
    item: calculationDecision.safeParse(candidate),
  }));
  const invalid = checked.find(({ index, item }) => !index.success || !item.success || index.data.i >= count);
  if (parsed.data.items.length && checked.every(({ index, item }) => !index.success || !item.success || index.data.i >= count) && invalid) {
    const path = !invalid.index.success ? validationPath(invalid.index.error)
      : !invalid.item.success ? validationPath(invalid.item.error) : "i";
    throw new BuilderOutputError("calculation_verification_item_shape", path);
  }
  return parsed.data.items;
}
