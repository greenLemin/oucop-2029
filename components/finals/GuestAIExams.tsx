"use client";

import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronDown, Clock, LoaderCircle, Pause, Play, RotateCcw, Sparkles, Trash2 } from "lucide-react";
import type { DocumentSummary, Objective, Question } from "@/lib/finals/types";
import type { CustomFocus, CustomSettings, ProviderProgress, QuestionPreview } from "@/lib/finals/custom-types";
import { buildLimits, providerRetryDeadline, selectedObjectives } from "@/lib/finals/custom-types";
import type { GuestAIRecord } from "@/lib/finals/guest-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";
import { ExamBlueprint } from "./ExamBlueprint";
import { decodeGuestArtifact, useGuestBuild, type GuestBuildSummary } from "./CourseBuildContext";

const defaultCounts = [5, 10, 15, 20, 25, 30, 40, 50, 60, 72, 80, 90, 100];

function pct(value: number, total: number) { return total ? Math.min(100, Math.round(value / total * 100)) : 0; }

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

function scopeLabel(focus: CustomFocus) {
  if (focus.kind === "all") return "All materials";
  const label = focus.kind === "lectures" ? "lecture" : "objective";
  return focus.ids.length + " " + label + (focus.ids.length === 1 ? "" : "s");
}

function blueprintSummary(settings: CustomSettings) {
  const parts = [
    `${settings.total} ${settings.total === 1 ? "question" : "questions"}`,
    `${settings.multipleChoice} multiple choice`,
  ];
  if (settings.calculations) {
    parts.push(`${settings.calculations} ${settings.calculations === 1 ? "calculation" : "calculations"}`);
  }
  parts.push(scopeLabel(settings.focus));
  parts.push(settings.minutes ? `${settings.minutes} min` : "Untimed");
  return parts.join(" · ");
}

function truncateStem(stem: string, maxLength = 120): string {
  const compact = stem.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return compact.slice(0, maxLength - 1).trimEnd() + "…";
}

function artifactQuestionPreviews(artifact?: string): QuestionPreview[] {
  if (!artifact) return [];
  try {
    const decoded = decodeGuestArtifact(artifact);
    return decoded.questions.map((item, index) => ({
      number: item.number ?? index + 1,
      stem: truncateStem(item.stem),
    }));
  } catch {
    return [];
  }
}

