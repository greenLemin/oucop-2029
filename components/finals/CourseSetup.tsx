"use client";

import { useEffect, useRef, useState } from "react";
import { messageFrom, readData } from "./client";
import { Notice } from "./Shared";

export type CorpusStatus = { documents: number; pages: number; searchable: number; chunks: number; embedded: number; vectorReady: boolean };
type Status = { files: { id: string; available: boolean }[]; corpus: CorpusStatus | null };
type VerificationState = "verified" | "mismatch" | "error";
type VerifyFilesResponse = { files: { id: string; verified: boolean }[] };
type EmbeddingProbe = {
  available: boolean;
};

export const EMBED_BATCH_DELAY_MS = 300;
export const MAX_EMBED_BATCHES = 500;
export const MAX_STALLED_EMBED_BATCHES = 3;

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runEmbedCorpusLoop({
  runBatch,
  onNote,
  signal,
  sleep = sleepWithSignal,
  batchDelayMs = EMBED_BATCH_DELAY_MS,
  maxBatches = MAX_EMBED_BATCHES,
  maxStalledBatches = MAX_STALLED_EMBED_BATCHES,
}: {
  runBatch: (signal?: AbortSignal) => Promise<CorpusStatus | null>;
  onNote: (message: string) => void;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  batchDelayMs?: number;
  maxBatches?: number;
  maxStalledBatches?: number;
}): Promise<CorpusStatus> {
  let previousEmbedded: number | null = null;
  let stalledBatches = 0;

  for (let batch = 0; batch < maxBatches; batch++) {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const result = await runBatch(signal);
    if (!result) {
      throw new Error("The course index status could not be loaded. Refresh status and try again.");
    }
    if (result.chunks === 0) {
      onNote("No chunkable pages exist in this course index yet.");
      return result;
    }
    onNote(result.embedded + " of " + result.chunks + " chunks embedded.");
    if (result.vectorReady) {
      return result;
    }
    if (previousEmbedded !== null && result.embedded <= previousEmbedded) {
      stalledBatches += 1;
      if (stalledBatches >= maxStalledBatches) {
        throw new Error("Smart search indexing stalled without embedding additional chunks. Refresh status and try again.");
      }
    } else {
      stalledBatches = 0;
    }
    previousEmbedded = result.embedded;
    if (batch + 1 >= maxBatches) {
      throw new Error("Smart search indexing reached the maximum batch limit before finishing. Refresh status and run it again to continue.");
    }
    await sleep(batchDelayMs, signal);
  }
  throw new Error("Smart search indexing reached the maximum batch limit before finishing. Refresh status and run it again to continue.");
}

