import {
  pruneResolvedReportArtifacts,
  REPORT_ARTIFACT_RETENTION_MS,
  type PruneReportArtifactsResult,
} from "./question-reports";

export { REPORT_ARTIFACT_RETENTION_MS };

export type StorageGcSweepOptions = {
  reportArtifactRetentionMs?: number;
  limit?: number;
};

export type StorageGcSweepResult = {
  reportArtifacts: PruneReportArtifactsResult;
};

export async function runStorageGcSweep(
  now = Date.now(),
  options?: StorageGcSweepOptions,
): Promise<StorageGcSweepResult> {
  const reportArtifacts = await pruneResolvedReportArtifacts(
    now,
    options?.reportArtifactRetentionMs ?? REPORT_ARTIFACT_RETENTION_MS,
    options?.limit,
  );
  return { reportArtifacts };
}
