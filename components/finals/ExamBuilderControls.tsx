"use client";

import { useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { ChevronDown, Search } from "lucide-react";
import {
  commitNumericDraft,
  numericDraftValue,
  previewNumericDraft,
  type CalculationAvailability,
  type NumericDraft,
} from "@/lib/finals/exam-builder-state";
import type { CustomFocus, CustomSettings } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { FEEDBACK_FIELD_LABEL, FEEDBACK_MODE_OPTIONS, feedbackModeLabel } from "@/lib/finals/feedback-mode";
import {
  FilterStatusRegion,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { useCitationDrawer } from "./citation-drawer-context";

export function estimateBuildTime(total: number): string {
  const count = Math.max(1, Math.round(total || 1));
  if (count <= 5) return "Est. 20–40 sec build";
  if (count <= 15) return "Est. 45–90 sec build";
  if (count <= 30) return "Est. 1–2 min build";
  if (count <= 55) return "Est. 2–3 min build";
  if (count <= 80) return "Est. 3–5 min build";
  return "Est. 5–7 min build";
}

export type DifficultyOption = NonNullable<CustomSettings["difficulty"]>;

const TEACHING_DOCUMENT_KINDS = new Set([
  "slide",
  "handout",
  "supplement",
  "study-guide",
  "reference",
  "calculation-reference",
  "drugs",
  "assignment",
  "case",
]);

const TIME_OPTIONS = [15, 30, 45, 60, 75, 90, 100, 120, 180, 240];
const QUESTION_COUNT_PRESETS = [5, 10, 20, 40] as const;

export function filterTeachingDocuments(documents: DocumentSummary[]): DocumentSummary[] {
  return documents.filter(
    ({ kind, teaching }) => teaching !== false && TEACHING_DOCUMENT_KINDS.has(kind),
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

export function formatMaterialScopeSummary(
  scope: CustomFocus["kind"],
  ids: string[],
  documentIds: string[],
  teachingDocumentCount: number,
): string {
  const focusPart =
    scope === "all"
      ? "All materials"
      : scope === "lectures"
        ? ids.length
          ? `${ids.length} lecture ${ids.length === 1 ? "topic" : "topics"}`
          : "No lecture topics selected"
        : ids.length
          ? `${ids.length} learning ${ids.length === 1 ? "objective" : "objectives"}`
          : "No objectives selected";

  if (teachingDocumentCount === 0) return focusPart;

  const docPart =
    documentIds.length > 0
      ? `${documentIds.length} ${documentIds.length === 1 ? "document" : "documents"} selected`
      : "All teaching documents";

  return `${focusPart} · ${docPart}`;
}

export function formatExamSettingsSummary({
  mode,
  minutes,
  title,
}: {
  mode: CustomSettings["mode"];
  minutes: string;
  title: string;
}): string {
  const feedbackLabel = feedbackModeLabel(mode);
  const timerLabel = minutes ? `${minutes} min` : "Untimed";
  const trimmedTitle = title.trim();
  const titleLabel = trimmedTitle ? trimmedTitle : "Optional title";
  return `${feedbackLabel} · ${timerLabel} · ${titleLabel}`;
}

export function ExamBuilderControls({
  course,
  objectives,
  documents,
  scope,
  ids,
  documentIds,
  total,
  calculations,
  difficulty,
  limit,
  showCalculations,
  calculationAvailability,
  onScopeChange,
  onToggleId,
  onToggleDocument,
  onClearFilters,
  onTotalChange,
  onCalculationsChange,
  onDifficultyChange,
}: {
  course: string;
  objectives: Objective[];
  documents: DocumentSummary[];
  scope: CustomFocus["kind"];
  ids: string[];
  documentIds: string[];
  total: number;
  calculations: number;
  difficulty: DifficultyOption;
  limit: number;
  showCalculations?: boolean;
  calculationAvailability?: CalculationAvailability;
  onScopeChange: (nextScope: CustomFocus["kind"]) => void;
  onToggleId: (id: string) => void;
  onToggleDocument: (id: string) => void;
  onClearFilters: () => void;
  onTotalChange: (nextTotal: number) => void;
  onCalculationsChange: (nextCalculations: number) => void;
  onDifficultyChange: (nextDifficulty: DifficultyOption) => void;
}) {
  const { openCitation } = useCitationDrawer();
  const [focusSearch, setFocusSearch] = useState("");
  const [docSearch, setDocSearch] = useState("");
  const [totalDraft, setTotalDraft] = useState<NumericDraft | null>(null);
  const [calcDraft, setCalcDraft] = useState<NumericDraft | null>(null);
  const topics = useMemo(
    () => [...new Set(objectives.map(({ topic }) => topic))],
    [objectives],
  );
  const topicCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const objective of objectives) {
      counts.set(objective.topic, (counts.get(objective.topic) ?? 0) + 1);
    }
    return counts;
  }, [objectives]);

  const teachingDocuments = useMemo(() => filterTeachingDocuments(documents), [documents]);
  const normalizedDocSearch = docSearch.trim().toLowerCase();
  const filteredDocuments = useMemo(
    () =>
      teachingDocuments.filter(
        ({ title, group }) =>
          !normalizedDocSearch || (title + " " + group).toLowerCase().includes(normalizedDocSearch),
      ),
    [teachingDocuments, normalizedDocSearch],
  );

  const showCalcInput = calculationAvailability
    ? calculationAvailability.showCalculations
    : Boolean(showCalculations);
  const calculationNotice = calculationAvailability?.notice ?? null;

  const safeLimit = Math.max(1, limit);
  const boundedTotal = Math.max(1, Math.min(total || 1, safeLimit));
  const boundedCalculations = Math.max(0, Math.min(calculations || 0, boundedTotal));
  const previewTotal = previewNumericDraft(totalDraft, boundedTotal, 1, safeLimit);
  const previewCalculations = showCalcInput
    ? previewNumericDraft(calcDraft, boundedCalculations, 0, previewTotal)
    : 0;
  const multipleChoice = Math.max(0, previewTotal - previewCalculations);
  const totalValue = numericDraftValue(totalDraft, boundedTotal);
  const calcValue = numericDraftValue(calcDraft, boundedCalculations);

  const commitTotal = () => {
    const committed = commitNumericDraft(totalDraft, boundedTotal, 1, safeLimit);
    setTotalDraft(null);
    if (committed !== null && committed !== boundedTotal) {
      onTotalChange(committed);
    }
  };

  const applyTotalPreset = (nextTotal: number) => {
    setTotalDraft(null);
    if (nextTotal !== boundedTotal) {
      onTotalChange(nextTotal);
    }
  };

  const countPresets = QUESTION_COUNT_PRESETS.filter((preset) => preset <= safeLimit);

  const commitCalculations = () => {
    const committed = commitNumericDraft(calcDraft, boundedCalculations, 0, boundedTotal);
    setCalcDraft(null);
    if (committed !== null && committed !== boundedCalculations) {
      onCalculationsChange(committed);
    }
  };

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
  const matchingObjectiveCount = useMemo(
    () => matchingObjectiveGroups.reduce((sum, group) => sum + group.items.length, 0),
    [matchingObjectiveGroups],
  );
  const focusMatchCount =
    scope === "lectures" ? matchingTopics.length : matchingObjectiveCount;
  const trimmedFocusSearch = focusSearch.trim();
  const focusSingular =
    scope === "lectures" ? "lecture topic" : "learning objective";
  const focusPlural =
    scope === "lectures" ? "lecture topics" : "learning objectives";
  const focusFilterStatus = useFilterStatusAnnouncement({
    count: focusMatchCount,
    singular: focusSingular,
    plural: focusPlural,
    emptyMessage: `No matching ${focusPlural}${trimmedFocusSearch ? ` for “${trimmedFocusSearch}”` : ""}.`,
    filterKey: scope,
    searchQuery: focusSearch,
    enabled: scope !== "all",
  });
  const trimmedDocSearch = docSearch.trim();
  const docFilterStatus = useFilterStatusAnnouncement({
    count: filteredDocuments.length,
    singular: "teaching material",
    plural: "teaching materials",
    emptyMessage: `No matching teaching materials${trimmedDocSearch ? ` for “${trimmedDocSearch}”` : ""}.`,
    searchQuery: docSearch,
    enabled: teachingDocuments.length > 0,
  });

  const hasMatches =
    scope === "lectures" ? matchingTopics.length > 0 : matchingObjectiveGroups.length > 0;
  const searchLabel =
    scope === "lectures" ? "Search lecture topics" : "Search learning objectives";
  const hasActiveFilters = scope !== "all" || ids.length > 0 || documentIds.length > 0;
  const scopeSummary = formatMaterialScopeSummary(scope, ids, documentIds, teachingDocuments.length);

  return (
    <>
      <div className="material-scope">
        <div className="material-scope-head">
          <div className="material-scope-controls">
            <strong className="material-scope-title">Material scope</strong>
            <label className="material-scope-focus">
              <span>Focus</span>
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
            {teachingDocuments.length > 0 && (
              <span className="material-scope-hint">Selected documents narrow the active focus</span>
            )}
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              className="inline-action material-scope-clear"
              onClick={() => {
                setFocusSearch("");
                setDocSearch("");
                onClearFilters();
              }}
            >
              Clear filters
            </button>
          )}
        </div>

        <p className="material-scope-summary muted">{scopeSummary}</p>
        <FilterStatusRegion message={focusFilterStatus} />

        {(scope !== "all" || teachingDocuments.length > 0) && (
          <div className="material-scope-box">
            {scope !== "all" && (
              <fieldset className="focus-picker">
                <legend className="sr-only">
                  {scope === "lectures" ? "Lecture topics" : "Learning objectives"}
                </legend>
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
                    matchingTopics.map((topic) => {
                      const objCount = topicCounts.get(topic) ?? 0;
                      return (
                        <label key={topic} className="material-scope-topic-option">
                          <input
                            type="checkbox"
                            checked={ids.includes(topic)}
                            onChange={() => onToggleId(topic)}
                          />
                          <span className="material-scope-topic-name">{topic}</span>
                          <span className="material-scope-topic-count">
                            {objCount} {objCount === 1 ? "objective" : "objectives"}
                          </span>
                        </label>
                      );
                    })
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

            {teachingDocuments.length > 0 && (
              <details className="material-scope-docs">
                <summary>
                  <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
                  <span>
                    Filter by document
                    {documentIds.length > 0 ? ` (${documentIds.length} selected)` : ""}
                  </span>
                </summary>
                <div className="material-scope-docs-body">
                  <div className="focus-search-wrap">
                    <Search size={15} className="focus-search-icon" aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="Search teaching materials"
                      placeholder="Search teaching materials…"
                      value={docSearch}
                      onChange={(event) => setDocSearch(event.target.value)}
                    />
                  </div>
                  <FilterStatusRegion message={docFilterStatus} />
                  <div className="material-scope-doc-list">
                    {filteredDocuments.map((document) => (
                      <div key={document.id} className="material-scope-doc-row">
                        <label>
                          <input
                            type="checkbox"
                            checked={documentIds.includes(document.id)}
                            onChange={() => onToggleDocument(document.id)}
                          />
                          <span>
                            {document.title}
                            <small>{document.group}</small>
                          </span>
                        </label>
                        <button
                          type="button"
                          className="material-scope-doc-open"
                          aria-label={`Open ${document.title}`}
                          onClick={(event) =>
                            openCitation(
                              {
                                course,
                                documentId: document.id,
                                page: null,
                                label: document.title,
                              },
                              event.currentTarget,
                            )
                          }
                        >
                          Open
                        </button>
                      </div>
                    ))}
                    {!filteredDocuments.length && (
                      <div className="focus-empty">
                        <p className="muted">
                          No matching teaching materials
                          {docSearch.trim() ? ` for “${docSearch.trim()}”` : ""}.
                        </p>
                        {docSearch.trim() && (
                          <button
                            type="button"
                            className="inline-action"
                            onClick={() => setDocSearch("")}
                          >
                            Clear search
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </details>
            )}
          </div>
        )}
      </div>

      <div className="builder-config-section">
        <div className="form-pair ai-builder-grid">
          <div className="field builder-count-field">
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
                  setTotalDraft({ synced: boundedTotal, value: event.target.value });
                }}
                onBlur={commitTotal}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    flushSync(commitTotal);
                  }
                }}
              />
            </label>
            {countPresets.length > 0 && (
              <div className="builder-count-presets" role="group" aria-label="Question count presets">
                {countPresets.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="drill-count-btn"
                    aria-pressed={previewTotal === preset}
                    onClick={() => applyTotalPreset(preset)}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            )}
          </div>

          {showCalcInput && (
            <label className="field">
              Calculation questions
              <input
                type="number"
                inputMode="numeric"
                min={0}
                max={previewTotal}
                step={1}
                value={calcValue}
                onChange={(event) => {
                  setCalcDraft({ synced: boundedCalculations, value: event.target.value });
                }}
                onBlur={commitCalculations}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    flushSync(commitCalculations);
                  }
                }}
              />
            </label>
          )}

          <label className="field">
            Difficulty
            <select
              value={difficulty}
              onChange={(event) => onDifficultyChange(event.target.value as DifficultyOption)}
            >
              <option value="mixed">Mixed</option>
              <option value="foundational">Foundational</option>
              <option value="applied">Applied</option>
              <option value="challenging">Challenging</option>
            </select>
          </label>
        </div>

        <p className="builder-mix-summary muted">
          {previewCalculations > 0
            ? `${multipleChoice} multiple choice · ${previewCalculations} calculations`
            : `${multipleChoice} multiple choice`}
          {` · ${estimateBuildTime(previewTotal)}`}
        </p>
        {calculationNotice && (
          <p className="builder-calculation-note muted">{calculationNotice}</p>
        )}
      </div>
    </>
  );
}

