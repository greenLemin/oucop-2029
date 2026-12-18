"use client";

import { useEffect, useRef, useState } from "react";
import { messageFrom, readData } from "./client";
import { Notice } from "./Shared";

export type CorpusStatus = { documents: number; pages: number; searchable: number; chunks: number; embedded: number; vectorReady: boolean };
type Status = { files: { id: string; available: boolean }[]; corpus: CorpusStatus | null };

export const EMBEDDING_MAX_BATCHES = 200;
export const EMBEDDING_MAX_STALLED_BATCHES = 2;
export const USER_CANCEL_REASON = "user-cancel";

function abortError(signal?: AbortSignal) {
  if (signal?.reason !== undefined) return signal.reason;
  return new DOMException("Aborted", "AbortError");
}

export function waitForDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runEmbeddingLoop({
  embedBatch,
  signal,
  onProgress,
  initialEmbedded = null,
  maxBatches = EMBEDDING_MAX_BATCHES,
  maxStalledBatches = EMBEDDING_MAX_STALLED_BATCHES,
  delayMs = 300,
}: {
  embedBatch: (signal: AbortSignal) => Promise<CorpusStatus | null>;
  signal: AbortSignal;
  onProgress?: (result: CorpusStatus) => void;
  initialEmbedded?: number | null;
  maxBatches?: number;
  maxStalledBatches?: number;
  delayMs?: number;
}): Promise<CorpusStatus> {
  let lastEmbedded = initialEmbedded;
  let stalledBatches = 0;

  for (let batch = 0; batch < maxBatches; batch++) {
    signal.throwIfAborted();
    const result = await embedBatch(signal);
    signal.throwIfAborted();
    if (!result || result.chunks === 0) {
      throw new Error("No searchable chunks are available to embed. Import the course index first.");
    }
    onProgress?.(result);
    if (result.vectorReady) return result;
    if (lastEmbedded !== null && result.embedded <= lastEmbedded) {
      stalledBatches++;
      if (stalledBatches >= maxStalledBatches) {
        throw new Error("Semantic indexing stalled without embedding more chunks. Try again.");
      }
    } else {
      lastEmbedded = result.embedded;
      stalledBatches = 0;
    }
    if (batch + 1 < maxBatches) await waitForDelay(delayMs, signal);
  }

  throw new Error("Semantic indexing paused after " + maxBatches + " batches. Run Build semantic index again to resume.");
}
type EmbeddingProbe = {
  available: boolean;
  model: string;
  dimensions?: number;
  status?: number | null;
  contentType?: string | null;
  providerCode?: string | null;
  messageCategory?: string | null;
  modelDiscovery?: {
    listed: boolean | null;
    status: number | null;
    contentType: string | null;
    providerCode: string | null;
    messageCategory: string | null;
  };
};

