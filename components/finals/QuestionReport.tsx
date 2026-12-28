"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, Flag } from "lucide-react";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { ModalDialog } from "./ConfirmDialog";
import {
  isAbortError,
  isPendingReportStatus,
  startQuestionReportPolling,
} from "./question-report-polling";
import { Notice } from "./Shared";

const categories = {
  answer_key: "Wrong answer key, calculation, or units",
  rationale: "Incorrect or unsupported explanation",
  wording: "Ambiguous wording, missing information, or duplicate item",
  citation: "Wrong, irrelevant, or out-of-scope source",
};
type Category = keyof typeof categories;
type Report = { id: string; status: string; detail: string | null };
type PollState = "active" | "timed_out" | "error";

const MAX_REPORT_NOTE_LENGTH = 500;

function ReportModal({
  open,
  busy,
  error,
  category,
  note,
  onCategoryChange,
  onNoteChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  error: string;
  category: Category;
  note: string;
  onCategoryChange: (next: Category) => void;
  onNoteChange: (next: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const noteId = useId();
  const counterId = useId();
  return (
    <ModalDialog open={open} locked={busy} title="Report a question issue" onClose={() => !busy && onClose()}>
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
        <label className="field" htmlFor={noteId}>
          <span>Additional details (optional)</span>
          <textarea
            id={noteId}
            name="report-note"
            rows={3}
            maxLength={MAX_REPORT_NOTE_LENGTH}
            disabled={busy}
            value={note}
            aria-describedby={counterId}
            placeholder="Share clinical context, lecture or slide numbers, or why another option fits better…"
            onChange={(event) => onNoteChange(event.target.value)}
          />
          <span
            id={counterId}
            className="muted"
            style={{ fontSize: ".8125rem", fontWeight: 400, justifySelf: "end" }}
          >
            {note.length}/{MAX_REPORT_NOTE_LENGTH}
          </span>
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
  const [note, setNote] = useState("");
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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

    return startQuestionReportPolling({
      controllerRef: activeControllerRef,
      poll: async (signal) => {
        const next = await getData<Report>(
          course,
          { view: "question-report", id: currentReportId, attemptId, qid: questionId },
          signal,
        );
        if (signal.aborted) return "exit";
        setReport(next);
        if (!isPendingReportStatus(next.status)) return "stop";
        if (next.status !== reportStatus) return "exit";
        return "continue";
      },
      onTimeout: () => {
        setPollState("timed_out");
      },
      onFatalError: (cause) => {
        setPollError(messageFrom(cause));
        setPollState("error");
      },
    });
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
      const trimmedNote = note.trim();
      const next = await postData<Report>(course, {
        action: "report-question",
        attemptId,
        qid: questionId,
        category,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      });
      setPollState("active");
      setPollError("");
      setReport(next);
      setNote("");
      setOpen(false);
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
        <Notice>{report.detail ?? "The report is being reviewed."}</Notice>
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
        note={note}
        onCategoryChange={setCategory}
        onNoteChange={setNote}
        onClose={() => setOpen(false)}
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
  send: (questionId: string, category: Category, note?: string) => Promise<Report>;
}) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<Category>("answer_key");
  const [note, setNote] = useState("");
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const trimmedNote = note.trim();
      const next = await send(questionId, category, trimmedNote || undefined);
      setReport(next);
      setNote("");
      setOpen(false);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  if (report) {
    return (
      <div style={{ width: "100%", marginTop: ".5rem" }}>
        <Notice>{report.detail ?? "Report submitted for owner review."}</Notice>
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
        note={note}
        onCategoryChange={setCategory}
        onNoteChange={setNote}
        onClose={() => setOpen(false)}
        onSubmit={() => void submit()}
      />
    </>
  );
}
