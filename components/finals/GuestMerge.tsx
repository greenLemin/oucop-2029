"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { syncGuestTutor } from "@/components/chat/tutorSync";
import { useRouter } from "next/navigation";
import type { GuestAIDraftExport, GuestAIImportBatch, GuestExportRecord, GuestTutorChat } from "@/lib/finals/guest-store";
import { acknowledgeGuestAIArtifact, acknowledgeGuestAIImports, acknowledgeUnchangedGuestAIDrafts, acknowledgeUnchangedGuestAttempts,
  buildGuestSyncFingerprint, clearGuestBrowserData, countUnimportableGuestAIRecords, acknowledgeUnchangedGuestDrills, countUnimportableGuestAttempts,
  exportGuestAIDrafts, exportGuestAIImports, exportGuestAttempts, exportGuestBrowserData, exportGuestDrillAttempts,
  readGuestSyncFingerprint } from "@/lib/finals/guest-store";
import { acknowledgeGuestTutorChats, exportGuestTutorChats } from "@/lib/finals/guest-store";
import type { GuestDrillExportRecord } from "@/lib/finals/guest-drill-contract";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";

type ExportRecord = GuestExportRecord;
const maxRecords = 20;
const maxBytes = 512 * 1024;
export const blockedKey = "p2-finals-guest-import-blocked-v1";
export const retryBackoffKey = "p2-finals-guest-import-backoff-v1";
const permanentRejectionStatuses = new Set([400, 404, 409, 413, 422]);
export const retryBackoffDelaysMs = [30_000, 120_000, 600_000, 1_800_000] as const;

export type SyncErrorKind = "retryable" | "permanent";
export type RetryBackoffRecord = { failures: number; nextAttemptAt: number };

export class SyncError extends Error {
  readonly kind: SyncErrorKind;
  constructor(message: string, kind: SyncErrorKind) {
    super(message);
    this.name = "SyncError";
    this.kind = kind;
  }
}

export function classifyHttpStatus(status: number): SyncErrorKind {
  return permanentRejectionStatuses.has(status) ? "permanent" : "retryable";
}

export function classifySyncError(cause: unknown): SyncErrorKind {
  return cause instanceof SyncError ? cause.kind : "retryable";
}

export function backoffDelayMs(failures: number): number {
  const index = Math.max(0, Math.min(retryBackoffDelaysMs.length - 1, Math.floor(failures) - 1));
  return retryBackoffDelaysMs[index];
}

function sizeOf(records: unknown[]) { return new TextEncoder().encode(JSON.stringify({ version: 1, records })).byteLength; }

