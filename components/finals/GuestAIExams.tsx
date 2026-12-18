"use client";

const currentTimestamp = () => Date.now();

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, Clock, LoaderCircle, Pause, Play, Sparkles, Trash2 } from "lucide-react";
import type { DocumentSummary, Objective, Question } from "@/lib/finals/types";
import type { CustomFocus, CustomSettings, ProviderProgress } from "@/lib/finals/custom-types";
import { buildLimits, isProviderRetryPause, providerRetryDeadline, selectedObjectives } from "@/lib/finals/custom-types";
import { courseApi } from "@/lib/finals/links";
import { listGuestAI, getGuestAI, putGuestAI, deleteGuestAI, saveGuestAIResponse, setGuestAIManualPause, guestAILease, type GuestAIRecord } from "@/lib/finals/guest-store";
import { isTransientRequestError, requestError } from "./client";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";
import { ExamBlueprint } from "./ExamBlueprint";

type Build = {
  title: string; status: "building" | "paused" | "ready"; settings: CustomSettings;
  stage?: "drafting" | "verifying" | "ready";
  readyCount: number; calculationsReady: number; multipleChoiceReady: number;
  issue: string | null; pause?: { kind: string; retryAt?: number }; providerProgress?: ProviderProgress;
};
type ArtifactPayload = { version: 1; kind: "p2-finals-guest-exam"; id: string; course: string; createdAt: number; title: string; settings: CustomSettings; questions: Question[] };
type ApiResult = { id?: string; continuation?: string; build: Build; artifact?: string };
type Availability = {
  available: boolean; generationReady: boolean; corpusReady: boolean;
  generationMode: "grounded" | "hybrid"; calculationObjectives?: string[];
};

const endpoint = (course: string) => courseApi(course) + "/guest-ai";
const defaultCounts = [5, 10, 15, 20, 25, 30, 40, 50, 60, 72, 80, 90, 100];

async function post(course: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<ApiResult> {
  const response = await fetch(endpoint(course), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal, cache: "no-store" });
  let body: unknown;
  try { body = await response.json(); } catch {
    const retryable = response.status >= 500 || [408, 429].includes(response.status) ||
      !response.headers.get("content-type")?.toLowerCase().includes("application/json");
    throw requestError(response.ok ? "The AI service returned an unreadable response." : "Could not connect to the study service. Reload and try again.",
      response.status, retryable);
  }
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "The AI request could not be completed.";
    throw requestError(message, response.status, response.status >= 500 || [408, 429].includes(response.status));
  }
  if (response.status === 202) {
    const retryAfter = body && typeof body === "object" && "retryAfterMs" in body && typeof body.retryAfterMs === "number"
      ? body.retryAfterMs : 1_000;
    throw requestError("Another tab is updating this build.", 202, true, retryAfter);
  }
  return body as ApiResult;
}

function decodeArtifact(token: string): ArtifactPayload {
  const body = token.split(".", 1)[0];
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error("This saved exam could not be opened.");
  const binary = atob(body.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - body.length % 4) % 4));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<ArtifactPayload>;
  if (value.version !== 1 || value.kind !== "p2-finals-guest-exam" || typeof value.id !== "string" || typeof value.course !== "string" ||
      typeof value.title !== "string" || !value.settings || !Array.isArray(value.questions) || !value.questions.length)
    throw new Error("This saved exam has an unsupported format.");
  return value as ArtifactPayload;
}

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

