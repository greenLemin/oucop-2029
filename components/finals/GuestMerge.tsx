"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearGuestTutorMarker,
  hasGuestTutorMarker,
  syncGuestTutor,
} from "@/components/chat/tutorSync";
import { useRouter } from "next/navigation";
import type {
  GuestAIImportAttempt,
  GuestExportRecord,
  GuestTutorChat,
} from "@/lib/finals/guest-store";
import {
  acknowledgeGuestAIArtifact,
  acknowledgeGuestAIImports,
  acknowledgeUnchangedGuestAIDrafts,
  acknowledgeUnchangedGuestAttempts,
  clearGuestBrowserData,
  countUnimportableGuestAIRecords,
  acknowledgeUnchangedGuestDrills,
  countUnimportableGuestAttempts,
  exportGuestAIDrafts,
  exportGuestAIImports,
  exportGuestAttempts,
  exportGuestBrowserData,
  exportGuestDrillAttempts,
  listGuestStudyEntries,
  remapGuestReviewSources,
} from "@/lib/finals/guest-store";
import {
  acknowledgeGuestTutorChats,
  exportGuestTutorChats,
} from "@/lib/finals/guest-store";
import type { GuestDrillExportRecord } from "@/lib/finals/guest-drill-contract";
import {
  clearBlockedFingerprint,
  computeMergeFingerprint,
  computeRetryCooldownMs,
  MAX_AUTO_RETRIES,
  nowMs,
  PermanentMergeError,
  postMergeJson,
  readBlockedFingerprint,
  TransientMergeError,
  writeBlockedFingerprint,
} from "@/lib/finals/guest-merge";
import { ConfirmDialog } from "./ConfirmDialog";
import { Notice } from "./Shared";
import { importStudy } from "./useStudy";

type ExportRecord = GuestExportRecord;
const maxRecords = 20;
const maxBytes = 512 * 1024;
function sizeOf(records: unknown[]) {
  return new TextEncoder().encode(JSON.stringify({ version: 1, records }))
    .byteLength;
}

