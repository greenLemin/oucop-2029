"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, Check, ChevronDown, Search } from "lucide-react";
import {
  calculationCapacity,
  estimateExamBuild,
  matchesObjectiveSearch,
  teachingDocuments,
} from "@/lib/finals/custom-capabilities";
import type { CalculationTemplateCapability } from "@/lib/finals/custom-capabilities";
import { buildLimits, selectedObjectives } from "@/lib/finals/custom-types";
import type { CustomFocus, CustomSettings } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { ExamBlueprint } from "./ExamBlueprint";
import { Notice } from "./Shared";
import styles from "./AIExamBuilderForm.module.css";

const TIME_OPTIONS = [15, 30, 45, 60, 75, 90, 100, 120, 180, 240] as const;

export type AIExamBuilderState = {
  title: string;
  total: string;
  calculations: string;
  scope: CustomFocus["kind"];
  ids: string[];
  mode: CustomSettings["mode"];
  minutes: string;
  difficulty: NonNullable<CustomSettings["difficulty"]>;
  documentIds: string[];
  preset?: string;
};

export function initialAIExamBuilderState(): AIExamBuilderState {
  return {
    title: "",
    total: "5",
    calculations: "0",
    scope: "all",
    ids: [],
    mode: "study",
    minutes: "",
    difficulty: "mixed",
    documentIds: [],
    preset: undefined,
  };
}

export function builderStateFromSettings(
  title: string,
  settings: CustomSettings,
  customOnly?: boolean,
): AIExamBuilderState {
  return {
    title,
    total: String(settings.total),
    calculations: String(customOnly ? 0 : settings.calculations),
    scope: settings.focus.kind,
    ids: settings.focus.kind === "all" ? [] : [...settings.focus.ids],
    mode: settings.mode,
    minutes: settings.minutes ? String(settings.minutes) : "",
    difficulty: settings.difficulty ?? "mixed",
    documentIds: settings.documentIds ? [...settings.documentIds] : [],
    preset: settings.preset,
  };
}

type Props = {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  coverage?: { id: string; answered: number; correct: number }[];
  customOnly?: boolean;
  calculationTemplates?: CalculationTemplateCapability[];
  state: AIExamBuilderState;
  onChange: (next: AIExamBuilderState) => void;
  onSubmit: (payload: { title: string; settings: CustomSettings }) => void | Promise<void>;
  disabled?: boolean;
  submitting?: boolean;
  titlePlaceholder?: string;
};

