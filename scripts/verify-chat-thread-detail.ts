import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";

type CompiledStatement = { query: string; args?: unknown[] };
type BatchRecord = {
  statements: CompiledStatement[];
  results: { results: unknown[]; meta: { changes: number }; success: boolean }[];
};

const benchmarkOnly = process.argv.includes("--benchmark-only");

const pg = new PGlite();
await pg.exec(
  "CREATE ROLE service_role NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;",
);
const studySql = await readFile(
  new URL("../supabase/migrations/202612180002_study.sql", import.meta.url),
  "utf8",
);
await pg.exec(studySql);
const batchMigrationSql = await readFile(
  new URL(
    "../supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
    import.meta.url,
  ),
  "utf8",
);
const studyBatchFnStart = batchMigrationSql.indexOf(
  "create or replace function public.study_batch",
);
assert.ok(studyBatchFnStart >= 0, "study_batch function must exist in migration");
await pg.exec(batchMigrationSql.slice(studyBatchFnStart));

const envState: Record<string, unknown> = {
  SUPABASE_URL: "https://supabase.test",
  SUPABASE_SECRET_KEY: "fixture-secret-key",
  SUPABASE_PUBLISHABLE_KEY: "fixture-publishable-key",
  FINALS_LIVE_AI: "true",
};

const globalFixture = globalThis as typeof globalThis & {
  __threadDetailEnv: Record<string, unknown>;
};
globalFixture.__threadDetailEnv = envState;

