"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Flag } from "lucide-react";
import { handoffFocus } from "@/hooks/focus-handoff";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { ModalDialog } from "./ConfirmDialog";
import {
  isAbortError,
  isPendingReportStatus,
  nextPollDelayMs,
  shouldStopPollingOnError,
} from "./question-report-polling";
import { Notice } from "./Shared";

const categories = {
  answer_key: "Wrong answer key",
  rationale: "Incorrect rationale",
  wording: "Unclear wording or choices",
  citation: "Citation problem",
};
type Category = keyof typeof categories;
type Report = { id: string; status: string; detail: string | null };
type PollState = "active" | "timed_out" | "error";

function ReportModal({
  open,
  busy,
  error,
  category,
  comment,
  onCategoryChange,
  onCommentChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  error: string;
  category: Category;
  comment: string;
  onCategoryChange: (next: Category) => void;
  onCommentChange: (next: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <ModalDialog open={open} title="Report a question issue" onClose={() => !busy && onClose()}>
      <form
        className="form-stack"
        style={{ marginTop: 0 }}
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <p className="app-dialog-copy">
          Tell us what needs a second look so we can verify it against course materials.
        </p>
        <fieldset className="answers" style={{ gap: ".45rem" }}>
          <legend className="sr-only">Report reason</legend>
          {Object.entries(categories).map(([value, label]) => {
            const active = category === value;
            return (
              <label key={value} className={"answer compact" + (active ? " selected" : "")} style={{ alignItems: "center" }}>
                <input
                  type="radio"
                  name="report-category"
                  value={value}
                  checked={active}
                  disabled={busy}
                  onChange={() => onCategoryChange(value as Category)}
                />
                <span
                  className="answer-badge"
                  aria-hidden="true"
                  style={{ width: "1.35rem", height: "1.35rem", borderRadius: "9999px", marginTop: 0 }}
                >
                  {active ? <Check size={12} strokeWidth={2.5} /> : null}
                </span>
                <span className="answer-body">{label}</span>
              </label>
            );
          })}
        </fieldset>
        <label className="field">
          <span>
            Details <span className="muted">(optional)</span>
          </span>
          <textarea
            rows={3}
            maxLength={600}
            disabled={busy}
            value={comment}
            placeholder="Cite a lecture slide, page number, or explain why the key or rationale seems off…"
            onChange={(event) => onCommentChange(event.target.value)}
          />
          <small className="muted" style={{ textAlign: "right" }}>
            {comment.length}/600
          </small>
        </label>
        {error && <Notice error>{error}</Notice>}
        <div className="app-dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? "Sending…" : "Send report"}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function QuestionReport({
  course,
  attemptId,
  questionId,
}: {
  course: string;
  attemptId: string;
  questionId: string;
}) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<Category>("answer_key");
  const [comment, setComment] = useState("");
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirmationRef = useRef<HTMLParagraphElement>(null);
  const [pollState, setPollState] = useState<PollState>("active");
  const [pollError, setPollError] = useState("");
  const [checking, setChecking] = useState(false);
  const activeControllerRef = useRef<AbortController | null>(null);

  const reportId = report?.id;
  const reportStatus = report?.status;

  useEffect(() => {
    return () => {
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
    };
  }, [course, attemptId, questionId, reportId]);

  useEffect(() => {
    if (!reportId || !isPendingReportStatus(reportStatus)) return;
    const currentReportId = reportId;

    let cancelled = false;
    let stopped = false;
    let attempts = 0;
    let timer: number | null = null;
    let visibleElapsedMs = 0;
    let visibleSince: number | null = document.visibilityState === "hidden" ? null : Date.now();
    let effectController: AbortController | null = null;

    function currentElapsedMs() {
      return visibleElapsedMs + (visibleSince === null ? 0 : Date.now() - visibleSince);
    }

    function clearPendingTimer() {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    }

    function scheduleNext() {
      if (cancelled || stopped || timer !== null || document.visibilityState === "hidden") {
        return;
      }
      const delay = nextPollDelayMs(attempts, currentElapsedMs());
      if (delay === null) {
        stopped = true;
        setPollState("timed_out");
        return;
      }
      timer = window.setTimeout(() => {
        timer = null;
        void runPoll();
      }, delay);
    }

    async function runPoll() {
      if (cancelled || stopped || document.visibilityState === "hidden") return;
      if (activeControllerRef.current) return;

      const controller = new AbortController();
      effectController = controller;
      activeControllerRef.current = controller;
      attempts += 1;

      try {
        const next = await getData<Report>(
          course,
          { view: "question-report", id: currentReportId, attemptId, qid: questionId },
          controller.signal,
        );
        if (cancelled) return;
        setReport(next);
        if (!isPendingReportStatus(next.status)) {
          stopped = true;
          return;
        }
        if (next.status !== reportStatus) {
          return;
        }
      } catch (cause) {
        if (cancelled || isAbortError(cause)) return;
        if (shouldStopPollingOnError(cause)) {
          stopped = true;
          setPollError(messageFrom(cause));
          setPollState("error");
          return;
        }
      } finally {
        if (activeControllerRef.current === controller) {
          activeControllerRef.current = null;
        }
        if (effectController === controller) {
          effectController = null;
        }
      }

      scheduleNext();
    }

    function onVisibilityChange() {
      if (cancelled || stopped) return;
      if (document.visibilityState === "hidden") {
        if (visibleSince !== null) {
          visibleElapsedMs += Date.now() - visibleSince;
          visibleSince = null;
        }
        clearPendingTimer();
      } else {
        if (visibleSince === null) {
          visibleSince = Date.now();
        }
        if (!activeControllerRef.current) {
          scheduleNext();
        }
      }
    }

    document.addEventListener("visibilitychange", onVisibilityChange);
    scheduleNext();

    return () => {
      cancelled = true;
      clearPendingTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (effectController) {
        effectController.abort();
        if (activeControllerRef.current === effectController) {
          activeControllerRef.current = null;
        }
      }
    };
  }, [course, attemptId, questionId, reportId, reportStatus]);

  async function checkStatus() {
    if (!report || activeControllerRef.current) return;
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setChecking(true);
    setPollError("");
    try {
      const next = await getData<Report>(
        course,
        { view: "question-report", id: report.id, attemptId, qid: questionId },
        controller.signal,
      );
      setReport(next);
      if (!isPendingReportStatus(next.status) || next.status !== report.status) {
        setPollState("active");
      } else {
        setPollState("timed_out");
      }
    } catch (cause) {
      if (isAbortError(cause)) return;
      setPollError(messageFrom(cause));
      setPollState("error");
    } finally {
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
      setChecking(false);
    }
  }

  async function send() {
    setBusy(true);
    setError("");
    try {
      const trimmed = comment.trim();
      const next = await postData<Report>(course, {
        action: "report-question",
        attemptId,
        qid: questionId,
        category,
        ...(trimmed ? { comment: trimmed } : {}),
      });
      setPollState("active");
      setPollError("");
      setReport(next);
      setComment("");
      setOpen(false);
      handoffFocus(confirmationRef);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  if (report) {
    const pollingStopped = isPendingReportStatus(report.status) && pollState !== "active";
    return (
      <div style={{ width: "100%", marginTop: ".5rem" }}>
        <Notice ref={confirmationRef} tabIndex={-1}>{report.detail ?? "The report is being reviewed."}</Notice>
        {pollingStopped && (
          <div style={{ marginTop: ".45rem", display: "grid", gap: ".45rem", justifyItems: "start" }}>
            <Notice error={pollState === "error"}>
              {pollState === "error"
                ? pollError || "Automatic status checks paused."
                : "Review is taking longer than expected. Automatic status checks have paused."}
            </Notice>
            <button
              type="button"
              className="button ghost small"
              disabled={checking}
              onClick={() => void checkStatus()}
            >
              {checking ? "Checking…" : "Check status"}
            </button>
          </div>
        )}
        {report.status === "corrected" && (
          <a
            className="text-link"
            style={{ display: "inline-block", marginTop: ".4rem" }}
            href={attemptLink(course, attemptId) + "&question=" + encodeURIComponent(questionId)}
          >
            View corrected feedback
          </a>
        )}
      </div>
    );
  }

  return (
    <>
      <button type="button" className="button ghost small" onClick={() => setOpen(true)}>
        <Flag size={14} aria-hidden="true" />
        Report issue
      </button>
      <ReportModal
        open={open}
        busy={busy}
        error={error}
        category={category}
        comment={comment}
        onCategoryChange={setCategory}
        onCommentChange={setComment}
        onClose={() => {
          setOpen(false);
          setComment("");
          setError("");
        }}
        onSubmit={() => void send()}
      />
    </>
  );
}

export function GuestQuestionReport({
  questionId,
  send,
}: {
  questionId: string;
  send: (questionId: string, category: Category, comment?: string) => Promise<Report>;
}) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<Category>("answer_key");
  const [comment, setComment] = useState("");
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirmationRef = useRef<HTMLParagraphElement>(null);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const trimmed = comment.trim();
      const next = await send(questionId, category, trimmed || undefined);
      setReport(next);
      setComment("");
      setOpen(false);
      handoffFocus(confirmationRef);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  if (report) {
    return (
      <div style={{ width: "100%", marginTop: ".5rem" }}>
        <Notice ref={confirmationRef} tabIndex={-1}>{report.detail ?? "Report submitted for owner review."}</Notice>
      </div>
    );
  }

  return (
    <>
      <button type="button" className="button ghost small" onClick={() => setOpen(true)}>
        <Flag size={14} aria-hidden="true" />
        Report issue
      </button>
      <ReportModal
        open={open}
        busy={busy}
        error={error}
        category={category}
        comment={comment}
        onCategoryChange={setCategory}
        onCommentChange={setComment}
        onClose={() => {
          setOpen(false);
          setComment("");
          setError("");
        }}
        onSubmit={() => void submit()}
      />
    </>
  );
}
