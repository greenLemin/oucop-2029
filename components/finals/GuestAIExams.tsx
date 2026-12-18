"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DocumentSummary, Objective, Question } from "@/lib/finals/types";
import type { CustomSettings, ProviderProgress } from "@/lib/finals/custom-types";
import { isProviderRetryPause, providerRetryDeadline } from "@/lib/finals/custom-types";
import { courseApi, courseLink } from "@/lib/finals/links";
import {
  deleteGuestAI,
  getGuestAI,
  guestAILease,
  listGuestAISummaries,
  putGuestAI,
  renameGuestAI,
  saveGuestAIResponse,
  setGuestAIManualPause,
  type GuestAIRecord,
  type GuestAISummary,
} from "@/lib/finals/guest-store";
import { isTransientRequestError, requestError } from "./client";
import { AIExamBuilder, type AIExamAdapter, type AIExamRow } from "./AIExamBuilder";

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
type ApiResult = { id?: string; continuation?: string; build: Build; artifact?: string };
type Availability = {
  available: boolean;
  generationReady: boolean;
  corpusReady: boolean;
  generationMode: "grounded" | "hybrid";
  calculationObjectives?: string[];
};

const endpoint = (course: string) => courseApi(course) + "/guest-ai";

async function post(course: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<ApiResult> {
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
      !response.headers.get("content-type")?.toLowerCase().includes("application/json");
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
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : "The AI request could not be completed.";
    throw requestError(message, response.status, response.status >= 500 || [408, 429].includes(response.status));
  }
  if (response.status === 202) {
    const retryAfter =
      body && typeof body === "object" && "retryAfterMs" in body && typeof body.retryAfterMs === "number"
        ? body.retryAfterMs
        : 1_000;
    throw requestError("Another tab is updating this build.", 202, true, retryAfter);
  }
  return body as ApiResult;
}

