import { extractOfficeArchive, type ExtractedPage } from "./office-extract";

export type OfficeWorkerRequest = {
  buffer: ArrayBuffer;
  name: string;
};

export type OfficeWorkerResponse =
  | { ok: true; pages: ExtractedPage[] }
  | { ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<OfficeWorkerRequest>) => void) | null;
  postMessage: (message: OfficeWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<OfficeWorkerRequest>) => {
  const { buffer, name } = event.data;
  try {
    const pages = extractOfficeArchive(new Uint8Array(buffer), name);
    workerScope.postMessage({ ok: true, pages });
  } catch (err) {
    workerScope.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : "Extraction failed",
    });
  }
};
