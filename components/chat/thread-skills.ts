import type { Thread } from "./types";

type ThreadSyncState = {
  confirmed: string[];
  inFlight: boolean;
  pending: string[] | null;
  seq: number;
};

export type ThreadSkillSyncCallbacks = {
  patch: (threadId: string, threadSkillIds: string[]) => Promise<Thread>;
  onSuccess: (threadId: string, thread: Thread, isLatest: boolean) => void;
  onRollback: (threadId: string, confirmed: string[], error: unknown, retryIds: string[]) => void;
};

export function createThreadSkillSync() {
  const states = new Map<string, ThreadSyncState>();

  const getState = (threadId: string): ThreadSyncState => {
    let state = states.get(threadId);
    if (!state) {
      state = { confirmed: [], inFlight: false, pending: null, seq: 0 };
      states.set(threadId, state);
    }
    return state;
  };

  const flush = async (
    threadId: string,
    state: ThreadSyncState,
    callbacks: ThreadSkillSyncCallbacks,
  ) => {
    if (state.inFlight) return;
    state.inFlight = true;
    try {
      while (state.pending !== null) {
        const targetIds = state.pending;
        const targetSeq = state.seq;
        state.pending = null;
        try {
          const updated = await callbacks.patch(threadId, targetIds);
          const confirmed = Array.isArray(updated.threadSkillIds)
            ? [...updated.threadSkillIds]
            : [...targetIds];
          state.confirmed = confirmed;
          const isLatest = state.seq === targetSeq && state.pending === null;
          callbacks.onSuccess(threadId, { ...updated, threadSkillIds: confirmed }, isLatest);
        } catch (error) {
          const isLatest = state.seq === targetSeq && state.pending === null;
          if (isLatest) {
            callbacks.onRollback(threadId, [...state.confirmed], error, [...targetIds]);
          }
        }
      }
    } finally {
      state.inFlight = false;
    }
  };

  return {
    syncConfirmed(threadId: string, skillIds: string[]) {
      const state = getState(threadId);
      state.confirmed = [...skillIds];
    },
    getConfirmed(threadId: string): string[] {
      return [...getState(threadId).confirmed];
    },
    hasPending(threadId: string): boolean {
      const state = states.get(threadId);
      return Boolean(state && (state.inFlight || state.pending !== null));
    },
    update(
      threadId: string,
      nextSkillIds: string[],
      callbacks: ThreadSkillSyncCallbacks,
    ) {
      const state = getState(threadId);
      state.seq += 1;
      state.pending = [...nextSkillIds];
      return flush(threadId, state, callbacks);
    },
    clear(threadId: string) {
      states.delete(threadId);
    },
    reset() {
      states.clear();
    },
  };
}