export function CourseSetup({ course, customOnly, documents }: {
  course: string; customOnly?: boolean; documents: { id: string; file: string; bytes: number }[];
}) {
  const url = "/api/finals-admin?course=" + encodeURIComponent(course);
  const [status, setStatus] = useState<Status>();
  const [corpusFile, setCorpusFile] = useState<File>();
  const [files, setFiles] = useState<File[]>([]);
  const [working, setWorking] = useState(false);
  const [embedding, setEmbedding] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const canary = useRef<AbortController | undefined>(undefined);
  const activeRequest = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(true);

  function startRequest() {
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    return controller;
  }

  function cancelEmbedding() {
    activeRequest.current?.abort(USER_CANCEL_REASON);
  }

  async function update(signal?: AbortSignal) {
    const next = await readData<Status>(await fetch(url, { cache: "no-store", signal }));
    if (!signal?.aborted && mounted.current) setStatus(next);
  }

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void fetch(url, { cache: "no-store", signal: controller.signal }).then(readData<Status>).then((next) => {
      if (!controller.signal.aborted && mounted.current) setStatus(next);
    }).catch((cause) => { if (!controller.signal.aborted && mounted.current) setError(messageFrom(cause)); });
    return () => {
      mounted.current = false;
      controller.abort();
      canary.current?.abort();
      activeRequest.current?.abort();
    };
  }, [url]);

  async function upload() {
    setWorking(true);
    setError("");
    const candidates = documents.flatMap((document) => {
      if (status?.files.some((item) => item.id === document.id && item.available)) return [];
      const file = files.find((candidate) => candidate.name === document.file && candidate.size === document.bytes);
      return file ? [{ document, file }] : [];
    });
    if (!candidates.length) {
      setWorking(false);
      setError("No selected files need importing or match the course manifest.");
      return;
    }
    const controller = startRequest();
    const failures: string[] = [];
    let done = 0;
    try {
      for (const { document, file } of candidates) {
        if (controller.signal.aborted) return;
        try {
          await readData(await fetch(url + "&file=" + encodeURIComponent(document.id), {
            method: "POST", headers: { "Content-Type": "application/pdf" }, body: file, signal: controller.signal,
          }));
        } catch (cause) {
          if (controller.signal.aborted) return;
          failures.push(document.file + " · " + messageFrom(cause));
        }
        if (controller.signal.aborted || !mounted.current) return;
        setNote("Checked " + ++done + " of " + candidates.length + " selected PDFs.");
      }
      if (controller.signal.aborted) return;
      try { await update(controller.signal); } catch (cause) {
        if (controller.signal.aborted) return;
        failures.push(messageFrom(cause));
      }
      if (controller.signal.aborted || !mounted.current) return;
      if (failures.length) setError(failures.join("\n"));
      else setNote(candidates.length + " PDFs uploaded and verified.");
    } finally {
      if (activeRequest.current === controller) activeRequest.current = undefined;
      if (mounted.current && !controller.signal.aborted) setWorking(false);
    }
  }

  async function probe(profile: "primary" | "alternate") {
    const label = profile === "primary" ? "Primary model" : "Alternate model";
    setWorking(true);
    setError("");
    setNote("Checking the " + profile + " OU LiteLLM model…");
    const controller = startRequest();
    try {
      const result = await readData<{ sources: unknown[] }>(await fetch(
        url + "&action=probe&profile=" + profile, { method: "POST", signal: controller.signal }));
      if (controller.signal.aborted || !mounted.current) return;
      setNote(label + " returned a grounded answer with " + result.sources.length + " verified course " +
        (result.sources.length === 1 ? "citation." : "citations."));
    } catch (cause) {
      if (controller.signal.aborted || !mounted.current) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (activeRequest.current === controller) activeRequest.current = undefined;
      if (mounted.current && !controller.signal.aborted) setWorking(false);
    }
  }

  async function probeBuilder(profile: "primary" | "alternate") {
    const label = profile === "primary" ? "Primary builder" : "Alternate builder";
    setWorking(true);
    setError("");
    const started = Date.now();
    canary.current?.abort();
    const controller = new AbortController();
    canary.current = controller;
    let result: { valid: boolean; streak?: number; eligible?: boolean } | undefined;
    try {
      for (let cycle = 1; cycle <= 3; cycle++) {
        setNote(label + " canary · cycle " + cycle + " of 3…");
        result = await readData<{ valid: boolean; streak?: number; eligible?: boolean }>(await fetch(
          url + "&action=builder-probe&profile=" + profile + "&cycle=" + cycle,
          { method: "POST", signal: controller.signal }));
        if (!result.valid) throw new Error(label + " returned an invalid structured result.");
      }
      if (controller.signal.aborted || !mounted.current) return;
      setNote(label + " passed " + (result?.streak ?? 3) + "/3 structured proposal and verification cycles in " +
        Math.max(1, Math.round((Date.now() - started) / 1000)) + " seconds." +
        (profile === "alternate" ? result?.eligible ? " The alternate is eligible for promotion." : " The alternate is not yet eligible." : ""));
    } catch (cause) {
      if (controller.signal.aborted || !mounted.current) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (canary.current === controller) canary.current = undefined;
      if (mounted.current) setWorking(false);
    }
  }

  async function indexAction(action: "import-corpus" | "probe-embedding" | "embed-corpus") {
    setWorking(true);
    if (action === "embed-corpus") setEmbedding(true);
    setError("");
    setNote("Checking the course index…");
    const controller = startRequest();
    try {
      if (action === "import-corpus" && corpusFile) {
        const result = await readData<CorpusStatus>(await fetch(url + "&action=import-corpus", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: corpusFile, signal: controller.signal,
        }));
        if (controller.signal.aborted || !mounted.current) return;
        setNote(result.documents + " documents and " + result.pages + " pages indexed.");
      } else if (action === "probe-embedding") {
        const result = await readData<EmbeddingProbe>(
          await fetch(url + "&action=probe-embedding", { method: "POST", signal: controller.signal }));
        if (controller.signal.aborted || !mounted.current) return;
        const details = [result.contentType, result.providerCode, result.messageCategory].filter(Boolean).join(" · ");
        const discovery = result.modelDiscovery;
        const discoveryDetails = [discovery?.contentType, discovery?.providerCode, discovery?.messageCategory].filter(Boolean).join(" · ");
        const listing = discovery?.listed === true ? " Exact model profile listed." :
          discovery?.listed === false ? " Exact model profile not listed." :
            discovery?.status ? " Model list check returned HTTP " + discovery.status +
              (discoveryDetails ? " · " + discoveryDetails : "") + "." : "";
        setNote(result.available ? result.model + " is available · " + result.dimensions + " dimensions." + listing :
          result.model + " is unavailable" + (result.status ? " (HTTP " + result.status + ")" : "") +
          (details ? " · " + details : "") + "." + listing + " Full-text search remains active.");
      } else if (action === "embed-corpus") {
        await runEmbeddingLoop({
          signal: controller.signal,
          initialEmbedded: status?.corpus?.embedded ?? null,
          embedBatch: async (signal) => readData<CorpusStatus | null>(
            await fetch(url + "&action=embed-corpus", { method: "POST", signal }),
          ),
          onProgress: (result) => {
            if (controller.signal.aborted || !mounted.current) return;
            setNote(result.embedded + " of " + result.chunks + " chunks embedded.");
            setStatus((current) => current ? { ...current, corpus: result } : current);
          },
        });
      }
      await update(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) {
        if (controller.signal.reason === USER_CANCEL_REASON && mounted.current) {
          setError("");
          setNote("Semantic indexing canceled.");
        }
        return;
      }
      if (!mounted.current) return;
      setNote("");
      setError(messageFrom(cause));
    } finally {
      if (activeRequest.current === controller) activeRequest.current = undefined;
      if (mounted.current) {
        if (action === "embed-corpus") setEmbedding(false);
        setWorking(false);
      }
    }
  }

  const present = status?.files.filter((file) => file.available).length;
  return <div className="workspace">
    {error && <Notice error>{error}</Notice>}
    {note && <Notice>{note}</Notice>}
    <section className="panel"><h2>Import course PDFs</h2><p>Uploads are checked against the private course manifest.</p>
      <ul className="admin-status"><li>{present ?? "Checking"} / {documents.length} PDFs available</li>{status?.files.filter((item) => !item.available).map((item) =>
        <li key={item.id}>{documents.find((document) => document.id === item.id)?.file}</li>)}</ul>
      <div className="form-stack">
        <label className="field">Select the Final Exam folder
          <input type="file" multiple {...{ webkitdirectory: "" }} disabled={working} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
        </label>
        <label className="field">Or select individual PDFs
          <input type="file" multiple accept=".pdf,application/pdf" disabled={working} onChange={(event) => setFiles(Array.from(event.target.files ?? []))} />
        </label>
        <button className="button primary" type="button" disabled={!files.length || working} onClick={() => void upload()}>Upload selected PDFs</button>
      </div>
    </section>
    <section className="panel"><h2>Course search index</h2>
      <p>{status?.corpus ? status.corpus.documents + " documents · " + status.corpus.searchable + " searchable pages of " + status.corpus.pages +
        " · " + (status.corpus.vectorReady ? "semantic and full-text search" : "full-text search") : "Import the verified page index to enable full-course search."}</p>
      <div className="form-stack">
        <label className="field">Course corpus JSON <input type="file" accept=".json,application/json" disabled={working}
          onChange={(event) => setCorpusFile(event.target.files?.[0])} /></label>
        <div className="custom-actions">
          <button className="button primary" type="button" disabled={!corpusFile || working} onClick={() => void indexAction("import-corpus")}>Import course index</button>
          <button className="button secondary" type="button" disabled={working} onClick={() => void indexAction("probe-embedding")}>Check OU embeddings</button>
          {status?.corpus && status.corpus.chunks > 0 && !status.corpus.vectorReady && <button className="button secondary" type="button" disabled={working}
            onClick={() => void indexAction("embed-corpus")}>Build semantic index</button>}
          {embedding && <button className="button secondary" type="button" onClick={cancelEmbedding}>Cancel</button>}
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
        <button className="button secondary" disabled={working} type="button" onClick={() => void probeBuilder("primary")}>Canary primary builder</button>
        <button className="button secondary" disabled={working} type="button" onClick={() => void probeBuilder("alternate")}>Canary alternate builder</button>
      </div>
    </section>
  </div>;
}
