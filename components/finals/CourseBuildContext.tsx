"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import { courseApi } from "@/lib/finals/links";
import { isProviderRetryPause, providerRetryDeadline } from "@/lib/finals/custom-types";
import type { CustomSettings, CustomSummary, ProviderProgress } from "@/lib/finals/custom-types";
import type { Attempt, Question } from "@/lib/finals/types";
import {
  deleteGuestAI, getGuestAI, guestAILease, listGuestAI, putGuestAI,
  saveGuestAIResponse, setGuestAIManualPause, type GuestAIRecord,
} from "@/lib/finals/guest-store";
import { attemptLink, isTransientRequestError, messageFrom, postData, readData, requestError } from "./client";

export type SignedInLibrary = {
  exams: CustomSummary[];
  more: boolean;
  calculationObjectives: string[];
  generationReady: boolean;
  corpusReady: boolean;
  generationMode: "grounded" | "hybrid";
  generationIssue?: string;
};

export type GuestBuildSummary = {
  title: string;
  status: "building" | "paused" | "ready";
  settings: CustomSettings;
  stage?: "drafting" | "verifying" | "ready";
  readyCount: number;
  calculationsReady: number;
  multipleChoiceReady: number;
  issue: string | null;
  pause?: { kind: string; retryAt?: number };
  providerProgress?: ProviderProgress;
};

export type GuestArtifactPayload = {
  version: 1;
  kind: "p2-finals-guest-exam";
  id: string;
  course: string;
  createdAt: number;
  title: string;
  settings: CustomSettings;
  questions: Question[];
};

type GuestApiResult = { id?: string; continuation?: string; build: GuestBuildSummary; artifact?: string };

export type GuestAvailability = {
  available: boolean;
  generationReady: boolean;
  corpusReady: boolean;
  generationMode: "grounded" | "hybrid";
  calculationObjectives?: string[];
};

const customEndpoint = (course: string) => courseApi(course) + "/custom-exams";
const guestEndpoint = (course: string) => courseApi(course) + "/guest-ai";

async function customAction(course: string, payload: Record<string, unknown>, signal?: AbortSignal) {
  return readData<CustomSummary>(await fetch(customEndpoint(course), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  }));
}

async function guestPost(course: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<GuestApiResult> {
  const response = await fetch(guestEndpoint(course), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
    cache: "no-store",
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    const retryable = response.status >= 500 || [408, 429].includes(response.status) ||
      !response.headers.get("content-type")?.toLowerCase().includes("application/json");
    throw requestError(
      response.ok ? "The AI service returned an unreadable response." : "Could not connect to the study service. Reload and try again.",
      response.status,
      retryable,
    );
  }
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : "The AI request could not be completed.";
    throw requestError(message, response.status, response.status >= 500 || [408, 429].includes(response.status));
  }
  if (response.status === 202) {
    const retryAfter = body && typeof body === "object" && "retryAfterMs" in body && typeof body.retryAfterMs === "number"
      ? body.retryAfterMs : 1_000;
    throw requestError("Another tab is updating this build.", 202, true, retryAfter);
  }
  return body as GuestApiResult;
}

export function decodeGuestArtifact(token: string): GuestArtifactPayload {
  const body = token.split(".", 1)[0];
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error("This saved exam could not be opened.");
  const binary = atob(body.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - body.length % 4) % 4));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<GuestArtifactPayload>;
  if (
    value.version !== 1 || value.kind !== "p2-finals-guest-exam" || typeof value.id !== "string" ||
    typeof value.course !== "string" || typeof value.title !== "string" || !value.settings ||
    !Array.isArray(value.questions) || !value.questions.length
  ) {
    throw new Error("This saved exam has an unsupported format.");
  }
  return value as GuestArtifactPayload;
}

function useBeforeUnloadWarning(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [active]);
}

type BannerState = {
  title: string;
  readyCount: number;
  total: number;
  retrying: boolean;
  pausing: boolean;
  onPause: () => void;
};

const BannerContext = createContext<BannerState | null>(null);

export type SignedInBuildContextValue = {
  library: SignedInLibrary | undefined;
  active: { id: string; revision: number } | undefined;
  running: CustomSummary | undefined;
  ready: CustomSummary | undefined;
  busy: string | undefined;
  error: string;
  setError: (message: string) => void;
  now: number;
  createBuild: (id: string, title: string, settings: CustomSettings) => Promise<boolean>;
  manage: (row: CustomSummary, operation: "resume" | "pause" | "start") => Promise<void>;
  copyAction: (row: CustomSummary, operation: "shorten" | "replace", number?: number) => Promise<void>;
  deleteExam: (row: CustomSummary) => Promise<void>;
  renameExam: (id: string, nextTitle: string) => Promise<void>;
  loadMore: () => Promise<void>;
  retryLoad: () => void;
};

