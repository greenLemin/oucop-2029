"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, ExternalLink, FileText, Search, X } from "lucide-react";
import styles from "./ExamReferenceDrawer.module.css";

type LabEntry = {
  name: string;
  range: string;
  unit: string;
  notes?: string;
};

type LabGroup = {
  title: string;
  entries: LabEntry[];
};

const LAB_GROUPS: LabGroup[] = [
  {
    title: "Basic metabolic & renal",
    entries: [
      { name: "Sodium (Na⁺)", range: "135–145", unit: "mEq/L" },
      { name: "Potassium (K⁺)", range: "3.5–5.0", unit: "mEq/L" },
      { name: "Chloride (Cl⁻)", range: "98–106", unit: "mEq/L" },
      { name: "Bicarbonate (HCO₃⁻)", range: "22–28", unit: "mEq/L" },
      { name: "BUN", range: "7–20", unit: "mg/dL" },
      { name: "Serum creatinine (SCr)", range: "0.6–1.2", unit: "mg/dL", notes: "Female 0.6–1.1; Male 0.7–1.2" },
      { name: "Fasting glucose", range: "70–99", unit: "mg/dL" },
      { name: "Calcium (total)", range: "8.5–10.5", unit: "mg/dL", notes: "Corrected = Ca + 0.8 × (4 − Alb)" },
      { name: "Magnesium (Mg²⁺)", range: "1.7–2.2", unit: "mg/dL" },
      { name: "Phosphate (PO₄³⁻)", range: "2.5–4.5", unit: "mg/dL" },
      { name: "Cockcroft-Gault CrCl", range: "[(140 − age) × wt] / (72 × SCr)", unit: "mL/min", notes: "× 0.85 for female; wt in kg" },
    ],
  },
  {
    title: "Complete blood count",
    entries: [
      { name: "WBC", range: "4.5–11.0", unit: "×10³/µL" },
      { name: "Hemoglobin (Hgb)", range: "12.0–17.5", unit: "g/dL", notes: "Female 12–16; Male 13.5–17.5" },
      { name: "Hematocrit (Hct)", range: "36–50", unit: "%", notes: "Female 36–46; Male 41–50" },
      { name: "Platelets (Plt)", range: "150–400", unit: "×10³/µL" },
      { name: "ANC", range: "> 1,500", unit: "cells/µL", notes: "WBC × (%segs + %bands) / 100" },
    ],
  },
  {
    title: "Hepatic & coagulation",
    entries: [
      { name: "AST", range: "10–40", unit: "U/L" },
      { name: "ALT", range: "7–56", unit: "U/L" },
      { name: "Alkaline phosphatase", range: "44–147", unit: "U/L" },
      { name: "Total bilirubin", range: "0.1–1.2", unit: "mg/dL" },
      { name: "Albumin", range: "3.5–5.0", unit: "g/dL" },
      { name: "INR (normal)", range: "0.8–1.2", unit: "ratio", notes: "Warfarin goal 2.0–3.0 (valve 2.5–3.5)" },
      { name: "aPTT", range: "25–35", unit: "sec" },
    ],
  },
  {
    title: "Lipids & endocrine",
    entries: [
      { name: "Total cholesterol", range: "< 200", unit: "mg/dL" },
      { name: "LDL-C", range: "< 100", unit: "mg/dL", notes: "< 70 in very high ASCVD risk" },
      { name: "HDL-C", range: "> 40 (M), > 50 (F)", unit: "mg/dL" },
      { name: "Triglycerides", range: "< 150", unit: "mg/dL" },
      { name: "HbA1c", range: "< 5.7", unit: "%", notes: "Diabetes ≥ 6.5%; typical goal < 7%" },
      { name: "TSH", range: "0.4–4.0", unit: "mIU/L" },
    ],
  },
  {
    title: "Therapeutic drug monitoring (PK)",
    entries: [
      { name: "Vancomycin (AUC/MIC)", range: "400–600", unit: "mg·h/L", notes: "Trough 10–20 mg/L if used" },
      { name: "Gentamicin / Tobramycin", range: "Peak 5–10 · Trough < 2", unit: "mg/L", notes: "Traditional dosing" },
      { name: "Digoxin", range: "0.5–0.9 (HF) · 0.8–2.0 (AF)", unit: "ng/mL" },
      { name: "Phenytoin (total)", range: "10–20", unit: "mg/L", notes: "Free 1–2 mg/L; correct if Alb < 3.2" },
      { name: "Carbamazepine", range: "4–12", unit: "mg/L" },
      { name: "Valproic acid", range: "50–100", unit: "mg/L" },
      { name: "Lithium", range: "0.6–1.2", unit: "mEq/L" },
      { name: "Theophylline", range: "5–15", unit: "mg/L" },
    ],
  },
  {
    title: "Common conversions",
    entries: [
      { name: "Weight", range: "1 kg = 2.2 lb", unit: "mass" },
      { name: "Height", range: "1 in = 2.54 cm", unit: "length" },
      { name: "Ideal body weight (M)", range: "50 + 2.3 × (in > 60)", unit: "kg" },
      { name: "Ideal body weight (F)", range: "45.5 + 2.3 × (in > 60)", unit: "kg" },
      { name: "Household volume", range: "1 tsp = 5 mL · 1 tbsp = 15 mL", unit: "1 fl oz = 29.57 mL" },
      { name: "Temperature", range: "°C = (°F − 32) / 1.8", unit: "°F = 1.8 × °C + 32" },
    ],
  },
];

