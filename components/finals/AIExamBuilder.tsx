"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Clock, Eye, LoaderCircle, Pause, Pencil, Play, RotateCcw, Sparkles } from "lucide-react";
import type { CalculationTemplateCapability } from "@/lib/finals/custom-capabilities";
import { providerRetryDeadline } from "@/lib/finals/custom-types";
import type { BuildStage, CustomSettings, ProviderProgress, ReadingProgress } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import {
  AIExamBuilderForm,
  builderStateFromSettings,
  initialAIExamBuilderState,
  type AIExamBuilderState,
} from "./AIExamBuilderForm";
import { ConfirmDialog, RenameDialog } from "./ConfirmDialog";
import { ExamBuildProgress, buildBannerActivity, type BuildProgressData } from "./ExamBuildProgress";
import { Notice } from "./Shared";

export type AIExamRow = {
  id: string;
  title: string;
  status: "building" | "paused" | "ready" | "starting" | "error";
  settings?: CustomSettings;
  stage?: BuildStage;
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
  readingProgress?: ReadingProgress;
  pendingCount?: number;
  activeLabel?: string;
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

function toProgressData(row: AIExamRow): BuildProgressData {
  return {
    title: row.title,
    status: row.status === "starting" || row.status === "error" ? "building" : row.status,
    stage: row.stage,
    readingProgress: row.readingProgress,
    pendingCount: row.pendingCount,
    activeLabel: row.activeLabel,
    readyCount: row.readyCount,
    multipleChoiceReady: row.multipleChoiceReady,
    calculationsReady: row.calculationsReady,
    settings: row.settings ?? { total: row.readyCount || 1, multipleChoice: row.readyCount || 1, calculations: 0 },
    providerProgress: row.providerProgress,
  };
}

function scopeLabel(focus: import("@/lib/finals/custom-types").CustomFocus) {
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
  calculationTemplates,
  onInspect,
}: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  coverage?: { id: string; answered: number; correct: number }[];
  customOnly?: boolean;
  onPremade?: () => void;
  adapter: AIExamAdapter;
  calculationTemplates?: CalculationTemplateCapability[];
  onInspect?: (row: AIExamRow) => void;
}) {
  const [builder, setBuilder] = useState<AIExamBuilderState>(initialAIExamBuilderState);
  const [deleting, setDeleting] = useState<AIExamRow>();
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const [now, setNow] = useState(Date.now);
  const formTitleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((item) => item.id === id)) {
        setBuilder((current) => ({ ...current, scope: "objectives", ids: [id] }));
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

  const running = adapter.rows.find(({ id }) => id === adapter.activeId);
  const ready =
    adapter.recentId && adapter.rows.find(({ id, status }) => id === adapter.recentId && status === "ready");
  const busy = Boolean(adapter.busyId);
  const active = Boolean(adapter.activeId);

  function prepareCopy(row: AIExamRow) {
    const settings = row.settings;
    if (!settings) return;
    setBuilder(builderStateFromSettings(row.title.slice(0, 70) + " · new", settings, customOnly));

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
          <AIExamBuilderForm
            course={course}
            objectives={objectives}
            documents={documents}
            coverage={coverage}
            customOnly={customOnly}
            calculationTemplates={calculationTemplates}
            state={builder}
            onChange={setBuilder}
            onSubmit={async ({ title, settings }) => {
              const created = await adapter.onCreate({ title: title.trim(), settings });
              if (created) setBuilder(initialAIExamBuilderState());
            }}
            disabled={busy || active || !adapter.availabilityChecked || !adapter.generationReady || adapter.loading}
            submitting={adapter.busyId === "create"}
            titlePlaceholder="Optional"
          />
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
              <LoaderCircle
                size={15}
                className={running.status === "building" ? "ai-spinner" : "ai-spinner is-paused"}
                aria-hidden="true"
              />
              <span>
                {running.readyCount} of {running.settings.total} questions ready ·{" "}
                {buildBannerActivity(toProgressData(running), true)}
              </span>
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
                  {row.status !== "ready" && row.settings && (
                    <ExamBuildProgress build={toProgressData(row)} running={isRowActive} />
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
                        {onInspect && (
                          <button className="button secondary" type="button" onClick={() => onInspect(row)}>
                            <Eye size={14} aria-hidden="true" />
                            Inspect questions
                          </button>
                        )}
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
