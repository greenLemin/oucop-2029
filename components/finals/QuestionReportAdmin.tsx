"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { courses, findCourseSummary } from "@/lib/finals/course-meta";
import { messageFrom, readData } from "./client";
import type { QuestionView, Source, WrittenFieldResult } from "@/lib/finals/types";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  POLL_TIMEOUT_NOTICE,
  isPendingReportStatus,
  startQuestionReportPolling,
} from "./question-report-polling";
import {
  FilterStatusRegion,
  useFilterStatusAnnouncement,
} from "@/components/ui/status-announcer";
import { Notice, SourceLinks } from "./Shared";

const reportStatusLabels: Record<string, string> = {
  needs_owner: "Needs approval",
  reviewing: "In review",
  corrected: "Corrected",
  pending: "Pending",
  no_change: "No change",
  rolled_back: "Restored",
};

const statusFilterOptions = [
  { value: "", label: "All statuses" },
  { value: "needs_owner", label: "Needs approval" },
  { value: "pending", label: "Pending" },
  { value: "reviewing", label: "In review" },
  { value: "corrected", label: "Corrected" },
  { value: "no_change", label: "No change" },
  { value: "rolled_back", label: "Restored" },
] as const;

function formatReportStatus(status: string) {
  if (Object.hasOwn(reportStatusLabels, status)) return reportStatusLabels[status];
  const plain = status.replaceAll("_", " ").trim();
  return plain ? plain[0].toUpperCase() + plain.slice(1) : status;
}

function buildQuestionReportsUrl(options: { status?: string; course?: string; cursor?: string }) {
  const params = new URLSearchParams({ view: "question-reports" });
  if (options.status) params.set("status", options.status);
  if (options.course) params.set("course", options.course);
  if (options.cursor) params.set("cursor", options.cursor);
  return "/api/finals-admin?" + params.toString();
}

type Report = {
  id: string;
  course: string;
  question_id: string;
  category: string;
  note?: string | null;
  status: string;
  detail: string | null;
  updated_at: number;
  shared: number;
  guest_ai?: number;
  guest_calc?: number;
  private_guest?: number;
  hasProposal: boolean;
};

type QueueState = {
  autoPublish: boolean;
  reports: Report[];
  nextCursor: string | null;
  totalCount: number;
};

type ReportDetail = {
  updatedAt: number;
  proposalCreatedAt?: number;
  proposal?: { prior: { answer: string; rationale: string }; revision: { answer: string; rationale: string }; proofs: { source: Source; quote: string }[] };
  question: QuestionView;
  rationale: string;
  answer?: string;
  sources: Source[];
  note?: string | null;
  fieldResults?: WrittenFieldResult[];
  proof?: {
    prior: { answer: string }; revision: { answer: string }; sources: Source[];
  };
};

