import type { BuildState, BuilderRecovery } from "./custom-store";

export function attemptItemLimit(attempt: number, serviceCode?: string) {
  return attempt >= 4 || serviceCode === "output_limit"
    ? 1
    : Number.POSITIVE_INFINITY;
}

export function pendingRemaining(pending: NonNullable<BuildState["pending"]>) {
  return Math.max(
    0,
    (pending.requestedCount ?? pending.items.length) -
      (pending.verifiedCount ?? 0),
  );
}

export function ensureRecovery(
  state: BuildState,
  stage: BuilderRecovery["stage"],
  objectiveId: string,
  requestedCount: number,
) {
  const current = state.recovery;
  if (current?.stage === stage && current.objectiveId === objectiveId)
    return current;
  const recovery: BuilderRecovery = {
    batchId: [stage, objectiveId, requestedCount, state.questions.length].join(
      ":",
    ),
    stage,
    objectiveId,
    requestedCount,
    verifiedCount: 0,
    singleItem: false,
    outputLimitCount: 0,
    malformedCount: 0,
  };
  state.recovery = recovery;
  return recovery;
}

export function queueKnowledgeFallback(
  state: BuildState,
  objectiveId: string,
  count: number,
) {
  delete state.pending;
  delete state.recovery;
  delete state.providerFailure;
  state.knowledgeFallback = {
    objectiveId,
    count,
    failures: state.knowledgeFallback?.failures ?? 0,
    createdAt: Date.now(),
  };
}
