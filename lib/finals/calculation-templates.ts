import Decimal from "decimal.js";
import templates from "../../data/calculation-templates.json";
import { finalTeachingPage } from "./final-scope";
import type { CourseData, Document, Objective, Question } from "./types";

type CalculationData = Pick<CourseData, "objectives"> & { documents: Pick<Document, "id" | "title">[] };
export type CalculationImportItem = { id: string; templateId: string; inputs: Record<string, number>; objectiveIds: string[] };

const values = (inputs: Record<string, number>) => (key: string) => new Decimal(inputs[key]);
type Evaluator = (v: ReturnType<typeof values>) => Decimal | null;
const arithmetic: Record<string, [string, Evaluator]> = {
  "vancomycin-continuous-auc": ["24 × steady-state concentration", (v) => v("steadyConc").times(24)],
  "vancomycin-auc-mic": ["AUC24 ÷ MIC", (v) => v("auc24").div(v("mic"))],
  "vancomycin-elimination-rate": ["ln(C1 / C2) ÷ (t2 − t1)", (v) => v("c1").lte(v("c2")) || v("t2").lte(v("t1")) ? null : v("c1").div(v("c2")).ln().div(v("t2").minus(v("t1")))],
  "warfarin-weekly-dose-percentage": ["Weekly amount × (1 + signed percent change / 100)", (v) => v("percentChange").isZero() ? null : v("weeklyAmount").times(v("percentChange").div(100).plus(1))],
  "nca-linear-trapezoid": ["(C1 + C2) × (t2 − t1) ÷ 2", (v) => v("t2").lte(v("t1")) ? null : v("c1").plus(v("c2")).times(v("t2").minus(v("t1"))).div(2)],
  "nca-terminal-auc": ["Last concentration ÷ λz", (v) => v("cLast").div(v("lambdaZ"))],
  "nca-iv-clearance": ["IV dose ÷ AUC∞", (v) => v("doseIv").div(v("aucInf"))],
  "nca-absolute-bioavailability": ["100 × oral AUC × IV dose ÷ (IV AUC × oral dose)", (v) => {
    const percent = v("aucPo").times(v("doseIv")).times(100).div(v("aucIv").times(v("dosePo")));
    return percent.gt(100) ? null : percent;
  }],
  "nca-mean-residence-time": ["AUMC∞ ÷ AUC∞", (v) => v("aumcInf").div(v("aucInf"))],
  "nonlinear-elimination-rate": ["Vm × C ÷ (Km + C)", (v) => v("vm").times(v("conc")).div(v("km").plus(v("conc")))],
  "nonlinear-steady-concentration": ["Km × systemic rate ÷ (Vm − systemic rate)", (v) => v("vm").lte(v("systemicRate")) ? null : v("km").times(v("systemicRate")).div(v("vm").minus(v("systemicRate")))],
  "phenytoin-adjusted-concentration": ["Observed concentration ÷ (0.275 × albumin + 0.1)", (v) => v("observedConc").div(v("albumin").times(0.275).plus(0.1))],
  "phenytoin-loading-amount": ["Vd × (target − observed) ÷ (salt factor × bioavailability)", (v) => v("targetConc").lte(v("observedConc")) ? null : v("vd").times(v("targetConc").minus(v("observedConc"))).div(v("saltFactor").times(v("bioavailability")))],
  "phenytoin-maintenance-amount": ["Vm × target ÷ ((Km + target) × salt factor × bioavailability)", (v) => v("vm").times(v("targetConc")).div(v("km").plus(v("targetConc")).times(v("saltFactor")).times(v("bioavailability")))],
  "pp3-topical-corticosteroid-application": ["0.5 g per fingertip unit × fingertip units", (v) => v("ftu").times(0.5)],
  "pp3-topical-corticosteroid-supply": ["0.5 g per fingertip unit × fingertip units × applications per day × days", (v) => v("ftu").times(0.5).times(v("applicationsPerDay")).times(v("days"))],
};

