import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE chat_threads (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'New chat',
    pinned INTEGER NOT NULL DEFAULT 0,
    head_id TEXT,
    active_run_id TEXT,
    thread_skill_ids TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE chat_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    object_key TEXT NOT NULL,
    status TEXT NOT NULL,
    extracted_text TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chat_attachment_chunks (
    id TEXT PRIMARY KEY NOT NULL,
    attachment_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    content TEXT NOT NULL,
    locator TEXT
  );
`);

const objects = new Map<string, Uint8Array>();

function createStatement(sql: string, args: unknown[] = []) {
  return {
    bind(...next: unknown[]) {
      return createStatement(sql, next);
    },
    async first<T = Record<string, unknown>>() {
      return (sqlite.prepare(sql).get(...(args as never[])) as T | undefined) ?? null;
    },
    async all<T = Record<string, unknown>>() {
      return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
    },
    async run() {
      const result = sqlite.prepare(sql).run(...(args as never[]));
      return { meta: { changes: Number(result.changes) } };
    },
  };
}

const mockDb = {
  prepare(sql: string) {
    return createStatement(sql);
  },
  async batch(statements: ReturnType<typeof createStatement>[]) {
    const results = [];
    for (const st of statements) results.push(await st.run());
    return results;
  },
};

const mockBucket = {
  async get(key: string, options?: { range?: { offset: number; length: number } }) {
    const raw = objects.get(key);
    if (!raw) return null;
    const slice = options?.range
      ? raw.subarray(options.range.offset, options.range.offset + options.range.length)
      : raw;
    return {
      size: raw.byteLength,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice.slice());
          controller.close();
        },
      }),
      async arrayBuffer() {
        return slice.slice().buffer;
      },
    };
  },
  async put(key: string, value: Uint8Array) {
    objects.set(key, value);
  },
  async delete(key: string) {
    objects.delete(key);
  },
};

class NotFoundSentinel extends Error {
  constructor() {
    super("NEXT_NOT_FOUND");
    this.name = "NotFoundSentinel";
  }
}

type MockAccount = { userId: string; email?: string; allowed?: boolean } | null;
let currentAccount: MockAccount = null;

const g = globalThis as Record<string, unknown>;
g.__TUTOR_SOURCE_TEST__ = {
  db: () => mockDb,
  bucket: () => mockBucket,
  getAccount: async () => currentAccount,
  chatAllowed: (user: MockAccount) => Boolean(user?.allowed),
  notFound: () => {
    throw new NotFoundSentinel();
  },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "verify-tsv:cloudflare-workers", shortCircuit: true };
    }
    if (specifier === "@/lib/finals/db" || specifier.endsWith("/finals/db")) {
      return { url: "verify-tsv:finals-db", shortCircuit: true };
    }
    if (specifier === "@/app/account") {
      return { url: "verify-tsv:account", shortCircuit: true };
    }
    if (specifier === "@/lib/chat/access") {
      return { url: "verify-tsv:chat-access", shortCircuit: true };
    }
    if (specifier === "next/navigation") {
      return { url: "verify-tsv:next-navigation", shortCircuit: true };
    }
    if (specifier === "@/components/finals/Appearance") {
      return { url: "verify-tsv:appearance", shortCircuit: true };
    }
    if (specifier === "@/lib/finals/ai-admission") {
      return { url: "verify-tsv:ai-admission", shortCircuit: true };
    }
    if (specifier === "@/lib/worker-context") {
      return { url: "verify-tsv:worker-context", shortCircuit: true };
    }
    if (specifier === "@/db") {
      return { url: "verify-tsv:db", shortCircuit: true };
    }
    const resolved = nextResolve(specifier, context);
    if (resolved.url.endsWith("/lib/finals/db.ts")) {
      return { url: "verify-tsv:finals-db", shortCircuit: true };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    if (url === "verify-tsv:cloudflare-workers") {
      return { format: "module", shortCircuit: true, source: "export const env = {};" };
    }
    if (url === "verify-tsv:finals-db") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class FinalsError extends Error {
            constructor(message, status = 400, headers = undefined) {
              super(message);
              this.status = status;
              this.headers = headers;
            }
          }
          export function isFinalsError(error) {
            return error instanceof FinalsError;
          }
          export function errorResponse(error) {
            return Response.json({ error: String(error) }, { status: error?.status ?? 500 });
          }
          export const config = {};
          export function db() { return globalThis.__TUTOR_SOURCE_TEST__.db(); }
          export function bucket() { return globalThis.__TUTOR_SOURCE_TEST__.bucket(); }
          export function json(value, status = 200) {
            return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
          }
        `,
      };
    }
    if (url === "verify-tsv:account") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function getAccount() { return globalThis.__TUTOR_SOURCE_TEST__.getAccount(); }`,
      };
    }
    if (url === "verify-tsv:chat-access") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function chatAllowed(user) { return globalThis.__TUTOR_SOURCE_TEST__.chatAllowed(user); }`,
      };
    }
    if (url === "verify-tsv:next-navigation") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function notFound() { globalThis.__TUTOR_SOURCE_TEST__.notFound(); }`,
      };
    }
    if (url === "verify-tsv:appearance") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function AppearanceControl() { return null; }`,
      };
    }
    if (url === "verify-tsv:ai-admission") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function admitGuestChatWrite() {}
          export async function admitTutorAccountWrite() {}
          export async function admitProviderCall() { return "call-1"; }
          export async function releaseProviderCall() {}
        `,
      };
    }
    if (url === "verify-tsv:worker-context") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function waitUntil(p) { return p; }
          export function runWithDetachedSupabaseContext(fn) { return fn(); }
          export async function settleCleanup(fn) { return typeof fn === "function" ? fn() : fn; }
        `,
      };
    }
    if (url === "verify-tsv:db") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export function database() { throw new Error("not used"); }`,
      };
    }
    return nextLoad(url, context);
  },
});

const { fileLink } = await import("../lib/chat/retrieval");
const { readAttachment, readAttachmentSource } = await import("../lib/chat/files");
const { chatAction } = await import("../lib/chat/actions");
const { tutorOwner } = await import("../lib/chat/tutor");
const { default: SourcePage, generateMetadata } = await import(
  "../app/chat/source/[thread]/[id]/page"
);

// 1. fileLink unit tests
{
  const threadId = "11111111-1111-4111-8111-111111111111";
  const attId = "22222222-2222-4222-8222-222222222222";
  const chunkId = "33333333-3333-4333-8333-333333333333";

  // 1a. Course Tutor Chat PPTX -> /chat/source/... with course param and slide label
  const pptxLink = fileLink(
    threadId,
    {
      id: attId,
      name: "Renal_Clearance.pptx",
      mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    },
    { id: chunkId, locator: JSON.stringify({ slide: 7 }) },
    "pharmacokinetics",
  );
  assert.equal(
    pptxLink.href,
    `/chat/source/${threadId}/${attId}?chunk=${chunkId}&course=pharmacokinetics`,
    "Course Tutor Chat PPTX chunk routes to /chat/source with course parameter",
  );
  assert.equal(pptxLink.position, " · slide 7");

  // 1b. Course Tutor Chat DOCX -> /chat/source/... with course param and section label
  const docxLink = fileLink(
    threadId,
    {
      id: attId,
      name: "Case_Study.docx",
      mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
    { id: chunkId, locator: JSON.stringify({ section: "Part 2" }) },
    "pharmacokinetics",
  );
  assert.equal(
    docxLink.href,
    `/chat/source/${threadId}/${attId}?chunk=${chunkId}&course=pharmacokinetics`,
    "Course Tutor Chat DOCX chunk routes to /chat/source with course parameter",
  );
  assert.equal(docxLink.position, " · Part 2");

  // 1c. Private Chat DOCX -> /chat/source/... without course param (unchanged)
  const privateDocx = fileLink(
    threadId,
    {
      id: attId,
      name: "Case_Study.docx",
      mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
    { id: chunkId, locator: JSON.stringify({ section: "Part 2" }) },
  );
  assert.equal(
    privateDocx.href,
    `/chat/source/${threadId}/${attId}?chunk=${chunkId}`,
    "Private Chat DOCX chunk keeps /chat/source URL without course param",
  );

  // 1d. Extensionless PDF with application/pdf MIME preserves #page=N and page label
  const extensionlessPdfTutor = fileLink(
    threadId,
    { id: attId, name: "Lecture_14_Handout", mime_type: "application/pdf" },
    { id: chunkId, locator: JSON.stringify({ page: 14 }) },
    "pharmacokinetics",
  );
  assert.equal(
    extensionlessPdfTutor.href,
    `/api/finals/pharmacokinetics/tutor-chat/threads/${threadId}/attachments/${attId}#page=14`,
    "Extensionless PDF in Tutor Chat preserves #page=14",
  );
  assert.equal(extensionlessPdfTutor.position, " · p. 14");

  const extensionlessPdfPrivate = fileLink(
    threadId,
    { id: attId, name: "Lecture_14_Handout", mime_type: "application/pdf; charset=binary" },
    { id: chunkId, locator: JSON.stringify({ page: 14 }) },
  );
  assert.equal(
    extensionlessPdfPrivate.href,
    `/api/chat/threads/${threadId}/attachments/${attId}#page=14`,
    "Extensionless PDF in Private Chat preserves #page=14",
  );
  assert.equal(extensionlessPdfPrivate.position, " · p. 14");

  // 1e. Standard .pdf preserves #page=N
  const namedPdf = fileLink(
    threadId,
    { id: attId, name: "slides.pdf", mime_type: "application/octet-stream" },
    { id: chunkId, locator: JSON.stringify({ page: 3 }) },
    "pharmacokinetics",
  );
  assert.equal(
    namedPdf.href,
    `/api/finals/pharmacokinetics/tutor-chat/threads/${threadId}/attachments/${attId}#page=3`,
  );
  assert.equal(namedPdf.position, " · p. 3");

  // 1f. Image, video, and unchunked attachments stay direct links
  const imageLink = fileLink(
    threadId,
    { id: attId, name: "curve.png", mime_type: "image/png" },
    { id: chunkId, locator: null },
    "pharmacokinetics",
  );
  assert.equal(
    imageLink.href,
    `/api/finals/pharmacokinetics/tutor-chat/threads/${threadId}/attachments/${attId}`,
  );
  const videoLink = fileLink(
    threadId,
    { id: attId, name: "demo.mp4", mime_type: "video/mp4" },
    { id: chunkId, locator: null },
    "pharmacokinetics",
  );
  assert.equal(
    videoLink.href,
    `/api/finals/pharmacokinetics/tutor-chat/threads/${threadId}/attachments/${attId}`,
  );
  const unchunkedLink = fileLink(
    threadId,
    { id: attId, name: "Case_Study.docx", mime_type: "application/octet-stream" },
    undefined,
    "pharmacokinetics",
  );
  assert.equal(
    unchunkedLink.href,
    `/api/finals/pharmacokinetics/tutor-chat/threads/${threadId}/attachments/${attId}`,
  );
}

