"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { syncGuestTutor } from "@/components/chat/tutorSync";
import { useRouter } from "next/navigation";
import type { GuestExportRecord } from "@/lib/finals/guest-store";
import { acknowledgeGuestAIArtifact, acknowledgeGuestAIImports, acknowledgeUnchangedGuestAIDrafts, acknowledgeUnchangedGuestAttempts,
  clearGuestBrowserData, countUnimportableGuestAIRecords, acknowledgeUnchangedGuestDrills, countUnimportableGuestAttempts, exportGuestAIDrafts,
  exportGuestAIImports, exportGuestAttempts, exportGuestBrowserData, exportGuestDrillAttempts,
  pruneGuestImportedIds, readGuestImportedIds, saveGuestImportedIds } from "@/lib/finals/guest-store";
import { acknowledgeGuestTutorChats, exportGuestTutorChats } from "@/lib/finals/guest-store";
import type { GuestDrillExportRecord } from "@/lib/finals/guest-drill-contract";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";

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
function parseImportedIds(result: unknown): Record<string, string> {
  if (!result || typeof result !== "object" || !("importedIds" in result)) return {};
  const raw = (result as { importedIds?: unknown }).importedIds;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: Record<string, string> = {};
  for (const [sourceId, importedId] of Object.entries(raw)) {
    if (typeof sourceId === "string" && sourceId && typeof importedId === "string" && importedId) {
      entries[sourceId] = importedId;
    }
  }
  return entries;
}
function remapDrillReviewSources<T extends GuestDrillExportRecord>(record: T, importedIds: Record<string, string>): T {
  if (record.kind !== "review" || !record.reviewSources?.length) return record;
  let changed = false;
  const reviewSources = record.reviewSources.map((sourceId) => {
    const mapped = importedIds[sourceId];
    if (mapped && mapped !== sourceId) { changed = true; return mapped; }
    return sourceId;
  });
  return changed ? { ...record, reviewSources } : record;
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
    let currentFingerprint = "";
    try {
      void syncGuestTutor().catch((cause: Error) => setError(cause.message));
      const all = (await exportGuestAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
      const drills = (await exportGuestDrillAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
      const aiBatches = await exportGuestAIImports();
      const aiDrafts = (await exportGuestAIDrafts()).sort((a, b) => b.updatedAt - a.updatedAt);
      const tutorChats = (await exportGuestTutorChats()).sort((a, b) => b.updatedAt - a.updatedAt);
      const aiAttemptCount = aiBatches.reduce((total, batch) => total + batch.attempts.length, 0);
      const pendingCount = all.length + drills.length + aiAttemptCount + aiBatches.length + aiDrafts.length + tutorChats.length;
      setPending(pendingCount);
      const fingerprint = blockedFingerprint({
        attempts: all.map(({ id, updatedAt }) => [id, updatedAt]),
        drills: drills.map(({ id, updatedAt }) => [id, updatedAt]),
        ai: aiAttemptCount + aiBatches.length,
        drafts: aiDrafts.map(({ id, updatedAt }) => [id, updatedAt]),
        chats: tutorChats.map(({ id, updatedAt }) => [id, updatedAt]),
      });
      currentFingerprint = fingerprint;
      const blocked = readBlockedFingerprint();
      if (!force && blocked === fingerprint && pendingCount) {
        setError("Some guest records could not be imported. The local copy remains available to export or remove.");
        return;
      }
      let rejected = false;
      async function importBatch<T extends ExportRecord | GuestDrillExportRecord>(
        route: string, batch: T[], acknowledge: (records: T[]) => Promise<string[]>,
        preparePayload?: (records: T[]) => T[],
        onImportedIds?: (importedIds: Record<string, string>) => void,
      ): Promise<number> {
        if (!batch.length) return 0;
        const split = async () => {
          if (batch.length === 1) { rejected = true; return 0; }
          const mid = Math.floor(batch.length / 2);
          return await importBatch(route, batch.slice(0, mid), acknowledge, preparePayload, onImportedIds) +
            await importBatch(route, batch.slice(mid), acknowledge, preparePayload, onImportedIds);
        };
        const outbound = preparePayload ? preparePayload(batch) : batch;
        if (sizeOf(outbound) > maxBytes) return split();
        const response = await fetch(route, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: 1, records: outbound }) });
        if ([400, 404, 409, 413, 422].includes(response.status)) return split();
        if (!response.ok) throw new Error("Sync interrupted. Remaining progress is safe in this browser.");
        const result = await response.json() as { acknowledgedIds?: unknown; importedIds?: unknown };
        if (!Array.isArray(result?.acknowledgedIds)) throw new Error("Sync could not be confirmed. Your local copy was kept.");
        const importedIds = parseImportedIds(result);
        if (Object.keys(importedIds).length) {
          await saveGuestImportedIds(importedIds);
          onImportedIds?.(importedIds);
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
          let result: unknown;
          try { result = await response.json(); } catch { throw new Error("The generated exam import service returned an unreadable response. Those attempts remain in this browser."); }
          if (!response.ok) {
            const detail = result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : "Generated exam attempts could not be imported.";
            throw new Error(detail + " Unimported attempts remain in this browser.");
          }
          const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
            ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
          const acknowledgedArtifactIds = result && typeof result === "object" && "acknowledgedArtifactIds" in result && Array.isArray(result.acknowledgedArtifactIds)
            ? result.acknowledgedArtifactIds.filter((id): id is string => typeof id === "string") : [];
          const importedIds = parseImportedIds(result);
          if (Object.keys(importedIds).length) await saveGuestImportedIds(importedIds);
          const acknowledged = new Set(acknowledgedIds);
          const acknowledgedRows = batch.filter(({ id }) => acknowledged.has(id));
          const deleted = await acknowledgeGuestAIImports(acknowledgedRows);
          aiImported += deleted.length;
          deleted.forEach((id) => acknowledgedForGroup.add(id));
          artifactAcknowledged ||= acknowledgedArtifactIds.includes(group.id);
          setPending((count) => Math.max(0, count - deleted.length));
          if (deleted.length < batch.length) setError("Some generated attempts changed while syncing. Their local copies remain in this browser.");
        }
        const noAttempts = group.attempts.length === 0;
        const attemptsRemoved = group.attempts.every(({ id }) => acknowledgedForGroup.has(id));
        if (artifactAcknowledged && (noAttempts || attemptsRemoved)) {
          if (await acknowledgeGuestAIArtifact(group.id, group.artifact)) {
            aiArtifactsImported++;
            setPending((count) => Math.max(0, count - 1));
          } else setError("A generated exam attempt was added while syncing. Retry import to sync it.");
        } else if (!artifactAcknowledged) setError("Some saved AI exams could not be synced yet. They remain in this browser.");
        else if (!attemptsRemoved) setError("A generated attempt changed while syncing. Its local copy remains in this browser for retry.");
      }
      let aiDraftsImported = 0;
      for (const draft of aiDrafts) {
        const response = await fetch("/api/guest/import-draft", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ course: draft.course, continuation: draft.continuation }) });
        let result: unknown;
        try { result = await response.json(); } catch { throw new Error("The guest draft import service returned an unreadable response. The draft remains in this browser."); }
        if (!response.ok) {
          const detail = result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : "Guest AI drafts could not be imported.";
          throw new Error(detail + " The local draft remains in this browser.");
        }
        const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
          ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
        if (!acknowledgedIds.includes(draft.id)) {
          setError("A guest AI draft could not be synced yet. Its local copy remains in this browser.");
          continue;
        }
        const deleted = await acknowledgeUnchangedGuestAIDrafts([draft]);
        aiDraftsImported += deleted.length;
        setPending((count) => Math.max(0, count - deleted.length));
        if (!deleted.length) setError("A guest AI draft changed during import. Its local copy remains in this browser.");
      }
      let chatsImported = 0;
      for (let offset = 0; offset < tutorChats.length;) {
        const batch = [];
        while (offset < tutorChats.length && batch.length < maxRecords) {
          const candidate = [...batch, tutorChats[offset]];
          if (sizeOf(candidate) > maxBytes) {
            if (!batch.length) throw new Error("One saved tutor conversation is too large to import. It remains stored in this browser.");
            break;
          }
          batch.push(tutorChats[offset++]);
        }
        const response = await fetch("/api/guest/import", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: 1, chats: batch }) });
        let result: unknown;
        try { result = await response.json(); } catch { throw new Error("The tutor conversation import service returned an unreadable response. Conversations remain in this browser."); }
        if (!response.ok) {
          const detail = result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : "Tutor conversations could not be imported.";
          throw new Error(detail + " Unimported conversations remain in this browser.");
        }
        const acknowledgedIds = result && typeof result === "object" && "acknowledgedChatIds" in result && Array.isArray(result.acknowledgedChatIds)
          ? result.acknowledgedChatIds.filter((id): id is string => typeof id === "string") : [];
        const acknowledgedRows = batch.filter(({ id }) => acknowledgedIds.includes(id));
        const deleted = await acknowledgeGuestTutorChats(acknowledgedRows);
        chatsImported += deleted.length;
        setPending((count) => Math.max(0, count - deleted.length));
        if (deleted.length < batch.length) setError("Some tutor conversations changed while syncing. Their local copies remain in this browser.");
      }
      // A retry may reference a previous retry or AI attempt. Resolve dependencies before children.
      const retries = new Map(drills.filter(record => record.kind === "review").map(row => [row.id, row]));
      if (retries.size) {
        const importedIds = await readGuestImportedIds();
        while (retries.size) {
          const next = [...retries.values()].find(row => !row.reviewSources?.some(id => retries.has(id)));
          if (!next) { rejected = true; break; }
          retries.delete(next.id);
          drillsImported += await importBatch(
            "/api/guest/import-drill",
            [next],
            acknowledgeUnchangedGuestDrills,
            (records) => records.map((record) => remapDrillReviewSources(record, importedIds)),
            (newMappings) => Object.assign(importedIds, newMappings),
          );
        }
      }
      await pruneGuestImportedIds();
      if (rejected) setError("Some records could not be verified. Their local copies are safe. Retry sync or export a backup.");
      const totalImported = imported + drillsImported + aiImported;
      const unsupportedCount = await countUnimportableGuestAttempts();
      const unsupportedAIRecords = await countUnimportableGuestAIRecords();
      if (totalImported || chatsImported || aiArtifactsImported || aiDraftsImported) {
        const importedParts = [
          ...(totalImported ? [`${totalImported} guest ${totalImported === 1 ? "attempt was" : "attempts were"}`] : []),
          ...(aiDraftsImported ? [`${aiDraftsImported} AI ${aiDraftsImported === 1 ? "draft was" : "drafts were"}`] : []),
          ...(chatsImported ? [`${chatsImported} tutor ${chatsImported === 1 ? "conversation was" : "conversations were"}`] : []),
          ...(!totalImported && !aiDraftsImported && aiArtifactsImported ? [`${aiArtifactsImported} generated exam ${aiArtifactsImported === 1 ? "was" : "were"}`] : []),
        ];
        setStatus(importedParts.join(" and ") + " imported into your account." +
        (unsupportedCount ? ` ${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.` : ""));
      }
      if (unsupportedAIRecords) setStatus((current) => current + (current ? " " : "") + `${unsupportedAIRecords} unfinished AI ${unsupportedAIRecords === 1 ? "build remains" : "builds remain"} in this browser because its session expired.`);
      else if (!totalImported && !chatsImported && !aiArtifactsImported && !aiDraftsImported && unsupportedCount) setStatus(`${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.`);
      if (rejected) writeBlockedFingerprint(currentFingerprint);
      else clearBlockedFingerprint();
      if (totalImported || chatsImported || aiArtifactsImported || aiDraftsImported) router.refresh();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Guest attempts could not be imported. They remain in this browser.";
      const unfinished = await countUnimportableGuestAIRecords().catch(() => 0);
      setError(message + (unfinished ? ` ${unfinished} unfinished AI ${unfinished === 1 ? "build remains" : "builds remain"} locally. Retry the import while its session is still active.` : ""));
      writeBlockedFingerprint(currentFingerprint || blockedFingerprint({ message }));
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
