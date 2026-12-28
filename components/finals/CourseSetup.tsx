"use client";

import { useEffect, useRef, useState } from "react";
import { messageFrom, readData } from "./client";
import { Notice } from "./Shared";

export type CorpusStatus = { documents: number; pages: number; searchable: number; chunks: number; embedded: number; vectorReady: boolean };
export type CorpusRevisionEntry = {
  id: string;
  courseId: string;
  revision: string;
  previousRevision: string | null;
  manifest: string;
  snapshotKey: string;
  documentsCount: number;
  pagesCount: number;
  actorId: string;
  sourceAction: "import-corpus" | "rollback-corpus";
  createdAt: string;
  active: boolean;
  snapshotAvailable: boolean;
};
type CorpusRevisionsResponse = {
  activeRevision: string | null;
  retentionHours: number;
  revisions: CorpusRevisionEntry[];
};
export type AdminAuditEntry = {
  id: string;
  actorId: string;
  action: string;
  courseId: string | null;
  targetId: string | null;
  previousRevision: string | null;
  newRevision: string | null;
  status: string;
  metadata: Record<string, string | number | boolean | null>;
  createdAt: string;
};
type AdminAuditLogResponse = {
  entries: AdminAuditEntry[];
};
type Status = { files: { id: string; available: boolean }[]; corpus: CorpusStatus | null };
type VerificationState = "verified" | "mismatch" | "error";
type VerifyFilesResponse = { files: { id: string; verified: boolean }[] };
type EmbeddingProbe = {
  available: boolean;
};

function shortHash(value: string | null | undefined): string {
  if (!value) return "—";
  return value.length > 12 ? value.slice(0, 12) : value;
}

