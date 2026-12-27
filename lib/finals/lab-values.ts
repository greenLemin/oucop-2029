export type LabCategoryId =
  | "electrolytes"
  | "renal"
  | "cbc"
  | "coagulation"
  | "hepatic"
  | "lipids"
  | "thyroid"
  | "abg"
  | "tdm";

export type LabUnitSystem = "conventional" | "si";

export type LabCategory = {
  id: LabCategoryId;
  label: string;
};

export type LabValueEntry = {
  id: string;
  name: string;
  abbreviation?: string;
  aliases: readonly string[];
  category: LabCategoryId;
  conventional: string;
  si: string;
  note?: string;
};

export const LAB_CATEGORIES: readonly LabCategory[] = [
  { id: "electrolytes", label: "Electrolytes" },
  { id: "renal", label: "Renal" },
  { id: "cbc", label: "CBC" },
  { id: "coagulation", label: "Coagulation" },
  { id: "hepatic", label: "Hepatic" },
  { id: "lipids", label: "Lipids" },
  { id: "thyroid", label: "Thyroid" },
  { id: "abg", label: "ABG" },
  { id: "tdm", label: "TDM" },
] as const;

export const LAB_VALUES: readonly LabValueEntry[] = [
  // Electrolytes
  {
    id: "sodium",
    name: "Sodium",
    abbreviation: "Na+",
    aliases: ["na", "na+", "bmp", "cmp", "electrolytes"],
    category: "electrolytes",
    conventional: "136–145 mEq/L",
    si: "136–145 mmol/L",
  },
  {
    id: "potassium",
    name: "Potassium",
    abbreviation: "K+",
    aliases: ["k", "k+", "bmp", "cmp", "hyperkalemia", "hypokalemia"],
    category: "electrolytes",
    conventional: "3.5–5.0 mEq/L",
    si: "3.5–5.0 mmol/L",
  },
  {
    id: "chloride",
    name: "Chloride",
    abbreviation: "Cl-",
    aliases: ["cl", "cl-", "bmp", "cmp"],
    category: "electrolytes",
    conventional: "98–106 mEq/L",
    si: "98–106 mmol/L",
  },
  {
    id: "bicarbonate",
    name: "Bicarbonate",
    abbreviation: "HCO3-",
    aliases: ["hco3", "hco3-", "co2", "bicarb", "bmp", "cmp"],
    category: "electrolytes",
    conventional: "22–28 mEq/L",
    si: "22–28 mmol/L",
  },
  {
    id: "calcium-total",
    name: "Calcium, total",
    abbreviation: "Ca2+",
    aliases: ["ca", "ca2+", "calcium", "bmp", "cmp"],
    category: "electrolytes",
    conventional: "8.5–10.5 mg/dL",
    si: "2.12–2.62 mmol/L",
  },
  {
    id: "calcium-ionized",
    name: "Calcium, ionized",
    abbreviation: "iCa",
    aliases: ["ica", "free calcium", "ionized ca"],
    category: "electrolytes",
    conventional: "4.5–5.3 mg/dL",
    si: "1.12–1.32 mmol/L",
  },
  {
    id: "magnesium",
    name: "Magnesium",
    abbreviation: "Mg2+",
    aliases: ["mg", "mg2+", "hypomagnesemia"],
    category: "electrolytes",
    conventional: "1.7–2.2 mg/dL",
    si: "0.70–0.90 mmol/L",
  },
  {
    id: "phosphorus",
    name: "Phosphorus",
    abbreviation: "PO4",
    aliases: ["phos", "po4", "phosphate"],
    category: "electrolytes",
    conventional: "2.5–4.5 mg/dL",
    si: "0.81–1.45 mmol/L",
  },
  {
    id: "glucose-fasting",
    name: "Glucose, fasting",
    abbreviation: "FBG",
    aliases: ["fbg", "bg", "blood sugar", "bmp", "cmp"],
    category: "electrolytes",
    conventional: "70–99 mg/dL",
    si: "3.9–5.5 mmol/L",
  },
  {
    id: "hba1c",
    name: "Hemoglobin A1c",
    abbreviation: "A1c",
    aliases: ["a1c", "hba1c", "glycated hemoglobin", "diabetes"],
    category: "electrolytes",
    conventional: "<5.7%",
    si: "<39 mmol/mol",
    note: "Diabetes diagnosis >=6.5%",
  },

  // Renal function
  {
    id: "scr",
    name: "Serum Creatinine",
    abbreviation: "SCr",
    aliases: ["scr", "cr", "creatinine", "bmp", "cmp", "renal"],
    category: "renal",
    conventional: "0.7–1.3 mg/dL",
    si: "62–115 µmol/L",
    note: "Female 0.6–1.1 mg/dL",
  },
  {
    id: "bun",
    name: "Blood Urea Nitrogen",
    abbreviation: "BUN",
    aliases: ["bun", "urea", "bmp", "cmp", "renal"],
    category: "renal",
    conventional: "7–20 mg/dL",
    si: "2.5–7.1 mmol/L",
  },
  {
    id: "egfr",
    name: "Estimated GFR",
    abbreviation: "eGFR",
    aliases: ["egfr", "gfr", "crcl", "kidney"],
    category: "renal",
    conventional: ">=90 mL/min/1.73 m²",
    si: ">=90 mL/min/1.73 m²",
  },
  {
    id: "uric-acid",
    name: "Uric Acid",
    abbreviation: "UA",
    aliases: ["ua", "urate", "gout"],
    category: "renal",
    conventional: "3.5–7.2 mg/dL",
    si: "208–428 µmol/L",
  },
  {
    id: "uacr",
    name: "Urine Albumin-to-Creatinine",
    abbreviation: "UACR",
    aliases: ["uacr", "microalbumin", "proteinuria"],
    category: "renal",
    conventional: "<30 mg/g",
    si: "<3.4 mg/mmol",
  },

  // CBC
  {
    id: "wbc",
    name: "White Blood Cells",
    abbreviation: "WBC",
    aliases: ["wbc", "leukocytes", "cbc"],
    category: "cbc",
    conventional: "4.0–11.0 × 10³/µL",
    si: "4.0–11.0 × 10⁹/L",
  },
  {
    id: "anc",
    name: "Absolute Neutrophil Count",
    abbreviation: "ANC",
    aliases: ["anc", "neutrophils", "neutropenia", "cbc"],
    category: "cbc",
    conventional: "1.5–8.0 × 10³/µL",
    si: "1.5–8.0 × 10⁹/L",
  },
  {
    id: "hgb",
    name: "Hemoglobin",
    abbreviation: "Hgb",
    aliases: ["hgb", "hb", "anemia", "cbc"],
    category: "cbc",
    conventional: "M 13.5–17.5 / F 12.0–16.0 g/dL",
    si: "M 135–175 / F 120–160 g/L",
  },
  {
    id: "hct",
    name: "Hematocrit",
    abbreviation: "Hct",
    aliases: ["hct", "cbc"],
    category: "cbc",
    conventional: "M 41–50% / F 36–44%",
    si: "M 0.41–0.50 / F 0.36–0.44",
  },
  {
    id: "platelets",
    name: "Platelets",
    abbreviation: "Plt",
    aliases: ["plt", "thrombocytes", "thrombocytopenia", "cbc"],
    category: "cbc",
    conventional: "150–400 × 10³/µL",
    si: "150–400 × 10⁹/L",
  },
  {
    id: "mcv",
    name: "Mean Corpuscular Volume",
    abbreviation: "MCV",
    aliases: ["mcv", "cbc", "anemia"],
    category: "cbc",
    conventional: "80–100 fL",
    si: "80–100 fL",
  },
  {
    id: "ferritin",
    name: "Ferritin",
    abbreviation: "Ferr",
    aliases: ["iron", "anemia", "cbc"],
    category: "cbc",
    conventional: "M 30–300 / F 15–150 ng/mL",
    si: "M 30–300 / F 15–150 µg/L",
  },

  // Coagulation
  {
    id: "pt",
    name: "Prothrombin Time",
    abbreviation: "PT",
    aliases: ["pt", "coag", "warfarin"],
    category: "coagulation",
    conventional: "11–13.5 sec",
    si: "11–13.5 s",
  },
  {
    id: "inr",
    name: "International Normalized Ratio",
    abbreviation: "INR",
    aliases: ["inr", "warfarin", "coag"],
    category: "coagulation",
    conventional: "0.8–1.2",
    si: "0.8–1.2",
    note: "Therapeutic warfarin: 2.0–3.0 (2.5–3.5 mech. valve)",
  },
  {
    id: "aptt",
    name: "Activated Partial Thromboplastin Time",
    abbreviation: "aPTT",
    aliases: ["aptt", "ptt", "heparin", "ufh", "coag"],
    category: "coagulation",
    conventional: "25–35 sec",
    si: "25–35 s",
  },
  {
    id: "fibrinogen",
    name: "Fibrinogen",
    aliases: ["coag", "dic"],
    category: "coagulation",
    conventional: "200–400 mg/dL",
    si: "2.0–4.0 g/L",
  },
  {
    id: "d-dimer",
    name: "D-dimer",
    aliases: ["d dimer", "vte", "pe", "dvt", "coag"],
    category: "coagulation",
    conventional: "<0.50 mcg/mL FEU",
    si: "<500 ng/mL FEU",
  },

  // Hepatic panel
  {
    id: "ast",
    name: "Aspartate Aminotransferase",
    abbreviation: "AST",
    aliases: ["ast", "sgot", "lft", "liver", "cmp"],
    category: "hepatic",
    conventional: "10–40 U/L",
    si: "0.17–0.67 µkat/L",
  },
  {
    id: "alt",
    name: "Alanine Aminotransferase",
    abbreviation: "ALT",
    aliases: ["alt", "sgpt", "lft", "liver", "cmp"],
    category: "hepatic",
    conventional: "7–56 U/L",
    si: "0.12–0.93 µkat/L",
  },
  {
    id: "alp",
    name: "Alkaline Phosphatase",
    abbreviation: "ALP",
    aliases: ["alp", "alk phos", "lft", "liver", "cmp"],
    category: "hepatic",
    conventional: "44–147 U/L",
    si: "0.73–2.45 µkat/L",
  },
  {
    id: "bilirubin-total",
    name: "Bilirubin, total",
    abbreviation: "T. Bili",
    aliases: ["tbili", "t. bili", "bili", "lft", "liver", "cmp"],
    category: "hepatic",
    conventional: "0.1–1.2 mg/dL",
    si: "1.7–20.5 µmol/L",
  },
  {
    id: "albumin",
    name: "Albumin",
    abbreviation: "Alb",
    aliases: ["alb", "protein", "phenytoin", "calcium", "cmp", "lft"],
    category: "hepatic",
    conventional: "3.5–5.0 g/dL",
    si: "35–50 g/L",
  },
  {
    id: "ammonia",
    name: "Ammonia",
    abbreviation: "NH3",
    aliases: ["nh3", "hepatic encephalopathy", "liver"],
    category: "hepatic",
    conventional: "15–45 mcg/dL",
    si: "11–32 µmol/L",
  },

  // Lipids
  {
    id: "total-cholesterol",
    name: "Total Cholesterol",
    abbreviation: "TC",
    aliases: ["tc", "chol", "lipid panel"],
    category: "lipids",
    conventional: "<200 mg/dL",
    si: "<5.18 mmol/L",
  },
  {
    id: "ldl",
    name: "LDL Cholesterol",
    abbreviation: "LDL-C",
    aliases: ["ldl", "ldl-c", "statin", "lipid panel"],
    category: "lipids",
    conventional: "<100 mg/dL",
    si: "<2.59 mmol/L",
  },
  {
    id: "hdl",
    name: "HDL Cholesterol",
    abbreviation: "HDL-C",
    aliases: ["hdl", "hdl-c", "lipid panel"],
    category: "lipids",
    conventional: "M >=40 / F >=50 mg/dL",
    si: "M >=1.04 / F >=1.29 mmol/L",
  },
  {
    id: "triglycerides",
    name: "Triglycerides",
    abbreviation: "TG",
    aliases: ["tg", "trigs", "lipid panel"],
    category: "lipids",
    conventional: "<150 mg/dL",
    si: "<1.70 mmol/L",
  },

  // Thyroid
  {
    id: "tsh",
    name: "Thyroid-Stimulating Hormone",
    abbreviation: "TSH",
    aliases: ["tsh", "thyroid", "levothyroxine", "hypothyroid"],
    category: "thyroid",
    conventional: "0.4–4.0 mIU/L",
    si: "0.4–4.0 mIU/L",
  },
  {
    id: "free-t4",
    name: "Free Thyroxine",
    abbreviation: "Free T4",
    aliases: ["ft4", "free t4", "t4", "thyroid"],
    category: "thyroid",
    conventional: "0.8–1.8 ng/dL",
    si: "10.3–23.2 pmol/L",
  },
  {
    id: "total-t3",
    name: "Triiodothyronine, total",
    abbreviation: "Total T3",
    aliases: ["t3", "total t3", "thyroid"],
    category: "thyroid",
    conventional: "80–200 ng/dL",
    si: "1.2–3.1 nmol/L",
  },

  // Arterial Blood Gases (ABG)
  {
    id: "abg-ph",
    name: "Arterial pH",
    abbreviation: "pH",
    aliases: ["ph", "abg", "acidosis", "alkalosis"],
    category: "abg",
    conventional: "7.35–7.45",
    si: "7.35–7.45",
  },
  {
    id: "abg-paco2",
    name: "Arterial PaCO2",
    abbreviation: "PaCO2",
    aliases: ["paco2", "pco2", "co2", "abg"],
    category: "abg",
    conventional: "35–45 mmHg",
    si: "4.7–6.0 kPa",
  },
  {
    id: "abg-pao2",
    name: "Arterial PaO2",
    abbreviation: "PaO2",
    aliases: ["pao2", "po2", "oxygen", "abg"],
    category: "abg",
    conventional: "80–100 mmHg",
    si: "10.7–13.3 kPa",
  },
  {
    id: "abg-hco3",
    name: "Arterial HCO3-",
    abbreviation: "HCO3-",
    aliases: ["hco3", "bicarbonate", "abg"],
    category: "abg",
    conventional: "22–26 mEq/L",
    si: "22–26 mmol/L",
  },
  {
    id: "abg-sao2",
    name: "Arterial Oxygen Saturation",
    abbreviation: "SaO2",
    aliases: ["sao2", "spo2", "o2 sat", "abg"],
    category: "abg",
    conventional: "95–100%",
    si: "0.95–1.00",
  },

  // Therapeutic Drug Monitoring (TDM)
  {
    id: "vancomycin-trough",
    name: "Vancomycin trough",
    abbreviation: "Vanc",
    aliases: ["vanc", "vancomycin", "mrsa", "tdm", "auc"],
    category: "tdm",
    conventional: "10–20 mcg/mL",
    si: "6.9–13.8 µmol/L",
    note: "Serious MRSA: 15–20 mcg/mL or AUC/MIC 400–600",
  },
  {
    id: "gentamicin-trough",
    name: "Gentamicin / Tobramycin trough",
    abbreviation: "Gent/Tobra",
    aliases: ["gentamicin", "tobramycin", "aminoglycoside", "tdm"],
    category: "tdm",
    conventional: "<1–2 mcg/mL",
    si: "<2.1–4.2 µmol/L",
    note: "Traditional peak 5–10 mcg/mL",
  },
  {
    id: "digoxin",
    name: "Digoxin",
    abbreviation: "Dig",
    aliases: ["dig", "digoxin", "hf", "afib", "tdm"],
    category: "tdm",
    conventional: "0.5–0.9 ng/mL (HF)",
    si: "0.64–1.15 nmol/L",
    note: "AFib 0.8–2.0 ng/mL; toxic >2.0",
  },
  {
    id: "phenytoin-total",
    name: "Phenytoin, total",
    abbreviation: "PHT",
    aliases: ["pht", "phenytoin", "dilantin", "seizure", "tdm"],
    category: "tdm",
    conventional: "10–20 mcg/mL",
    si: "40–79 µmol/L",
    note: "Correct for low albumin (Winter-Tozer)",
  },
  {
    id: "phenytoin-free",
    name: "Phenytoin, free",
    abbreviation: "Free PHT",
    aliases: ["free phenytoin", "unbound phenytoin", "tdm"],
    category: "tdm",
    conventional: "1–2 mcg/mL",
    si: "4.0–7.9 µmol/L",
  },
  {
    id: "lithium",
    name: "Lithium",
    abbreviation: "Li+",
    aliases: ["li", "li+", "lithium", "bipolar", "tdm"],
    category: "tdm",
    conventional: "0.6–1.2 mEq/L",
    si: "0.6–1.2 mmol/L",
    note: "Acute mania 0.8–1.2; toxic >1.5",
  },
  {
    id: "valproic-acid",
    name: "Valproic Acid",
    abbreviation: "VPA",
    aliases: ["vpa", "valproate", "depakote", "tdm"],
    category: "tdm",
    conventional: "50–100 mcg/mL",
    si: "347–693 µmol/L",
    note: "Mania up to 125 mcg/mL",
  },
  {
    id: "carbamazepine",
    name: "Carbamazepine",
    abbreviation: "CBZ",
    aliases: ["cbz", "tegretol", "seizure", "tdm"],
    category: "tdm",
    conventional: "4–12 mcg/mL",
    si: "17–51 µmol/L",
  },
  {
    id: "theophylline",
    name: "Theophylline",
    abbreviation: "Theo",
    aliases: ["theo", "aminophylline", "asthma", "copd", "tdm"],
    category: "tdm",
    conventional: "5–15 mcg/mL",
    si: "28–83 µmol/L",
    note: "Toxic >20 mcg/mL",
  },
] as const;

export function formatLabDisplayName(entry: LabValueEntry): string {
  return entry.abbreviation ? `${entry.name} (${entry.abbreviation})` : entry.name;
}

export function formatLabRange(entry: LabValueEntry, unit: LabUnitSystem): string {
  return unit === "si" ? entry.si : entry.conventional;
}

export function filterLabValues(
  query: string,
  category: LabCategoryId | "all",
): readonly LabValueEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  return LAB_VALUES.filter((entry) => {
    if (category !== "all" && entry.category !== category) {
      return false;
    }
    if (!normalizedQuery) return true;
    if (entry.name.toLowerCase().includes(normalizedQuery)) return true;
    if (entry.abbreviation?.toLowerCase().includes(normalizedQuery)) return true;
    if (entry.aliases.some((alias) => alias.toLowerCase().includes(normalizedQuery))) return true;
    if (entry.note?.toLowerCase().includes(normalizedQuery)) return true;
    return false;
  });
}