export function AIExamBuilderForm({
  course,
  objectives,
  documents = [],
  coverage = [],
  customOnly,
  calculationTemplates,
  state,
  onChange,
  onSubmit,
  disabled = false,
  submitting = false,
  titlePlaceholder = "Optional",
}: Props) {
  const [focusSearch, setFocusSearch] = useState("");
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);

  const topics = useMemo(() => [...new Set(objectives.map(({ topic }) => topic))], [objectives]);
  const teaching = useMemo(() => teachingDocuments(documents), [documents]);

  const focus = useMemo<CustomFocus>(
    () => (state.scope === "all" ? { kind: "all" } : { kind: state.scope, ids: state.ids }),
    [state.scope, state.ids],
  );
  const selection = useMemo(() => selectedObjectives(objectives, focus), [objectives, focus]);
  const { questionLimit: limit } = useMemo(() => buildLimits(selection, customOnly), [selection, customOnly]);

  const totalTrimmed = state.total.trim();
  const parsedTotal = totalTrimmed === "" ? Number.NaN : Number(totalTrimmed);
  const validTotalInt = Number.isInteger(parsedTotal);

  const calcTrimmed = state.calculations.trim();
  const parsedCalculations = customOnly
    ? 0
    : calcTrimmed === ""
      ? 0
      : Number(calcTrimmed);
  const validCalcInt = Number.isInteger(parsedCalculations);

  const safeTotal = validTotalInt ? Math.max(0, parsedTotal) : 0;
  const safeCalculations = validCalcInt ? Math.max(0, parsedCalculations) : 0;
  const safeMultipleChoice = Math.max(0, safeTotal - safeCalculations);

  const capabilitiesLoaded = calculationTemplates !== undefined;
  const courseHasCalculations = !customOnly && (calculationTemplates?.length ?? 0) > 0;
  const capacity = useMemo(() => {
    if (customOnly) return 0;
    if (!calculationTemplates) return null;
    return calculationCapacity(calculationTemplates, selection, state.documentIds);
  }, [customOnly, calculationTemplates, selection, state.documentIds]);

  const matchingSourceCount = state.documentIds.length
    ? teaching.filter(({ id }) => state.documentIds.includes(id)).length
    : teaching.length;

  const totalOutOfRange = validTotalInt && (parsedTotal < 1 || parsedTotal > limit);
  const totalInvalid = !validTotalInt || parsedTotal < 1 || parsedTotal > limit;
  const calculationsExceedTotal = validTotalInt && validCalcInt && parsedCalculations > parsedTotal;
  const calculationsNegative = !validCalcInt || parsedCalculations < 0;
  const capacityExceeded =
    !customOnly && capacity !== null && validCalcInt && parsedCalculations > capacity;
  const selectionEmpty = selection.length === 0;

  const canSubmit =
    !disabled &&
    !submitting &&
    capabilitiesLoaded &&
    !selectionEmpty &&
    !totalInvalid &&
    !calculationsNegative &&
    !calculationsExceedTotal &&
    !capacityExceeded;

  const estimate = useMemo(
    () =>
      estimateExamBuild(
        validTotalInt && parsedTotal > 0 ? parsedTotal : 0,
        validCalcInt && parsedCalculations > 0 ? parsedCalculations : 0,
        selection,
        customOnly,
      ),
    [validTotalInt, parsedTotal, validCalcInt, parsedCalculations, selection, customOnly],
  );

  const normalizedSearch = focusSearch.trim().toLowerCase();
  const visibleTopics = useMemo(
    () =>
      topics.filter(
        (topic) => !normalizedSearch || topic.toLowerCase().includes(normalizedSearch),
      ),
    [topics, normalizedSearch],
  );
  const visibleObjectiveGroups = useMemo(() => {
    if (state.scope !== "objectives") return [];
    const matching = objectives.filter((objective) => matchesObjectiveSearch(objective, focusSearch));
    return topics
      .map((topic) => ({
        topic,
        items: matching.filter((objective) => objective.topic === topic),
      }))
      .filter((group) => group.items.length > 0);
  }, [state.scope, objectives, focusSearch, topics]);

  const visibleFocusIds = useMemo(
    () =>
      state.scope === "lectures"
        ? visibleTopics
        : visibleObjectiveGroups.flatMap((group) => group.items.map(({ id }) => id)),
    [state.scope, visibleTopics, visibleObjectiveGroups],
  );
  const selectedIdSet = useMemo(() => new Set(state.ids), [state.ids]);
  const allVisibleFocusSelected =
    visibleFocusIds.length > 0 && visibleFocusIds.every((id) => selectedIdSet.has(id));
  const anyVisibleFocusSelected = visibleFocusIds.some((id) => selectedIdSet.has(id));

  function updateManual(patch: Partial<AIExamBuilderState>) {
    onChange({ ...state, ...patch, preset: "custom" });
  }

  function toggleFocusId(id: string) {
    const nextIds = selectedIdSet.has(id)
      ? state.ids.filter((value) => value !== id)
      : [...state.ids, id];
    updateManual({ ids: nextIds });
  }

  function selectAllVisibleFocus() {
    if (!visibleFocusIds.length) return;
    updateManual({ ids: [...new Set([...state.ids, ...visibleFocusIds])] });
  }

  function clearVisibleFocus() {
    if (!anyVisibleFocusSelected) return;
    const visibleSet = new Set(visibleFocusIds);
    updateManual({ ids: state.ids.filter((id) => !visibleSet.has(id)) });
  }

  function handleBlueprintChange(next: CustomSettings) {
    onChange({
      ...state,
      preset: next.preset,
      difficulty: next.difficulty ?? "mixed",
      documentIds: next.documentIds ? [...next.documentIds] : [],
      total: String(next.total),
      calculations: String(customOnly ? 0 : next.calculations),
      scope: next.focus.kind,
      ids: next.focus.kind === "all" ? [] : [...next.focus.ids],
      mode: next.mode,
      minutes: next.minutes ? String(next.minutes) : "",
    });
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAttemptedSubmit(true);
    if (!canSubmit) return;
    const settings: CustomSettings = {
      difficulty: state.difficulty,
      ...(state.documentIds.length ? { documentIds: state.documentIds } : {}),
      ...(state.preset ? { preset: state.preset } : {}),
      total: parsedTotal,
      multipleChoice: parsedTotal - parsedCalculations,
      calculations: parsedCalculations,
      focus,
      mode: state.mode,
      ...(state.minutes ? { minutes: Number(state.minutes) } : {}),
    };
    setAttemptedSubmit(false);
    void onSubmit({ title: state.title.trim(), settings });
  }

  const blueprintSettings: CustomSettings = {
    difficulty: state.difficulty,
    ...(state.documentIds.length ? { documentIds: state.documentIds } : {}),
    ...(state.preset ? { preset: state.preset } : {}),
    total: safeTotal,
    multipleChoice: safeMultipleChoice,
    calculations: safeCalculations,
    focus,
    mode: state.mode,
    ...(state.minutes ? { minutes: Number(state.minutes) } : {}),
  };

  const feedbackLabel = state.mode === "study" ? "After each question" : "After submission";
  const timerLabel = state.minutes ? `${state.minutes} min` : "Untimed";

  return (
    <form className={styles.layout} onSubmit={handleSubmit} noValidate>
      <div className={styles.controls}>
        <ExamBlueprint
          course={course}
          documents={documents}
          coverage={coverage}
          objectives={objectives}
          settings={blueprintSettings}
          customOnly={customOnly}
          onChange={handleBlueprintChange}
        />

        <div className={styles.fieldRow}>
          <label className={`field ${styles.focusField}`}>
            Focus
            <select
              value={state.scope}
              onChange={(event) =>
                updateManual({
                  scope: event.target.value as CustomFocus["kind"],
                  ids: [],
                })
              }
            >
              <option value="all">All course materials</option>
              <option value="lectures">Selected lecture topics</option>
              <option value="objectives">Selected learning objectives</option>
            </select>
          </label>

          <label className={`field ${styles.countField}`}>
            Question count
            <input
              type="number"
              min={1}
              max={limit}
              step={1}
              required
              value={state.total}
              aria-invalid={
                totalOutOfRange || calculationsExceedTotal || (attemptedSubmit && !validTotalInt)
                  ? true
                  : undefined
              }
              aria-describedby={
                [
                  totalOutOfRange ? "ai-exam-total-error" : "",
                  calculationsExceedTotal ? "ai-exam-calc-error" : "",
                  attemptedSubmit && !validTotalInt ? "ai-exam-total-invalid-error" : "",
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              onChange={(event) => updateManual({ total: event.target.value })}
            />
          </label>

          {!customOnly && (courseHasCalculations || safeCalculations > 0) && (
            <label className={`field ${styles.countField}`}>
              Calculation questions
              <input
                type="number"
                min={0}
                max={Math.max(0, safeTotal)}
                step={1}
                required
                value={state.calculations}
                aria-invalid={
                  calculationsExceedTotal ||
                  capacityExceeded ||
                  (attemptedSubmit && calculationsNegative)
                    ? true
                    : undefined
                }
                aria-describedby={
                  [
                    calculationsExceedTotal ? "ai-exam-calc-error" : "",
                    capacityExceeded ? "ai-exam-calc-capacity-error" : "",
                    attemptedSubmit && calculationsNegative ? "ai-exam-calc-negative-error" : "",
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
                onChange={(event) => updateManual({ calculations: event.target.value })}
              />
            </label>
          )}
        </div>

        {state.scope !== "all" && (
          <fieldset
            className={styles.picker}
            aria-invalid={attemptedSubmit && selectionEmpty ? true : undefined}
            aria-describedby={
              [
                attemptedSubmit && selectionEmpty ? "ai-exam-focus-error" : "",
                "ai-exam-focus-hint",
              ]
                .filter(Boolean)
                .join(" ")
            }
          >
            <legend className={styles.srOnly}>
              {state.scope === "lectures" ? "Lecture topics" : "Learning objectives"}
            </legend>
            <div className={styles.pickerHeader}>
              <div className={styles.searchWrap}>
                <Search size={14} className={styles.searchIcon} aria-hidden="true" />
                <input
                  type="search"
                  className={styles.searchInput}
                  placeholder={
                    state.scope === "lectures"
                      ? "Search lecture topics"
                      : "Search learning objectives"
                  }
                  aria-label={
                    state.scope === "lectures"
                      ? "Search lecture topics"
                      : "Search learning objectives"
                  }
                  value={focusSearch}
                  onChange={(event) => setFocusSearch(event.target.value)}
                />
              </div>
              <div className={styles.pickerActions}>
                <button
                  type="button"
                  className={styles.bulkPrimary}
                  disabled={allVisibleFocusSelected || visibleFocusIds.length === 0}
                  onClick={selectAllVisibleFocus}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className={styles.bulkMuted}
                  disabled={!anyVisibleFocusSelected}
                  onClick={clearVisibleFocus}
                >
                  Clear
                </button>
              </div>
            </div>

            <div className={styles.pickerList}>
              {state.scope === "lectures" ? (
                visibleTopics.length > 0 ? (
                  visibleTopics.map((topic) => (
                    <label key={topic} className={styles.pickerOption}>
                      <input
                        type="checkbox"
                        checked={selectedIdSet.has(topic)}
                        onChange={() => toggleFocusId(topic)}
                      />
                      <span>{topic}</span>
                    </label>
                  ))
                ) : (
                  <p className={styles.emptySearch}>No matching lecture topics.</p>
                )
              ) : visibleObjectiveGroups.length > 0 ? (
                visibleObjectiveGroups.map(({ topic, items }) => (
                  <fieldset key={topic} className={styles.topicGroup}>
                    <legend className={styles.topicLegend}>{topic}</legend>
                    {items.map(({ id, title }) => (
                      <label key={id} className={styles.pickerOption}>
                        <input
                          type="checkbox"
                          checked={selectedIdSet.has(id)}
                          onChange={() => toggleFocusId(id)}
                        />
                        <span>{title}</span>
                      </label>
                    ))}
                  </fieldset>
                ))
              ) : (
                <p className={styles.emptySearch}>No matching learning objectives.</p>
              )}
            </div>

            <p id="ai-exam-focus-hint" className={styles.pickerFooter}>
              {state.ids.length
                ? `${state.ids.length} selected`
                : "Select at least one item to generate an exam."}
            </p>
          </fieldset>
        )}

        <details className={styles.settingsAccordion}>
          <summary className={styles.settingsSummary}>
            <span className={styles.settingsLabel}>Exam settings</span>
            <span className={styles.settingsMeta}>
              <span>
                {feedbackLabel} · {timerLabel}
              </span>
              <ChevronDown size={15} className={styles.settingsChevron} aria-hidden="true" />
            </span>
          </summary>
          <div className={styles.settingsBody}>
            <label className="field">
              Exam title
              <input
                maxLength={80}
                value={state.title}
                placeholder={titlePlaceholder}
                onChange={(event) => updateManual({ title: event.target.value })}
              />
            </label>
            <div className="form-pair">
              <label className="field">
                Feedback
                <select
                  value={state.mode}
                  onChange={(event) =>
                    updateManual({
                      mode: event.target.value === "study" ? "study" : "exam",
                    })
                  }
                >
                  <option value="study">After each question</option>
                  <option value="exam">After submission</option>
                </select>
              </label>
              <label className="field">
                Timer
                <select
                  value={state.minutes}
                  onChange={(event) => updateManual({ minutes: event.target.value })}
                >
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
      </div>

      <aside className={styles.summary} aria-label="Pre-flight summary">
        <h3 className={styles.summaryHeading}>Pre-flight summary</h3>
        <dl className={styles.summaryList}>
          <div className={styles.summaryRow}>
            <dt>Matching sources</dt>
            <dd>
              {matchingSourceCount} teaching {matchingSourceCount === 1 ? "document" : "documents"}
            </dd>
          </div>
          <div className={styles.summaryRow}>
            <dt>Selected objectives</dt>
            <dd>
              {selection.length} {selection.length === 1 ? "objective" : "objectives"}
            </dd>
          </div>
          <div className={styles.summaryRow}>
            <dt>Calculation capacity</dt>
            <dd
              className={
                capacityExceeded
                  ? styles.capacityError
                  : capacity !== null && capacity > 0
                    ? styles.capacityGood
                    : styles.capacityMuted
              }
            >
              {customOnly ? (
                "Multiple choice only"
              ) : capacity === null ? (
                "Checking…"
              ) : capacityExceeded ? (
                <>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>
                    {parsedCalculations} requested · {capacity.toLocaleString()} max
                  </span>
                </>
              ) : capacity === 0 ? (
                "0 variants available"
              ) : safeCalculations > 0 ? (
                <>
                  <Check size={14} aria-hidden="true" />
                  <span>
                    {safeCalculations} of {capacity.toLocaleString()} variants ready
                  </span>
                </>
              ) : (
                <>
                  <Check size={14} aria-hidden="true" />
                  <span>{capacity.toLocaleString()} variants ready</span>
                </>
              )}
            </dd>
          </div>
          <div className={styles.summaryRow}>
            <dt>Estimated build</dt>
            <dd>{estimate.label}</dd>
          </div>
          <div className={`${styles.summaryRow} ${styles.summaryRowDivider}`}>
            <dt>Feedback mode</dt>
            <dd>{feedbackLabel}</dd>
          </div>
        </dl>

        {capacityExceeded && (
          <Notice id="ai-exam-calc-capacity-error" error>
            {capacity === 0
              ? "No supported calculation formulas are available for the selected focus and documents. Set calculation questions to 0 or broaden your selection."
              : `This focus and document selection supports at most ${capacity} calculation ${capacity === 1 ? "question" : "questions"}. Reduce calculation questions to ${capacity} or fewer.`}
          </Notice>
        )}
        {totalOutOfRange && (
          <Notice id="ai-exam-total-error" error>
            Choose between 1 and {limit} questions for this focus.
          </Notice>
        )}
        {calculationsExceedTotal && (
          <Notice id="ai-exam-calc-error" error>Calculation questions cannot exceed the total question count.</Notice>
        )}
        {attemptedSubmit && selectionEmpty && (
          <Notice id="ai-exam-focus-error" error>Choose at least one lecture or objective.</Notice>
        )}
        {attemptedSubmit && !validTotalInt && (
          <Notice id="ai-exam-total-invalid-error" error>Enter a valid whole number of questions.</Notice>
        )}
        {attemptedSubmit && calculationsNegative && (
          <Notice id="ai-exam-calc-negative-error" error>Enter 0 or more calculation questions.</Notice>
        )}

        <button
          className={`button primary ${styles.submitButton}`}
          type="submit"
          disabled={!canSubmit}
        >
          {submitting ? "Starting…" : "Generate exam"}
        </button>
      </aside>
    </form>
  );
}
