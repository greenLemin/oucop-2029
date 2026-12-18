const PART = 8 * 1024 * 1024;
const MAX_PART_CONCURRENCY = 4;
const PREFIX = "p2-chat-upload:";
const keyFor = (thread: string, file: File) =>
  PREFIX + JSON.stringify([thread, file.name, file.size, file.lastModified]);
async function request(url: string, options: RequestInit) {
  const response = await fetch(url, options);
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    attachment?: { id: string };
    parts?: { partNumber: number }[];
  };
  if (!response.ok) {
    const error = new Error(data.error || "Upload failed") as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return data;
}
export async function uploadFile(
  thread: string,
  file: File,
  duration?: number,
  apiBase = "/api/chat",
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
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      },
    );
    return r.attachment!.id;
  }
  const key = keyFor(thread, file);
  let id = localStorage.getItem(key);
  let state;
  const json = (body: object): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (id) {
    try {
      state = await request(base + "/multipart", json({ attachmentId: id }));
    } catch (error) {
      if ((error as Error & { status?: number }).status !== 404) throw error;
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
  const pending: { number: number; start: number; end: number }[] = [];
  for (
    let offset = 0, number = 1;
    offset < file.size;
    offset += PART, number++
  ) {
    if (!completed.has(number)) {
      pending.push({
        number,
        start: offset,
        end: Math.min(offset + PART, file.size),
      });
    }
  }
  let cursor = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && cursor < pending.length) {
      const part = pending[cursor++];
      try {
        await request(base + "/" + id + "/parts/" + part.number, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: file.slice(part.start, part.end),
        });
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_PART_CONCURRENCY, pending.length) },
      worker,
    ),
  );
  await request(base + "/" + id + "/complete", json({}));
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
