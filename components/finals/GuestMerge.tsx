"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearGuestTutorMarker,
  hasGuestTutorMarker,
  registerGuestTutorSyncHost,
  syncGuestTutor,
} from "@/components/chat/tutorSync";
import { useRouter } from "next/navigation";
import type { AcknowledgeBatchResult, GuestAIImportAttempt, GuestExportRecord, GuestTutorChat } from "@/lib/finals/guest-store";
import type { GuestDrillExportRecord } from "@/lib/finals/guest-drill-contract";
import {
  clearBlockedFingerprint,
  computeMergeFingerprint,
  createGuestMergeRetryScheduler,
  dispatchGuestMergeComplete,
  extractTutorChatAttemptIds,
  type GuestMergeCategory,
  type GuestMergeRetryScheduler,
  markLocalGuestDataEmpty,
  type MergeErrorKind,
  mightHaveLocalGuestData,
  PermanentMergeError,
  postMergeJson,
  readBlockedFingerprint,
  remapGuestTutorChat,
  resolveGuestMergeBannerState,
  TransientMergeError,
  writeBlockedFingerprint,
} from "@/lib/finals/guest-merge";
import { ConfirmDialog } from "./ConfirmDialog";
import { importStudy } from "./useStudy";

type ExportRecord = GuestExportRecord;
const maxRecords = 20;
export const maxReviewSourcesPerWave = 15;
const maxBytes = 512 * 1024;
function sizeOf(records: unknown[]) { return new TextEncoder().encode(JSON.stringify({ version: 1, records })).byteLength; }

export function planRetryDrillWaves<T extends { id: string; course?: string; reviewSources?: string[] }>(
  records: T[],
  maxBatchSize = maxRecords,
  maxUniqueSources = maxReviewSourcesPerWave,
): { waves: T[][]; hasCycle: boolean } {
  if (!Number.isFinite(maxBatchSize) || maxBatchSize < 1) {
    throw new RangeError("maxBatchSize must be a positive number");
  }
  if (!Number.isFinite(maxUniqueSources) || maxUniqueSources < 1) {
    throw new RangeError("maxUniqueSources must be a positive number");
  }
  const remaining = new Map(records.map((row) => [row.id, row] as const));
  const waves: T[][] = [];
  let hasCycle = false;
  while (remaining.size) {
    const ready = [...remaining.values()].filter((row) => !row.reviewSources?.some((id) => remaining.has(id)));
    if (!ready.length) {
      hasCycle = true;
      break;
    }
    for (const row of ready) remaining.delete(row.id);
    let wave: T[] = [];
    let waveSources = new Set<string>();
    for (const row of ready) {
      const rowSources = new Set(
        (row.reviewSources ?? []).map((sourceId) => `${row.course ?? ""}\0${sourceId}`),
      );
      let combinedUniqueCount = waveSources.size;
      for (const key of rowSources) {
        if (!waveSources.has(key)) combinedUniqueCount += 1;
      }
      if (wave.length > 0 && (wave.length >= maxBatchSize || combinedUniqueCount > maxUniqueSources)) {
        waves.push(wave);
        wave = [];
        waveSources = new Set<string>();
      }
      wave.push(row);
      for (const key of rowSources) waveSources.add(key);
    }
    if (wave.length > 0) waves.push(wave);
  }
  return { waves, hasCycle };
}

export type ImportRecordsBatchOptions<T extends { id: string }> = {
  route: string;
  batch: T[];
  acknowledge: (records: T[]) => Promise<string[] | AcknowledgeBatchResult>;
  mapRecord?: (record: T) => T;
  onBeforeAcknowledge?: (data: { attemptIdMap?: unknown }, acknowledgedIds: ReadonlySet<string>) => Promise<void> | void;
  onAcknowledged?: (acknowledgedRecords: T[], deletedIds: string[], alreadyRemovedIds: string[]) => void;
  onModified?: (modifiedIds: string[]) => void;
  onRejected?: (reason?: string) => void;
  post?: typeof postMergeJson;
  maxPayloadBytes?: number;
};

