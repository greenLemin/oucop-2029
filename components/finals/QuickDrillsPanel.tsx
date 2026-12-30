"use client";

import { useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { Check, Search } from "lucide-react";
import {
  FilterStatusRegion,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import type { DrillPool, DrillPoolItem } from "@/lib/finals/drill-pool";
import {
  commitNumericDraft,
  numericDraftValue,
  previewNumericDraft,
  type NumericDraft,
} from "@/lib/finals/exam-builder-state";
import { FEEDBACK_MODE_LABELS, type FeedbackMode } from "@/lib/finals/feedback-mode";
import { filterDrillableObjectives } from "@/lib/finals/practice-tool";
import type { Objective } from "@/lib/finals/types";
import { Notice } from "./Shared";

export type QuickDrillLaunchConfig = {
  pool: DrillPool;
  topics: string[];
  objectiveId?: string;
  count: number;
  mode: FeedbackMode;
  minutes?: number;
};

export type QuickDrillsPanelProps = {
  hasCatalogDrills: boolean;
  objectives: Objective[];
  drillableObjectiveIds: readonly string[];
  calculationTopics: string[];
  drillItems?: DrillPoolItem[];
  drillPoolLoading?: boolean;
  initialObjectiveId?: string;
  onClearInitialObjective?: () => void;
  unavailableObjective?: Pick<Objective, "id" | "title">;
  onOpenAiForObjective?: (objectiveId: string) => void;
  onDismissUnavailableObjective?: () => void;
  calculationFocus: string;
  onCalculationFocusChange: (focus: string) => void;
  busy: boolean;
  onStartQuickDrill: (config: QuickDrillLaunchConfig) => void;
  onStartCalculationDrill: () => void;
};

const DRILL_POOL_OPTIONS: ReadonlyArray<{ value: DrillPool; label: string; noun: string }> = [
  { value: "all", label: "All", noun: "questions" },
  { value: "unused", label: "Unused", noun: "unused questions" },
  { value: "incorrect", label: "Incorrect", noun: "incorrect questions" },
  { value: "flagged", label: "Flagged", noun: "flagged questions" },
];

const DRILL_COUNT_PRESETS = [5, 10, 20, 40] as const;
const DRILL_TIMER_OPTIONS = [15, 30, 45, 60] as const;
const MAX_DRILL_COUNT = 40;

function emptyPoolMessage(pool: DrillPool, hasTopicFilter: boolean): string {
  if (pool === "incorrect") {
    return hasTopicFilter
      ? "No incorrect questions match your selected topics — switch to All or Unused, or select All topics."
      : "No incorrect questions yet — switch to All or Unused to start practicing.";
  }
  if (pool === "flagged") {
    return hasTopicFilter
      ? "No flagged questions match your selected topics — switch to All or Unused, or select All topics."
      : "No flagged questions yet — flag questions during practice or switch to All.";
  }
  if (pool === "unused") {
    return hasTopicFilter
      ? "You have answered every question in your selected topics — switch to All or Incorrect, or choose another topic."
      : "You have answered every question in this course bank — switch to All or Incorrect to review.";
  }
  return "No questions match your current topic selection — select All topics to view the full bank.";
}

export function QuickDrillsPanel({
  hasCatalogDrills,
  objectives,
  drillableObjectiveIds,
  calculationTopics,
  drillItems,
  drillPoolLoading = false,
  initialObjectiveId,
  onClearInitialObjective,
  unavailableObjective,
  onOpenAiForObjective,
  onDismissUnavailableObjective,
  calculationFocus,
  onCalculationFocusChange,
  busy,
  onStartQuickDrill,
  onStartCalculationDrill,
}: QuickDrillsPanelProps) {
  const drillableObjectives = useMemo(
    () => filterDrillableObjectives(objectives, drillableObjectiveIds),
    [objectives, drillableObjectiveIds],
  );
  const topics = useMemo(
    () => [...new Set(drillableObjectives.map(({ topic }) => topic))],
    [drillableObjectives],
  );
  const activeObjective = useMemo(
    () => (initialObjectiveId ? drillableObjectives.find((item) => item.id === initialObjectiveId) : undefined),
    [initialObjectiveId, drillableObjectives],
  );

  const [pool, setPool] = useState<DrillPool>("all");
  const [selectedTopics, setSelectedTopics] = useState<string[]>([]);
  const [topicSearch, setTopicSearch] = useState("");
  const [requestedCount, setRequestedCount] = useState<number>(10);
  const [countDraft, setCountDraft] = useState<NumericDraft | null>(null);
  const [mode, setMode] = useState<FeedbackMode>("study");
  const [minutes, setMinutes] = useState<number>(30);

  const normalizedSearch = topicSearch.trim().toLowerCase();
  const filteredTopics = useMemo(
    () =>
      topics.filter((topic) => !normalizedSearch || topic.toLowerCase().includes(normalizedSearch)),
    [topics, normalizedSearch],
  );

  const selectedTopicSet = useMemo(() => new Set(selectedTopics), [selectedTopics]);
  const isAllTopics = !activeObjective && selectedTopics.length === 0;

  const scopedItems = useMemo(() => {
    if (!drillItems) return undefined;
    if (activeObjective) {
      return drillItems.filter((item) => item.objectiveIds.includes(activeObjective.id));
    }
    if (selectedTopics.length === 0) return drillItems;
    const objectiveIds = new Set(
      drillableObjectives
        .filter((objective) => selectedTopicSet.has(objective.topic))
        .map((objective) => objective.id),
    );
    return drillItems.filter((item) => item.objectiveIds.some((id) => objectiveIds.has(id)));
  }, [activeObjective, drillItems, drillableObjectives, selectedTopicSet, selectedTopics.length]);

  const poolCounts = useMemo(() => {
    if (!scopedItems) return undefined;
    let unused = 0;
    let incorrect = 0;
    let flagged = 0;
    for (const item of scopedItems) {
      if (!item.answered) unused += 1;
      if (item.missed) incorrect += 1;
      if (item.flagged) flagged += 1;
    }
    return {
      all: scopedItems.length,
      unused,
      incorrect,
      flagged,
    } satisfies Record<DrillPool, number>;
  }, [scopedItems]);

  const availableCount = poolCounts ? poolCounts[pool] : undefined;
  const maxAllowedCount =
    availableCount !== undefined
      ? Math.min(MAX_DRILL_COUNT, Math.max(1, availableCount))
      : MAX_DRILL_COUNT;
  const boundedCount = Math.max(1, Math.min(requestedCount, maxAllowedCount));
  const previewCount = previewNumericDraft(countDraft, boundedCount, 1, maxAllowedCount);
  const countInputValue = numericDraftValue(countDraft, boundedCount);
  const effectiveLaunchCount =
    availableCount !== undefined
      ? availableCount > 0
        ? Math.min(previewCount, availableCount)
        : 0
      : previewCount;
  const noMatchingQuestions = availableCount === 0;

  const commitCount = () => {
    const committed = commitNumericDraft(countDraft, boundedCount, 1, maxAllowedCount);
    setCountDraft(null);
    if (committed !== null && committed !== boundedCount) {
      setRequestedCount(committed);
    }
  };

  const applyCountPreset = (preset: number) => {
    setCountDraft(null);
    setRequestedCount(preset);
  };

  const toggleTopic = (topic: string) => {
    if (activeObjective) onClearInitialObjective?.();
    setSelectedTopics((current) =>
      current.includes(topic) ? current.filter((item) => item !== topic) : [...current, topic],
    );
  };

  const selectAllTopics = () => {
    if (activeObjective) onClearInitialObjective?.();
    setSelectedTopics([]);
  };

  const activePoolOption = DRILL_POOL_OPTIONS.find((option) => option.value === pool) ?? DRILL_POOL_OPTIONS[0];
  const trimmedTopicSearch = topicSearch.trim();
  const topicFilterStatus = useFilterStatusAnnouncement({
    count: filteredTopics.length,
    singular: "topic",
    plural: "topics",
    emptyMessage: trimmedTopicSearch
      ? `No topics match “${trimmedTopicSearch}”.`
      : "No matching topics.",
    searchQuery: topicSearch,
    enabled: topics.length > 0,
  });
  const availabilityFilterKey = useMemo(
    () => `${pool}:${activeObjective?.id ?? ""}:${[...selectedTopics].sort().join("|")}`,
    [activeObjective?.id, pool, selectedTopics],
  );
  const availabilityStatus = useFilterStatusAnnouncement({
    count: availableCount ?? 0,
    singular: `matching ${activePoolOption.noun.replace(/s$/, "")}`,
    plural: `matching ${activePoolOption.noun}`,
    emptyMessage: `No matching ${activePoolOption.noun} available.`,
    filterKey: availabilityFilterKey,
    loading: drillPoolLoading || availableCount === undefined,
  });
  const launchCountLabel = `${effectiveLaunchCount} ${effectiveLaunchCount === 1 ? "question" : "questions"}`;
  const startButtonLabel = busy
    ? "Starting…"
    : noMatchingQuestions
      ? mode === "exam"
        ? "Start timed drill"
        : "Start study drill"
      : `${mode === "exam" ? "Start timed drill" : "Start study drill"} (${launchCountLabel})`;

  const unavailableFallbackNotice = unavailableObjective ? (
    <div style={{ marginBottom: "1rem" }}>
      <Notice>
        <span className="notice-layout">
          <span>
            <strong>{unavailableObjective.id}</strong> ({unavailableObjective.title}) isn’t in catalog drills yet — mixed drills are ready below.
          </span>
          <span className="notice-actions">
            <a
              className="inline-action"
              href={`?tool=ai&objective=${encodeURIComponent(unavailableObjective.id)}`}
              onClick={(event) => {
                if (
                  onOpenAiForObjective &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey &&
                  event.button === 0
                ) {
                  event.preventDefault();
                  onOpenAiForObjective(unavailableObjective.id);
                }
              }}
            >
              Practice with AI
            </a>
            {onDismissUnavailableObjective && (
              <button
                type="button"
                className="inline-action notice-dismiss"
                onClick={onDismissUnavailableObjective}
              >
                Dismiss
              </button>
            )}
          </span>
        </span>
      </Notice>
    </div>
  ) : null;

  return (
    <>
      {!hasCatalogDrills && unavailableFallbackNotice}
      {hasCatalogDrills && (
        <section className="panel practice-panel drill-panel" aria-labelledby="drill-launch-title">
          <div className="drill-panel-head">
            <h2 id="drill-launch-title">Quick drills</h2>
            <p className="muted">Build a targeted practice drill from your course question bank.</p>
          </div>
          {unavailableFallbackNotice}
          <form
            className="drill-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (busy || noMatchingQuestions) return;
              const launchCount = Math.max(1, Math.min(MAX_DRILL_COUNT, effectiveLaunchCount || boundedCount));
              onStartQuickDrill({
                pool,
                topics: activeObjective ? [] : selectedTopics,
                objectiveId: activeObjective?.id,
                count: launchCount,
                mode,
                ...(mode === "exam" ? { minutes } : {}),
              });
            }}
          >
            {/* 1. Question pool */}
            <fieldset className="drill-section">
              <legend className="drill-section-label">Question pool</legend>
              <div className="drill-pool-grid" role="group" aria-label="Question pool">
                {DRILL_POOL_OPTIONS.map((option) => {
                  const active = pool === option.value;
                  const count = poolCounts?.[option.value];
                  return (
                    <button
                      key={option.value}
                      type="button"
                      className="drill-pool-chip"
                      aria-pressed={active}
                      onClick={() => setPool(option.value)}
                    >
                      {active && <Check size={16} aria-hidden="true" />}
                      <span className="drill-tabular">
                        {option.label}
                        {count !== undefined ? ` (${count})` : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            {/* 2. Topics */}
            <fieldset className="drill-section">
              <legend className="drill-section-label">Topics</legend>
              <div className="drill-topics-meta">
                <button
                  type="button"
                  className="drill-all-toggle"
                  aria-pressed={isAllTopics}
                  onClick={selectAllTopics}
                >
                  All topics
                </button>
                {selectedTopics.length > 0 && !activeObjective && (
                  <>
                    <span className="drill-tabular muted">{selectedTopics.length} selected</span>
                    <span className="muted" aria-hidden="true">·</span>
                    <button type="button" className="inline-action" onClick={selectAllTopics}>
                      Clear
                    </button>
                  </>
                )}
              </div>
              <FilterStatusRegion message={topicFilterStatus} />

              {activeObjective && (
                <div className="drill-objective-banner" role="status">
                  <span>
                    Focused objective: <strong>{activeObjective.id}</strong> · {activeObjective.title}
                  </span>
                  <button type="button" className="inline-action" onClick={selectAllTopics}>
                    Clear
                  </button>
                </div>
              )}

              {topics.length > 0 && (
                <>
                  <div className="drill-topic-search">
                    <Search size={16} aria-hidden="true" className="drill-topic-search-icon" />
                    <input
                      type="search"
                      value={topicSearch}
                      onChange={(event) => setTopicSearch(event.target.value)}
                      placeholder="Search topics…"
                      aria-label="Search topics"
                    />
                  </div>
                  <div className="drill-topic-grid">
                    {filteredTopics.map((topic) => {
                      const checked = !activeObjective && selectedTopicSet.has(topic);
                      return (
                        <label key={topic} className="drill-topic-option">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleTopic(topic)}
                          />
                          <span>{topic}</span>
                        </label>
                      );
                    })}
                    {!filteredTopics.length && (
                      <div className="drill-topic-empty">
                        <p className="muted">No topics match “{topicSearch.trim()}”.</p>
                        <button
                          type="button"
                          className="inline-action"
                          onClick={() => setTopicSearch("")}
                        >
                          Clear search
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </fieldset>

            {/* 3. Question count */}
            <fieldset className="drill-section">
              <legend className="drill-section-label">Question count</legend>
              <div className="drill-count-row">
                <div className="drill-count-presets" role="group" aria-label="Question count presets">
                  {DRILL_COUNT_PRESETS.map((preset) => {
                    const disabled = availableCount !== undefined && preset > availableCount;
                    return (
                      <button
                        key={preset}
                        type="button"
                        className="drill-count-btn"
                        disabled={disabled}
                        aria-pressed={!disabled && boundedCount === preset && countDraft === null}
                        onClick={() => applyCountPreset(preset)}
                      >
                        {preset}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="number"
                  inputMode="numeric"
                  className="drill-count-input"
                  aria-label="Custom question count"
                  min={1}
                  max={maxAllowedCount}
                  step={1}
                  value={countInputValue}
                  onChange={(event) => {
                    setCountDraft({ synced: boundedCount, value: event.target.value });
                  }}
                  onBlur={commitCount}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      flushSync(commitCount);
                    }
                  }}
                />
                <span className="drill-availability muted drill-tabular">
                  {availableCount !== undefined
                    ? `${availableCount} matching ${availableCount === 1 ? activePoolOption.noun.replace(/s$/, "") : activePoolOption.noun} available`
                    : drillPoolLoading
                      ? "Checking available questions…"
                      : `Up to ${MAX_DRILL_COUNT} questions`}
                </span>
                <FilterStatusRegion message={availabilityStatus} />
              </div>
            </fieldset>

            {/* 4. Session mode */}
            <fieldset className="drill-section">
              <legend className="drill-section-label">Session mode</legend>
              <div className="drill-mode-row">
                <div className="segmented-control drill-mode-toggle" role="group" aria-label="Session mode">
                  <button
                    type="button"
                    aria-pressed={mode === "study"}
                    onClick={() => setMode("study")}
                  >
                    Study · {FEEDBACK_MODE_LABELS.study.toLowerCase()}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "exam"}
                    onClick={() => setMode("exam")}
                  >
                    Timed · {FEEDBACK_MODE_LABELS.exam.toLowerCase()}
                  </button>
                </div>
                <label className="drill-timer-field">
                  <span className="muted">Timer</span>
                  <select
                    value={String(minutes)}
                    disabled={mode !== "exam"}
                    onChange={(event) => setMinutes(Number(event.target.value))}
                  >
                    {DRILL_TIMER_OPTIONS.map((option) => (
                      <option key={option} value={String(option)}>
                        {option} minutes
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </fieldset>

            {/* 5. Empty recovery notice & primary action */}
            {noMatchingQuestions && (
              <p className="notice drill-empty-notice" role="status">
                {emptyPoolMessage(pool, !isAllTopics)}
              </p>
            )}

            <div className="drill-actions">
              <button
                type="submit"
                className="button primary"
                disabled={busy || noMatchingQuestions}
              >
                {startButtonLabel}
              </button>
            </div>
          </form>
        </section>
      )}

      {calculationTopics.length > 0 && (
        <section
          className={hasCatalogDrills ? "drill-calc-section" : "panel"}
          aria-labelledby="calculation-drill"
        >
          <div className="panel-heading">
            <h2 id="calculation-drill">Practice calculations</h2>
          </div>
          {!hasCatalogDrills && (
            <p>Three written problems with fresh values and immediate feedback.</p>
          )}
          <form
            className={hasCatalogDrills ? "drill-calc-row" : "drill-calc-form"}
            onSubmit={(event) => {
              event.preventDefault();
              onStartCalculationDrill();
            }}
          >
            <label className={hasCatalogDrills ? "drill-calc-field" : "field"}>
              <span>Calculation topic</span>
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
