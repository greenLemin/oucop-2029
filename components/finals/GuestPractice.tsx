"use client";
import StudyDesk, {
  MistakeNoteButton,
  MistakeNoteDrawer,
  NextFocusRibbon,
} from "./StudyDesk";
import { useStudy } from "./useStudy";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bookmark,
  CheckCircle2,
  Clock,
  MessageCircle,
  RotateCcw,
} from "lucide-react";
import type {
  Attempt,
  Objective,
  PracticeFormat,
  Question,
} from "@/lib/finals/types";
import type { CustomSettings } from "@/lib/finals/custom-types";
import type {
  GuestAttemptSummary,
  GuestBanks,
  GuestReviewItem,
  GuestTutorAttemptContext,
} from "@/lib/finals/guest-store";
import {
  calculationDrill,
  eligibleTemplates,
} from "@/lib/finals/calculation-templates";
import {
  selectGuestDrillQuestions,
  type GuestBank,
} from "@/lib/finals/guest-practice";
import { Exam, type GuestExamTransport } from "./Exam";
import { courseApi, courseLink, sourceLink } from "@/lib/finals/links";
import {
  guestDashboard,
  startGuestReview,
  startGuestAttempt,
  startGuestDrill,
  startGuestAIExam,
  getGuestAttempt,
  updateGuestAttempt,
  guestQuestionReportSource,
} from "@/lib/finals/guest-store";
import { messageFrom, readData } from "./client";
import { GuestAIExams } from "./GuestAIExams";
import { ExamSettings, PremadePicker } from "./PremadePicker";
import { Notice, PracticeChoices, type PracticeTool } from "./Shared";
import { ReviewNavigation, useReviewNavigation } from "./ReviewNavigation";
import { ReviewHistory } from "./ReviewHistory";
import { ObjectivesMatrix } from "./ObjectivesMatrix";

type Section = PracticeTool | "review";

type RetryAction =
  | { kind: "dashboard" }
  | { kind: "exam" }
  | {
      kind: "ai";
      title: string;
      questions: Question[];
      settings: CustomSettings;
      guestAIId: string;
    }
  | { kind: "quick-drill"; topic: string }
  | { kind: "calculation-drill" }
  | { kind: "spaced" }
  | { kind: "queued" }
  | { kind: "flag"; item: GuestReviewItem; flagged: boolean };

type PracticeError = { message: string; retry: RetryAction };

function courseBanks(
  course: string,
  revisions: GuestBanks["revisions"],
): GuestBanks {
  // Only share concurrent reads. A later start should see newly published corrections.
  const pending = new Map<string, Promise<GuestBank>>();
  return {
    revisions,
    load(version) {
      const cached = pending.get(version);
      if (cached) return cached;
      const request = fetch(
        courseApi(course) +
          "/guest-bank?version=" +
          encodeURIComponent(version),
        { cache: "no-store", signal: AbortSignal.timeout(15000) },
      )
        .then(readData<GuestBank>)
        .then((bank) => {
          if (
            bank.version !== version ||
            !bank.questions?.length ||
            !bank.revision
          )
            throw new Error("Could not load this exam. Try again.");
          return bank;
        })
        .finally(() => pending.delete(version));
      pending.set(version, request);
      return request;
    },
  };
}