export async function importRecordsBatch<T extends { id: string }>({
  route,
  batch,
  acknowledge,
  mapRecord,
  onBeforeAcknowledge,
  onAcknowledged,
  onModified,
  onRejected,
  post = postMergeJson,
  maxPayloadBytes = maxBytes,
}: ImportRecordsBatchOptions<T>): Promise<number> {
  if (!batch.length) return 0;
  const split = async (reason?: string) => {
    if (batch.length === 1) {
      onRejected?.(reason);
      return 0;
    }
    const mid = Math.floor(batch.length / 2);
    return (
      await importRecordsBatch({ route, batch: batch.slice(0, mid), acknowledge, mapRecord, onBeforeAcknowledge, onAcknowledged, onModified, onRejected, post, maxPayloadBytes }) +
      await importRecordsBatch({ route, batch: batch.slice(mid), acknowledge, mapRecord, onBeforeAcknowledge, onAcknowledged, onModified, onRejected, post, maxPayloadBytes })
    );
  };
  const payloadBatch = mapRecord ? batch.map(mapRecord) : batch;
  if (sizeOf(payloadBatch) > maxPayloadBytes) {
    return split("A guest record is too large to import. Its local copy remains safe in this browser.");
  }
  const res = await post<{ acknowledgedIds?: unknown; attemptIdMap?: unknown }>(route, { version: 1, records: payloadBatch }, {
    networkError: "Connection dropped while syncing guest progress. Your local copy is safe and will retry automatically when you reconnect.",
    unreadableJson: "Sync could not be confirmed. Your local copy is safe and will retry automatically.",
    fallbackError: "Sync interrupted. Your local copy is safe and will retry automatically when you reconnect.",
  });
  if (res.kind === "permanent") return split(res.message);
  if (res.kind === "transient") {
    if (res.status === 500 && batch.length > 1) return split();
    throw new TransientMergeError(res.message, res.status, res.retryAfterMs);
  }
  if (!Array.isArray(res.data?.acknowledgedIds)) {
    throw new TransientMergeError("Sync could not be confirmed. Your local copy was kept.");
  }
  const ids = new Set(res.data.acknowledgedIds.filter((id): id is string => typeof id === "string"));
  await onBeforeAcknowledge?.({ attemptIdMap: res.data.attemptIdMap }, ids);
  const acknowledgedRecords = batch.filter((record) => ids.has(record.id));
  const ackResult = await acknowledge(acknowledgedRecords);
  const deleted = Array.isArray(ackResult) ? ackResult : ackResult.deleted;
  const alreadyRemoved = Array.isArray(ackResult) ? [] : ackResult.alreadyRemoved;
  const modified = Array.isArray(ackResult) ? [] : ackResult.modified;
  onAcknowledged?.(acknowledgedRecords, deleted, alreadyRemoved);
  if (modified.length > 0) onModified?.(modified);
  if (acknowledgedRecords.length < batch.length) {
    onRejected?.();
  } else if (Array.isArray(ackResult) && deleted.length < acknowledgedRecords.length) {
    onRejected?.();
  }
  return deleted.length;
}

async function resolveActiveSessionUserId(): Promise<{ signedIn: boolean; userId: string | null }> {
  try {
    const response = await fetch("/api/session", { cache: "no-store" });
    if (!response.ok) return { signedIn: true, userId: null };
    const payload = await response.json() as { signedIn?: unknown; userId?: unknown };
    if (payload && typeof payload === "object" && payload.signedIn === false) {
      return { signedIn: false, userId: null };
    }
    const userId = payload && typeof payload === "object" && typeof payload.userId === "string" && payload.userId
      ? payload.userId
      : null;
    return { signedIn: true, userId };
  } catch {
    return { signedIn: true, userId: null };
  }
}

