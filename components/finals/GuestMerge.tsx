"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAnnounce } from "@/components/a11y/LiveAnnouncer";
import { AlertCircle, AlertTriangle, CheckCircle2, X } from "lucide-react";
import { clearPendingGuestTutorSync, hasPendingGuestTutorSync, syncGuestTutor } from "@/components/chat/tutorSync";
import { useRouter } from "next/navigation";
import type { GuestExportRecord } from "@/lib/finals/guest-store";
import { acknowledgeGuestAIArtifact, acknowledgeGuestAIImports, acknowledgeUnchangedGuestAIDrafts, acknowledgeUnchangedGuestAttempts,
  clearGuestBrowserData, countUnimportableGuestAIRecords, acknowledgeUnchangedGuestDrills, countUnimportableGuestAttempts, exportGuestAIDrafts,
  exportGuestAIImports, exportGuestAttempts, exportGuestBrowserData, exportGuestDrillAttempts } from "@/lib/finals/guest-store";
import { acknowledgeGuestTutorChats, exportGuestTutorChats } from "@/lib/finals/guest-store";
import type { GuestDrillExportRecord } from "@/lib/finals/guest-drill-contract";
import { classifyHttpStatus, classifySyncError, formatImportedSummary, formatUnimportableWarning, GuestSyncError, shouldPersistSyncBlock } from "@/lib/finals/guest-sync";
import { ConfirmDialog } from "./ConfirmDialog";

type ExportRecord = GuestExportRecord;
const maxRecords = 20;
const maxBytes = 512 * 1024;
const blockedKey = "p2-finals-guest-import-blocked-v1";
function sizeOf(records: unknown[]) { return new TextEncoder().encode(JSON.stringify({ version: 1, records })).byteLength; }
function blockedFingerprint(value: unknown) {
  return JSON.stringify(value).slice(0, 200_000);
}
function readBlockedFingerprint() {
  try { return window.localStorage.getItem(blockedKey); } catch { return null; }
}
function writeBlockedFingerprint(value: string) {
  try { window.localStorage.setItem(blockedKey, value); } catch {}
}
function clearBlockedFingerprint() {
  try { window.localStorage.removeItem(blockedKey); } catch {}
}

function httpErrorMessage(status: number, subject: string): GuestSyncError {
  const kind = classifyHttpStatus(status);
  const message = kind === "transient"
    ? `Sync was interrupted while moving your ${subject}. Your work is still saved on this device — retry sync in a moment.`
    : `Some saved ${subject} on this device could not be moved to your account. Your local copy is still here — retry sync, export a backup, or remove device data.`;
  return new GuestSyncError(kind, message, status);
}

