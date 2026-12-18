"use client";

import { useEffect, useState } from "react";
import { Check, Flag } from "lucide-react";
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

const POLL_INTERVAL_MS = 3_000;
const POLL_TIMEOUT_MS = 60_000;
const MAX_POLL_ERRORS = 3;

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
  return (
    <ModalDialog open={open} title="Report a question issue" locked={busy} onClose={() => !busy && onClose()}>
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
          <span>Details (optional)</span>
          <textarea
            rows={3}
            maxLength={500}
            disabled={busy}
            placeholder="Share what looks wrong or which slide or page disagrees."
            value={note}
            onChange={(event) => onNoteChange(event.target.value)}
          />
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
  const [pollError, setPollError] = useState("");
  const [pollCycle, setPollCycle] = useState(0);

  const reportId = report?.id;
  const isPending = Boolean(report && ["reviewing", "pending"].includes(report.status));

  useEffect(() => {
    if (!reportId || !isPending) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    let consecutiveErrors = 0;
    let timer: number | undefined;

    const schedule = () => {
      if (controller.signal.aborted) return;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= POLL_TIMEOUT_MS) {
        setPollError("Report review is taking longer than expected. Your report is still saved.");
        return;
      }
      timer = window.setTimeout(() => {
        if (controller.signal.aborted) return;
        if (Date.now() - startedAt >= POLL_TIMEOUT_MS) {
          setPollError("Report review is taking longer than expected. Your report is still saved.");
          return;
        }
        void getData<Report>(
          course,
          { view: "question-report", id: reportId, attemptId, qid: questionId },
          controller.signal,
        )
          .then((next) => {
            if (controller.signal.aborted) return;
            consecutiveErrors = 0;
            setPollError("");
            setReport(next);
            if (["reviewing", "pending"].includes(next.status)) {
              schedule();
            }
          })
          .catch(() => {
            if (controller.signal.aborted) return;
            consecutiveErrors += 1;
            if (consecutiveErrors >= MAX_POLL_ERRORS) {
              setPollError("Couldn’t refresh report status right now. Your report is still saved.");
              return;
            }
            schedule();
          });
      }, POLL_INTERVAL_MS);
    };

    schedule();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [course, attemptId, questionId, reportId, isPending, pollCycle]);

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
      setPollError("");
      setReport(next);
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
        {pollError ? (
          <Notice error>
            {pollError}{" "}
            <button
              type="button"
              className="inline-action"
              onClick={() => {
                setPollError("");
                setPollCycle((count) => count + 1);
              }}
            >
              Check status again
            </button>
          </Notice>
        ) : (
          <Notice>{report.detail ?? "The report is being reviewed."}</Notice>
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
