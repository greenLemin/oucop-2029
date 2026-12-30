/// <reference types="vite/client" />
"use client";
import { useStudy } from "./useStudy";

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Attempt, Objective, PracticeFormat, Question } from "@/lib/finals/types";
import type { DrillPool, DrillQuestionProgress } from "@/lib/finals/drill-pool";
import type { CustomSettings } from "@/lib/finals/custom-types";
import type { GuestAttemptSummary, GuestBanks, GuestReviewItem } from "@/lib/finals/guest-store";
import type { ObjectiveCoverageSummary } from "@/lib/finals/objective-coverage";
import { markLocalGuestDataPresent } from "@/lib/finals/guest-merge";
import { resolveDrillFocus, resolveDrillFocusStatus, resolvePracticeTool, type CoursePracticeCapabilities, type PracticeTool } from "@/lib/finals/practice-tool";
import {
  guestDrillPoolItems,
  latestExpiredGuestAttempt,
  latestStaleExpiredGuestAttempt,
  selectGuestDrillQuestions,
  type GuestBank,
  type GuestDrillBank,
} from "@/lib/finals/guest-practice";
import type { GuestExamTransport } from "./Exam";
import { useCitationDrawer } from "./citation-drawer-context";
import { courseApi, courseLink, parseCoursePdfHref, sourceLink } from "@/lib/finals/links";
import { countStudyDeskBadge } from "@/lib/finals/study-items";
import { clampReviewBatchSize, DEFAULT_REVIEW_BATCH_SIZE } from "@/lib/finals/review-batch";
import { messageFrom, readData } from "./client";
import { CourseViewFallback } from "./CourseViewFallback";
import { ExamSettings, PremadePicker } from "./PremadePicker";
import { Notice, PracticeChoices } from "./Shared";
import { ReviewNavigation, useReviewNavigation } from "./ReviewNavigation";
import type { QuickDrillLaunchConfig } from "./QuickDrillsPanel";
import type { ReviewQueueRow } from "./ReviewQueuePanel";

const LazyExam = lazy(() => import("./Exam").then((mod) => ({ default: mod.Exam })));
const LazyStudyDeskPanel = lazy(() => import("./StudyDesk").then((mod) => ({ default: mod.StudyDeskPanel })));
const LazyGuestAIExams = lazy(() => import("./GuestAIExams").then((mod) => ({ default: mod.GuestAIExams })));
const LazyReviewHistory = lazy(() => import("./ReviewHistory").then((mod) => ({ default: mod.ReviewHistory })));
const LazyObjectivesMatrix = lazy(() => import("./ObjectivesMatrix").then((mod) => ({ default: mod.ObjectivesMatrix })));
const LazyQuickDrillsPanel = lazy(() => import("./QuickDrillsPanel").then((mod) => ({ default: mod.QuickDrillsPanel })));
const LazyReviewQueuePanel = lazy(() => import("./ReviewQueuePanel").then((mod) => ({ default: mod.ReviewQueuePanel })));

type GuestStoreModule = typeof import("@/lib/finals/guest-store");
let guestStorePromise: Promise<GuestStoreModule> | null = null;
function loadGuestStore(): Promise<GuestStoreModule> {
  if (typeof import.meta.env !== "undefined" && import.meta.env.SSR) {
    return Promise.reject(new Error("Browser storage is unavailable during server rendering."));
  }
  if (!guestStorePromise) {
    guestStorePromise = import("@/lib/finals/guest-store").catch((cause) => {
      guestStorePromise = null;
      throw cause;
    });
  }
  return guestStorePromise;
}

type Section = PracticeTool | "review";

type RetryAction =
  | { kind: "dashboard" }
  | { kind: "exam" }
  | { kind: "ai"; title: string; questions: Question[]; settings: CustomSettings; guestAIId: string }
  | { kind: "quick-drill"; config: QuickDrillLaunchConfig }
  | { kind: "calculation-drill" }
  | { kind: "spaced"; batchSize?: number }
  | { kind: "queued"; batchSize?: number }
  | { kind: "flag"; item: GuestReviewItem; flagged: boolean };

type PracticeError = { message: string; retry: RetryAction };

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function withAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (cause) => { signal.removeEventListener("abort", onAbort); reject(cause); },
    );
  });
}

function courseBanks(course: string, revisions: GuestBanks["revisions"]): GuestBanks {
  // Only share concurrent reads. A later start should see newly published corrections.
  const pending = new Map<string, Promise<GuestBank>>();
  let pendingDrills: Promise<GuestDrillBank> | undefined;
  return {
    revisions,
    load(version) {
      const cached = pending.get(version);
      if (cached) return cached;
      const request = fetch(courseApi(course) + "/guest-bank?version=" + encodeURIComponent(version),
        { cache: "no-store", signal: AbortSignal.timeout(15000) })
        .then(readData<GuestBank>).then(bank => {
          if (bank.version !== version || !bank.questions?.length || !bank.revision)
            throw new Error("Could not load this exam. Try again.");
          return bank;
        }).finally(() => pending.delete(version));
      pending.set(version, request);
      return request;
    },
    loadDrills() {
      if (pendingDrills) return pendingDrills;
      const request = fetch(courseApi(course) + "/guest-bank?pool=drills",
        { cache: "no-store", signal: AbortSignal.timeout(15000) })
        .then(readData<GuestDrillBank>).then(bank => {
          if (!Array.isArray(bank.questions) || !bank.revision)
            throw new Error("Could not load quick drills. Try again.");
          return bank;
        }).finally(() => { pendingDrills = undefined; });
      pendingDrills = request;
      return request;
    },
  };
}