export function GuestPractice({
  documents,
  course,
  examDetails,
  revisions,
  drillableIds,
  calculationDocuments = [],
  objectives,
  historicalObjectives = objectives,
  formulaPages,
  pointsPerQuestion,
  suggestedMinutes,
  customOnly,
  hasPremade,
  practicePdf,
  initialAttempt,
  initialQuestion,
  initialSection,
}: {
  documents: import("@/lib/finals/types").DocumentSummary[];
  course: string;
  examDetails: PracticeFormat["versions"];
  revisions: GuestBanks["revisions"];
  drillableIds: string[];
  calculationDocuments?: { id: string; title: string }[];
  objectives: Objective[];
  historicalObjectives?: Objective[];
  formulaPages: Record<string, number>;
  pointsPerQuestion?: number;
  suggestedMinutes?: number;
  customOnly?: boolean;
  hasPremade: boolean;
  practicePdf?: string;
  initialAttempt?: string;
  initialQuestion?: string;
  initialSection: Section;
}) {
  const versions = Object.keys(examDetails);
  const correctionsUnavailable = !revisions;
  const currentBanks = useMemo(
    () => courseBanks(course, revisions),
    [course, revisions],
  );
  const [version, setVersion] = useState(versions[0] ?? "");
  const [mode, setMode] = useState<"exam" | "study">("exam");
  const [minutes, setMinutes] = useState(() =>
    suggestedMinutes ? String(suggestedMinutes) : "",
  );
  const [focus, setFocus] = useState("mixed");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const id = new URLSearchParams(window.location.search).get("objective");
      if (id && objectives.some((o) => o.id === id)) setFocus(id);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [objectives]);
  const [calculationFocus, setCalculationFocus] = useState("mixed");
  const { section: reviewSection, filter, navigate } = useReviewNavigation();
  const [visibleReviewCount, setVisibleReviewCount] = useState(10);
  const [section, setSection] = useState<Section>(initialSection);
  const [selectedId, setSelectedId] = useState(initialAttempt ?? "");
  const [selectedQuestion, setSelectedQuestion] = useState(
    initialQuestion ?? "",
  );
  const [unfinished, setUnfinished] = useState<GuestAttemptSummary>();
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [history, setHistory] = useState<GuestAttemptSummary[]>([]);
  const [reviewItems, setReviewItems] = useState<GuestReviewItem[]>([]);
  const [contexts, setContexts] = useState<GuestTutorAttemptContext[]>([]);
  const [staleReviewCount, setStaleReviewCount] = useState(0);
  const [staleDismissed, setStaleDismissed] = useState(false);
  const [dashboardRetry, setDashboardRetry] = useState(0);
  const [flaggingId, setFlaggingId] = useState<string>();
  const flagLock = useRef(false);
  const [error, setError] = useState<PracticeError>();
  const [busy, setBusy] = useState(false);
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  const study = useStudy(section === "review" ? course : "");

  const refreshDashboard = useCallback(() => {
    setError(undefined);
    setStaleDismissed(false);
    setLoadingHistory(true);
    setDashboardRetry((count) => count + 1);
  }, []);

  const updateLocation = useCallback(
    (nextSection: Section, attemptId?: string, questionId?: string) => {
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
    },
    [],
  );

  const openAttempt = useCallback(
    (id: string, questionId?: string) => {
      const url =
        courseLink(course) +
        "?view=practice&attempt=" +
        encodeURIComponent(id) +
        (questionId ? "&question=" + encodeURIComponent(questionId) : "");
      location.assign(url);
    },
    [course],
  );

  const chooseSection = useCallback(
    (next: Section) => {
      setSelectedQuestion("");
      setSelectedId("");
      setSection(next);
      updateLocation(next);
    },
    [updateLocation],
  );

  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      setSelectedId(params.get("attempt") ?? "");
      setSelectedQuestion(params.get("question") ?? "");
      const tool = params.get("tool");
      setSection(
        params.get("view") === "review"
          ? "review"
          : tool === "ai" || tool === "drills" || tool === "premade"
            ? tool
            : !hasPremade
              ? "ai"
              : "premade",
      );
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [hasPremade]);

  // The exam owns its current attempt. Loading history here would regrade the
  // entire course in the background on every answer and cursor change.
  useEffect(() => {
    if (selectedId) return;
    let active = true;
    const refresh = () => {
      void guestDashboard(course, objectives, currentBanks)
        .then(({ attempts, review, contexts, staleCount }) => {
          if (!active) return;
          setHistory(attempts);
          setUnfinished(
            attempts.find(
              (item) =>
                !item.submittedAt &&
                (!item.deadline || item.deadline > Date.now()),
            ),
          );
          setReviewItems(review);
          setStaleReviewCount(staleCount);
          setContexts(contexts);
          setError((current) =>
            current?.retry.kind === "dashboard" ? undefined : current,
          );
        })
        .catch(() => {
          if (active)
            setError({
              message:
                "Browser storage is unavailable. Guest practice cannot be saved in this browser.",
              retry: { kind: "dashboard" },
            });
        })
        .finally(() => {
          if (active) setLoadingHistory(false);
        });
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) refresh();
    };
    const timer = window.setTimeout(refresh, 0);
    window.addEventListener("pageshow", restore);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("pageshow", restore);
    };
  }, [course, currentBanks, dashboardRetry, objectives, selectedId]);

  const openExam = async () => {
    if (!version || busy || correctionsUnavailable) return;
    setBusy(true);
    setError(undefined);
    try {
      const bank = await currentBanks.load(version);
      const item = await startGuestAttempt(
        course,
        version,
        bank.questions,
        mode,
        minutes ? Number(minutes) : undefined,
        bank.revision,
      );
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({
        message: "Could not start this exam. Try again. " + messageFrom(cause),
        retry: { kind: "exam" },
      });
    } finally {
      setBusy(false);
    }
  };

  const launchAIExam = useCallback(
    async (
      title: string,
      questions: Question[],
      settings: CustomSettings,
      guestAIId: string,
    ) => {
      if (busy) return;
      setBusy(true);
      setError(undefined);
      try {
        const item = await startGuestAIExam(
          course,
          title,
          questions,
          settings.mode,
          settings.minutes,
          guestAIId,
        );
        setError(undefined);
        openAttempt(item.id);
      } catch (cause) {
        setError({
          message:
            cause instanceof Error
              ? cause.message
              : "The generated exam could not be started in this browser.",
          retry: { kind: "ai", title, questions, settings, guestAIId },
        });
      } finally {
        setBusy(false);
      }
    },
    [busy, course, openAttempt],
  );

  const makeDrill = async (
    title: string,
    drillType: "catalog" | "calculation",
    loadQuestions: () => Question[] | Promise<Question[]>,
    retry: RetryAction,
  ) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const questions = await loadQuestions();
      if (!questions.length)
        throw new Error("No questions are available for this topic.");
      const item = await startGuestDrill(course, title, questions, drillType);
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({
        message: "Could not start this drill. Try again. " + messageFrom(cause),
        retry,
      });
    } finally {
      setBusy(false);
    }
  };
  const startQuickDrill = (topic: string) => {
    const title =
      topic === "mixed"
        ? "Mixed practice"
        : (objectives.find((o) => o.id === topic)?.title ?? topic);
    void makeDrill(
      "Quick drill · " + title,
      "catalog",
      async () => {
        const response = await fetch(
          courseApi(course) + "/guest-bank?pool=drills",
          {
            cache: "no-store",
            signal: AbortSignal.timeout(15000),
          },
        );
        const { questions } = await readData<{ questions: Question[] }>(
          response,
        );
        return selectGuestDrillQuestions(
          {},
          questions,
          objectives,
          topic,
          reviewItems,
        );
      },
      { kind: "quick-drill", topic },
    );
  };
  const startCalculationDrill = () => {
    void makeDrill(
      "Calculation drill · " +
        (calculationFocus === "mixed"
          ? "Mixed calculations"
          : calculationFocus),
      "calculation",
      () =>
        calculationDrill(
          course,
          { documents: calculationDocuments, objectives },
          calculationFocus,
          [],
        ),
      { kind: "calculation-drill" },
    );
  };
  const hasCalculationDrills = eligibleTemplates(course, objectives).length > 0;
  const hasDrills = hasPremade || hasCalculationDrills;
  const filteredReview = reviewItems.filter(
    ({ missed, flagged }) =>
      filter === "all" || (filter === "missed" ? missed : flagged),
  );
  const visibleReview = filteredReview.slice(0, visibleReviewCount);
  const objectiveCoverage = useMemo(() => {
    const totals = new Map<string, { answered: number; correct: number }>();
    for (const ctx of contexts) {
      for (const entry of ctx.objectives) {
        const current = totals.get(entry.id) ?? { answered: 0, correct: 0 };
        current.answered += entry.total;
        current.correct += entry.correct;
        totals.set(entry.id, current);
      }
    }
    return objectives.map((objective) => {
      const stats = totals.get(objective.id) ?? { answered: 0, correct: 0 };
      return {
        ...objective,
        ...stats,
        drillAvailable: drillableIds.includes(objective.id),
      };
    });
  }, [contexts, drillableIds, objectives]);
  const [reviewClock, setReviewClock] = useState(0);
  useEffect(() => {
    const refresh = () => setReviewClock(Date.now());
    const timer = window.setInterval(refresh, 60000);
    const initial = window.setTimeout(refresh, 0);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, []);
  const dueItems = reviewItems
    .filter((i) => i.dueAt !== undefined && i.dueAt <= reviewClock)
    .sort(
      (a, b) =>
        (a.dueAt ?? 0) - (b.dueAt ?? 0) ||
        a.question.id.localeCompare(b.question.id),
    );
  const dueBatch = dueItems.slice(0, 5);
  const dueCardsCount = study.items.filter(
    (item) =>
      item.kind === "card" &&
      !item.suspended &&
      (!item.dueAt || item.dueAt <= reviewClock),
  ).length;
  const reviewSignals = useMemo(
    () =>
      reviewItems.map(({ question: q, attemptId, flagged, missed, dueAt }) => ({
        id: q.id,
        attemptId,
        objectiveIds: q.objectiveIds,
        flagged,
        missed,
        dueAt,
      })),
    [reviewItems],
  );

  const startSpacedReview = async () => {
    if (busy || !dueItems.length) return;
    setBusy(true);
    setError(undefined);
    try {
      const sources = dueBatch.map((i) => ({
        attemptId: i.attemptId,
        qid: i.question.id,
      }));
      const item = await startGuestReview(course, sources, currentBanks, {
        dueDrill: true,
      });
      setError(undefined);
      openAttempt(item.id);
    } catch (cause) {
      setError({ message: messageFrom(cause), retry: { kind: "spaced" } });
    } finally {
      setBusy(false);
    }
  };

  const startQueuedReview = async () => {
    if (busy || !filteredReview.length) return;
    setBusy(true);
    setError(undefined);
    try {
      const sources = filteredReview
        .slice(0, 15)
        .map((item) => ({ attemptId: item.attemptId, qid: item.question.id }));
      const item = await startGuestReview(course, sources, currentBanks);
      setError(undefined);
      openAttempt(item.id);
    } catch {
      setError({
        message:
          "Unable to open these questions. Your original results are still saved.",
        retry: { kind: "queued" },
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
      const updated = await updateGuestAttempt(
        course,
        item.attemptId,
        { qid: item.question.id, flagged },
        historicalObjectives,
      );
      if (!updated)
        throw new Error("Could not update this review flag. Try again.");
      setReviewItems((current) =>
        current.flatMap((row) =>
          row.question.id === item.question.id
            ? flagged ||
              row.missed ||
              (row.dueAt !== undefined && row.dueAt <= reviewClock)
              ? [{ ...row, flagged }]
              : []
            : [row],
        ),
      );
      setError(undefined);
      setDashboardRetry((count) => count + 1);
    } catch (cause) {
      setError({
        message: messageFrom(cause),
        retry: { kind: "flag", item, flagged },
      });
    } finally {
      flagLock.current = false;
      setFlaggingId(undefined);
    }
  };
  const toggleGuestFlag = (item: GuestReviewItem) =>
    applyGuestFlag(item, !item.flagged);

  const retryFailedAction = () => {
    const retry = error?.retry;
    setError(undefined);
    if (!retry) return;
    if (retry.kind === "dashboard") refreshDashboard();
    else if (retry.kind === "exam") void openExam();
    else if (retry.kind === "ai")
      void launchAIExam(
        retry.title,
        retry.questions,
        retry.settings,
        retry.guestAIId,
      );
    else if (retry.kind === "quick-drill") startQuickDrill(retry.topic);
    else if (retry.kind === "calculation-drill") startCalculationDrill();
    else if (retry.kind === "spaced") void startSpacedReview();
    else if (retry.kind === "queued") void startQueuedReview();
    else {
      const current =
        reviewItems.find(
          (row) =>
            row.attemptId === retry.item.attemptId &&
            row.question.id === retry.item.question.id,
        ) ?? retry.item;
      void applyGuestFlag(current, retry.flagged);
    }
  };

  const transport = useMemo<GuestExamTransport | undefined>(() => {
    if (!selectedId) return;
    const gradingState = { deferred: false };
    return {
      retryMissed: async () => {
        if (gradingState.deferred)
          throw new Error("Refresh exam corrections before retrying.");
        const item = await startGuestReview(
          course,
          [{ attemptId: selectedId }],
          currentBanks,
        );
        openAttempt(item.id);
      },
      load: async () => {
        const attempt = await getGuestAttempt(
          course,
          selectedId,
          historicalObjectives,
          currentBanks,
        );
        if (!attempt)
          throw new Error(
            "This saved guest attempt is unavailable in this browser.",
          );
        gradingState.deferred = Boolean(attempt.gradingDeferred);
        return attempt;
      },
      mutate: async (body: Record<string, unknown>) => {
        const qid = typeof body.qid === "string" ? body.qid : undefined;
        const attempt = await updateGuestAttempt(
          course,
          selectedId,
          {
            qid,
            ...(body.answer !== undefined
              ? { answer: body.answer as Attempt["answers"][string] }
              : {}),
            ...(typeof body.flagged === "boolean"
              ? { flagged: body.flagged }
              : {}),
            ...(typeof body.cursor === "number" ? { cursor: body.cursor } : {}),
            ...(body.check === true ? { check: true } : {}),
            ...(body.action === "submit" ? { submit: true } : {}),
            ...(body.finalSync === true ? { finalSync: true } : {}),
          },
          historicalObjectives,
          gradingState.deferred,
        );
        if (!attempt)
          throw new Error(
            "This saved guest attempt is unavailable in this browser.",
          );
        return attempt;
      },
      reportQuestion: async ({ qid, category }) => {
        const source = await guestQuestionReportSource(course, selectedId, qid);
        if (!source)
          throw new Error(
            "This saved question is no longer available in this browser.",
          );
        return readData<{ id: string; status: string; detail: string | null }>(
          await fetch(courseApi(course) + "/guest-ai", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "report-question",
              category,
              attemptId: selectedId,
              source,
            }),
            cache: "no-store",
          }),
        );
      },
    };
  }, [course, currentBanks, historicalObjectives, selectedId, openAttempt]);

  if (selectedId && transport)
    return (
      <Exam
        customOnly={customOnly}
        key={selectedId}
        course={course}
        id={selectedId}
        initialQuestion={selectedQuestion || undefined}
        formulaPages={formulaPages}
        pointsPerQuestion={pointsPerQuestion}
        guestTransport={transport}
      />
    );

  // Prefer a resumable session, then the latest submission, just like the account picker.
  const versionActivity = history
    .filter(
      (item) =>
        item.version &&
        (item.submittedAt || !item.deadline || item.deadline > reviewClock),
    )
    .sort(
      (a, b) =>
        Number(Boolean(a.submittedAt)) - Number(Boolean(b.submittedAt)) ||
        (b.submittedAt ?? b.updatedAt) - (a.submittedAt ?? a.updatedAt),
    );

  const selectedActivity = versionActivity.find(
    (item) => item.version === version,
  );

  return (
    <div className="workspace">
      {section !== "review" && (
        <PracticeChoices
          selected={section}
          onSelect={chooseSection}
          hasPremade={hasPremade}
          hasDrills
        />
      )}
      {error && (
        <Notice error>
          <span className="notice-layout">
            <span>{error.message}</span>
            <span className="notice-actions">
              <button
                className="inline-action"
                type="button"
                disabled={loadingHistory || busy || Boolean(flaggingId)}
                onClick={retryFailedAction}
              >
                {loadingHistory || busy || Boolean(flaggingId)
                  ? "Retrying…"
                  : "Retry"}
              </button>
              <button
                className="inline-action notice-dismiss"
                type="button"
                onClick={() => setError(undefined)}
              >
                Dismiss
              </button>
            </span>
          </span>
        </Notice>
      )}
      {section !== "review" && unfinished && (
        <div className="resume">
          <div>
            <strong>{unfinished.title}</strong>
            <p>
              {unfinished.answered} of {unfinished.total} answered
            </p>
          </div>
          <button
            className="button secondary"
            type="button"
            onClick={() => openAttempt(unfinished.id)}
          >
            Resume
          </button>
        </div>
      )}
      {section === "premade" && (
        <section
          className="panel practice-primary guest-primary"
          aria-labelledby="guest-practice-title"
        >
          <h2 id="guest-practice-title">Choose an exam</h2>
          {correctionsUnavailable ? (
            <Notice error>
              Exam corrections are temporarily unavailable. Your saved work is
              still here.{" "}
              <button
                className="inline-action"
                type="button"
                onClick={() => location.reload()}
              >
                Try again
              </button>
              {practicePdf && (
                <>
                  {" "}
                  ·{" "}
                  <a
                    href={practicePdf}
                    className="text-link"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open practice PDF
                  </a>
                </>
              )}
            </Notice>
          ) : !versions.length ? (
            <Notice>No premade exams are available for this course yet.</Notice>
          ) : (
            <div className="form-stack">
              <PremadePicker
                activity={versionActivity}
                course={course}
                versions={versions}
                details={examDetails}
                minutes={suggestedMinutes}
                points={pointsPerQuestion}
                value={version}
                onSelect={setVersion}
                documents={calculationDocuments}
                name="guest-version"
              />
              <ExamSettings
                course={course}
                version={version}
                previous={selectedActivity}
                mode={mode}
                minutes={minutes}
                suggestedMinutes={suggestedMinutes}
                setMode={setMode}
                setMinutes={setMinutes}
                busy={busy}
                onStart={() => void openExam()}
              />
            </div>
          )}
        </section>
      )}

      {section !== "review" && (
        <div className="ai-workspace" hidden={section !== "ai"}>
          <GuestAIExams
            documents={documents}
            coverage={objectiveCoverage}
            course={course}
            objectives={objectives}
            customOnly={customOnly}
            onLaunch={launchAIExam}
            onPremade={hasPremade ? () => chooseSection("premade") : undefined}
          />
        </div>
      )}

      {(section === "premade" || section === "ai") && (
        <AttemptHistory
          course={course}
          loading={loadingHistory}
          attempts={history}
          open={openAttempt}
        />
      )}

      {section === "drills" && (
        <>
          <section className="panel" aria-labelledby="guest-drill-title">
            <div className="panel-heading">
              <RotateCcw size={20} aria-hidden="true" />
              <h2 id="guest-drill-title">Quick drills</h2>
            </div>
            <p>
              Practice up to 10 questions with immediate feedback. Recently
              missed questions appear first.
            </p>
            <div className="form-stack">
              <label className="field">
                What to practice
                <select
                  value={focus}
                  onChange={(event) => setFocus(event.target.value)}
                >
                  <option value="mixed">Mixed practice</option>
                  {[...new Set(objectives.map(({ topic }) => topic))].map(
                    (topic) => (
                      <optgroup key={topic} label={topic}>
                        <option value={topic}>All {topic}</option>
                        {objectives
                          .filter((item) => item.topic === topic)
                          .map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.id} · {item.title}
                            </option>
                          ))}
                      </optgroup>
                    ),
                  )}
                </select>
              </label>
              <button
                className="button primary"
                type="button"
                disabled={busy}
                onClick={() => startQuickDrill(focus)}
              >
                {busy ? "Starting…" : "Start quick drill"}
              </button>
            </div>
            {hasCalculationDrills && (
              <section
                className="calculation-drill"
                aria-labelledby="guest-calculation-title"
              >
                <h3 id="guest-calculation-title">Practice calculations</h3>
                <p>
                  Three written problems with fresh values and immediate
                  feedback.
                </p>
                <label className="field narrow">
                  Calculation topic
                  <select
                    value={calculationFocus}
                    onChange={(event) =>
                      setCalculationFocus(event.target.value)
                    }
                  >
                    <option value="mixed">Mixed calculations</option>
                    {[...new Set(objectives.map(({ topic }) => topic))]
                      .filter(
                        (topic) =>
                          eligibleTemplates(
                            course,
                            objectives.filter((item) => item.topic === topic),
                          ).length > 0,
                      )
                      .map((topic) => (
                        <option key={topic} value={topic}>
                          {topic}
                        </option>
                      ))}
                  </select>
                </label>
                <button
                  className="button secondary"
                  type="button"
                  disabled={busy}
                  onClick={startCalculationDrill}
                >
                  {busy ? "Starting…" : "Start calculation drill"}
                </button>
              </section>
            )}
          </section>
          <AttemptHistory
            course={course}
            loading={loadingHistory}
            attempts={history.filter(({ kind }) => kind === "drill")}
            open={openAttempt}
          />
        </>
      )}

      {section === "review" && (
        <>
          <ReviewNavigation
            section={reviewSection}
            navigate={navigate}
            queue={reviewItems.length}
            desk={dueCardsCount}
            historyCount={history.length}
            objectives={objectiveCoverage.length}
          />
          {reviewSection === "queue" && (
            <>
              <section className="panel" aria-labelledby="guest-review-title">
                <div className="panel-split">
                  <div>
                    <h2 id="guest-review-title">Review queue</h2>
                    <p>
                      Missed, flagged, and due questions from your completed
                      attempts stay in this browser.
                    </p>
                  </div>
                  {(dueItems.length > 0 || filteredReview.length > 0) && (
                    <div className="button-row">
                      {dueItems.length > 0 ? (
                        <>
                          {filteredReview.length > 0 && (
                            <button
                              className="button secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void startQueuedReview()}
                            >
                              {busy
                                ? "Starting…"
                                : `Practice queue (${Math.min(15, filteredReview.length)})`}
                            </button>
                          )}
                          <button
                            className="button primary"
                            type="button"
                            disabled={busy}
                            onClick={() => void startSpacedReview()}
                          >
                            {busy
                              ? "Starting…"
                              : `Spaced review (${dueItems.length > dueBatch.length ? `${dueBatch.length} of ${dueItems.length}` : dueBatch.length})`}
                          </button>
                        </>
                      ) : (
                        <button
                          className="button primary"
                          type="button"
                          disabled={busy}
                          onClick={() => void startQueuedReview()}
                        >
                          {busy
                            ? "Starting…"
                            : `Start review drill (${Math.min(15, filteredReview.length)})`}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {staleReviewCount > 0 && !staleDismissed && (
                  <div style={{ marginTop: ".75rem" }}>
                    <Notice>
                      <span className="notice-layout">
                        <span>
                          {staleReviewCount} saved attempt
                          {staleReviewCount === 1 ? " is" : "s are"} awaiting
                          answer key verification.
                        </span>
                        <span className="notice-actions">
                          <button
                            className="inline-action"
                            type="button"
                            disabled={loadingHistory}
                            onClick={refreshDashboard}
                          >
                            {loadingHistory ? "Retrying…" : "Retry"}
                          </button>
                          <button
                            className="inline-action notice-dismiss"
                            type="button"
                            onClick={() => setStaleDismissed(true)}
                          >
                            Dismiss
                          </button>
                        </span>
                      </span>
                    </Notice>
                  </div>
                )}
                <div
                  className="filter-chips"
                  role="group"
                  aria-label="Filter guest review questions"
                >
                  {(
                    [
                      ["all", "All"],
                      ["missed", "Missed"],
                      ["flagged", "Flagged"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      type="button"
                      className="filter-chip"
                      key={value}
                      aria-pressed={filter === value}
                      onClick={() => {
                        navigate("queue", value);
                        setVisibleReviewCount(10);
                      }}
                    >
                      {label} ·{" "}
                      {value === "all"
                        ? reviewItems.length
                        : reviewItems.filter((item) =>
                            value === "missed" ? item.missed : item.flagged,
                          ).length}
                    </button>
                  ))}
                </div>
                {visibleReview.length ? (
                  <>
                    <ul className="content-list">
                      {visibleReview.map((item, index) => {
                        const canNote = item.missed || item.flagged;
                        const noteId = `mistake:${item.attemptId}:${item.question.id}`;
                        const noteItem = study.items.find(
                          (entry) => entry.id === noteId,
                        );
                        const hasNote = Boolean(
                          noteItem?.body?.trim() || noteItem?.category,
                        );
                        const noteOpen = canNote && Boolean(openNotes[noteId]);
                        const primarySource = item.question.sources?.[0];
                        const sourceHref = primarySource
                          ? sourceLink(course, primarySource)
                          : undefined;
                        const sourceLabel = primarySource?.label;
                        return (
                          <li
                            className="review-row"
                            key={item.question.id}
                            data-review-index={index}
                            tabIndex={-1}
                          >
                            <div className="review-row-main">
                              <div className="review-meta">
                                {item.missed ? (
                                  <span className="status-tag missed">
                                    <AlertCircle size={12} aria-hidden="true" />
                                    Missed
                                  </span>
                                ) : (
                                  <span className="status-tag correct">
                                    <CheckCircle2
                                      size={12}
                                      aria-hidden="true"
                                    />
                                    Correct
                                  </span>
                                )}
                                {item.flagged && (
                                  <span className="status-tag flagged">
                                    <Bookmark size={12} aria-hidden="true" />
                                    Flagged
                                  </span>
                                )}
                                {item.dueAt !== undefined &&
                                  item.dueAt <= reviewClock && (
                                    <span className="status-tag due">
                                      <Clock size={12} aria-hidden="true" />
                                      Due
                                    </span>
                                  )}
                                <span>Question {item.question.number}</span>
                              </div>
                              <strong className="review-stem">
                                {item.question.stem}
                              </strong>
                            </div>
                            <div className="review-row-actions">
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() =>
                                  location.assign(
                                    courseLink(course) +
                                      "?view=practice&attempt=" +
                                      encodeURIComponent(item.attemptId) +
                                      "&question=" +
                                      encodeURIComponent(item.question.id) +
                                      "&section=queue&filter=" +
                                      filter,
                                  )
                                }
                              >
                                Review answer
                              </button>
                              {canNote && (
                                <MistakeNoteButton
                                  open={noteOpen}
                                  hasNote={hasNote}
                                  stem={item.question.stem}
                                  onClick={() =>
                                    setOpenNotes((prev) => ({
                                      ...prev,
                                      [noteId]: !prev[noteId],
                                    }))
                                  }
                                />
                              )}
                              <button
                                className="icon-button"
                                type="button"
                                aria-pressed={item.flagged}
                                title={
                                  item.flagged
                                    ? "Remove review flag"
                                    : "Flag for review"
                                }
                                aria-label={
                                  (item.flagged
                                    ? "Remove flag from "
                                    : "Flag for review: ") +
                                  item.question.stem.slice(0, 100)
                                }
                                disabled={loadingHistory || Boolean(flaggingId)}
                                onClick={() => void toggleGuestFlag(item)}
                              >
                                <Bookmark
                                  size={16}
                                  aria-hidden="true"
                                  fill={item.flagged ? "currentColor" : "none"}
                                />
                              </button>
                              {item.missed && (
                                <a
                                  className="icon-button"
                                  title="Explain this miss"
                                  aria-label={
                                    "Explain this miss: " +
                                    item.question.stem.slice(0, 100)
                                  }
                                  href={
                                    courseLink(course) +
                                    "?view=" +
                                    (customOnly ? "ask" : "tutor") +
                                    "&attempt=" +
                                    encodeURIComponent(item.attemptId) +
                                    "&question=" +
                                    encodeURIComponent(item.question.id)
                                  }
                                >
                                  <MessageCircle size={16} aria-hidden="true" />
                                </a>
                              )}
                            </div>
                            {canNote && noteOpen && (
                              <MistakeNoteDrawer
                                attemptId={item.attemptId}
                                questionId={item.question.id}
                                stem={item.question.stem}
                                study={study}
                                sourceHref={sourceHref}
                                sourceLabel={sourceLabel}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {filteredReview.length > visibleReviewCount && (
                      <button
                        className="button secondary small"
                        style={{ marginTop: ".75rem" }}
                        type="button"
                        onClick={() => {
                          const next = visibleReviewCount;
                          setVisibleReviewCount((count) =>
                            Math.min(filteredReview.length, count + 10),
                          );
                          requestAnimationFrame(() =>
                            document
                              .querySelector<HTMLElement>(
                                '[data-review-index="' + next + '"]',
                              )
                              ?.focus(),
                          );
                        }}
                      >
                        Show{" "}
                        {Math.min(
                          10,
                          filteredReview.length - visibleReviewCount,
                        )}{" "}
                        more questions
                      </button>
                    )}
                  </>
                ) : (
                  <div className="empty">
                    <h3>
                      {reviewItems.length
                        ? "No questions match this filter"
                        : "Nothing waiting for review"}
                    </h3>
                    <p>
                      {reviewItems.length
                        ? "Choose another filter to see your queue."
                        : "Complete an exam or flag a question to build your review queue."}
                    </p>
                    {reviewItems.length ? (
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => navigate("queue", "all")}
                      >
                        Show all questions
                      </button>
                    ) : (
                      <a
                        className="text-link"
                        href={courseLink(course) + "?view=practice"}
                      >
                        Start practice
                      </a>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
          {reviewSection === "desk" &&
            (loadingHistory ? (
              <Notice>Loading study desk…</Notice>
            ) : (
              <>
                <NextFocusRibbon
                  coverage={objectiveCoverage}
                  misses={reviewSignals}
                  study={study}
                  hasDrills={hasDrills}
                  customOnly={customOnly}
                />
                <StudyDesk
                  course={course}
                  coverage={objectiveCoverage}
                  misses={reviewSignals}
                  study={study}
                  hasDrills={hasDrills}
                  customOnly={customOnly}
                />
              </>
            ))}
          <div>
            {reviewSection === "objectives" && (
              <ObjectivesMatrix
                course={course}
                items={objectiveCoverage}
                canPracticeDrill={hasPremade}
                busy={busy}
                customOnly={customOnly}
                showStudyPlan
                headingId="guest-objectives-title"
                onPractice={startQuickDrill}
              />
            )}

            {reviewSection === "history" && (
              <ReviewHistory
                local
                attempts={history}
                action={(entry) => (
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() =>
                      location.assign(
                        courseLink(course) +
                          "?view=practice&attempt=" +
                          encodeURIComponent(entry.id) +
                          "&section=history&filter=" +
                          filter,
                      )
                    }
                  >
                    {entry.needsRefresh && entry.submittedAt
                      ? "Retry"
                      : entry.submittedAt
                        ? "Results"
                        : "Resume"}
                  </button>
                )}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function AttemptHistory({
  attempts,
  open,
  course,
  loading,
}: {
  attempts: GuestAttemptSummary[];
  open: (id: string) => void;
  course: string;
  loading: boolean;
}) {
  if (loading)
    return (
      <p role="status" className="muted">
        Checking for saved attempts…
      </p>
    );
  if (!attempts.length) return null;
  return (
    <section className="ledger-section" aria-labelledby="guest-history-title">
      <div className="ledger-heading">
        <div className="ledger-heading-title">
          <h2 id="guest-history-title">Recent attempts</h2>
        </div>
        <a
          className="text-link history-link"
          href={courseLink(course) + "?view=review&section=history"}
        >
          View all history
        </a>
      </div>
      <ul className="content-list">
        {attempts.slice(0, 3).map((item) => {
          const pct =
            item.submittedAt && item.total
              ? Math.round(((item.score ?? 0) / item.total) * 100)
              : null;
          const tone =
            pct === null
              ? ""
              : pct >= 80
                ? "correct"
                : pct >= 60
                  ? "missed"
                  : "danger";
          return (
            <li className="content-row" key={item.id}>
              <div>
                <strong>{item.title}</strong>
                <p>
                  {item.needsRefresh
                    ? "Could not verify the answer key. Your progress is saved."
                    : item.submittedAt
                      ? `${item.score ?? 0}/${item.total} correct`
                      : `${item.answered}/${item.total} answered`}
                </p>
              </div>
              <div className="button-row" style={{ flex: "none" }}>
                {pct !== null && !item.needsRefresh && (
                  <span className={"status-tag " + tone}>{pct}%</span>
                )}
                <button
                  className="button secondary small"
                  type="button"
                  onClick={() => open(item.id)}
                >
                  {item.needsRefresh && item.submittedAt
                    ? "Retry"
                    : item.submittedAt
                      ? "Results"
                      : "Resume"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
