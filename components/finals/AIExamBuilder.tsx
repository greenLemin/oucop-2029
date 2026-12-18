"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, Clock, LoaderCircle, Pause, Pencil, Play, RotateCcw, Sparkles } from "lucide-react";
import { buildLimits, providerRetryDeadline, selectedObjectives } from "@/lib/finals/custom-types";
import type { CustomFocus, CustomSettings, ProviderProgress } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { ConfirmDialog, RenameDialog } from "./ConfirmDialog";
import { ExamBlueprint } from "./ExamBlueprint";
import { Notice } from "./Shared";

export type AIExamRow = {
  id: string;
  title: string;
  status: "building" | "paused" | "ready" | "starting" | "error";
  settings?: CustomSettings;
  stage?: "drafting" | "verifying" | "ready";
  readyCount: number;
  multipleChoiceReady: number;
  calculationsReady: number;
  issue: string | null;
  pause?: { kind: string; retryAt?: number };
  providerProgress?: ProviderProgress;
  updatedAt: number;
  openAttemptId: string | null;
  latestSubmittedAttemptId: string | null;
  hasAttempts: boolean;
  canStart: boolean;
  canShorten: boolean;
  canReplace: boolean;
  canRetryStart?: boolean;
  lastError?: string;
};

export type AIExamAdapter = {
  rows: AIExamRow[];
  loading: boolean;
  availabilityChecked: boolean;
  generationReady: boolean;
  generationMode?: "grounded" | "hybrid";
  generationIssue?: string;
  calculationObjectives: string[];
  storageLabel: string;
  storageTarget: string;
  introText: string;
  activeId?: string;
  recentId?: string;
  busyId?: string;
  pausingId?: string;
  startingId?: string;
  error: string;
  hasMore?: boolean;
  attemptHref: (attemptId: string) => string;
  onRetryAvailability?: () => void;
  onCreate: (input: { title: string; settings: CustomSettings }) => Promise<boolean>;
  onStart: (row: AIExamRow) => Promise<void>;
  onPause: (row: AIExamRow) => Promise<void>;
  onResume: (row: AIExamRow) => Promise<void>;
  onRetryStart?: (row: AIExamRow) => Promise<void>;
  onShorten: (row: AIExamRow) => Promise<void>;
  onReplace: (row: AIExamRow, number: number) => Promise<void>;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (row: AIExamRow) => Promise<void>;
  onLoadMore?: () => Promise<void>;
};

const defaultCounts = [5, 10, 15, 20, 25, 30, 40, 50, 60, 72, 80, 90, 100];
const timeOptions = [15, 30, 45, 60, 75, 90, 100, 120, 180, 240];
const resumeTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
});

const stageLabel: Record<string, string> = {
  "course-proposal": "Drafting questions from course slides",
  "knowledge-proposal": "Drafting general knowledge questions",
  "course-verification": "Checking questions against course evidence",
  "knowledge-verification": "Verifying answers",
};

function friendlyProgress(progress?: ProviderProgress) {
  if (!progress || progress.attempts <= 0) return "";
  const stage = stageLabel[progress.stage] ?? "Writing questions";
  return stage + " (retrying automatically)…";
}

function pausedLabel(pause?: { kind: string }) {
  if (pause?.kind === "user") return "Paused";
  if (pause?.kind === "focus-changed") return "Needs a new focus";
  if (pause?.kind === "evidence") return "Verification paused";
  if (pause?.kind === "provider-configuration" || pause?.kind === "provider-policy") return "Needs attention";
  return "Waiting to retry";
}

function scopeLabel(focus: CustomFocus) {
  if (focus.kind === "all") return "All materials";
  const label = focus.kind === "lectures" ? "lecture" : "objective";
  return focus.ids.length + " " + label + (focus.ids.length === 1 ? "" : "s");
}