const SignedInBuildContext = createContext<SignedInBuildContextValue | null>(null);

export function useSignedInBuild() {
  const ctx = useContext(SignedInBuildContext);
  if (!ctx) throw new Error("useSignedInBuild must be used within CourseBuildProvider");
  return ctx;
}

export type GuestBuildContextValue = {
  rows: GuestAIRecord[];
  availability: GuestAvailability | undefined;
  activeId: string;
  current: GuestAIRecord | undefined;
  recent: GuestAIRecord | undefined;
  recentBuild: GuestBuildSummary | undefined;
  pausingId: string;
  busy: string;
  error: string;
  setError: (message: string) => void;
  clock: number;
  createBuild: (cleanTitle: string, settings: CustomSettings) => Promise<boolean>;
  resume: (row: GuestAIRecord) => Promise<void>;
  pauseBuild: (row: GuestAIRecord) => Promise<void>;
  retryStart: (row: GuestAIRecord) => Promise<void>;
  copyAction: (row: GuestAIRecord, operation: "shorten" | "replace", number?: number) => Promise<void>;
  remove: (row: GuestAIRecord) => Promise<void>;
  retryAvailability: () => void;
};

const GuestBuildContext = createContext<GuestBuildContextValue | null>(null);

export function useGuestBuild() {
  const ctx = useContext(GuestBuildContext);
  if (!ctx) throw new Error("useGuestBuild must be used within CourseBuildProvider");
  return ctx;
}