// Seed SQLite + R2 fixtures for readAttachment, readAttachmentSource, chatAction, and SourcePage
const course = "pharmacokinetics";
const studentAccountId = "student-user-1";
const otherAccountId = "student-user-2";
const privateOwnerId = "owner-user-1";
const guestSessionId = "p2guest:v1:guest-session-abc";

const studentTutorOwner = tutorOwner({ course, user: studentAccountId, guest: false });
const otherTutorOwner = tutorOwner({ course, user: otherAccountId, guest: false });
const guestTutorOwner = tutorOwner({ course, user: guestSessionId, guest: true });

const now = Date.now();
const studentThreadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const guestThreadId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const privateThreadId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function seedThread(id: string, ownerId: string) {
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Test', ?, ?)",
    )
    .run(id, ownerId, now, now);
}

function seedFile(
  id: string,
  threadId: string,
  userId: string,
  name: string,
  mimeType: string,
  bytes: Uint8Array,
) {
  const key = `tutor-chat/${id}`;
  objects.set(key, bytes);
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)",
    )
    .run(id, threadId, userId, name, mimeType, bytes.byteLength, key, now);
}

function seedChunk(id: string, attachmentId: string, content: string, locator: object) {
  sqlite
    .prepare(
      "INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content, locator) VALUES (?, ?, 0, ?, ?)",
    )
    .run(id, attachmentId, content, JSON.stringify(locator));
}

