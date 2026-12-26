import {
  extractOfficeXmlEntries,
  type OfficeKind,
  type OfficeXmlEntry,
} from "./office-archive";

export type OfficeExtractWorkerRequest = {
  buffer: ArrayBuffer;
  kind: OfficeKind;
};

export type OfficeExtractWorkerResponse =
  | { ok: true; entries: OfficeXmlEntry[] }
  | { ok: false; error: string };

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<OfficeExtractWorkerRequest>) => void) | null;
  postMessage: (message: OfficeExtractWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<OfficeExtractWorkerRequest>) => {
  try {
    const { buffer, kind } = event.data;
    const entries = extractOfficeXmlEntries(buffer, kind);
    workerScope.postMessage({ ok: true, entries });
  } catch (error) {
    workerScope.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