function SignedInBuildProvider({ course, children }: { course: string; children: ReactNode }) {
  const [library, setLibrary] = useState<SignedInLibrary>();
  const [active, setActive] = useState<{ id: string; revision: number }>();
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [created, setCreated] = useState<string>();
  const autoStarted = useRef(new Set<string>());
  const libraryRef = useRef<SignedInLibrary | undefined>(undefined);

  useEffect(() => { libraryRef.current = library; }, [library]);
  useBeforeUnloadWarning(Boolean(active));

  const running = useMemo(() => library?.exams.find(({ id }) => id === active?.id), [library, active]);
  const ready = useMemo(
    () => (created ? library?.exams.find(({ id, status }) => id === created && status === "ready") : undefined),
    [created, library],
  );

  useEffect(() => {
    const controller = new AbortController();
    void fetch(customEndpoint(course), { signal: controller.signal, cache: "no-store" })
      .then(readData<SignedInLibrary>)
      .then((data) => { setLibrary(data); })
      .catch((cause) => { if (!controller.signal.aborted) setError(messageFrom(cause)); });
    return () => controller.abort();
  }, [course, reload]);

  useEffect(() => {
    const online = () => { autoStarted.current.clear(); setReload((value) => value + 1); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);

  const record = useCallback((row: CustomSummary) => {
    setNow(Date.now());
    setLibrary((before) => {
      if (!before || before.exams.some(({ id, revision }) => id === row.id && revision > row.revision)) return before;
      return {
        ...before,
        exams: [row, ...before.exams.filter(({ id }) => id !== row.id)].sort((a, b) => b.updatedAt - a.updatedAt),
      };
    });
  }, []);

  useEffect(() => {
    if (active || busy || library?.generationReady !== true) return;
    const candidate = library.exams.find(({ id, status, pause }) => !autoStarted.current.has(id) &&
      (status === "building" || (status === "paused" && isProviderRetryPause(pause))));
    if (candidate) {
      autoStarted.current.add(candidate.id);
      setActive({ id: candidate.id, revision: candidate.revision });
    }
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
    if (!active || library?.generationReady === false) return;
    const owner = new AbortController();
    async function advance({ id, revision }: NonNullable<typeof active>) {
      let retries = 0;
      let progress = -1;
      let row = libraryRef.current?.exams.find((item) => item.id === id);
      const wait = (ms: number) => new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); owner.signal.removeEventListener("abort", finish); resolve(); };
        const timer = setTimeout(finish, Math.min(ms, 2_147_000_000));
        owner.signal.addEventListener("abort", finish, { once: true });
      });
      while (!owner.signal.aborted) {
        try {
          if (row?.status === "paused") {
            if (!isProviderRetryPause(row.pause) || retries >= 3) break;
            const retryAt = providerRetryDeadline(row.pause);
            await wait(Math.max(1_000 * 2 ** retries, (retryAt ?? 0) - Date.now()));
            if (owner.signal.aborted) break;
            retries++;
            row = await customAction(course, { action: "resume", id, automatic: true }, owner.signal);
            record(row);
            revision = row.revision;
            if (row.status !== "building") break;
          }
          row = await customAction(course, { action: "advance", id, revision }, owner.signal);
          if (owner.signal.aborted) break;
          record(row);
          setError("");
          if (row.leaseBusy) {
            setError("Another tab is updating this exam. Checking saved progress…");
            await wait(row.retryAfterMs ?? 1_000);
            continue;
          }
          revision = row.revision;
          if (row.readyCount > progress) { progress = row.readyCount; retries = 0; }
          if (row.status === "ready") break;
          if (row.status === "building") await wait(650);
        } catch (cause) {
          if (owner.signal.aborted) break;
          if (isTransientRequestError(cause) && retries++ < 3) {
            setError("Checking saved progress…");
            await wait(1_000 * 2 ** retries);
            continue;
          }
          setError(messageFrom(cause));
          break;
        }
      }
      if (!owner.signal.aborted) setActive(undefined);
    }
    void advance(active);
    return () => owner.abort();
  }, [active, course, library?.generationReady, record]);

  const createBuild = useCallback(async (id: string, title: string, settings: CustomSettings) => {
    if (busy || active || !library?.generationReady) return false;
    setBusy("create");
    setError("");
    try {
      const row = await customAction(course, { action: "create", id, title, settings });
      record(row);
      setCreated(row.id);
      if (row.status === "building") {
        autoStarted.current.add(row.id);
        setActive({ id: row.id, revision: row.revision });
      }
      return true;
    } catch (cause) {
      setError(messageFrom(cause));
      return false;
    } finally {
      setBusy(undefined);
    }
  }, [active, busy, course, library?.generationReady, record]);

  const manage = useCallback(async (row: CustomSummary, operation: "resume" | "pause" | "start") => {
    if (busy || (operation === "resume" && (active || library?.generationReady === false))) return;
    setError("");
    setBusy(row.id);
    if (operation === "pause") {
      autoStarted.current.add(row.id);
      if (active?.id === row.id) setActive(undefined);
    }
    try {
      if (operation === "start") {
        const attempt = await postData<Attempt>(course, {
          action: "start",
          id: crypto.randomUUID(),
          mode: row.settings.mode,
          customExamId: row.id,
          minutes: row.settings.minutes,
        });
        location.assign(attemptLink(course, attempt.id));
        return;
      }
      const updated = await customAction(course, { action: operation, id: row.id, revision: row.revision });
      record(updated);
      if (operation === "resume" && updated.status === "building") {
        autoStarted.current.add(updated.id);
        setCreated(updated.id);
        setActive({ id: updated.id, revision: updated.revision });
      }
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(undefined);
    }
  }, [active, busy, course, library?.generationReady, record]);

  const copyAction = useCallback(async (row: CustomSummary, operation: "shorten" | "replace", number?: number) => {
    if (busy || active) return;
    setBusy(row.id);
    setError("");
    try {
      const copy = await customAction(course, {
        action: operation, id: row.id, revision: row.revision, ...(number ? { number } : {}),
      });
      record(copy);
      setCreated(copy.id);
      if (copy.status === "building") {
        autoStarted.current.add(copy.id);
        setActive({ id: copy.id, revision: copy.revision });
      }
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(undefined);
    }
  }, [active, busy, course, record]);

  const deleteExam = useCallback(async (row: CustomSummary) => {
    const { id, revision } = row;
    await readData<{ deleted: boolean }>(await fetch(customEndpoint(course), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", id, revision }),
    }));
    setLibrary((before) => before && { ...before, exams: before.exams.filter((item) => item.id !== id) });
    setCreated((current) => (current === id ? undefined : current));
    setError("");
  }, [course]);

  const renameExam = useCallback(async (id: string, nextTitle: string) => {
    const updated = await customAction(course, { action: "rename", id, title: nextTitle });
    record(updated);
  }, [course, record]);

  const loadMore = useCallback(async () => {
    if (!library || busy) return;
    setBusy("more");
    setError("");
    try {
      const next = await readData<SignedInLibrary>(await fetch(customEndpoint(course) + "?offset=" + library.exams.length, { cache: "no-store" }));
      setLibrary((current) => current ? {
        ...next,
        exams: [...current.exams, ...next.exams.filter((row) => !current.exams.some(({ id }) => id === row.id))],
      } : next);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(undefined);
    }
  }, [busy, course, library]);

  const retryLoad = useCallback(() => {
    setError("");
    setReload((value) => value + 1);
  }, []);

  const banner = useMemo<BannerState | null>(() => {
    if (!running) return null;
    return {
      title: running.title,
      readyCount: running.readyCount,
      total: running.settings.total,
      retrying: running.status === "paused",
      pausing: busy === running.id,
      onPause: () => { void manage(running, "pause"); },
    };
  }, [busy, manage, running]);

  const value = useMemo<SignedInBuildContextValue>(() => ({
    library, active, running, ready, busy, error, setError, now,
    createBuild, manage, copyAction, deleteExam, renameExam, loadMore, retryLoad,
  }), [active, busy, copyAction, createBuild, deleteExam, error, library, loadMore, manage, now, ready, renameExam, retryLoad, running]);

  return (
    <SignedInBuildContext.Provider value={value}>
      <BannerContext.Provider value={banner}>{children}</BannerContext.Provider>
    </SignedInBuildContext.Provider>
  );
}

