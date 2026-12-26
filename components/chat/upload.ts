import { chatErrorFromResponse } from "./chat-errors";

const PART = 8 * 1024 * 1024;
const PREFIX = "p2-chat-upload:";
const keyFor = (thread: string, file: File) =>
  PREFIX + JSON.stringify([thread, file.name, file.size, file.lastModified]);
async function request(url: string, options: RequestInit) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw await chatErrorFromResponse(response, "Upload failed");
  }
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    attachment?: { id: string };
    parts?: { partNumber: number }[];
  };
  return data;
}
export async function uploadFile(
  thread: string,
  file: File,
  duration?: number,
  apiBase = "/api/chat",
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<string> {
  const base =
    apiBase + "/threads/" + encodeURIComponent(thread) + "/attachments";
  if (file.size <= PART) {
    const r = await request(
      base +
        "?name=" +
        encodeURIComponent(file.name) +
        (duration === undefined ? "" : "&duration=" + duration),
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": file.type || "application/octet-stream",
        },
        body: file,
        signal,
      },
    );
    return r.attachment!.id;
  }
  const key = keyFor(thread, file);
  let id = localStorage.getItem(key);
  let state;
  const json = (body: object): RequestInit => ({
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (id) {
    try {
      state = await request(base + "/multipart", json({ attachmentId: id }));
    } catch (error) {
      const status = (error as Error & { status?: number }).status;
      if (status !== 404 && status !== 410) throw error;
      localStorage.removeItem(key);
      id = null;
    }
  }
  if (!id) {
    state = await request(
      base + "/multipart",
      json({
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
        ...(duration === undefined ? {} : { duration }),
      }),
    );
    id = state.attachment!.id;
    const existing = Object.keys(localStorage).filter((k) =>
      k.startsWith(PREFIX),
    );
    while (existing.length >= 30) {
      const old = existing.shift();
      if (old) localStorage.removeItem(old);
    }
    localStorage.setItem(key, id);
  }
  const completed = new Set(state?.parts?.map((p) => p.partNumber) || []);
  for (
    let offset = 0, number = 1;
    offset < file.size;
    offset += PART, number++
  ) {
    if (completed.has(number)) continue;
    await request(base + "/" + id + "/parts/" + number, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/octet-stream" },
      body: file.slice(offset, Math.min(offset + PART, file.size)),
      signal,
    });
  }
  await request(base + "/" + id + "/complete", { ...json({}), signal });
  localStorage.removeItem(key);
  return id;
}
export function clearUpload(thread: string, id: string) {
  for (const key of Object.keys(localStorage)) {
    if (
      key.startsWith(PREFIX) &&
      localStorage.getItem(key) === id &&
      key.includes(JSON.stringify(thread).slice(1, -1))
    )
      localStorage.removeItem(key);
  }
}