export function AIExamBuilder({
  course,
  objectives,
  documents = [],
  coverage = [],
  customOnly,
  onPremade,
  adapter,
}: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  coverage?: { id: string; answered: number; correct: number }[];
  customOnly?: boolean;
  onPremade?: () => void;
  adapter: AIExamAdapter;
}) {
  const [title, setTitle] = useState("");
  const [total, setTotal] = useState(5);
  const [calculations, setCalculations] = useState(0);
  const [scope, setScope] = useState<CustomFocus["kind"]>("all");
  const [focusIds, setFocusIds] = useState<string[]>([]);
  const [mode, setMode] = useState<CustomSettings["mode"]>("study");
  const [minutes, setMinutes] = useState("");
  const [extras, setExtras] = useState<Pick<CustomSettings, "difficulty" | "documentIds" | "preset">>({});
  const [focusSearch, setFocusSearch] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [deleting, setDeleting] = useState<AIExamRow>();
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const [now, setNow] = useState(Date.now);
  const formTitleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((item) => item.id === id)) {
        setScope("objectives");
        setFocusIds([id]);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);

  useEffect(() => {
    const next = Math.min(
      ...adapter.rows.flatMap(({ pause }) => {
        const retryAt = providerRetryDeadline(pause);
        return retryAt !== undefined && retryAt > now ? [retryAt] : [];
      }),
    );
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(250, Math.min(next - Date.now(), 2_147_000_000)),
    );
    return () => window.clearTimeout(timer);
  }, [adapter.rows, now]);

  const topics = useMemo(() => [...new Set(objectives.map(({ topic }) => topic))], [objectives]);
  const focus = useMemo<CustomFocus>(
    () => (scope === "all" ? { kind: "all" } : { kind: scope, ids: focusIds }),
    [scope, focusIds],
  );
  const selection = useMemo(() => selectedObjectives(objectives, focus), [objectives, focus]);
  const { questionLimit } = buildLimits(selection, customOnly);
  const boundedTotal = Math.max(1, Math.min(total, questionLimit));
  const canCalculate =
    !customOnly && selection.some(({ id }) => adapter.calculationObjectives.includes(id));
  const effectiveCalculations = canCalculate ? Math.min(Math.max(0, calculations), boundedTotal) : 0;
  const multipleChoice = boundedTotal - effectiveCalculations;
  const countChoices = [
    ...new Set([boundedTotal, 1, ...defaultCounts.filter((count) => count <= questionLimit), questionLimit]),
  ].sort((a, b) => a - b);
  const selectionValid = selection.length > 0 && (scope === "all" || focusIds.length > 0);

  const running = adapter.rows.find(({ id }) => id === adapter.activeId);
  const ready =
    adapter.recentId && adapter.rows.find(({ id, status }) => id === adapter.recentId && status === "ready");
  const busy = Boolean(adapter.busyId);
  const active = Boolean(adapter.activeId);

  function toggleFocus(id: string) {
    setFocusIds((before) => (before.includes(id) ? before.filter((value) => value !== id) : [...before, id]));
  }

  async function submitCreate() {
    setInvalid(true);
    if (busy || active || !adapter.availabilityChecked || !adapter.generationReady || !selectionValid) return;
    const settings: CustomSettings = {
      ...extras,
      total: boundedTotal,
      multipleChoice,
      calculations: effectiveCalculations,
      focus,
      mode,
      ...(minutes ? { minutes: Number(minutes) } : {}),
    };
    const created = await adapter.onCreate({ title: title.trim(), settings });
    if (created) {
      setTitle("");
      setInvalid(false);
    }
  }

  function prepareCopy(row: AIExamRow) {
    const settings = row.settings;
    if (!settings) return;
    setExtras({
      difficulty: settings.difficulty,
      documentIds: settings.documentIds,
      preset: settings.preset,
    });
    setTitle(row.title.slice(0, 70) + " · new");
    setTotal(settings.total);
    setCalculations(customOnly ? 0 : settings.calculations);
    setScope(settings.focus.kind);
    setFocusIds(settings.focus.kind === "all" ? [] : settings.focus.ids);
    setMode(settings.mode);
    setMinutes(settings.minutes ? String(settings.minutes) : "");
    setInvalid(false);

    const heading = formTitleRef.current;
    if (heading) {
      const allowSmooth =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
      if (allowSmooth) {
        heading.focus({ preventScroll: true });
        heading.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        heading.focus();
      }
    }
  }

  return (
    <>
      <section className="panel ai-builder-panel" aria-labelledby="ai-builder-title">
        <div className="panel-heading">
          <Sparkles size={20} aria-hidden="true" />
          <h2 id="ai-builder-title" tabIndex={-1} ref={formTitleRef}>
            Build an AI practice exam
          </h2>
        </div>
        <p>{adapter.introText}</p>
        {!adapter.availabilityChecked && !adapter.error && (
          <p className="muted" role="status" style={{ marginTop: ".5rem" }}>
            Checking AI availability…
          </p>
        )}
        {adapter.generationReady && adapter.generationMode === "hybrid" && (
          <Notice>
            Some course materials are unavailable. New exams use verified course sources only and may pause if evidence
            is missing. You can continue saved work.
          </Notice>
        )}
        {adapter.availabilityChecked && !adapter.generationReady && (
          <Notice>
            {adapter.generationIssue || "AI exam generation is temporarily unavailable."} Saved exams remain ready
            below.{" "}
            {adapter.onRetryAvailability && (
              <button type="button" className="inline-action" onClick={adapter.onRetryAvailability}>
                Try again
              </button>
            )}
            {adapter.onRetryAvailability && onPremade && " · "}
            {onPremade && (
              <button type="button" className="inline-action" onClick={onPremade}>
                Open premade exams
              </button>
            )}
          </Notice>
        )}
        {(!adapter.availabilityChecked || adapter.generationReady) && (
          <form
            className="form-stack ai-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCreate();
            }}
          >
            <ExamBlueprint
              course={course}
              documents={documents}
              coverage={coverage}
              objectives={objectives}
              total={boundedTotal}
              calculations={effectiveCalculations}
              settings={{
                ...extras,
                total: boundedTotal,
                multipleChoice,
                calculations: effectiveCalculations,
                focus,
                mode,
                ...(minutes ? { minutes: Number(minutes) } : {}),
              }}
              onChange={(next) => {
                setExtras({
                  preset: next.preset,
                  difficulty: next.difficulty,
                  documentIds: next.documentIds,
                });
                setTotal(next.total);
                setCalculations(customOnly ? 0 : next.calculations);
                setScope(next.focus.kind);
                setFocusIds(next.focus.kind === "all" ? [] : next.focus.ids);
                setMode(next.mode);
                setMinutes(next.minutes ? String(next.minutes) : "");
              }}
            />
            <div className="form-pair">
              <label className="field">
                Focus
                <select
                  value={scope}
                  onChange={(event) => {
                    setScope(event.target.value as CustomFocus["kind"]);
                    setFocusIds([]);
                  }}
                >
                  <option value="all">All materials</option>
                  <option value="lectures">Selected lecture topics</option>
                  <option value="objectives">Selected learning objectives</option>
                </select>
              </label>
              <label className="field">
                Question count
                <select
                  value={boundedTotal}
                  onChange={(event) => {
                    const value = Number(event.target.value);
                    setTotal(value);
                    setCalculations((before) => Math.min(before, value));
                  }}
                >
                  {countChoices.map((count) => (
                    <option key={count} value={count}>
                      {count} {count === 1 ? "question" : "questions"}
                    </option>
                  ))}
                </select>
              </label>
              {canCalculate && (
                <label className="field">
                  Calculation questions
                  <select
                    value={effectiveCalculations}
                    onChange={(event) => setCalculations(Number(event.target.value))}
                  >
                    {Array.from({ length: boundedTotal + 1 }, (_, value) => value).map((count) => (
                      <option key={count} value={count}>
                        {count}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {scope !== "all" && (
              <fieldset className="focus-picker">
                <legend>{scope === "lectures" ? "Lecture topics" : "Learning objectives"}</legend>
                <input
                  placeholder="Search lectures or objectives"
                  aria-label="Search lectures or objectives"
                  value={focusSearch}
                  onChange={(event) => setFocusSearch(event.target.value)}
                />
                <div className="custom-options">
                  {topics
                    .filter((topic) =>
                      scope === "lectures"
                        ? topic.toLowerCase().includes(focusSearch.toLowerCase())
                        : objectives.some(
                            (objective) =>
                              objective.topic === topic &&
                              (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase()),
                          ),
                    )
                    .map((topic) =>
                      scope === "lectures" ? (
                        <label key={topic}>
                          <input
                            type="checkbox"
                            checked={focusIds.includes(topic)}
                            onChange={() => toggleFocus(topic)}
                          />
                          {topic}
                        </label>
                      ) : (
                        <fieldset key={topic}>
                          <legend>{topic}</legend>
                          {objectives
                            .filter(
                              (objective) =>
                                objective.topic === topic &&
                                (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase()),
                            )
                            .map(({ id, title: label }) => (
                              <label key={id}>
                                <input
                                  type="checkbox"
                                  checked={focusIds.includes(id)}
                                  onChange={() => toggleFocus(id)}
                                />
                                <span>{label}</span>
                              </label>
                            ))}
                        </fieldset>
                      ),
                    )}
                </div>
                <p className="muted">
                  {focusIds.length ? `${focusIds.length} selected` : "Select at least one item to generate an exam."}
                </p>
              </fieldset>
            )}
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
                    placeholder="Optional"
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </label>
                <div className="form-pair">
                  <label className="field">
                    Feedback
                    <select
                      value={mode}
                      onChange={(event) => setMode(event.target.value === "study" ? "study" : "exam")}
                    >
                      <option value="exam">After submission</option>
                      <option value="study">After each question</option>
                    </select>
                  </label>
                  <label className="field">
                    Timer
                    <select value={minutes} onChange={(event) => setMinutes(event.target.value)}>
                      <option value="">Untimed</option>
                      {timeOptions.map((value) => (
                        <option value={value} key={value}>
                          {value} minutes
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            </details>
            {invalid && !selectionValid && <Notice error>Choose at least one lecture or objective.</Notice>}
            <div className="custom-actions">
              <button
                className="button primary"
                type="submit"
                disabled={busy || active || !adapter.availabilityChecked || !adapter.generationReady || !selectionValid}
              >
                {adapter.busyId === "create" ? "Starting…" : "Generate exam"}
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="ledger-section" style={{ marginTop: ".35rem" }} aria-labelledby="saved-exams-title">
        <div className="ledger-heading">
          <div className="ledger-heading-title">
            <h2 id="saved-exams-title">AI exams &amp; drafts</h2>
            {adapter.rows.length > 0 && <span className="meta-pill">{adapter.rows.length}</span>}
          </div>
          <span className="count">{adapter.storageLabel}</span>
        </div>
        <div role="status" aria-live="polite">
          {running && running.settings ? (
            <p className="ai-progress">
              <LoaderCircle size={15} aria-hidden="true" />
              {running.readyCount} of {running.settings.total} questions ready ·{" "}
              {running.status === "paused" ? "Retrying shortly…" : "Building your exam…"}
            </p>
          ) : ready ? (
            <p className="ai-progress" style={{ color: "var(--good)" }}>
              <CheckCircle2 size={15} aria-hidden="true" />
              {ready.title} is ready to start.
            </p>
          ) : null}
        </div>
        {adapter.error && <Notice error>{adapter.error}</Notice>}
        {adapter.loading &&
          (adapter.error && adapter.onRetryAvailability ? (
            <button className="button secondary small" type="button" onClick={adapter.onRetryAvailability}>
              Retry
            </button>
          ) : (
            <p className="muted ledger-empty">Loading saved exams…</p>
          ))}
        {!adapter.loading && adapter.rows.length === 0 && (
          <p className="muted ledger-empty">Your drafts and generated exams will appear here.</p>
        )}
        {!adapter.loading && adapter.rows.length > 0 && (
          <ul className="content-list">
            {adapter.rows.map((row) => {
              const retryAt = providerRetryDeadline(row.pause);
              const waiting = retryAt !== undefined && retryAt > now;
              const target = row.settings?.total ?? 0;
              const pct = Math.min(100, Math.round((row.readyCount / Math.max(1, target)) * 100));
              const isRowActive = adapter.activeId === row.id;
              const isRowPausing = adapter.pausingId === row.id;
              const isRowStarting = adapter.startingId === row.id;
              return (
                <li className="saved-exam" key={row.id}>
                  <div className="custom-heading">
                    <div>
                      <strong>{row.title}</strong>
                      {row.settings ? (
                        <p className="muted">
                          {row.settings.total} questions · {row.settings.multipleChoice} multiple choice
                          {row.settings.calculations ? " · " + row.settings.calculations + " calculations" : ""} ·{" "}
                          {scopeLabel(row.settings.focus)}
                        </p>
                      ) : (
                        <p className="muted">Saved draft · {row.lastError || row.status}</p>
                      )}
                    </div>
                    {row.status !== "ready" ? (
                      <span className="status-tag missed">
                        <Clock size={12} aria-hidden="true" />
                        {isRowActive
                          ? pausedLabel(row.pause) === "Waiting to retry"
                            ? "Building"
                            : pausedLabel(row.pause)
                          : row.status === "paused"
                            ? pausedLabel(row.pause)
                            : "Draft"}
                      </span>
                    ) : (
                      <span className="status-tag correct">
                        <CheckCircle2 size={12} aria-hidden="true" />
                        Ready
                      </span>
                    )}
                  </div>
                  {row.status !== "ready" && target > 0 && (
                    <div className="build-progress">
                      <div
                        className="progress-track"
                        role="progressbar"
                        aria-label={row.title + " ready questions"}
                        aria-valuenow={row.readyCount}
                        aria-valuemin={0}
                        aria-valuemax={target}
                      >
                        <div className="progress-fill info" style={{ width: `${pct}%` }} />
                      </div>
                      <span>
                        {row.readyCount}/{target} ready
                      </span>
                    </div>
                  )}
                  {row.stage && (
                    <p className="muted">
                      {row.stage === "verifying"
                        ? "Verifying questions"
                        : row.stage === "drafting"
                          ? "Drafting questions"
                          : "Ready"}
                    </p>
                  )}
                  {row.issue && (
                    <p className="muted">
                      {isRowActive && row.status === "paused"
                        ? "Paused briefly — your questions are saved and will resume automatically."
                        : row.issue}
                    </p>
                  )}
                  {row.status === "building" &&
                    row.providerProgress &&
                    friendlyProgress(row.providerProgress) && (
                      <p className="muted">{friendlyProgress(row.providerProgress)}</p>
                    )}
                  {waiting && (
                    <p className="muted">
                      {isRowActive ? "Retrying automatically around " : "Retry available around "}
                      <time dateTime={new Date(retryAt).toISOString()}>{resumeTime.format(retryAt)}</time>.
                    </p>
                  )}
                  {row.canReplace && target > 0 && (
                    <details>
                      <summary>Replace a question in a new copy</summary>
                      <label>
                        Question number{" "}
                        <select id={`replace-${row.id}`} defaultValue="1">
                          {Array.from({ length: target }, (_, index) => (
                            <option key={index + 1} value={index + 1}>
                              {index + 1}
                            </option>
                          ))}
                        </select>
                      </label>{" "}
                      <button
                        type="button"
                        disabled={busy || active}
                        onClick={() => {
                          const select = document.querySelector(`[id="replace-${row.id}"]`) as HTMLSelectElement | null;
                          void adapter.onReplace(row, Number(select?.value ?? "1"));
                        }}
                      >
                        Create replacement copy
                      </button>
                    </details>
                  )}
                  <div className="custom-actions">
                    {row.canShorten && (
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={busy || active}
                        onClick={() => void adapter.onShorten(row)}
                      >
                        Keep {row.readyCount} generated {row.readyCount === 1 ? "question" : "questions"}
                      </button>
                    )}
                    {row.latestSubmittedAttemptId && (
                      <a
                        className="button secondary small"
                        href={adapter.attemptHref(row.latestSubmittedAttemptId)}
                      >
                        View result
                      </a>
                    )}
                    {row.canStart ? (
                      <>
                        {row.openAttemptId && (
                          <a className="button primary small" href={adapter.attemptHref(row.openAttemptId)}>
                            Resume
                          </a>
                        )}
                        <button
                          className={"button small " + (row.openAttemptId ? "secondary" : "primary")}
                          type="button"
                          disabled={busy || Boolean(adapter.startingId)}
                          onClick={() => void adapter.onStart(row)}
                        >
                          <Play size={14} aria-hidden="true" />
                          {isRowStarting ? "Opening…" : row.hasAttempts ? "Retake" : "Start"}
                        </button>
                        {adapter.generationReady && (
                          <button
                            className="button ghost small"
                            type="button"
                            onClick={() => prepareCopy(row)}
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                            Fresh version
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        {row.canRetryStart && adapter.onRetryStart ? (
                          <button
                            className="button secondary small"
                            type="button"
                            disabled={busy || active || !adapter.generationReady}
                            onClick={() => void adapter.onRetryStart?.(row)}
                          >
                            {adapter.busyId === row.id ? "Starting…" : "Retry start"}
                          </button>
                        ) : isRowActive ? (
                          <button
                            className="button secondary small"
                            type="button"
                            disabled={busy || isRowPausing}
                            onClick={() => void adapter.onPause(row)}
                          >
                            <Pause size={14} aria-hidden="true" />
                            {isRowPausing ? "Pausing…" : "Pause"}
                          </button>
                        ) : (
                          <button
                            className="button primary small"
                            type="button"
                            disabled={busy || active || waiting || !adapter.generationReady}
                            onClick={() => void adapter.onResume(row)}
                          >
                            <Play size={14} aria-hidden="true" />
                            {waiting ? "Waiting…" : "Resume build"}
                          </button>
                        )}
                        {adapter.generationReady && row.settings && (
                          <button
                            className="button ghost small"
                            type="button"
                            onClick={() => prepareCopy(row)}
                          >
                            Copy settings
                          </button>
                        )}
                      </>
                    )}
                    <button
                      className="button ghost small"
                      type="button"
                      aria-label={`Rename ${row.title}`}
                      disabled={busy || Boolean(adapter.startingId)}
                      onClick={() => setRename({ id: row.id, title: row.title })}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      Rename
                    </button>
                    <button
                      type="button"
                      className="button ghost small"
                      disabled={busy || Boolean(adapter.startingId) || isRowActive}
                      aria-label={`Delete ${row.title}`}
                      onClick={() => setDeleting(row)}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {adapter.hasMore && adapter.onLoadMore && (
          <button
            type="button"
            className="button secondary small"
            style={{ marginTop: ".75rem" }}
            disabled={busy}
            onClick={() => void adapter.onLoadMore?.()}
          >
            Load more exams
          </button>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(deleting)}
        title={deleting?.status === "ready" ? "Delete AI exam?" : "Delete draft?"}
        message={
          deleting
            ? `Remove “${deleting.title}” from ${adapter.storageTarget}? This cannot be undone. Existing attempts and results will stay available.`
            : ""
        }
        confirmLabel="Delete"
        onClose={() => setDeleting(undefined)}
        onConfirm={async () => {
          if (!deleting) return;
          await adapter.onDelete(deleting);
        }}
      />
      <RenameDialog
        open={Boolean(rename)}
        title="Rename AI exam"
        label="Exam title"
        initialValue={rename?.title ?? ""}
        onClose={() => setRename(undefined)}
        onSave={async (nextTitle) => {
          if (!rename) return;
          await adapter.onRename(rename.id, nextTitle);
        }}
      />
    </>
  );
}
