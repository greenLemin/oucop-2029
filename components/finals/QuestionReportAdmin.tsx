"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { findCourseSummary } from "@/lib/finals/course-meta";
import { messageFrom, readData } from "./client";
import type { QuestionView, Source, WrittenFieldResult } from "@/lib/finals/types";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  isAbortError,
  isPendingReportStatus,
  nextPollDelayMs,
  shouldStopPollingOnError,
} from "./question-report-polling";
import { Notice, SourceLinks } from "./Shared";

const reportStatusLabels: Record<string, string> = {
  needs_owner: "Needs approval",
  reviewing: "In review",
  corrected: "Corrected",
  pending: "Pending",
  no_change: "No change",
  rolled_back: "Restored",
};

function formatReportStatus(status: string) {
  if (Object.hasOwn(reportStatusLabels, status)) return reportStatusLabels[status];
  const plain = status.replaceAll("_", " ").trim();
  return plain ? plain[0].toUpperCase() + plain.slice(1) : status;
}

type Report = { id: string; course: string; question_id: string; category: string; note?: string | null; status: string; detail: string | null; shared: number; guest_ai?: number; guest_calc?: number; private_guest?: number };
type ReportDetail = { proposal?: { prior: { answer: string; rationale: string }; revision: { answer: string; rationale: string }; proofs: { source: Source; quote: string }[] }; question: QuestionView; rationale: string; answer?: string; sources: Source[]; note?: string | null; fieldResults?: WrittenFieldResult[]; proof?: {
  prior: { answer: string }; revision: { answer: string }; sources: Source[];
} };

