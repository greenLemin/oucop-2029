"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { courseApi } from "@/lib/finals/links";
import { isProviderRetryPause, providerRetryDeadline } from "@/lib/finals/custom-types";
import type { CustomSettings, CustomSummary } from "@/lib/finals/custom-types";
import type { Attempt, DocumentSummary, Objective } from "@/lib/finals/types";
import type { CalculationTemplateCapability } from "@/lib/finals/custom-capabilities";
import { attemptLink, dateLabel, getData, isTransientRequestError, messageFrom, postData, readData } from "./client";
import { AIExamBuilder, type AIExamAdapter, type AIExamRow } from "./AIExamBuilder";
import { QuestionPreviewDialog, type PreviewQuestion } from "./QuestionPreviewDialog";

type Library = {
  exams: CustomSummary[];
  more: boolean;
  calculationObjectives: string[];
  calculationTemplates?: CalculationTemplateCapability[];
  generationReady: boolean;
  corpusReady: boolean;
  generationMode: "grounded" | "hybrid";
  generationIssue?: string;
};

const endpoint = (course: string) => courseApi(course) + "/custom-exams";

async function action(course: string, payload: Record<string, unknown>, signal?: AbortSignal) {
  return readData<CustomSummary>(
    await fetch(endpoint(course), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    }),
  );
}

