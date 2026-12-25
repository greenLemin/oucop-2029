"use client";

import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { commitNumericDraft, parseNumericDraft } from "@/lib/finals/exam-builder-state";
import type { CustomFocus } from "@/lib/finals/custom-types";
import type { Objective } from "@/lib/finals/types";

export function filterObjectivesByTopic(
  objectives: Objective[],
  topics: string[],
  query: string,
): Array<{ topic: string; items: Objective[] }> {
  const normalized = query.trim().toLowerCase();
  const groups: Array<{ topic: string; items: Objective[] }> = [];
  for (const topic of topics) {
    const items = objectives.filter(
      (objective) =>
        objective.topic === topic &&
        (!normalized || (objective.title + " " + topic).toLowerCase().includes(normalized)),
    );
    if (items.length > 0) {
      groups.push({ topic, items });
    }
  }
  return groups;
}

export function ExamBuilderControls({
  objectives,
  scope,
  ids,
  total,
  calculations,
  limit,
  showCalculations,
  onScopeChange,
  onToggleId,
  onTotalChange,
  onCalculationsChange,
}: {
  objectives: Objective[];
  scope: CustomFocus["kind"];
  ids: string[];
  total: number;
  calculations: number;
  limit: number;
  showCalculations: boolean;
  onScopeChange: (nextScope: CustomFocus["kind"]) => void;
  onToggleId: (id: string) => void;
  onTotalChange: (nextTotal: number) => void;
  onCalculationsChange: (nextCalculations: number) => void;
}) {
  const [focusSearch, setFocusSearch] = useState("");
  const [totalDraft, setTotalDraft] = useState<{ synced: number; value: string } | null>(null);
  const [calcDraft, setCalcDraft] = useState<{ synced: number; value: string } | null>(null);
  const topics = useMemo(
    () => [...new Set(objectives.map(({ topic }) => topic))],
    [objectives],
  );

  const safeLimit = Math.max(1, limit);
  const boundedTotal = Math.max(1, Math.min(total || 1, safeLimit));
  const boundedCalculations = Math.max(0, Math.min(calculations || 0, boundedTotal));
  const totalValue =
    totalDraft && totalDraft.synced === boundedTotal ? totalDraft.value : String(boundedTotal);
  const calcValue =
    calcDraft && calcDraft.synced === boundedCalculations
      ? calcDraft.value
      : String(boundedCalculations);

  const query = focusSearch.trim().toLowerCase();
  const matchingTopics = useMemo(
    () =>
      scope === "lectures"
        ? topics.filter((topic) => !query || topic.toLowerCase().includes(query))
        : [],
    [scope, topics, query],
  );
  const matchingObjectiveGroups = useMemo(
    () => (scope === "objectives" ? filterObjectivesByTopic(objectives, topics, query) : []),
    [scope, objectives, topics, query],
  );

  const hasMatches =
    scope === "lectures" ? matchingTopics.length > 0 : matchingObjectiveGroups.length > 0;
  const searchLabel =
    scope === "lectures" ? "Search lecture topics" : "Search learning objectives";

  return (
    <>
      <div className="form-pair ai-builder-grid">
        <label className="field">
          Focus
          <select
            value={scope}
            onChange={(event) => {
              setFocusSearch("");
              onScopeChange(event.target.value as CustomFocus["kind"]);
            }}
          >
            <option value="all">All materials</option>
            <option value="lectures">Selected lecture topics</option>
            <option value="objectives">Selected learning objectives</option>
          </select>
        </label>

        <label className="field">
          Question count
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={safeLimit}
            step={1}
            value={totalValue}
            onChange={(event) => {
              const next = parseNumericDraft(event.target.value, 1, safeLimit);
              if (next.value !== null) {
                setTotalDraft({ synced: next.value, value: next.draft });
                if (next.value !== boundedTotal) onTotalChange(next.value);
              } else {
                setTotalDraft({ synced: boundedTotal, value: next.draft });
              }
            }}
            onBlur={() => {
              if (!totalDraft) return;
              const committed = commitNumericDraft(totalDraft.value, 1, safeLimit);
              setTotalDraft(null);
              if (committed !== boundedTotal) onTotalChange(committed);
            }}
          />
        </label>

        {showCalculations && (
          <label className="field">
            Calculation questions
            <input
              type="number"
              inputMode="numeric"
              min={0}
              max={boundedTotal}
              step={1}
              value={calcValue}
              onChange={(event) => {
                const next = parseNumericDraft(event.target.value, 0, boundedTotal);
                if (next.value !== null) {
                  setCalcDraft({ synced: next.value, value: next.draft });
                  if (next.value !== boundedCalculations) onCalculationsChange(next.value);
                } else {
                  setCalcDraft({ synced: boundedCalculations, value: next.draft });
                }
              }}
              onBlur={() => {
                if (!calcDraft) return;
                const committed = commitNumericDraft(calcDraft.value, 0, boundedTotal);
                setCalcDraft(null);
                if (committed !== boundedCalculations) onCalculationsChange(committed);
              }}
            />
          </label>
        )}
      </div>

      {scope !== "all" && (
        <fieldset className="focus-picker">
          <legend>{scope === "lectures" ? "Lecture topics" : "Learning objectives"}</legend>
          <div className="focus-search-wrap">
            <Search size={15} className="focus-search-icon" aria-hidden="true" />
            <input
              type="search"
              placeholder={searchLabel + "…"}
              aria-label={searchLabel}
              value={focusSearch}
              onChange={(event) => setFocusSearch(event.target.value)}
            />
          </div>
          <div className="custom-options">
            {!hasMatches ? (
              <div className="focus-empty">
                <p className="muted">
                  No matching {scope === "lectures" ? "lecture topics" : "learning objectives"}
                  {focusSearch.trim() ? ` for “${focusSearch.trim()}”` : ""}.
                </p>
                {focusSearch.trim() && (
                  <button
                    type="button"
                    className="inline-action"
                    onClick={() => setFocusSearch("")}
                  >
                    Clear search
                  </button>
                )}
              </div>
            ) : scope === "lectures" ? (
              matchingTopics.map((topic) => (
                <label key={topic}>
                  <input
                    type="checkbox"
                    checked={ids.includes(topic)}
                    onChange={() => onToggleId(topic)}
                  />
                  <span>{topic}</span>
                </label>
              ))
            ) : (
              matchingObjectiveGroups.map(({ topic, items }) => (
                <fieldset key={topic}>
                  <legend>{topic}</legend>
                  {items.map(({ id, title }) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={ids.includes(id)}
                        onChange={() => onToggleId(id)}
                      />
                      <span>{title}</span>
                    </label>
                  ))}
                </fieldset>
              ))
            )}
          </div>
          <p className="muted">
            {ids.length
              ? `${ids.length} selected`
              : "Select at least one item to generate an exam."}
          </p>
        </fieldset>
      )}
    </>
  );
}