seedThread(studentThreadId, studentTutorOwner);
seedThread(guestThreadId, guestTutorOwner);
seedThread(privateThreadId, privateOwnerId);

// 2. readAttachment MIME-based PDF sniffing & fallback tests
{
  const pdfBytes = new Uint8Array([
    37, 80, 68, 70, 45, 49, 46, 55, 10, 37, 226, 227, 207, 211, 10, 49, 32, 48, 32, 111, 98, 106,
  ]);
  const spoofedBytes = new TextEncoder().encode("<html><script>alert(1)</script></html>");
  const docxBytes = new Uint8Array([80, 75, 3, 4, 20, 0, 6, 0, 8, 0, 0, 0, 33, 0, 1, 2, 3, 4]);

  const extlessPdfId = "10000000-0000-4000-8000-000000000001";
  const spoofedPdfId = "10000000-0000-4000-8000-000000000002";
  const docxId = "10000000-0000-4000-8000-000000000003";

  seedFile(extlessPdfId, studentThreadId, studentTutorOwner, "Renal_Notes", "application/pdf", pdfBytes);
  seedFile(spoofedPdfId, studentThreadId, studentTutorOwner, "Fake_PDF", "application/pdf", spoofedBytes);
  seedFile(
    docxId,
    studentThreadId,
    studentTutorOwner,
    "Study_Guide.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    docxBytes,
  );

  // 2a. Extensionless valid %PDF- served inline as application/pdf
  const inlineRes = await readAttachment(
    new Request(`http://localhost/api/finals/${course}/tutor-chat/threads/${studentThreadId}/attachments/${extlessPdfId}`),
    studentThreadId,
    studentTutorOwner,
    extlessPdfId,
  );
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers.get("Content-Type"), "application/pdf");
  assert.match(inlineRes.headers.get("Content-Disposition") ?? "", /^inline;/);
  assert.deepEqual(new Uint8Array(await inlineRes.arrayBuffer()), pdfBytes);

  // 2b. Extensionless valid %PDF- with Range request served inline as application/pdf
  const rangeRes = await readAttachment(
    new Request(`http://localhost/api/finals/${course}/tutor-chat/threads/${studentThreadId}/attachments/${extlessPdfId}`, {
      headers: { range: "bytes=5-15" },
    }),
    studentThreadId,
    studentTutorOwner,
    extlessPdfId,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("Content-Type"), "application/pdf");
  assert.match(rangeRes.headers.get("Content-Disposition") ?? "", /^inline;/);
  assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), pdfBytes.subarray(5, 16));

  // 2c. Extensionless valid %PDF- with ?download=1 forced to attachment
  const dlRes = await readAttachment(
    new Request(`http://localhost/api/finals/${course}/tutor-chat/threads/${studentThreadId}/attachments/${extlessPdfId}?download=1`),
    studentThreadId,
    studentTutorOwner,
    extlessPdfId,
  );
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get("Content-Type"), "application/octet-stream");
  assert.match(dlRes.headers.get("Content-Disposition") ?? "", /^attachment;/);

  // 2d. Spoofed extensionless PDF lacking %PDF- magic bytes falls back to attachment
  const spoofRes = await readAttachment(
    new Request(`http://localhost/api/finals/${course}/tutor-chat/threads/${studentThreadId}/attachments/${spoofedPdfId}`),
    studentThreadId,
    studentTutorOwner,
    spoofedPdfId,
  );
  assert.equal(spoofRes.status, 200);
  assert.equal(spoofRes.headers.get("Content-Type"), "application/octet-stream");
  assert.match(spoofRes.headers.get("Content-Disposition") ?? "", /^attachment;/);

  // 2e. DOCX stays attachment
  const docxRes = await readAttachment(
    new Request(`http://localhost/api/finals/${course}/tutor-chat/threads/${studentThreadId}/attachments/${docxId}`),
    studentThreadId,
    studentTutorOwner,
    docxId,
  );
  assert.equal(docxRes.status, 200);
  assert.equal(docxRes.headers.get("Content-Type"), "application/octet-stream");
  assert.match(docxRes.headers.get("Content-Disposition") ?? "", /^attachment;/);
}

