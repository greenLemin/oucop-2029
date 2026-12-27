export type PrependScrollAnchor = {
  scrollHeight: number;
  scrollTop: number;
  firstId: string;
  lastId: string;
};

export type PrependScrollResolution =
  | { action: "restore"; scrollTop: number }
  | { action: "keep" }
  | { action: "clear" };

export function resolvePrependScrollAnchor(input: {
  anchor: PrependScrollAnchor | null;
  firstId: string | undefined;
  lastId: string | undefined;
  scrollHeight: number;
  loadingOlder: boolean;
}): PrependScrollResolution {
  const { anchor, firstId, lastId, scrollHeight, loadingOlder } = input;
  if (!anchor) return { action: "keep" };
  if (!firstId || !lastId || lastId !== anchor.lastId) {
    return { action: "clear" };
  }
  if (firstId !== anchor.firstId) {
    const delta = scrollHeight - anchor.scrollHeight;
    return {
      action: "restore",
      scrollTop: Math.max(0, anchor.scrollTop + delta),
    };
  }
  return loadingOlder ? { action: "keep" } : { action: "clear" };
}

export type OlderPageDecision = "ignore" | "metadata-only" | "prepend";

export function decideOlderMessagesPage(input: {
  requestedThreadId: string;
  activeThreadId: string | undefined;
  incomingCount: number;
}): OlderPageDecision {
  if (input.activeThreadId !== input.requestedThreadId) {
    return "ignore";
  }
  if (input.incomingCount <= 0) {
    return "metadata-only";
  }
  return "prepend";
}
