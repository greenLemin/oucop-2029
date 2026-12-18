"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Flag } from "lucide-react";
import { handoffFocus } from "@/hooks/focus-handoff";
import { attemptLink, getData, messageFrom, postData } from "./client";
import { ModalDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";

const categories = {
  answer_key: "Wrong answer key",
  rationale: "Incorrect rationale",
  wording: "Unclear wording or choices",
  citation: "Citation problem",
};
type Category = keyof typeof categories;
type Report = { id: string; status: string; detail: string | null };

function ReportModal({
  open,
  busy,
  error,
  category,
  onCategoryChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  error: string;
  category: Category;
  onCategoryChange: (next: Category) => void;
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
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirmationRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (!report || !["reviewing", "pending"].includes(report.status)) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void getData<Report>(
        course,
        { view: "question-report", id: report.id, attemptId, qid: questionId },
        controller.signal,
      )
        .then(setReport)
        .catch(() => undefined);
    }, 3000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [course, attemptId, questionId, report]);

  async function send() {
    setBusy(true);
    setError("");
    try {
      const next = await postData<Report>(course, {
        action: "report-question",
        attemptId,
        qid: questionId,
        category,
      });
      setReport(next);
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
        <Notice ref={confirmationRef} tabIndex={-1}>{report.detail ?? "The report is being reviewed."}</Notice>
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
        onCategoryChange={setCategory}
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
  send: (questionId: string, category: Category) => Promise<Report>;
}) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<Category>("answer_key");
  const [report, setReport] = useState<Report>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirmationRef = useRef<HTMLParagraphElement>(null);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const next = await send(questionId, category);
      setReport(next);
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
        onCategoryChange={setCategory}
        onClose={() => setOpen(false)}
        onSubmit={() => void submit()}
      />
    </>
  );
}
