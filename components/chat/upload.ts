import {
  CHAT_UPLOAD_STORAGE_PREFIX,
  chatUploadScopePrefix,
  chatUploadStorageKey,
} from "@/lib/client-storage";
import { chatErrorFromResponse } from "./chat-errors";

const PART = 8 * 1024 * 1024;
const PREFIX = CHAT_UPLOAD_STORAGE_PREFIX;
const keyFor = (thread: string, file: File, userId?: string | null) =>
  chatUploadStorageKey(thread, file, userId);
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
  userId?: string | null,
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
  const key = keyFor(thread, file, userId);
  const scopePrefix = chatUploadScopePrefix(userId);
  let id: string | null = null;
  try {
    id = localStorage.getItem(key);
  } catch {
    id = null;
  }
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
      try {
        localStorage.removeItem(key);
      } catch {}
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
    try {
      const existing = Object.keys(localStorage).filter((k) =>
        k.startsWith(scopePrefix),
      );
      while (existing.length >= 30) {
        const old = existing.shift();
        if (old) localStorage.removeItem(old);
      }
      localStorage.setItem(key, id);
    } catch {
      // Ignore storage quota or privacy mode errors.
    }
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
  try {
    localStorage.removeItem(key);
  } catch {}
  return id;
}
export function clearUpload(
  thread: string,
  id: string,
  userId?: string | null,
) {
  const scopePrefix = userId !== undefined ? chatUploadScopePrefix(userId) : PREFIX;
  try {
    for (const key of Object.keys(localStorage)) {
      if (
        (key.startsWith(scopePrefix) || key.startsWith(PREFIX)) &&
        localStorage.getItem(key) === id &&
        key.includes(JSON.stringify(thread).slice(1, -1))
      ) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors.
  }
}