// 3. readAttachmentSource & chatAction GET .../attachments/<id>/source tests
const studentPptxId = "20000000-0000-4000-8000-000000000001";
const studentChunkId = "30000000-0000-4000-8000-000000000001";
const guestDocxId = "20000000-0000-4000-8000-000000000002";
const guestChunkId = "30000000-0000-4000-8000-000000000002";
const privateDocxId = "20000000-0000-4000-8000-000000000003";
const privateChunkId = "30000000-0000-4000-8000-000000000003";

seedFile(
  studentPptxId,
  studentThreadId,
  studentTutorOwner,
  "Clearance_Deck.pptx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  new TextEncoder().encode("pptx-bytes"),
);
seedChunk(studentChunkId, studentPptxId, "Hepatic clearance depends on Qh and CLint.", { slide: 5 });

seedFile(
  guestDocxId,
  guestThreadId,
  guestTutorOwner,
  "Guest_Notes.docx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  new TextEncoder().encode("docx-bytes"),
);
seedChunk(guestChunkId, guestDocxId, "Bioavailability F compares oral AUC to IV AUC.", { section: "Overview" });

seedFile(
  privateDocxId,
  privateThreadId,
  privateOwnerId,
  "Private_Notes.docx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  new TextEncoder().encode("priv-bytes"),
);
seedChunk(privateChunkId, privateDocxId, "Private excerpt text.", { section: "Intro" });