export function GuestMerge({ userId }: { userId?: string }) {
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [errorKind, setErrorKind] = useState<MergeErrorKind | null>(null);
  const [pending, setPending] = useState(0);
  const [unimportableCount, setUnimportableCount] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const running = useRef(false);
  const retryScheduler = useRef<GuestMergeRetryScheduler | null>(null);

  const run = useCallback(async (force = false) => {
    if (running.current) return;
    running.current = true;
    setSyncing(true);
    if (force) {
      retryScheduler.current?.reset();
    }
    setError("");
    setErrorKind(null);
    setStatus("");
    setUnimportableCount(0);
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
    let modifiedNotice = "";
    let transientRetryAfterMs: number | undefined;
    const errors: string[] = [];
    const transientErrors: string[] = [];
    const importedCourses = new Set<string>();
    const importedCategories = new Set<GuestMergeCategory>();
    const notifyImported = () => {
      dispatchGuestMergeComplete({
        ...(importedCourses.size > 0 ? { courses: [...importedCourses] } : {}),
        categories: [...importedCategories],
      });
      router.refresh();
    };
    const addError = (message: string) => {
      if (message && !errors.includes(message)) errors.push(message);
    };
    const addTransientError = (message: string, retryAfterMs?: number) => {
      if (message && !transientErrors.includes(message)) transientErrors.push(message);
      if (retryAfterMs !== undefined) {
        transientRetryAfterMs = transientRetryAfterMs === undefined
          ? retryAfterMs
          : Math.max(transientRetryAfterMs, retryAfterMs);
      }
    };
    const recordModifiedNotice = (message: string) => {
      if (!modifiedNotice) modifiedNotice = message;
    };
    const loadedGuestStore: { current: typeof import("@/lib/finals/guest-store") | null } = { current: null };
    try {
      const initialTutorMarker = hasGuestTutorMarker();
      const initialShouldCheck = force || await mightHaveLocalGuestData({ hasTutorMarker: initialTutorMarker, userId });
      if (!initialShouldCheck) {
        try {
          const tutorResult = await syncGuestTutor({ force, userId });
          tutorThreadsImported = tutorResult.threads;
          tutorSkillsImported = tutorResult.skills;
          tutorAnyImported = tutorResult.status === "imported";
          if (tutorResult.expiredSession) {
            addError("Your guest Tutor session expired or its cookie is missing, so guest Tutor chats could not be synced.");
          }
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Guest Tutor chats could not be synced.";
          if (cause instanceof PermanentMergeError) addError(message);
          else if (cause instanceof TransientMergeError) addTransientError(message, cause.retryAfterMs);
          else addTransientError(message);
        }
        if (tutorAnyImported) {
          const importedParts = [
            ...(tutorThreadsImported ? [`${tutorThreadsImported} guest Tutor ${tutorThreadsImported === 1 ? "thread was" : "threads were"}`] : []),
            ...(!tutorThreadsImported && tutorSkillsImported ? [`${tutorSkillsImported} guest Tutor ${tutorSkillsImported === 1 ? "skill was" : "skills were"}`] : []),
            ...(!tutorThreadsImported && !tutorSkillsImported ? ["guest Tutor data was"] : []),
          ];
          setStatus(importedParts.join(" and ") + " imported into your account.");
        }
        if (transientErrors.length > 0) {
          throw new TransientMergeError(transientErrors.join(" "), undefined, transientRetryAfterMs);
        } else if (errors.length > 0) {
          retryScheduler.current?.reset();
          setErrorKind("permanent");
          setError(errors.join(" "));
        } else {
          retryScheduler.current?.reset();
        }
        if (tutorAnyImported) router.refresh();
        return;
      }

      const {
        clearAccountAttemptIdMap,
        readAccountAttemptIdMap,
        withGuestMergeLock,
        writeAccountAttemptIdMap,
      } = await import("@/lib/finals/guest-merge-runtime");
      const lockResult = await withGuestMergeLock(async () => {
        const hasTutorMarker = hasGuestTutorMarker();
        const shouldCheckGuestStore = force || await mightHaveLocalGuestData({ hasTutorMarker, userId });
        if (!shouldCheckGuestStore) {
          clearBlockedFingerprint(undefined, userId);
          retryScheduler.current?.reset();
          return;
        }

        const guestStore = await import("@/lib/finals/guest-store");
        loadedGuestStore.current = guestStore;
        const {
          acknowledgeGuestAIArtifactDetailed,
          acknowledgeGuestAIImportsDetailed,
          acknowledgeGuestTutorChatsDetailed,
          acknowledgeUnchangedGuestAIDraftsDetailed,
          acknowledgeUnchangedGuestAttemptsDetailed,
          acknowledgeUnchangedGuestDrillsDetailed,
          exportGuestMergeSnapshot,
        } = guestStore;
        const {
          attempts: all,
          drills,
          aiBatches,
          aiDrafts,
          tutorChats,
          studyEntries,
          unimportableAttempts,
          unimportableAIRecords,
        } = await exportGuestMergeSnapshot();
        const aiAttempts = aiBatches.flatMap((batch) => batch.attempts);
        const pendingCount = all.length + drills.length + aiAttempts.length + aiBatches.length + aiDrafts.length + tutorChats.length + studyEntries.length + (hasTutorMarker ? 1 : 0);
        const initialUnimportableCount = unimportableAttempts + unimportableAIRecords;
        if (pendingCount === 0 && initialUnimportableCount === 0) {
          markLocalGuestDataEmpty();
          clearAccountAttemptIdMap();
        }
        setPending(pendingCount);
        setUnimportableCount(initialUnimportableCount);
        if (pendingCount === 0) {
          clearBlockedFingerprint(undefined, userId);
          retryScheduler.current?.reset();
          if (unimportableAIRecords) {
            setStatus(`${unimportableAIRecords} unfinished AI ${unimportableAIRecords === 1 ? "build remains" : "builds remain"} in this browser because its session expired.`);
          } else if (unimportableAttempts) {
            setStatus(`${unimportableAttempts} local-only guest ${unimportableAttempts === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.`);
          }
          return;
        }
        const fingerprint = computeMergeFingerprint({
          attempts: all,
          drills,
          aiArtifacts: aiBatches,
          aiAttempts,
          drafts: aiDrafts,
          chats: tutorChats,
          study: studyEntries.map(({ key, item }) => ({ id: key, updatedAt: item.updatedAt })),
          tutorSync: hasTutorMarker,
        });
        currentFingerprint = fingerprint;
        const blocked = readBlockedFingerprint(undefined, undefined, userId);
        if (!force && blocked === fingerprint && pendingCount) {
          setErrorKind("permanent");
          setError(pendingCount > 1 || !hasTutorMarker
            ? "Some guest records could not be imported. Their local copies remain safe in this browser to export or remove."
            : "Guest Tutor chats could not be synced. Retry import or remove browser guest data.");
          return;
        }

        const session = userId ? { signedIn: true, userId } : await resolveActiveSessionUserId();
        if (!session.signedIn) {
          setPending(0);
          return;
        }
        const activeUserId = session.userId;

        try {
          const tutorResult = await syncGuestTutor({ force, userId: activeUserId ?? userId });
          tutorThreadsImported = tutorResult.threads;
          tutorSkillsImported = tutorResult.skills;
          tutorAnyImported = tutorResult.status === "imported";
          if (tutorResult.expiredSession) {
            addError("Your guest Tutor session expired or its cookie is missing, so guest Tutor chats could not be synced.");
          } else if (hasTutorMarker) {
            setPending((count) => Math.max(0, count - 1));
          }
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Guest Tutor chats could not be synced.";
          if (cause instanceof PermanentMergeError) addError(message);
          else if (cause instanceof TransientMergeError) addTransientError(message, cause.retryAfterMs);
          else addTransientError(message);
        }

        const recordFailure = (message: string) => {
          if (!failureMessage) failureMessage = message;
        };

        const attemptIdMap = readAccountAttemptIdMap(activeUserId);
        const pendingAttemptIds = new Set<string>([
          ...all.map(({ id }) => id),
          ...drills.map(({ id }) => id),
          ...aiAttempts.map(({ id }) => id),
        ]);

        const recordAttemptIdMap = async (rawMap: unknown, acknowledged: ReadonlySet<string>) => {
          if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return;
          const batchIdMap: Record<string, string> = {};
          for (const [sourceId, targetId] of Object.entries(rawMap as Record<string, unknown>)) {
            if (acknowledged.has(sourceId) && typeof targetId === "string" && targetId) {
              batchIdMap[sourceId] = targetId;
              attemptIdMap.set(sourceId, targetId);
            }
          }
          if (activeUserId && Object.keys(batchIdMap).length) {
            writeAccountAttemptIdMap(activeUserId, batchIdMap);
          }
        };

        async function importBatch<T extends ExportRecord | GuestDrillExportRecord>(
          route: string,
          batch: T[],
          acknowledge: (records: T[]) => Promise<AcknowledgeBatchResult>,
          mapRecord?: (record: T) => T,
        ): Promise<number> {
          return importRecordsBatch({
            route,
            batch,
            acknowledge,
            mapRecord,
            onBeforeAcknowledge: async ({ attemptIdMap: rawMap }, ids) => {
              await recordAttemptIdMap(rawMap, ids);
            },
            onAcknowledged: (acknowledgedRecords, deleted, alreadyRemoved) => {
              if (deleted.length > 0) {
                const deletedIds = new Set(deleted);
                importedCategories.add("attempts");
                for (const record of acknowledgedRecords) {
                  if (deletedIds.has(record.id)) importedCourses.add(record.course);
                }
              }
              setPending((count) => Math.max(0, count - deleted.length - alreadyRemoved.length));
            },
            onModified: () => {
              recordModifiedNotice("Some guest records changed while syncing. Their local copies remain in this browser.");
            },
            onRejected: (reason) => {
              rejected = true;
              if (reason) recordFailure(reason);
            },
          });
        }

        for (let i = 0; i < all.length; i += maxRecords) {
          imported += await importBatch("/api/guest/import", all.slice(i, i + maxRecords), acknowledgeUnchangedGuestAttemptsDetailed);
        }
        const originals = drills.filter(record => record.kind !== "review");
        for (let i = 0; i < originals.length; i += maxRecords) {
          drillsImported += await importBatch("/api/guest/import-drill", originals.slice(i, i + maxRecords), acknowledgeUnchangedGuestDrillsDetailed);
        }
        for (const group of aiBatches) {
          const acknowledgedForGroup = new Set<string>();
          let artifactAcknowledged = false;
          const batches = group.attempts.length
            ? Array.from({ length: Math.ceil(group.attempts.length / maxRecords) }, (_, index) => group.attempts.slice(index * maxRecords, (index + 1) * maxRecords))
            : [[]];
          const importAIBatch = async (batch: GuestAIImportAttempt[]): Promise<void> => {
            const res = await postMergeJson<{ acknowledgedIds?: unknown; acknowledgedArtifactIds?: unknown; attemptIdMap?: unknown }>(
              "/api/guest/import-exam",
              { artifact: group.artifact, title: group.title, attempts: batch },
              {
                networkError: "Generated exam sync was interrupted. Unimported attempts remain in this browser.",
                unreadableJson: "The generated exam import service returned an unreadable response. Those attempts remain in this browser.",
                fallbackError: "Generated exam attempts could not be imported.",
                suffix: "Unimported attempts remain in this browser.",
              },
            );
            if (res.kind === "transient") throw new TransientMergeError(res.message, res.status, res.retryAfterMs);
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
            const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
              ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
            const acknowledgedArtifactIds = result && typeof result === "object" && "acknowledgedArtifactIds" in result && Array.isArray(result.acknowledgedArtifactIds)
              ? result.acknowledgedArtifactIds.filter((id): id is string => typeof id === "string") : [];
            const acknowledged = new Set(acknowledgedIds);
            await recordAttemptIdMap(result && typeof result === "object" && "attemptIdMap" in result ? result.attemptIdMap : undefined, acknowledged);
            const acknowledgedRows = batch.filter(({ id }) => acknowledged.has(id));
            const ackResult = await acknowledgeGuestAIImportsDetailed(acknowledgedRows);
            aiImported += ackResult.deleted.length;
            if (ackResult.deleted.length > 0) {
              importedCategories.add("attempts");
              importedCategories.add("ai");
              importedCourses.add(group.course);
            }
            ackResult.deleted.forEach((id) => acknowledgedForGroup.add(id));
            ackResult.alreadyRemoved.forEach((id) => acknowledgedForGroup.add(id));
            artifactAcknowledged ||= acknowledgedArtifactIds.includes(group.id);
            setPending((count) => Math.max(0, count - ackResult.deleted.length - ackResult.alreadyRemoved.length));
            if (acknowledgedRows.length < batch.length) {
              rejected = true;
              recordFailure("Some generated attempts could not be confirmed. Their local copies remain in this browser.");
            } else if (ackResult.modified.length > 0) {
              recordModifiedNotice("Some generated attempts changed while syncing. Their local copies remain in this browser.");
            }
          };
          for (const batch of batches) {
            await importAIBatch(batch);
          }
          const noAttempts = group.attempts.length === 0;
          const attemptsRemoved = group.attempts.every(({ id }) => acknowledgedForGroup.has(id));
          if (artifactAcknowledged && (noAttempts || attemptsRemoved)) {
            const artifactOutcome = await acknowledgeGuestAIArtifactDetailed(group.id, group.artifact);
            if (artifactOutcome === "deleted") {
              aiArtifactsImported++;
              importedCategories.add("ai");
              importedCourses.add(group.course);
              setPending((count) => Math.max(0, count - 1));
            } else if (artifactOutcome === "already_removed") {
              setPending((count) => Math.max(0, count - 1));
            } else {
              recordModifiedNotice("A generated exam attempt was added while syncing. Retry import to sync it.");
            }
          } else if (!artifactAcknowledged) {
            recordFailure("Some saved AI exams could not be synced yet. They remain in this browser.");
          } else if (!attemptsRemoved) {
            recordModifiedNotice("A generated attempt changed while syncing. Its local copy remains in this browser for retry.");
          }
        }

        // A retry may reference a previous retry, premade, drill, or AI attempt. Resolve dependencies before children.
        const retryDrills = drills.filter(record => record.kind === "review");
        const { waves: retryWaves, hasCycle } = planRetryDrillWaves(retryDrills, maxRecords, maxReviewSourcesPerWave);
        const remapReviewDrill = (row: GuestDrillExportRecord): GuestDrillExportRecord =>
          row.reviewSources?.some((id) => attemptIdMap.has(id))
            ? { ...row, reviewSources: row.reviewSources.map((id) => attemptIdMap.get(id) ?? id) }
            : row;
        for (const wave of retryWaves) {
          drillsImported += await importBatch(
            "/api/guest/import-drill",
            wave,
            acknowledgeUnchangedGuestDrillsDetailed,
            remapReviewDrill,
          );
        }
        if (hasCycle) rejected = true;

        let expiredDraftsSkipped = 0;
        for (const draft of aiDrafts) {
          const res = await postMergeJson<{ acknowledgedIds?: unknown }>(
            "/api/guest/import-draft",
            { course: draft.course, continuation: draft.continuation, title: draft.title },
            {
              networkError: "Guest AI draft sync was interrupted. The local draft remains in this browser.",
              unreadableJson: "The guest draft import service returned an unreadable response. The draft remains in this browser.",
              fallbackError: "Guest AI drafts could not be imported.",
              suffix: "The local draft remains in this browser.",
            },
          );
          if (res.kind === "transient") throw new TransientMergeError(res.message, res.status, res.retryAfterMs);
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
          const acknowledgedIds = result && typeof result === "object" && "acknowledgedIds" in result && Array.isArray(result.acknowledgedIds)
            ? result.acknowledgedIds.filter((id): id is string => typeof id === "string") : [];
          if (!acknowledgedIds.includes(draft.id)) {
            rejected = true;
            recordFailure("A guest AI draft could not be synced yet. Its local copy remains in this browser.");
            continue;
          }
          const ackResult = await acknowledgeUnchangedGuestAIDraftsDetailed([draft]);
          aiDraftsImported += ackResult.deleted.length;
          if (ackResult.deleted.length > 0) {
            importedCategories.add("ai");
            importedCourses.add(draft.course);
          }
          setPending((count) => Math.max(0, count - ackResult.deleted.length - ackResult.alreadyRemoved.length));
          if (ackResult.modified.length > 0) {
            recordModifiedNotice("A guest AI draft changed during import. Its local copy remains in this browser.");
          }
        }

        const failedAttemptIds = new Set<string>(
          [...pendingAttemptIds].filter((id) => !attemptIdMap.has(id)),
        );

        if (studyEntries.length > 0) {
          try {
            const studyResult = await importStudy(
              (removed) => {
                setPending((count) => Math.max(0, count - removed));
              },
              { attemptIdMap, deferAttemptIds: failedAttemptIds },
            );
            studyImported = studyResult.imported;
            if (studyResult.imported > 0) {
              importedCategories.add("study");
              for (const courseId of studyResult.courses) importedCourses.add(courseId);
            }
            if (studyResult.rejected > 0) {
              addError(
                `${studyResult.rejected} guest study ${studyResult.rejected === 1 ? "item" : "items"} could not be imported. ${studyResult.rejected === 1 ? "Its local copy remains" : "Their local copies remain"} in this browser.`,
              );
            }
            if (studyResult.deferred > 0) rejected = true;
            for (const studyError of studyResult.errors) addError(studyError);
            for (const transientError of studyResult.transientErrors) addTransientError(transientError);
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : "Guest study items could not be imported.";
            if (cause instanceof PermanentMergeError) addError(message);
            else addTransientError(message);
          }
        }

        type ChatImportEntry = { raw: GuestTutorChat; payload: GuestTutorChat };
        const importChatBatch = async (items: ChatImportEntry[]): Promise<void> => {
          if (!items.length) return;
          const res = await postMergeJson<{ acknowledgedChatIds?: unknown }>(
            "/api/guest/import",
            { version: 1, chats: items.map((entry) => entry.payload) },
            {
              networkError: "Tutor conversation sync was interrupted. Conversations remain in this browser.",
              unreadableJson: "The tutor conversation import service returned an unreadable response. Conversations remain in this browser.",
              fallbackError: "Tutor conversations could not be imported.",
              suffix: "Unimported conversations remain in this browser.",
            },
          );
          if (res.kind === "transient") throw new TransientMergeError(res.message, res.status, res.retryAfterMs);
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
          const acknowledgedIds = result && typeof result === "object" && "acknowledgedChatIds" in result && Array.isArray(result.acknowledgedChatIds)
            ? result.acknowledgedChatIds.filter((id): id is string => typeof id === "string") : [];
          const acknowledgedRows = items.filter(({ raw }) => acknowledgedIds.includes(raw.id));
          const ackResult = await acknowledgeGuestTutorChatsDetailed(acknowledgedRows.map((entry) => entry.raw));
          chatsImported += ackResult.deleted.length;
          setPending((count) => Math.max(0, count - ackResult.deleted.length - ackResult.alreadyRemoved.length));
          if (acknowledgedRows.length < items.length) {
            rejected = true;
            recordFailure("Some tutor conversations could not be confirmed. Their local copies remain in this browser.");
          } else if (ackResult.modified.length > 0) {
            recordModifiedNotice("Some tutor conversations changed while syncing. Their local copies remain in this browser.");
          }
        };

        const readyTutorChats: ChatImportEntry[] = [];
        for (const chat of tutorChats) {
          if (extractTutorChatAttemptIds(chat).some((id) => failedAttemptIds.has(id))) {
            rejected = true;
            continue;
          }
          readyTutorChats.push({ raw: chat, payload: remapGuestTutorChat(chat, attemptIdMap) });
        }

        for (let offset = 0; offset < readyTutorChats.length;) {
          const batch: ChatImportEntry[] = [];
          while (offset < readyTutorChats.length && batch.length < maxRecords) {
            const candidate = [...batch, readyTutorChats[offset]!];
            if (sizeOf(candidate.map((entry) => entry.payload)) > maxBytes) {
              if (!batch.length) {
                rejected = true;
                recordFailure("One saved tutor conversation is too large to import. It remains stored in this browser.");
                offset++;
              }
              break;
            }
            batch.push(readyTutorChats[offset++]!);
          }
          if (batch.length) await importChatBatch(batch);
        }

        const totalImported = imported + drillsImported + aiImported;
        const anyImported = Boolean(
          totalImported || chatsImported || aiArtifactsImported || aiDraftsImported || studyImported || tutorAnyImported,
        );
        const unsupportedCount = unimportableAttempts;
        const unsupportedAIRecords = unimportableAIRecords + expiredDraftsSkipped;
        setUnimportableCount(unsupportedCount + unsupportedAIRecords);
        if (anyImported) {
          const importedParts = [
            ...(totalImported ? [`${totalImported} guest ${totalImported === 1 ? "attempt was" : "attempts were"}`] : []),
            ...(studyImported ? [`${studyImported} study ${studyImported === 1 ? "item was" : "items were"}`] : []),
            ...(aiDraftsImported ? [`${aiDraftsImported} AI ${aiDraftsImported === 1 ? "draft was" : "drafts were"}`] : []),
            ...(chatsImported ? [`${chatsImported} tutor ${chatsImported === 1 ? "conversation was" : "conversations were"}`] : []),
            ...(tutorThreadsImported ? [`${tutorThreadsImported} guest Tutor ${tutorThreadsImported === 1 ? "thread was" : "threads were"}`] : []),
            ...(!tutorThreadsImported && tutorSkillsImported ? [`${tutorSkillsImported} guest Tutor ${tutorSkillsImported === 1 ? "skill was" : "skills were"}`] : []),
            ...(!tutorThreadsImported && !tutorSkillsImported && tutorAnyImported ? ["guest Tutor data was"] : []),
            ...(!totalImported && !studyImported && !aiDraftsImported && aiArtifactsImported ? [`${aiArtifactsImported} generated exam ${aiArtifactsImported === 1 ? "was" : "were"}`] : []),
          ];
          setStatus(importedParts.join(" and ") + " imported into your account." +
          (unsupportedCount ? ` ${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.` : ""));
        }
        if (unsupportedAIRecords) setStatus((current) => current + (current ? " " : "") + `${unsupportedAIRecords} unfinished AI ${unsupportedAIRecords === 1 ? "build remains" : "builds remain"} in this browser because its session expired.`);
        else if (!anyImported && unsupportedCount) setStatus(`${unsupportedCount} local-only guest ${unsupportedCount === 1 ? "attempt remains" : "attempts remain"} in this browser and is not imported.`);

        if (transientErrors.length > 0) {
          throw new TransientMergeError(transientErrors.join(" "), undefined, transientRetryAfterMs);
        } else if (rejected || failureMessage || errors.length > 0) {
          retryScheduler.current?.reset();
          const permanentMessage = [failureMessage, ...errors].filter(Boolean).join(" ") ||
            "Some records could not be verified. Their local copies are safe. Retry import or export a backup.";
          setErrorKind("permanent");
          setError(permanentMessage);
          writeBlockedFingerprint(currentFingerprint, undefined, undefined, userId);
        } else if (modifiedNotice) {
          clearBlockedFingerprint(undefined, userId);
          retryScheduler.current?.reset();
          setErrorKind("transient");
          setError(modifiedNotice);
        } else {
          clearBlockedFingerprint(undefined, userId);
          if (activeUserId) clearAccountAttemptIdMap(activeUserId);
          retryScheduler.current?.reset();
        }
        if (anyImported) notifyImported();
      });
      if (!lockResult.acquired) {
        return;
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Guest attempts could not be imported. They remain safe in this browser.";
      const unfinished = loadedGuestStore.current ? await loadedGuestStore.current.countUnimportableGuestAIRecords().catch(() => 0) : 0;
      const permanentParts = [failureMessage, ...errors].filter(Boolean);
      const combined = [message, ...transientErrors.filter((item) => !message.includes(item)), ...permanentParts.filter((item) => !message.includes(item))].join(" ");
      setErrorKind("transient");
      setError(combined + (unfinished ? ` ${unfinished} unfinished AI ${unfinished === 1 ? "build remains" : "builds remain"} locally. Retry the import while its session is still active.` : ""));
      clearBlockedFingerprint(undefined, userId);
      const retryAfterMs = cause instanceof TransientMergeError ? cause.retryAfterMs : transientRetryAfterMs;
      retryScheduler.current?.scheduleAfterFailure(retryAfterMs);
      if (imported + drillsImported + aiImported || chatsImported || aiArtifactsImported || aiDraftsImported || studyImported || tutorAnyImported || importedCategories.size > 0) {
        notifyImported();
      }
    } finally {
      running.current = false;
      setSyncing(false);
    }
  }, [router, userId]);

  useEffect(() => {
    const unregisterSyncHost = registerGuestTutorSyncHost();
    const scheduler = createGuestMergeRetryScheduler(
      () => { void run(false); },
      { isRunning: () => running.current },
    );
    retryScheduler.current = scheduler;
    const timer = window.setTimeout(() => void run(), 0);
    const handleOnline = () => {
      scheduler.scheduleOnOnline();
    };
    window.addEventListener("online", handleOnline);
    return () => {
      unregisterSyncHost();
      window.clearTimeout(timer);
      window.removeEventListener("online", handleOnline);
      scheduler.dispose();
      if (retryScheduler.current === scheduler) retryScheduler.current = null;
    };
  }, [run]);

  async function download() {
    const { exportGuestBrowserData } = await import("@/lib/finals/guest-store");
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
    const [{ clearGuestBrowserData }, { clearAccountAttemptIdMap }] = await Promise.all([
      import("@/lib/finals/guest-store"),
      import("@/lib/finals/guest-merge-runtime"),
    ]);
    await clearGuestBrowserData();
    markLocalGuestDataEmpty();
    clearGuestTutorMarker(userId);
    clearBlockedFingerprint(undefined, userId);
    clearAccountAttemptIdMap();
    retryScheduler.current?.reset();
    setPending(0);
    setUnimportableCount(0);
    setError("");
    setErrorKind(null);
    setStatus("Guest study data was removed from this browser.");
  }

  const bannerState = resolveGuestMergeBannerState({
    error,
    errorKind,
    status,
    pending,
    unimportableCount,
  });

  if (bannerState.mode === "hidden") return null;

  const renderBannerActions = () => (
    <div className="import-error-actions">
      {bannerState.actions.map((action) => {
        const className = action.variant === "primary"
          ? "button primary"
          : action.variant === "secondary"
            ? "button secondary"
            : "text-link import-remove-link";
        if (action.id === "retry") {
          return (
            <button
              key={action.id}
              className={className}
              type="button"
              disabled={syncing}
              onClick={() => void run(true)}
            >
              {syncing ? "Retrying…" : "Retry import"}
            </button>
          );
        }
        if (action.id === "export") {
          return (
            <button
              key={action.id}
              className={className}
              type="button"
              disabled={syncing}
              onClick={() => void download()}
            >
              Export backup
            </button>
          );
        }
        return (
          <button
            key={action.id}
            className={className}
            type="button"
            disabled={syncing}
            onClick={() => setConfirmClear(true)}
          >
            Remove browser guest data
          </button>
        );
      })}
    </div>
  );

  return <>
    <section className="import-status">
      {bannerState.mode === "error" ? (
        <div className="import-error-banner" role="alert">
          <div className="import-error-copy">
            <h2 className="import-error-title">
              {pending > 0
                ? `${pending} guest ${pending === 1 ? "item" : "items"} could not sync yet`
                : "Guest progress could not sync yet"}
            </h2>
            <p className="import-error-body">{error}</p>
            {status && <p className="import-partial-status">{status}</p>}
          </div>
          {renderBannerActions()}
        </div>
      ) : bannerState.mode === "notice" ? (
        <div className="import-error-banner import-notice-banner" role="status">
          <div className="import-error-copy">
            <h2 className="import-error-title">
              {unimportableCount === 1
                ? "1 local-only guest item remains in this browser"
                : `${unimportableCount} local-only guest items remain in this browser`}
            </h2>
            <p className="import-error-body">{status}</p>
          </div>
          {renderBannerActions()}
        </div>
      ) : bannerState.mode === "status" ? (
        <p role="status">{status}</p>
      ) : (
        <p role="status">Syncing {pending} guest {pending === 1 ? "record" : "records"} to your account…</p>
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
  </>;
}