const prompts: Record<string, string> = {
  "vancomycin-continuous-auc": "A continuous infusion produced the measured, constant steady-state concentration below. Calculate its AUC over 24 hours.",
  "vancomycin-auc-mic": "Calculate the ratio of the stated 24-hour AUC to the stated MIC.",
  "vancomycin-elimination-rate": "Both concentrations were recorded after the distribution phase, with no dose between the two samples. Calculate the first-order elimination rate constant.",
  "warfarin-weekly-dose-percentage": "Calculate the new weekly amount using the signed percentage change already specified. Use a negative value as a decrease.",
  "nca-linear-trapezoid": "Calculate the area under the concentration-time curve over this interval using the linear trapezoidal method.",
  "nca-terminal-auc": "Calculate the area extrapolated from the last measurable concentration to infinity.",
  "nca-iv-clearance": "Calculate total clearance after the single IV dose using AUC extrapolated to infinity.",
  "nca-absolute-bioavailability": "Use the IV and oral dose and exposure measurements to calculate absolute bioavailability as a percentage.",
  "nca-mean-residence-time": "Calculate mean residence time after IV dosing from AUMC and AUC extrapolated to infinity.",
  "nonlinear-elimination-rate": "Calculate the elimination rate at the given concentration using Michaelis–Menten kinetics.",
  "nonlinear-steady-concentration": "Calculate the steady-state concentration for the specified systemic input rate using Michaelis–Menten kinetics.",
  "phenytoin-adjusted-concentration": "For this classroom case with normal renal function, use the albumin correction with coefficient 0.275 to calculate the adjusted total concentration.",
  "phenytoin-loading-amount": "Calculate the theoretical supplemental dose needed to raise the measured concentration to the stated target. Use the provided salt factor and bioavailability as fractions.",
  "phenytoin-maintenance-amount": "Calculate the theoretical daily maintenance amount at the given steady-state concentration. Use the provided salt factor and bioavailability as fractions.",
  "pp3-topical-corticosteroid-application": "Calculate the grams of topical corticosteroid needed for one application using the stated number of adult fingertip units.",
  "pp3-topical-corticosteroid-supply": "Calculate total grams needed for the supplied course of topical corticosteroid treatment using adult fingertip units.",
};

const labels: Record<string, string> = {
  steadyConc: "Steady-state concentration", auc24: "24-hour AUC", mic: "MIC",
  t1: "Time 1", t2: "Time 2", c1: "Concentration at time 1", c2: "Concentration at time 2",
  weeklyAmount: "Current weekly amount", percentChange: "Signed percentage change",
  cLast: "Last concentration", lambdaZ: "Terminal elimination rate constant (λz)", doseIv: "IV dose", dosePo: "Oral dose",
  aucInf: "AUC to infinity", aucIv: "IV AUC", aucPo: "Oral AUC", aumcInf: "AUMC to infinity",
  vm: "Maximum elimination rate (Vm)", km: "Michaelis constant (Km)", conc: "Concentration",
  systemicRate: "Systemic input rate", observedConc: "Measured concentration", albumin: "Albumin",
  vd: "Volume of distribution", targetConc: "Target concentration", saltFactor: "Salt factor", bioavailability: "Bioavailability",
  ftu: "Fingertip units per application", applicationsPerDay: "Applications per day", days: "Days of treatment",
};

export type CalculationTemplateMetadata = {
  templateId: string;
  title: string;
  answerUnit: string;
  decimals: number;
  stemGuidance: string;
  baselinePrompt: string;
  allowedConstants: readonly number[];
};

const templateAllowedConstants: Record<string, readonly number[]> = {
  "vancomycin-continuous-auc": [24],
  "vancomycin-auc-mic": [24],
  "vancomycin-elimination-rate": [],
  "warfarin-weekly-dose-percentage": [],
  "nca-linear-trapezoid": [],
  "nca-terminal-auc": [],
  "nca-iv-clearance": [1, 100],
  "nca-absolute-bioavailability": [100],
  "nca-mean-residence-time": [],
  "nonlinear-elimination-rate": [],
  "nonlinear-steady-concentration": [],
  "phenytoin-adjusted-concentration": [0.275],
  "phenytoin-loading-amount": [],
  "phenytoin-maintenance-amount": [],
  "pp3-topical-corticosteroid-application": [0.5],
  "pp3-topical-corticosteroid-supply": [0.5],
};