function decodeArtifact(token: string): ArtifactPayload {
  const body = token.split(".", 1)[0];
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body)) throw new Error("This saved exam could not be opened.");
  const binary = atob(body.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (body.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<ArtifactPayload>;
  if (
    value.version !== 1 ||
    value.kind !== "p2-finals-guest-exam" ||
    typeof value.id !== "string" ||
    typeof value.course !== "string" ||
    typeof value.title !== "string" ||
    !value.settings ||
    !Array.isArray(value.questions) ||
    !value.questions.length
  ) {
    throw new Error("This saved exam has an unsupported format.");
  }
  return value as ArtifactPayload;
}

function withAttemptLinks(record: GuestAIRecord, previous?: GuestAISummary): GuestAISummary {
  return {
    ...record,
    openAttemptId: previous?.openAttemptId ?? null,
    latestSubmittedAttemptId: previous?.latestSubmittedAttemptId ?? null,
    hasAttempts: previous?.hasAttempts ?? false,
  };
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
  onLaunch: (title: string, questions: Question[], settings: CustomSettings, guestAIId: string) => Promise<void>;
  onPremade?: () => void;
}) {
  const [rows, setRows] = useState<GuestAISummary[]>([]);
  const [loadingRows, setLoadingRows] = useState(true);
  const [availability, setAvailability] = useState<Availability>();
  const [availabilityError, setAvailabilityError] = useState(false);
  const [availabilityReload, setAvailabilityReload] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [activeId, setActiveId] = useState("");
  const [pausingId, setPausingId] = useState("");
  const [launchingId, setLaunchingId] = useState("");
  const [recentId, setRecentId] = useState("");
  const controller = useRef<AbortController | undefined>(undefined);
  const pauseRequested = useRef(false);
  const autoStarted = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    setRows(await listGuestAISummaries(course));
  }, [course]);

  const upsertRecord = useCallback((saved: GuestAIRecord) => {
    setRows((previous) => {
      const existing = previous.find((item) => item.id === saved.id);
      const merged = withAttemptLinks(saved, existing);
      return [merged, ...previous.filter((item) => item.id !== saved.id)].sort((a, b) => b.updatedAt - a.updatedAt);
    });
  }, []);

  const current = useMemo(() => rows.find((row) => row.id === activeId), [rows, activeId]);
  const currentRef = useRef<GuestAISummary | undefined>(undefined);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  useEffect(() => {
    let alive = true;
    const ctrl = new AbortController();
    void fetch(endpoint(course), { cache: "no-store", signal: ctrl.signal })
      .then(async (response) => {
        const data = (await response.json()) as Availability & { error?: string };
        if (!response.ok) throw new Error(data.error || "AI exam generation is unavailable.");
        if (alive) {
          setAvailability(data);
          setAvailabilityError(false);
        }
      })
      .catch((cause) => {
        if (alive && !ctrl.signal.aborted) {
          setAvailabilityError(true);
          setError(cause instanceof Error ? cause.message : "AI exam generation is unavailable.");
        }
      });
    void listGuestAISummaries(course)
      .then((items) => {
        if (alive) setRows(items);
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : "Browser storage is unavailable.");
      })
      .finally(() => {
        if (alive) setLoadingRows(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [course, availabilityReload]);

  useEffect(() => {
    if (activeId || busy || !availability?.available) return;
    const candidate = rows.find(
      (row) =>
        !autoStarted.current.has(row.id) &&
        !row.manualPause &&
        row.continuation &&
        (row.status === "building" ||
          (row.status === "paused" && isProviderRetryPause((row.build as Build | undefined)?.pause))),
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
        ...(result.continuation ? { continuation: result.continuation } : { continuation: undefined }),
        ...(result.artifact ? { artifact: result.artifact } : {}),
      };
      const saved = await saveGuestAIResponse(row, next);
      if (!saved) throw new Error("This draft was removed in another tab.");
      upsertRecord(saved);
      return saved;
    },
    [upsertRecord],
  );

  const step = useCallback(
    async (row: GuestAIRecord, action: "advance" | "resume") => {
      if (!row.continuation) throw new Error("This draft expired. Remove it and start a fresh exam.");
      const pending =
        row.pendingStep?.action === action
          ? row.pendingStep
          : { id: crypto.randomUUID(), action, createdAt: Date.now() };
      const expected = row.pendingStep?.id === pending.id ? row : { ...row, pendingStep: pending };
      if (expected !== row) await putGuestAI(expected);
      try {
        const result = await post(
          course,
          { action, continuation: row.continuation, stepId: pending.id },
          controller.current?.signal,
        );
        return saveResponse(expected, result);
      } catch (cause) {
        if (cause && typeof cause === "object" && "status" in cause && cause.status === 409) {
          const latest = await getGuestAI(row.id);
          if (latest) await putGuestAI({ ...latest, pendingStep: undefined });
        }
        throw cause;
      }
    },
    [course, saveResponse],
  );

  useEffect(() => {
    const initial = currentRef.current;
    if (!activeId || !initial?.continuation || initial.manualPause) return;
    const owner = new AbortController();
    controller.current = owner;
    let stopped = false;
    const leaseOwner = crypto.randomUUID();
    const useLease = !navigator.locks;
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
    const run = async () => {
      let row = await getGuestAI(activeId);
      if (row) upsertRecord(row);
      else setRows((items) => items.filter((item) => item.id !== activeId));
      let retries = 0;
      let progress = -1;
      while (row?.continuation && !stopped && !owner.signal.aborted) {
        try {
          if (useLease && !(await guestAILease(row.id, leaseOwner))) {
            await wait(2_000);
            continue;
          }
          const latest = await getGuestAI(row.id);
          if (!latest || latest.manualPause) break;
          row = latest;
          if (!navigator.onLine) {
            await wait(3_000);
            continue;
          }
          if (row.status === "paused") {
            const pause = (row.build as Build | undefined)?.pause;
            if (!isProviderRetryPause(pause) || retries >= 3) break;
            await wait(Math.max(1_000 * 2 ** retries, (providerRetryDeadline(pause) ?? 0) - Date.now()));
            if (owner.signal.aborted || (await getGuestAI(row.id))?.manualPause) break;
            if (useLease && !(await guestAILease(row.id, leaseOwner))) continue;
            retries++;
            row = await step(row, "resume");
            continue;
          }
          if (row.status !== "building") break;
          row = await step(row, "advance");
          setError("");
          const readyCount = (row.build as Build | undefined)?.readyCount ?? 0;
          if (readyCount > progress) {
            progress = readyCount;
            retries = 0;
          }
          if (row.status === "ready" || pauseRequested.current || row.manualPause) break;
          if (row.status === "building") await wait(700);
        } catch (cause) {
          if (owner.signal.aborted) break;
          if (isTransientRequestError(cause) && retries++ < 3) {
            setError("Checking saved progress…");
            const retryAfter =
              cause && typeof cause === "object" && "retryAfterMs" in cause && typeof cause.retryAfterMs === "number"
                ? cause.retryAfterMs
                : undefined;
            await wait(retryAfter ?? 1_000 * 2 ** retries);
            continue;
          }
          setError(cause instanceof Error ? cause.message : "Could not advance AI exam generation.");
          break;
        }
      }
    };
    const locked = async () => {
      if (navigator.locks) {
        await navigator.locks.request("p2-guest-build:" + activeId, { mode: "exclusive", signal: owner.signal }, run);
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
        if (!owner.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not continue the draft.");
      })
      .finally(() => {
        if (!owner.signal.aborted) {
          setActiveId("");
          setPausingId("");
        }
      });
    return () => {
      stopped = true;
      owner.abort();
      if (controller.current === owner) controller.current = undefined;
    };
  }, [activeId, step, upsertRecord]);

  const normalizedRows = useMemo<AIExamRow[]>(
    () =>
      rows.map((row) => {
        const build = row.build as Build | undefined;
        const settings = build?.settings ?? (row.settings as CustomSettings | undefined);
        const status: AIExamRow["status"] =
          build?.status === "ready" || build?.status === "paused" || build?.status === "building"
            ? build.status
            : row.status === "starting" || row.status === "error"
              ? row.status
              : "building";
        const readyCount = build?.readyCount ?? 0;
        const hasArtifact = typeof row.artifact === "string" && row.artifact.length > 0;
        return {
          id: row.id,
          title: row.title,
          status,
          settings,
          stage: build?.stage,
          readyCount,
          multipleChoiceReady: build?.multipleChoiceReady ?? 0,
          calculationsReady: build?.calculationsReady ?? 0,
          issue: build?.issue ?? null,
          pause: build?.pause,
          providerProgress: build?.providerProgress,
          updatedAt: row.updatedAt,
          openAttemptId: row.openAttemptId,
          latestSubmittedAttemptId: row.latestSubmittedAttemptId,
          hasAttempts: row.hasAttempts,
          canStart: hasArtifact,
          canShorten:
            build?.status === "paused" &&
            build.pause?.kind === "evidence" &&
            readyCount > 0 &&
            Boolean(row.continuation),
          canReplace: hasArtifact && availability?.available === true,
          canRetryStart: !hasArtifact && !row.continuation && Boolean(row.settings),
          lastError: row.lastError,
        };
      }),
    [availability?.available, rows],
  );

  const recordFor = (id: string) => rows.find((item) => item.id === id);

  const adapter: AIExamAdapter = {
    rows: normalizedRows,
    loading: loadingRows,
    availabilityChecked: Boolean(availability) || availabilityError,
    generationReady: availability?.available === true,
    generationMode: availability?.generationMode,
    generationIssue: "AI exam generation is temporarily unavailable.",
    calculationObjectives: availability?.calculationObjectives ?? [],
    storageLabel: "Saved in this browser",
    storageTarget: "this browser",
    introText: "Generate custom questions from course materials. Drafts save in this browser.",
    activeId: activeId || undefined,
    recentId: recentId || undefined,
    busyId: busy || undefined,
    pausingId: pausingId || undefined,
    startingId: launchingId || undefined,
    error,
    attemptHref: (attemptId) => courseLink(course) + "?view=practice&attempt=" + encodeURIComponent(attemptId),
    onRetryAvailability: () => {
      setError("");
      setAvailabilityError(false);
      setAvailabilityReload((value) => value + 1);
    },
    onCreate: async ({ title, settings }) => {
      if (busy || activeId || availability?.available !== true) return false;
      pauseRequested.current = false;
      setBusy("create");
      setError("");
      let draft: GuestAIRecord | undefined;
      try {
        await refresh();
        const cleanTitle = title || "AI practice exam · " + new Date().toLocaleDateString();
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
        upsertRecord(placeholder);
        const result = await post(course, { action: "create", id, title: cleanTitle, settings });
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
          try {
            await putGuestAI(failed);
            upsertRecord(failed);
          } catch {}
        }
        return false;
      } finally {
        setBusy("");
      }
    },
    onStart: async (row) => {
      const target = recordFor(row.id);
      if (!target || typeof target.artifact !== "string") return;
      setLaunchingId(target.id);
      setError("");
      try {
        const artifact = decodeArtifact(target.artifact);
        if (artifact.course !== course || artifact.id !== target.id) {
          throw new Error("This saved exam belongs to another course or draft.");
        }
        await onLaunch(target.title || artifact.title, artifact.questions, artifact.settings, target.id);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not start the generated exam.");
      } finally {
        setLaunchingId("");
      }
    },
    onPause: async (row) => {
      const target = recordFor(row.id);
      if (!target) return;
      pauseRequested.current = true;
      setPausingId(target.id);
      setError("");
      try {
        const saved = await setGuestAIManualPause(target.id, true);
        if (saved) upsertRecord(saved);
        controller.current?.abort();
        setActiveId("");
        if (target.continuation) {
          const result = await post(course, { action: "pause", continuation: target.continuation });
          await saveResponse(saved ?? target, result);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not save pause.");
      } finally {
        setPausingId("");
      }
    },
    onResume: async (row) => {
      const target = recordFor(row.id);
      if (!target || busy || activeId || availability?.available !== true) return;
      setRecentId(target.id);
      setBusy(target.id);
      setError("");
      try {
        const unpaused = await setGuestAIManualPause(target.id, false);
        if (!unpaused) throw new Error("This draft was removed.");
        upsertRecord(unpaused);
        const resumed = unpaused.status === "paused" ? await step(unpaused, "resume") : unpaused;
        if (resumed.status === "ready") return;
        if (!resumed.continuation) throw new Error("This draft expired. Remove it and start a fresh exam.");
        pauseRequested.current = false;
        autoStarted.current.add(target.id);
        setActiveId(target.id);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not resume AI exam generation.");
      } finally {
        setBusy("");
      }
    },
    onRetryStart: async (row) => {
      const target = recordFor(row.id);
      if (!target?.settings || busy || activeId || availability?.available !== true) return;
      setRecentId(target.id);
      setBusy(target.id);
      setError("");
      try {
        const result = await post(course, {
          action: "create",
          id: target.id,
          title: target.title,
          settings: target.settings,
        });
        const updated = await saveResponse(target, result);
        if (updated.status === "building") {
          autoStarted.current.add(target.id);
          setActiveId(target.id);
        }
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not restart this AI exam draft.";
        setError(message);
        const failed = { ...target, status: "error", lastError: message, updatedAt: Date.now() };
        try {
          await putGuestAI(failed);
          upsertRecord(failed);
        } catch {}
      } finally {
        setBusy("");
      }
    },
    onShorten: async (row) => {
      const target = recordFor(row.id);
      if (!target || busy || activeId) return;
      setBusy(target.id);
      setError("");
      try {
        const result = await post(course, { action: "shorten", continuation: target.continuation });
        if (!result.id) throw new Error("The new exam did not return an ID.");
        const now = Date.now();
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
        upsertRecord(copy);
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
    },
    onReplace: async (row, number) => {
      const target = recordFor(row.id);
      if (!target || busy || activeId) return;
      setBusy(target.id);
      setError("");
      try {
        const result = await post(course, { action: "replace", artifact: target.artifact, number });
        if (!result.id) throw new Error("The new exam did not return an ID.");
        const now = Date.now();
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
        upsertRecord(copy);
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
    },
    onRename: async (id, nextTitle) => {
      const updated = await renameGuestAI(id, nextTitle);
      if (!updated) throw new Error("This saved exam could not be found.");
      upsertRecord(updated);
    },
    onDelete: async (row) => {
      const target = recordFor(row.id);
      if (!target) return;
      if (activeId === target.id) setActiveId("");
      if (target.continuation) {
        await post(course, { action: "delete", continuation: target.continuation }).catch(() => undefined);
      }
      await deleteGuestAI(target.id);
      setRows((previous) => previous.filter(({ id }) => id !== target.id));
    },
  };

  return (
    <AIExamBuilder
      course={course}
      objectives={objectives}
      documents={documents}
      coverage={coverage}
      customOnly={customOnly}
      onPremade={onPremade}
      adapter={adapter}
    />
  );
}