export function GuestAIExams({ course, objectives, documents = [], coverage = [], customOnly, onLaunch, onPremade }: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  coverage?: { id: string; answered: number; correct: number }[];
  customOnly?: boolean;
  onLaunch: (title: string, questions: Question[], settings: CustomSettings, guestAIId: string) => Promise<void>;
  onPremade?: () => void;
}) {
  const [rows, setRows] = useState<GuestAIRecord[]>([]);
  const [availability, setAvailability] = useState<Availability>();
  const [availabilityReload, setAvailabilityReload] = useState(0);
  const [title, setTitle] = useState("");
  const [extras, setExtras] = useState<Pick<CustomSettings, "difficulty" | "documentIds" | "preset">>({});
  const [focusSearch, setFocusSearch] = useState("");
  const [total, setTotal] = useState(5);
  const [calculations, setCalculations] = useState(0);
  const [scope, setScope] = useState<CustomFocus["kind"]>("all");
  const [focusIds, setFocusIds] = useState<string[]>([]);
  useEffect(() => { const timer = window.setTimeout(() => { const id = new URLSearchParams(window.location.search).get("objective"); if (id && objectives.some(item => item.id === id)) { setScope("objectives"); setFocusIds([id]); } }, 0); return () => window.clearTimeout(timer); }, [objectives]);
  const [mode, setMode] = useState<CustomSettings["mode"]>("exam");
  const [minutes, setMinutes] = useState("");
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState("");
  const [activeId, setActiveId] = useState("");
  const [pausingId, setPausingId] = useState("");
  const [launchingId, setLaunchingId] = useState("");
  const [recentId, setRecentId] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<GuestAIRecord | null>(null);
  const [clock, setClock] = useState(Date.now);
  const controller = useRef<AbortController | undefined>(undefined);
  const pauseRequested = useRef(false);
  const autoStarted = useRef(new Set<string>());
  const refresh = useCallback(async () => { setRows(await listGuestAI(course)); }, [course]);
  const current = useMemo(() => rows.find((row) => row.id === activeId), [rows, activeId]);
  const recent = current ?? rows.find((row) => row.id === recentId);
  const recentBuild = recent?.build as Build | undefined;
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
  const totalExceedsLimit = total > questionLimit;
  const calcExceedsTotal = canCalculate && calculations > boundedTotal;
  const focusInvalid = invalid && !selectionValid;
  const focusDescribedBy = [
    focusInvalid ? "guest-ai-focus-error" : "",
    "guest-ai-focus-hint",
  ].filter(Boolean).join(" ");
  const currentRef = useRef<GuestAIRecord | undefined>(undefined);
  useEffect(() => { currentRef.current = current; }, [current]);

  function toggleFocus(id: string) {
    setFocusIds((before) => before.includes(id) ? before.filter((value) => value !== id) : [...before, id]);
  }

  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    void fetch(endpoint(course), { cache: "no-store", signal: ctrl.signal }).then(async (response) => {
      const data = await response.json() as Availability & { error?: string };
      if (!response.ok) throw new Error(data.error || "AI exam generation is unavailable.");
      if (alive) setAvailability(data);
    }).catch((cause) => { if (alive && !ctrl.signal.aborted) setError(cause instanceof Error ? cause.message : "AI exam generation is unavailable."); });
    void listGuestAI(course).then((items) => { if (alive) setRows(items); })
      .catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : "Browser storage is unavailable."); });
    return () => { alive = false; ctrl.abort(); };
  }, [course, refresh, availabilityReload]);

  useEffect(() => {
    if (activeId || busy || !availability?.available) return;
    const candidate = rows.find((row) => !autoStarted.current.has(row.id) && !row.manualPause && row.continuation &&
      (row.status === "building" || row.status === "paused" && isProviderRetryPause((row.build as Build | undefined)?.pause)));
    if (candidate) { autoStarted.current.add(candidate.id); pauseRequested.current = false; setActiveId(candidate.id); }
  }, [activeId, availability, busy, rows]);

  useEffect(() => {
    const online = () => { autoStarted.current.clear(); setAvailabilityReload((value) => value + 1); void refresh(); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [refresh]);

  useEffect(() => () => controller.current?.abort(), []);
  const saveResponse = useCallback(async (row: GuestAIRecord, result: ApiResult) => {
    const next: GuestAIRecord = {
      ...row, updatedAt: Date.now(), build: result.build, status: result.build.status,
      pendingStep: undefined,
      ...(result.continuation ? { continuation: result.continuation } : { continuation: undefined }),
      ...(result.artifact ? { artifact: result.artifact } : {}),
    };
    const saved = await saveGuestAIResponse(row, next);
    if (!saved) throw new Error("This draft was removed in another tab.");
    setClock(Date.now());
    setRows((previous) => [saved, ...previous.filter((item) => item.id !== saved.id)].sort((a, b) => b.updatedAt - a.updatedAt));
    return saved;
  }, []);

  const create = async () => {
    setInvalid(true);
    if (busy || activeId || availability?.available !== true || !selectionValid || totalExceedsLimit || calcExceedsTotal) return;
    pauseRequested.current = false;
    setBusy("create"); setError("");
    let draft: GuestAIRecord | undefined;
    try {
      await refresh();
      const settings: CustomSettings = {
        ...extras, total: boundedTotal, multipleChoice: boundedTotal - effectiveCalculations,
        calculations: effectiveCalculations, focus, mode, ...(minutes ? { minutes: Number(minutes) } : {}),
      };
      const cleanTitle = title.trim() || "AI practice exam · " + new Date().toLocaleDateString();
      const id = crypto.randomUUID();
      setRecentId(id);
      const now = Date.now();
      const placeholder: GuestAIRecord = { id, course, title: cleanTitle, createdAt: now, updatedAt: now, status: "starting", settings };
      await putGuestAI(placeholder);
      draft = placeholder;
      setRows((previous) => [placeholder, ...previous]);
      const result = await post(course, { action: "create", id, title: cleanTitle, settings });
      const row = await saveResponse(placeholder, result);
      setTitle("");
      setInvalid(false);
      if (row.status === "building") { autoStarted.current.add(row.id); setActiveId(row.id); }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not start AI exam generation.";
      setError(message);
      if (draft) {
        const failed: GuestAIRecord = { ...draft, status: "error", lastError: message, updatedAt: Date.now() };
        try { await putGuestAI(failed); setRows((previous) => previous.map((row) => row.id === failed.id ? failed : row)); } catch {}
      }
    }
    finally { setBusy(""); }
  };

  const step = useCallback(async (row: GuestAIRecord, action: "advance" | "resume") => {
    if (!row.continuation) throw new Error("This draft expired. Remove it and start a fresh exam.");
    const pending = row.pendingStep?.action === action
      ? row.pendingStep : { id: crypto.randomUUID(), action, createdAt: Date.now() };
    const expected = row.pendingStep?.id === pending.id ? row : { ...row, pendingStep: pending };
    if (expected !== row) await putGuestAI(expected);
    try {
      const result = await post(course, { action, continuation: row.continuation, stepId: pending.id }, controller.current?.signal);
      return saveResponse(expected, result);
    } catch (cause) {
      if (cause && typeof cause === "object" && "status" in cause && cause.status === 409) {
        const latest = await getGuestAI(row.id);
        if (latest) await putGuestAI({ ...latest, pendingStep: undefined });
      }
      throw cause;
    }
  }, [course, saveResponse]);

  useEffect(() => {
    const initial = currentRef.current;
    if (!activeId || !initial?.continuation || initial.manualPause) return;
    const owner = new AbortController(); controller.current = owner;
    let stopped = false;
    const leaseOwner = crypto.randomUUID();
    const useLease = !navigator.locks;
    const wait = (ms: number) => new Promise<void>((resolve) => {
      const finish = () => { clearTimeout(timer); owner.signal.removeEventListener("abort", finish); resolve(); };
      const timer = window.setTimeout(finish, Math.min(ms, 2_147_000_000));
      owner.signal.addEventListener("abort", finish, { once: true });
    });
    const run = async () => {
      let row = await getGuestAI(activeId);
      if (row) setRows((items) => [row!, ...items.filter((item) => item.id !== row!.id)]);
      else setRows((items) => items.filter((item) => item.id !== activeId));
      let retries = 0;
      let progress = -1;
      while (row?.continuation && !stopped && !owner.signal.aborted) {
        try {
          if (useLease && !await guestAILease(row.id, leaseOwner)) { await wait(2_000); continue; }
          const latest = await getGuestAI(row.id);
          if (!latest || latest.manualPause) break;
          row = latest;
          if (!navigator.onLine) { await wait(3_000); continue; }
          if (row.status === "paused") {
            const pause = (row.build as Build | undefined)?.pause;
            if (!isProviderRetryPause(pause) || retries >= 3) break;
            await wait(Math.max(1_000 * 2 ** retries, (providerRetryDeadline(pause) ?? 0) - Date.now()));
            if (owner.signal.aborted || (await getGuestAI(row.id))?.manualPause) break;
            if (useLease && !await guestAILease(row.id, leaseOwner)) continue;
            retries++;
            row = await step(row, "resume");
            continue;
          }
          if (row.status !== "building") break;
          row = await step(row, "advance");
          setError("");
          const readyCount = (row.build as Build | undefined)?.readyCount ?? 0;
          if (readyCount > progress) { progress = readyCount; retries = 0; }
          if (row.status === "ready" || pauseRequested.current || row.manualPause) break;
          if (row.status === "building") await wait(700);
        } catch (cause) {
          if (owner.signal.aborted) break;
          if (isTransientRequestError(cause) && retries++ < 3) {
            setError("Checking saved progress…");
            const retryAfter = cause && typeof cause === "object" && "retryAfterMs" in cause &&
              typeof cause.retryAfterMs === "number" ? cause.retryAfterMs : undefined;
            await wait(retryAfter ?? 1_000 * 2 ** retries);
            continue;
          }
          setError(cause instanceof Error ? cause.message : "Could not advance AI exam generation.");
          break;
        }
      }
    };
    const locked = async () => {
      if (navigator.locks) await navigator.locks.request("p2-guest-build:" + activeId, { mode: "exclusive", signal: owner.signal }, run);
      else {
        try { await run(); } finally { await guestAILease(activeId, leaseOwner, true); }
      }
    };
    void locked().catch((cause) => { if (!owner.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not continue the draft."); })
      .finally(() => { if (!owner.signal.aborted) { setActiveId(""); setPausingId(""); } });
    return () => { stopped = true; owner.abort(); if (controller.current === owner) controller.current = undefined; };
  }, [activeId, step]);

  useEffect(() => {
    const next = Math.min(...rows.flatMap(({ build }) => {
      const retryAt = providerRetryDeadline((build as Build | undefined)?.pause);
      return retryAt !== undefined && retryAt > clock ? [retryAt] : [];
    }));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(250, Math.min(next - Date.now(), 2_147_000_000)));
    return () => clearTimeout(timer);
  }, [rows, clock]);

  const resume = async (row: GuestAIRecord) => {
    if (busy || activeId || availability?.available !== true) return;
    setRecentId(row.id);
    setBusy(row.id); setError("");
    try {
      const unpaused = await setGuestAIManualPause(row.id, false);
      if (!unpaused) throw new Error("This draft was removed.");
      setRows((previous) => previous.map((item) => item.id === row.id ? unpaused : item));
      const resumed = unpaused.status === "paused" ? await step(unpaused, "resume") : unpaused;
      if (resumed.status === "ready") return;
      if (!resumed.continuation) throw new Error("This draft expired. Remove it and start a fresh exam.");
      pauseRequested.current = false;
      autoStarted.current.add(row.id);
      setActiveId(row.id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not resume AI exam generation."); }
    finally { setBusy(""); }
  };

  const retryStart = async (row: GuestAIRecord) => {
    if (!row.settings || busy || activeId || availability?.available !== true) return;
    setRecentId(row.id);
    setBusy(row.id); setError("");
    try {
      const result = await post(course, { action: "create", id: row.id, title: row.title, settings: row.settings });
      const updated = await saveResponse(row, result);
      if (updated.status === "building") { autoStarted.current.add(row.id); setActiveId(row.id); }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not restart this AI exam draft.";
      setError(message);
      const failed = { ...row, status: "error", lastError: message, updatedAt: Date.now() };
      try { await putGuestAI(failed); setRows((previous) => previous.map((item) => item.id === row.id ? failed : item)); } catch {}
    } finally { setBusy(""); }
  };

  const copyAction = async (row: GuestAIRecord, operation: "shorten" | "replace", number?: number) => {
    if (busy || activeId) return;
    setBusy(row.id); setError("");
    try {
      const result = await post(course, operation === "shorten" ? { action: operation, continuation: row.continuation } : { action: operation, artifact: row.artifact, number });
      if (!result.id) throw new Error("The new exam did not return an ID.");
      const now = currentTimestamp();
      const copy: GuestAIRecord = { id: result.id, course, title: result.build.title, createdAt: now, updatedAt: now, status: result.build.status, settings: result.build.settings, build: result.build, continuation: result.continuation, artifact: result.artifact };
      await putGuestAI(copy); setRows((previous) => [copy, ...previous]); setRecentId(copy.id);
      if (copy.status === "building") { autoStarted.current.add(copy.id); setActiveId(copy.id); }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not create a copy."); } finally { setBusy(""); }
  };
  const prepareCopy = (row: GuestAIRecord) => {
    const settings = row.settings as CustomSettings | undefined; if (!settings) return;
    setTitle(row.title.slice(0, 70) + " · new"); setTotal(settings.total); setCalculations(settings.calculations);
    setScope(settings.focus.kind); setFocusIds(settings.focus.kind === "all" ? [] : settings.focus.ids);
    setMode(settings.mode); setMinutes(settings.minutes ? String(settings.minutes) : "");
    setExtras({ preset: settings.preset, difficulty: settings.difficulty, documentIds: settings.documentIds });
    document.getElementById("guest-ai-title")?.scrollIntoView({ behavior: "smooth" });
  };

  const launch = async (row: GuestAIRecord) => {
    if (typeof row.artifact !== "string") return;
    setLaunchingId(row.id); setError("");
    try {
      const artifact = decodeArtifact(row.artifact);
      if (artifact.course !== course || artifact.id !== row.id) throw new Error("This saved exam belongs to another course or draft.");
      await onLaunch(artifact.title, artifact.questions, artifact.settings, row.id);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not start the generated exam."); }
    finally { setLaunchingId(""); }
  };

  const remove = async (row: GuestAIRecord) => {
    if (activeId === row.id) setActiveId("");
    if (row.continuation) await post(course, { action: "delete", continuation: row.continuation }).catch(() => undefined);
    await deleteGuestAI(row.id);
    setRows((previous) => previous.filter(({ id }) => id !== row.id));
  };

  const pauseBuild = async (row: GuestAIRecord) => {
    pauseRequested.current = true;
    setPausingId(row.id);
    setError("");
    try {
      const saved = await setGuestAIManualPause(row.id, true);
      if (saved) setRows((items) => items.map((item) => item.id === saved.id ? saved : item));
      controller.current?.abort();
      setActiveId("");
      if (row.continuation) {
        const result = await post(course, { action: "pause", continuation: row.continuation });
        await saveResponse(saved ?? row, result);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save pause.");
    } finally {
      setPausingId("");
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
        <button className="inline-action" type="button" onClick={() => { setError(""); setAvailabilityReload((value) => value + 1); }}>Try again</button>
        {onPremade && <> · <button className="inline-action" type="button" onClick={onPremade}>Open premade exams</button></>}
      </Notice>}
      {availability?.available && availability.generationMode === "hybrid" && <Notice>
        Some course materials are unavailable. New exams use verified course sources only and may pause if evidence is missing. You can continue saved work.
      </Notice>}
      {availability?.available && <div className="form-stack ai-form">
        <ExamBlueprint course={course} documents={documents} coverage={coverage} objectives={objectives} total={boundedTotal} calculations={effectiveCalculations} settings={{ ...extras, total: boundedTotal, multipleChoice: boundedTotal - effectiveCalculations, calculations: effectiveCalculations, focus, mode, ...(minutes ? { minutes: Number(minutes) } : {}) }} onChange={(next) => { setExtras({ preset: next.preset, difficulty: next.difficulty, documentIds: next.documentIds }); setTotal(next.total); setCalculations(next.calculations); setScope(next.focus.kind); setFocusIds(next.focus.kind === "all" ? [] : next.focus.ids); setMode(next.mode); setMinutes(next.minutes ? String(next.minutes) : ""); }} />
        <div className="form-pair">
          <label className="field">Focus<select value={scope} onChange={(event) => { setScope(event.target.value as CustomFocus["kind"]); setFocusIds([]); }}>
            <option value="all">All materials</option><option value="lectures">Selected lecture topics</option><option value="objectives">Selected learning objectives</option>
          </select></label>
          <label className="field">Question count<select value={boundedTotal} aria-invalid={totalExceedsLimit ? true : undefined} aria-describedby={totalExceedsLimit ? "guest-ai-limit-error" : undefined} onChange={(event) => { const value = Number(event.target.value); setTotal(value); setCalculations((before) => Math.min(before, value)); }}>{countChoices.map((count) => <option key={count} value={count}>{count} {count === 1 ? "question" : "questions"}</option>)}</select></label>
          {canCalculate && <label className="field">Calculation questions<select value={effectiveCalculations} aria-invalid={calcExceedsTotal ? true : undefined} aria-describedby={calcExceedsTotal ? "guest-ai-calc-error" : undefined} onChange={(event) => setCalculations(Number(event.target.value))}>{Array.from({ length: boundedTotal + 1 }, (_, value) => value).map((count) => <option key={count} value={count}>{count}</option>)}</select></label>}
        </div>
        {scope !== "all" && <fieldset className="focus-picker" aria-invalid={focusInvalid ? true : undefined} aria-describedby={focusDescribedBy}><legend>{scope === "lectures" ? "Lecture topics" : "Learning objectives"}</legend>
          <input placeholder="Search lectures or objectives" aria-label="Search lectures or objectives" value={focusSearch} onChange={(event) => setFocusSearch(event.target.value)} />
          <div className="custom-options">{topics.filter((topic) => scope === "lectures" ? topic.toLowerCase().includes(focusSearch.toLowerCase()) : objectives.some((objective) => objective.topic === topic && (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase()))).map((topic) => scope === "lectures"
            ? <label key={topic}><input type="checkbox" checked={focusIds.includes(topic)} onChange={() => toggleFocus(topic)} />{topic}</label>
            : <fieldset key={topic}><legend>{topic}</legend>{objectives.filter(({ topic: group }) => group === topic && (objectives.find((objective) => objective.topic === group && (objective.title + " " + topic).toLowerCase().includes(focusSearch.toLowerCase())) !== undefined)).map(({ id, title: label }) =>
              <label key={id}><input type="checkbox" checked={focusIds.includes(id)} onChange={() => toggleFocus(id)} />{label}</label>)}</fieldset>)}</div>
          <p id="guest-ai-focus-hint" className="muted">{focusIds.length ? `${focusIds.length} selected` : "Select at least one item to generate an exam."}</p>
        </fieldset>}
        {totalExceedsLimit && <Notice id="guest-ai-limit-error" error>Choose at most {questionLimit} questions for this focus.</Notice>}
        {calcExceedsTotal && <Notice id="guest-ai-calc-error" error>Calculation questions cannot exceed the total question count.</Notice>}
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
        {focusInvalid && <Notice id="guest-ai-focus-error" error>Choose at least one lecture or objective.</Notice>}
        <div className="custom-actions">
          <button className="button primary" type="button" disabled={Boolean(busy) || Boolean(activeId)} onClick={() => void create()}>{busy === "create" ? "Starting…" : "Generate exam"}</button>
        </div>
      </div>}
      <div role="status" aria-live="polite" aria-atomic="true">
        {recent && recentBuild && <p className="ai-progress">
          {recentBuild.status === "building" && <LoaderCircle size={15} aria-hidden="true" />}
          {recentBuild.readyCount} of {recentBuild.settings.total} questions ready ·{" "}
          {recentBuild.status === "ready" ? "Ready to start." : recentBuild.status === "paused"
            ? current ? "Paused briefly — retrying automatically." : recentRetryAt !== undefined && recentRetryAt > clock ? "Retry will unlock shortly." : "Saved. Retry from the draft below."
            : current ? "Building your exam…" : "Draft saved."}
        </p>}
      </div>
    </section>

    {rows.length > 0 && <section className="ledger-section" style={{ marginTop: ".35rem" }} aria-labelledby="guest-ai-list-title">
      <div className="ledger-heading">
        <div className="ledger-heading-title">
          <h3 id="guest-ai-list-title">Saved AI exams &amp; drafts</h3>
          <span className="meta-pill">{rows.length}</span>
        </div>
        <span className="count">Saved in this browser</span>
      </div>
      <ul className="content-list">{rows.map((row) => {
        const build = row.build as Build | undefined;
        const count = build?.readyCount ?? 0;
        const target = build?.settings.total ?? (row.settings as CustomSettings | undefined)?.total ?? 0;
        const pause = build?.pause;
        const retryAt = providerRetryDeadline(pause);
        const waiting = retryAt !== undefined && retryAt > clock;
        const running = activeId === row.id;
        return <li className="content-row" key={row.id}>
          <div className="guest-ai-row-main">
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: ".45rem" }}>
              <strong>{row.title}</strong>
              {build?.status === "ready" ? (
                <span className="status-tag correct"><CheckCircle2 size={12} aria-hidden="true" />Ready</span>
              ) : build ? (
                <span className="status-tag missed"><Clock size={12} aria-hidden="true" />{running ? "Building" : build.status === "paused" ? "Paused" : "Draft"}</span>
              ) : null}
            </div>
            {build ? <><p>{build.status === "ready" ? `${target} questions ready` : `${count} of ${target} questions ready`}</p>
              {build.status !== "ready" && (
                <div className="build-progress" style={{ marginTop: ".35rem" }}>
                  <div className="progress-track" role="progressbar" aria-label={`${count} of ${target} questions ready`} aria-valuenow={pct(count, target)} aria-valuemin={0} aria-valuemax={100}>
                    <div className="progress-fill info" style={{ width: `${pct(count, target)}%` }} />
                  </div>
                </div>
              )}
              {build.stage && <p className="muted">{build.stage === "verifying" ? "Verifying questions" : build.stage === "drafting" ? "Drafting questions" : "Ready"}</p>}
              {build.issue && <p className="muted">{running && build.status === "paused" ? "Paused briefly — your questions are saved and will resume automatically." : build.issue}</p>}
              {build.status === "building" && build.providerProgress && friendlyProgress(build.providerProgress) && <p className="muted">{friendlyProgress(build.providerProgress)}</p>}
              {waiting && <p className="muted">{running ? "Retrying automatically around " : "Retry available around "}<time dateTime={new Date(retryAt).toISOString()}>{new Date(retryAt).toLocaleTimeString()}</time>.</p>}</> : <p>Saved draft · {row.lastError || row.status}</p>}
          </div>
          {row.artifact && <details><summary>Replace a question in a new copy</summary><label>Question number <select id={`guest-replace-${row.id}`} defaultValue="1">{Array.from({ length: target }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}</select></label> <button type="button" disabled={Boolean(busy || activeId)} onClick={() => void copyAction(row, "replace", Number(((document.querySelector(`[id="guest-replace-${row.id}"]`) as HTMLSelectElement|null)?.value ?? "1")))}>Create replacement copy</button></details>}
          <div className="guest-ai-row-actions">
            {row.artifact && <button className="button ghost small" type="button" onClick={() => prepareCopy(row)}>Fresh version</button>}
            {build?.status === "paused" && pause?.kind === "evidence" && count > 0 && row.continuation && <button className="button secondary small" type="button" disabled={Boolean(busy || activeId)} onClick={() => void copyAction(row, "shorten")}>Keep {count} generated {count === 1 ? "question" : "questions"}</button>}
            {row.artifact && <button className="button primary small" type="button" disabled={Boolean(launchingId)} onClick={() => void launch(row)}>
              <Play size={14} aria-hidden="true" />
              {launchingId === row.id ? "Opening…" : "Start"}
            </button>}
            {build?.status === "building" && (running
              ? <button className="button secondary small" type="button" disabled={pausingId === row.id} onClick={() => void pauseBuild(row)}><Pause size={14} aria-hidden="true" />{pausingId === row.id ? "Pausing…" : "Pause"}</button>
              : <button className="button secondary small" type="button" disabled={Boolean(busy || activeId) || waiting || !availability?.available} onClick={() => void resume(row)}>{waiting ? "Waiting…" : "Continue"}</button>)}
            {build?.status === "paused" && (running
              ? <button className="button secondary small" type="button" onClick={() => void pauseBuild(row)}><Pause size={14} aria-hidden="true" />Pause</button>
              : <button className="button secondary small" type="button" disabled={Boolean(busy || activeId) || waiting || !availability?.available} onClick={() => void resume(row)}>{waiting ? "Waiting…" : "Retry"}</button>)}
            {!row.artifact && !row.continuation && Boolean(row.settings) && <button className="button secondary small" type="button" disabled={Boolean(busy || activeId) || !availability?.available} onClick={() => void retryStart(row)}>{busy === row.id ? "Starting…" : "Retry start"}</button>}
            <button className="icon-button ghost is-danger" type="button" aria-label={`Remove ${row.title}`} title="Remove" disabled={Boolean(busy) || Boolean(launchingId)} onClick={() => setDeleteTarget(row)}>
              <Trash2 size={15} aria-hidden="true" />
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