function readBlockedFingerprint(storage?: Storage | null) {
  try { return (storage ?? window.localStorage).getItem(blockedKey); } catch { return null; }
}
function writeBlockedFingerprint(value: string, storage?: Storage | null) {
  try { (storage ?? window.localStorage).setItem(blockedKey, value); } catch {}
}
function clearBlockedFingerprint(storage?: Storage | null) {
  try { (storage ?? window.localStorage).removeItem(blockedKey); } catch {}
}
export function readRetryBackoff(storage?: Storage | null): RetryBackoffRecord | null {
  try {
    const raw = (storage ?? window.localStorage).getItem(retryBackoffKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const { failures, nextAttemptAt } = parsed as Record<string, unknown>;
    if (typeof failures !== "number" || !Number.isFinite(failures) || failures < 1) return null;
    if (typeof nextAttemptAt !== "number" || !Number.isFinite(nextAttemptAt)) return null;
    return { failures: Math.floor(failures), nextAttemptAt };
  } catch {
    return null;
  }
}
function writeRetryBackoff(value: RetryBackoffRecord, storage?: Storage | null) {
  try { (storage ?? window.localStorage).setItem(retryBackoffKey, JSON.stringify(value)); } catch {}
}
function clearRetryBackoff(storage?: Storage | null) {
  try { (storage ?? window.localStorage).removeItem(retryBackoffKey); } catch {}
}

export type GuestMergeDeps = {
  fetch: typeof fetch;
  now: () => number;
  storage?: Storage | null;
  syncGuestTutor: () => Promise<void>;
  exportGuestAttempts: () => Promise<GuestExportRecord[]>;
  exportGuestDrillAttempts: () => Promise<GuestDrillExportRecord[]>;
  exportGuestAIImports: () => Promise<GuestAIImportBatch[]>;
  exportGuestAIDrafts: () => Promise<GuestAIDraftExport[]>;
  exportGuestTutorChats: () => Promise<GuestTutorChat[]>;
  acknowledgeUnchangedGuestAttempts: (records: GuestExportRecord[]) => Promise<string[]>;
  acknowledgeUnchangedGuestDrills: (records: GuestDrillExportRecord[]) => Promise<string[]>;
  acknowledgeGuestAIImports: (records: GuestAIImportBatch["attempts"]) => Promise<string[]>;
  acknowledgeGuestAIArtifact: (id: string, expectedArtifact: string) => Promise<boolean>;
  acknowledgeUnchangedGuestAIDrafts: (records: GuestAIDraftExport[]) => Promise<string[]>;
  acknowledgeGuestTutorChats: (records: Pick<GuestTutorChat, "id" | "updatedAt" | "messages">[]) => Promise<string[]>;
  readGuestSyncFingerprint: () => Promise<{ fingerprint: string; pendingCount: number }>;
  countUnimportableGuestAttempts: () => Promise<number>;
  countUnimportableGuestAIRecords: () => Promise<number>;
  setPending: (updater: number | ((count: number) => number)) => void;
  setStatus: (updater: string | ((current: string) => string)) => void;
  setError: (message: string) => void;
  refresh: () => void;
};

async function parseJsonSafe(response: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try { return { ok: true, value: await response.json() }; } catch { return { ok: false }; }
}

function extractErrorDetail(result: unknown, fallback: string): string {
  return result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : fallback;
}

export async function executeGuestMerge(deps: GuestMergeDeps, force = false): Promise<void> {
  const { storage } = deps;
  if (force) clearRetryBackoff(storage);
  try {
    void deps.syncGuestTutor().catch((cause: Error) => deps.setError(cause.message));
    const all = (await deps.exportGuestAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
    const drills = (await deps.exportGuestDrillAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
    const aiBatches = await deps.exportGuestAIImports();
    const aiDrafts = (await deps.exportGuestAIDrafts()).sort((a, b) => b.updatedAt - a.updatedAt);
    const tutorChats = (await deps.exportGuestTutorChats()).sort((a, b) => b.updatedAt - a.updatedAt);
    const aiAttemptCount = aiBatches.reduce((total, batch) => total + batch.attempts.length, 0);
    const pendingCount = all.length + drills.length + aiAttemptCount + aiBatches.length + aiDrafts.length + tutorChats.length;
    deps.setPending(pendingCount);
    const fingerprint = buildGuestSyncFingerprint({ attempts: all, drills, aiBatches, aiDrafts, tutorChats });
    if (!force && pendingCount) {
      const backoff = readRetryBackoff(storage);
      if (backoff && deps.now() < backoff.nextAttemptAt) {
        deps.setError("Sync is temporarily paused after a connection issue and will retry automatically. You can also retry now.");
        return;
      }
      const blocked = readBlockedFingerprint(storage);
      if (blocked === fingerprint) {
        deps.setError("Some guest records could not be imported. The local copy remains available to export or remove.");
        return;
      }
    }

    let hasPermanentRejection = false;
    let hasRetryableError = false;
    let firstError = "";
    const noteError = (message: string) => { if (!firstError && message) firstError = message; };

    const pendingSourceIds = new Set<string>([
      ...all.map(({ id }) => id),
      ...drills.map(({ id }) => id),
      ...aiBatches.flatMap((group) => group.attempts.map(({ id }) => id)),
    ]);

    const recordPhaseFailure = (cause: unknown, fallbackMessage: string) => {
      const message = cause instanceof Error && cause.message ? cause.message : fallbackMessage;
      noteError(message);
      if (classifySyncError(cause) === "permanent") hasPermanentRejection = true;
      else hasRetryableError = true;
    };

    async function importBatch<T extends ExportRecord | GuestDrillExportRecord>(
      route: string, batch: T[], acknowledge: (records: T[]) => Promise<string[]>,
    ): Promise<number> {
      if (!batch.length) return 0;
      const split = async () => {
        if (batch.length === 1) { hasPermanentRejection = true; return 0; }
        const mid = Math.floor(batch.length / 2);
        return await importBatch(route, batch.slice(0, mid), acknowledge) +
          await importBatch(route, batch.slice(mid), acknowledge);
      };
      if (sizeOf(batch) > maxBytes) return split();
      const response = await deps.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 1, records: batch }) });
      if (classifyHttpStatus(response.status) === "permanent") return split();
      if (!response.ok) throw new SyncError("Sync interrupted. Remaining progress is safe in this browser.", "retryable");
      const parsed = await parseJsonSafe(response);
      if (!parsed.ok) throw new SyncError("Sync could not be confirmed. Your local copy was kept.", "retryable");
      const result = parsed.value as { acknowledgedIds?: unknown };
      if (!Array.isArray(result?.acknowledgedIds)) throw new SyncError("Sync could not be confirmed. Your local copy was kept.", "retryable");
      const ids = new Set(result.acknowledgedIds);
      const matched = batch.filter((record) => ids.has(record.id));
      const deleted = await acknowledge(matched);
      deleted.forEach((id) => pendingSourceIds.delete(id));
      deps.setPending((count) => Math.max(0, count - deleted.length));
      if (matched.length < batch.length) hasPermanentRejection = true;
      return deleted.length;
    }

    // Phase 1: Exam attempts
    let imported = 0;
    try {
      for (let i = 0; i < all.length; i += maxRecords) {
        imported += await importBatch("/api/guest/import", all.slice(i, i + maxRecords), deps.acknowledgeUnchangedGuestAttempts);
      }
    } catch (cause) {
      recordPhaseFailure(cause, "Sync interrupted. Remaining progress is safe in this browser.");
    }

    // Phase 2: Original drills
    let drillsImported = 0;
    const originals = drills.filter((record) => record.kind !== "review");
    try {
      for (let i = 0; i < originals.length; i += maxRecords) {
        drillsImported += await importBatch("/api/guest/import-drill", originals.slice(i, i + maxRecords), deps.acknowledgeUnchangedGuestDrills);
      }
    } catch (cause) {
      recordPhaseFailure(cause, "Sync interrupted. Remaining progress is safe in this browser.");
    }

    // Phase 3: AI exams
    let aiImported = 0;
    let aiArtifactsImported = 0;
    try {
      for (const group of aiBatches) {
        const acknowledgedForGroup = new Set<string>();
        let artifactAcknowledged = false;
        let groupRejected = false;
        const batches = group.attempts.length
          ? Array.from({ length: Math.ceil(group.attempts.length / maxRecords) }, (_, index) => group.attempts.slice(index * maxRecords, (index + 1) * maxRecords))
          : [[]];
        for (const batch of batches) {
          const response = await deps.fetch("/api/guest/import-exam", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ artifact: group.artifact, attempts: batch }) });
          const parsed = await parseJsonSafe(response);
          if (!response.ok) {
            const detail = extractErrorDetail(parsed.ok ? parsed.value : null, "Generated exam attempts could not be imported.");
            const message = detail + " Unimported attempts remain in this browser.";
            if (classifyHttpStatus(response.status) === "permanent") {
              hasPermanentRejection = true;
              groupRejected = true;
              noteError(message);
              break;
            }
            throw new SyncError(message, "retryable");
          }
          if (!parsed.ok) {
            throw new SyncError("The generated exam import service returned an unreadable response. Those attempts remain in this browser.", "retryable");
          }
          const result = parsed.value;
          const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
            ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
          const acknowledgedArtifactIds = result && typeof result === "object" && "acknowledgedArtifactIds" in result && Array.isArray(result.acknowledgedArtifactIds)
            ? result.acknowledgedArtifactIds.filter((id): id is string => typeof id === "string") : [];
          const acknowledged = new Set(acknowledgedIds);
          const acknowledgedRows = batch.filter(({ id }) => acknowledged.has(id));
          const deleted = await deps.acknowledgeGuestAIImports(acknowledgedRows);
          aiImported += deleted.length;
          deleted.forEach((id) => { acknowledgedForGroup.add(id); pendingSourceIds.delete(id); });
          artifactAcknowledged ||= acknowledgedArtifactIds.includes(group.id);
          deps.setPending((count) => Math.max(0, count - deleted.length));
          if (deleted.length < batch.length) noteError("Some generated attempts changed while syncing. Their local copies remain in this browser.");
        }
        if (groupRejected) continue;
        const noAttempts = group.attempts.length === 0;
        const attemptsRemoved = group.attempts.every(({ id }) => acknowledgedForGroup.has(id));
        if (artifactAcknowledged && (noAttempts || attemptsRemoved)) {
          if (await deps.acknowledgeGuestAIArtifact(group.id, group.artifact)) {
            aiArtifactsImported++;
            deps.setPending((count) => Math.max(0, count - 1));
          } else noteError("A generated exam attempt was added while syncing. Retry import to sync it.");
        } else if (!artifactAcknowledged) noteError("Some saved AI exams could not be synced yet. They remain in this browser.");
        else if (!attemptsRemoved) noteError("A generated attempt changed while syncing. Its local copy remains in this browser for retry.");
      }
    } catch (cause) {
      recordPhaseFailure(cause, "Generated exam attempts could not be imported. Unimported attempts remain in this browser.");
    }

    // Phase 4: AI drafts
    let aiDraftsImported = 0;
    try {
      for (const draft of aiDrafts) {
        const response = await deps.fetch("/api/guest/import-draft", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ course: draft.course, continuation: draft.continuation }) });
        const parsed = await parseJsonSafe(response);
        if (!response.ok) {
          const detail = extractErrorDetail(parsed.ok ? parsed.value : null, "Guest AI drafts could not be imported.");
          const message = detail + " The local draft remains in this browser.";
          if (classifyHttpStatus(response.status) === "permanent") {
            hasPermanentRejection = true;
            noteError(message);
            continue;
          }
          throw new SyncError(message, "retryable");
        }
        if (!parsed.ok) {
          throw new SyncError("The guest draft import service returned an unreadable response. The draft remains in this browser.", "retryable");
        }
        const result = parsed.value;
        const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
          ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
        if (!acknowledgedIds.includes(draft.id)) {
          noteError("A guest AI draft could not be synced yet. Its local copy remains in this browser.");
          continue;
        }
        const deleted = await deps.acknowledgeUnchangedGuestAIDrafts([draft]);
        aiDraftsImported += deleted.length;
        deps.setPending((count) => Math.max(0, count - deleted.length));
        if (!deleted.length) noteError("A guest AI draft changed during import. Its local copy remains in this browser.");
      }
    } catch (cause) {
      recordPhaseFailure(cause, "Guest AI drafts could not be imported. The local draft remains in this browser.");
    }

    // Phase 5: Tutor chats
    let chatsImported = 0;
    async function importChatBatch(batch: GuestTutorChat[]): Promise<number> {
      if (!batch.length) return 0;
      if (sizeOf(batch) > maxBytes) {
        if (batch.length === 1) {
          hasPermanentRejection = true;
          noteError("One saved tutor conversation is too large to import. It remains stored in this browser.");
          return 0;
        }
        const mid = Math.floor(batch.length / 2);
        return await importChatBatch(batch.slice(0, mid)) + await importChatBatch(batch.slice(mid));
      }
      const response = await deps.fetch("/api/guest/import", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version: 1, chats: batch }) });
      const parsed = await parseJsonSafe(response);
      if (!response.ok) {
        const detail = extractErrorDetail(parsed.ok ? parsed.value : null, "Tutor conversations could not be imported.");
        const message = detail + " Unimported conversations remain in this browser.";
        if (classifyHttpStatus(response.status) === "permanent") {
          if (batch.length > 1) {
            const mid = Math.floor(batch.length / 2);
            return await importChatBatch(batch.slice(0, mid)) + await importChatBatch(batch.slice(mid));
          }
          hasPermanentRejection = true;
          noteError(message);
          return 0;
        }
        throw new SyncError(message, "retryable");
      }
      if (!parsed.ok) {
        throw new SyncError("The tutor conversation import service returned an unreadable response. Conversations remain in this browser.", "retryable");
      }
      const result = parsed.value;
      const acknowledgedIds = result && typeof result === "object" && "acknowledgedChatIds" in result && Array.isArray(result.acknowledgedChatIds)
        ? result.acknowledgedChatIds.filter((id): id is string => typeof id === "string") : [];
      const acknowledgedRows = batch.filter(({ id }) => acknowledgedIds.includes(id));
      const deleted = await deps.acknowledgeGuestTutorChats(acknowledgedRows);
      deps.setPending((count) => Math.max(0, count - deleted.length));
      if (acknowledgedRows.length < batch.length) hasPermanentRejection = true;
      if (deleted.length < batch.length) noteError("Some tutor conversations changed while syncing. Their local copies remain in this browser.");
      return deleted.length;
    }

    try {
      for (let offset = 0; offset < tutorChats.length;) {
        const batch: GuestTutorChat[] = [];
        while (offset < tutorChats.length && batch.length < maxRecords) {
          const candidate = [...batch, tutorChats[offset]];
          if (sizeOf(candidate) > maxBytes) {
            if (!batch.length) {
              hasPermanentRejection = true;
              noteError("One saved tutor conversation is too large to import. It remains stored in this browser.");
              offset++;
            }
            break;
          }
          batch.push(tutorChats[offset++]);
        }
        if (batch.length) chatsImported += await importChatBatch(batch);
      }
    } catch (cause) {
      recordPhaseFailure(cause, "Tutor conversations could not be imported. Unimported conversations remain in this browser.");
    }

    // Phase 6: Review drills (gated on unacknowledged reviewSources from earlier phases or earlier retries)
    try {
      const retries = new Map(drills.filter((record) => record.kind === "review").map((row) => [row.id, row]));
      while (retries.size) {
        const next = [...retries.values()].find((row) => !row.reviewSources?.some((id) => pendingSourceIds.has(id)));
        if (!next) {
          const hasUnacknowledgedExternalDependency = [...retries.values()].some((row) =>
            row.reviewSources?.some((id) => pendingSourceIds.has(id) && !retries.has(id)),
          );
          if (hasUnacknowledgedExternalDependency) {
            hasRetryableError = true;
            noteError("Some review drills are waiting for their source attempts to sync. They will retry automatically.");
          } else {
            hasPermanentRejection = true;
          }
          break;
        }
        retries.delete(next.id);
        drillsImported += await importBatch("/api/guest/import-drill", [next], deps.acknowledgeUnchangedGuestDrills);
      }
    } catch (cause) {
      recordPhaseFailure(cause, "Sync interrupted. Remaining progress is safe in this browser.");
    }

    if (hasPermanentRejection && !firstError) {
      firstError = "Some records could not be verified. Their local copies are safe. Retry sync or export a backup.";
    }

    const totalImported = imported + drillsImported + aiImported;
    const anyImported = Boolean(totalImported || chatsImported || aiArtifactsImported || aiDraftsImported);
    const unsupportedCount = await deps.countUnimportableGuestAttempts().catch(() => 0);
    const unsupportedAIRecords = await deps.countUnimportableGuestAIRecords().catch(() => 0);
    let statusMessage = "";
    if (anyImported) {
      const importedParts = [
        ...(totalImported ? [`${totalImported} guest ${totalImported === 1 ? "attempt was" : "attempts were"}`] : []),
        ...(aiDraftsImported ? [`${aiDraftsImported} AI ${aiDraftsImported === 1 ? "draft was" : "drafts were"}`] : []),
        ...(chatsImported ? [`${chatsImported} tutor ${chatsImported === 1 ? "conversation was" : "conversations were"}`] : []),
        ...(!totalImported && !aiDraftsImported && aiArtifactsImported ? [`${aiArtifactsImported} generated exam ${aiArtifactsImported === 1 ? "was" : "were"}`] : []),
      ];
      statusMessage = importedParts.join(" and ") + " imported into your account." +
        (unsupportedCount ? ` ${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.` : "");
    }
    if (unsupportedAIRecords) {
      statusMessage += (statusMessage ? " " : "") + `${unsupportedAIRecords} unfinished AI ${unsupportedAIRecords === 1 ? "build remains" : "builds remain"} in this browser because its session expired.`;
    } else if (!anyImported && unsupportedCount) {
      statusMessage = `${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.`;
    }
    if (statusMessage) deps.setStatus(statusMessage);

    if (hasRetryableError) {
      const previous = force ? null : readRetryBackoff(storage);
      const failures = (previous?.failures ?? 0) + 1;
      writeRetryBackoff({ failures, nextAttemptAt: deps.now() + backoffDelayMs(failures) }, storage);
      clearBlockedFingerprint(storage);
    } else if (hasPermanentRejection) {
      clearRetryBackoff(storage);
      try {
        const remaining = await deps.readGuestSyncFingerprint();
        deps.setPending(remaining.pendingCount);
        if (remaining.pendingCount > 0) writeBlockedFingerprint(remaining.fingerprint, storage);
        else clearBlockedFingerprint(storage);
      } catch {
        const previous = force ? null : readRetryBackoff(storage);
        const failures = (previous?.failures ?? 0) + 1;
        writeRetryBackoff({ failures, nextAttemptAt: deps.now() + backoffDelayMs(failures) }, storage);
        clearBlockedFingerprint(storage);
      }
    } else {
      clearRetryBackoff(storage);
      clearBlockedFingerprint(storage);
    }

    if (firstError) {
      const unfinishedNote = hasRetryableError && unsupportedAIRecords
        ? ` ${unsupportedAIRecords} unfinished AI ${unsupportedAIRecords === 1 ? "build remains" : "builds remain"} locally. Retry the import while its session is still active.`
        : "";
      deps.setError(firstError + unfinishedNote);
    }

    if (anyImported) deps.refresh();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Guest attempts could not be imported. They remain in this browser.";
    const unfinished = await deps.countUnimportableGuestAIRecords().catch(() => 0);
    deps.setError(message + (unfinished ? ` ${unfinished} unfinished AI ${unfinished === 1 ? "build remains" : "builds remain"} locally. Retry the import while its session is still active.` : ""));
    const previous = force ? null : readRetryBackoff(storage);
    const failures = (previous?.failures ?? 0) + 1;
    writeRetryBackoff({ failures, nextAttemptAt: deps.now() + backoffDelayMs(failures) }, storage);
    clearBlockedFingerprint(storage);
  }
}

