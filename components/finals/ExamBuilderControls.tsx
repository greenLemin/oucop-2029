"use client";

import { useMemo, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import type { CustomFocus, CustomSettings } from "@/lib/finals/custom-types";
import type { Objective } from "@/lib/finals/types";
import { Notice } from "./Shared";

const EXAM_TIMER_OPTIONS = [15, 30, 45, 60, 75, 90, 100, 120, 180, 240] as const;

export function HybridModeNotice() {
  return (
    <Notice>
      Some course materials are unavailable. New exams use verified course sources only and may pause if evidence is missing. You can continue saved work.
    </Notice>
  );
}

export function ExamSettingsPanel({
  title,
  titlePlaceholder,
  mode,
  minutes,
  onTitleChange,
  onModeChange,
  onMinutesChange,
}: {
  title: string;
  titlePlaceholder: string;
  mode: CustomSettings["mode"];
  minutes: string;
  onTitleChange: (nextTitle: string) => void;
  onModeChange: (nextMode: CustomSettings["mode"]) => void;
  onMinutesChange: (nextMinutes: string) => void;
}) {
  return (
    <details className="builder-options">
      <summary>
        <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
        Exam settings
      </summary>
      <div className="form-stack">
        <label className="field">
          Exam title
          <input
            maxLength={80}
            value={title}
            placeholder={titlePlaceholder}
            onChange={(event) => onTitleChange(event.target.value)}
          />
        </label>
        <div className="form-pair">
          <label className="field">
            Feedback
            <select
              value={mode}
              onChange={(event) => onModeChange(event.target.value === "study" ? "study" : "exam")}
            >
              <option value="exam">After submission</option>
              <option value="study">After each question</option>
            </select>
          </label>
          <label className="field">
            Timer
            <select
              value={minutes}
              onChange={(event) => onMinutesChange(event.target.value)}
            >
              <option value="">Untimed</option>
              {EXAM_TIMER_OPTIONS.map((value) => (
                <option value={value} key={value}>
                  {value} minutes
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
    </details>
  );
}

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
  const topics = useMemo(
    () => [...new Set(objectives.map(({ topic }) => topic))],
    [objectives],
  );

  const safeLimit = Math.max(1, limit);
  const boundedTotal = Math.max(1, Math.min(total || 1, safeLimit));
  const boundedCalculations = Math.max(0, Math.min(calculations || 0, boundedTotal));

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
            value={boundedTotal}
            onChange={(event) => {
              const parsed = Number.parseInt(event.target.value, 10);
              const clamped = Number.isFinite(parsed)
                ? Math.max(1, Math.min(safeLimit, parsed))
                : 1;
              onTotalChange(clamped);
            }}
          />
        </label>

        {showCalculations && (
          <label className="field">
            Calculation questions
            <input
              type="number"
              min={0}
              max={boundedTotal}
              value={boundedCalculations}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                const clamped = Number.isFinite(parsed)
                  ? Math.max(0, Math.min(boundedTotal, parsed))
                  : 0;
                onCalculationsChange(clamped);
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