{
  // 3a. Direct readAttachmentSource for owner & guest
  const studentSource = await readAttachmentSource(studentThreadId, studentTutorOwner, studentPptxId, studentChunkId);
  assert.equal(studentSource.file.name, "Clearance_Deck.pptx");
  assert.equal(studentSource.part?.content, "Hepatic clearance depends on Qh and CLint.");

  const noChunkSource = await readAttachmentSource(studentThreadId, studentTutorOwner, studentPptxId);
  assert.equal(noChunkSource.file.name, "Clearance_Deck.pptx");
  assert.equal(noChunkSource.part, null);

  await assert.rejects(
    () => readAttachmentSource(studentThreadId, otherTutorOwner, studentPptxId, studentChunkId),
    (err: { status?: number }) => err.status === 404,
  );
  await assert.rejects(
    () => readAttachmentSource(studentThreadId, studentTutorOwner, studentPptxId, "missing-chunk"),
    (err: { status?: number }) => err.status === 404,
  );

  // 3b. chatAction GET .../attachments/<id>/source for guest owner
  const guestRes = await chatAction(
    new Request(
      `http://localhost/api/finals/${course}/tutor-chat/threads/${guestThreadId}/attachments/${guestDocxId}/source?chunk=${guestChunkId}`,
      { method: "GET" },
    ),
    ["threads", guestThreadId, "attachments", guestDocxId, "source"],
    guestTutorOwner,
    { course, title: "Pharmacokinetics", user: guestSessionId, guest: true, tier: "guest" },
  );
  assert.equal(guestRes.status, 200);
  assert.equal(guestRes.headers.get("Cache-Control"), "private, no-store");
  const guestJson = (await guestRes.json()) as {
    file: { name: string };
    part: { content: string; locator: string } | null;
  };
  assert.equal(guestJson.file.name, "Guest_Notes.docx");
  assert.equal(guestJson.part?.content, "Bioavailability F compares oral AUC to IV AUC.");

  // 3c. chatAction rejects wrong owner and non-GET methods on /source with 404
  await assert.rejects(
    () =>
      chatAction(
        new Request(
          `http://localhost/api/finals/${course}/tutor-chat/threads/${guestThreadId}/attachments/${guestDocxId}/source?chunk=${guestChunkId}`,
          { method: "GET" },
        ),
        ["threads", guestThreadId, "attachments", guestDocxId, "source"],
        otherTutorOwner,
        { course, title: "Pharmacokinetics", user: otherAccountId, guest: false, tier: "tutor-account" },
      ),
    (err: { status?: number }) => err.status === 404,
  );
  await assert.rejects(
    () =>
      chatAction(
        new Request(
          `http://localhost/api/finals/${course}/tutor-chat/threads/${guestThreadId}/attachments/${guestDocxId}/source`,
          { method: "POST" },
        ),
        ["threads", guestThreadId, "attachments", guestDocxId, "source"],
        guestTutorOwner,
        { course, title: "Pharmacokinetics", user: guestSessionId, guest: true, tier: "guest" },
      ),
    (err: { status?: number }) => err.status === 404,
  );
}