function formatTimestamp(iso: string): string {
  if (!iso) return "Unknown time";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatAuditAction(action: string): string {
  switch (action) {
    case "import-corpus": return "Corpus import";
    case "rollback-corpus": return "Corpus rollback";
    case "embed-corpus": return "Smart search embed";
    case "upload-pdf": return "PDF upload";
    case "regrade-php-q11": return "Regrade PHP Q11";
    case "approve-question-report": return "Approve correction";
    case "reject-question-report": return "Reject report";
    case "rollback-question-report": return "Rollback correction";
    case "retry-question-report": return "Retry report review";
    default: return action;
  }
}

export const EMBED_BATCH_DELAY_MS = 300;
export const MAX_EMBED_BATCHES = 500;
export const MAX_STALLED_EMBED_BATCHES = 3;

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runEmbedCorpusLoop({
  runBatch,
  onNote,
  signal,
  sleep = sleepWithSignal,
  batchDelayMs = EMBED_BATCH_DELAY_MS,
  maxBatches = MAX_EMBED_BATCHES,
  maxStalledBatches = MAX_STALLED_EMBED_BATCHES,
}: {
  runBatch: (signal?: AbortSignal) => Promise<CorpusStatus | null>;
  onNote: (message: string) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  batchDelayMs?: number;
  maxBatches?: number;
  maxStalledBatches?: number;
}): Promise<CorpusStatus> {
  let previousEmbedded: number | null = null;
  let stalledBatches = 0;

  for (let batch = 0; batch < maxBatches; batch++) {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const result = await runBatch(signal);
    if (!result) {
      throw new Error("The course index status could not be loaded. Refresh status and try again.");
    }
    if (result.chunks === 0) {
      onNote("No chunkable pages exist in this course index yet.");
      return result;
    }
    onNote(result.embedded + " of " + result.chunks + " chunks embedded.");
    if (result.vectorReady) {
      return result;
    }
    if (previousEmbedded !== null && result.embedded <= previousEmbedded) {
      stalledBatches += 1;
      if (stalledBatches >= maxStalledBatches) {
        throw new Error("Smart search indexing stalled without embedding additional chunks. Refresh status and try again.");
      }
    } else {
      stalledBatches = 0;
    }
    previousEmbedded = result.embedded;
    if (batch + 1 >= maxBatches) {
      throw new Error("Smart search indexing reached the maximum batch limit before finishing. Refresh status and run it again to continue.");
    }
    await sleep(batchDelayMs, signal);
  }
  throw new Error("Smart search indexing reached the maximum batch limit before finishing. Refresh status and run it again to continue.");
}

export function CourseSetup({ course, customOnly, documents }: {
  course: string; customOnly?: boolean; documents: { id: string; file: string; bytes: number }[];
}) {
  const url = "/api/finals-admin?course=" + encodeURIComponent(course);
  const revisionsUrl = "/api/finals-admin?view=corpus-revisions&course=" + encodeURIComponent(course) + "&limit=10";
  const auditUrl = "/api/finals-admin?view=audit-log&course=" + encodeURIComponent(course) + "&limit=15";
  const [status, setStatus] = useState<Status>();
  const [revisionsData, setRevisionsData] = useState<CorpusRevisionsResponse>();
  const [auditEntries, setAuditEntries] = useState<AdminAuditEntry[]>();
  const [confirmRevision, setConfirmRevision] = useState<string | null>(null);
  const [corpusFile, setCorpusFile] = useState<File>();
  const [files, setFiles] = useState<File[]>([]);
  const [verification, setVerification] = useState<Record<string, VerificationState>>({});
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const builderTest = useRef<AbortController | undefined>(undefined);
  const verifyRun = useRef<AbortController | undefined>(undefined);
  const embedLoop = useRef<AbortController | undefined>(undefined);

  async function refreshHistory(signal?: AbortSignal) {
    const [revisionsRes, auditRes] = await Promise.allSettled([
      fetch(revisionsUrl, { cache: "no-store", signal }).then(readData<CorpusRevisionsResponse>),
      fetch(auditUrl, { cache: "no-store", signal }).then(readData<AdminAuditLogResponse>),
    ]);
    if (signal?.aborted) return;
    if (revisionsRes.status === "fulfilled") setRevisionsData(revisionsRes.value);
    if (auditRes.status === "fulfilled") setAuditEntries(auditRes.value.entries);
  }

  async function update(signal?: AbortSignal) {
    const [nextStatus] = await Promise.all([
      fetch(url, { cache: "no-store", signal }).then(readData<Status>),
      refreshHistory(signal),
    ]);
    if (!signal?.aborted) setStatus(nextStatus);
  }

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      fetch(url, { cache: "no-store", signal: controller.signal })
        .then(readData<Status>)
        .then(setStatus),
      fetch(revisionsUrl, { cache: "no-store", signal: controller.signal })
        .then(readData<CorpusRevisionsResponse>)
        .then(setRevisionsData)
        .catch(() => {}),
      fetch(auditUrl, { cache: "no-store", signal: controller.signal })
        .then(readData<AdminAuditLogResponse>)
        .then((res) => setAuditEntries(res.entries))
        .catch(() => {}),
    ]).catch((cause) => {
      if (!controller.signal.aborted) setError(messageFrom(cause));
    });
    return () => { controller.abort(); builderTest.current?.abort(); verifyRun.current?.abort(); embedLoop.current?.abort(); };
  }, [url, revisionsUrl, auditUrl]);

  async function upload() {
    setWorking(true);
    setError("");
    const candidates = documents.flatMap((document) => {
      if (status?.files.some((item) => item.id === document.id && item.available) && verification[document.id] !== "mismatch") return [];
      const file = files.find((candidate) => candidate.name === document.file && candidate.size === document.bytes);
      return file ? [{ document, file }] : [];
    });
    if (!candidates.length) {
      setWorking(false);
      setError("No selected files need importing or match the course manifest.");
      return;
    }
    const failures: string[] = [];
    let done = 0;
    for (const { document, file } of candidates) {
      try {
        await readData(await fetch(url + "&file=" + encodeURIComponent(document.id), {
          method: "POST", headers: { "Content-Type": "application/pdf" }, body: file,
        }));
        setVerification((current) => {
          if (!(document.id in current)) return current;
          const next = { ...current };
          delete next[document.id];
          return next;
        });
      } catch (cause) { failures.push(document.file + " · " + messageFrom(cause)); }
      setNote("Checked " + ++done + " of " + candidates.length + " selected PDFs.");
    }
    try { await update(); } catch (cause) { failures.push(messageFrom(cause)); }
    setWorking(false);
    if (failures.length) setError(failures.join("\n"));
    else setNote(candidates.length + " PDFs uploaded and verified.");
  }

  async function verifyFiles() {
    const availableDocs = documents.filter((document) =>
      status?.files.some((item) => item.id === document.id && item.available));
    if (!availableDocs.length) {
      setError("No uploaded course PDFs are available to verify.");
      return;
    }
    setWorking(true);
    setError("");
    setVerification({});
    setNote("Verifying 0 of " + availableDocs.length + " uploaded PDFs…");
    verifyRun.current?.abort();
    const controller = new AbortController();
    verifyRun.current = controller;
    let verifiedCount = 0;
    let mismatchCount = 0;
    let checked = 0;
    const failures: string[] = [];
    try {
      for (const document of availableDocs) {
        try {
          const result = await readData<VerifyFilesResponse>(await fetch(
            url + "&view=verify-files&file=" + encodeURIComponent(document.id),
            { cache: "no-store", signal: controller.signal },
          ));
          const ok = Boolean(result.files.find((entry) => entry.id === document.id)?.verified);
          setVerification((current) => ({ ...current, [document.id]: ok ? "verified" : "mismatch" }));
          if (ok) verifiedCount += 1;
          else {
            mismatchCount += 1;
            failures.push(document.file + " · SHA-256 mismatch (corrupted PDF)");
          }
        } catch (cause) {
          if (controller.signal.aborted) return;
          setVerification((current) => ({ ...current, [document.id]: "error" }));
          failures.push(document.file + " · " + messageFrom(cause));
        }
        setNote("Verified " + ++checked + " of " + availableDocs.length + " uploaded PDFs…");
      }
      if (failures.length) {
        setError(failures.join("\n"));
        setNote(verifiedCount + " of " + availableDocs.length + " PDFs verified" +
          (mismatchCount ? " · " + mismatchCount + " mismatch" + (mismatchCount === 1 ? "" : "es") : "") + ".");
      } else {
        setNote("All " + verifiedCount + " uploaded PDFs passed SHA-256 verification.");
      }
    } finally {
      if (verifyRun.current === controller) verifyRun.current = undefined;
      setWorking(false);
    }
  }

  async function probe(profile: "primary" | "alternate") {
    const label = profile === "primary" ? "Primary model" : "Alternate model";
    setWorking(true);
    setError("");
    setNote("Checking the " + profile + " AI service model…");
    try {
      const result = await readData<{ sources: unknown[] }>(await fetch(url + "&action=probe&profile=" + profile, { method: "POST" }));
      setNote(label + " returned a grounded answer with " + result.sources.length + " verified course " +
        (result.sources.length === 1 ? "citation." : "citations."));
    } catch (cause) {
      setNote("");
      setError(messageFrom(cause));
    } finally { setWorking(false); }
  }

  async function probeBuilder(profile: "primary" | "alternate") {
    const label = profile === "primary" ? "Primary builder" : "Alternate builder";
    setWorking(true);
    setError("");
    const started = Date.now();
    builderTest.current?.abort();
    const controller = new AbortController();
    builderTest.current = controller;
    let result: { valid: boolean; streak?: number; eligible?: boolean } | undefined;
    try {
      for (let cycle = 1; cycle <= 3; cycle++) {
        setNote("Testing " + label.toLowerCase() + " · cycle " + cycle + " of 3…");
        result = await readData<{ valid: boolean; streak?: number; eligible?: boolean }>(await fetch(
          url + "&action=builder-probe&profile=" + profile + "&cycle=" + cycle,
          { method: "POST", signal: controller.signal }));
        if (!result.valid) throw new Error(label + " returned an invalid structured result.");
      }
      setNote(label + " passed " + (result?.streak ?? 3) + "/3 structured proposal and verification cycles in " +
        Math.max(1, Math.round((Date.now() - started) / 1000)) + " seconds." +
        (profile === "alternate" ? result?.eligible ? " The alternate is eligible for promotion." : " The alternate is not yet eligible." : ""));
    } catch (cause) {
      if (controller.signal.aborted) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (builderTest.current === controller) builderTest.current = undefined;
      setWorking(false);
    }
  }

  async function indexAction(action: "import-corpus" | "probe-embedding" | "embed-corpus") {
    setWorking(true);
    setError("");
    setNote("Checking the course index…");
    let controller: AbortController | undefined;
    if (action === "embed-corpus") {
      embedLoop.current?.abort();
      controller = new AbortController();
      embedLoop.current = controller;
    }
    try {
      if (action === "import-corpus" && corpusFile) {
        const result = await readData<CorpusStatus>(await fetch(url + "&action=import-corpus", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: corpusFile,
        }));
        setNote(result.documents + " documents and " + result.pages + " pages indexed.");
      } else if (action === "probe-embedding") {
        const result = await readData<EmbeddingProbe>(
          await fetch(url + "&action=probe-embedding", { method: "POST" }));
        setNote(result.available
          ? "Smart search is available. Full-text search also remains active."
          : "Smart search is currently unavailable. Full-text search remains active.");
      } else if (action === "embed-corpus") {
        await runEmbedCorpusLoop({
          signal: controller?.signal,
          onNote: setNote,
          runBatch: async (signal) =>
            readData<CorpusStatus | null>(await fetch(url + "&action=embed-corpus", { method: "POST", signal })),
        });
      }
      await update(controller?.signal);
    } catch (cause) {
      if (controller?.signal.aborted) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (controller) {
        if (embedLoop.current === controller) {
          embedLoop.current = undefined;
          setWorking(false);
        }
      } else {
        setWorking(false);
      }
    }
  }

  async function rollbackRevision(revision: string) {
    setWorking(true);
    setError("");
    setConfirmRevision(null);
    setNote("Restoring corpus revision " + shortHash(revision) + "…");
    try {
      const result = await readData<{ documents: number; pages: number; revision: string }>(
        await fetch(url + "&action=rollback-corpus&revision=" + encodeURIComponent(revision), {
          method: "POST",
        }),
      );
      setNote(
        "Restored corpus revision " +
          shortHash(result.revision) +
          " (" +
          result.documents +
          " documents · " +
          result.pages +
          " pages).",
      );
      await update();
    } catch (cause) {
      setNote("");
      setError(messageFrom(cause));
      await refreshHistory().catch(() => {});
    } finally {
      setWorking(false);
    }
  }

  const present = status?.files.filter((file) => file.available).length;
  const checkedDocuments = documents.filter((document) => document.id in verification);
  const activeRevision = revisionsData?.activeRevision ?? null;
  const revisions = revisionsData?.revisions ?? [];
  return <div className="workspace">
    {error && <Notice error>{error}</Notice>}
    {note && <Notice>{note}</Notice>}
    <section className="panel"><h2>Import course PDFs</h2><p>Uploads are checked against the private course manifest.</p>
      <ul className="admin-status">
        <li>{present ?? "Checking"} / {documents.length} PDFs available</li>
        {status?.files.filter((item) => !item.available).map((item) =>
          <li key={item.id}>{documents.find((document) => document.id === item.id)?.file} — Missing</li>)}
        {checkedDocuments.map((document) => {
          const state = verification[document.id];
          const label = state === "verified" ? "Verified" : state === "mismatch" ? "Hash mismatch" : "Verification failed";
          return <li key={"verify-" + document.id}>{document.file} — {label}</li>;
        })}
      </ul>
      <div className="form-stack">
        <label className="field">Select the Final Exam folder
          <input type="file" multiple {...{ webkitdirectory: "" }} disabled={working} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
        </label>
        <label className="field">Or select individual PDFs
          <input type="file" multiple accept=".pdf,application/pdf" disabled={working} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
        </label>
        <div className="custom-actions">
          <button className="button primary" type="button" disabled={!files.length || working} onClick={() => void upload()}>Upload selected PDFs</button>
          <button className="button secondary" type="button" disabled={!present || working} onClick={() => void verifyFiles()}>Verify PDF hashes</button>
        </div>
      </div>
    </section>
    <section className="panel"><h2>Course search index</h2>
      <p>{status?.corpus ? status.corpus.documents + " documents · " + status.corpus.searchable + " searchable pages of " + status.corpus.pages +
        " · " + (status.corpus.vectorReady ? "smart search and full-text search" : "full-text search") : "Import the verified page index to enable full-course search."}</p>
      {activeRevision && (
        <p className="admin-subpanel-note">
          Active revision:{" "}
          <code className="admin-code" title={activeRevision}>{shortHash(activeRevision)}</code>
        </p>
      )}
      <div className="form-stack">
        <label className="field">Course corpus JSON <input type="file" accept=".json,application/json" disabled={working}
          onChange={(event) => setCorpusFile(event.target.files?.[0])} /></label>
        <div className="custom-actions">
          <button className="button primary" type="button" disabled={!corpusFile || working} onClick={() => void indexAction("import-corpus")}>Import course index</button>
          <button className="button secondary" type="button" disabled={working} onClick={() => void indexAction("probe-embedding")}>Check smart search</button>
          {status?.corpus && !status.corpus.vectorReady && <button className="button secondary" type="button" disabled={working}
            onClick={() => void indexAction("embed-corpus")}>Build smart search index</button>}
        </div>
      </div>
      <div className="admin-subpanel">
        <h3>Recent corpus revisions</h3>
        <p className="admin-subpanel-note">
          Retired R2 snapshots remain restorable for {revisionsData?.retentionHours ?? 24} hours.
        </p>
        {revisions.length === 0 ? (
          <p className="admin-subpanel-note">No corpus revisions have been recorded for this course yet.</p>
        ) : (
          <ul className="admin-revision-list">
            {revisions.map((entry) => {
              const canRestore = !entry.active && entry.snapshotAvailable;
              const confirming = confirmRevision === entry.revision;
              return (
                <li key={entry.id || entry.revision + entry.createdAt} className="admin-revision-item">
                  <div className="admin-revision-main">
                    <div className="admin-revision-heading">
                      <code className="admin-code" title={entry.revision}>{shortHash(entry.revision)}</code>
                      <span className="admin-badge">
                        {entry.sourceAction === "rollback-corpus" ? "Rollback" : "Import"}
                      </span>
                      {entry.active ? (
                        <span className="admin-badge admin-badge-active">Active</span>
                      ) : entry.snapshotAvailable ? (
                        <span className="admin-badge">Snapshot available</span>
                      ) : (
                        <span className="admin-badge admin-badge-danger">Snapshot expired</span>
                      )}
                    </div>
                    <div className="admin-revision-meta">
                      {formatTimestamp(entry.createdAt)} · Actor {entry.actorId} · {entry.documentsCount} docs · {entry.pagesCount} pages
                    </div>
                  </div>
                  {!entry.active && (
                    <div className="admin-revision-actions">
                      {confirming ? (
                        <>
                          <button
                            className="button primary"
                            type="button"
                            disabled={working}
                            onClick={() => void rollbackRevision(entry.revision)}
                          >
                            Confirm restore
                          </button>
                          <button
                            className="button secondary"
                            type="button"
                            disabled={working}
                            onClick={() => setConfirmRevision(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          className="button secondary"
                          type="button"
                          disabled={working || !canRestore}
                          title={
                            entry.snapshotAvailable
                              ? "Restore this corpus snapshot"
                              : "Snapshot expired or unavailable in R2"
                          }
                          onClick={() => setConfirmRevision(entry.revision)}
                        >
                          Restore
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
    <section className="panel">
      <h2>Recent admin activity</h2>
      <p className="admin-subpanel-note">Audit trail of owner content mutations for this course.</p>
      {!auditEntries || auditEntries.length === 0 ? (
        <p className="admin-subpanel-note">No recent admin mutations recorded for this course.</p>
      ) : (
        <ul className="admin-audit-list">
          {auditEntries.map((entry) => (
            <li key={entry.id} className="admin-audit-item">
              <div className="admin-audit-main">
                <div className="admin-audit-heading">
                  <strong>{formatAuditAction(entry.action)}</strong>
                  <span
                    className={
                      entry.status === "succeeded"
                        ? "admin-badge admin-badge-active"
                        : "admin-badge admin-badge-danger"
                    }
                  >
                    {entry.status}
                  </span>
                  {entry.targetId && (
                    <code className="admin-code" title={entry.targetId}>{entry.targetId}</code>
                  )}
                  {(entry.previousRevision || entry.newRevision) && (
                    <span className="admin-audit-meta">
                      {shortHash(entry.previousRevision)} → {shortHash(entry.newRevision)}
                    </span>
                  )}
                </div>
                <div className="admin-audit-meta">
                  {formatTimestamp(entry.createdAt)} · Actor {entry.actorId}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
    {!customOnly && <section className="panel"><h2>AI connection</h2><p>Check the configured AI connection.</p>
      <div className="button-row">
        <button className="button secondary" disabled={working} type="button" onClick={() => void probe("primary")}>Check primary model</button>
        <button className="button secondary" disabled={working} type="button" onClick={() => void probe("alternate")}>Check alternate model</button>
      </div>
    </section>}
    <section className="panel"><h2>Builder verification</h2><p>Run three structured proposal and verification cycles before enabling an alternate builder model.</p>
      <div className="button-row">
        <button className="button secondary" disabled={working} type="button" onClick={() => void probeBuilder("primary")}>Test primary builder</button>
        <button className="button secondary" disabled={working} type="button" onClick={() => void probeBuilder("alternate")}>Test alternate builder</button>
      </div>
    </section>
  </div>;
}