const bundled = await build({
  stdin: {
    contents: `
      export { chatAction } from './lib/chat/actions';
      export { threadDetail } from './lib/chat/store';
      export { listAttachments } from './lib/chat/files';
      export { runWithSubrequestBudget, subrequestCount } from './lib/subrequest-budget';
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "thread-detail-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "workers-env",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^@\/lib\/finals\/catalog$/ }, () => ({
          path: "catalog",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/evidence.ts"))
            return { path: "catalog", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^@\/app\/account$/ }, () => ({
          path: "account",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^workers-env$/, namespace: "fixture" }, () => ({
          contents: `
            export const env = new Proxy({}, {
              get: (_, key) => globalThis.__threadDetailEnv[String(key)],
            });
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `
            export const courses = [];
            export const activeCourses = [];
            export const findCourse = () => undefined;
            export const findActiveCourse = () => undefined;
            export const findDocument = () => undefined;
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
          contents: `export const getAccount = async () => null; export const getApiAccount = getAccount;`,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(join(tmpdir(), "verify-thread-detail-"));
const realFetch = globalThis.fetch.bind(globalThis);
let batchRecords: BatchRecord[] = [];
let outboundFetches = 0;

function resetTelemetry() {
  batchRecords = [];
  outboundFetches = 0;
}

try {
  const modulePath = join(tempDir, "bundle.mjs");
  await writeFile(modulePath, bundled.outputFiles[0].text);
  const mod = (await import(modulePath)) as {
    chatAction(
      request: Request,
      path: string[],
      owner: string,
    ): Promise<Response>;
    threadDetail(
      owner: string,
      id: string,
      before?: string,
    ): Promise<Record<string, unknown>>;
    listAttachments(thread: string, user: string): Promise<unknown[]>;
    runWithSubrequestBudget<T>(fn: () => Promise<T>): Promise<T>;
    subrequestCount(): number;
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlString =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlString);
    const bodyText = typeof init?.body === "string" ? init.body : "";
    outboundFetches++;
    if (
      url.hostname === "supabase.test" &&
      url.pathname === "/rest/v1/rpc/study_batch"
    ) {
      const payload = JSON.parse(bodyText || "{}") as {
        statements?: CompiledStatement[];
      };
      const statements = payload.statements ?? [];
      const res = await pg.query<{ out: BatchRecord["results"] }>(
        "select public.study_batch($1::jsonb) as out",
        [JSON.stringify(statements)],
      );
      const out = res.rows[0]?.out ?? [];
      batchRecords.push({ statements, results: out });
      return Response.json(out);
    }
    throw new Error(`Unexpected fetch URL: ${urlString}`);
  }) as typeof fetch;

  async function clearTables() {
    await pg.exec(`
      DELETE FROM chat_quiz_attempts;
      DELETE FROM chat_quizzes;
      DELETE FROM chat_message_reasoning;
      DELETE FROM chat_checkpoints;
      DELETE FROM chat_attachments;
      DELETE FROM chat_runs;
      DELETE FROM chat_messages;
      DELETE FROM chat_threads;
    `);
  }

  async function seedBranch(options: {
    owner: string;
    threadId: string;
    count: number;
    attachmentCount?: number;
    withMetadata?: boolean;
    messageText?: (index: number, role: "user" | "assistant") => string;
    messagePayload?: (index: number, role: "user" | "assistant") => string;
  }) {
    const now = Date.now();
    let parentId: string | null = null;
    const messageIds: string[] = [];

    await pg.query(
      `INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at, head_id, revision, thread_skill_ids, active_run_id, pinned)
       VALUES ($1, $2, $3, $4, $5, NULL, 1, '["skill-1"]', NULL, 0)`,
      [options.threadId, options.owner, `Thread ${options.count}`, now, now],
    );

    for (let i = 0; i < options.count; i++) {
      const id = crypto.randomUUID();
      const role: "user" | "assistant" = i % 2 === 0 ? "user" : "assistant";
      const text = options.messageText
        ? options.messageText(i, role)
        : `Message ${i + 1} (${role}) content for thread detail verification.`;
      const payload = options.messagePayload
        ? options.messagePayload(i, role)
        : "{}";
      await pg.query(
        `INSERT INTO chat_messages (id, thread_id, parent_id, role, created_at, text, status, citations, quiz_eligible, usage, payload)
         VALUES ($1, $2, $3, $4, $5, $6, 'complete', '[]', $7, NULL, $8)`,
        [
          id,
          options.threadId,
          parentId,
          role,
          now + i * 1000,
          text,
          role === "assistant" ? 1 : 0,
          payload,
        ],
      );
      messageIds.push(id);
      parentId = id;
    }

    if (parentId) {
      await pg.query(
        `UPDATE chat_threads SET head_id = $1 WHERE id = $2`,
        [parentId, options.threadId],
      );
    }

    const attachmentCount = options.attachmentCount ?? 0;
    for (let i = 0; i < attachmentCount; i++) {
      const attId = crypto.randomUUID();
      await pg.query(
        `INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, extracted_text, created_at)
         VALUES ($1, $2, $3, $4, 'application/pdf', $5, $6, 'complete', $7, $8)`,
        [
          attId,
          options.threadId,
          options.owner,
          `lecture-${i + 1}.pdf`,
          4096 + i,
          `private-chat/${attId}`,
          `HUGE_EXTRACTED_TEXT_${i}_`.repeat(2000),
          now + i,
        ],
      );
    }

    if (options.withMetadata && messageIds.length >= 2) {
      const assistantId = messageIds[messageIds.length - 1];
      await pg.query(
        `INSERT INTO chat_message_reasoning (message_id, content, summary)
         VALUES ($1, 'Detailed chain of thought', 'Concise summary')`,
        [assistantId],
      );
      const quizId = crypto.randomUUID();
      const quizPayload = JSON.stringify({
        id: quizId,
        title: "Pharmacology Check",
        questions: [
          {
            id: crypto.randomUUID(),
            prompt: "Which receptor mediates bradycardia?",
            choices: ["M2", "Beta-1"],
            answer: 0,
            rationale: "M2 receptors slow SA node firing.",
          },
        ],
        citations: [],
      });
      await pg.query(
        `INSERT INTO chat_quizzes (id, owner_id, thread_id, message_id, payload, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [quizId, options.owner, options.threadId, assistantId, quizPayload, now],
      );
      await pg.query(
        `INSERT INTO chat_quiz_attempts (id, quiz_id, owner_id, payload, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          crypto.randomUUID(),
          quizId,
          options.owner,
          JSON.stringify({ score: 1, total: 1 }),
          now,
        ],
      );
      await pg.query(
        `INSERT INTO chat_checkpoints (id, thread_id, owner_id, message_id, payload, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          crypto.randomUUID(),
          options.threadId,
          options.owner,
          assistantId,
          JSON.stringify({ summary: "Checkpoint summary", inputTokens: 1200 }),
          now,
        ],
      );
    }

    return messageIds;
  }

  async function callThreadGet(
    owner: string,
    threadId: string,
    before?: string,
  ) {
    resetTelemetry();
    const url = before
      ? `https://example.test/api/chat/threads/${threadId}?before=${encodeURIComponent(before)}`
      : `https://example.test/api/chat/threads/${threadId}`;
    const request = new Request(url, { method: "GET" });
    let subrequests = 0;
    const started = performance.now();
    const response = await mod.runWithSubrequestBudget(async () => {
      const res = await mod.chatAction(request, ["threads", threadId], owner);
      subrequests = mod.subrequestCount();
      return res;
    });
    const elapsedMs = performance.now() - started;
    const body = (await response.json()) as Record<string, unknown>;
    return {
      status: response.status,
      body,
      rpcCount: batchRecords.length,
      subrequests,
      outboundFetches,
      elapsedMs,
      batches: batchRecords.slice(),
    };
  }

  // Benchmark: 75-message and 85-message branches with attachments and ?before= pagination.
  {
    await clearTables();
    const owner = "bench-owner";
    const thread75 = crypto.randomUUID();
    const ids75 = await seedBranch({
      owner,
      threadId: thread75,
      count: 75,
      attachmentCount: 3,
      withMetadata: true,
    });
    const initial75 = await callThreadGet(owner, thread75);
    const paged75 = await callThreadGet(owner, thread75, ids75[69]);
    const initial75Stmts = initial75.batches.reduce(
      (sum, b) => sum + b.statements.length,
      0,
    );
    const paged75Stmts = paged75.batches.reduce(
      (sum, b) => sum + b.statements.length,
      0,
    );
    console.log(
      `BENCHMARK initial(75 msgs + 3 attachments): rpcs=${initial75.rpcCount}, stmts=${initial75Stmts}, subrequests=${initial75.subrequests}, ms=${initial75.elapsedMs.toFixed(2)}, messages=${(initial75.body.messages as unknown[]).length}`,
    );
    console.log(
      `BENCHMARK before(75-branch ids[69], 69 older msgs): rpcs=${paged75.rpcCount}, stmts=${paged75Stmts}, subrequests=${paged75.subrequests}, ms=${paged75.elapsedMs.toFixed(2)}, messages=${(paged75.body.messages as unknown[]).length}`,
    );

    const thread85 = crypto.randomUUID();
    const ids85 = await seedBranch({
      owner,
      threadId: thread85,
      count: 85,
      attachmentCount: 3,
      withMetadata: true,
    });
    const initial85 = await callThreadGet(owner, thread85);
    const paged85 = await callThreadGet(owner, thread85, ids85[5]);
    const initial85Stmts = initial85.batches.reduce(
      (sum, b) => sum + b.statements.length,
      0,
    );
    const paged85Stmts = paged85.batches.reduce(
      (sum, b) => sum + b.statements.length,
      0,
    );
    console.log(
      `BENCHMARK initial(85 msgs + 3 attachments): rpcs=${initial85.rpcCount}, stmts=${initial85Stmts}, subrequests=${initial85.subrequests}, ms=${initial85.elapsedMs.toFixed(2)}, messages=${(initial85.body.messages as unknown[]).length}`,
    );
    console.log(
      `BENCHMARK before(85-branch ids[5], 5 older msgs): rpcs=${paged85.rpcCount}, stmts=${paged85Stmts}, subrequests=${paged85.subrequests}, ms=${paged85.elapsedMs.toFixed(2)}, messages=${(paged85.body.messages as unknown[]).length}`,
    );
    if (benchmarkOnly) {
      await pg.close();
      process.exit(0);
    }
  }

  // 1. Empty thread: 1 study_batch RPC, 1 subrequest, exact shape.
  {
    await clearTables();
    const owner = "owner-empty";
    const threadId = crypto.randomUUID();
    await seedBranch({ owner, threadId, count: 0, attachmentCount: 0 });
    const res = await callThreadGet(owner, threadId);
    assert.equal(res.status, 200);
    assert.equal(res.rpcCount, 1, "empty thread must issue exactly 1 study_batch RPC");
    assert.equal(res.subrequests, 1, "empty thread must use exactly 1 Worker subrequest");
    assert.equal((res.body.messages as unknown[]).length, 0);
    assert.equal((res.body.branches as unknown[]).length, 0);
    assert.equal((res.body.checkpoints as unknown[]).length, 0);
    assert.equal((res.body.attachments as unknown[]).length, 0);
    assert.equal(res.body.older, false);
  }

  // 2. Active 75-message branch with attachments, reasoning, quiz, checkpoint:
  //    1 study_batch RPC, reasoning/quiz joined in CTE, no duplicate owned(), no extracted_text.
  {
    await clearTables();
    const owner = "owner-75";
    const threadId = crypto.randomUUID();
    const ids = await seedBranch({
      owner,
      threadId,
      count: 75,
      attachmentCount: 3,
      withMetadata: true,
    });
    const res = await callThreadGet(owner, threadId);
    assert.equal(res.status, 200);
    assert.equal(res.rpcCount, 1, "75-message branch must issue exactly 1 study_batch RPC");
    assert.equal(res.subrequests, 1, "75-message branch must use exactly 1 Worker subrequest");

    const messages = res.body.messages as {
      id: string;
      parentId: string | null;
      reasoning?: string;
      reasoningSummary?: string;
      quiz?: { title: string; attempt: { score: number } };
    }[];
    assert.equal(messages.length, 75, "all 75 messages returned in single pass");
    assert.equal(messages[0].id, ids[0], "oldest message first (chronological)");
    assert.equal(messages[74].id, ids[74], "newest message last (chronological)");
    assert.equal(messages[74].reasoning, "Detailed chain of thought");
    assert.equal(messages[74].reasoningSummary, "Concise summary");
    assert.equal(messages[74].quiz?.title, "Pharmacology Check");
    assert.equal(messages[74].quiz?.attempt?.score, 1);
    assert.equal(res.body.older, false);
    assert.equal((res.body.branches as unknown[]).length, 75);
    assert.equal((res.body.checkpoints as unknown[]).length, 1);
    const attachments = res.body.attachments as Record<string, unknown>[];
    assert.equal(attachments.length, 3);
    assert.deepEqual(
      Object.keys(attachments[0]).sort(),
      ["createdAt", "id", "mimeType", "name", "size", "status"],
    );

    // Regression: single RPC contains joined reasoning/quiz CTE and no second batch.
    assert.equal(res.batches.length, 1, "must complete in a single study_batch RPC");
    const allQueries = res.batches.flatMap((b) => b.statements.map((s) => s.query));
    assert.ok(
      allQueries.some(
        (q) =>
          /\bWITH\s+RECURSIVE\s+branch\b/i.test(q) &&
          /\bLEFT\s+JOIN\s+chat_message_reasoning\b/i.test(q) &&
          /\bLEFT\s+JOIN\s+chat_quizzes\b/i.test(q) &&
          /\bLEFT\s+JOIN\s+chat_quiz_attempts\b/i.test(q),
      ),
      "branch CTE must LEFT JOIN reasoning, quizzes, and quiz attempts",
    );
    // Regression: no statement selects * or extracted_text from chat_attachments.
    const attQueries = allQueries.filter((q) => /\bchat_attachments\b/i.test(q));
    assert.equal(attQueries.length, 1, "exactly one chat_attachments query");
    assert.ok(
      !/SELECT\s+\*/i.test(attQueries[0]) && !/extracted_text/i.test(attQueries[0]),
      `chat_attachments query must not select * or extracted_text: ${attQueries[0]}`,
    );
    // Regression: no duplicate standalone owned() check on GET /threads/:id.
    const ownedChecks = allQueries.filter((q) =>
      /^\s*SELECT\s+id\s+FROM\s+chat_threads\s+WHERE/i.test(q),
    );
    assert.equal(ownedChecks.length, 0, "GET /threads/:id must not run standalone owned() checks");
  }

  // 3. ?before= pagination on an 85-message branch:
  //    initial returns 80 msgs with older=true in 1 RPC;
  //    ?before=<ids[5]> returns 5 older msgs (with metadata) and older=false in 1 RPC (3 statements, no UPDATE/branch-tree/checkpoints/attachments);
  //    ?before=<ids[0]> (root) returns 0 msgs with older=false in 1 RPC (3 statements).
  {
    await clearTables();
    const owner = "owner-85";
    const threadId = crypto.randomUUID();
    const ids = await seedBranch({
      owner,
      threadId,
      count: 85,
      attachmentCount: 1,
      withMetadata: true,
    });
    // Attach reasoning + quiz + attempt to an older assistant message (ids[1]) to verify joined metadata on ?before= pages.
    const olderAssistantId = ids[1];
    await pg.query(
      `INSERT INTO chat_message_reasoning (message_id, content, summary)
       VALUES ($1, 'Older reasoning', 'Older summary')`,
      [olderAssistantId],
    );
    const olderQuizId = crypto.randomUUID();
    await pg.query(
      `INSERT INTO chat_quizzes (id, owner_id, thread_id, message_id, payload, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        olderQuizId,
        owner,
        threadId,
        olderAssistantId,
        JSON.stringify({
          id: olderQuizId,
          title: "Older Quiz",
          questions: [
            {
              id: crypto.randomUUID(),
              prompt: "Older prompt?",
              choices: ["A", "B"],
              answer: 0,
              rationale: "A is right.",
            },
          ],
          citations: [],
        }),
        Date.now(),
      ],
    );
    await pg.query(
      `INSERT INTO chat_quiz_attempts (id, quiz_id, owner_id, payload, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        crypto.randomUUID(),
        olderQuizId,
        owner,
        JSON.stringify({ score: 1, total: 1 }),
        Date.now(),
      ],
    );

    const initial = await callThreadGet(owner, threadId);
    assert.equal(initial.rpcCount, 1);
    assert.equal(initial.subrequests, 1);
    const initialMsgs = initial.body.messages as { id: string }[];
    assert.equal(initialMsgs.length, 80, "CTE depth<79 caps page at 80 messages");
    assert.equal(initialMsgs[0].id, ids[5]);
    assert.equal(initialMsgs[79].id, ids[84]);
    assert.equal(initial.body.older, true, "older=true when parent exists before page");

    const olderPage = await callThreadGet(owner, threadId, ids[5]);
    assert.equal(olderPage.rpcCount, 1, "before pagination must issue exactly 1 study_batch RPC");
    assert.equal(olderPage.subrequests, 1, "before pagination must use exactly 1 Worker subrequest");
    const olderQueries = olderPage.batches[0].statements.map((s) => s.query);
    assert.equal(
      olderQueries.length,
      3,
      `before pagination must execute exactly 3 SQL statements, got ${olderQueries.length}`,
    );
    assert.ok(
      olderQueries.every((q) => !/^\s*UPDATE\b/i.test(q)),
      `before pagination must not run UPDATE reconciliation queries: ${olderQueries.join(" | ")}`,
    );
    assert.ok(
      olderQueries.every((q) => !/\bLIMIT\s+1000\b/i.test(q)),
      `before pagination must not run 1,000-row branch-tree query: ${olderQueries.join(" | ")}`,
    );
    assert.ok(
      olderQueries.every((q) => !/\bchat_checkpoints\b/i.test(q)),
      `before pagination must not query chat_checkpoints: ${olderQueries.join(" | ")}`,
    );
    assert.ok(
      olderQueries.every((q) => !/\bchat_attachments\b/i.test(q)),
      `before pagination must not query chat_attachments: ${olderQueries.join(" | ")}`,
    );
    const olderMsgs = olderPage.body.messages as {
      id: string;
      reasoning?: string;
      reasoningSummary?: string;
      quiz?: { title: string; attempt: { score: number } };
    }[];
    assert.equal(olderMsgs.length, 5);
    assert.equal(olderMsgs[0].id, ids[0]);
    assert.equal(olderMsgs[1].id, olderAssistantId);
    assert.equal(olderMsgs[1].reasoning, "Older reasoning");
    assert.equal(olderMsgs[1].reasoningSummary, "Older summary");
    assert.equal(olderMsgs[1].quiz?.title, "Older Quiz");
    assert.equal(olderMsgs[1].quiz?.attempt?.score, 1);
    assert.equal(olderMsgs[4].id, ids[4]);
    assert.equal(olderPage.body.older, false, "older=false when page starts at root");
    assert.deepEqual(olderPage.body.branches, []);
    assert.deepEqual(olderPage.body.checkpoints, []);
    assert.deepEqual(olderPage.body.attachments, []);

    const beforeRoot = await callThreadGet(owner, threadId, ids[0]);
    assert.equal(beforeRoot.rpcCount, 1, "before=root completes in 1 RPC");
    assert.equal(
      beforeRoot.batches[0].statements.length,
      3,
      "before=root executes 3 statements",
    );
    assert.equal((beforeRoot.body.messages as unknown[]).length, 0);
    assert.equal(beforeRoot.body.older, false);
  }

  // 4. Exact 404 behavior & owner isolation (never runs RPC 2, never leaks other user's rows).
  {
    await clearTables();
    const owner = "owner-real";
    const otherOwner = "owner-other";
    const threadId = crypto.randomUUID();
    const otherThreadId = crypto.randomUUID();
    await seedBranch({ owner, threadId, count: 4, attachmentCount: 2, withMetadata: true });
    const otherIds = await seedBranch({ owner: otherOwner, threadId: otherThreadId, count: 2 });

    // Missing thread
    resetTelemetry();
    await assert.rejects(
      () => mod.threadDetail(owner, crypto.randomUUID()),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            (err as { status?: number }).status === 404 &&
            (err as { message?: string }).message === "Chat not found.",
        ),
    );
    assert.equal(batchRecords.length, 1, "missing thread fails after RPC 1 without RPC 2");

    // Unowned thread: must throw 404 and all RPC 1 reads must return 0 rows
    resetTelemetry();
    await assert.rejects(
      () => mod.threadDetail(otherOwner, threadId),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            (err as { status?: number }).status === 404 &&
            (err as { message?: string }).message === "Chat not found.",
        ),
    );
    assert.equal(batchRecords.length, 1, "unowned thread fails after RPC 1 without RPC 2");
    for (const result of batchRecords[0].results) {
      assert.equal(
        result.results.length,
        0,
        "unowned thread RPC 1 must not return any rows from another user's thread",
      );
    }

    // Missing before ID (random UUID and another thread's message ID)
    for (const badBefore of [crypto.randomUUID(), otherIds[0]]) {
      resetTelemetry();
      await assert.rejects(
        () => mod.threadDetail(owner, threadId, badBefore),
        (err: unknown) =>
          Boolean(
            err &&
              typeof err === "object" &&
              (err as { status?: number }).status === 404 &&
              (err as { message?: string }).message === "Message not found.",
          ),
      );
      assert.equal(batchRecords.length, 1, "missing before ID fails after RPC 1 without RPC 2");
    }
  }

  // 5. Exact 1_500_000 byte truncation with studyContext accounting & keeping >= 1 message.
  {
    await clearTables();
    const owner = "owner-bytes";
    const threadId = crypto.randomUUID();
    // Each message is ~400,000 chars -> ~800,000 bytes (UTF-16 * 2).
    // Msg 0 (user): 300k text
    // Msg 1 (assistant): 300k text (600k bytes)
    // Msg 2 (user with studyContext): 100k text + 350k studyContext + 89 wrapper = 450,089 chars -> 900,178 bytes
    // Walking from newest (Msg 2 -> Msg 1 -> Msg 0):
    //   Msg 2: 900,178 <= 1,500,000 -> kept
    //   Msg 1: 900,178 + 600,000 = 1,500,178 > 1,500,000 -> STOP!
    // So only Msg 2 is kept, older=true, and Msg 2's text is NOT mutated with studyContext wrapper.
    const ids = await seedBranch({
      owner,
      threadId,
      count: 3,
      messageText: (i) => (i === 2 ? "u".repeat(100_000) : "x".repeat(300_000)),
      messagePayload: (i) =>
        i === 2
          ? JSON.stringify({
              studyContext: { label: "Slide 1", context: "s".repeat(350_000) },
            })
          : "{}",
    });
    const res = await callThreadGet(owner, threadId);
    assert.equal(res.rpcCount, 1);
    const msgs = res.body.messages as {
      id: string;
      text: string;
      studyContext?: { label: string; context: string };
    }[];
    assert.equal(msgs.length, 1, "studyContext bytes push 2nd message over 1_500_000 byte cap");
    assert.equal(msgs[0].id, ids[2]);
    assert.equal(msgs[0].text.length, 100_000, "message text must not be mutated with studyContext wrapper");
    assert.equal(msgs[0].studyContext?.context.length, 350_000);
    assert.equal(res.body.older, true, "truncated branch sets older=true");

    // Single oversized message (> 1_500_000 bytes) is still kept.
    await clearTables();
    const oversizedThread = crypto.randomUUID();
    const oversizedIds = await seedBranch({
      owner,
      threadId: oversizedThread,
      count: 2,
      messageText: (i) => (i === 1 ? "z".repeat(800_000) : "small"),
    });
    const oversizedRes = await callThreadGet(owner, oversizedThread);
    assert.equal(oversizedRes.rpcCount, 1);
    const oversizedMsgs = oversizedRes.body.messages as { id: string }[];
    assert.equal(oversizedMsgs.length, 1, "always keeps at least one message even if > 1_500_000 bytes");
    assert.equal(oversizedMsgs[0].id, oversizedIds[1]);
    assert.equal(oversizedRes.body.older, true);
  }

  // 6. Post-reconciliation activeRunId and status visibility within RPC 1.
  {
    await clearTables();
    const owner = "owner-reconcile";
    const threadId = crypto.randomUUID();
    const ids = await seedBranch({ owner, threadId, count: 2 });
    const assistantId = ids[1];
    const runId = crypto.randomUUID();
    const staleAt = Date.now() - 200_000;
    await pg.query(
      `UPDATE chat_messages SET status = 'pending' WHERE id = $1`,
      [assistantId],
    );
    await pg.query(
      `INSERT INTO chat_runs (id, thread_id, owner_id, assistant_id, status, created_at, updated_at, model, effort, payload)
       VALUES ($1, $2, $3, $4, 'running', $5, $5, 'deepseek', 'low', '{}')`,
      [runId, threadId, owner, assistantId, staleAt],
    );
    await pg.query(
      `UPDATE chat_threads SET active_run_id = $1 WHERE id = $2`,
      [runId, threadId],
    );

    const res = await callThreadGet(owner, threadId);
    assert.equal(res.rpcCount, 1);
    const thread = res.body.thread as { activeRunId: string | null };
    const msgs = res.body.messages as { id: string; status: string }[];
    assert.equal(thread.activeRunId, null, "stale activeRunId must be reconciled to null in RPC 1");
    assert.equal(
      msgs.find((m) => m.id === assistantId)?.status,
      "interrupted",
      "stale pending assistant message must be reconciled to interrupted in RPC 1",
    );
  }

  // 7. Standalone GET /threads/:id/attachments keeps owned() check and 6-column projection.
  {
    await clearTables();
    const owner = "owner-att";
    const threadId = crypto.randomUUID();
    await seedBranch({ owner, threadId, count: 1, attachmentCount: 2 });

    resetTelemetry();
    const list = await mod.listAttachments(threadId, owner);
    assert.equal(list.length, 2);
    const attSql = batchRecords.flatMap((b) => b.statements.map((s) => s.query));
    assert.ok(
      attSql.some((q) => /SELECT id FROM chat_threads WHERE id =/i.test(q)),
      "standalone listAttachments keeps owned() check",
    );
    const selectAtt = attSql.find((q) => /FROM chat_attachments/i.test(q)) ?? "";
    assert.ok(
      !/SELECT\s+\*/i.test(selectAtt) && !/extracted_text/i.test(selectAtt),
      `standalone listAttachments uses 6-column projection: ${selectAtt}`,
    );

    await assert.rejects(
      () => mod.listAttachments(threadId, "wrong-owner"),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            (err as { status?: number }).status === 404,
        ),
    );
  }

  // 8. Lightweight message eligibility endpoint returns no answer keys or message body.
  {
    await clearTables();
    const owner = "owner-eligibility";
    const threadId = crypto.randomUUID();
    const ids = await seedBranch({
      owner,
      threadId,
      count: 2,
      withMetadata: true,
    });
    const assistantId = ids[1];
    const callEligibility = async (caller: string, thread: string, message: string) => {
      resetTelemetry();
      const request = new Request(
        `https://example.test/api/chat/threads/${thread}/messages/${message}`,
        { method: "GET" },
      );
      try {
        const response = await mod.runWithSubrequestBudget(() =>
          mod.chatAction(request, ["threads", thread, "messages", message], caller),
        );
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      } catch (error) {
        return {
          status: (error as { status?: number }).status ?? 500,
          body: {},
        };
      }
    };
    const eligible = await callEligibility(owner, threadId, assistantId);
    assert.equal(eligible.status, 200);
    assert.deepEqual(
      Object.keys(eligible.body).sort(),
      ["id", "pending", "quizEligible", "status"],
      "eligibility endpoint must expose only lightweight status fields",
    );
    assert.equal(eligible.body.id, assistantId);
    assert.equal(eligible.body.status, "complete");
    assert.equal(eligible.body.quizEligible, true);
    assert.equal(eligible.body.pending, false);
    assert.ok(
      !JSON.stringify(eligible.body).includes("M2"),
      "eligibility payload must not leak quiz answer keys or rationale",
    );

    await pg.query(
      "UPDATE chat_messages SET quiz_eligible = NULL WHERE id = $1",
      [assistantId],
    );
    const pending = await callEligibility(owner, threadId, assistantId);
    assert.equal(pending.status, 200);
    assert.equal(pending.body.pending, true);
    assert.equal(pending.body.quizEligible, false);

    const wrongOwner = await callEligibility("other-owner", threadId, assistantId);
    assert.equal(wrongOwner.status, 404, "eligibility endpoint enforces thread ownership");
    const missing = await callEligibility(owner, threadId, crypto.randomUUID());
    assert.equal(missing.status, 404, "eligibility endpoint returns 404 for unknown messages");
  }

  // 9. PATCH /threads/:id persists threadSkillIds with UUID/limit validation and owner scoping.
  {
    await clearTables();
    const owner = "owner-thread-skills";
    const threadId = crypto.randomUUID();
    await seedBranch({ owner, threadId, count: 2 });

    const callThreadPatch = async (
      caller: string,
      thread: string,
      payload: Record<string, unknown>,
    ) => {
      resetTelemetry();
      const request = new Request(
        `https://example.test/api/chat/threads/${thread}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      try {
        const response = await mod.runWithSubrequestBudget(() =>
          mod.chatAction(request, ["threads", thread], caller),
        );
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      } catch (error) {
        return {
          status: (error as { status?: number }).status ?? 500,
          body: {},
        };
      }
    };

    const skillA = crypto.randomUUID();
    const skillB = crypto.randomUUID();
    const updated = await callThreadPatch(owner, threadId, {
      threadSkillIds: [skillA, skillB, skillA],
    });
    assert.equal(updated.status, 200);
    const updatedThread = updated.body.thread as {
      threadSkillIds: string[];
      revision: number;
    };
    assert.deepEqual(
      updatedThread.threadSkillIds,
      [skillA, skillB],
      "PATCH /threads/:id persists deduplicated threadSkillIds",
    );
    assert.equal(updatedThread.revision, 2, "PATCH increments thread revision");

    const fetched = await callThreadGet(owner, threadId);
    assert.deepEqual(
      (fetched.body.thread as { threadSkillIds: string[] }).threadSkillIds,
      [skillA, skillB],
      "GET /threads/:id returns persisted threadSkillIds",
    );

    // Patching another field preserves existing threadSkillIds.
    const renamed = await callThreadPatch(owner, threadId, {
      title: "Updated title",
    });
    assert.equal(renamed.status, 200);
    assert.deepEqual(
      (renamed.body.thread as { threadSkillIds: string[] }).threadSkillIds,
      [skillA, skillB],
      "PATCH without threadSkillIds leaves threadSkillIds unchanged",
    );

    // Clearing threadSkillIds with an empty array persists [].
    const cleared = await callThreadPatch(owner, threadId, {
      threadSkillIds: [],
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(
      (cleared.body.thread as { threadSkillIds: string[] }).threadSkillIds,
      [],
      "PATCH with empty threadSkillIds clears stored skills",
    );

    // Invalid UUID and >50 items are rejected with 400.
    const badUuid = await callThreadPatch(owner, threadId, {
      threadSkillIds: ["not-a-uuid"],
    });
    assert.equal(badUuid.status, 400, "invalid UUID in threadSkillIds is rejected");
    const tooMany = await callThreadPatch(owner, threadId, {
      threadSkillIds: Array.from({ length: 51 }, () => crypto.randomUUID()),
    });
    assert.equal(tooMany.status, 400, "more than 50 threadSkillIds is rejected");

    // Owner scoping rejects updates from another owner.
    const wrongOwnerPatch = await callThreadPatch("other-owner", threadId, {
      threadSkillIds: [skillA],
    });
    assert.equal(wrongOwnerPatch.status, 404, "PATCH enforces thread ownership");
    const afterWrongOwner = await callThreadGet(owner, threadId);
    assert.deepEqual(
      (afterWrongOwner.body.thread as { threadSkillIds: string[] }).threadSkillIds,
      [],
      "failed cross-owner PATCH does not modify threadSkillIds",
    );
  }

  console.log("All threadDetail 1-RPC, ownership, pagination, byte-cap, reconciliation, PATCH threadSkillIds, and attachment checks passed.");
} finally {
  globalThis.fetch = realFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