export function QuestionReportAdmin() {
  const detailIdPrefix = useId();
  const requestSeqRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [paginationSeq, setPaginationSeq] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [courseFilter, setCourseFilter] = useState("");
  const [queue, setQueue] = useState<QueueState>();
  const [openReport, setOpenReport] = useState<{ id: string; detail: ReportDetail }>();
  const [rollbackId, setRollbackId] = useState<string | null>(null);
  const [dismissId, setDismissId] = useState<string | null>(null);
  const [pollEpoch, setPollEpoch] = useState(0);

  const hasPendingReports = Boolean(
    queue?.reports.some((report) => isPendingReportStatus(report.status)),
  );

  const load = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    try {
      const url = buildQuestionReportsUrl({ status: statusFilter, course: courseFilter });
      const next = await readData<QueueState>(await fetch(url, { cache: "no-store" }));
      if (seq !== requestSeqRef.current) return;
      setQueue(next);
    } catch (cause) {
      if (seq !== requestSeqRef.current) return;
      setError(messageFrom(cause));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoadingQueue(false);
      }
    }
  }, [statusFilter, courseFilter]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    if (!hasPendingReports) return;

    return startQuestionReportPolling({
      poll: async (signal) => {
        const url = buildQuestionReportsUrl({ status: statusFilter, course: courseFilter });
        const next = await readData<QueueState>(
          await fetch(url, {
            cache: "no-store",
            signal,
          }),
        );
        if (signal.aborted) return "exit";
        setQueue((prev) => {
          if (!prev || prev.reports.length <= next.reports.length) return next;
          const nextIds = new Set(next.reports.map((item) => item.id));
          const tail = prev.reports.filter((item) => !nextIds.has(item.id));
          return {
            ...next,
            reports: [...next.reports, ...tail],
            nextCursor: prev.nextCursor,
          };
        });
        return next.reports.some((report) => isPendingReportStatus(report.status))
          ? "continue"
          : "stop";
      },
      onTimeout: () => {
        setMessage(POLL_TIMEOUT_NOTICE);
      },
      onFatalError: (cause) => {
        setError(messageFrom(cause));
      },
    });
  }, [hasPendingReports, pollEpoch, statusFilter, courseFilter]);

  async function loadMore() {
    if (!queue?.nextCursor || loadingMore || busy) return;
    const seq = requestSeqRef.current;
    setLoadingMore(true);
    setPaginationSeq((value) => value + 1);
    setError("");
    try {
      const url = buildQuestionReportsUrl({
        status: statusFilter,
        course: courseFilter,
        cursor: queue.nextCursor,
      });
      const next = await readData<QueueState>(await fetch(url, { cache: "no-store" }));
      if (seq !== requestSeqRef.current) return;
      setQueue((prev) => {
        if (!prev) return next;
        const seen = new Set(prev.reports.map((item) => item.id));
        const appended = next.reports.filter((item) => !seen.has(item.id));
        return {
          ...next,
          reports: [...prev.reports, ...appended],
        };
      });
    } catch (cause) {
      if (seq !== requestSeqRef.current) return;
      setError(messageFrom(cause));
    } finally {
      setLoadingMore(false);
    }
  }

  async function reportAction(
    action: string,
    id?: string,
    tokens?: { expectedUpdatedAt?: number; proposalCreatedAt?: number },
  ) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const params = new URLSearchParams({ action });
      if (id) params.set("id", id);
      if (
        action === "approve-question-report" ||
        action === "reject-question-report" ||
        action === "retry-question-report"
      ) {
        const matchingReport = id ? queue?.reports.find((item) => item.id === id) : undefined;
        const matchingDetail = id && openReport?.id === id ? openReport.detail : undefined;
        const expectedUpdatedAt =
          tokens?.expectedUpdatedAt ?? matchingDetail?.updatedAt ?? matchingReport?.updated_at;
        if (expectedUpdatedAt !== undefined) {
          params.set("expectedUpdatedAt", String(expectedUpdatedAt));
        }
        if (tokens?.proposalCreatedAt !== undefined) {
          params.set("proposalCreatedAt", String(tokens.proposalCreatedAt));
        }
      }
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
      if (cause && typeof cause === "object" && "status" in cause && (cause as { status?: unknown }).status === 409) {
        setOpenReport(undefined);
        await load();
      }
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

  const hasActiveFilters = Boolean(statusFilter || courseFilter);
  const reportFilterStatus = useFilterStatusAnnouncement({
    count: queue?.reports.length ?? 0,
    totalCount: queue?.totalCount,
    singular: "report",
    plural: "reports",
    emptyMessage: hasActiveFilters
      ? "No question reports match the current filters."
      : "No question reports yet.",
    filterKey: `${statusFilter}:${courseFilter}:${paginationSeq}`,
    loading: !queue || loadingQueue || loadingMore,
    enabled: !error,
  });

  return <div className="workspace">
    <section className="panel">
      <div className="panel-split">
        <div><h2>Question reports</h2>
          <p>{queue?.autoPublish ? "Shared corrections require approval; eligible private corrections may publish automatically." : "Corrections require owner approval."}</p>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="button secondary small"
            disabled={busy || loadingMore}
            onClick={() => {
              setMessage("");
              setError("");
              setPollEpoch((value) => value + 1);
              void load();
            }}
          >
            Refresh reports
          </button>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void reportAction("question-report-probe")}>Run AI review check</button>
        </div>
      </div>
      <div className="button-row" style={{ alignItems: "end", flexWrap: "wrap", gap: "0.75rem", marginBottom: "1rem" }}>
        <label className="field" style={{ minWidth: "12rem" }}>
          <span>Status</span>
          <select
            value={statusFilter}
            disabled={busy}
            onChange={(event) => {
              setStatusFilter(event.target.value);
              setLoadingQueue(true);
              setOpenReport(undefined);
              setError("");
            }}
          >
            {statusFilterOptions.map((option) => (
              <option key={option.value || "all"} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="field" style={{ minWidth: "14rem" }}>
          <span>Course</span>
          <select
            value={courseFilter}
            disabled={busy}
            onChange={(event) => {
              setCourseFilter(event.target.value);
              setLoadingQueue(true);
              setOpenReport(undefined);
              setError("");
            }}
          >
            <option value="">All courses</option>
            {courses.map((course) => (
              <option key={course.id} value={course.id}>{course.title}</option>
            ))}
          </select>
        </label>
        {queue && queue.totalCount > 0 && (
          <p className="muted" style={{ margin: 0 }}>
            Showing {queue.reports.length} of {queue.totalCount} {queue.totalCount === 1 ? "report" : "reports"}
          </p>
        )}
      </div>
      <FilterStatusRegion message={reportFilterStatus} />
      {message && <Notice>{message}</Notice>}
      {error && <Notice error>{error}</Notice>}
      {queue && !queue.reports.length && (
        <p className="muted">
          {hasActiveFilters ? "No question reports match the current filters." : "No question reports yet."}
        </p>
      )}
      {queue && <ul className="content-list">{queue.reports.map((report, index) => {
        const detail = openReport?.id === report.id ? openReport.detail : undefined;
        const detailId = `${detailIdPrefix}-${index}`;
        const courseTitle = findCourseSummary(report.course)?.title ?? report.course;
        const privateGuest = Boolean(report.private_guest || report.guest_ai || report.guest_calc);
        const studentNote = detail?.note ?? report.note;
        const hasPendingProposal = Boolean(report.hasProposal || detail?.proposal);
        return <li className="content-row" key={report.id}>
          <div>
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
              <strong>{courseTitle}</strong>
              {hasPendingProposal && <span className="meta-pill">Proposal ready</span>}
            </div>
            <p>{report.shared ? "Shared bank" : report.guest_ai ? "Guest AI question" : report.guest_calc ? "Guest calculation question" : "Private question"} · {formatReportStatus(report.status)}</p>
            {report.detail && <p>{report.detail}</p>}
            {report.status === "needs_owner" && hasPendingProposal && !detail && (
              <p className="muted">AI correction proposal ready. Click Inspect question to review before approving or rejecting.</p>
            )}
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
              {detail.proposal && <div><h3>Proposed correction</h3><p>Before: {detail.proposal.prior.answer} — {detail.proposal.prior.rationale}</p><p>After: {detail.proposal.revision.answer} — {detail.proposal.revision.rationale}</p>{detail.proposal.proofs.map((proof, index) => <blockquote key={index}><p>“{proof.quote}”</p><SourceLinks course={report.course} sources={[proof.source]} /></blockquote>)}{report.status === "needs_owner" && <div className="button-row">{!privateGuest && <button type="button" className="button small" disabled={busy} onClick={() => void reportAction("approve-question-report", report.id, { expectedUpdatedAt: detail.updatedAt, proposalCreatedAt: detail.proposalCreatedAt })}>Approve correction</button>}<button type="button" className="button secondary small" disabled={busy} onClick={() => void reportAction("reject-question-report", report.id, { expectedUpdatedAt: detail.updatedAt, proposalCreatedAt: detail.proposalCreatedAt })}>Reject correction</button></div>}</div>}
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
              className="button secondary small" disabled={busy} onClick={() => void reportAction("retry-question-report", report.id, { expectedUpdatedAt: detail?.updatedAt ?? report.updated_at })}>Retry AI review</button>}
            {report.status === "needs_owner" && !hasPendingProposal && <button type="button"
              className="button secondary small" disabled={busy} onClick={() => setDismissId(report.id)}>Dismiss report</button>}
            {report.status === "corrected" && <button type="button" className="button secondary small" disabled={busy}
              onClick={() => setRollbackId(report.id)}>Restore prior version</button>}
          </div>
        </li>;
      })}</ul>}
      {queue?.nextCursor && (
        <div className="button-row" style={{ marginTop: "1rem" }}>
          <button
            type="button"
            className="button secondary small"
            disabled={busy || loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </section>
    <ConfirmDialog
      open={Boolean(dismissId)}
      title="Dismiss report?"
      message="Mark this report as no change without modifying the question?"
      confirmLabel="Dismiss report"
      tone="danger"
      onClose={() => setDismissId(null)}
      onConfirm={async () => {
        if (!dismissId) return;
        await reportAction("reject-question-report", dismissId);
      }}
    />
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