export function QuestionReportAdmin() {
  const detailIdPrefix = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [queue, setQueue] = useState<{ autoPublish: boolean; reports: Report[] }>();
  const [openReport, setOpenReport] = useState<{ id: string; detail: ReportDetail }>();
  const [rollbackId, setRollbackId] = useState<string | null>(null);
  const [pollEpoch, setPollEpoch] = useState(0);
  const pollControllerRef = useRef<AbortController | null>(null);

  const hasPendingReports = Boolean(
    queue?.reports.some((report) => isPendingReportStatus(report.status)),
  );

  const load = useCallback(async () => {
    try {
      setQueue(await readData(await fetch("/api/finals-admin?view=question-reports", { cache: "no-store" })));
    } catch (cause) {
      setError(messageFrom(cause));
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    if (!hasPendingReports) return;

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
        return;
      }
      timer = window.setTimeout(() => {
        timer = null;
        void runPoll();
      }, delay);
    }

    async function runPoll() {
      if (cancelled || stopped || document.visibilityState === "hidden") return;
      if (pollControllerRef.current) return;

      const controller = new AbortController();
      effectController = controller;
      pollControllerRef.current = controller;
      attempts += 1;

      try {
        const next = await readData<{ autoPublish: boolean; reports: Report[] }>(
          await fetch("/api/finals-admin?view=question-reports", {
            cache: "no-store",
            signal: controller.signal,
          }),
        );
        if (cancelled) return;
        setQueue(next);
        if (!next.reports.some((report) => isPendingReportStatus(report.status))) {
          stopped = true;
          return;
        }
      } catch (cause) {
        if (cancelled || isAbortError(cause)) return;
        if (shouldStopPollingOnError(cause)) {
          stopped = true;
          setError(messageFrom(cause));
          return;
        }
      } finally {
        if (pollControllerRef.current === controller) {
          pollControllerRef.current = null;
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
        if (!pollControllerRef.current) {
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
        if (pollControllerRef.current === effectController) {
          pollControllerRef.current = null;
        }
      }
    };
  }, [hasPendingReports, pollEpoch]);

  async function reportAction(action: string, id?: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const params = new URLSearchParams({ action });
      if (id) params.set("id", id);
      const result = await readData<{ status?: string; detail?: string | null }>(
        await fetch("/api/finals-admin?" + params, { method: "POST" }),
      );
      if (action === "retry-question-report" && isPendingReportStatus(result.status)) {
        setMessage(
          result.status === "reviewing"
            ? "AI review is already in progress. The queue will refresh automatically."
            : "AI review queued in the background. The queue will refresh automatically.",
        );
        setPollEpoch((value) => value + 1);
      } else {
        setMessage(result.detail ?? (action === "question-report-probe"
          ? "The AI service selected the expected answer and verified its citations."
          : "Report status refreshed."));
      }
      setOpenReport(undefined);
      await load();
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  async function inspect(id: string) {
    setError("");
    try {
      const params = new URLSearchParams({ view: "question-report", id });
      const detail = await readData<ReportDetail>(await fetch("/api/finals-admin?" + params, { cache: "no-store" }));
      setOpenReport({ id, detail });
    } catch (cause) {
      setError(messageFrom(cause));
    }
  }

  return <div className="workspace">
    <section className="panel">
      <div className="panel-split">
        <div><h2>Question reports</h2>
          <p>{queue?.autoPublish ? "Shared corrections require approval; eligible private corrections may publish automatically." : "Corrections require owner approval."}</p>
        </div>
        <div className="button-row">
          <button type="button" className="button secondary small" disabled={busy} onClick={() => { setPollEpoch((value) => value + 1); void load(); }}>Refresh reports</button>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void reportAction("question-report-probe")}>Run AI review check</button>
        </div>
      </div>
      {message && <Notice>{message}</Notice>}
      {error && <Notice error>{error}</Notice>}
      {queue && !queue.reports.length && <p className="muted">No question reports yet.</p>}
      {queue && <ul className="content-list">{queue.reports.map((report, index) => {
        const detail = openReport?.id === report.id ? openReport.detail : undefined;
        const detailId = `${detailIdPrefix}-${index}`;
        const courseTitle = findCourseSummary(report.course)?.title ?? report.course;
        const privateGuest = Boolean(report.private_guest || report.guest_ai || report.guest_calc);
        const studentNote = detail?.note ?? report.note;
        return <li className="content-row" key={report.id}>
          <div>
            <strong>{courseTitle}</strong>
            <p>{report.shared ? "Shared bank" : report.guest_ai ? "Guest AI question" : report.guest_calc ? "Guest calculation question" : "Private question"} · {formatReportStatus(report.status)}</p>
            {report.detail && <p>{report.detail}</p>}
            {studentNote && <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><strong>Student note:</strong> {studentNote}</p>}
            {detail && <div id={detailId}>
              <p><strong>{detail.question.stem}</strong></p>
              {detail.question.options.map((option, index) => <p key={option}>{"ABCDE"[index]}. {option}</p>)}
              {detail.answer && <p>Current key {detail.answer}</p>}
              {detail.fieldResults && <ul className="content-list">
                {detail.fieldResults.map((field) => <li className="content-row" key={field.id}>
                  <div><strong>{field.label}</strong><p>Accepted answer: {field.expected}{field.unit ? " " + field.unit : ""}</p></div>
                  {field.response && <p>Reported answer: {field.response}</p>}
                </li>)}
              </ul>}
              <p>{detail.rationale}</p>
              <SourceLinks course={report.course} sources={detail.sources} />
              {detail.proposal && <div><h3>Proposed correction</h3><p>Before: {detail.proposal.prior.answer} — {detail.proposal.prior.rationale}</p><p>After: {detail.proposal.revision.answer} — {detail.proposal.revision.rationale}</p>{detail.proposal.proofs.map((proof, index) => <blockquote key={index}><p>“{proof.quote}”</p><SourceLinks course={report.course} sources={[proof.source]} /></blockquote>)}{report.status === "needs_owner" && <div className="button-row">{!privateGuest && <button type="button" className="button small" disabled={busy} onClick={() => void reportAction("approve-question-report", report.id)}>Approve correction</button>}<button type="button" className="button secondary small" disabled={busy} onClick={() => void reportAction("reject-question-report", report.id)}>Reject correction</button></div>}</div>}
              {detail.proof && <p>Recorded key change {detail.proof.prior.answer} → {detail.proof.revision.answer}</p>}
            </div>}
          </div>
          <div className="button-row">
            <button
              type="button"
              className="button secondary small"
              aria-expanded={Boolean(detail)}
              aria-controls={detail ? detailId : undefined}
              disabled={busy}
              onClick={() => detail ? setOpenReport(undefined) : void inspect(report.id)}
            >
              {detail ? "Hide question" : "Inspect question"}
            </button>
            {["pending", "needs_owner", "reviewing"].includes(report.status) && <button type="button"
              className="button secondary small" disabled={busy} onClick={() => void reportAction("retry-question-report", report.id)}>Retry AI review</button>}
            {report.status === "needs_owner" && !detail?.proposal && <button type="button"
              className="button secondary small" disabled={busy} onClick={() => void reportAction("reject-question-report", report.id)}>Dismiss report</button>}
            {report.status === "corrected" && <button type="button" className="button secondary small" disabled={busy}
              onClick={() => setRollbackId(report.id)}>Restore prior version</button>}
          </div>
        </li>;
      })}</ul>}
    </section>
    <ConfirmDialog
      open={Boolean(rollbackId)}
      title="Restore prior version?"
      message="Restore the previous answer and rationale for this question?"
      confirmLabel="Restore"
      tone="primary"
      onClose={() => setRollbackId(null)}
      onConfirm={async () => {
        if (!rollbackId) return;
        await reportAction("rollback-question-report", rollbackId);
      }}
    />
  </div>;
}