function GuestBuildProvider({ course, children }: { course: string; children: ReactNode }) {
  const [rows, setRows] = useState<GuestAIRecord[]>([]);
  const [availability, setAvailability] = useState<GuestAvailability>();
  const [availabilityReload, setAvailabilityReload] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [activeId, setActiveId] = useState("");
  const [pausingId, setPausingId] = useState("");
  const [recentId, setRecentId] = useState("");
  const [clock, setClock] = useState(Date.now);
  const controller = useRef<AbortController | undefined>(undefined);
  const pauseRequested = useRef(false);
  const autoStarted = useRef(new Set<string>());
  const refresh = useCallback(async () => { setRows(await listGuestAI(course)); }, [course]);
  const current = useMemo(() => rows.find((row) => row.id === activeId), [rows, activeId]);
  const recent = current ?? rows.find((row) => row.id === recentId);
  const recentBuild = recent?.build as GuestBuildSummary | undefined;
  const currentRef = useRef<GuestAIRecord | undefined>(undefined);

  useEffect(() => { currentRef.current = current; }, [current]);
  useBeforeUnloadWarning(Boolean(activeId));

  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    void fetch(guestEndpoint(course), { cache: "no-store", signal: ctrl.signal }).then(async (response) => {
      const data = await response.json() as GuestAvailability & { error?: string };
      if (!response.ok) throw new Error(data.error || "AI exam generation is unavailable.");
      if (alive) setAvailability(data);
    }).catch((cause) => {
      if (alive && !ctrl.signal.aborted) setError(cause instanceof Error ? cause.message : "AI exam generation is unavailable.");
    });
    void listGuestAI(course).then((items) => { if (alive) setRows(items); })
      .catch((cause) => { if (alive) setError(cause instanceof Error ? cause.message : "Browser storage is unavailable."); });
    return () => { alive = false; ctrl.abort(); };
  }, [course, refresh, availabilityReload]);

  useEffect(() => {
    if (activeId || busy || !availability?.available) return;
    const candidate = rows.find((row) => !autoStarted.current.has(row.id) && !row.manualPause && row.continuation &&
      (row.status === "building" || (row.status === "paused" && isProviderRetryPause((row.build as GuestBuildSummary | undefined)?.pause))));
    if (candidate) {
      autoStarted.current.add(candidate.id);
      pauseRequested.current = false;
      setActiveId(candidate.id);
    }
  }, [activeId, availability, busy, rows]);

  useEffect(() => {
    const online = () => { autoStarted.current.clear(); setAvailabilityReload((value) => value + 1); void refresh(); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [refresh]);

  useEffect(() => () => controller.current?.abort(), []);

  const saveResponse = useCallback(async (row: GuestAIRecord, result: GuestApiResult) => {
    const next: GuestAIRecord = {
      ...row,
      updatedAt: Date.now(),
      build: result.build,
      status: result.build.status,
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

  const step = useCallback(async (row: GuestAIRecord, action: "advance" | "resume") => {
    if (!row.continuation) throw new Error("This draft expired. Remove it and start a fresh exam.");
    const pending = row.pendingStep?.action === action
      ? row.pendingStep : { id: crypto.randomUUID(), action, createdAt: Date.now() };
    const expected = row.pendingStep?.id === pending.id ? row : { ...row, pendingStep: pending };
    if (expected !== row) await putGuestAI(expected);
    try {
      const result = await guestPost(course, { action, continuation: row.continuation, stepId: pending.id }, controller.current?.signal);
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
    const owner = new AbortController();
    controller.current = owner;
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
            const pause = (row.build as GuestBuildSummary | undefined)?.pause;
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
          const readyCount = (row.build as GuestBuildSummary | undefined)?.readyCount ?? 0;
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
    void locked()
      .catch((cause) => { if (!owner.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not continue the draft."); })
      .finally(() => { if (!owner.signal.aborted) { setActiveId(""); setPausingId(""); } });
    return () => { stopped = true; owner.abort(); if (controller.current === owner) controller.current = undefined; };
  }, [activeId, step]);

  useEffect(() => {
    const next = Math.min(...rows.flatMap(({ build }) => {
      const retryAt = providerRetryDeadline((build as GuestBuildSummary | undefined)?.pause);
      return retryAt !== undefined && retryAt > clock ? [retryAt] : [];
    }));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.max(250, Math.min(next - Date.now(), 2_147_000_000)));
    return () => clearTimeout(timer);
  }, [rows, clock]);

  const createBuild = useCallback(async (cleanTitle: string, settings: CustomSettings) => {
    if (busy || activeId || availability?.available !== true) return false;
    pauseRequested.current = false;
    setBusy("create");
    setError("");
    let draft: GuestAIRecord | undefined;
    try {
      await refresh();
      const id = crypto.randomUUID();
      setRecentId(id);
      const now = Date.now();
      const placeholder: GuestAIRecord = { id, course, title: cleanTitle, createdAt: now, updatedAt: now, status: "starting", settings };
      await putGuestAI(placeholder);
      draft = placeholder;
      setRows((previous) => [placeholder, ...previous]);
      const result = await guestPost(course, { action: "create", id, title: cleanTitle, settings });
      const row = await saveResponse(placeholder, result);
      if (row.status === "building") {
        autoStarted.current.add(row.id);
        setActiveId(row.id);
      }
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not start AI exam generation.";
      setError(message);
      if (draft) {
        const failed: GuestAIRecord = { ...draft, status: "error", lastError: message, updatedAt: Date.now() };
        try { await putGuestAI(failed); setRows((previous) => previous.map((row) => row.id === failed.id ? failed : row)); } catch {}
      }
      return false;
    } finally {
      setBusy("");
    }
  }, [activeId, availability?.available, busy, course, refresh, saveResponse]);

  const resume = useCallback(async (row: GuestAIRecord) => {
    if (busy || activeId || availability?.available !== true) return;
    setRecentId(row.id);
    setBusy(row.id);
    setError("");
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not resume AI exam generation.");
    } finally {
      setBusy("");
    }
  }, [activeId, availability?.available, busy, step]);

  const retryStart = useCallback(async (row: GuestAIRecord) => {
    if (!row.settings || busy || activeId || availability?.available !== true) return;
    setRecentId(row.id);
    setBusy(row.id);
    setError("");
    try {
      const result = await guestPost(course, { action: "create", id: row.id, title: row.title, settings: row.settings });
      const updated = await saveResponse(row, result);
      if (updated.status === "building") {
        autoStarted.current.add(row.id);
        setActiveId(row.id);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not restart this AI exam draft.";
      setError(message);
      const failed = { ...row, status: "error", lastError: message, updatedAt: Date.now() };
      try { await putGuestAI(failed); setRows((previous) => previous.map((item) => item.id === row.id ? failed : item)); } catch {}
    } finally {
      setBusy("");
    }
  }, [activeId, availability?.available, busy, course, saveResponse]);

  const copyAction = useCallback(async (row: GuestAIRecord, operation: "shorten" | "replace", number?: number) => {
    if (busy || activeId) return;
    setBusy(row.id);
    setError("");
    try {
      const result = await guestPost(
        course,
        operation === "shorten" ? { action: operation, continuation: row.continuation } : { action: operation, artifact: row.artifact, number },
      );
      if (!result.id) throw new Error("The new exam did not return an ID.");
      const now = Date.now();
      const copy: GuestAIRecord = {
        id: result.id, course, title: result.build.title, createdAt: now, updatedAt: now,
        status: result.build.status, settings: result.build.settings, build: result.build,
        continuation: result.continuation, artifact: result.artifact,
      };
      await putGuestAI(copy);
      setRows((previous) => [copy, ...previous]);
      setRecentId(copy.id);
      if (copy.status === "building") {
        autoStarted.current.add(copy.id);
        setActiveId(copy.id);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create a copy.");
    } finally {
      setBusy("");
    }
  }, [activeId, busy, course]);

  const remove = useCallback(async (row: GuestAIRecord) => {
    if (activeId === row.id) setActiveId("");
    if (row.continuation) await guestPost(course, { action: "delete", continuation: row.continuation }).catch(() => undefined);
    await deleteGuestAI(row.id);
    setRows((previous) => previous.filter(({ id }) => id !== row.id));
    setRecentId((prev) => (prev === row.id ? "" : prev));
  }, [activeId, course]);

  const pauseBuild = useCallback(async (row: GuestAIRecord) => {
    pauseRequested.current = true;
    setPausingId(row.id);
    setError("");
    try {
      const saved = await setGuestAIManualPause(row.id, true);
      if (saved) setRows((items) => items.map((item) => item.id === saved.id ? saved : item));
      controller.current?.abort();
      setActiveId("");
      if (row.continuation) {
        const result = await guestPost(course, { action: "pause", continuation: row.continuation });
        await saveResponse(saved ?? row, result);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save pause.");
    } finally {
      setPausingId("");
    }
  }, [course, saveResponse]);

  const retryAvailability = useCallback(() => {
    setError("");
    setAvailabilityReload((value) => value + 1);
  }, []);

  const banner = useMemo<BannerState | null>(() => {
    if (!current) return null;
    const build = current.build as GuestBuildSummary | undefined;
    const total = build?.settings.total ?? (current.settings as CustomSettings | undefined)?.total ?? 0;
    const readyCount = build?.readyCount ?? 0;
    return {
      title: current.title,
      readyCount,
      total,
      retrying: build?.status === "paused",
      pausing: pausingId === current.id,
      onPause: () => { void pauseBuild(current); },
    };
  }, [current, pauseBuild, pausingId]);

  const value = useMemo<GuestBuildContextValue>(() => ({
    rows, availability, activeId, current, recent, recentBuild, pausingId, busy, error, setError, clock,
    createBuild, resume, pauseBuild, retryStart, copyAction, remove, retryAvailability,
  }), [activeId, availability, busy, clock, copyAction, createBuild, current, error, pauseBuild, pausingId, recent, recentBuild, remove, resume, retryAvailability, retryStart, rows]);

  return (
    <GuestBuildContext.Provider value={value}>
      <BannerContext.Provider value={banner}>{children}</BannerContext.Provider>
    </GuestBuildContext.Provider>
  );
}

export function CourseBuildProvider({ course, signedIn, children }: { course: string; signedIn: boolean; children: ReactNode }) {
  return signedIn
    ? <SignedInBuildProvider course={course}>{children}</SignedInBuildProvider>
    : <GuestBuildProvider course={course}>{children}</GuestBuildProvider>;
}

export function CourseBuildBanner({ onViewBuild }: { onViewBuild: () => void }) {
  const banner = useContext(BannerContext);
  if (!banner) return null;
  const pct = banner.total ? Math.min(100, Math.round((banner.readyCount / banner.total) * 100)) : 0;
  return (
    <section className="course-build-banner" role="status" aria-live="polite" aria-label="Active AI exam build">
      <div className="course-build-banner-main">
        <span className="course-build-spinner" aria-hidden="true">
          <LoaderCircle size={17} />
        </span>
        <div className="course-build-banner-copy">
          <div className="course-build-banner-headline">
            <strong>{banner.title} · {banner.readyCount} of {banner.total} questions ready</strong>
            <div
              className="progress-track course-build-progress"
              role="progressbar"
              aria-label={`${banner.title} build progress`}
              aria-valuenow={banner.readyCount}
              aria-valuemin={0}
              aria-valuemax={banner.total}
            >
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
          <p className="muted">
            {banner.retrying
              ? "Paused briefly — retrying automatically while you browse."
              : "Keeps building while you browse Review or Materials."}
          </p>
        </div>
      </div>
      <div className="course-build-banner-actions">
        <button
          type="button"
          className="button secondary small"
          disabled={banner.pausing}
          onClick={banner.onPause}
        >
          {banner.pausing ? "Pausing…" : "Pause"}
        </button>
        <button type="button" className="course-build-view-link" onClick={onViewBuild}>
          View build
        </button>
      </div>
    </section>
  );
}