export function CustomExams({
  course,
  objectives,
  documents = [],
  customOnly,
  onPremade,
}: {
  course: string;
  objectives: Objective[];
  documents?: DocumentSummary[];
  customOnly?: boolean;
  onPremade?: () => void;
}) {
  const [library, setLibrary] = useState<Library>();
  const [coverage, setCoverage] = useState<{ id: string; answered: number; correct: number }[]>([]);
  const [active, setActive] = useState<{ id: string; revision: number }>();
  const [busy, setBusy] = useState<string>();
  const [startingId, setStartingId] = useState<string>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [created, setCreated] = useState<string>();
  const formRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const autoStarted = useRef(new Set<string>());
  const libraryRef = useRef<Library | undefined>(undefined);
  const previewController = useRef<AbortController | undefined>(undefined);
  const [preview, setPreview] = useState<{ row: CustomSummary; loading: boolean; error: string; questions: PreviewQuestion[] }>();

  useEffect(() => () => previewController.current?.abort(), []);

  useEffect(() => {
    libraryRef.current = library;
  }, [library]);

  useEffect(() => {
    void getData<{ coverage: { id: string; answered: number; correct: number }[] }>(course, { view: "review" })
      .then((result) => setCoverage(result.coverage))
      .catch(() => {});
  }, [course]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(endpoint(course), { signal: controller.signal, cache: "no-store" })
      .then(readData<Library>)
      .then((data) => {
        setLibrary(data);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(messageFrom(cause));
      });
    return () => controller.abort();
  }, [course, reload]);

  useEffect(() => {
    const online = () => {
      autoStarted.current.clear();
      setReload((value) => value + 1);
    };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);

  function record(row: CustomSummary) {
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
    const candidate = library.exams.find(
      ({ id, status, pause }) =>
        !autoStarted.current.has(id) &&
        (status === "building" || (status === "paused" && isProviderRetryPause(pause))),
    );
    if (candidate) {
      autoStarted.current.add(candidate.id);
      setActive({ id: candidate.id, revision: candidate.revision });
    }
  }, [active, busy, library]);

  useEffect(() => {
    if (!active || library?.generationReady === false) return;
    const owner = new AbortController();
    async function advance({ id, revision }: NonNullable<typeof active>) {
      let retries = 0;
      let progress = -1;
      let row = libraryRef.current?.exams.find((item) => item.id === id);
      const wait = (ms: number) =>
        new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            owner.signal.removeEventListener("abort", finish);
            resolve();
          };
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
            row = await action(course, { action: "resume", id, automatic: true }, owner.signal);
            record(row);
            revision = row.revision;
            if (row.status !== "building") break;
          }
          row = await action(course, { action: "advance", id, revision }, owner.signal);
          if (owner.signal.aborted) break;
          record(row);
          setError("");
          if (row.leaseBusy) {
            setError("Another tab is updating this exam. Checking saved progress…");
            await wait(row.retryAfterMs ?? 1_000);
            continue;
          }
          revision = row.revision;
          if (row.readyCount > progress) {
            progress = row.readyCount;
            retries = 0;
          }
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
  }, [active, course, library?.generationReady]);

  const rows = useMemo<AIExamRow[]>(
    () =>
      (library?.exams ?? []).map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        settings: row.settings,
        stage: row.stage,
        readyCount: row.readyCount,
        multipleChoiceReady: row.multipleChoiceReady,
        calculationsReady: row.calculationsReady,
        issue: row.issue,
        pause: row.pause,
        providerProgress: row.providerProgress,
        readingProgress: row.readingProgress,
        pendingCount: row.pendingCount,
        activeLabel: row.activeLabel,
        updatedAt: row.updatedAt,
        openAttemptId: row.openAttemptId,
        latestSubmittedAttemptId: row.latestSubmittedAttemptId,
        hasAttempts: row.hasAttempts,
        canStart: row.status === "ready",
        canShorten: row.status === "paused" && row.pause?.kind === "evidence" && row.readyCount > 0,
        canReplace: row.status === "ready" && library?.generationReady === true,
      })),
    [library],
  );

  const summaryFor = (id: string) => library?.exams.find((item) => item.id === id);

  async function openPreview(row: CustomSummary) {
    previewController.current?.abort();
    const ctrl = new AbortController();
    previewController.current = ctrl;
    setPreview({ row, loading: true, error: "", questions: [] });
    try {
      const data = await readData<{ id: string; title: string; revision: number; questions: PreviewQuestion[] }>(
        await fetch(endpoint(course) + "?id=" + encodeURIComponent(row.id) + "&preview=1", {
          cache: "no-store",
          signal: ctrl.signal,
        }),
      );
      if (ctrl.signal.aborted) return;
      setPreview({ row, loading: false, error: "", questions: data.questions });
    } catch (cause) {
      if (ctrl.signal.aborted) return;
      setPreview({ row, loading: false, error: messageFrom(cause), questions: [] });
    }
  }

  function closePreview() {
    previewController.current?.abort();
    previewController.current = undefined;
    setPreview(undefined);
  }

  const adapter: AIExamAdapter = {
    rows,
    loading: !library,
    availabilityChecked: Boolean(library),
    generationReady: library?.generationReady === true,
    generationMode: library?.generationMode,
    generationIssue: library?.generationIssue,
    calculationObjectives: library?.calculationObjectives ?? [],
    storageLabel: "Saved to your account",
    storageTarget: "your library",
    introText: "Choose which course materials to practice.",
    activeId: active?.id,
    recentId: created,
    busyId: busy,
    startingId,
    error,
    hasMore: library?.more,
    attemptHref: (attemptId) => attemptLink(course, attemptId),
    onRetryAvailability: () => {
      setError("");
      setReload((value) => value + 1);
    },
    onCreate: async ({ title, settings }: { title: string; settings: CustomSettings }) => {
      if (busy || active || !library?.generationReady) return false;
      setBusy("create");
      setError("");
      try {
        const key = JSON.stringify({ title, settings });
        if (formRequest.current?.key !== key) formRequest.current = { key, id: crypto.randomUUID() };
        const row = await action(course, {
          action: "create",
          id: formRequest.current.id,
          title: title || "Custom exam · " + dateLabel(Date.now()),
          settings,
        });
        record(row);
        setCreated(row.id);
        if (row.status === "building") {
          autoStarted.current.add(row.id);
          setActive({ id: row.id, revision: row.revision });
        }
        formRequest.current = undefined;
        return true;
      } catch (cause) {
        setError(messageFrom(cause));
        return false;
      } finally {
        setBusy(undefined);
      }
    },
    onStart: async (row) => {
      const target = summaryFor(row.id);
      if (!target || busy || startingId) return;
      setError("");
      setStartingId(target.id);
      try {
        const attempt = await postData<Attempt>(course, {
          action: "start",
          id: crypto.randomUUID(),
          mode: target.settings.mode,
          customExamId: target.id,
          minutes: target.settings.minutes,
        });
        location.assign(attemptLink(course, attempt.id));
      } catch (cause) {
        setError(messageFrom(cause));
        setStartingId(undefined);
      }
    },
    onPause: async (row) => {
      const target = summaryFor(row.id);
      if (!target || busy) return;
      setError("");
      setBusy(target.id);
      autoStarted.current.add(target.id);
      if (active?.id === target.id) setActive(undefined);
      try {
        const updated = await action(course, { action: "pause", id: target.id, revision: target.revision });
        record(updated);
      } catch (cause) {
        setError(messageFrom(cause));
      } finally {
        setBusy(undefined);
      }
    },
    onResume: async (row) => {
      const target = summaryFor(row.id);
      if (!target || busy || active || library?.generationReady === false) return;
      setError("");
      setBusy(target.id);
      try {
        const updated = await action(course, { action: "resume", id: target.id, revision: target.revision });
        record(updated);
        if (updated.status === "building") {
          autoStarted.current.add(updated.id);
          setActive({ id: updated.id, revision: updated.revision });
        }
      } catch (cause) {
        setError(messageFrom(cause));
      } finally {
        setBusy(undefined);
      }
    },
    onShorten: async (row) => {
      const target = summaryFor(row.id);
      if (!target || busy || active) return;
      setBusy(target.id);
      setError("");
      try {
        const copy = await action(course, { action: "shorten", id: target.id, revision: target.revision });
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
    },
    onReplace: async (row, number) => {
      const target = summaryFor(row.id);
      if (!target || busy || active) return;
      setBusy(target.id);
      setError("");
      try {
        const copy = await action(course, { action: "replace", id: target.id, revision: target.revision, number });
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
    },
    onRename: async (id, nextTitle) => {
      const updated = await action(course, { action: "rename", id, title: nextTitle });
      record(updated);
    },
    onDelete: async (row) => {
      const target = summaryFor(row.id);
      if (!target) return;
      await readData<{ deleted: boolean }>(
        await fetch(endpoint(course), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "delete", id: target.id, revision: target.revision }),
        }),
      );
      setLibrary((before) => before && { ...before, exams: before.exams.filter((item) => item.id !== target.id) });
      setError("");
    },
    onLoadMore: async () => {
      if (!library || busy) return;
      setBusy("more");
      setError("");
      try {
        const next = await readData<Library>(
          await fetch(endpoint(course) + "?offset=" + library.exams.length, { cache: "no-store" }),
        );
        setLibrary((current) =>
          current
            ? {
                ...next,
                exams: [...current.exams, ...next.exams.filter((item) => !current.exams.some(({ id }) => id === item.id))],
              }
            : next,
        );
      } catch (cause) {
        setError(messageFrom(cause));
      } finally {
        setBusy(undefined);
      }
    },
  };

  return (
    <>
      <AIExamBuilder
        course={course}
        objectives={objectives}
        documents={documents}
        coverage={coverage}
        customOnly={customOnly}
        onPremade={onPremade}
        adapter={adapter}
        calculationTemplates={library?.calculationTemplates}
        onInspect={(row) => {
          const target = summaryFor(row.id);
          if (target) void openPreview(target);
        }}
      />
      <QuestionPreviewDialog
        open={Boolean(preview)}
        title={preview ? `Inspect questions · ${preview.row.title}` : "Inspect questions"}
        loading={preview?.loading}
        error={preview?.error}
        questions={preview?.questions ?? []}
        canReplace={Boolean(library?.generationReady && !busy && !active)}
        replaceUnavailableReason={
          library?.generationReady === false
            ? "AI exam generation is currently unavailable, so replacement copies cannot be created right now."
            : active || busy
              ? "Finish the active build before creating a replacement copy."
              : undefined
        }
        onClose={closePreview}
        onReplace={async (number) => {
          if (!preview) return;
          const target = summaryFor(preview.row.id);
          if (!target) return;
          await adapter.onReplace(
            {
              id: target.id,
              title: target.title,
              status: target.status,
              settings: target.settings,
              readyCount: target.readyCount,
              multipleChoiceReady: target.multipleChoiceReady,
              calculationsReady: target.calculationsReady,
              issue: target.issue,
              pause: target.pause,
              updatedAt: target.updatedAt,
              openAttemptId: target.openAttemptId,
              latestSubmittedAttemptId: target.latestSubmittedAttemptId,
              hasAttempts: target.hasAttempts,
              canStart: target.status === "ready",
              canShorten: target.status === "paused" && target.pause?.kind === "evidence" && target.readyCount > 0,
              canReplace: target.status === "ready" && library?.generationReady === true,
            },
            number,
          );
          closePreview();
        }}
      />
    </>
  );
}
