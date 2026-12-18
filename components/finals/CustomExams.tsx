"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, Clock, LoaderCircle, Pause, Pencil, Play, RotateCcw, Sparkles } from "lucide-react";
import { buildLimits, providerRetryDeadline, selectedObjectives } from "@/lib/finals/custom-types";
import type { CustomFocus, CustomSettings, CustomSummary } from "@/lib/finals/custom-types";
import type { DocumentSummary, Objective } from "@/lib/finals/types";
import { attemptLink, dateLabel, getData } from "./client";
import { ConfirmDialog, RenameDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";
import { ExamBlueprint } from "./ExamBlueprint";
import { useSignedInBuild } from "./CourseBuildContext";

type Form = {
  title: string;
  total: string;
  multipleChoice: string;
  calculations: string;
  scope: CustomFocus["kind"];
  ids: string[];
  mode: CustomSettings["mode"];
  minutes: string;
};

const blank: Form = { title: "", total: "5", multipleChoice: "5", calculations: "0", scope: "all", ids: [], mode: "study", minutes: "" };
const timeOptions = [15, 30, 45, 60, 75, 90, 100, 120, 180, 240];
const resumeTime = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "numeric",
});

function pausedLabel(pause?: CustomSummary["pause"]) {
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

export function CustomExams({ course, objectives, documents = [], customOnly, onPremade }: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  customOnly?: boolean;
  onPremade?: () => void;
}) {
  const {
    library, active, running, ready, busy, error, setError, now,
    createBuild, manage, copyAction, deleteExam, renameExam, loadMore, retryLoad,
  } = useSignedInBuild();

  const [form, setForm] = useState<Form>(blank);
  const [extras, setExtras] = useState<Pick<CustomSettings, "difficulty" | "documentIds" | "preset">>({});
  const [coverage, setCoverage] = useState<{ id: string; answered: number; correct: number }[]>([]);
  const [focusSearch, setFocusSearch] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [deleting, setDeleting] = useState<CustomSummary>();
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const [replaceChoice, setReplaceChoice] = useState<Record<string, number>>({});
  const formId = useRef<string | undefined>(undefined);
  const formTitle = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((item) => item.id === id)) setForm((current) => ({ ...current, scope: "objectives", ids: [id] }));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);

  useEffect(() => {
    void getData<{ coverage: { id: string; answered: number; correct: number }[] }>(course, { view: "review" })
      .then((result) => setCoverage(result.coverage))
      .catch(() => {});
  }, [course]);

  const topics = [...new Set(objectives.map(({ topic }) => topic))];
  const focus: CustomFocus = form.scope === "all" ? { kind: "all" } : { kind: form.scope, ids: form.ids };
  const selection = selectedObjectives(objectives, focus);
  const canCalculate = selection.some(({ id }) => library?.calculationObjectives.includes(id));
  const total = Number(form.total);
  const multipleChoice = Number(form.multipleChoice);
  const calculations = Number(form.calculations);
  const typesMatch = multipleChoice + calculations === total;
  const { questionLimit: limit } = buildLimits(selection, customOnly);

  function change<K extends keyof Form>(key: K, value: Form[K]) {
    setForm((current) => ({ ...current, [key]: value }));
    formId.current = undefined;
  }

  function toggle(id: string) {
    change("ids", form.ids.includes(id) ? form.ids.filter((value) => value !== id) : [...form.ids, id]);
  }

  async function create() {
    setInvalid(true);
    setError("");
    if (busy || active || !library?.generationReady || !typesMatch || total < 1 || total > limit || !selection.length) return;
    const ok = await createBuild(
      formId.current ??= crypto.randomUUID(),
      form.title.trim() || "Custom exam · " + dateLabel(Date.now()),
      { ...extras, total, multipleChoice, calculations, focus, mode: form.mode, ...(form.minutes ? { minutes: Number(form.minutes) } : {}) },
    );
    if (ok) {
      setInvalid(false);
      formId.current = undefined;
    }
  }

  function prepareCopy(row: CustomSummary) {
    const { settings } = row;
    setExtras({ difficulty: settings.difficulty, documentIds: settings.documentIds, preset: settings.preset });
    setForm({
      title: row.title.slice(0, 70) + " · new",
      total: String(settings.total),
      multipleChoice: String(customOnly ? settings.total : settings.multipleChoice),
      calculations: String(customOnly ? 0 : settings.calculations),
      scope: settings.focus.kind,
      ids: settings.focus.kind === "all" ? [] : settings.focus.ids,
      mode: settings.mode,
      minutes: settings.minutes ? String(settings.minutes) : "",
    });
    setInvalid(false);
    setError("");
    formId.current = undefined;
    formTitle.current?.focus();
  }

  return <>
    <section className="panel ai-builder-panel" aria-labelledby="custom-builder-title">
      <div className="panel-heading">
        <Sparkles size={20} aria-hidden="true" />
        <h2 id="custom-builder-title" tabIndex={-1} ref={formTitle}>Build an AI practice exam</h2>
      </div>
      <p>Choose which course materials to practice.</p>
      {library?.generationMode === "hybrid" && <Notice>
        Some course materials are unavailable. New exams use verified course sources only and may pause if evidence is missing. You can continue saved work.
      </Notice>}

      {library?.generationReady === false && <Notice>{library.generationIssue} Saved exams remain ready below.{" "}
        {onPremade && <button type="button" className="inline-action" onClick={onPremade}>Open premade exams</button>}
      </Notice>}
      {library?.generationReady !== false && <form className="form-stack ai-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <ExamBlueprint
          course={course}
          documents={documents}
          coverage={coverage}
          objectives={objectives}
          total={total}
          calculations={calculations}
          settings={{ ...extras, total, multipleChoice, calculations, focus, mode: form.mode, ...(form.minutes ? { minutes: Number(form.minutes) } : {}) }}
          onChange={(next) => {
            setExtras({ preset: next.preset, difficulty: next.difficulty, documentIds: next.documentIds });
            setForm((current) => ({
              ...current,
              total: String(next.total),
              multipleChoice: String(next.multipleChoice),
              calculations: String(next.calculations),
              scope: next.focus.kind,
              ids: next.focus.kind === "all" ? [] : next.focus.ids,
              mode: next.mode,
              minutes: next.minutes ? String(next.minutes) : "",
            }));
            formId.current = undefined;
          }}
        />
        <div className="form-pair">
          <label className="field">Focus<select value={form.scope} onChange={(event) => {
            setForm((current) => ({ ...current, scope: event.target.value as CustomFocus["kind"], ids: [] }));
            formId.current = undefined;
          }}><option value="all">All materials</option><option value="lectures">Selected lecture topics</option>
            <option value="objectives">Selected learning objectives</option></select></label>
          <label className="field">Question count <input type="number" min={1} max={limit} required value={form.total} onChange={(event) => {
            const value = event.target.value;
            setForm((current) => ({
              ...current,
              total: value,
              multipleChoice: value === "" ? "" : String(Math.max(0, Number(value) - Number(current.calculations))),
            }));
            formId.current = undefined;
          }} /></label>
          {!customOnly && (canCalculate || calculations > 0) && <label className="field">Calculation questions <input type="number" min={0} max={Math.max(0, total)} required value={form.calculations} onChange={(event) => {
            const value = event.target.value;
            setForm((current) => ({
              ...current,
              calculations: value,
              multipleChoice: String(Math.max(0, Number(current.total) - Number(value))),
            }));
            formId.current = undefined;
          }} /></label>}
        </div>
        {form.scope !== "all" && <fieldset className="focus-picker"><legend>{form.scope === "lectures" ? "Lecture topics" : "Learning objectives"}</legend>
          <input placeholder="Search lectures or objectives" aria-label="Search lectures or objectives" value={focusSearch} onChange={(event) => setFocusSearch(event.target.value)} />
          <div className="custom-options">
            {topics.filter((topic) => form.scope === "lectures" ? topic.toLowerCase().includes(focusSearch.toLowerCase()) : objectives.some((objective) => objective.topic === topic && (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase()))).map((topic) => form.scope === "lectures" ? <label key={topic}>
              <input type="checkbox" checked={form.ids.includes(topic)} onChange={() => toggle(topic)} />{topic}
            </label> : <fieldset key={topic}><legend>{topic}</legend>
              {objectives.filter((objective) => objective.topic === topic && (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase())).map(({ id, title }) => <label key={id}>
                <input type="checkbox" checked={form.ids.includes(id)} onChange={() => toggle(id)} /><span>{title}</span>
              </label>)}
            </fieldset>)}
          </div>
          <p className="muted">{form.ids.length ? `${form.ids.length} selected` : "Select at least one item to generate an exam."}</p>
        </fieldset>}
        {total > limit && <Notice error>Choose at most {limit} questions for this focus.</Notice>}
        {library && calculations > 0 && !canCalculate && selection.length > 0 &&
          <p className="muted" style={{ fontSize: ".86rem" }}>This focus has no calculation problems yet. Adjust your selection or mix.</p>}
        <details className="builder-options">
          <summary>
            <ChevronDown size={15} className="accordion-chevron" aria-hidden="true" />
            Exam settings
          </summary>
          <div className="form-stack">
            <label className="field">Exam title <input maxLength={80} value={form.title} placeholder="Optional" onChange={(event) => change("title", event.target.value)} /></label>
            <div className="form-pair">
              <label className="field">Feedback <select value={form.mode} onChange={(event) => change("mode", event.target.value === "study" ? "study" : "exam")}>
                <option value="exam">After submission</option><option value="study">After each question</option>
              </select></label>
              <label className="field">Timer <select value={form.minutes} onChange={(event) => change("minutes", event.target.value)}>
                <option value="">Untimed</option>{timeOptions.map((value) => <option value={value} key={value}>{value} minutes</option>)}
              </select></label>
            </div>
          </div>
        </details>
        {invalid && !typesMatch && <Notice error>Set the question counts so they add up to your total.</Notice>}
        {invalid && !selection.length && <Notice error>Choose at least one lecture or objective.</Notice>}
        <div className="custom-actions">
          <button className="button primary" type="submit" disabled={Boolean(busy || active) || !library}>
            {busy === "create" ? "Starting…" : "Generate exam"}
          </button>
          {Boolean(active) && (
            <p className="muted builder-disabled-hint">
              Finish or pause the active build above before starting another exam.
            </p>
          )}
        </div>
      </form>}
    </section>

    <section className="ledger-section" id="ai-exams-drafts" style={{ marginTop: ".35rem" }} aria-labelledby="saved-exams-title">
      <div className="ledger-heading">
        <div className="ledger-heading-title">
          <h2 id="saved-exams-title">AI exams &amp; drafts</h2>
          {library && library.exams.length > 0 && <span className="meta-pill">{library.exams.length}</span>}
        </div>
        <span className="count">Saved to your account</span>
      </div>
      <div role="status" aria-live="polite">
        {running ? (
          <p className="ai-progress">
            <LoaderCircle size={15} aria-hidden="true" />
            {running.readyCount} of {running.settings.total} questions ready · {running.status === "paused" ? "Retrying shortly…" : "Building your exam…"}
          </p>
        ) : ready ? (
          <article className="ready-handoff-card" aria-label={`${ready.title} is ready`}>
            <div className="ready-handoff-header">
              <div>
                <div className="ready-handoff-title">
                  <h3>{ready.title}</h3>
                  <span className="status-tag correct">
                    <CheckCircle2 size={12} aria-hidden="true" />
                    Ready
                  </span>
                </div>
                <p className="muted">{blueprintSummary(ready.settings)}</p>
              </div>
              <div className="custom-actions">
                <button
                  className="button primary small"
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void manage(ready, "start")}
                >
                  <Play size={14} aria-hidden="true" />
                  Start exam
                </button>
              </div>
            </div>
          </article>
        ) : null}
      </div>
      {error && <Notice error>{error}</Notice>}
      {!library && (error ? <button className="button secondary small" type="button" onClick={retryLoad}>Retry</button> : <p className="muted ledger-empty">Loading saved exams…</p>)}
      {library?.exams.length === 0 && <p className="muted ledger-empty">Your drafts and generated exams will appear here.</p>}
      {library && library.exams.length > 0 && <ul className="content-list">{library.exams.map((row) => {
        const retryAt = providerRetryDeadline(row.pause);
        const waiting = retryAt !== undefined && retryAt > now;
        const pct = Math.min(100, Math.round((row.readyCount / Math.max(1, row.settings.total)) * 100));
        const previews = row.questionPreviews && row.questionPreviews.length > 0
          ? row.questionPreviews
          : Array.from({ length: row.settings.total }, (_, index) => ({ number: index + 1, stem: `Question ${index + 1}` }));
        const selectedReplacement = replaceChoice[row.id] ?? previews[0]?.number ?? 1;
        return <li className={"saved-exam" + (row.status === "ready" ? " is-ready" : "")} key={row.id}>
          <div className="custom-heading">
            <div>
              <strong>{row.title}</strong>
              <p className="muted">{blueprintSummary(row.settings)}</p>
            </div>
            {row.status !== "ready" ? (
              <span className="status-tag missed">
                <Clock size={12} aria-hidden="true" />
                {active?.id === row.id ? (pausedLabel(row.pause) === "Waiting to retry" ? "Building" : pausedLabel(row.pause)) : row.status === "paused" ? pausedLabel(row.pause) : "Draft"}
              </span>
            ) : (
              <span className="status-tag correct">
                <CheckCircle2 size={12} aria-hidden="true" />
                Ready
              </span>
            )}
          </div>
          {row.status !== "ready" && (
            <div className="build-progress">
              <div className="progress-track" role="progressbar" aria-label={row.title + " ready questions"} aria-valuenow={row.readyCount} aria-valuemin={0} aria-valuemax={row.settings.total}>
                <div className={"progress-fill " + (row.status === "paused" && active?.id !== row.id ? "caution" : "info")} style={{ width: `${pct}%` }} />
              </div>
              <span>{row.readyCount}/{row.settings.total} ready</span>
            </div>
          )}
          {row.stage && row.status !== "ready" && <p className="muted">{row.stage === "verifying" ? "Verifying questions" : row.stage === "drafting" ? "Drafting questions" : "Ready"}</p>}
          {row.issue && <p className="muted">{active?.id === row.id && row.status === "paused" ? "Paused briefly — your questions are saved and will resume automatically." : row.issue}</p>}
          {waiting && <p className="muted">{active?.id === row.id ? "Retrying automatically around " : "Retry available around "} <time dateTime={new Date(retryAt).toISOString()}>{resumeTime.format(retryAt)}</time>.</p>}
          {row.status === "ready" && library.generationReady && (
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
                        name={`replace-${row.id}`}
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
                  disabled={Boolean(busy || active)}
                  onClick={() => void copyAction(row, "replace", selectedReplacement)}
                >
                  Create replacement copy
                </button>
              </div>
            </details>
          )}
          <div className="custom-actions">
            {row.status === "paused" && row.readyCount > 0 && (
              <button
                type="button"
                className="button secondary small"
                disabled={Boolean(busy || active)}
                onClick={() => void copyAction(row, "shorten")}
              >
                Keep {row.readyCount} generated {row.readyCount === 1 ? "question" : "questions"}
              </button>
            )}
            {row.latestSubmittedAttemptId && <a className="button secondary small" href={attemptLink(course, row.latestSubmittedAttemptId)}>View result</a>}
            {row.status === "ready" ? <>
              {row.openAttemptId && <a className="button primary small" href={attemptLink(course, row.openAttemptId)}>Resume</a>}
              <button className={"button small " + (row.openAttemptId ? "secondary" : "primary")} type="button" disabled={Boolean(busy)} onClick={() => void manage(row, "start")}>
                <Play size={14} aria-hidden="true" />
                {row.hasAttempts ? "Retake" : "Start exam"}
              </button>
              {library.generationReady && <button className="button ghost small" type="button" onClick={() => prepareCopy(row)}>
                <RotateCcw size={14} aria-hidden="true" />
                Fresh version
              </button>}
            </> : <>
              {active?.id === row.id ? <button className="button secondary small" type="button" disabled={Boolean(busy)} onClick={() => void manage(row, "pause")}>
                <Pause size={14} aria-hidden="true" />
                Pause
              </button> : <button className="button primary small" type="button" disabled={Boolean(busy || active) || waiting || library.generationReady === false} onClick={() => void manage(row, "resume")}>
                <Play size={14} aria-hidden="true" />
                Resume build
              </button>}
              {library.generationReady && <button className="button ghost small" type="button" onClick={() => prepareCopy(row)}>Copy settings</button>}
            </>}
            <button
              type="button"
              className="button ghost small"
              disabled={Boolean(busy) || active?.id === row.id}
              aria-label={`Delete ${row.title}`}
              onClick={() => setDeleting(row)}
            >
              Delete
            </button>
            <button className="icon-button ghost" type="button" aria-label={`Rename ${row.title}`} title="Rename" onClick={() => setRename({ id: row.id, title: row.title })}>
              <Pencil size={15} aria-hidden="true" />
            </button>
          </div>
        </li>;
      })}</ul>}
      {library?.more && <button type="button" className="button secondary small" style={{ marginTop: ".75rem" }} disabled={Boolean(busy)} onClick={() => void loadMore()}>Load more exams</button>}
    </section>

    <ConfirmDialog
      open={Boolean(deleting)}
      title={deleting?.status === "ready" ? "Delete AI exam?" : "Delete draft?"}
      message={deleting ? `Remove “${deleting.title}” from your library? This cannot be undone. Existing attempts and results will stay available.` : ""}
      confirmLabel="Delete"
      onClose={() => setDeleting(undefined)}
      onConfirm={async () => {
        if (!deleting) return;
        await deleteExam(deleting);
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
        await renameExam(rename.id, nextTitle);
      }}
    />
  </>;
}