export function calculationTemplateMetadata(templateId: string): CalculationTemplateMetadata | null {
  const template = templates.find((candidate) => candidate.id === templateId);
  if (!template) return null;
  const baselinePrompt = prompts[template.id];
  if (!baselinePrompt) return null;
  return {
    templateId: template.id,
    title: template.title,
    answerUnit: template.answerUnit,
    decimals: template.decimals,
    stemGuidance: template.stemGuidance,
    baselinePrompt,
    allowedConstants: [...(templateAllowedConstants[template.id] ?? [])],
  };
}

export type CalculationDrillCapabilities = {
  supported: boolean;
  topics: string[];
  title: string;
  legacyTitles: string[];
};

export function eligibleCourseTemplates(course: string) {
  return templates.filter(({ id, courseId }) => courseId === course && id !== "warfarin-weekly-dose-percentage");
}

export type CalculationTemplate = (typeof templates)[number];

export function eligibleTemplates(course: string, objectives: Objective[], data?: CourseData) {
  const allowed = new Set(objectives.map(({ id }) => id));
  return eligibleCourseTemplates(course).filter(({ objectiveIds, sourceRefs }) =>
    objectiveIds.some((objective) => allowed.has(objective)) &&
    (!data || sourceRefs.every(({ documentId, page }) => finalTeachingPage(data, documentId, page))),
  );
}

export function templateCapacity(template: CalculationTemplate, limit = Number.POSITIVE_INFINITY): number {
  if (limit <= 0) return 0;
  const ranges = template.inputs.map(({ id, min, max, step }) => {
    const count = 1 + Math.round((max - min) / step);
    const domain: number[] = [];
    for (let index = 0; index < count; index++) {
      domain.push(Number((min + step * index).toFixed(6)));
    }
    return { id, domain };
  });
  const inputs: Record<string, number> = {};
  let valid = 0;
  const visit = (index: number): void => {
    if (valid >= limit) return;
    if (index === ranges.length) {
      if (evaluateCalculation(template.id, inputs, template.decimals) !== null) valid += 1;
      return;
    }
    const { id, domain } = ranges[index];
    for (const value of domain) {
      inputs[id] = value;
      visit(index + 1);
      if (valid >= limit) return;
    }
  };
  visit(0);
  return valid;
}

export function calculationDrillCapabilities(course: string, objectives: Objective[]): CalculationDrillCapabilities {
  const eligible = eligibleTemplates(course, objectives);
  const eligibleObjectives = new Set(eligible.flatMap(({ objectiveIds }) => objectiveIds));
  const topics = [...new Set(objectives.filter(({ id }) => eligibleObjectives.has(id)).map(({ topic }) => topic))];
  return {
    supported: eligible.length > 0,
    topics,
    title: "Calculation drill",
    legacyTitles: course === "pharmacokinetics" ? ["PK calculation drill"] : [],
  };
}

export function evaluateCalculation(id: string, inputs: Record<string, number>, decimals: number) {
  const result = arithmetic[id]?.[1](values(inputs));
  return result?.isFinite() ? result.toFixed(decimals, Decimal.ROUND_HALF_UP) : null;
}

function buildCalculationQuestion(template: (typeof templates)[number], inputs: Record<string, number>, objectiveIds: string[],
  data: CalculationData, id: string, number: number, introduction: string): Question | null {
  const expected = evaluateCalculation(template.id, inputs, template.decimals);
  if (expected === null) return null;
  const givens = template.inputs.map(({ id: inputId, unit }) => labels[inputId] + ": " + inputs[inputId] + (unit === "fraction" ? "" : " " + unit)).join("\n");
  const sourceRefs = template.sourceRefs.map(({ documentId, page }) => ({
    documentId, page, label: (data.documents.find((document) => document.id === documentId)?.title ?? template.title) + " · p. " + page,
  }));
  return {
    id, number, stem: introduction + "\n\n" + prompts[template.id] + "\n\n" + givens, options: [],
    fields: [{ id: "result", label: template.title, expected, unit: template.answerUnit, decimals: template.decimals }],
    rationale: arithmetic[template.id][0] + ". Substituting the stated values and rounding only the final result gives " + expected + " " + template.answerUnit + ".",
    objectiveIds: template.objectiveIds.filter((candidate) => objectiveIds.includes(candidate)), sources: sourceRefs,
    calculationSource: { templateId: template.id, inputs: { ...inputs } },
  };
}