export function ExamSettingsDisclosure({
  title,
  mode,
  minutes,
  onTitleChange,
  onModeChange,
  onMinutesChange,
}: {
  title: string;
  mode: CustomSettings["mode"];
  minutes: string;
  onTitleChange: (nextTitle: string) => void;
  onModeChange: (nextMode: CustomSettings["mode"]) => void;
  onMinutesChange: (nextMinutes: string) => void;
}) {
  const summaryText = formatExamSettingsSummary({ mode, minutes, title });

  return (
    <details className="builder-options">
      <summary>
        <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
        <span className="builder-settings-label">Exam settings</span>
        <span className="builder-settings-summary">· {summaryText}</span>
      </summary>
      <div className="form-stack">
        <label className="field">
          Exam title
          <input
            maxLength={80}
            value={title}
            placeholder="Optional"
            onChange={(event) => onTitleChange(event.target.value)}
          />
        </label>
        <div className="form-pair">
          <label className="field">
            {FEEDBACK_FIELD_LABEL}
            <select
              value={mode}
              onChange={(event) =>
                onModeChange(event.target.value === "study" ? "study" : "exam")
              }
            >
              {FEEDBACK_MODE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Timer
            <select value={minutes} onChange={(event) => onMinutesChange(event.target.value)}>
              <option value="">Untimed</option>
              {TIME_OPTIONS.map((value) => (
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
