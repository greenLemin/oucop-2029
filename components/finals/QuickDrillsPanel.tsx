"use client";

import { RotateCcw } from "lucide-react";
import type { Objective } from "@/lib/finals/types";

export type QuickDrillsPanelProps = {
  hasCatalogDrills: boolean;
  objectives: Objective[];
  calculationTopics: string[];
  focus: string;
  onFocusChange: (focus: string) => void;
  calculationFocus: string;
  onCalculationFocusChange: (focus: string) => void;
  busy: boolean;
  onStartQuickDrill: () => void;
  onStartCalculationDrill: () => void;
};

export function QuickDrillsPanel({
  hasCatalogDrills,
  objectives,
  calculationTopics,
  focus,
  onFocusChange,
  calculationFocus,
  onCalculationFocusChange,
  busy,
  onStartQuickDrill,
  onStartCalculationDrill,
}: QuickDrillsPanelProps) {
  const topics = [...new Set(objectives.map(({ topic }) => topic))];

  return (
    <>
      {hasCatalogDrills && (
        <section className="panel practice-panel" aria-labelledby="drill-launch-title">
          <div className="panel-heading">
            <RotateCcw aria-hidden="true" size={20} />
            <h2 id="drill-launch-title">Quick drills</h2>
          </div>
          <p>Practice up to 10 questions with immediate feedback.</p>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              onStartQuickDrill();
            }}
          >
            <label className="field">
              What to practice
              <select value={focus} onChange={(event) => onFocusChange(event.target.value)}>
                <option value="mixed">Mixed practice</option>
                {topics.map((topic) => (
                  <optgroup key={topic} label={topic}>
                    <option value={topic}>All {topic}</option>
                    {objectives
                      .filter((item) => item.topic === topic)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.id} · {item.title}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? "Starting…" : "Start drill"}
            </button>
          </form>
        </section>
      )}

      {calculationTopics.length > 0 && (
        <section className="panel" aria-labelledby="calculation-drill">
          <div className="panel-heading">
            <h2 id="calculation-drill">Practice calculations</h2>
          </div>
          <p>Three written problems with fresh values and immediate feedback.</p>
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              onStartCalculationDrill();
            }}
          >
            <label className="field narrow">
              Calculation topic
              <select
                value={calculationFocus}
                onChange={(event) => onCalculationFocusChange(event.target.value)}
              >
                <option value="mixed">Mixed calculations</option>
                {calculationTopics.map((topic) => (
                  <option key={topic} value={topic}>
                    {topic}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className={hasCatalogDrills ? "button secondary" : "button primary"}
              disabled={busy}
            >
              {busy ? "Starting…" : "Start calculation drill"}
            </button>
          </form>
        </section>
      )}
    </>
  );
}