export function GuestMerge() {
  const announce = useAnnounce();
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [warning, setWarning] = useState("");
  const [error, setError] = useState("");
  const [studyError, setStudyError] = useState("");
  const [pending, setPending] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const running = useRef(false);
  const runStudyImport = useCallback(async () => {
    try {
      const m = await import("./useStudy");
      await m.importStudy();
      setStudyError("");
    } catch (cause) {
      setStudyError(
        cause instanceof Error && cause.message
          ? `Study notes could not sync: ${cause.message}. Your local copy remains on this device.`
          : "Study notes could not sync. Your local copy remains on this device.",
      );
    }
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => void runStudyImport(), 0);
    return () => window.clearTimeout(timer);
  }, [runStudyImport]);
  useEffect(() => {
    if (status) announce(status, "polite");
  }, [status, announce]);
  useEffect(() => {
    if (error) announce(error, "assertive");
  }, [error, announce]);
  useEffect(() => {
    if (warning) announce(warning, "polite");
  }, [warning, announce]);
  useEffect(() => {
    if (studyError) announce(studyError, "assertive");
  }, [studyError, announce]);
  const run = useCallback(async (force = false) => {
    if (running.current) return;
    running.current = true;
    setError(""); setStatus(""); setWarning("");
    let currentFingerprint = "";
    try {
      if (force) await runStudyImport();
      const tutorPending = hasPendingGuestTutorSync();
      const all = (await exportGuestAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
      const drills = (await exportGuestDrillAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
      const aiBatches = await exportGuestAIImports();
      const aiDrafts = (await exportGuestAIDrafts()).sort((a, b) => b.updatedAt - a.updatedAt);
      const tutorChats = (await exportGuestTutorChats()).sort((a, b) => b.updatedAt - a.updatedAt);
      const aiAttemptCount = aiBatches.reduce((total, batch) => total + batch.attempts.length, 0);
      const pendingCount = all.length + drills.length + aiAttemptCount + aiBatches.length + aiDrafts.length + tutorChats.length + (tutorPending ? 1 : 0);
      setPending(pendingCount);
      const fingerprint = blockedFingerprint({
        attempts: all.map(({ id, updatedAt }) => [id, updatedAt]),
        drills: drills.map(({ id, updatedAt }) => [id, updatedAt]),
        ai: aiAttemptCount + aiBatches.length,
        drafts: aiDrafts.map(({ id, updatedAt }) => [id, updatedAt]),
        chats: tutorChats.map(({ id, updatedAt }) => [id, updatedAt]),
        tutor: tutorPending,
      });
      currentFingerprint = fingerprint;
      const blocked = readBlockedFingerprint();
      if (!force && blocked === fingerprint && pendingCount) {
        const [unsupportedCount, unsupportedAIRecords] = await Promise.all([
          countUnimportableGuestAttempts().catch(() => 0),
          countUnimportableGuestAIRecords().catch(() => 0),
        ]);
        setWarning(formatUnimportableWarning(unsupportedCount, unsupportedAIRecords));
        setError("Some study progress on this device could not be moved to your account. Your local copy is still here — retry sync, export a backup, or remove device data.");
        return;
      }
      if (pendingCount > 0) {
        setSyncing(true);
        announce(`Syncing ${pendingCount} guest ${pendingCount === 1 ? "record" : "records"} to your account…`, "polite");
      }
      let rejected = false;
      let transientNote = "";
      let tutorSynced = false;
      if (tutorPending) {
        tutorSynced = await syncGuestTutor();
        setPending((count) => Math.max(0, count - 1));
      }
      async function importBatch<T extends ExportRecord | GuestDrillExportRecord>(
        route: string, batch: T[], acknowledge: (records: T[]) => Promise<string[]>,
      ): Promise<number> {
        if (!batch.length) return 0;
        const split = async () => {
          if (batch.length === 1) { rejected = true; return 0; }
          const mid = Math.floor(batch.length / 2);
          return await importBatch(route, batch.slice(0, mid), acknowledge) +
            await importBatch(route, batch.slice(mid), acknowledge);
        };
        if (sizeOf(batch) > maxBytes) return split();
        const response = await fetch(route, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: 1, records: batch }) });
        if ([400, 404, 409, 413, 422].includes(response.status)) return split();
        if (!response.ok) throw httpErrorMessage(response.status, "practice attempts");
        let result: { acknowledgedIds?: unknown };
        try { result = await response.json() as { acknowledgedIds?: unknown }; }
        catch { throw new GuestSyncError("transient", "Could not confirm that your practice attempts finished syncing. Your work is still saved on this device — retry sync in a moment."); }
        if (!Array.isArray(result?.acknowledgedIds)) {
          throw new GuestSyncError("transient", "Could not confirm that your practice attempts finished syncing. Your work is still saved on this device — retry sync in a moment.");
        }
        const ids = new Set(result.acknowledgedIds);
        const deleted = await acknowledge(batch.filter(record => ids.has(record.id)));
        setPending(count => Math.max(0, count - deleted.length));
        if (deleted.length < batch.length) rejected = true;
        return deleted.length;
      }
      let imported = 0;
      for (let i = 0; i < all.length; i += maxRecords) {
        imported += await importBatch("/api/guest/import", all.slice(i, i + maxRecords), acknowledgeUnchangedGuestAttempts);
      }
      let drillsImported = 0;
      const originals = drills.filter(record => record.kind !== "review");
      for (let i = 0; i < originals.length; i += maxRecords) {
        drillsImported += await importBatch("/api/guest/import-drill", originals.slice(i, i + maxRecords), acknowledgeUnchangedGuestDrills);
      }
      let aiImported = 0;
      let aiArtifactsImported = 0;
      for (const group of aiBatches) {
        const acknowledgedForGroup = new Set<string>();
        let artifactAcknowledged = false;
        const batches = group.attempts.length
          ? Array.from({ length: Math.ceil(group.attempts.length / maxRecords) }, (_, index) => group.attempts.slice(index * maxRecords, (index + 1) * maxRecords))
          : [[]];
        for (const batch of batches) {
          const response = await fetch("/api/guest/import-exam", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ artifact: group.artifact, attempts: batch }) });
          if (!response.ok) throw httpErrorMessage(response.status, "AI exams");
          let result: unknown;
          try { result = await response.json(); }
          catch { throw new GuestSyncError("transient", "Could not confirm that your AI exams finished syncing. Your work is still saved on this device — retry sync in a moment."); }
          const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
            ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
          const acknowledgedArtifactIds = result && typeof result === "object" && "acknowledgedArtifactIds" in result && Array.isArray(result.acknowledgedArtifactIds)
            ? result.acknowledgedArtifactIds.filter((id): id is string => typeof id === "string") : [];
          const acknowledged = new Set(acknowledgedIds);
          const acknowledgedRows = batch.filter(({ id }) => acknowledged.has(id));
          const deleted = await acknowledgeGuestAIImports(acknowledgedRows);
          aiImported += deleted.length;
          deleted.forEach((id) => acknowledgedForGroup.add(id));
          artifactAcknowledged ||= acknowledgedArtifactIds.includes(group.id);
          setPending((count) => Math.max(0, count - deleted.length));
          if (deleted.length < batch.length) {
            transientNote = "Some AI exam attempts changed while syncing. Your updated local copy is still here — retry sync to finish moving them.";
          }
        }
        const noAttempts = group.attempts.length === 0;
        const attemptsRemoved = group.attempts.every(({ id }) => acknowledgedForGroup.has(id));
        if (artifactAcknowledged && (noAttempts || attemptsRemoved)) {
          if (await acknowledgeGuestAIArtifact(group.id, group.artifact)) {
            aiArtifactsImported++;
            setPending((count) => Math.max(0, count - 1));
          } else {
            transientNote = "An AI exam attempt was updated while syncing. Retry sync to finish moving it.";
          }
        } else if (!artifactAcknowledged) {
          transientNote = "Some saved AI exams could not finish syncing yet. Your local copy is still here — retry sync in a moment.";
        } else if (!attemptsRemoved) {
          transientNote = "An AI exam attempt changed while syncing. Your updated local copy is still here — retry sync to finish moving it.";
        }
      }
      let aiDraftsImported = 0;
      for (const draft of aiDrafts) {
        const response = await fetch("/api/guest/import-draft", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ course: draft.course, continuation: draft.continuation }) });
        if (!response.ok) throw httpErrorMessage(response.status, "AI exam drafts");
        let result: unknown;
        try { result = await response.json(); }
        catch { throw new GuestSyncError("transient", "Could not confirm that your AI exam draft finished syncing. Your local copy is still here — retry sync in a moment."); }
        const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
          ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
        if (!acknowledgedIds.includes(draft.id)) {
          transientNote = "An AI exam draft could not finish syncing yet. Your local copy is still here — retry sync in a moment.";
          continue;
        }
        const deleted = await acknowledgeUnchangedGuestAIDrafts([draft]);
        aiDraftsImported += deleted.length;
        setPending((count) => Math.max(0, count - deleted.length));
        if (!deleted.length) {
          transientNote = "An AI exam draft changed while syncing. Your updated local copy is still here — retry sync to finish moving it.";
        }
      }
      let chatsImported = 0;
      for (let offset = 0; offset < tutorChats.length;) {
        const batch = [];
        while (offset < tutorChats.length && batch.length < maxRecords) {
          const candidate = [...batch, tutorChats[offset]];
          if (sizeOf(candidate) > maxBytes) {
            if (!batch.length) {
              throw new GuestSyncError("permanent", "One saved Tutor conversation on this device is too large to move to your account. Export a backup to keep it, or remove device data to clear this notice.");
            }
            break;
          }
          batch.push(tutorChats[offset++]);
        }
        const response = await fetch("/api/guest/import", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: 1, chats: batch }) });
        if (!response.ok) throw httpErrorMessage(response.status, "Tutor conversations");
        let result: unknown;
        try { result = await response.json(); }
        catch { throw new GuestSyncError("transient", "Could not confirm that your Tutor conversations finished syncing. Your local copy is still here — retry sync in a moment."); }
        const acknowledgedIds = result && typeof result === "object" && "acknowledgedChatIds" in result && Array.isArray(result.acknowledgedChatIds)
          ? result.acknowledgedChatIds.filter((id): id is string => typeof id === "string") : [];
        const acknowledgedRows = batch.filter(({ id }) => acknowledgedIds.includes(id));
        const deleted = await acknowledgeGuestTutorChats(acknowledgedRows);
        chatsImported += deleted.length;
        setPending((count) => Math.max(0, count - deleted.length));
        if (deleted.length < batch.length) {
          transientNote = "Some Tutor conversations changed while syncing. Your updated local copy is still here — retry sync to finish moving them.";
        }
      }
      // A retry may reference a previous retry or AI attempt. Resolve dependencies before children.
      const retries = new Map(drills.filter(record => record.kind === "review").map(row => [row.id, row]));
      while (retries.size) {
        const next = [...retries.values()].find(row => !row.reviewSources?.some(id => retries.has(id)));
        if (!next) { rejected = true; break; }
        retries.delete(next.id);
        drillsImported += await importBatch("/api/guest/import-drill", [next], acknowledgeUnchangedGuestDrills);
      }
      if (rejected) {
        setError("Some study progress on this device could not be verified and was not moved. Your local copy is still here — retry sync, export a backup, or remove device data.");
      } else if (transientNote) {
        setError(transientNote);
      }
      const totalImported = imported + drillsImported + aiImported;
      const unsupportedCount = await countUnimportableGuestAttempts();
      const unsupportedAIRecords = await countUnimportableGuestAIRecords();
      const importedSummary = formatImportedSummary({
        attempts: totalImported,
        aiDrafts: aiDraftsImported,
        chats: chatsImported,
        aiArtifacts: aiArtifactsImported,
        tutorSynced,
      });
      if (importedSummary) setStatus(importedSummary);
      setWarning(formatUnimportableWarning(unsupportedCount, unsupportedAIRecords));
      if (rejected) writeBlockedFingerprint(currentFingerprint);
      else clearBlockedFingerprint();
      if (importedSummary) router.refresh();
    } catch (cause) {
      const kind = classifySyncError(cause);
      const message = cause instanceof GuestSyncError
        ? cause.message
        : "Could not reach the server to sync your study progress. Your work is still saved on this device — retry sync when your connection returns.";
      const unfinished = await countUnimportableGuestAIRecords().catch(() => 0);
      const detail = unfinished
        ? ` ${unfinished} unfinished AI ${unfinished === 1 ? "build remains" : "builds remain"} locally. Retry sync while its session is still active.`
        : "";
      const [unsupportedCount, unsupportedAIRecords] = await Promise.all([
        countUnimportableGuestAttempts().catch(() => 0),
        countUnimportableGuestAIRecords().catch(() => 0),
      ]);
      setWarning(formatUnimportableWarning(unsupportedCount, unsupportedAIRecords));
      setError(message + detail);
      if (shouldPersistSyncBlock(kind)) {
        writeBlockedFingerprint(currentFingerprint || blockedFingerprint({ message }));
      }
    } finally {
      setSyncing(false);
      running.current = false;
    }
  }, [router, announce, runStudyImport]);
  useEffect(() => { const timer = window.setTimeout(() => void run(), 0); return () => window.clearTimeout(timer); }, [run]);

  async function download() {
    const backup = await exportGuestBrowserData();
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "p2-finals-study-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function clear() {
    await clearGuestBrowserData();
    clearPendingGuestTutorSync();
    clearBlockedFingerprint();
    setPending(0);
    setError("");
    setStudyError("");
    setWarning("");
    setStatus("Unsynced study data was removed from this device.");
  }

  const displayError = [error, studyError].filter(Boolean).join(" ");
  if (!syncing && !status && !warning && !displayError) return null;

  const recoveryActions = (
    <div className="import-banner-actions">
      <button className="button secondary small" type="button" onClick={() => void run(true)}>Retry sync</button>
      <button className="button secondary small" type="button" onClick={() => void download()}>Export backup</button>
      <button className="text-link" type="button" onClick={() => setConfirmClear(true)}>Remove device data</button>
    </div>
  );

  return <>
    <section className="import-status" aria-label="Study progress sync">
      {syncing && pending > 0 && (
        <div className="import-banner is-syncing">
          <p>Syncing {pending} saved study {pending === 1 ? "item" : "items"} to your account…</p>
        </div>
      )}
      {!syncing && status && (
        <div className="import-banner is-success">
          <div className="import-banner-head">
            <span className="import-banner-icon" aria-hidden="true"><CheckCircle2 size={18} /></span>
            <p className="import-banner-copy">{status}</p>
            <button
              className="button ghost small import-dismiss"
              type="button"
              onClick={() => setStatus("")}
              aria-label="Dismiss sync confirmation"
            >
              <X size={16} aria-hidden="true" />
              <span>Dismiss</span>
            </button>
          </div>
        </div>
      )}
      {!syncing && displayError && (
        <div className="import-banner is-error">
          <div className="import-banner-head">
            <span className="import-banner-icon" aria-hidden="true"><AlertCircle size={18} /></span>
            <div className="import-banner-body">
              <p className="import-banner-title">Sync needs attention</p>
              <p className="import-banner-copy">{displayError}</p>
              {warning && <p className="import-banner-copy">{warning}</p>}
            </div>
          </div>
          {recoveryActions}
        </div>
      )}
      {!syncing && !displayError && warning && (
        <div className="import-banner is-warning">
          <div className="import-banner-head">
            <span className="import-banner-icon" aria-hidden="true"><AlertTriangle size={18} /></span>
            <div className="import-banner-body">
              <p className="import-banner-title">Some device data could not be moved</p>
              <p className="import-banner-copy">{warning}</p>
            </div>
          </div>
          {recoveryActions}
        </div>
      )}
    </section>
    <ConfirmDialog
      open={confirmClear}
      title="Remove device data?"
      message="Remove all unsynced study progress stored on this device? Your signed-in account progress will not be affected."
      confirmLabel="Remove device data"
      onClose={() => setConfirmClear(false)}
      onConfirm={clear}
    />
  </>;
}