export function GuestAIExams({ course, objectives, documents = [], coverage = [], customOnly, onLaunch, onPremade }: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  coverage?: { id: string; answered: number; correct: number }[];
  customOnly?: boolean;
  onLaunch: (title: string, questions: Question[], settings: CustomSettings, guestAIId: string) => Promise<void>;
  onPremade?: () => void;
}) {
  const {
    rows, availability, activeId, current, recent, recentBuild, pausingId, busy, error, setError, clock,
    createBuild, resume, pauseBuild, retryStart, copyAction, remove, retryAvailability,
  } = useGuestBuild();

  const [title, setTitle] = useState("");
  const [extras, setExtras] = useState<Pick<CustomSettings, "difficulty" | "documentIds" | "preset">>({});
  const [focusSearch, setFocusSearch] = useState("");
  const [total, setTotal] = useState(5);
  const [calculations, setCalculations] = useState(0);
  const [scope, setScope] = useState<CustomFocus["kind"]>("all");
  const [focusIds, setFocusIds] = useState<string[]>([]);
  const [mode, setMode] = useState<CustomSettings["mode"]>("exam");
  const [minutes, setMinutes] = useState("");
  const [launchingId, setLaunchingId] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<GuestAIRecord | null>(null);
  const [replaceChoice, setReplaceChoice] = useState<Record<string, number>>({});

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((item) => item.id === id)) { setScope("objectives"); setFocusIds([id]); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);

  const recentRetryAt = providerRetryDeadline(recentBuild?.pause);
  const focus = useMemo<CustomFocus>(() => scope === "all" ? { kind: "all" } : { kind: scope, ids: focusIds }, [scope, focusIds]);
  const selected = useMemo(() => selectedObjectives(objectives, focus), [objectives, focus]);
  const { questionLimit } = buildLimits(selected, customOnly);
  const topics = useMemo(() => [...new Set(objectives.map(({ topic }) => topic))], [objectives]);
  const selectionValid = selected.length > 0 && (scope === "all" || focusIds.length > 0);
  const calculationObjectives = availability?.calculationObjectives ?? [];
  const canCalculate = !customOnly && selected.some(({ id }) => calculationObjectives.includes(id));
  const countChoices = [...new Set([total, 1, ...defaultCounts.filter((count) => count <= questionLimit), questionLimit])].sort((a, b) => a - b);
  const boundedTotal = Math.min(total, questionLimit);
  const effectiveCalculations = canCalculate ? Math.min(calculations, boundedTotal) : 0;

  const previewsById = useMemo(() => {
    const map = new Map<string, QuestionPreview[]>();
    for (const row of rows) {
      if (row.artifact) {
        const list = artifactQuestionPreviews(row.artifact);
        if (list.length) map.set(row.id, list);
      }
    }
    return map;
  }, [rows]);

  function toggleFocus(id: string) {
    setFocusIds((before) => before.includes(id) ? before.filter((value) => value !== id) : [...before, id]);
  }

  const create = async () => {
    if (busy || activeId || availability?.available !== true || !selectionValid) return;
    const settings: CustomSettings = {
      ...extras,
      total: boundedTotal,
      multipleChoice: boundedTotal - effectiveCalculations,
      calculations: effectiveCalculations,
      focus,
      mode,
      ...(minutes ? { minutes: Number(minutes) } : {}),
    };
    const cleanTitle = title.trim() || "AI practice exam · " + new Date().toLocaleDateString();
    const ok = await createBuild(cleanTitle, settings);
    if (ok) setTitle("");
  };

  const prepareCopy = (row: GuestAIRecord) => {
    const settings = row.settings as CustomSettings | undefined;
    if (!settings) return;
    setTitle(row.title.slice(0, 70) + " · new");
    setTotal(settings.total);
    setCalculations(settings.calculations);
    setScope(settings.focus.kind);
    setFocusIds(settings.focus.kind === "all" ? [] : settings.focus.ids);
    setMode(settings.mode);
    setMinutes(settings.minutes ? String(settings.minutes) : "");
    setExtras({ preset: settings.preset, difficulty: settings.difficulty, documentIds: settings.documentIds });
    document.getElementById("guest-ai-title")?.scrollIntoView({ behavior: "smooth" });
  };

  const launch = async (row: GuestAIRecord) => {
    if (typeof row.artifact !== "string") return;
    setLaunchingId(row.id);
    setError("");
    try {
      const artifact = decodeGuestArtifact(row.artifact);
      if (artifact.course !== course || artifact.id !== row.id) throw new Error("This saved exam belongs to another course or draft.");
      await onLaunch(artifact.title, artifact.questions, artifact.settings, row.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the generated exam.");
    } finally {
      setLaunchingId("");
    }
  };

  return <>
    <section className="panel ai-builder-panel" aria-labelledby="guest-ai-title">
      <div className="panel-heading">
        <Sparkles size={20} aria-hidden="true" />
        <h2 id="guest-ai-title">Build an AI practice exam</h2>
      </div>
      <p>Generate custom questions from course materials. Drafts save in this browser.</p>
      {error && <Notice error>{error}</Notice>}
      {!availability && !error && <p className="muted" role="status" style={{ marginTop: ".5rem" }}>Checking AI availability…</p>}
      {!availability?.available && (availability || error) && <Notice>AI exam generation is temporarily unavailable.{" "}
        <button className="inline-action" type="button" onClick={retryAvailability}>Try again</button>
        {onPremade && <> · <button className="inline-action" type="button" onClick={onPremade}>Open premade exams</button></>}
      </Notice>}
      {availability?.available && availability.generationMode === "hybrid" && <Notice>
        Some course materials are unavailable. New exams use verified course sources only and may pause if evidence is missing. You can continue saved work.
      </Notice>}
      {availability?.available && <div className="form-stack ai-form">
        <ExamBlueprint
          course={course}
          documents={documents}
          coverage={coverage}
          objectives={objectives}
          total={boundedTotal}
          calculations={effectiveCalculations}
          settings={{ ...extras, total: boundedTotal, multipleChoice: boundedTotal - effectiveCalculations, calculations: effectiveCalculations, focus, mode, ...(minutes ? { minutes: Number(minutes) } : {}) }}
          onChange={(next) => {
            setExtras({ preset: next.preset, difficulty: next.difficulty, documentIds: next.documentIds });
            setTotal(next.total);
            setCalculations(next.calculations);
            setScope(next.focus.kind);
            setFocusIds(next.focus.kind === "all" ? [] : next.focus.ids);
            setMode(next.mode);
            setMinutes(next.minutes ? String(next.minutes) : "");
          }}
        />
        <div className="form-pair">
          <label className="field">Focus<select value={scope} onChange={(event) => { setScope(event.target.value as CustomFocus["kind"]); setFocusIds([]); }}>
            <option value="all">All materials</option><option value="lectures">Selected lecture topics</option><option value="objectives">Selected learning objectives</option>
          </select></label>
          <label className="field">Question count<select value={boundedTotal} onChange={(event) => { const value = Number(event.target.value); setTotal(value); setCalculations((before) => Math.min(before, value)); }}>{countChoices.map((count) => <option key={count} value={count}>{count} {count === 1 ? "question" : "questions"}</option>)}</select></label>
          {canCalculate && <label className="field">Calculation questions<select value={effectiveCalculations} onChange={(event) => setCalculations(Number(event.target.value))}>{Array.from({ length: boundedTotal + 1 }, (_, value) => value).map((count) => <option key={count} value={count}>{count}</option>)}</select></label>}
        </div>
        {scope !== "all" && <fieldset className="focus-picker"><legend>{scope === "lectures" ? "Lecture topics" : "Learning objectives"}</legend>
          <input placeholder="Search lectures or objectives" aria-label="Search lectures or objectives" value={focusSearch} onChange={(event) => setFocusSearch(event.target.value)} />
          <div className="custom-options">{topics.filter((topic) => scope === "lectures" ? topic.toLowerCase().includes(focusSearch.toLowerCase()) : objectives.some((objective) => objective.topic === topic && (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase()))).map((topic) => scope === "lectures"
            ? <label key={topic}><input type="checkbox" checked={focusIds.includes(topic)} onChange={() => toggleFocus(topic)} />{topic}</label>
            : <fieldset key={topic}><legend>{topic}</legend>{objectives.filter(({ topic: group }) => group === topic && (objectives.find((objective) => objective.topic === group && (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase())) !== undefined)).map(({ id, title: label }) =>
              <label key={id}><input type="checkbox" checked={focusIds.includes(id)} onChange={() => toggleFocus(id)} />{label}</label>)}</fieldset>)}</div>
          <p className="muted">{focusIds.length ? `${focusIds.length} selected` : "Select at least one item to generate an exam."}</p>
        </fieldset>}
        <details className="builder-options">
          <summary>
            <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
            Exam settings
          </summary>
          <div className="form-stack">
            <label className="field">Exam title<input maxLength={80} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="AI practice exam" /></label>
            <div className="form-pair">
              <label className="field">Feedback<select value={mode} onChange={(event) => setMode(event.target.value === "study" ? "study" : "exam")}>
                <option value="exam">After submission</option><option value="study">After each question</option>
              </select></label>
              <label className="field">Timer<select value={minutes} onChange={(event) => setMinutes(event.target.value)}>
                <option value="">Untimed</option>{[15, 30, 45, 60, 75, 90, 100, 120, 180, 240].map((value) => <option key={value} value={value}>{value} minutes</option>)}
              </select></label>
            </div>
          </div>
        </details>
        <div className="custom-actions">
          <button
            className="button primary"
            type="button"
            disabled={Boolean(busy) || Boolean(activeId) || !selectionValid}
            onClick={() => void create()}
          >
            {busy === "create" ? "Starting…" : "Generate exam"}
          </button>
          {Boolean(activeId) && (
            <p className="muted builder-disabled-hint">
              Finish or pause the active build above before starting another exam.
            </p>
          )}
        </div>
      </div>}
      <div role="status" aria-live="polite" aria-atomic="true">
        {recent && recentBuild && (
          recentBuild.status === "ready" && recent.artifact ? (
            <article className="ready-handoff-card" style={{ marginTop: ".85rem" }} aria-label={`${recent.title} is ready`}>
              <div className="ready-handoff-header">
                <div>
                  <div className="ready-handoff-title">
                    <h3>{recent.title}</h3>
                    <span className="status-tag correct">
                      <CheckCircle2 size={12} aria-hidden="true" />
                      Ready
                    </span>
                  </div>
                  <p className="muted">{blueprintSummary(recentBuild.settings)}</p>
                </div>
                <div className="custom-actions">
                  <button
                    className="button primary small"
                    type="button"
                    disabled={Boolean(launchingId)}
                    onClick={() => void launch(recent)}
                  >
                    <Play size={14} aria-hidden="true" />
                    {launchingId === recent.id ? "Opening…" : "Start exam"}
                  </button>
                </div>
              </div>
            </article>
          ) : (
            <p className="ai-progress">
              {recentBuild.status === "building" && <LoaderCircle size={15} aria-hidden="true" />}
              {recentBuild.readyCount} of {recentBuild.settings.total} questions ready ·{" "}
              {recentBuild.status === "paused"
                ? current ? "Paused briefly — retrying automatically." : recentRetryAt !== undefined && recentRetryAt > clock ? "Retry will unlock shortly." : "Saved. Retry from the draft below."
                : current ? "Building your exam…" : "Draft saved."}
            </p>
          )
        )}
      </div>
    </section>

    {rows.length > 0 && <section className="ledger-section" id="ai-exams-drafts" style={{ marginTop: ".35rem" }} aria-labelledby="guest-ai-list-title">
      <div className="ledger-heading">
        <div className="ledger-heading-title">
          <h3 id="guest-ai-list-title">AI exams &amp; drafts</h3>
          <span className="meta-pill">{rows.length}</span>
        </div>
        <span className="count">Saved in this browser</span>
      </div>
      <ul className="content-list">{rows.map((row) => {
        const build = row.build as GuestBuildSummary | undefined;
        const count = build?.readyCount ?? 0;
        const settings = build?.settings ?? (row.settings as CustomSettings | undefined);
        const target = settings?.total ?? 0;
        const pause = build?.pause;
        const retryAt = providerRetryDeadline(pause);
        const waiting = retryAt !== undefined && retryAt > clock;
        const running = activeId === row.id;
        const previews = previewsById.get(row.id) ?? Array.from({ length: target }, (_, index) => ({ number: index + 1, stem: `Question ${index + 1}` }));
        const selectedReplacement = replaceChoice[row.id] ?? previews[0]?.number ?? 1;
        return <li className={"saved-exam" + (build?.status === "ready" ? " is-ready" : "")} key={row.id}>
          <div className="custom-heading">
            <div className="guest-ai-row-main">
              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: ".45rem" }}>
                <strong>{row.title}</strong>
                {build?.status === "ready" ? (
                  <span className="status-tag correct"><CheckCircle2 size={12} aria-hidden="true" />Ready</span>
                ) : build ? (
                  <span className="status-tag missed"><Clock size={12} aria-hidden="true" />{running ? "Building" : build.status === "paused" ? "Paused" : "Draft"}</span>
                ) : null}
              </div>
              {build ? (
                <p className="muted">
                  {build.status === "ready"
                    ? blueprintSummary(build.settings)
                    : `${count} of ${target} questions ready`}
                </p>
              ) : (
                <p>Saved draft · {row.lastError || row.status}</p>
              )}
            </div>
          </div>
          {build && build.status !== "ready" && (
            <div className="build-progress">
              <div className="progress-track" role="progressbar" aria-label={`${count} of ${target} questions ready`} aria-valuenow={pct(count, target)} aria-valuemin={0} aria-valuemax={100}>
                <div className={"progress-fill " + (build.status === "paused" && !running ? "caution" : "info")} style={{ width: `${pct(count, target)}%` }} />
              </div>
              <span>{count}/{target} ready</span>
            </div>
          )}
          {build?.stage && build.status !== "ready" && <p className="muted">{build.stage === "verifying" ? "Verifying questions" : build.stage === "drafting" ? "Drafting questions" : "Ready"}</p>}
          {build?.issue && <p className="muted">{running && build.status === "paused" ? "Paused briefly — your questions are saved and will resume automatically." : build.issue}</p>}
          {build?.status === "building" && build.providerProgress && friendlyProgress(build.providerProgress) && <p className="muted">{friendlyProgress(build.providerProgress)}</p>}
          {waiting && <p className="muted">{running ? "Retrying automatically around " : "Retry available around "}<time dateTime={new Date(retryAt).toISOString()}>{new Date(retryAt).toLocaleTimeString()}</time>.</p>}
          {row.artifact && (
            <details className="replace-question-details">
              <summary>
                <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
                Replace a question in a new copy
              </summary>
              <div className="replace-question-panel">
                <div className="replace-question-list" role="radiogroup" aria-label={`Select a question to replace in ${row.title}`}>
                  {previews.map((item) => (
                    <label className="replace-question-option" key={item.number}>
                      <input
                        type="radio"
                        name={`guest-replace-${row.id}`}
                        value={item.number}
                        checked={selectedReplacement === item.number}
                        onChange={() => setReplaceChoice((prev) => ({ ...prev, [row.id]: item.number }))}
                      />
                      <span className="replace-question-stem">Q{item.number}: {item.stem}</span>
                    </label>
                  ))}
                </div>
                <button
                  type="button"
                  className="button secondary small"
                  disabled={Boolean(busy || activeId)}
                  onClick={() => void copyAction(row, "replace", selectedReplacement)}
                >
                  Create replacement copy
                </button>
              </div>
            </details>
          )}
          <div className="custom-actions">
            {build?.status === "paused" && count > 0 && row.continuation && (
              <button
                className="button secondary small"
                type="button"
                disabled={Boolean(busy || activeId)}
                onClick={() => void copyAction(row, "shorten")}
              >
                Keep {count} generated {count === 1 ? "question" : "questions"}
              </button>
            )}
            {row.artifact && (
              <button className="button primary small" type="button" disabled={Boolean(launchingId)} onClick={() => void launch(row)}>
                <Play size={14} aria-hidden="true" />
                {launchingId === row.id ? "Opening…" : "Start exam"}
              </button>
            )}
            {row.artifact && (
              <button className="button ghost small" type="button" onClick={() => prepareCopy(row)}>
                <RotateCcw size={14} aria-hidden="true" />
                Fresh version
              </button>
            )}
            {build?.status === "building" && (running
              ? <button className="button secondary small" type="button" disabled={pausingId === row.id} onClick={() => void pauseBuild(row)}><Pause size={14} aria-hidden="true" />{pausingId === row.id ? "Pausing…" : "Pause"}</button>
              : <button className="button primary small" type="button" disabled={Boolean(busy || activeId) || waiting || !availability?.available} onClick={() => void resume(row)}><Play size={14} aria-hidden="true" />{waiting ? "Waiting…" : "Resume build"}</button>)}
            {build?.status === "paused" && (running
              ? <button className="button secondary small" type="button" onClick={() => void pauseBuild(row)}><Pause size={14} aria-hidden="true" />Pause</button>
              : <button className="button primary small" type="button" disabled={Boolean(busy || activeId) || waiting || !availability?.available} onClick={() => void resume(row)}><Play size={14} aria-hidden="true" />{waiting ? "Waiting…" : "Resume build"}</button>)}
            {!row.artifact && !row.continuation && Boolean(row.settings) && (
              <button className="button secondary small" type="button" disabled={Boolean(busy || activeId) || !availability?.available} onClick={() => void retryStart(row)}>
                {busy === row.id ? "Starting…" : "Retry start"}
              </button>
            )}
            <button
              className="button ghost small"
              type="button"
              aria-label={`Remove ${row.title}`}
              title="Delete"
              disabled={Boolean(busy) || Boolean(launchingId) || running}
              onClick={() => setDeleteTarget(row)}
            >
              <Trash2 size={14} aria-hidden="true" />
              Delete
            </button>
          </div>
        </li>;
      })}</ul>
    </section>}

    <ConfirmDialog
      open={Boolean(deleteTarget)}
      title="Remove saved AI exam?"
      message={deleteTarget ? `Remove "${deleteTarget.title}" from this browser?` : ""}
      confirmLabel="Remove"
      onClose={() => setDeleteTarget(null)}
      onConfirm={async () => {
        if (!deleteTarget) return;
        await remove(deleteTarget);
      }}
    />
  </>;
}
