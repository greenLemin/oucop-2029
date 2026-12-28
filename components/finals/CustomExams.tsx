"use client";

import { useEffect, useRef, useState } from "react";
import { CircleCheck, Clock, Info, Pause, Play, Sparkles, TriangleAlert } from "lucide-react";
import { courseApi } from "@/lib/finals/links";
import { GUEST_MERGE_COMPLETE_EVENT, shouldRefreshForGuestMerge } from "@/lib/finals/guest-merge";
import { buildProgressPercent, formatElapsedTime, formatProviderProgress, getClientTabId } from "@/lib/finals/build-progress";
import { canCalculateForSelection, type CalculationTemplateCapability } from "@/lib/finals/calculation-selection";
import { buildLimits, isProviderRetryPause, providerRetryDeadline, selectedObjectives } from "@/lib/finals/custom-types";
import type { CustomFocus, CustomSettings, CustomSummary, LeaseOwner } from "@/lib/finals/custom-types";
import type { Attempt, DocumentSummary, Objective } from "@/lib/finals/types";
import { attemptLink, dateLabel, getData, isTransientRequestError, messageFrom, postData, readData } from "./client";
import { createLeasePoller } from "./lease-polling";
import { ConfirmDialog, RenameDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";
import { ExamBlueprint } from "./ExamBlueprint";
import { ExamBuilderControls, ExamSettingsDisclosure } from "./ExamBuilderControls";
import { ExamBuilderLoadGate } from "./ExamBuilderLoadGate";
import { ReplaceQuestionDialog, SavedExamMenu, type SavedExamMenuItem } from "./SavedExamActions";

type Library = {
  exams: CustomSummary[]; more: boolean; calculationObjectives: string[];
  calculationTemplates?: CalculationTemplateCapability[];
  generationReady: boolean;
  corpusReady: boolean; generationMode: "grounded" | "hybrid"; generationIssue?: string;
};
type Form = { title: string; total: string; multipleChoice: string; calculations: string; scope: CustomFocus["kind"]; ids: string[]; mode: CustomSettings["mode"]; minutes: string };
const blank: Form = { title: "", total: "5", multipleChoice: "5", calculations: "0", scope: "all", ids: [], mode: "study", minutes: "" };
const resumeTime = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "numeric",
});
const endpoint = (course: string) => courseApi(course) + "/custom-exams";

function pausedLabel(pause?: CustomSummary["pause"]) {
  if (pause?.kind === "user") return "Paused";
  if (pause?.kind === "focus-changed") return "Needs a new focus";
  if (pause?.kind === "evidence") return "Verification paused";
  if (pause?.kind === "provider-configuration" || pause?.kind === "provider-policy") return "Needs attention";
  return "Waiting to retry";
}

async function action(course: string, payload: Record<string, unknown>, signal?: AbortSignal) {
  return readData<CustomSummary>(await fetch(endpoint(course), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal,
  }));
}

function scopeLabel(focus: CustomFocus) {
  if (focus.kind === "all") return "All materials";
  const label = focus.kind === "lectures" ? "lecture" : "objective";
  return focus.ids.length + " " + label + (focus.ids.length === 1 ? "" : "s");
}