export function CourseSetup({ course, customOnly, documents }: {
  course: string; customOnly?: boolean; documents: { id: string; file: string; bytes: number }[];
}) {
  const url = "/api/finals-admin?course=" + encodeURIComponent(course);
  const [status, setStatus] = useState<Status>();
  const [corpusFile, setCorpusFile] = useState<File>();
  const [files, setFiles] = useState<File[]>([]);
  const [verification, setVerification] = useState<Record<string, VerificationState>>({});
  const [working, setWorking] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const builderTest = useRef<AbortController | undefined>(undefined);
  const verifyRun = useRef<AbortController | undefined>(undefined);
  const embedLoop = useRef<AbortController | undefined>(undefined);

  async function update(signal?: AbortSignal) {
    setStatus(await readData<Status>(await fetch(url, { cache: "no-store", signal })));
  }

  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { cache: "no-store", signal: controller.signal }).then(readData<Status>).then(setStatus)
      .catch((cause) => { if (!controller.signal.aborted) setError(messageFrom(cause)); });
    return () => { controller.abort(); builderTest.current?.abort(); verifyRun.current?.abort(); embedLoop.current?.abort(); };
  }, [url]);

  async function upload() {
    setWorking(true);
    setError("");
    const candidates = documents.flatMap((document) => {
      if (status?.files.some((item) => item.id === document.id && item.available) && verification[document.id] !== "mismatch") return [];
      const file = files.find((candidate) => candidate.name === document.file && candidate.size === document.bytes);
      return file ? [{ document, file }] : [];
    });
    if (!candidates.length) {
      setWorking(false);
      setError("No selected files need importing or match the course manifest.");
      return;
    }
    const failures: string[] = [];
    let done = 0;
    for (const { document, file } of candidates) {
      try {
        await readData(await fetch(url + "&file=" + encodeURIComponent(document.id), {
          method: "POST", headers: { "Content-Type": "application/pdf" }, body: file,
        }));
        setVerification((current) => {
          if (!(document.id in current)) return current;
          const next = { ...current };
          delete next[document.id];
          return next;
        });
      } catch (cause) { failures.push(document.file + " · " + messageFrom(cause)); }
      setNote("Checked " + ++done + " of " + candidates.length + " selected PDFs.");
    }
    try { await update(); } catch (cause) { failures.push(messageFrom(cause)); }
    setWorking(false);
    if (failures.length) setError(failures.join("\n"));
    else setNote(candidates.length + " PDFs uploaded and verified.");
  }

  async function verifyFiles() {
    const availableDocs = documents.filter((document) =>
      status?.files.some((item) => item.id === document.id && item.available));
    if (!availableDocs.length) {
      setError("No uploaded course PDFs are available to verify.");
      return;
    }
    setWorking(true);
    setError("");
    setVerification({});
    setNote("Verifying 0 of " + availableDocs.length + " uploaded PDFs…");
    verifyRun.current?.abort();
    const controller = new AbortController();
    verifyRun.current = controller;
    let verifiedCount = 0;
    let mismatchCount = 0;
    let checked = 0;
    const failures: string[] = [];
    try {
      for (const document of availableDocs) {
        try {
          const result = await readData<VerifyFilesResponse>(await fetch(
            url + "&view=verify-files&file=" + encodeURIComponent(document.id),
            { cache: "no-store", signal: controller.signal },
          ));
          const ok = Boolean(result.files.find((entry) => entry.id === document.id)?.verified);
          setVerification((current) => ({ ...current, [document.id]: ok ? "verified" : "mismatch" }));
          if (ok) verifiedCount += 1;
          else {
            mismatchCount += 1;
            failures.push(document.file + " · SHA-256 mismatch (corrupted PDF)");
          }
        } catch (cause) {
          if (controller.signal.aborted) return;
          setVerification((current) => ({ ...current, [document.id]: "error" }));
          failures.push(document.file + " · " + messageFrom(cause));
        }
        setNote("Verified " + ++checked + " of " + availableDocs.length + " uploaded PDFs…");
      }
      if (failures.length) {
        setError(failures.join("\n"));
        setNote(verifiedCount + " of " + availableDocs.length + " PDFs verified" +
          (mismatchCount ? " · " + mismatchCount + " mismatch" + (mismatchCount === 1 ? "" : "es") : "") + ".");
      } else {
        setNote("All " + verifiedCount + " uploaded PDFs passed SHA-256 verification.");
      }
    } finally {
      if (verifyRun.current === controller) verifyRun.current = undefined;
      setWorking(false);
    }
  }

  async function probe(profile: "primary" | "alternate") {
    const label = profile === "primary" ? "Primary model" : "Alternate model";
    setWorking(true);
    setError("");
    setNote("Checking the " + profile + " AI service model…");
    try {
      const result = await readData<{ sources: unknown[] }>(await fetch(url + "&action=probe&profile=" + profile, { method: "POST" }));
      setNote(label + " returned a grounded answer with " + result.sources.length + " verified course " +
        (result.sources.length === 1 ? "citation." : "citations."));
    } catch (cause) {
      setNote("");
      setError(messageFrom(cause));
    } finally { setWorking(false); }
  }

  async function probeBuilder(profile: "primary" | "alternate") {
    const label = profile === "primary" ? "Primary builder" : "Alternate builder";
    setWorking(true);
    setError("");
    const started = Date.now();
    builderTest.current?.abort();
    const controller = new AbortController();
    builderTest.current = controller;
    let result: { valid: boolean; streak?: number; eligible?: boolean } | undefined;
    try {
      for (let cycle = 1; cycle <= 3; cycle++) {
        setNote("Testing " + label.toLowerCase() + " · cycle " + cycle + " of 3…");
        result = await readData<{ valid: boolean; streak?: number; eligible?: boolean }>(await fetch(
          url + "&action=builder-probe&profile=" + profile + "&cycle=" + cycle,
          { method: "POST", signal: controller.signal }));
        if (!result.valid) throw new Error(label + " returned an invalid structured result.");
      }
      setNote(label + " passed " + (result?.streak ?? 3) + "/3 structured proposal and verification cycles in " +
        Math.max(1, Math.round((Date.now() - started) / 1000)) + " seconds." +
        (profile === "alternate" ? result?.eligible ? " The alternate is eligible for promotion." : " The alternate is not yet eligible." : ""));
    } catch (cause) {
      if (controller.signal.aborted) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (builderTest.current === controller) builderTest.current = undefined;
      setWorking(false);
    }
  }

  async function indexAction(action: "import-corpus" | "probe-embedding" | "embed-corpus") {
    setWorking(true);
    setError("");
    setNote("Checking the course index…");
    let controller: AbortController | undefined;
    if (action === "embed-corpus") {
      embedLoop.current?.abort();
      controller = new AbortController();
      embedLoop.current = controller;
    }
    try {
      if (action === "import-corpus" && corpusFile) {
        const result = await readData<CorpusStatus>(await fetch(url + "&action=import-corpus", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: corpusFile,
        }));
        setNote(result.documents + " documents and " + result.pages + " pages indexed.");
      } else if (action === "probe-embedding") {
        const result = await readData<EmbeddingProbe>(
          await fetch(url + "&action=probe-embedding", { method: "POST" }));
        setNote(result.available
          ? "Smart search is available. Full-text search also remains active."
          : "Smart search is currently unavailable. Full-text search remains active.");
      } else if (action === "embed-corpus") {
        await runEmbedCorpusLoop({
          signal: controller?.signal,
          onNote: setNote,
          runBatch: async (signal) =>
            readData<CorpusStatus | null>(await fetch(url + "&action=embed-corpus", { method: "POST", signal })),
        });
      }
      await update(controller?.signal);
    } catch (cause) {
      if (controller?.signal.aborted) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (controller) {
        if (embedLoop.current === controller) {
          embedLoop.current = undefined;
          setWorking(false);
        }
      } else {
        setWorking(false);
      }
    }
  }

  const present = status?.files.filter((file) => file.available).length;
  const checkedDocuments = documents.filter((document) => document.id in verification);
  return <div className="workspace">
    {error && <Notice error>{error}</Notice>}
    {note && <Notice>{note}</Notice>}
    <section className="panel"><h2>Import course PDFs</h2><p>Uploads are checked against the private course manifest.</p>
      <ul className="admin-status">
        <li>{present ?? "Checking"} / {documents.length} PDFs available</li>
        {status?.files.filter((item) => !item.available).map((item) =>
          <li key={item.id}>{documents.find((document) => document.id === item.id)?.file} — Missing</li>)}
        {checkedDocuments.map((document) => {
          const state = verification[document.id];
          const label = state === "verified" ? "Verified" : state === "mismatch" ? "Hash mismatch" : "Verification failed";
          return <li key={"verify-" + document.id}>{document.file} — {label}</li>;
        })}
      </ul>
      <div className="form-stack">
        <label className="field">Select the Final Exam folder
          <input type="file" multiple {...{ webkitdirectory: "" }} disabled={working} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
        </label>
        <label className="field">Or select individual PDFs
          <input type="file" multiple accept=".pdf,application/pdf" disabled={working} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
        </label>
        <div className="custom-actions">
          <button className="button primary" type="button" disabled={!files.length || working} onClick={() => void upload()}>Upload selected PDFs</button>
          <button className="button secondary" type="button" disabled={!present || working} onClick={() => void verifyFiles()}>Verify PDF hashes</button>
        </div>
      </div>
    </section>
    <section className="panel"><h2>Course search index</h2>
      <p>{status?.corpus ? status.corpus.documents + " documents · " + status.corpus.searchable + " searchable pages of " + status.corpus.pages +
        " · " + (status.corpus.vectorReady ? "smart search and full-text search" : "full-text search") : "Import the verified page index to enable full-course search."}</p>
      <div className="form-stack">
        <label className="field">Course corpus JSON <input type="file" accept=".json,application/json" disabled={working}
          onChange={(event) => setCorpusFile(event.target.files?.[0])} /></label>
        <div className="custom-actions">
          <button className="button primary" type="button" disabled={!corpusFile || working} onClick={() => void indexAction("import-corpus")}>Import course index</button>
          <button className="button secondary" type="button" disabled={working} onClick={() => void indexAction("probe-embedding")}>Check smart search</button>
          {status?.corpus && !status.corpus.vectorReady && <button className="button secondary" type="button" disabled={working}
            onClick={() => void indexAction("embed-corpus")}>Build smart search index</button>}
        </div>
      </div>
    </section>
    {!customOnly && <section className="panel"><h2>AI connection</h2><p>Check the configured AI connection.</p>
      <div className="button-row">
        <button className="button secondary" disabled={working} type="button" onClick={() => void probe("primary")}>Check primary model</button>
        <button className="button secondary" disabled={working} type="button" onClick={() => void probe("alternate")}>Check alternate model</button>
      </div>
    </section>}
    <section className="panel"><h2>Builder verification</h2><p>Run three structured proposal and verification cycles before enabling an alternate builder model.</p>
      <div className="button-row">
        <button className="button secondary" disabled={working} type="button" onClick={() => void probeBuilder("primary")}>Test primary builder</button>
        <button className="button secondary" disabled={working} type="button" onClick={() => void probeBuilder("alternate")}>Test alternate builder</button>
      </div>
    </section>
  </div>;
}