// 4. SourcePage & generateMetadata auth and rendering tests
{
  // 4a. Unknown course slug -> 404 (even if signed in)
  currentAccount = { userId: studentAccountId, allowed: false };
  await assert.rejects(
    () =>
      SourcePage({
        params: Promise.resolve({ thread: studentThreadId, id: studentPptxId }),
        searchParams: Promise.resolve({ chunk: studentChunkId, course: "unknown-course-slug" }),
      }),
    NotFoundSentinel,
    "Unknown course slug must return 404",
  );

  // 4b. Absent course with non-chatAllowed user -> 404
  await assert.rejects(
    () =>
      SourcePage({
        params: Promise.resolve({ thread: privateThreadId, id: privateDocxId }),
        searchParams: Promise.resolve({ chunk: privateChunkId }),
      }),
    NotFoundSentinel,
    "Absent course still requires chatAllowed(user)",
  );

  // 4c. Absent course with chatAllowed user -> Private Chat viewer unchanged
  currentAccount = { userId: privateOwnerId, allowed: true };
  const privateEl = await SourcePage({
    params: Promise.resolve({ thread: privateThreadId, id: privateDocxId }),
    searchParams: Promise.resolve({ chunk: privateChunkId }),
  });
  const privateHtml = renderToStaticMarkup(privateEl as React.ReactElement);
  assert.match(privateHtml, /href="\/chat"/);
  assert.match(privateHtml, /Back to Study Chat/);
  assert.match(privateHtml, /Private source/);
  assert.match(
    privateHtml,
    new RegExp(`href="/api/chat/threads/${privateThreadId}/attachments/${privateDocxId}\\?download=1"`),
  );
  assert.match(privateHtml, /Private excerpt text\./);

  // 4d. Signed-in student (not chatAllowed) viewing their own Course Tutor Chat source
  currentAccount = { userId: studentAccountId, allowed: false };
  const tutorMeta = await generateMetadata({
    params: Promise.resolve({ thread: studentThreadId, id: studentPptxId }),
    searchParams: Promise.resolve({ chunk: studentChunkId, course }),
  });
  assert.equal(tutorMeta.title, "Clearance_Deck.pptx");

  const tutorEl = await SourcePage({
    params: Promise.resolve({ thread: studentThreadId, id: studentPptxId }),
    searchParams: Promise.resolve({ chunk: studentChunkId, course }),
  });
  const tutorHtml = renderToStaticMarkup(tutorEl as React.ReactElement);
  assert.match(tutorHtml, /href="\/courses\/pharmacokinetics\?view=tutor"/);
  assert.match(tutorHtml, /Tutor source/);
  assert.match(tutorHtml, /Clearance_Deck\.pptx/);
  assert.match(tutorHtml, /Slide 5/);
  assert.match(tutorHtml, /Hepatic clearance depends on Qh and CLint\./);
  assert.match(
    tutorHtml,
    new RegExp(
      `href="/api/finals/pharmacokinetics/tutor-chat/threads/${studentThreadId}/attachments/${studentPptxId}\\?download=1"`,
    ),
  );

  // 4e. Another signed-in student cannot view studentAccountId's tutor source -> 404
  currentAccount = { userId: otherAccountId, allowed: false };
  await assert.rejects(
    () =>
      SourcePage({
        params: Promise.resolve({ thread: studentThreadId, id: studentPptxId }),
        searchParams: Promise.resolve({ chunk: studentChunkId, course }),
      }),
    NotFoundSentinel,
    "Different signed-in student must receive 404",
  );

  // 4f. Guest (no account) with valid course -> renders GuestSourceViewer fallback without leaking DB content
  currentAccount = null;
  const guestMeta = await generateMetadata({
    params: Promise.resolve({ thread: guestThreadId, id: guestDocxId }),
    searchParams: Promise.resolve({ chunk: guestChunkId, course }),
  });
  assert.match(String(guestMeta.title), /Tutor Source/);
  assert.doesNotMatch(String(guestMeta.title), /Guest_Notes\.docx/);

  const guestEl = await SourcePage({
    params: Promise.resolve({ thread: guestThreadId, id: guestDocxId }),
    searchParams: Promise.resolve({ chunk: guestChunkId, course }),
  });
  const guestHtml = renderToStaticMarkup(guestEl as React.ReactElement);
  assert.match(guestHtml, /href="\/courses\/pharmacokinetics\?view=tutor"/);
  assert.match(guestHtml, /Loading source excerpt/);
  assert.doesNotMatch(
    guestHtml,
    /Bioavailability F compares oral AUC/,
    "Guest SSR fallback must not leak attachment chunk text before client cookie fetch",
  );
}

console.log(
  "Tutor source viewer & MIME PDF sniffing OK: fileLink routing, extensionless PDF headers/spoof protection, GET /attachments/:id/source auth, and signed-in + guest SourcePage verified.",
);
