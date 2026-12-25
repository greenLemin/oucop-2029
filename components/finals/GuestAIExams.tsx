"use client";

const currentTimestamp = () => Date.now();

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Info,
  Pause,
  Play,
  Sparkles,
} from "lucide-react";
import type { DocumentSummary, Objective, Question } from "@/lib/finals/types";
import type {
  CustomFocus,
  CustomSettings,
  LeaseOwner,
  ProviderProgress,
} from "@/lib/finals/custom-types";
import {
  buildProgressPercent,
  formatElapsedTime,
  formatProviderProgress,
  getClientTabId,
} from "@/lib/finals/build-progress";
import {
  buildLimits,
  isProviderRetryPause,
  providerRetryDeadline,
  selectedObjectives,
} from "@/lib/finals/custom-types";
import { courseApi } from "@/lib/finals/links";
import {
  listGuestAI,
  getGuestAI,
  putGuestAI,
  deleteGuestAI,
  saveGuestAIResponse,
  setGuestAIManualPause,
  guestAILease,
  type GuestAIRecord,
} from "@/lib/finals/guest-store";
import {
  isObservableGuestDraft,
  observeGuestDraftOnce,
  runWithGuestBuildLock,
} from "./guest-ai-lock";
import { isTransientRequestError, requestError } from "./client";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";
import { ExamBlueprint } from "./ExamBlueprint";
import { ExamBuilderControls } from "./ExamBuilderControls";
import {
  ReplaceQuestionDialog,
  SavedExamMenu,
  type SavedExamMenuItem,
} from "./SavedExamActions";

type Build = {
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
type ArtifactPayload = {
  version: 1;
  kind: "p2-finals-guest-exam";
  id: string;
  course: string;
  createdAt: number;
  title: string;
  settings: CustomSettings;
  questions: Question[];
};
type ApiResult = {
  id?: string;
  continuation?: string;
  build: Build;
  artifact?: string;
};
type Availability = {
  available: boolean;
  generationReady: boolean;
  corpusReady: boolean;
  generationMode: "grounded" | "hybrid";
  calculationObjectives?: string[];
};

const endpoint = (course: string) => courseApi(course) + "/guest-ai";

function scopeLabel(focus?: CustomFocus) {
  if (!focus || focus.kind === "all") return "All materials";
  const label = focus.kind === "lectures" ? "lecture" : "objective";
  return focus.ids.length + " " + label + (focus.ids.length === 1 ? "" : "s");
}

async function post(
  course: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ApiResult> {
  const response = await fetch(endpoint(course), {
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
    const retryable =
      response.status >= 500 ||
      [408, 429].includes(response.status) ||
      !response.headers
        .get("content-type")
        ?.toLowerCase()
        .includes("application/json");
    throw requestError(
      response.ok
        ? "The AI service returned an unreadable response."
        : "Could not connect to the study service. Reload and try again.",
      response.status,
      retryable,
    );
  }
  if (!response.ok) {
    const message =
      body &&
      typeof body === "object" &&
      "error" in body &&
      typeof body.error === "string"
        ? body.error
        : "The AI request could not be completed.";
    throw requestError(
      message,
      response.status,
      response.status >= 500 || [408, 429].includes(response.status),
    );
  }
  if (response.status === 202) {
    const retryAfter =
      body &&
      typeof body === "object" &&
      "retryAfterMs" in body &&
      typeof body.retryAfterMs === "number"
        ? body.retryAfterMs
        : 1_000;
    const leaseOwner: LeaseOwner =
      body &&
      typeof body === "object" &&
      "leaseOwner" in body &&
      body.leaseOwner === "self"
        ? "self"
        : "other";
    const message =
      leaseOwner === "self"
        ? "Reconnecting to your build in progress. Saved questions are safe."
        : "Another tab is updating this build. Checking saved progress…";
    throw requestError(message, 202, true, retryAfter, leaseOwner);
  }
  return body as ApiResult;
}

function decodeArtifact(token: string): ArtifactPayload {
  const body = token.split(".", 1)[0];
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body))
    throw new Error("This saved exam could not be opened.");
  const binary = atob(
    body.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (body.length % 4)) % 4),
  );
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const value = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as Partial<ArtifactPayload>;
  if (
    value.version !== 1 ||
    value.kind !== "p2-finals-guest-exam" ||
    typeof value.id !== "string" ||
    typeof value.course !== "string" ||
    typeof value.title !== "string" ||
    !value.settings ||
    !Array.isArray(value.questions) ||
    !value.questions.length
  )
    throw new Error("This saved exam has an unsupported format.");
  return value as ArtifactPayload;
}

function pct(value: number, total: number) {
  return buildProgressPercent(value, total);
}

