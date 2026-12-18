import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";

type BucketEntry = {
  body: string;
};

const bucketStore = new Map<string, BucketEntry>();

const mockEnv = {
  SUPABASE_URL: "https://supabase.test.invalid",
  SUPABASE_SECRET_KEY: "test-secret-key",
  COURSE_PDFS: {
    async head(key: string) {
      return bucketStore.has(key) ? { key } : null;
    },
    async get(key: string) {
      const entry = bucketStore.get(key);
      if (!entry) return null;
      return {
        async text() {
          return entry.body;
        },
      };
    },
  },
};

(globalThis as Record<string, unknown>).__MOCK_CF_ENV__ = mockEnv;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "mock:cloudflare-workers", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const env = globalThis.__MOCK_CF_ENV__;",
      };
    }
    return nextLoad(url, context);
  },
});

const { Statement, stripNulBytes } = await import("../db/index");
const { importCorpus } = await import("../lib/finals/corpus");
const { FinalsError } = await import("../lib/finals/db");
const { indexTextAttachment, saveExtractedPages } = await import(
  "../lib/chat/files"
);

type RpcCall = {
  rpc: string;
  body: Record<string, unknown>;
};

const rpcCalls: RpcCall[] = [];
const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const match = /\/rest\/v1\/rpc\/([^?]+)/.exec(url);
  if (!match) {
    throw new Error(`Unexpected fetch in test: ${url}`);
  }
  const rpc = match[1];
  const rawBody = typeof init?.body === "string" ? init.body : "";
  const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
  rpcCalls.push({ rpc, body });

  if (rpc === "study_batch") {
    const statements = (body.statements ?? []) as Array<{ query: string; args: unknown[] }>;
    const results = statements.map((stmt) => {
      if (
        stmt.query.startsWith("SELECT id FROM chat_threads") ||
        stmt.query.startsWith("SELECT id FROM chat_attachments")
      ) {
        return { results: [{ id: stmt.args[0] }], meta: { changes: 1 }, success: true };
      }
      return { results: [], meta: { changes: 1 }, success: true };
    });
    return new Response(JSON.stringify(results), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (rpc === "replace_corpus") {
    return new Response(JSON.stringify(null), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  throw new Error(`Unhandled RPC in test: ${rpc}`);
}) as typeof fetch;

function sha256Hex(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

try {
  // 1. stripNulBytes unit checks
  assert.equal(stripNulBytes("hello\u0000world"), "helloworld");
  assert.equal(stripNulBytes("hello\u0000world", " "), "hello world");
  assert.equal(stripNulBytes("\u0000\u0000\u0000"), "");
  assert.equal(stripNulBytes("clean text 123"), "clean text 123");

  // 2. Statement.compile() strips NUL bytes from strings but preserves binary 0x00 bytes
  const binaryView = new Uint8Array([0x00, 0x41, 0x00, 0xff]);
  const binaryBuffer = new Uint8Array([0x00, 0x10, 0x00]).buffer;
  const compiled = new Statement(
    "INSERT INTO chat_attachment_chunks (id, content, raw_view, raw_buf, ordinal, empty) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind("chunk\u0000-1", "alpha\u0000beta", binaryView, binaryBuffer, 42, null)
    .compile();

  assert.deepEqual(compiled.args, [
    "chunk-1",
    "alphabeta",
    [0, 65, 0, 255],
    [0, 16, 0],
    42,
    null,
  ]);

  // 3. importCorpus sanitizes NUL bytes in page.text with spaces before hashing and RPC
  const docSha = "a".repeat(64);
  const courseData = {
    course: { id: "test-course", name: "Test Course" },
    documents: [
      {
        id: "doc-1",
        title: "Lecture 1",
        file: "lecture-1.pdf",
        kind: "lecture",
        group: "Unit 1",
        pages: 2,
        bytes: 1024,
        sha256: docSha,
      },
    ],
    pages: [],
    objectives: [],
    exams: {},
    drills: [],
  } as unknown as Parameters<typeof importCorpus>[0]["data"];

  const corpusWithNul = {
    course: "test-course",
    documents: [{ id: "doc-1", sha256: docSha, pages: 2 }],
    pages: [
      {
        documentId: "doc-1",
        page: 1,
        text: "Drug\u0000clearance\u0000notes",
        purpose: "teaching" as const,
      },
      {
        documentId: "doc-1",
        page: 2,
        text: "Clean page text",
        purpose: "teaching" as const,
      },
    ],
  };

  const expectedSanitizedCorpus = {
    ...corpusWithNul,
    pages: [
      { ...corpusWithNul.pages[0], text: "Drug clearance notes" },
      { ...corpusWithNul.pages[1], text: "Clean page text" },
    ],
  };

  rpcCalls.length = 0;
  const importResult = await importCorpus(
    { course: "test-course", data: courseData },
    new Request("https://example.test/api/corpus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(corpusWithNul),
    }),
  );

  assert.equal(importResult.documents, 1);
  assert.equal(importResult.pages, 2);
  assert.equal(
    importResult.revision,
    sha256Hex(JSON.stringify(expectedSanitizedCorpus)),
  );
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].rpc, "replace_corpus");
  const sentItems = rpcCalls[0].body.items as Array<{ text: string }>;
  assert.equal(sentItems[0].text, "Drug clearance notes");
  assert.equal(sentItems[1].text, "Clean page text");
  assert.ok(sentItems.every((item) => !item.text.includes("\u0000")));

  // 3b. importCorpus with customOnly rejects a corpus whose only text is NUL bytes
  bucketStore.set(`finals/test-course/doc-1/${docSha}.pdf`, { body: "%PDF" });
  const nulOnlyCorpus = {
    course: "test-course",
    documents: [{ id: "doc-1", sha256: docSha, pages: 2 }],
    pages: [
      {
        documentId: "doc-1",
        page: 1,
        text: "\u0000\u0000\u0000",
        purpose: "teaching" as const,
      },
      {
        documentId: "doc-1",
        page: 2,
        text: "",
        purpose: "noncontent" as const,
      },
    ],
  };

  rpcCalls.length = 0;
  await assert.rejects(
    () =>
      importCorpus(
        { course: "test-course", data: courseData, customOnly: true },
        new Request("https://example.test/api/corpus", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(nulOnlyCorpus),
        }),
      ),
    (error: unknown) =>
      error instanceof FinalsError &&
      error.message === "The course index must contain searchable teaching material.",
  );
  assert.equal(rpcCalls.length, 0);

  // 4. saveExtractedPages strips NUL bytes from page.content and page.locator.section
  rpcCalls.length = 0;
  await saveExtractedPages(
    "att-1",
    "thread-1",
    "user-1",
    [
      {
        content: "Slide\u0000body\u0000text",
        locator: { page: 3, section: "Sec\u0000tion\u0000A" },
      },
      {
        content: "Second\u0000page",
        locator: { slide: 4 },
      },
    ],
    0,
    true,
  );

  assert.equal(rpcCalls.length, 3); // owned thread + SELECT attachment + batch INSERT/UPDATE
  const batchStatements = rpcCalls[2].body.statements as Array<{
    query: string;
    args: unknown[];
  }>;
  assert.equal(batchStatements.length, 3);
  assert.equal(batchStatements[0].args[3], "Slidebodytext");
  assert.deepEqual(JSON.parse(String(batchStatements[0].args[4])), {
    page: 3,
    section: "SectionA",
  });
  assert.equal(batchStatements[1].args[3], "Secondpage");
  assert.deepEqual(JSON.parse(String(batchStatements[1].args[4])), { slide: 4 });
  assert.ok(!JSON.stringify(batchStatements).includes("\\u0000"));

  // 5. indexTextAttachment strips NUL bytes before chunking
  rpcCalls.length = 0;
  bucketStore.set("chat/att-text.txt", {
    body: "Line 1\u0000Line 2\u0000End",
  });
  const textStatus = await indexTextAttachment(
    "att-text",
    "chat/att-text.txt",
    "notes.txt",
  );
  assert.equal(textStatus, "ready");
  assert.equal(rpcCalls.length, 1);
  const textBatch = rpcCalls[0].body.statements as Array<{
    query: string;
    args: unknown[];
  }>;
  assert.equal(textBatch.length, 2); // 1 chunk INSERT + 1 status UPDATE
  assert.equal(textBatch[0].args[3], "Line 1Line 2End");
  assert.ok(!JSON.stringify(textBatch).includes("\\u0000"));

  // 5b. indexTextAttachment produces zero chunk rows for NUL-only files
  rpcCalls.length = 0;
  bucketStore.set("chat/att-nul-only.txt", {
    body: "\u0000\u0000\u0000\u0000",
  });
  const nulOnlyStatus = await indexTextAttachment(
    "att-nul-only",
    "chat/att-nul-only.txt",
    "empty.txt",
  );
  assert.equal(nulOnlyStatus, "ready");
  assert.equal(rpcCalls.length, 1);
  const nulOnlyBatch = rpcCalls[0].body.statements as Array<{
    query: string;
    args: unknown[];
  }>;
  assert.equal(nulOnlyBatch.length, 1); // Only status UPDATE, zero chunk INSERTs
  assert.match(nulOnlyBatch[0].query, /^UPDATE chat_attachments SET status='ready'/);

  console.log("verify-nul-sanitization: all checks passed");
} finally {
  globalThis.fetch = originalFetch;
}