export function GuestPractice({
  documents, course, examDetails, revisions, bankUnavailable = false, drillableIds, calculationDocuments = [], objectives, historicalObjectives = objectives, formulaPages, pointsPerQuestion, suggestedMinutes, customOnly,
  capabilities, practicePdf, initialAttempt, initialQuestion, initialSection,
}: {
  documents: import("@/lib/finals/types").DocumentSummary[]; course: string; examDetails: PracticeFormat["versions"]; revisions: GuestBanks["revisions"]; bankUnavailable?: boolean; drillableIds: string[];
  calculationDocuments?: { id: string; title: string }[];
  objectives: Objective[]; historicalObjectives?: Objective[]; formulaPages: Record<string, number>; pointsPerQuestion?: number; suggestedMinutes?: number; customOnly?: boolean;
  capabilities: CoursePracticeCapabilities; practicePdf?: string;
  initialAttempt?: string; initialQuestion?: string; initialSection: Section;
}) {
  const { openCitation } = useCitationDrawer();
  const parsedPracticePdf = parseCoursePdfHref(practicePdf);
  const { hasPremade, hasCatalogDrills, drillableObjectiveIds, hasDrills, calculationTopics } = capabilities;
  const versions = Object.keys(examDetails);
  const correctionsUnavailable = !bankUnavailable && !revisions;
  const premadeUnavailable = bankUnavailable || correctionsUnavailable;
  const currentBanks = useMemo(() => courseBanks(course, revisions), [course, revisions]);
  const [version, setVersion] = useState(versions[0] ?? "");
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState("");
  const [initialObjectiveId, setInitialObjectiveId] = useState<string | undefined>(undefined);
  const [unavailableObjective, setUnavailableObjective] = useState<Objective | undefined>(undefined);
  const [drillBankQuestions, setDrillBankQuestions] = useState<Question[] | undefined>(undefined);
  const [drillPoolLoading, setDrillPoolLoading] = useState(false);
  const [drillProgress, setDrillProgress] = useState<Map<string, DrillQuestionProgress>>(() => new Map());
  useEffect(() => {
    markLocalGuestDataPresent();
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      const resolved = resolveDrillFocus(id, objectives, drillableObjectiveIds);
      const status = resolveDrillFocusStatus(id, objectives, drillableObjectiveIds);
      setInitialObjectiveId(resolved === "mixed" ? undefined : resolved);
      setUnavailableObjective(status.kind === "unavailable" ? status.objective : undefined);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives, drillableObjectiveIds]);
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { section: reviewSection, filter, deskIntent, navigate } = useReviewNavigation();
  const [section, setSection] = useState<Section>(() =>
    initialSection === "review" ? "review" : resolvePracticeTool(initialSection, capabilities),
  );
  const [aiActivated, setAiActivated] = useState(() =>
    initialSection !== "review" && resolvePracticeTool(initialSection, capabilities) === "ai",
  );
  const [prevCourse, setPrevCourse] = useState(course);
  if (prevCourse !== course) {
    setPrevCourse(course);
    setAiActivated(section === "ai");
  }
  const [selectedId, setSelectedId] = useState(initialAttempt ?? "");
  const [selectedQuestion, setSelectedQuestion] = useState(initialQuestion ?? "");
  const [unfinished, setUnfinished] = useState<GuestAttemptSummary>();
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [history, setHistory] = useState<GuestAttemptSummary[]>([]);
  const [reviewItems, setReviewItems] = useState<GuestReviewItem[]>([]);
  const [coverage, setCoverage] = useState<ObjectiveCoverageSummary[]>([]);
  const [staleReviewCount, setStaleReviewCount] = useState(0);
  const [staleDismissed, setStaleDismissed] = useState(false);
  const [dashboardRetry, setDashboardRetry] = useState(0);
  const [flaggingId, setFlaggingId] = useState<string>();
  const flagLock = useRef(false);
  const [error, setError] = useState<PracticeError>();
  const [busy, setBusy] = useState(false);
  const study = useStudy(section === "review" ? course : "");

  const refreshDashboard = useCallback(() => {
    setError(undefined);
    setStaleDismissed(false);
    setLoadingHistory(true);
    setDashboardRetry((count) => count + 1);
  }, []);

  const updateLocation = useCallback((nextSection: Section, attemptId?: string, questionId?: string) => {
    const url = new URL(window.location.href);
    url.searchParams.delete("question");
    url.searchParams.delete("focus");
    url.searchParams.delete("tool");
    if (attemptId) {
      url.searchParams.set("view", "practice");
      url.searchParams.set("attempt", attemptId);
      if (questionId) url.searchParams.set("question", questionId);
      else url.searchParams.delete("question");
    } else if (nextSection === "review") {
      url.searchParams.set("view", "review");
      url.searchParams.delete("attempt");
    } else {
      url.searchParams.set("view", "practice");
      url.searchParams.delete("attempt");
      url.searchParams.set("tool", nextSection);
    }
    window.history.pushState({}, "", url);
  }, []);

  const openAttempt = useCallback((id: string, questionId?: string, reviewSectionParam?: "history" | "queue") => {
    const url = courseLink(course) + "?view=" + (reviewSectionParam ? "review" : "practice") + "&attempt=" + encodeURIComponent(id) +
      (questionId ? "&question=" + encodeURIComponent(questionId) : "") +
      (reviewSectionParam ? "&section=" + reviewSectionParam + (reviewSectionParam === "history" ? "&result=all" : "") : "");
    location.assign(url);
  }, [course]);

  const resumeGuestAttempt = useCallback((attemptId: string) => {
    openAttempt(attemptId);
  }, [openAttempt]);

  const viewGuestResult = useCallback((attemptId: string) => {
    openAttempt(attemptId, undefined, "history");
  }, [openAttempt]);

  const handleGuestAIRenamed = useCallback((guestAIId: string, nextTitle: string) => {
    setHistory((current) => current.map((item) => item.guestAIId === guestAIId ? { ...item, title: nextTitle } : item));
    setUnfinished((current) => current?.guestAIId === guestAIId ? { ...current, title: nextTitle } : current);
  }, []);

  const chooseSection = useCallback((next: Section) => {
    const resolved: Section = next === "review" ? "review" : resolvePracticeTool(next, { hasPremade, hasDrills });
    setSelectedQuestion("");
    setSelectedId("");
    if (resolved === "ai") setAiActivated(true);
    setSection(resolved);
    updateLocation(resolved);
  }, [hasDrills, hasPremade, updateLocation]);

  const openAiForObjective = useCallback((objectiveId: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("view", "practice");
    url.searchParams.delete("attempt");
    url.searchParams.delete("question");
    url.searchParams.delete("focus");
    url.searchParams.set("tool", "ai");
    url.searchParams.set("objective", objectiveId);
    if (aiActivated) {
      location.assign(url);
      return;
    }
    window.history.pushState({}, "", url);
    setUnavailableObjective(undefined);
    setSelectedQuestion("");
    setSelectedId("");
    setAiActivated(true);
    setSection("ai");
  }, [aiActivated]);

  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      setSelectedId(params.get("attempt") ?? "");
      setSelectedQuestion(params.get("question") ?? "");
      const id = params.get("objective");
      const focus = resolveDrillFocus(id, objectives, drillableObjectiveIds);
      const status = resolveDrillFocusStatus(id, objectives, drillableObjectiveIds);
      setInitialObjectiveId(focus === "mixed" ? undefined : focus);
      setUnavailableObjective(status.kind === "unavailable" ? status.objective : undefined);
      const nextSection: Section = params.get("view") === "review"
        ? "review"
        : resolvePracticeTool(params.get("tool"), { hasPremade, hasDrills });
      if (nextSection === "ai") setAiActivated(true);
      setSection(nextSection);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [drillableObjectiveIds, hasDrills, hasPremade, objectives]);

  // The exam owns its current attempt. Loading history here would regrade the
  // entire course in the background on every answer and cursor change.
  useEffect(() => {
    if (selectedId) return;
    let active = true;
    const refresh = () => {
      void loadGuestStore()
        .then(({ guestDashboard }) => guestDashboard(course, objectives, currentBanks))
        .then(({ attempts, review, drillProgress: nextDrillProgress, coverage, staleCount }) => {
        if (!active) return;
        setHistory(attempts);
        setUnfinished(attempts.find(item => !item.submittedAt && (!item.deadline || item.deadline > Date.now())));
        setReviewItems(review);
        setDrillProgress(nextDrillProgress);
        setStaleReviewCount(staleCount);
        setCoverage(coverage);
        setError((current) => current?.retry.kind === "dashboard" ? undefined : current);
      }).catch(() => {
        if (active) setError({
          message: "Browser storage is unavailable. Guest practice cannot be saved in this browser.",
          retry: { kind: "dashboard" },
        });
      }).finally(() => { if (active) setLoadingHistory(false); });
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    const timer = window.setTimeout(refresh, 0);
    window.addEventListener("pageshow", restore);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", restore);
    };
  }, [course, currentBanks, dashboardRetry, objectives, selectedId]);

  const openExam = async () => {
    if (!version || busy || premadeUnavailable) return;
    setBusy(true); setError(undefined);
    try {
      const bank = await currentBanks.load(version);
      const { startGuestAttempt } = await loadGuestStore();
      const item = await startGuestAttempt(course, version, bank.questions, mode, minutes ? Number(minutes) : undefined, bank.revision);
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({ message: "Could not start this exam. Try again. " + messageFrom(cause), retry: { kind: "exam" } });
    } finally { setBusy(false); }
  };

  const launchAIExam = useCallback(async (title: string, questions: Question[], settings: CustomSettings, guestAIId: string) => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      const { startGuestAIExam } = await loadGuestStore();
      const item = await startGuestAIExam(course, title, questions, settings.mode, settings.minutes, guestAIId);
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({
        message: cause instanceof Error ? cause.message : "The generated exam could not be started in this browser.",
        retry: { kind: "ai", title, questions, settings, guestAIId },
      });
    } finally { setBusy(false); }
  }, [busy, course, openAttempt]);

  useEffect(() => {
    if (section !== "drills" || !hasCatalogDrills || drillBankQuestions !== undefined) return;
    let active = true;
    const timer = window.setTimeout(() => {
      if (!active) return;
      setDrillPoolLoading(true);
      void currentBanks.loadDrills!()
        .then(({ questions }) => {
          if (active) setDrillBankQuestions(questions);
        })
        .catch(() => {
          // Allow launching drills even if live counts fail to preload.
        })
        .finally(() => {
          if (active) setDrillPoolLoading(false);
        });
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [currentBanks, drillBankQuestions, hasCatalogDrills, section]);

  const drillItems = useMemo(
    () =>
      drillBankQuestions
        ? guestDrillPoolItems(drillBankQuestions, reviewItems, drillProgress)
        : undefined,
    [drillBankQuestions, drillProgress, reviewItems],
  );

  const makeDrill = async (
    title: string,
    drillType: "catalog" | "calculation",
    loadQuestions: () => { questions: Question[]; bankRevision?: string } | Promise<{ questions: Question[]; bankRevision?: string }>,
    retry: RetryAction,
    options?: { mode?: "exam" | "study"; minutes?: number },
  ) => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      const { questions, bankRevision } = await loadQuestions();
      if (!questions.length) throw new Error("No questions are available for this selection.");
      const { startGuestDrill } = await loadGuestStore();
      const item = await startGuestDrill(course, title, questions, drillType, { ...options, bankRevision });
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({ message: "Could not start this drill. Try again. " + messageFrom(cause), retry });
    } finally { setBusy(false); }
  };
  const startQuickDrill = (configOrObjective: string | QuickDrillLaunchConfig) => {
    const config: QuickDrillLaunchConfig =
      typeof configOrObjective === "string"
        ? {
            pool: "all",
            topics: [],
            objectiveId: configOrObjective === "mixed" ? undefined : configOrObjective,
            count: 10,
            mode: "study",
          }
        : configOrObjective;
    const poolLabels: Record<DrillPool, string> = {
      all: "Quick drill",
      unused: "Unused drill",
      incorrect: "Incorrect drill",
      flagged: "Flagged drill",
    };
    const scopeTitle = config.objectiveId
      ? (objectives.find((o) => o.id === config.objectiveId)?.title ?? config.objectiveId)
      : config.topics.length === 1
        ? config.topics[0]
        : config.topics.length > 1
          ? `${config.topics.length} topics`
          : "Mixed practice";
    const title = `${poolLabels[config.pool]} · ${scopeTitle}`;
    void makeDrill(
      title,
      "catalog",
      async () => {
        const bank = await currentBanks.loadDrills!();
        return {
          questions: selectGuestDrillQuestions(
            {},
            bank.questions,
            objectives,
            config.objectiveId ?? "mixed",
            reviewItems,
            {
              pool: config.pool,
              topics: config.objectiveId ? undefined : config.topics,
              count: config.count,
              progress: drillProgress,
            },
          ),
          bankRevision: bank.revision,
        };
      },
      { kind: "quick-drill", config },
      {
        mode: config.mode,
        ...(config.mode === "exam" && config.minutes ? { minutes: config.minutes } : {}),
      },
    );
  };
  const startCalculationDrill = () => {
    void makeDrill("Calculation drill · " + (calculationFocus === "mixed" ? "Mixed calculations" : calculationFocus),
      "calculation", async () => {
        if (import.meta.env.SSR) return { questions: [] };
        const { calculationDrill } = await import("@/lib/finals/calculation-templates");
        return {
          questions: calculationDrill(course, { documents: calculationDocuments, objectives }, calculationFocus, []),
        };
      },
      { kind: "calculation-drill" });
  };
  const [reviewClock, setReviewClock] = useState(0);
  useEffect(() => { const refresh = () => setReviewClock(Date.now()); const timer = window.setInterval(refresh, 60000); const initial = window.setTimeout(refresh, 0); return () => { window.clearTimeout(initial); window.clearInterval(timer); }; }, []);
  const filteredReview = reviewItems.filter(
    ({ missed, flagged, unsure, dueAt }) =>
      filter === "all" ||
      (filter === "missed" && missed) ||
      (filter === "flagged" && flagged) ||
      (filter === "due" && dueAt !== undefined && dueAt <= reviewClock) ||
      (filter === "unsure" && Boolean(unsure)),
  );
  const reviewQueueRows = useMemo<ReviewQueueRow[]>(
    () =>
      reviewItems.map((item) => {
        const primarySource = item.question.sources?.[0];
        return {
          id: item.question.id,
          attemptId: item.attemptId,
          stem: item.question.stem,
          missed: item.missed,
          flagged: item.flagged,
          unsure: Boolean(item.unsure),
          dueAt: item.dueAt,
          objectiveIds: item.question.objectiveIds,
          sourceHref: primarySource ? sourceLink(course, primarySource) : undefined,
          sourceLabel: primarySource?.label,
        };
      }),
    [course, reviewItems],
  );
  const objectiveCoverage = useMemo(() => {
    const byId = new Map(coverage.map((entry) => [entry.id, entry]));
    const drillable = new Set(drillableIds);
    return objectives.map((objective) => {
      const stats = byId.get(objective.id);
      return {
        ...objective,
        answered: stats?.answered ?? 0,
        correct: stats?.correct ?? 0,
        drillAvailable: drillable.has(objective.id),
      };
    });
  }, [coverage, drillableIds, objectives]);
  const dueItems = reviewItems
    .filter((i) => i.dueAt !== undefined && i.dueAt <= reviewClock)
    .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0) || a.question.id.localeCompare(b.question.id));
  const studyDeskCount = countStudyDeskBadge(study.items, reviewClock);
  const reviewSignals = useMemo(
    () => reviewItems.map(({ question: q, attemptId, flagged, missed, unsure, dueAt }) => ({
      id: q.id,
      attemptId,
      objectiveIds: q.objectiveIds,
      flagged,
      missed,
      unsure: Boolean(unsure),
      dueAt,
    })),
    [reviewItems],
  );

  const startSpacedReview = async (batchSize: number = DEFAULT_REVIEW_BATCH_SIZE) => {
    if (busy || !dueItems.length) return;
    setBusy(true);
    setError(undefined);
    try {
      const limit = clampReviewBatchSize(batchSize);
      const sources = dueItems.slice(0, limit).map(i => ({ attemptId: i.attemptId, qid: i.question.id }));
      const { startGuestReview } = await loadGuestStore();
      const item = await startGuestReview(course, sources, currentBanks, { dueDrill: true });
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({ message: messageFrom(cause), retry: { kind: "spaced", batchSize } });
    } finally {
      setBusy(false);
    }
  };

  const startQueuedReview = async (batchSize: number = DEFAULT_REVIEW_BATCH_SIZE) => {
    if (busy || !filteredReview.length) return;
    setBusy(true);
    setError(undefined);
    try {
      const limit = clampReviewBatchSize(batchSize);
      const sources = filteredReview.slice(0, limit).map(item => ({ attemptId: item.attemptId, qid: item.question.id }));
      const { startGuestReview } = await loadGuestStore();
      const item = await startGuestReview(course, sources, currentBanks);
      setError(undefined);
      openAttempt(item.id);
    } catch {
      setError({
        message: "Unable to open these questions. Your original results are still saved.",
        retry: { kind: "queued", batchSize },
      });
    } finally {
      setBusy(false);
    }
  };

  const applyGuestFlag = async (item: GuestReviewItem, flagged: boolean) => {
    if (flagLock.current || loadingHistory) return;
    flagLock.current = true;
    setError(undefined);
    setFlaggingId(item.question.id);
    try {
      const { updateGuestAttempt } = await loadGuestStore();
      const updated = await updateGuestAttempt(course, item.attemptId, { qid: item.question.id, flagged }, historicalObjectives);
      if (!updated) throw new Error("Could not update this review flag. Try again.");
      setReviewItems((current) => current.flatMap((row) => row.question.id === item.question.id
        ? flagged || row.missed || row.unsure || (row.dueAt !== undefined && row.dueAt <= reviewClock)
          ? [{ ...row, flagged }]
          : []
        : [row]));
      setError(undefined);
      setDashboardRetry((count) => count + 1);
    } catch (cause) {
      setError({ message: messageFrom(cause), retry: { kind: "flag", item, flagged } });
    } finally {
      flagLock.current = false;
      setFlaggingId(undefined);
    }
  };
  const toggleGuestFlag = (item: GuestReviewItem) => applyGuestFlag(item, !item.flagged);

  const retryFailedAction = () => {
    const retry = error?.retry;
    setError(undefined);
    if (!retry) return;
    if (retry.kind === "dashboard") refreshDashboard();
    else if (retry.kind === "exam") void openExam();
    else if (retry.kind === "ai") void launchAIExam(retry.title, retry.questions, retry.settings, retry.guestAIId);
    else if (retry.kind === "quick-drill") startQuickDrill(retry.config);
    else if (retry.kind === "calculation-drill") startCalculationDrill();
    else if (retry.kind === "spaced") void startSpacedReview(retry.batchSize);
    else if (retry.kind === "queued") void startQueuedReview(retry.batchSize);
    else {
      const current = reviewItems.find((row) => row.attemptId === retry.item.attemptId && row.question.id === retry.item.question.id) ?? retry.item;
      void applyGuestFlag(current, retry.flagged);
    }
  };

  const transport = useMemo<GuestExamTransport | undefined>(() => {
    if (!selectedId) return;
    const gradingState = { deferred: false };
    return {
      retryMissed: async () => {
        if (gradingState.deferred) throw new Error("Verify the current answer key before retrying missed questions.");
        const { startGuestReview } = await loadGuestStore();
        const item = await startGuestReview(course, [{ attemptId: selectedId }], currentBanks);
        openAttempt(item.id);
      },
      verify: async () => {
        const { verifyGuestAttempt } = await loadGuestStore();
        const attempt = await verifyGuestAttempt(course, selectedId, historicalObjectives, currentBanks);
        if (!attempt) throw new Error("This saved guest attempt is unavailable in this browser.");
        gradingState.deferred = Boolean(attempt.gradingDeferred);
        return attempt;
      },
      load: async () => {
        const { getGuestAttempt, verifyGuestAttempt } = await loadGuestStore();
        let attempt = await getGuestAttempt(course, selectedId, historicalObjectives, currentBanks);
        if (!attempt) throw new Error("This saved guest attempt is unavailable in this browser.");
        if (attempt.gradingDeferred && attempt.submittedAt === null) {
          try {
            attempt = await verifyGuestAttempt(course, selectedId, historicalObjectives, currentBanks) ?? attempt;
          } catch {
            // Keep the saved snapshot available; the exam retry action can verify again later.
          }
        }
        gradingState.deferred = Boolean(attempt.gradingDeferred);
        return attempt;
      },
      mutate: async (body: Record<string, unknown>, signal?: AbortSignal) => {
        const qid = typeof body.qid === "string" ? body.qid : undefined;
        const { updateGuestAttempt } = await withAbortSignal(loadGuestStore(), signal);
        const attempt = await withAbortSignal(updateGuestAttempt(course, selectedId, {
          qid,
          ...(body.answer !== undefined ? { answer: body.answer as Attempt["answers"][string] } : {}),
          ...(typeof body.flagged === "boolean" ? { flagged: body.flagged } : {}),
          ...(typeof body.cursor === "number" ? { cursor: body.cursor } : {}),
          ...(body.check === true ? { check: true } : {}),
          ...(body.action === "submit" ? { submit: true } : {}),
          ...(body.finalSync === true ? { finalSync: true } : {}),
        }, historicalObjectives, gradingState.deferred), signal);
        if (!attempt) throw new Error("This saved guest attempt is unavailable in this browser.");
        return attempt;
      },
      reportQuestion: async ({ qid, category, note }) => {
        const { guestQuestionReportSource } = await loadGuestStore();
        const source = await guestQuestionReportSource(course, selectedId, qid);
        if (!source) throw new Error("This saved question is no longer available in this browser.");
        const trimmedNote = note?.trim();
        return readData<{ id: string; status: string; detail: string | null }>(await fetch(courseApi(course) + "/guest-ai", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "report-question",
            category,
            ...(trimmedNote ? { note: trimmedNote } : {}),
            attemptId: selectedId,
            source,
          }),
          cache: "no-store",
        }));
      },
    };
  }, [course, currentBanks, historicalObjectives, selectedId, openAttempt]);

  const expired = useMemo(() => latestExpiredGuestAttempt(history), [history]);
  const staleExpired = useMemo(() => latestStaleExpiredGuestAttempt(history, reviewClock), [history, reviewClock]);

  if (selectedId && transport) return (
    <Suspense fallback={<CourseViewFallback label="Loading exam…" />}>
      <LazyExam customOnly={customOnly} key={selectedId} course={course} id={selectedId} initialQuestion={selectedQuestion || undefined}
        formulaPages={formulaPages} pointsPerQuestion={pointsPerQuestion} hasCatalogDrills={hasCatalogDrills} hasDrills={hasDrills} hasPremade={hasPremade}
        drillableObjectiveIds={drillableObjectiveIds} guestTransport={transport} />
    </Suspense>
  );

  // Prefer a resumable session, then the latest submission, just like the account picker.
  const versionActivity = history.filter(item => item.version && (item.submittedAt || !item.deadline || item.deadline > reviewClock))
    .sort((a, b) => Number(Boolean(a.submittedAt)) - Number(Boolean(b.submittedAt)) ||
      (b.submittedAt ?? b.updatedAt) - (a.submittedAt ?? a.updatedAt));

  const selectedActivity = versionActivity.find(item => item.version === version);

  const practicePdfAction = practicePdf ? (
    parsedPracticePdf ? (
      <button
        type="button"
        className="text-link"
        onClick={(event) =>
          openCitation(
            {
              course: parsedPracticePdf.course,
              documentId: parsedPracticePdf.documentId,
              page: parsedPracticePdf.page,
              label: "Practice PDF",
            },
            event.currentTarget,
          )
        }
      >
        Open practice PDF
      </button>
    ) : (
      <a href={practicePdf} className="text-link" target="_blank" rel="noreferrer">Open practice PDF</a>
    )
  ) : null;

  return <div className="workspace">
    {section !== "review" && <PracticeChoices selected={section} onSelect={chooseSection} hasPremade={hasPremade} hasDrills={hasDrills} />}
    {error && (
      <Notice error>
        <span className="notice-layout">
          <span>{error.message}</span>
          <span className="notice-actions">
            <button className="inline-action" type="button"
              disabled={loadingHistory || busy || Boolean(flaggingId)} onClick={retryFailedAction}>
              {loadingHistory || busy || Boolean(flaggingId) ? "Retrying…" : "Try again"}
            </button>
            <button className="inline-action notice-dismiss" type="button" onClick={() => setError(undefined)}>
              Dismiss
            </button>
          </span>
        </span>
      </Notice>
    )}
    {section !== "review" && staleExpired && (
      <Notice>
        <span className="notice-layout">
          <span>
            Time ended for {staleExpired.title}. Finalizing your results awaits answer key verification.
          </span>
          <span className="notice-actions">
            <button
              className="inline-action"
              type="button"
              disabled={loadingHistory}
              onClick={premadeUnavailable ? () => location.reload() : refreshDashboard}
            >
              {loadingHistory ? "Retrying…" : "Try again"}
            </button>
          </span>
        </span>
      </Notice>
    )}
    {section !== "review" && expired && <div className="resume">
      <div><strong>Time ended</strong><p>{expired.title}</p></div>
      <button className="button secondary" type="button" onClick={() => viewGuestResult(expired.id)}>View results</button>
    </div>}
    {section !== "review" && unfinished && <div className="resume">
      <div><strong>{unfinished.title}</strong><p>{unfinished.answered} of {unfinished.total} answered</p></div>
      <button className="button secondary" type="button" onClick={() => openAttempt(unfinished.id)}>Resume</button>
    </div>}
    {section === "premade" &&
      <section className="panel practice-primary guest-primary" aria-labelledby="guest-practice-title">
        <h2 id="guest-practice-title">Choose an exam</h2>
        {bankUnavailable ? (
          <Notice error>
            <span className="notice-layout">
              <span>The question bank is temporarily unavailable. Your saved work is still here.</span>
              <span className="notice-actions">
                <button className="inline-action" type="button" onClick={() => location.reload()}>Try again</button>
                {practicePdfAction}
              </span>
            </span>
          </Notice>
        ) : correctionsUnavailable ? (
          <Notice error>
            <span className="notice-layout">
              <span>Exam corrections are temporarily unavailable. Your saved work is still here.</span>
              <span className="notice-actions">
                <button className="inline-action" type="button" onClick={() => location.reload()}>Try again</button>
                {practicePdfAction}
              </span>
            </span>
          </Notice>
        ) : !versions.length ? <Notice>No premade exams are available for this course yet.</Notice> : <div className="form-stack">
          <PremadePicker activity={versionActivity} course={course} versions={versions} details={examDetails}
            minutes={suggestedMinutes} points={pointsPerQuestion}
            value={version} onSelect={setVersion} documents={calculationDocuments} name="guest-version" />
          <ExamSettings course={course} version={version} previous={selectedActivity} mode={mode} minutes={minutes}
            suggestedMinutes={suggestedMinutes} setMode={setMode} setMinutes={setMinutes} busy={busy} onStart={() => void openExam()} />
        </div>}
      </section>}

    {section !== "review" && aiActivated && <div className="ai-workspace" hidden={section !== "ai"}>
      <Suspense fallback={<CourseViewFallback label="Loading AI exams…" />}>
        <LazyGuestAIExams
          key={course}
          documents={documents}
          coverage={objectiveCoverage}
          course={course}
          objectives={objectives}
          customOnly={customOnly}
          attempts={history}
          onLaunch={launchAIExam}
          onResumeAttempt={resumeGuestAttempt}
          onViewResult={viewGuestResult}
          onRenamed={handleGuestAIRenamed}
          onPremade={hasPremade ? () => chooseSection("premade") : undefined}
        />
      </Suspense>
    </div>}

    {section === "drills" && hasDrills && (
      <Suspense fallback={<CourseViewFallback label="Loading quick drills…" />}>
        <LazyQuickDrillsPanel
          hasCatalogDrills={hasCatalogDrills}
          objectives={objectives}
          drillableObjectiveIds={drillableObjectiveIds}
          calculationTopics={calculationTopics}
          drillItems={drillItems}
          drillPoolLoading={drillPoolLoading}
          initialObjectiveId={initialObjectiveId}
          onClearInitialObjective={() => setInitialObjectiveId(undefined)}
          unavailableObjective={unavailableObjective}
          onOpenAiForObjective={openAiForObjective}
          onDismissUnavailableObjective={() => setUnavailableObjective(undefined)}
          calculationFocus={calculationFocus}
          onCalculationFocusChange={setCalculationFocus}
          busy={busy}
          onStartQuickDrill={startQuickDrill}
          onStartCalculationDrill={startCalculationDrill}
        />
      </Suspense>
    )}

    {section === "review" && <>
      <ReviewNavigation section={reviewSection} navigate={navigate} queue={reviewItems.length} desk={studyDeskCount} historyCount={history.length} objectives={objectiveCoverage.length} loading={loadingHistory} />
      {reviewSection === "queue" && (
        <Suspense fallback={<CourseViewFallback label="Loading review queue…" />}>
          <LazyReviewQueuePanel
            course={course}
            customOnly={customOnly}
            hasDrills={hasDrills}
            headingId="guest-review-title"
            description="Missed, flagged, unsure, and due questions from your completed attempts stay in this browser."
            items={reviewQueueRows}
            dueCount={dueItems.length}
            hasSubmissions={history.some((entry) => Boolean(entry.submittedAt))}
            objectives={historicalObjectives}
            filter={filter}
            onFilterChange={(next) => navigate("queue", next)}
            reviewClock={reviewClock}
            busy={busy}
            flagDisabled={loadingHistory || Boolean(flaggingId)}
            onStartQueuedReview={(batchSize) => void startQueuedReview(batchSize)}
            onStartSpacedReview={(batchSize) => void startSpacedReview(batchSize)}
            onToggleFlag={(row) => {
              const match = reviewItems.find((entry) => entry.attemptId === row.attemptId && entry.question.id === row.id);
              if (match) void toggleGuestFlag(match);
            }}
            reviewAnswerHref={(row) =>
              courseLink(course) +
              "?view=review&attempt=" +
              encodeURIComponent(row.attemptId) +
              "&question=" +
              encodeURIComponent(row.id) +
              "&section=queue&filter=" +
              filter
            }
            study={study}
            loading={loadingHistory}
            banner={
              staleReviewCount > 0 && !staleDismissed ? (
                <div style={{ marginTop: ".75rem" }}>
                  <Notice>
                    <span className="notice-layout">
                      <span>
                        {staleReviewCount} saved attempt{staleReviewCount === 1 ? " is" : "s are"} awaiting answer key verification.
                      </span>
                      <span className="notice-actions">
                        <button className="inline-action" type="button" disabled={loadingHistory} onClick={refreshDashboard}>
                          {loadingHistory ? "Retrying…" : "Try again"}
                        </button>
                        <button className="inline-action notice-dismiss" type="button" onClick={() => setStaleDismissed(true)}>
                          Dismiss
                        </button>
                      </span>
                    </span>
                  </Notice>
                </div>
              ) : undefined
            }
          />
        </Suspense>
      )}
      {reviewSection === "desk" && (loadingHistory ? <Notice>Loading study desk…</Notice> : (
        <Suspense fallback={<CourseViewFallback label="Loading study desk…" />}>
          <LazyStudyDeskPanel
            course={course}
            coverage={objectiveCoverage}
            misses={reviewSignals}
            study={study}
            documents={documents}
            clock={reviewClock}
            hasDrills={hasDrills}
            customOnly={customOnly}
            initialSection={deskIntent}
            dueQuestionCount={dueItems.length}
            spacedReviewBusy={busy}
            onStartSpacedReview={(batchSize) => void startSpacedReview(batchSize)}
          />
        </Suspense>
      ))}
      <div>
        {reviewSection === "objectives" && (
          <>
            {bankUnavailable && !drillableIds.length && (
              <div style={{ marginBottom: "1rem" }}>
                <Notice error>
                  <span className="notice-layout">
                    <span>
                      Objective drills are temporarily unavailable while the question bank cannot be reached. You can still build an AI exam or ask Tutor.
                    </span>
                    <span className="notice-actions">
                      <button className="inline-action" type="button" onClick={() => location.reload()}>
                        Retry
                      </button>
                    </span>
                  </span>
                </Notice>
              </div>
            )}
            <Suspense fallback={<CourseViewFallback label="Loading objectives…" />}>
              <LazyObjectivesMatrix
                course={course}
                items={objectiveCoverage}
                canPracticeDrill={hasDrills}
                busy={busy}
                customOnly={customOnly}
                showStudyPlan
                onOpenStudyDesk={() => navigate("desk", filter, { desk: "plan" })}
                headingId="guest-objectives-title"
                onPractice={startQuickDrill}
              />
            </Suspense>
          </>
        )}

        {reviewSection === "history" && (
          <Suspense fallback={<CourseViewFallback label="Loading history…" />}>
            <LazyReviewHistory local loading={loadingHistory} attempts={history} action={(entry) => {
              const needsRetry = Boolean(entry.needsRefresh && (entry.submittedAt || (entry.deadline !== null && reviewClock > 0 && entry.deadline <= reviewClock)));
              return <button type="button" className="button secondary small" onClick={() => location.assign(courseLink(course) + "?view=" + (entry.submittedAt ? "review" : "practice") + "&attempt=" + encodeURIComponent(entry.id) + (entry.submittedAt ? "&section=history&result=all&filter=" + filter : ""))}>{needsRetry ? "Retry" : entry.submittedAt ? "Results" : "Resume"}</button>;
            }} />
          </Suspense>
        )}
      </div>
    </>}
  </div>;
}
