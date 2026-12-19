"use client";

import { useCallback, useEffect, useState } from "react";
import { messageFrom, readData } from "./client";
import type { QuestionView, Source } from "@/lib/finals/types";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice, SourceLinks } from "./Shared";

type Report = {
  id: string;
  course: string;
  question_id: string;
  category: string;
  status: string;
  detail: string | null;
  shared: number;
  guest_ai?: number;
};
type ReportDetail = {
  proposal?: {
    prior: { answer: string; rationale: string };
    revision: { answer: string; rationale: string };
    proofs: { source: Source; quote: string }[];
  };
  question: QuestionView;
  rationale: string;
  answer?: string;
  sources: Source[];
  proof?: {
    prior: { answer: string };
    revision: { answer: string };
    sources: Source[];
  };
};

export function QuestionReportAdmin() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [queue, setQueue] = useState<{
    autoPublish: boolean;
    reports: Report[];
  }>();
  const [openReport, setOpenReport] = useState<{
    id: string;
    detail: ReportDetail;
  }>();
  const [rollbackId, setRollbackId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setQueue(
        await readData(
          await fetch("/api/finals-admin?view=question-reports", {
            cache: "no-store",
          }),
        ),
      );
    } catch (cause) {
      setError(messageFrom(cause));
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function reportAction(action: string, id?: string) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const params = new URLSearchParams({ action });
      if (id) params.set("id", id);
      const result = await readData<{ detail?: string }>(
        await fetch("/api/finals-admin?" + params, { method: "POST" }),
      );
      setMessage(
        result.detail ??
          (action === "question-report-probe"
            ? "LiteLLM selected the expected answer and verified its citations."
            : "Report status refreshed."),
      );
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
      const detail = await readData<ReportDetail>(
        await fetch("/api/finals-admin?" + params, { cache: "no-store" }),
      );
      setOpenReport({ id, detail });
    } catch (cause) {
      setError(messageFrom(cause));
    }
  }

  async function regrade() {
    setBusy(true);
    setError("");
    setMessage("");
    let cursor: string | null = null;
    let scanned = 0;
    let updated = 0;
    try {
      do {
        const params = new URLSearchParams({ action: "regrade-php-q11" });
        if (cursor) params.set("cursor", cursor);
        const response = await fetch("/api/finals-admin?" + params, {
          method: "POST",
        });
        const batch = await readData<{
          scanned: number;
          updated: number;
          next: string | null;
        }>(response);
        cursor = batch.next;
        scanned += batch.scanned;
        updated += batch.updated;
        setMessage(`${scanned} attempts checked · ${updated} scores refreshed`);
      } while (cursor);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="workspace">
      <section className="panel">
        <h2>Public Health &amp; Policy grading repair</h2>
        <p>Refresh submitted scores for starter question 11.</p>
        <button
          type="button"
          className="button secondary"
          disabled={busy}
          onClick={() => void regrade()}
        >
          {busy ? "Checking attempts…" : "Refresh affected scores"}
        </button>
      </section>
      <section className="panel">
        <div className="panel-split">
          <div>
            <h2>Question reports</h2>
            <p>
              {queue?.autoPublish
                ? "Shared corrections require approval; eligible private corrections may publish automatically."
                : "Corrections require owner approval."}
            </p>
          </div>
          <div className="button-row">
            <button
              type="button"
              className="button secondary small"
              disabled={busy}
              onClick={() => void load()}
            >
              Refresh reports
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => void reportAction("question-report-probe")}
            >
              Run LiteLLM check
            </button>
          </div>
        </div>
        {message && <Notice>{message}</Notice>}
        {error && <Notice error>{error}</Notice>}
        {queue && !queue.reports.length && (
          <p className="muted">No question reports yet.</p>
        )}
        {queue && (
          <ul className="content-list">
            {queue.reports.map((report) => {
              const detail =
                openReport?.id === report.id ? openReport.detail : undefined;
              return (
                <li className="content-row" key={report.id}>
                  <div>
                    <strong>{report.question_id}</strong>
                    <p>
                      {report.course} ·{" "}
                      {report.shared
                        ? "Shared bank"
                        : report.guest_ai
                          ? "Guest AI question"
                          : "Private question"}{" "}
                      · {report.status.replaceAll("_", " ")}
                    </p>
                    {report.detail && <p>{report.detail}</p>}
                    {detail && (
                      <div>
                        <p>
                          <strong>{detail.question.stem}</strong>
                        </p>
                        {detail.question.options.map((option, index) => (
                          <p key={option}>
                            {"ABCDE"[index]}. {option}
                          </p>
                        ))}
                        {detail.answer && <p>Current key {detail.answer}</p>}
                        <p>{detail.rationale}</p>
                        <SourceLinks
                          course={report.course}
                          sources={detail.sources}
                        />
                        {detail.proposal && (
                          <div>
                            <h3>Proposed correction</h3>
                            <p>
                              Before: {detail.proposal.prior.answer} —{" "}
                              {detail.proposal.prior.rationale}
                            </p>
                            <p>
                              After: {detail.proposal.revision.answer} —{" "}
                              {detail.proposal.revision.rationale}
                            </p>
                            {detail.proposal.proofs.map((proof, index) => (
                              <blockquote key={index}>
                                <p>“{proof.quote}”</p>
                                <SourceLinks
                                  course={report.course}
                                  sources={[proof.source]}
                                />
                              </blockquote>
                            ))}
                            {report.status === "needs_owner" && (
                              <div className="button-row">
                                {!report.guest_ai && (
                                  <button
                                    type="button"
                                    className="button small"
                                    disabled={busy}
                                    onClick={() =>
                                      void reportAction(
                                        "approve-question-report",
                                        report.id,
                                      )
                                    }
                                  >
                                    Approve correction
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="button secondary small"
                                  disabled={busy}
                                  onClick={() =>
                                    void reportAction(
                                      "reject-question-report",
                                      report.id,
                                    )
                                  }
                                >
                                  Reject correction
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                        {detail.proof && (
                          <p>
                            Recorded key change {detail.proof.prior.answer} →{" "}
                            {detail.proof.revision.answer}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="button-row">
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={busy}
                      onClick={() =>
                        detail
                          ? setOpenReport(undefined)
                          : void inspect(report.id)
                      }
                    >
                      {detail ? "Hide question" : "Inspect question"}
                    </button>
                    {["pending", "needs_owner", "reviewing"].includes(
                      report.status,
                    ) && (
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={busy}
                        onClick={() =>
                          void reportAction("retry-question-report", report.id)
                        }
                      >
                        Retry AI review
                      </button>
                    )}
                    {report.status === "needs_owner" && !detail?.proposal && (
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={busy}
                        onClick={() =>
                          void reportAction("reject-question-report", report.id)
                        }
                      >
                        Dismiss report
                      </button>
                    )}
                    {report.status === "corrected" && (
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={busy}
                        onClick={() => setRollbackId(report.id)}
                      >
                        Restore prior version
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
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
    </div>
  );
}