export function GuestMerge() {
  useEffect(()=>{void import("./useStudy").then(m=>m.importStudy()).catch(()=>{/* Keep local entries for the next sync. */});},[]);
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const running = useRef(false);
  const run = useCallback(async (force = false) => {
    if (running.current) return;
    running.current = true;
    setError(""); setStatus("");
    try {
      await executeGuestMerge({
        fetch: (...args) => fetch(...args),
        now: () => Date.now(),
        syncGuestTutor,
        exportGuestAttempts,
        exportGuestDrillAttempts,
        exportGuestAIImports,
        exportGuestAIDrafts,
        exportGuestTutorChats,
        acknowledgeUnchangedGuestAttempts,
        acknowledgeUnchangedGuestDrills,
        acknowledgeGuestAIImports,
        acknowledgeGuestAIArtifact,
        acknowledgeUnchangedGuestAIDrafts,
        acknowledgeGuestTutorChats,
        readGuestSyncFingerprint,
        countUnimportableGuestAttempts,
        countUnimportableGuestAIRecords,
        setPending,
        setStatus,
        setError,
        refresh: () => router.refresh(),
      }, force);
    } finally { running.current = false; }
  }, [router]);
  useEffect(() => { const timer = window.setTimeout(() => void run(), 0); return () => window.clearTimeout(timer); }, [run]);

  async function download() {
    const backup = await exportGuestBrowserData();
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "p2-finals-guest-backup-" + new Date().toISOString().slice(0, 10) + ".json";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function clear() {
    await clearGuestBrowserData();
    clearBlockedFingerprint();
    clearRetryBackoff();
    setPending(0);
    setError("");
    setStatus("Guest study data was removed from this browser.");
  }

  if (!pending && !status && !error) return null;
  return <>
    <section className="import-status" aria-live="polite">
      {error ? <details>
        <summary>Some progress is still on this device. <strong>Manage sync</strong></summary>
        <Notice error>{error}</Notice>
        <div className="button-row" style={{ marginTop: ".75rem" }}>
          <button className="button secondary small" type="button" onClick={() => void run(true)}>Retry import</button>
          <button className="button secondary small" type="button" onClick={() => void download()}>Export backup</button>
          <button className="text-link" type="button" onClick={() => setConfirmClear(true)}>Remove browser guest data</button>
        </div>
      </details>
        : status ? <p role="status">{status}</p> : <p role="status">Syncing {pending} guest {pending === 1 ? "record" : "records"} to your account…</p>}
    </section>
    <ConfirmDialog
      open={confirmClear}
      title="Remove browser guest data?"
      message="Remove all guest study data stored in this browser? Your signed-in account data is not affected."
      confirmLabel="Remove guest data"
      onClose={() => setConfirmClear(false)}
      onConfirm={clear}
    />
  </>;
}