export function GuestMerge() {
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const running = useRef(false);
  const needsTransientRetry = useRef(false);
  const transientRetries = useRef(0);
  const nextRetryAt = useRef(0);
  const retryTimer = useRef<number | null>(null);

  const run = useCallback(
    async (force = false) => {
      if (running.current) return;
      running.current = true;
      if (force) {
        if (retryTimer.current !== null) {
          window.clearTimeout(retryTimer.current);
          retryTimer.current = null;
        }
        needsTransientRetry.current = false;
        transientRetries.current = 0;
        nextRetryAt.current = 0;
      }
      setError("");
      setStatus("");
      let currentFingerprint = "";
      let imported = 0;
      let drillsImported = 0;
      let aiImported = 0;
      let aiArtifactsImported = 0;
      let aiDraftsImported = 0;
      let chatsImported = 0;
      let studyImported = 0;
      let tutorThreadsImported = 0;
      let tutorSkillsImported = 0;
      let tutorAnyImported = false;
      let rejected = false;
      let failureMessage = "";
      const errors: string[] = [];
      const transientErrors: string[] = [];
      const addError = (message: string) => {
        if (message && !errors.includes(message)) errors.push(message);
      };
      const addTransientError = (message: string) => {
        if (message && !transientErrors.includes(message))
          transientErrors.push(message);
      };
      try {
        const all = (await exportGuestAttempts()).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
        const drills = (await exportGuestDrillAttempts()).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
        const aiBatches = await exportGuestAIImports();
        const aiDrafts = (await exportGuestAIDrafts()).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
        const tutorChats = (await exportGuestTutorChats()).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
        const studyEntries = (await listGuestStudyEntries()).sort(
          (a, b) => b.item.updatedAt - a.item.updatedAt,
        );
        const hasTutorMarker = hasGuestTutorMarker();
        const aiAttempts = aiBatches.flatMap((batch) => batch.attempts);
        const pendingCount =
          all.length +
          drills.length +
          aiAttempts.length +
          aiBatches.length +
          aiDrafts.length +
          tutorChats.length +
          studyEntries.length;
        setPending(pendingCount);
        const fingerprint = computeMergeFingerprint({
          attempts: all,
          drills,
          aiArtifacts: aiBatches,
          aiAttempts,
          drafts: aiDrafts,
          chats: tutorChats,
          study: studyEntries.map(({ key, item }) => ({
            id: key,
            updatedAt: item.updatedAt,
          })),
          tutorSync: hasTutorMarker,
        });
        currentFingerprint = fingerprint;
        const blocked = readBlockedFingerprint();
        if (
          !force &&
          blocked === fingerprint &&
          (pendingCount || hasTutorMarker)
        ) {
          setError(
            pendingCount
              ? "Some guest records could not be imported. The local copy remains available to export or remove."
              : "Guest Tutor chats could not be synced. Retry import or remove browser guest data.",
          );
          return;
        }

        try {
          const tutorResult = await syncGuestTutor({ force });
          tutorThreadsImported = tutorResult.threads;
          tutorSkillsImported = tutorResult.skills;
          tutorAnyImported = tutorResult.status === "imported";
          if (tutorResult.expiredSession) {
            addError(
              "Your guest Tutor session expired or its cookie is missing, so guest Tutor chats could not be synced.",
            );
          }
        } catch (cause) {
          const message =
            cause instanceof Error
              ? cause.message
              : "Guest Tutor chats could not be synced.";
          if (cause instanceof PermanentMergeError) addError(message);
          else if (cause instanceof TransientMergeError)
            addTransientError(message);
          else addTransientError(message);
        }

        if (studyEntries.length > 0) {
          try {
            const studyResult = await importStudy((removed) => {
              setPending((count) => Math.max(0, count - removed));
            });
            studyImported = studyResult.imported;
            if (studyResult.rejected > 0) {
              addError(
                `${studyResult.rejected} guest study ${studyResult.rejected === 1 ? "item" : "items"} could not be imported. ${studyResult.rejected === 1 ? "Its local copy remains" : "Their local copies remain"} in this browser.`,
              );
            }
            for (const studyError of studyResult.errors) addError(studyError);
            for (const transientError of studyResult.transientErrors)
              addTransientError(transientError);
          } catch (cause) {
            const message =
              cause instanceof Error
                ? cause.message
                : "Guest study items could not be imported.";
            if (cause instanceof PermanentMergeError) addError(message);
            else addTransientError(message);
          }
        }

        const recordFailure = (message: string) => {
          if (!failureMessage) failureMessage = message;
        };

        async function importBatch<
          T extends ExportRecord | GuestDrillExportRecord,
        >(
          route: string,
          batch: T[],
          acknowledge: (records: T[]) => Promise<string[]>,
        ): Promise<number> {
          if (!batch.length) return 0;
          const split = async () => {
            if (batch.length === 1) {
              rejected = true;
              return 0;
            }
            const mid = Math.floor(batch.length / 2);
            return (
              (await importBatch(route, batch.slice(0, mid), acknowledge)) +
              (await importBatch(route, batch.slice(mid), acknowledge))
            );
          };
          if (sizeOf(batch) > maxBytes) return split();
          const res = await postMergeJson<{ acknowledgedIds?: unknown }>(
            route,
            { version: 1, records: batch },
            {
              networkError:
                "Sync interrupted. Remaining progress is safe in this browser.",
              unreadableJson:
                "Sync could not be confirmed. Your local copy was kept.",
              fallbackError:
                "Sync interrupted. Remaining progress is safe in this browser.",
            },
          );
          if (res.kind === "permanent") return split();
          if (res.kind === "transient")
            throw new TransientMergeError(res.message, res.status);
          if (!Array.isArray(res.data?.acknowledgedIds)) {
            throw new TransientMergeError(
              "Sync could not be confirmed. Your local copy was kept.",
            );
          }
          const ids = new Set(res.data.acknowledgedIds);
          const deleted = await acknowledge(
            batch.filter((record) => ids.has(record.id)),
          );
          setPending((count) => Math.max(0, count - deleted.length));
          if (deleted.length < batch.length) rejected = true;
          return deleted.length;
        }

        for (let i = 0; i < all.length; i += maxRecords) {
          imported += await importBatch(
            "/api/guest/import",
            all.slice(i, i + maxRecords),
            acknowledgeUnchangedGuestAttempts,
          );
        }
        const originals = drills.filter((record) => record.kind !== "review");
        for (let i = 0; i < originals.length; i += maxRecords) {
          drillsImported += await importBatch(
            "/api/guest/import-drill",
            originals.slice(i, i + maxRecords),
            acknowledgeUnchangedGuestDrills,
          );
        }
        const attemptIdMap = new Map<string, string>();
        for (const group of aiBatches) {
          const acknowledgedForGroup = new Set<string>();
          let artifactAcknowledged = false;
          const batches = group.attempts.length
            ? Array.from(
                { length: Math.ceil(group.attempts.length / maxRecords) },
                (_, index) =>
                  group.attempts.slice(
                    index * maxRecords,
                    (index + 1) * maxRecords,
                  ),
              )
            : [[]];
          const importAIBatch = async (
            batch: GuestAIImportAttempt[],
          ): Promise<void> => {
            const res = await postMergeJson<{
              acknowledgedIds?: unknown;
              acknowledgedArtifactIds?: unknown;
              attemptIdMap?: unknown;
            }>(
              "/api/guest/import-exam",
              { artifact: group.artifact, attempts: batch },
              {
                networkError:
                  "Generated exam sync was interrupted. Unimported attempts remain in this browser.",
                unreadableJson:
                  "The generated exam import service returned an unreadable response. Those attempts remain in this browser.",
                fallbackError: "Generated exam attempts could not be imported.",
                suffix: "Unimported attempts remain in this browser.",
              },
            );
            if (res.kind === "transient")
              throw new TransientMergeError(res.message, res.status);
            if (res.kind === "permanent") {
              if (batch.length > 1) {
                const mid = Math.floor(batch.length / 2);
                await importAIBatch(batch.slice(0, mid));
                await importAIBatch(batch.slice(mid));
                return;
              }
              rejected = true;
              recordFailure(res.message);
              return;
            }
            const result = res.data;
            const acknowledgedIds =
              result &&
              typeof result === "object" &&
              "acknowledgedIds" in result &&
              Array.isArray(result.acknowledgedIds)
                ? result.acknowledgedIds.filter(
                    (id): id is string => typeof id === "string",
                  )
                : [];
            const acknowledgedArtifactIds =
              result &&
              typeof result === "object" &&
              "acknowledgedArtifactIds" in result &&
              Array.isArray(result.acknowledgedArtifactIds)
                ? result.acknowledgedArtifactIds.filter(
                    (id): id is string => typeof id === "string",
                  )
                : [];
            const acknowledged = new Set(acknowledgedIds);
            const batchIdMap: Record<string, string> = {};
            if (
              result &&
              typeof result === "object" &&
              "attemptIdMap" in result &&
              result.attemptIdMap &&
              typeof result.attemptIdMap === "object" &&
              !Array.isArray(result.attemptIdMap)
            ) {
              for (const [sourceId, targetId] of Object.entries(
                result.attemptIdMap as Record<string, unknown>,
              )) {
                if (
                  acknowledged.has(sourceId) &&
                  typeof targetId === "string" &&
                  targetId
                ) {
                  batchIdMap[sourceId] = targetId;
                  attemptIdMap.set(sourceId, targetId);
                }
              }
            }
            if (Object.keys(batchIdMap).length)
              await remapGuestReviewSources(batchIdMap);
            const acknowledgedRows = batch.filter(({ id }) =>
              acknowledged.has(id),
            );
            const deleted = await acknowledgeGuestAIImports(acknowledgedRows);
            aiImported += deleted.length;
            deleted.forEach((id) => acknowledgedForGroup.add(id));
            artifactAcknowledged ||= acknowledgedArtifactIds.includes(group.id);
            setPending((count) => Math.max(0, count - deleted.length));
            if (deleted.length < batch.length) {
              recordFailure(
                "Some generated attempts changed while syncing. Their local copies remain in this browser.",
              );
            }
          };
          for (const batch of batches) {
            await importAIBatch(batch);
          }
          const noAttempts = group.attempts.length === 0;
          const attemptsRemoved = group.attempts.every(({ id }) =>
            acknowledgedForGroup.has(id),
          );
          if (artifactAcknowledged && (noAttempts || attemptsRemoved)) {
            if (await acknowledgeGuestAIArtifact(group.id, group.artifact)) {
              aiArtifactsImported++;
              setPending((count) => Math.max(0, count - 1));
            } else
              recordFailure(
                "A generated exam attempt was added while syncing. Retry import to sync it.",
              );
          } else if (!artifactAcknowledged)
            recordFailure(
              "Some saved AI exams could not be synced yet. They remain in this browser.",
            );
          else if (!attemptsRemoved)
            recordFailure(
              "A generated attempt changed while syncing. Its local copy remains in this browser for retry.",
            );
        }

        let expiredDraftsSkipped = 0;
        for (const draft of aiDrafts) {
          const res = await postMergeJson<{ acknowledgedIds?: unknown }>(
            "/api/guest/import-draft",
            { course: draft.course, continuation: draft.continuation },
            {
              networkError:
                "Guest AI draft sync was interrupted. The local draft remains in this browser.",
              unreadableJson:
                "The guest draft import service returned an unreadable response. The draft remains in this browser.",
              fallbackError: "Guest AI drafts could not be imported.",
              suffix: "The local draft remains in this browser.",
            },
          );
          if (res.kind === "transient")
            throw new TransientMergeError(res.message, res.status);
          if (res.kind === "permanent") {
            if (res.status === 403) {
              expiredDraftsSkipped++;
              setPending((count) => Math.max(0, count - 1));
              continue;
            }
            rejected = true;
            recordFailure(res.message);
            continue;
          }
          const result = res.data;
          const acknowledgedIds =
            result &&
            typeof result === "object" &&
            "acknowledgedIds" in result &&
            Array.isArray(result.acknowledgedIds)
              ? result.acknowledgedIds.filter(
                  (id): id is string => typeof id === "string",
                )
              : [];
          if (!acknowledgedIds.includes(draft.id)) {
            rejected = true;
            recordFailure(
              "A guest AI draft could not be synced yet. Its local copy remains in this browser.",
            );
            continue;
          }
          const deleted = await acknowledgeUnchangedGuestAIDrafts([draft]);
          aiDraftsImported += deleted.length;
          setPending((count) => Math.max(0, count - deleted.length));
          if (!deleted.length)
            recordFailure(
              "A guest AI draft changed during import. Its local copy remains in this browser.",
            );
        }

        const importChatBatch = async (
          items: GuestTutorChat[],
        ): Promise<void> => {
          if (!items.length) return;
          const res = await postMergeJson<{ acknowledgedChatIds?: unknown }>(
            "/api/guest/import",
            { version: 1, chats: items },
            {
              networkError:
                "Tutor conversation sync was interrupted. Conversations remain in this browser.",
              unreadableJson:
                "The tutor conversation import service returned an unreadable response. Conversations remain in this browser.",
              fallbackError: "Tutor conversations could not be imported.",
              suffix: "Unimported conversations remain in this browser.",
            },
          );
          if (res.kind === "transient")
            throw new TransientMergeError(res.message, res.status);
          if (res.kind === "permanent") {
            if (items.length > 1) {
              const mid = Math.floor(items.length / 2);
              await importChatBatch(items.slice(0, mid));
              await importChatBatch(items.slice(mid));
              return;
            }
            rejected = true;
            recordFailure(res.message);
            return;
          }
          const result = res.data;
          const acknowledgedIds =
            result &&
            typeof result === "object" &&
            "acknowledgedChatIds" in result &&
            Array.isArray(result.acknowledgedChatIds)
              ? result.acknowledgedChatIds.filter(
                  (id): id is string => typeof id === "string",
                )
              : [];
          const acknowledgedRows = items.filter(({ id }) =>
            acknowledgedIds.includes(id),
          );
          const deleted = await acknowledgeGuestTutorChats(acknowledgedRows);
          chatsImported += deleted.length;
          setPending((count) => Math.max(0, count - deleted.length));
          if (deleted.length < items.length) {
            recordFailure(
              "Some tutor conversations changed while syncing. Their local copies remain in this browser.",
            );
          }
        };

        for (let offset = 0; offset < tutorChats.length;) {
          const batch: GuestTutorChat[] = [];
          while (offset < tutorChats.length && batch.length < maxRecords) {
            const candidate = [...batch, tutorChats[offset]];
            if (sizeOf(candidate) > maxBytes) {
              if (!batch.length) {
                rejected = true;
                recordFailure(
                  "One saved tutor conversation is too large to import. It remains stored in this browser.",
                );
                offset++;
              }
              break;
            }
            batch.push(tutorChats[offset++]);
          }
          if (batch.length) await importChatBatch(batch);
        }

        // A retry may reference a previous retry or AI attempt. Resolve dependencies before children.
        const retries = new Map(
          drills
            .filter((record) => record.kind === "review")
            .map((row) => {
              const remapped = row.reviewSources?.some((id) =>
                attemptIdMap.has(id),
              )
                ? {
                    ...row,
                    reviewSources: row.reviewSources.map(
                      (id) => attemptIdMap.get(id) ?? id,
                    ),
                  }
                : row;
              return [remapped.id, remapped] as const;
            }),
        );
        while (retries.size) {
          const next = [...retries.values()].find(
            (row) => !row.reviewSources?.some((id) => retries.has(id)),
          );
          if (!next) {
            rejected = true;
            break;
          }
          retries.delete(next.id);
          drillsImported += await importBatch(
            "/api/guest/import-drill",
            [next],
            acknowledgeUnchangedGuestDrills,
          );
        }

        const totalImported = imported + drillsImported + aiImported;
        const anyImported = Boolean(
          totalImported ||
          chatsImported ||
          aiArtifactsImported ||
          aiDraftsImported ||
          studyImported ||
          tutorAnyImported,
        );
        const unsupportedCount = await countUnimportableGuestAttempts();
        const unsupportedAIRecords =
          (await countUnimportableGuestAIRecords()) + expiredDraftsSkipped;
        if (anyImported) {
          const importedParts = [
            ...(totalImported
              ? [
                  `${totalImported} guest ${totalImported === 1 ? "attempt was" : "attempts were"}`,
                ]
              : []),
            ...(studyImported
              ? [
                  `${studyImported} study ${studyImported === 1 ? "item was" : "items were"}`,
                ]
              : []),
            ...(aiDraftsImported
              ? [
                  `${aiDraftsImported} AI ${aiDraftsImported === 1 ? "draft was" : "drafts were"}`,
                ]
              : []),
            ...(chatsImported
              ? [
                  `${chatsImported} tutor ${chatsImported === 1 ? "conversation was" : "conversations were"}`,
                ]
              : []),
            ...(tutorThreadsImported
              ? [
                  `${tutorThreadsImported} guest Tutor ${tutorThreadsImported === 1 ? "thread was" : "threads were"}`,
                ]
              : []),
            ...(!tutorThreadsImported && tutorSkillsImported
              ? [
                  `${tutorSkillsImported} guest Tutor ${tutorSkillsImported === 1 ? "skill was" : "skills were"}`,
                ]
              : []),
            ...(!tutorThreadsImported &&
            !tutorSkillsImported &&
            tutorAnyImported
              ? ["guest Tutor data was"]
              : []),
            ...(!totalImported &&
            !studyImported &&
            !aiDraftsImported &&
            aiArtifactsImported
              ? [
                  `${aiArtifactsImported} generated exam ${aiArtifactsImported === 1 ? "was" : "were"}`,
                ]
              : []),
          ];
          setStatus(
            importedParts.join(" and ") +
              " imported into your account." +
              (unsupportedCount
                ? ` ${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.`
                : ""),
          );
        }
        if (unsupportedAIRecords)
          setStatus(
            (current) =>
              current +
              (current ? " " : "") +
              `${unsupportedAIRecords} unfinished AI ${unsupportedAIRecords === 1 ? "build remains" : "builds remain"} in this browser because its session expired.`,
          );
        else if (!anyImported && unsupportedCount)
          setStatus(
            `${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.`,
          );

        if (rejected || failureMessage || errors.length > 0) {
          needsTransientRetry.current = false;
          transientRetries.current = 0;
          nextRetryAt.current = 0;
          const permanentMessage =
            [failureMessage, ...errors].filter(Boolean).join(" ") ||
            "Some records could not be verified. Their local copies are safe. Retry sync or export a backup.";
          const combinedMessage = [
            permanentMessage,
            ...transientErrors.filter(
              (item) => !permanentMessage.includes(item),
            ),
          ].join(" ");
          setError(combinedMessage);
          writeBlockedFingerprint(currentFingerprint);
        } else if (transientErrors.length > 0) {
          throw new TransientMergeError(transientErrors.join(" "));
        } else {
          clearBlockedFingerprint();
          needsTransientRetry.current = false;
          transientRetries.current = 0;
          nextRetryAt.current = 0;
        }
        if (anyImported) router.refresh();
      } catch (cause) {
        needsTransientRetry.current = true;
        nextRetryAt.current =
          nowMs() + computeRetryCooldownMs(transientRetries.current);
        const message =
          cause instanceof Error
            ? cause.message
            : "Guest attempts could not be imported. They remain in this browser.";
        const unfinished = await countUnimportableGuestAIRecords().catch(
          () => 0,
        );
        const permanentParts = [failureMessage, ...errors].filter(Boolean);
        const combined = [
          message,
          ...transientErrors.filter((item) => !message.includes(item)),
          ...permanentParts.filter((item) => !message.includes(item)),
        ].join(" ");
        setError(
          combined +
            (unfinished
              ? ` ${unfinished} unfinished AI ${unfinished === 1 ? "build remains" : "builds remain"} locally. Retry the import while its session is still active.`
              : ""),
        );
        if (rejected || permanentParts.length > 0)
          writeBlockedFingerprint(currentFingerprint);
        else clearBlockedFingerprint();
        if (
          imported + drillsImported + aiImported ||
          chatsImported ||
          aiArtifactsImported ||
          aiDraftsImported ||
          studyImported ||
          tutorAnyImported
        ) {
          router.refresh();
        }
      } finally {
        running.current = false;
      }
    },
    [router],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => void run(), 0);
    const handleOnline = () => {
      if (!needsTransientRetry.current || running.current) return;
      if (transientRetries.current >= MAX_AUTO_RETRIES) return;
      const remaining = Math.max(0, nextRetryAt.current - nowMs());
      if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);
      retryTimer.current = window.setTimeout(() => {
        retryTimer.current = null;
        if (!needsTransientRetry.current || running.current) return;
        if (transientRetries.current >= MAX_AUTO_RETRIES) return;
        transientRetries.current += 1;
        void run(false);
      }, remaining);
    };
    window.addEventListener("online", handleOnline);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", handleOnline);
      if (retryTimer.current !== null) {
        window.clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
    };
  }, [run]);

  async function download() {
    const backup = await exportGuestBrowserData();
    const blob = new Blob([JSON.stringify(backup, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download =
      "p2-finals-guest-backup-" +
      new Date().toISOString().slice(0, 10) +
      ".json";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  async function clear() {
    await clearGuestBrowserData();
    clearGuestTutorMarker();
    clearBlockedFingerprint();
    if (retryTimer.current !== null) {
      window.clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    needsTransientRetry.current = false;
    transientRetries.current = 0;
    nextRetryAt.current = 0;
    setPending(0);
    setError("");
    setStatus("Guest study data was removed from this browser.");
  }

  if (!pending && !status && !error) return null;
  return (
    <>
      <section className="import-status" aria-live="polite">
        {error ? (
          <div className="import-error-banner">
            <div className="import-error-header">
              <Notice error>{error}</Notice>
              <button
                className="button secondary small"
                type="button"
                onClick={() => void run(true)}
              >
                Retry import
              </button>
            </div>
            {status && (
              <p role="status" className="import-partial-status">
                {status}
              </p>
            )}
            <details>
              <summary>
                Some progress is still on this device.{" "}
                <strong>Manage sync</strong>
              </summary>
              <div className="button-row" style={{ marginTop: ".75rem" }}>
                <button
                  className="button secondary small"
                  type="button"
                  onClick={() => void download()}
                >
                  Export backup
                </button>
                <button
                  className="text-link"
                  type="button"
                  onClick={() => setConfirmClear(true)}
                >
                  Remove browser guest data
                </button>
              </div>
            </details>
          </div>
        ) : status ? (
          <p role="status">{status}</p>
        ) : (
          <p role="status">
            Syncing {pending} guest {pending === 1 ? "record" : "records"} to
            your account…
          </p>
        )}
      </section>
      <ConfirmDialog
        open={confirmClear}
        title="Remove browser guest data?"
        message="Remove all guest study data stored in this browser? Your signed-in account data is not affected."
        confirmLabel="Remove guest data"
        onClose={() => setConfirmClear(false)}
        onConfirm={clear}
      />
    </>
  );
}