export function CustomExams({ course, objectives, documents = [], customOnly, onPremade }: {
  course: string; objectives: Objective[]; documents?: DocumentSummary[]; customOnly?: boolean;
  onPremade?: () => void;
}) {
  const [library, setLibrary] = useState<Library>();
  const [form, setForm] = useState<Form>(blank);
  const [extras, setExtras] = useState<Pick<CustomSettings, "difficulty" | "documentIds" | "preset">>({});
  const [coverage, setCoverage] = useState<{ id: string; answered: number; correct: number }[]>([]);
  const [coverageError, setCoverageError] = useState("");
  useEffect(() => { const timer = window.setTimeout(() => { const id = new URLSearchParams(window.location.search).get("objective"); if (id && objectives.some((item) => item.id === id)) setForm((current) => ({ ...current, scope: "objectives", ids: [id] })); }, 0); return () => window.clearTimeout(timer); }, [objectives]);
  const [active, setActive] = useState<{ id: string; revision: number }>();
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState<string>();
  const [loadError, setLoadError] = useState("");
  const [createError, setCreateError] = useState("");
  const [listError, setListError] = useState("");
  const [leaseStatus, setLeaseStatus] = useState<LeaseOwner | null>(null);
  const [leaseTimedOut, setLeaseTimedOut] = useState<{ id: string; owner: LeaseOwner } | null>(null);
  const [stalled, setStalled] = useState<{ id: string; message: string } | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const [deleting, setDeleting] = useState<CustomSummary>();
  const [replacing, setReplacing] = useState<CustomSummary>();
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const [reload, setReload] = useState(0);
  const [created, setCreated] = useState<string>();
  const formId = useRef<string | undefined>(undefined);
  const autoStarted = useRef(new Set<string>());
  const formTitle = useRef<HTMLHeadingElement>(null);
  const libraryRef = useRef<Library | undefined>(undefined);
  const running = library?.exams.find(({ id }) => id === active?.id);
  const activeId = active?.id;
  const stalledRow = stalled ? library?.exams.find(({ id }) => id === stalled.id) : undefined;
  const leaseTimedOutRow = leaseTimedOut ? library?.exams.find(({ id, status }) => id === leaseTimedOut.id && status !== "ready") : undefined;
  const stalledRetryAt = providerRetryDeadline(stalledRow?.pause);
  const stalledWaiting = stalledRetryAt !== undefined && stalledRetryAt > now;
  const focus: CustomFocus = form.scope === "all" ? { kind: "all" } : { kind: form.scope, ids: form.ids };
  const selection = selectedObjectives(objectives, focus);
  const selectedIds = selection.map(({ id }) => id);
  const canCalculateWithoutDocuments = !customOnly && canCalculateForSelection(selectedIds, library);
  const canCalculate = !customOnly && canCalculateForSelection(selectedIds, library, extras.documentIds);
  const rawTotal = Math.max(1, Number(form.total) || 1);
  const { questionLimit: limit } = buildLimits(selection, customOnly);
  const total = Math.max(1, Math.min(rawTotal, limit));
  const requestedCalculations = Math.min(Math.max(0, Number(form.calculations) || 0), total);
  const calculations = canCalculate ? requestedCalculations : 0;
  const multipleChoice = Math.max(0, total - calculations);
  const typesMatch = multipleChoice + calculations === total;
  const ready = created && library?.exams.find(({ id, status }) => id === created && status === "ready");

  useEffect(() => { libraryRef.current = library; }, [library]);

  useEffect(() => {
    const controller = new AbortController();
    void getData<{ coverage: { id: string; answered: number; correct: number }[] }>(course, { view: "coverage" }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setCoverage(result.coverage);
          setCoverageError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setCoverageError("Weak-area history could not be loaded. You can still build from all materials.");
      });
    return () => controller.abort();
  }, [course, reload]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(endpoint(course), { signal: controller.signal, cache: "no-store" }).then(readData<Library>).then((data) => {
      if (!controller.signal.aborted) {
        setLibrary(data);
        setLoadError("");
      }
    })
      .catch((cause) => { if (!controller.signal.aborted) setLoadError(messageFrom(cause)); });
    return () => controller.abort();
  }, [course, reload]);

  useEffect(() => {
    const online = () => { autoStarted.current.clear(); setReload((value) => value + 1); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);

  useEffect(() => {
    const onGuestMerge = (event: Event) => {
      if (!shouldRefreshForGuestMerge(event, course, ["ai", "attempts"])) return;
      setLoadError("");
      setReload((value) => value + 1);
    };
    window.addEventListener(GUEST_MERGE_COMPLETE_EVENT, onGuestMerge);
    return () => window.removeEventListener(GUEST_MERGE_COMPLETE_EVENT, onGuestMerge);
  }, [course]);

  function record(row: CustomSummary) {
    setNow(Date.now());
    setLibrary((before) => {
      if (!before || before.exams.some(({ id, revision }) => id === row.id && revision > row.revision)) return before;
      return {
        ...before,
        exams: [row, ...before.exams.filter(({ id }) => id !== row.id)].sort((a, b) => b.updatedAt - a.updatedAt),
      };
    });
  }

  useEffect(() => {
    if (active || busy || library?.generationReady !== true) return;
    const candidate = library.exams.find(({ id, status, pause }) => !autoStarted.current.has(id) &&
      (status === "building" || status === "paused" && isProviderRetryPause(pause)));
    if (candidate) { autoStarted.current.add(candidate.id); setActive({ id: candidate.id, revision: candidate.revision }); }
  }, [active, busy, library]);

  useEffect(() => {
    const next = Math.min(...(library?.exams ?? []).flatMap(({ pause }) => {
      const retryAt = providerRetryDeadline(pause);
      return retryAt !== undefined && retryAt > now ? [retryAt] : [];
    }));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [library?.exams, now]);

  useEffect(() => {
    if (!activeId) return;
    const startedAt = Date.now();
    const tick = () => setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    const reset = window.setTimeout(tick, 0);
    const interval = window.setInterval(tick, 1_000);
    return () => {
      window.clearTimeout(reset);
      window.clearInterval(interval);
    };
  }, [activeId]);

  useEffect(() => {
    if (!active || library?.generationReady === false) return;
    const owner = new AbortController();
    const clientTabId = getClientTabId();
    async function advance({ id, revision }: NonNullable<typeof active>) {
      let retries = 0;
      let progress = -1;
      let row = libraryRef.current?.exams.find((item) => item.id === id);
      const wait = (ms: number) => new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); owner.signal.removeEventListener("abort", finish); resolve(); };
        const timer = setTimeout(finish, Math.min(ms, 2_147_000_000));
        owner.signal.addEventListener("abort", finish, { once: true });
      });
      const leasePoller = createLeasePoller({ signal: owner.signal });
      try {
        while (!owner.signal.aborted) {
          try {
            if (row?.status === "paused") {
              if (!isProviderRetryPause(row.pause)) break;
              if (retries >= 3) {
                setLeaseStatus(null);
                setStalled({
                  id,
                  message: "Exam generation stalled after 3 automatic retries. Your saved questions are safe — resume the build or switch to premade exams.",
                });
                break;
              }
              const retryAt = providerRetryDeadline(row.pause);
              await wait(Math.max(1_000 * 2 ** retries, (retryAt ?? 0) - Date.now()));
              if (owner.signal.aborted) break;
              retries++;
              row = await action(course, { action: "resume", id, automatic: true }, owner.signal);
              record(row);
              revision = row.revision;
              if (row.status !== "building") break;
            }
            row = await action(course, { action: "advance", id, revision, clientTabId }, owner.signal);
            if (owner.signal.aborted) break;
            record(row);
            setListError("");
            if (row.leaseBusy) {
              const ownerKind: LeaseOwner = row.leaseOwner === "self" ? "self" : "other";
              setLeaseStatus(ownerKind);
              const waitResult = await leasePoller.waitForNextPoll();
              if (waitResult === "aborted") break;
              if (waitResult === "capped") {
                setLeaseTimedOut({ id, owner: ownerKind });
                break;
              }
              continue;
            }
            leasePoller.reset();
            setLeaseStatus(null);
            setLeaseTimedOut((current) => (current?.id === id ? null : current));
            setStalled((current) => (current?.id === id ? null : current));
            revision = row.revision;
            if (row.readyCount > progress) { progress = row.readyCount; retries = 0; }
            if (row.status === "ready") break;
            if (row.status === "building") await wait(650);
          } catch (cause) {
            if (owner.signal.aborted) break;
            if (isTransientRequestError(cause)) {
              if (retries < 3) {
                retries++;
                setListError("Checking saved progress…");
                await wait(1_000 * 2 ** retries);
                continue;
              }
              setListError("");
              setLeaseStatus(null);
              setStalled({
                id,
                message: `Exam generation stalled after 3 automatic retries (${messageFrom(cause)}). Your saved questions are safe — resume the build or switch to premade exams.`,
              });
              break;
            }
            setLeaseStatus(null);
            setListError(messageFrom(cause));
            break;
          }
        }
      } finally {
        leasePoller.dispose();
      }
      if (!owner.signal.aborted) {
        setLeaseStatus(null);
        setActive(undefined);
      }
    }
    void advance(active);
    return () => owner.abort();
  }, [active, course, library?.generationReady]);

  function markCustomPreset() {
    setExtras((current) => (current.preset === "custom" ? current : { ...current, preset: "custom" }));
  }

  function change<K extends keyof Form>(key: K, value: Form[K]) {
    setForm((current) => ({ ...current, [key]: value }));
    formId.current = undefined;
  }

  function toggle(id: string) {
    markCustomPreset();
    change("ids", form.ids.includes(id) ? form.ids.filter((value) => value !== id) : [...form.ids, id]);
  }

  async function create() {
    setInvalid(true);
    setCreateError("");
    setStalled(null);
    setLeaseStatus(null);
    setLeaseTimedOut(null);
    if (busy || active || !library?.generationReady || !typesMatch || total < 1 || total > limit || !selection.length) return;
    setBusy("create");
    try {
      const row = await action(course, {
        action: "create", id: formId.current ??= crypto.randomUUID(), title: form.title.trim() || "Custom exam · " + dateLabel(Date.now()),
        settings: { ...extras, total, multipleChoice, calculations, focus, mode: form.mode, ...(form.minutes ? { minutes: Number(form.minutes) } : {}) },
      });
      record(row);
      setCreated(row.id);
      if (row.status === "building") { autoStarted.current.add(row.id); setActive({ id: row.id, revision: row.revision }); }
      setInvalid(false);
      formId.current = undefined;
    } catch (cause) { setCreateError(messageFrom(cause)); }
    finally { setBusy(undefined); }
  }

  function prepareCopy(row: CustomSummary) {
    const { settings } = row;
    setExtras({ difficulty: settings.difficulty, documentIds: settings.documentIds, preset: settings.preset });
    setForm({
      title: row.title.slice(0, 70) + " · new", total: String(settings.total), multipleChoice: String(customOnly ? settings.total : settings.multipleChoice),
      calculations: String(customOnly ? 0 : settings.calculations), scope: settings.focus.kind,
      ids: settings.focus.kind === "all" ? [] : settings.focus.ids, mode: settings.mode, minutes: settings.minutes ? String(settings.minutes) : "",
    });
    setInvalid(false);
    setCreateError("");
    formId.current = undefined;
    formTitle.current?.focus();
  }

  async function copyAction(row: CustomSummary, operation: "shorten" | "replace", number?: number, rethrow = false) {
    const blocked = operation === "shorten" ? Boolean(busy || active?.id === row.id) : Boolean(busy || active);
    if (blocked) {
      const message = "Another action is in progress. Try again once it finishes.";
      if (rethrow) throw new Error(message);
      return false;
    }
    setBusy(row.id); setListError("");
    try {
      const copy = await action(course, { action: operation, id: row.id, revision: row.revision, ...(number ? { number } : {}) });
      record(copy); setCreated(copy.id);
      if (operation === "shorten") setStalled((current) => (current?.id === row.id ? null : current));
      if (copy.status === "building") { autoStarted.current.add(copy.id); setActive({ id: copy.id, revision: copy.revision }); }
      return true;
    } catch (cause) {
      setListError(messageFrom(cause));
      if (rethrow) throw cause;
      return false;
    } finally { setBusy(undefined); }
  }

  async function loadMore() {
    if (!library || busy) return;
    setBusy("more");
    setListError("");
    try {
      const next = await readData<Library>(await fetch(endpoint(course) + "?offset=" + library.exams.length, { cache: "no-store" }));
      setLibrary((current) => current ? {
        ...next,
        exams: [...current.exams, ...next.exams.filter((row) => !current.exams.some(({ id }) => id === row.id))],
      } : next);
    } catch (cause) { setListError(messageFrom(cause)); }
    finally { setBusy(undefined); }
  }

  async function manage(row: CustomSummary, operation: "resume" | "pause" | "start") {
    if (busy || (operation === "resume" && (active || library?.generationReady === false))) return;
    setListError("");
    setLeaseStatus(null);
    setLeaseTimedOut((current) => (current?.id === row.id ? null : current));
    setStalled((current) => (current?.id === row.id ? null : current));
    setBusy(row.id);
    if (operation === "pause") { autoStarted.current.add(row.id); if (active?.id === row.id) setActive(undefined); }
    try {
      if (operation === "start") {
        const attempt = await postData<Attempt>(course, {
          action: "start", id: crypto.randomUUID(), mode: row.settings.mode, customExamId: row.id, minutes: row.settings.minutes,
        });
        location.assign(attemptLink(course, attempt.id));
        return;
      }
      const updated = await action(course, {
        action: operation, id: row.id, revision: row.revision,
      });
      record(updated);
      if (operation === "resume" && updated.status === "building") { autoStarted.current.add(updated.id); setActive({ id: updated.id, revision: updated.revision }); }
    } catch (cause) { setListError(messageFrom(cause)); }
    finally { setBusy(undefined); }
  }

  return <>
    <section className="panel ai-builder-panel" aria-labelledby="custom-builder-title">
      <div className="panel-heading">
        <Sparkles size={20} aria-hidden="true" />
        <h2 id="custom-builder-title" tabIndex={-1} ref={formTitle}>Build an AI practice exam</h2>
      </div>
      <p>Choose which course materials to practice.</p>
      <ExamBuilderLoadGate
        ready={library?.generationReady === true}
        loading={!library && !loadError}
        loadingMessage="Loading AI exam builder…"
        loadError={loadError}
        unavailableMessage={`${library?.generationIssue ?? "AI exam generation is currently unavailable."} Saved exams remain ready below.`}
        onRetry={() => { setLoadError(""); setReload((value) => value + 1); }}
        onPremade={onPremade}
        hybridNotice={library?.generationMode === "hybrid"}
      >
        <form className="form-stack ai-form" onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <ExamBlueprint
          course={course}
          coverage={coverage}
          coverageError={coverageError}
          canCalculate={canCalculate}
          objectives={objectives}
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
        <ExamBuilderControls
          course={course}
          objectives={objectives}
          documents={documents}
          scope={form.scope}
          ids={form.ids}
          documentIds={extras.documentIds ?? []}
          total={total}
          calculations={calculations}
          difficulty={extras.difficulty ?? "mixed"}
          limit={limit}
          showCalculations={!customOnly && canCalculate}
          onScopeChange={(nextScope) => {
            markCustomPreset();
            setForm((current) => ({ ...current, scope: nextScope, ids: [] }));
            formId.current = undefined;
          }}
          onToggleId={toggle}
          onToggleDocument={(docId) => {
            setExtras((current) => {
              const before = current.documentIds ?? [];
              const nextDocs = before.includes(docId)
                ? before.filter((id) => id !== docId)
                : [...before, docId];
              return { ...current, preset: "custom", documentIds: nextDocs.length ? nextDocs : undefined };
            });
            formId.current = undefined;
          }}
          onClearFilters={() => {
            setExtras((current) => ({ ...current, preset: "custom", documentIds: undefined }));
            setForm((current) => ({ ...current, scope: "all", ids: [] }));
            formId.current = undefined;
          }}
          onTotalChange={(nextTotal) => {
            markCustomPreset();
            setForm((current) => {
              const nextCalc = Math.min(Number(current.calculations) || 0, nextTotal);
              return {
                ...current,
                total: String(nextTotal),
                calculations: String(nextCalc),
                multipleChoice: String(Math.max(0, nextTotal - nextCalc)),
              };
            });
            formId.current = undefined;
          }}
          onCalculationsChange={(nextCalc) => {
            markCustomPreset();
            setForm((current) => {
              const currentTotal = Math.max(1, Number(current.total) || 1);
              const clamped = Math.max(0, Math.min(currentTotal, nextCalc));
              return {
                ...current,
                calculations: String(clamped),
                multipleChoice: String(Math.max(0, currentTotal - clamped)),
              };
            });
            formId.current = undefined;
          }}
          onDifficultyChange={(nextDifficulty) => {
            setExtras((current) => ({ ...current, preset: "custom", difficulty: nextDifficulty }));
            formId.current = undefined;
          }}
        />
        {library && !canCalculate && selection.length > 0 && (
          extras.documentIds?.length && canCalculateWithoutDocuments ? (
            <p className="muted" style={{ fontSize: ".86rem" }}>
              Selected document filters exclude all calculation formulas. Clear filters or include calculation source documents to add calculations.
            </p>
          ) : requestedCalculations > 0 ? (
            <p className="muted" style={{ fontSize: ".86rem" }}>
              This focus has no calculation problems yet. Adjust your selection or mix.
            </p>
          ) : null
        )}
        <ExamSettingsDisclosure
          title={form.title}
          mode={form.mode}
          minutes={form.minutes}
          onTitleChange={(nextTitle) => change("title", nextTitle)}
          onModeChange={(nextMode) => {
            markCustomPreset();
            change("mode", nextMode);
          }}
          onMinutesChange={(nextMinutes) => {
            markCustomPreset();
            change("minutes", nextMinutes);
          }}
        />
        {invalid && !typesMatch && <Notice error>Set the question counts so they add up to your total.</Notice>}
        {invalid && !selection.length && <Notice error>Choose at least one lecture or objective.</Notice>}
        {createError && <Notice error>{createError}</Notice>}
        <div className="custom-actions">
          <button className="button primary" type="submit" disabled={Boolean(busy || active) || !library}>{busy === "create" ? "Starting…" : "Generate exam"}</button>
        </div>
        </form>
      </ExamBuilderLoadGate>
    </section>

    <section className="ledger-section" style={{ marginTop: ".35rem" }} aria-labelledby="saved-exams-title">
      <div className="ledger-heading">
        <div className="ledger-heading-title">
          <h2 id="saved-exams-title">AI exams &amp; drafts</h2>
          {library && library.exams.length > 0 && <span className="meta-pill">{library.exams.length}</span>}
        </div>
        <span className="count">Saved to your account</span>
      </div>
      <div role="status" aria-live="polite">
        {running ? (() => {
          const runningPct = buildProgressPercent(running.readyCount, running.settings.total);
          const stageText = running.status === "paused" && !running.providerProgress
            ? "Retrying shortly…"
            : formatProviderProgress(running.providerProgress, running.stage);
          return (
            <div className="ai-build-status">
              <div
                className="progress-track"
                role="progressbar"
                aria-label="Exam generation progress"
                aria-valuenow={runningPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="progress-fill" style={{ width: `${runningPct}%` }} />
              </div>
              <div className="ai-build-status-header">
                <p className="ai-build-count">
                  {running.readyCount} of {running.settings.total} questions ready
                </p>
                <span className="ai-build-timer" aria-live="off">
                  {formatElapsedTime(elapsedSeconds)}
                </span>
              </div>
              <p className="ai-build-stage">{stageText}</p>
              {leaseStatus === "self" && (
                <div className="ai-lease-notice">
                  <Info size={16} aria-hidden="true" />
                  <span>Reconnecting to your build in progress. Saved questions are safe.</span>
                </div>
              )}
              {leaseStatus === "other" && (
                <div className="ai-lease-notice other">
                  <TriangleAlert size={16} aria-hidden="true" />
                  <span>Another tab is updating this exam. Checking saved progress…</span>
                </div>
              )}
            </div>
          );
        })() : ready ? (
          <p className="ai-progress" style={{ color: "var(--good)" }}>
            <CircleCheck size={15} aria-hidden="true" />
            {ready.title} is ready to start.
          </p>
        ) : null}
      </div>
      {stalled && (
        <Notice error>
          <p>
            {stalled.message}
            {stalledRow && stalledRow.status !== "ready" && stalledRow.readyCount > 0
              ? ` (${stalledRow.readyCount} of ${stalledRow.settings.total} ${stalledRow.readyCount === 1 ? "question" : "questions"} saved.)`
              : ""}
          </p>
          <div className="notice-actions">
            {stalledRow && (
              <button
                type="button"
                className="button primary"
                disabled={Boolean(busy || active) || stalledWaiting || library?.generationReady === false}
                onClick={() => {
                  setStalled(null);
                  void manage(stalledRow, "resume");
                }}
              >
                <Play size={15} aria-hidden="true" />
                {stalledWaiting ? "Waiting…" : "Resume build"}
              </button>
            )}
            {stalledRow && stalledRow.status !== "ready" && stalledRow.readyCount > 0 && (
              <button
                type="button"
                className="button secondary"
                disabled={Boolean(busy) || active?.id === stalledRow.id}
                onClick={() => {
                  void copyAction(stalledRow, "shorten");
                }}
              >
                Keep {stalledRow.readyCount} generated {stalledRow.readyCount === 1 ? "question" : "questions"}
              </button>
            )}
            {onPremade && (
              <button type="button" className="button secondary" onClick={onPremade}>
                Open premade exams
              </button>
            )}
          </div>
        </Notice>
      )}
      {leaseTimedOut && leaseTimedOutRow && (
        <Notice>
          <p>
            {leaseTimedOut.owner === "self"
              ? "Your build is still running in the background. Automatic progress checks paused to save resources."
              : "Another tab is still updating this exam. Automatic progress checks paused to save resources."}
          </p>
          <div className="notice-actions">
            <button
              type="button"
              className="button primary"
              disabled={Boolean(busy || active) || library?.generationReady === false}
              onClick={() => {
                setLeaseTimedOut(null);
                setListError("");
                setStalled(null);
                autoStarted.current.add(leaseTimedOutRow.id);
                setActive({ id: leaseTimedOutRow.id, revision: leaseTimedOutRow.revision });
              }}
            >
              Check progress
            </button>
          </div>
        </Notice>
      )}
      {listError && <Notice error>{listError}</Notice>}
      {!library && (loadError ? (
        <p className="muted ledger-empty">
          Saved exams could not be loaded.{" "}
          <button className="inline-action" type="button" onClick={() => { setLoadError(""); setReload((value) => value + 1); }}>
            Retry
          </button>
        </p>
      ) : (
        <p className="muted ledger-empty">Loading saved exams…</p>
      ))}
      {library?.exams.length === 0 && <p className="muted ledger-empty">Your drafts and generated exams will appear here.</p>}
      {library && library.exams.length > 0 && <ul className="content-list">{library.exams.map((row) => {
        const retryAt = providerRetryDeadline(row.pause);
        const waiting = retryAt !== undefined && retryAt > now;
        const pct = Math.min(100, Math.round((row.readyCount / Math.max(1, row.settings.total)) * 100));
        const menuItems: SavedExamMenuItem[] = [];
        if (row.status === "ready" && row.openAttemptId) {
          menuItems.push({
            key: "retake",
            label: row.hasAttempts ? "Retake" : "Start fresh",
            disabled: Boolean(busy),
          });
        }
        if (library.generationReady) {
          menuItems.push({
            key: "copy",
            label: row.status === "ready" ? "Fresh version" : "Copy settings",
          });
        }
        if (row.status === "ready" && library.generationReady) {
          menuItems.push({
            key: "replace",
            label: "Replace a question…",
            disabled: Boolean(busy || active),
          });
        }
        menuItems.push({
          key: "rename",
          label: "Rename",
        });
        menuItems.push({
          key: "delete",
          label: "Delete",
          tone: "danger",
          separatorBefore: true,
          disabled: Boolean(busy) || active?.id === row.id,
        });

        const highlighted = row.id === created && row.status === "ready";

        return <li className={"saved-exam" + (highlighted ? " is-highlighted" : "")} key={row.id}>
          <div className="saved-exam-row">
            <div className="saved-exam-main">
              <div className="saved-exam-title">
                <strong>{row.title}</strong>
                {row.status !== "ready" ? (
                  active?.id === row.id ? (
                    <span className="status-tag building">
                      <span className="status-dot" aria-hidden="true" />
                      {pausedLabel(row.pause) === "Waiting to retry" ? "Building" : pausedLabel(row.pause)}
                    </span>
                  ) : (
                    <span className="status-tag missed">
                      <Clock size={12} aria-hidden="true" />
                      {row.status === "paused" ? pausedLabel(row.pause) : "Draft"}
                    </span>
                  )
                ) : (
                  <span className="status-tag correct">
                    <CircleCheck size={12} aria-hidden="true" />
                    Ready
                  </span>
                )}
              </div>
              <p className="muted">
                {row.settings.total} questions · {row.settings.multipleChoice} multiple choice
                {row.settings.calculations ? " · " + row.settings.calculations + " calculations" : ""} · {scopeLabel(row.settings.focus)}
              </p>
              {row.status !== "ready" && active?.id !== row.id && (
                <div className="build-progress">
                  <div className="progress-track" role="progressbar" aria-label={row.title + " ready questions"} aria-valuenow={row.readyCount} aria-valuemin={0} aria-valuemax={row.settings.total}>
                    <div className="progress-fill info" style={{ width: `${pct}%` }} />
                  </div>
                  <span>{row.readyCount}/{row.settings.total} ready</span>
                </div>
              )}
              {row.status !== "ready" && (row.providerProgress || row.stage) && (
                <p className="muted">{formatProviderProgress(row.providerProgress, row.stage)}</p>
              )}
              {row.issue && <p className="muted">{active?.id === row.id && row.status === "paused" ? "Paused briefly — your questions are saved and will resume automatically." : row.issue}</p>}
              {waiting && <p className="muted">{active?.id === row.id ? "Retrying automatically around " : "Retry available around "} <time dateTime={new Date(retryAt).toISOString()}>{resumeTime.format(retryAt)}</time>.</p>}
            </div>
            <div className="saved-exam-actions">
              {row.status === "ready" && row.latestSubmittedAttemptId ? (
                <a className="saved-exam-secondary-link" href={attemptLink(course, row.latestSubmittedAttemptId, { review: true })}>
                  View result
                </a>
              ) : row.status !== "ready" && active?.id !== row.id && row.readyCount > 0 ? (
                <button
                  className="button secondary small"
                  type="button"
                  disabled={Boolean(busy) || active?.id === row.id}
                  onClick={() => void copyAction(row, "shorten")}
                >
                  Keep {row.readyCount} generated {row.readyCount === 1 ? "question" : "questions"}
                </button>
              ) : null}
              {row.status === "ready" ? (
                row.openAttemptId ? (
                  <a className="button primary small" href={attemptLink(course, row.openAttemptId)}>Resume</a>
                ) : (
                  <button className="button primary small" type="button" disabled={Boolean(busy)} onClick={() => void manage(row, "start")}>
                    <Play size={14} aria-hidden="true" />
                    {row.hasAttempts ? "Retake" : "Start"}
                  </button>
                )
              ) : active?.id === row.id ? (
                <button className="button secondary small" type="button" disabled={Boolean(busy)} onClick={() => void manage(row, "pause")}>
                  <Pause size={14} aria-hidden="true" />
                  Pause
                </button>
              ) : (
                <button className="button primary small" type="button" disabled={Boolean(busy || active) || waiting || library.generationReady === false} onClick={() => void manage(row, "resume")}>
                  <Play size={14} aria-hidden="true" />
                  Resume build
                </button>
              )}
              <SavedExamMenu
                examTitle={row.title}
                items={menuItems}
                onSelect={(key) => {
                  if (key === "retake") void manage(row, "start");
                  else if (key === "copy") prepareCopy(row);
                  else if (key === "replace") setReplacing(row);
                  else if (key === "rename") setRename({ id: row.id, title: row.title });
                  else if (key === "delete") setDeleting(row);
                }}
              />
            </div>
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
        const { id, revision } = deleting;
        await readData<{ deleted: boolean }>(await fetch(endpoint(course), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", id, revision }),
        }));
        setLibrary(before => before && { ...before, exams: before.exams.filter(row => row.id !== id) });
        setLeaseTimedOut((current) => (current?.id === id ? null : current));
        setListError("");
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
        const updated = await action(course, { action: "rename", id: rename.id, title: nextTitle });
        record(updated);
      }}
    />
    <ReplaceQuestionDialog
      open={Boolean(replacing)}
      examId={replacing?.id ?? ""}
      examTitle={replacing?.title ?? ""}
      questionCount={replacing?.settings.total ?? 1}
      onClose={() => setReplacing(undefined)}
      onConfirm={async (questionNumber) => {
        if (!replacing) throw new Error("This exam is no longer available.");
        const ok = await copyAction(replacing, "replace", questionNumber, true);
        if (!ok) throw new Error("Another action is in progress. Try again once it finishes.");
      }}
    />
  </>;
}