type ReferenceTab = "formula" | "labs";

export function ExamReferenceDrawer({
  open,
  onClose,
  formulaUrl,
  formulaPage,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  formulaUrl?: string;
  formulaPage?: number;
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>;
}) {
  const [tab, setTab] = useState<ReferenceTab>(formulaUrl ? "formula" : "labs");
  const [query, setQuery] = useState("");
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const activeTab: ReferenceTab = formulaUrl ? tab : "labs";

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => closeBtnRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        requestAnimationFrame(() => returnFocusRef?.current?.focus());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, returnFocusRef]);

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return LAB_GROUPS;
    return LAB_GROUPS.map((group) => ({
      ...group,
      entries: group.entries.filter(
        (entry) =>
          entry.name.toLowerCase().includes(q) ||
          entry.range.toLowerCase().includes(q) ||
          entry.unit.toLowerCase().includes(q) ||
          entry.notes?.toLowerCase().includes(q) ||
          group.title.toLowerCase().includes(q),
      ),
    })).filter((group) => group.entries.length > 0);
  }, [query]);

  if (!open) return null;

  const handleClose = () => {
    onClose();
    requestAnimationFrame(() => returnFocusRef?.current?.focus());
  };

  return (
    <div className={styles.backdrop} role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget) handleClose();
    }}>
      <aside
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label="Exam reference drawer"
      >
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>Reference</h2>
            {formulaUrl && (
              <div className={styles.tabTrack} role="tablist" aria-label="Reference source">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "formula"}
                  className={activeTab === "formula" ? styles.tabActive : styles.tab}
                  onClick={() => setTab("formula")}
                >
                  <FileText size={14} aria-hidden="true" />
                  <span>Formula sheet</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "labs"}
                  className={activeTab === "labs" ? styles.tabActive : styles.tab}
                  onClick={() => setTab("labs")}
                >
                  <BookOpen size={14} aria-hidden="true" />
                  <span>Lab values</span>
                </button>
              </div>
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className={styles.closeBtn}
            aria-label="Close reference drawer"
            onClick={handleClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {activeTab === "formula" && formulaUrl ? (
          <div className={styles.pdfPane}>
            <div className={styles.pdfMeta}>
              <span>{formulaPage ? `Course formula sheet · p. ${formulaPage}` : "Course formula sheet"}</span>
              <a className={styles.pdfFallback} href={formulaUrl} target="_blank" rel="noreferrer">
                <ExternalLink size={13} aria-hidden="true" />
                <span>Open PDF</span>
              </a>
            </div>
            <iframe
              className={styles.pdfFrame}
              src={formulaUrl}
              title="Course formula sheet PDF"
            />
          </div>
        ) : (
          <div className={styles.labsPane}>
            <label className={styles.searchField}>
              <Search size={15} aria-hidden="true" />
              <span className="sr-only">Filter lab values</span>
              <input
                type="search"
                placeholder="Filter labs, TDM ranges, or conversions…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            {filteredGroups.length === 0 ? (
              <p className={styles.empty}>No lab values match &ldquo;{query}&rdquo;.</p>
            ) : (
              <div className={styles.labList}>
                {filteredGroups.map((group) => (
                  <section key={group.title} className={styles.labGroup}>
                    <h3>{group.title}</h3>
                    <table className={styles.labTable}>
                      <thead>
                        <tr>
                          <th scope="col">Parameter</th>
                          <th scope="col">Reference</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.entries.map((entry) => (
                          <tr key={entry.name}>
                            <td>
                              <strong>{entry.name}</strong>
                              {entry.notes && <small>{entry.notes}</small>}
                            </td>
                            <td className={styles.labValue}>
                              <span>{entry.range}</span>
                              <small>{entry.unit}</small>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </section>
                ))}
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