export function reconstructCalculationQuestion(course: string, item: CalculationImportItem, data: CalculationData, number: number): Question {
  const template = templates.find((candidate) => candidate.id === item.templateId && candidate.courseId === course);
  if (!template) throw new Error("Calculation template is not available for this course.");
  if (!/^custom-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item.id))
    throw new Error("Calculation question ID is invalid.");
  const inputIds = template.inputs.map(({ id }) => id);
  if (Object.keys(item.inputs).length !== inputIds.length || inputIds.some((id) => !Object.hasOwn(item.inputs, id)))
    throw new Error("Calculation inputs do not match the selected template.");
  for (const definition of template.inputs) {
    const value = item.inputs[definition.id];
    if (!Number.isFinite(value)) throw new Error("Calculation input must be a finite number.");
    const decimal = new Decimal(value);
    const stepCount = decimal.minus(definition.min).div(definition.step);
    if (decimal.lt(definition.min) || decimal.gt(definition.max) || !stepCount.isInteger())
      throw new Error("Calculation input is outside the template's allowed values.");
  }
  if (!item.objectiveIds.length || new Set(item.objectiveIds).size !== item.objectiveIds.length ||
      item.objectiveIds.some((id) => !template.objectiveIds.includes(id)))
    throw new Error("Calculation objectives do not match the selected template.");
  const question = buildCalculationQuestion(template, item.inputs, item.objectiveIds, data, item.id, number, "Use the values from this practice worksheet.");
  if (!question) throw new Error("Calculation inputs do not produce a valid problem.");
  return question;
}

export function calculationQuestion(
  template: (typeof templates)[number], objectiveIds: string[], data: CalculationData, introduction: string, seen: Set<string>,
): Question | null {
  for (let trial = 0; trial < 160; trial++) {
    const inputs = Object.fromEntries(template.inputs.map(({ id, min, max, step }) => [
      id, Number((min + step * Math.floor(Math.random() * (1 + Math.round((max - min) / step)))).toFixed(6)),
    ]));
    const givens = template.inputs.map(({ id, unit }) => labels[id] + ": " + inputs[id] + (unit === "fraction" ? "" : " " + unit)).join("\n");
    if (seen.has(template.id + "\n" + givens)) continue;
    const question = buildCalculationQuestion(template, inputs, objectiveIds, data, "custom-" + crypto.randomUUID(), 0, introduction);
    if (question) return question;
  }
  return null;
}

export function calculationSignature(templateId: string, question: Pick<Question, "stem">) {
  return templateId + "\n" + question.stem.split("\n\n").at(-1);
}

export function calculationDrill(course: string, data: CalculationData, focus: string, previous: Question[]) {
  const objectives = data.objectives.filter(({ topic }) => focus === "mixed" || topic === focus);
  const ids = objectives.map(({ id }) => id);
  const ordered = eligibleTemplates(course, objectives).map((template) => ({ template, tie: Math.random() }))
    .sort((a, b) => a.tie - b.tie).map(({ template }) => template);
  const signatures = new Set<string>();
  for (const template of ordered) {
    for (const question of previous) {
      if (question.fields?.[0]?.label === template.title) signatures.add(calculationSignature(template.id, question));
    }
  }
  const questions: Question[] = [];
  for (let index = 0; index < 3; index++) {
    for (let offset = 0; offset < ordered.length; offset++) {
      const template = ordered[(index + offset) % ordered.length];
      const question = calculationQuestion(template, ids, data, "Use the values from this practice worksheet.", signatures);
      if (!question) continue;
      signatures.add(calculationSignature(template.id, question));
      questions.push({ ...question, number: index + 1 });
      break;
    }
  }
  return questions;
}