export function GuestAIExams({
  course,
  objectives,
  documents = [],
  coverage = [],
  customOnly,
  onLaunch,
  onPremade,
}: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  coverage?: { id: string; answered: number; correct: number }[];
  customOnly?: boolean;
  onLaunch: (
    title: string,
    questions: Question[],
    settings: CustomSettings,
    guestAIId: string,
  ) => Promise<void>;
  onPremade?: () => void;
}) {
  const [rows, setRows] = useState<GuestAIRecord[]>([]);
  const [availability, setAvailability] = useState<Availability>();
  const [availabilityReload, setAvailabilityReload] = useState(0);
  const [title, setTitle] = useState("");
  const [extras, setExtras] = useState<
    Pick<CustomSettings, "difficulty" | "documentIds" | "preset">
  >({});
  const [total, setTotal] = useState(5);
  const [calculations, setCalculations] = useState(0);
  const [scope, setScope] = useState<CustomFocus["kind"]>("all");
  const [focusIds, setFocusIds] = useState<string[]>([]);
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
  const [mode, setMode] = useState<CustomSettings["mode"]>("exam");
  const [minutes, setMinutes] = useState("");
  const [error, setError] = useState("");
  const [leaseStatus, setLeaseStatus] = useState<LeaseOwner | null>(null);
  const [stalled, setStalled] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [busy, setBusy] = useState("");
  const [activeId, setActiveId] = useState("");
  const [pausingId, setPausingId] = useState("");
  const [launchingId, setLaunchingId] = useState("");
  const [recentId, setRecentId] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<GuestAIRecord | null>(null);
  const [replaceTarget, setReplaceTarget] = useState<GuestAIRecord | null>(
    null,
  );
  const [clock, setClock] = useState(Date.now);
  const controller = useRef<AbortController | undefined>(undefined);
  const pauseRequested = useRef(false);
  const autoStarted = useRef(new Set<string>());
  const refresh = useCallback(async () => {
    setRows(await listGuestAI(course));
  }, [course]);
  const current = useMemo(
    () => rows.find((row) => row.id === activeId),
    [rows, activeId],
  );
  const recent = current ?? rows.find((row) => row.id === recentId);
  const currentBuild = current?.build as Build | undefined;
  const recentBuild = recent?.build as Build | undefined;
  const recentRetryAt = providerRetryDeadline(recentBuild?.pause);
  const stalledRow = useMemo(
    () => (stalled ? rows.find((row) => row.id === stalled.id) : undefined),
    [rows, stalled],
  );
  const stalledBuild = stalledRow?.build as Build | undefined;
  const stalledReadyCount = stalledBuild?.readyCount ?? 0;
  const stalledCanShorten = Boolean(
    stalledRow &&
    !stalledRow.artifact &&
    stalledRow.continuation &&
    stalledBuild &&
    stalledBuild.status !== "ready" &&
    stalledReadyCount > 0,
  );
  const stalledRetryAt = providerRetryDeadline(stalledBuild?.pause);
  const stalledWaiting = stalledRetryAt !== undefined && stalledRetryAt > clock;
  const focus = useMemo<CustomFocus>(
    () => (scope === "all" ? { kind: "all" } : { kind: scope, ids: focusIds }),
    [scope, focusIds],
  );
  const selected = useMemo(
    () => selectedObjectives(objectives, focus),
    [objectives, focus],
  );
  const { questionLimit } = buildLimits(selected, customOnly);
  const selectionValid =
    selected.length > 0 && (scope === "all" || focusIds.length > 0);
  const calculationObjectives = availability?.calculationObjectives ?? [];
  const canCalculate =
    !customOnly &&
    selected.some(({ id }) => calculationObjectives.includes(id));
  const boundedTotal = Math.max(1, Math.min(total, questionLimit));
  const effectiveCalculations = canCalculate
    ? Math.max(0, Math.min(calculations, boundedTotal))
    : 0;
  const currentRef = useRef<GuestAIRecord | undefined>(undefined);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  function markCustomPreset() {
    setExtras((current) =>
      current.preset === "custom" ? current : { ...current, preset: "custom" },
    );
  }

  function toggleFocus(id: string) {
    markCustomPreset();
    setFocusIds((before) =>
      before.includes(id)
        ? before.filter((value) => value !== id)
        : [...before, id],
    );
  }

  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    void fetch(endpoint(course), { cache: "no-store", signal: ctrl.signal })
      .then(async (response) => {
        const data = (await response.json()) as Availability & {
          error?: string;
        };
        if (!response.ok)
          throw new Error(data.error || "AI exam generation is unavailable.");
        if (alive) setAvailability(data);
      })
      .catch((cause) => {
        if (alive && !ctrl.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : "AI exam generation is unavailable.",
          );
      });
    void listGuestAI(course)
      .then((items) => {
        if (alive) setRows(items);
      })
      .catch((cause) => {
        if (alive)
          setError(
            cause instanceof Error
              ? cause.message
              : "Browser storage is unavailable.",
          );
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [course, refresh, availabilityReload]);

  useEffect(() => {
    if (activeId || busy || !availability?.available) return;
    const candidate = rows.find(
      (row) =>
        !autoStarted.current.has(row.id) &&
        !row.manualPause &&
        row.continuation &&
        (row.status === "building" ||
          (row.status === "paused" &&
            isProviderRetryPause((row.build as Build | undefined)?.pause))),
    );
    if (candidate) {
      autoStarted.current.add(candidate.id);
      pauseRequested.current = false;
      setActiveId(candidate.id);
    }
  }, [activeId, availability, busy, rows]);

  useEffect(() => {
    const online = () => {
      autoStarted.current.clear();
      setAvailabilityReload((value) => value + 1);
      void refresh();
    };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, [refresh]);

  useEffect(() => () => controller.current?.abort(), []);
  const saveResponse = useCallback(
    async (row: GuestAIRecord, result: ApiResult) => {
      const next: GuestAIRecord = {
        ...row,
        updatedAt: Date.now(),
        build: result.build,
        status: result.build.status,
        pendingStep: undefined,
        ...(result.continuation
          ? { continuation: result.continuation }
          : { continuation: undefined }),
        ...(result.artifact ? { artifact: result.artifact } : {}),
      };
      const saved = await saveGuestAIResponse(row, next);
      if (!saved) throw new Error("This draft was removed in another tab.");
      setClock(Date.now());
      setRows((previous) =>
        [saved, ...previous.filter((item) => item.id !== saved.id)].sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
      );
      return saved;
    },
    [],
  );

  const create = async () => {
    if (busy || activeId || availability?.available !== true || !selectionValid)
      return;
    pauseRequested.current = false;
    setBusy("create");
    setError("");
    setStalled(null);
    setLeaseStatus(null);
    let draft: GuestAIRecord | undefined;
    try {
      await refresh();
      const settings: CustomSettings = {
        ...extras,
        total: boundedTotal,
        multipleChoice: boundedTotal - effectiveCalculations,
        calculations: effectiveCalculations,
        focus,
        mode,
        ...(minutes ? { minutes: Number(minutes) } : {}),
      };
      const cleanTitle =
        title.trim() || "AI practice exam · " + new Date().toLocaleDateString();
      const id = crypto.randomUUID();
      setRecentId(id);
      const now = Date.now();
      const placeholder: GuestAIRecord = {
        id,
        course,
        title: cleanTitle,
        createdAt: now,
        updatedAt: now,
        status: "starting",
        settings,
      };
      await putGuestAI(placeholder);
      draft = placeholder;
      setRows((previous) => [placeholder, ...previous]);
      const result = await post(course, {
        action: "create",
        id,
        title: cleanTitle,
        settings,
      });
      const row = await saveResponse(placeholder, result);
      setTitle("");
      if (row.status === "building") {
        autoStarted.current.add(row.id);
        setActiveId(row.id);
      }
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : "Could not start AI exam generation.";
      setError(message);
      if (draft) {
        const failed: GuestAIRecord = {
          ...draft,
          status: "error",
          lastError: message,
          updatedAt: Date.now(),
        };
        try {
          await putGuestAI(failed);
          setRows((previous) =>
            previous.map((row) => (row.id === failed.id ? failed : row)),
          );
        } catch {}
      }
    } finally {
      setBusy("");
    }
  };

  const step = useCallback(
    async (row: GuestAIRecord, action: "advance" | "resume") => {
      if (!row.continuation)
        throw new Error(
          "This draft expired. Remove it and start a fresh exam.",
        );
      const pending =
        row.pendingStep?.action === action
          ? row.pendingStep
          : { id: crypto.randomUUID(), action, createdAt: Date.now() };
      const expected =
        row.pendingStep?.id === pending.id
          ? row
          : { ...row, pendingStep: pending };
      if (expected !== row) await putGuestAI(expected);
      try {
        const result = await post(
          course,
          {
            action,
            continuation: row.continuation,
            stepId: pending.id,
            clientTabId: getClientTabId(),
          },
          controller.current?.signal,
        );
        return saveResponse(expected, result);
      } catch (cause) {
        if (
          cause &&
          typeof cause === "object" &&
          "status" in cause &&
          cause.status === 409
        ) {
          const latest = await getGuestAI(row.id);
          if (latest) await putGuestAI({ ...latest, pendingStep: undefined });
        }
        throw cause;
      }
    },
    [course, saveResponse],
  );

  useEffect(() => {
    if (!activeId) return;
    const startedAt = Date.now();
    const tick = () =>
      setElapsedSeconds(
        Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
      );
    const reset = window.setTimeout(tick, 0);
    const interval = window.setInterval(tick, 1_000);
    return () => {
      window.clearTimeout(reset);
      window.clearInterval(interval);
    };
  }, [activeId]);

  useEffect(() => {
    const initial = currentRef.current;
    if (!activeId || !initial?.continuation || initial.manualPause) return;
    const owner = new AbortController();
    controller.current = owner;
    let stopped = false;
    const leaseOwner = crypto.randomUUID();
    const hasWebLocks =
      typeof navigator !== "undefined" && Boolean(navigator.locks?.request);
    const useLease = !hasWebLocks;
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          owner.signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = window.setTimeout(finish, Math.min(ms, 2_147_000_000));
        owner.signal.addEventListener("abort", finish, { once: true });
      });
    const syncRow = async () => {
      const latest = await getGuestAI(activeId);
      if (stopped || owner.signal.aborted) return undefined;
      setClock(Date.now());
      if (latest) {
        setRows((items) =>
          [latest, ...items.filter((item) => item.id !== latest.id)].sort(
            (a, b) => b.updatedAt - a.updatedAt,
          ),
        );
      } else {
        setRows((items) => items.filter((item) => item.id !== activeId));
      }
      return latest;
    };
    const run = async () => {
      let row = await syncRow();
      let retries = 0;
      let progress = -1;
      let observingLocalLease = false;
      while (isObservableGuestDraft(row) && !stopped && !owner.signal.aborted) {
        try {
          if (useLease) {
            if (!(await guestAILease(row.id, leaseOwner))) {
              observingLocalLease = true;
              const observed = await observeGuestDraftOnce({
                syncRow,
                setError,
                setLeaseStatus,
                wait,
              });
              if (!observed) break;
              row = observed;
              continue;
            }
            if (observingLocalLease) {
              observingLocalLease = false;
              setLeaseStatus(null);
            }
          }
          const latest = await syncRow();
          if (!isObservableGuestDraft(latest)) break;
          row = latest;
          if (!navigator.onLine) {
            await wait(3_000);
            continue;
          }
          if (row.status === "paused") {
            const pause = (row.build as Build | undefined)?.pause;
            if (!isProviderRetryPause(pause)) break;
            if (retries >= 3) {
              setLeaseStatus(null);
              setStalled({
                id: row.id,
                message:
                  "Exam generation stalled after 3 automatic retries. Your saved questions are safe — retry the build or switch to premade exams.",
              });
              break;
            }
            await wait(
              Math.max(
                1_000 * 2 ** retries,
                (providerRetryDeadline(pause) ?? 0) - Date.now(),
              ),
            );
            if (owner.signal.aborted || (await getGuestAI(row.id))?.manualPause)
              break;
            if (useLease && !(await guestAILease(row.id, leaseOwner))) continue;
            retries++;
            row = await step(row, "resume");
            setLeaseStatus(null);
            continue;
          }
          if (row.status !== "building") break;
          row = await step(row, "advance");
          setError("");
          setLeaseStatus(null);
          setStalled((before) => (before?.id === row?.id ? null : before));
          const readyCount = (row.build as Build | undefined)?.readyCount ?? 0;
          if (readyCount > progress) {
            progress = readyCount;
            retries = 0;
          }
          if (
            row.status === "ready" ||
            pauseRequested.current ||
            row.manualPause
          )
            break;
          if (row.status === "building") await wait(700);
        } catch (cause) {
          if (owner.signal.aborted) break;
          if (
            cause &&
            typeof cause === "object" &&
            "status" in cause &&
            cause.status === 202
          ) {
            const ownerKind: LeaseOwner =
              "leaseOwner" in cause && cause.leaseOwner === "self"
                ? "self"
                : "other";
            const retryAfter =
              "retryAfterMs" in cause && typeof cause.retryAfterMs === "number"
                ? cause.retryAfterMs
                : 1_500;
            setError("");
            setLeaseStatus(ownerKind);
            await wait(Math.max(1_000, Math.min(retryAfter, 2_500)));
            continue;
          }
          if (isTransientRequestError(cause)) {
            if (retries < 3) {
              retries++;
              setError("Checking saved progress…");
              const retryAfter =
                cause &&
                typeof cause === "object" &&
                "retryAfterMs" in cause &&
                typeof cause.retryAfterMs === "number"
                  ? cause.retryAfterMs
                  : undefined;
              await wait(retryAfter ?? 1_000 * 2 ** retries);
              continue;
            }
            setError("");
            setLeaseStatus(null);
            setStalled({
              id: row.id,
              message: `Exam generation stalled after 3 automatic retries (${cause instanceof Error ? cause.message : "connection error"}). Your saved questions are safe — retry the build or switch to premade exams.`,
            });
            break;
          }
          setLeaseStatus(null);
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not advance AI exam generation.",
          );
          break;
        }
      }
    };
    const locked = async () => {
      if (hasWebLocks) {
        await runWithGuestBuildLock({
          locks: navigator.locks,
          lockName: "p2-guest-build:" + activeId,
          signal: owner.signal,
          isStopped: () => stopped,
          run,
          syncRow,
          setError,
          setLeaseStatus,
          wait,
        });
      } else {
        try {
          await run();
        } finally {
          await guestAILease(activeId, leaseOwner, true);
        }
      }
    };
    void locked()
      .catch((cause) => {
        if (!owner.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not continue the draft.",
          );
      })
      .finally(() => {
        if (!owner.signal.aborted) {
          setLeaseStatus(null);
          setActiveId("");
          setPausingId("");
        }
      });
    return () => {
      stopped = true;
      owner.abort();
      if (controller.current === owner) controller.current = undefined;
    };
  }, [activeId, step]);

  useEffect(() => {
    const next = Math.min(
      ...rows.flatMap(({ build }) => {
        const retryAt = providerRetryDeadline(
          (build as Build | undefined)?.pause,
        );
        return retryAt !== undefined && retryAt > clock ? [retryAt] : [];
      }),
    );
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(250, Math.min(next - Date.now(), 2_147_000_000)),
    );
    return () => clearTimeout(timer);
  }, [rows, clock]);

  const resume = async (row: GuestAIRecord) => {
    if (busy || activeId || availability?.available !== true) return;
    setRecentId(row.id);
    setBusy(row.id);
    setError("");
    setLeaseStatus(null);
    setStalled((before) => (before?.id === row.id ? null : before));
    try {
      const unpaused = await setGuestAIManualPause(row.id, false);
      if (!unpaused) throw new Error("This draft was removed.");
      setRows((previous) =>
        previous.map((item) => (item.id === row.id ? unpaused : item)),
      );
      const resumed =
        unpaused.status === "paused"
          ? await step(unpaused, "resume")
          : unpaused;
      if (resumed.status === "ready") return;
      if (!resumed.continuation)
        throw new Error(
          "This draft expired. Remove it and start a fresh exam.",
        );
      pauseRequested.current = false;
      autoStarted.current.add(row.id);
      setActiveId(row.id);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not resume AI exam generation.",
      );
    } finally {
      setBusy("");
    }
  };

  const retryStart = async (row: GuestAIRecord) => {
    if (!row.settings || busy || activeId || availability?.available !== true)
      return;
    setRecentId(row.id);
    setBusy(row.id);
    setError("");
    try {
      const result = await post(course, {
        action: "create",
        id: row.id,
        title: row.title,
        settings: row.settings,
      });
      const updated = await saveResponse(row, result);
      if (updated.status === "building") {
        autoStarted.current.add(row.id);
        setActiveId(row.id);
      }
    } catch (cause) {
      const message =
        cause instanceof Error
          ? cause.message
          : "Could not restart this AI exam draft.";
      setError(message);
      const failed = {
        ...row,
        status: "error",
        lastError: message,
        updatedAt: currentTimestamp(),
      };
      try {
        await putGuestAI(failed);
        setRows((previous) =>
          previous.map((item) => (item.id === row.id ? failed : item)),
        );
      } catch {}
    } finally {
      setBusy("");
    }
  };

  const copyAction = async (
    row: GuestAIRecord,
    operation: "shorten" | "replace",
    number?: number,
    rethrow = false,
  ) => {
    if (busy || activeId) {
      const message =
        "Another action is in progress. Try again once it finishes.";
      if (rethrow) throw new Error(message);
      return false;
    }
    setBusy(row.id);
    setError("");
    try {
      const result = await post(
        course,
        operation === "shorten"
          ? { action: operation, continuation: row.continuation }
          : { action: operation, artifact: row.artifact, number },
      );
      if (!result.id) throw new Error("The new exam did not return an ID.");
      const now = currentTimestamp();
      const copy: GuestAIRecord = {
        id: result.id,
        course,
        title: result.build.title,
        createdAt: now,
        updatedAt: now,
        status: result.build.status,
        settings: result.build.settings,
        build: result.build,
        continuation: result.continuation,
        artifact: result.artifact,
      };
      await putGuestAI(copy);
      setRows((previous) => [copy, ...previous]);
      setRecentId(copy.id);
      if (operation === "shorten")
        setStalled((before) => (before?.id === row.id ? null : before));
      if (copy.status === "building") {
        autoStarted.current.add(copy.id);
        setActiveId(copy.id);
      }
      return true;
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not create a copy.",
      );
      if (rethrow) throw cause;
      return false;
    } finally {
      setBusy("");
    }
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
    setExtras({
      preset: settings.preset,
      difficulty: settings.difficulty,
      documentIds: settings.documentIds,
    });
    document
      .getElementById("guest-ai-title")
      ?.scrollIntoView({ behavior: "smooth" });
  };

  const launch = async (row: GuestAIRecord) => {
    if (typeof row.artifact !== "string") return;
    setLaunchingId(row.id);
    setError("");
    try {
      const artifact = decodeArtifact(row.artifact);
      if (artifact.course !== course || artifact.id !== row.id)
        throw new Error("This saved exam belongs to another course or draft.");
      await onLaunch(
        artifact.title,
        artifact.questions,
        artifact.settings,
        row.id,
      );
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not start the generated exam.",
      );
    } finally {
      setLaunchingId("");
    }
  };

  const remove = async (row: GuestAIRecord) => {
    if (activeId === row.id) setActiveId("");
    if (row.continuation)
      await post(course, {
        action: "delete",
        continuation: row.continuation,
      }).catch(() => undefined);
    await deleteGuestAI(row.id);
    setRows((previous) => previous.filter(({ id }) => id !== row.id));
  };

  const pauseBuild = async (row: GuestAIRecord) => {
    pauseRequested.current = true;
    setPausingId(row.id);
    setError("");
    setLeaseStatus(null);
    setStalled((before) => (before?.id === row.id ? null : before));
    try {
      const saved = await setGuestAIManualPause(row.id, true);
      if (saved)
        setRows((items) =>
          items.map((item) => (item.id === saved.id ? saved : item)),
        );
      controller.current?.abort();
      setActiveId("");
      if (row.continuation) {
        const result = await post(course, {
          action: "pause",
          continuation: row.continuation,
        });
        await saveResponse(saved ?? row, result);
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save pause.",
      );
    } finally {
      setPausingId("");
    }
  };

  return (
    <>
      <section
        className="panel ai-builder-panel"
        aria-labelledby="guest-ai-title"
      >
        <div className="panel-heading">
          <Sparkles size={20} aria-hidden="true" />
          <h2 id="guest-ai-title">Build an AI practice exam</h2>
        </div>
        <p>
          Generate custom questions from course materials. Drafts save in this
          browser.
        </p>
        {error && <Notice error>{error}</Notice>}
        {!availability && !error && (
          <p className="muted" role="status" style={{ marginTop: ".5rem" }}>
            Checking AI availability…
          </p>
        )}
        {!availability?.available && (availability || error) && (
          <Notice>
            AI exam generation is temporarily unavailable.{" "}
            <button
              className="inline-action"
              type="button"
              onClick={() => {
                setError("");
                setAvailabilityReload((value) => value + 1);
              }}
            >
              Try again
            </button>
            {onPremade && (
              <>
                {" "}
                ·{" "}
                <button
                  className="inline-action"
                  type="button"
                  onClick={onPremade}
                >
                  Open premade exams
                </button>
              </>
            )}
          </Notice>
        )}
        {availability?.available &&
          availability.generationMode === "hybrid" && (
            <Notice>
              Some course materials are unavailable. New exams use verified
              course sources only and may pause if evidence is missing. You can
              continue saved work.
            </Notice>
          )}
        {availability?.available && (
          <div className="form-stack ai-form">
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
                multipleChoice: boundedTotal - effectiveCalculations,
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
                setCalculations(next.calculations);
                setScope(next.focus.kind);
                setFocusIds(next.focus.kind === "all" ? [] : next.focus.ids);
                setMode(next.mode);
                setMinutes(next.minutes ? String(next.minutes) : "");
              }}
            />
            <ExamBuilderControls
              objectives={objectives}
              scope={scope}
              ids={focusIds}
              total={boundedTotal}
              calculations={effectiveCalculations}
              limit={questionLimit}
              showCalculations={canCalculate}
              onScopeChange={(nextScope) => {
                markCustomPreset();
                setScope(nextScope);
                setFocusIds([]);
              }}
              onToggleId={toggleFocus}
              onTotalChange={(nextTotal) => {
                markCustomPreset();
                setTotal(nextTotal);
                setCalculations((before) => Math.min(before, nextTotal));
              }}
              onCalculationsChange={(nextCalc) => {
                markCustomPreset();
                setCalculations(nextCalc);
              }}
            />
            <details className="builder-options">
              <summary>
                <ChevronDown
                  size={15}
                  className="accordion-chevron"
                  aria-hidden="true"
                />
                Exam settings
              </summary>
              <div className="form-stack">
                <label className="field">
                  Exam title
                  <input
                    maxLength={80}
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="AI practice exam"
                  />
                </label>
                <div className="form-pair">
                  <label className="field">
                    Feedback
                    <select
                      value={mode}
                      onChange={(event) => {
                        markCustomPreset();
                        setMode(
                          event.target.value === "study" ? "study" : "exam",
                        );
                      }}
                    >
                      <option value="exam">After submission</option>
                      <option value="study">After each question</option>
                    </select>
                  </label>
                  <label className="field">
                    Timer
                    <select
                      value={minutes}
                      onChange={(event) => {
                        markCustomPreset();
                        setMinutes(event.target.value);
                      }}
                    >
                      <option value="">Untimed</option>
                      {[15, 30, 45, 60, 75, 90, 100, 120, 180, 240].map(
                        (value) => (
                          <option key={value} value={value}>
                            {value} minutes
                          </option>
                        ),
                      )}
                    </select>
                  </label>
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
            </div>
          </div>
        )}
        <div role="status" aria-live="polite" aria-atomic="true">
          {!current && recent && recentBuild && (
            <p className="ai-progress">
              {recentBuild.status === "ready" && (
                <CheckCircle2 size={15} aria-hidden="true" />
              )}
              {recentBuild.readyCount} of {recentBuild.settings.total} questions
              ready ·{" "}
              {recentBuild.status === "ready"
                ? "Ready to start."
                : recentBuild.status === "paused"
                  ? recentRetryAt !== undefined && recentRetryAt > clock
                    ? "Retry will unlock shortly."
                    : "Saved. Retry from the draft below."
                  : "Draft saved."}
            </p>
          )}
        </div>
      </section>

      {rows.length > 0 && (
        <section
          className="ledger-section"
          style={{ marginTop: ".35rem" }}
          aria-labelledby="guest-ai-list-title"
        >
          <div className="ledger-heading">
            <div className="ledger-heading-title">
              <h3 id="guest-ai-list-title">Saved AI exams &amp; drafts</h3>
              <span className="meta-pill">{rows.length}</span>
            </div>
            <span className="count">Saved in this browser</span>
          </div>
          <div role="status" aria-live="polite">
            {current &&
              currentBuild &&
              (() => {
                const activePct = pct(
                  currentBuild.readyCount,
                  currentBuild.settings.total,
                );
                const stageText =
                  currentBuild.status === "paused" &&
                  !currentBuild.providerProgress
                    ? "Paused briefly — retrying automatically…"
                    : formatProviderProgress(
                        currentBuild.providerProgress,
                        currentBuild.stage,
                      );
                return (
                  <div className="ai-build-status">
                    <div
                      className="progress-track"
                      role="progressbar"
                      aria-label="Exam generation progress"
                      aria-valuenow={activePct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="progress-fill"
                        style={{ width: `${activePct}%` }}
                      />
                    </div>
                    <div className="ai-build-status-header">
                      <p className="ai-build-count">
                        {currentBuild.readyCount} of{" "}
                        {currentBuild.settings.total} questions ready
                      </p>
                      <span className="ai-build-timer" aria-live="off">
                        {formatElapsedTime(elapsedSeconds)}
                      </span>
                    </div>
                    <p className="ai-build-stage">{stageText}</p>
                    {leaseStatus === "self" && (
                      <div className="ai-lease-notice">
                        <Info size={16} aria-hidden="true" />
                        <span>
                          Reconnecting to your build in progress. Saved
                          questions are safe.
                        </span>
                      </div>
                    )}
                    {leaseStatus === "other" && (
                      <div className="ai-lease-notice other">
                        <AlertTriangle size={16} aria-hidden="true" />
                        <span>
                          Another tab is updating this build. Checking saved
                          progress…
                        </span>
                      </div>
                    )}
                  </div>
                );
              })()}
          </div>
          {stalled && (
            <Notice error>
              <p>
                {stalled.message}
                {stalledCanShorten && stalledBuild
                  ? ` (${stalledReadyCount} of ${stalledBuild.settings.total} ${stalledReadyCount === 1 ? "question" : "questions"} saved.)`
                  : ""}
              </p>
              <div className="notice-actions">
                {stalledRow && (
                  <button
                    type="button"
                    className="button primary"
                    disabled={
                      Boolean(busy || activeId) ||
                      stalledWaiting ||
                      !availability?.available
                    }
                    onClick={() => {
                      setStalled(null);
                      void resume(stalledRow);
                    }}
                  >
                    <Play size={15} aria-hidden="true" />
                    {stalledWaiting ? "Waiting…" : "Retry"}
                  </button>
                )}
                {stalledRow && stalledCanShorten && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={Boolean(busy || activeId)}
                    onClick={() => {
                      void copyAction(stalledRow, "shorten");
                    }}
                  >
                    Keep {stalledReadyCount} generated{" "}
                    {stalledReadyCount === 1 ? "question" : "questions"}
                  </button>
                )}
                {onPremade && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={onPremade}
                  >
                    Open premade exams
                  </button>
                )}
              </div>
            </Notice>
          )}
          <ul className="content-list">
            {rows.map((row) => {
              const build = row.build as Build | undefined;
              const count = build?.readyCount ?? 0;
              const target =
                build?.settings.total ??
                (row.settings as CustomSettings | undefined)?.total ??
                0;
              const pause = build?.pause;
              const retryAt = providerRetryDeadline(pause);
              const waiting = retryAt !== undefined && retryAt > clock;
              const running = activeId === row.id;
              const rowSettings = (build?.settings ?? row.settings) as
                CustomSettings | undefined;
              const menuItems: SavedExamMenuItem[] = [];
              if (row.artifact) {
                menuItems.push({
                  key: "fresh",
                  label: "Fresh version",
                });
                menuItems.push({
                  key: "replace",
                  label: "Replace a question",
                  disabled: Boolean(busy || activeId),
                });
              } else {
                if (
                  build &&
                  build.status !== "ready" &&
                  count > 0 &&
                  row.continuation
                ) {
                  menuItems.push({
                    key: "shorten",
                    label: `Keep ${count} generated ${count === 1 ? "question" : "questions"}`,
                    disabled: Boolean(busy || activeId),
                  });
                }
                if (rowSettings) {
                  menuItems.push({
                    key: "copy",
                    label: "Copy settings",
                  });
                }
              }
              menuItems.push({
                key: "delete",
                label: "Delete",
                tone: "danger",
                separatorBefore: menuItems.length > 0,
                disabled: Boolean(busy) || Boolean(launchingId),
              });

              const highlighted =
                row.id === recentId && build?.status === "ready";

              return (
                <li
                  className={
                    "saved-exam" + (highlighted ? " is-highlighted" : "")
                  }
                  key={row.id}
                >
                  <div className="saved-exam-row">
                    <div className="saved-exam-main">
                      <div className="saved-exam-title">
                        <strong>{row.title}</strong>
                        {build?.status === "ready" ? (
                          <span className="status-tag correct">
                            <CheckCircle2 size={12} aria-hidden="true" />
                            Ready
                          </span>
                        ) : build ? (
                          running ? (
                            <span className="status-tag building">
                              <span className="status-dot" aria-hidden="true" />
                              Building
                            </span>
                          ) : (
                            <span className="status-tag missed">
                              <Clock size={12} aria-hidden="true" />
                              {build.status === "paused" ? "Paused" : "Draft"}
                            </span>
                          )
                        ) : null}
                      </div>
                      {build ? (
                        <>
                          {build.status === "ready" && rowSettings ? (
                            <p className="muted">
                              {rowSettings.total} questions ·{" "}
                              {rowSettings.multipleChoice} multiple choice
                              {rowSettings.calculations
                                ? ` · ${rowSettings.calculations} calculations`
                                : ""}{" "}
                              · {scopeLabel(rowSettings.focus)}
                            </p>
                          ) : (
                            <p className="muted">
                              {build.status === "ready"
                                ? `${target} questions ready`
                                : `${count} of ${target} questions ready`}
                            </p>
                          )}
                          {build.status !== "ready" && !running && (
                            <div
                              className="build-progress"
                              style={{ marginTop: ".35rem" }}
                            >
                              <div
                                className="progress-track"
                                role="progressbar"
                                aria-label={`${count} of ${target} questions ready`}
                                aria-valuenow={pct(count, target)}
                                aria-valuemin={0}
                                aria-valuemax={100}
                              >
                                <div
                                  className="progress-fill info"
                                  style={{ width: `${pct(count, target)}%` }}
                                />
                              </div>
                            </div>
                          )}
                          {build.status !== "ready" &&
                            (build.providerProgress || build.stage) && (
                              <p className="muted">
                                {formatProviderProgress(
                                  build.providerProgress,
                                  build.stage,
                                )}
                              </p>
                            )}
                          {build.issue && (
                            <p className="muted">
                              {running && build.status === "paused"
                                ? "Paused briefly — your questions are saved and will resume automatically."
                                : build.issue}
                            </p>
                          )}
                          {waiting && (
                            <p className="muted">
                              {running
                                ? "Retrying automatically around "
                                : "Retry available around "}
                              <time dateTime={new Date(retryAt).toISOString()}>
                                {new Date(retryAt).toLocaleTimeString()}
                              </time>
                              .
                            </p>
                          )}
                        </>
                      ) : (
                        <p className="muted">
                          Saved draft · {row.lastError || row.status}
                        </p>
                      )}
                    </div>
                    <div className="saved-exam-actions">
                      {row.artifact ? (
                        <button
                          className="button primary small"
                          type="button"
                          disabled={Boolean(launchingId)}
                          onClick={() => void launch(row)}
                        >
                          <Play size={14} aria-hidden="true" />
                          {launchingId === row.id ? "Opening…" : "Start"}
                        </button>
                      ) : build?.status === "building" ? (
                        running ? (
                          <button
                            className="button secondary"
                            type="button"
                            disabled={pausingId === row.id}
                            onClick={() => void pauseBuild(row)}
                          >
                            <Pause size={14} aria-hidden="true" />
                            {pausingId === row.id ? "Pausing…" : "Pause"}
                          </button>
                        ) : (
                          <button
                            className="button primary small"
                            type="button"
                            disabled={
                              Boolean(busy || activeId) ||
                              waiting ||
                              !availability?.available
                            }
                            onClick={() => void resume(row)}
                          >
                            {waiting ? "Waiting…" : "Continue"}
                          </button>
                        )
                      ) : build?.status === "paused" ? (
                        running ? (
                          <button
                            className="button secondary"
                            type="button"
                            onClick={() => void pauseBuild(row)}
                          >
                            <Pause size={14} aria-hidden="true" />
                            Pause
                          </button>
                        ) : (
                          <button
                            className="button primary small"
                            type="button"
                            disabled={
                              Boolean(busy || activeId) ||
                              waiting ||
                              !availability?.available
                            }
                            onClick={() => void resume(row)}
                          >
                            {waiting ? "Waiting…" : "Retry"}
                          </button>
                        )
                      ) : !row.continuation && Boolean(row.settings) ? (
                        <button
                          className="button primary small"
                          type="button"
                          disabled={
                            Boolean(busy || activeId) ||
                            !availability?.available
                          }
                          onClick={() => void retryStart(row)}
                        >
                          {busy === row.id ? "Starting…" : "Retry start"}
                        </button>
                      ) : null}
                      <SavedExamMenu
                        examTitle={row.title}
                        items={menuItems}
                        onSelect={(key) => {
                          if (key === "fresh" || key === "copy")
                            prepareCopy(row);
                          else if (key === "replace") setReplaceTarget(row);
                          else if (key === "shorten")
                            void copyAction(row, "shorten");
                          else if (key === "delete") setDeleteTarget(row);
                        }}
                      />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Remove saved AI exam?"
        message={
          deleteTarget
            ? `Remove "${deleteTarget.title}" from this browser?`
            : ""
        }
        confirmLabel="Remove"
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          await remove(deleteTarget);
        }}
      />
      <ReplaceQuestionDialog
        open={Boolean(replaceTarget)}
        examId={replaceTarget?.id ?? ""}
        examTitle={replaceTarget?.title ?? ""}
        questionCount={
          (replaceTarget?.build as Build | undefined)?.settings.total ??
          (replaceTarget?.settings as CustomSettings | undefined)?.total ??
          1
        }
        onClose={() => setReplaceTarget(null)}
        onConfirm={async (questionNumber) => {
          if (!replaceTarget)
            throw new Error("This exam is no longer available.");
          const ok = await copyAction(
            replaceTarget,
            "replace",
            questionNumber,
            true,
          );
          if (!ok)
            throw new Error(
              "Another action is in progress. Try again once it finishes.",
            );
        }}
      />
    </>
  );
}
