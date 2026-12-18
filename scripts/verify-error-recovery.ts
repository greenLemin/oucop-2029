import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatChatRunError,
  parseRetryAfterSeconds,
  ProviderError,
  readChatJson,
  type ChatRequestError,
} from "../lib/chat/errors";
import {
  effectiveQuestionAnswer,
  reconcilePendingChoice,
  resolvePendingAnswer,
} from "../lib/finals/exam-recovery";

async function verifyChatErrorParsing() {
  // 1. HTML error page should not leak raw JSON SyntaxError
  const htmlRes = new Response("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>", {
    status: 502,
    headers: { "Content-Type": "text/html", "Retry-After": "12" },
  });
  await assert.rejects(
    () => readChatJson(htmlRes, "Could not start response"),
    (err: unknown) => {
      const e = err as ChatRequestError;
      assert.equal(e.message, "Sign in or reload the Site to continue.");
      assert.equal(e.status, 502);
      assert.equal(e.retryAfterSeconds, 12);
      return true;
    },
  );

  // 2. Empty 200 body should surface unreadable response error
  const emptyOk = new Response("", { status: 200, headers: { "Content-Type": "application/json" } });
  await assert.rejects(
    () => readChatJson(emptyOk),
    (err: unknown) => {
      assert.equal((err as Error).message, "The Site returned an unreadable response. Try again.");
      return true;
    },
  );

  // 3. 204 No Content returns empty object
  const noContent = new Response(null, { status: 204 });
  assert.deepEqual(await readChatJson(noContent), {});

  // 4. JSON error with Retry-After header and error message
  const rateLimited = new Response(JSON.stringify({ error: "Too many requests" }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "30" },
  });
  await assert.rejects(
    () => readChatJson(rateLimited, "Could not start response"),
    (err: unknown) => {
      const e = err as ChatRequestError;
      assert.equal(e.message, "Too many requests");
      assert.equal(e.status, 429);
      assert.equal(e.retryAfterSeconds, 30);
      return true;
    },
  );
}

function verifyRetryAfterFormatting() {
  const now = Date.UTC(2026, 4, 1, 12, 0, 0);
  assert.equal(parseRetryAfterSeconds("15", now), 15);
  assert.equal(parseRetryAfterSeconds("0", now), undefined);
  assert.equal(parseRetryAfterSeconds("not-a-date", now), undefined);
  assert.equal(
    parseRetryAfterSeconds(new Date(now + 25_000).toUTCString(), now),
    25,
  );

  assert.equal(
    formatChatRunError(new ProviderError("chat_http", 429, "JSON", 15)),
    "OU is busy. Try again in 15 seconds.",
  );
  assert.equal(
    formatChatRunError(new ProviderError("chat_http", 429, "JSON", 1)),
    "OU is busy. Try again in 1 second.",
  );
  assert.equal(
    formatChatRunError(new ProviderError("chat_http", 429, "JSON", 120)),
    "OU is busy. Try again in about 2 minutes.",
  );
  assert.equal(
    formatChatRunError(new ProviderError("chat_http", 429, "JSON")),
    "OU is busy. Try again shortly.",
  );
}

function verifyMcqRetryState() {
  const baseAttempt = { answers: { q1: "A" as const }, submittedAt: null };
  const pending = { qid: "q1", answer: "C" as const };

  // Unsaved MCQ selection resolves as pending answer and overrides displayed answer
  assert.deepEqual(resolvePendingAnswer(baseAttempt, undefined, pending), {
    qid: "q1",
    answer: "C",
  });
  assert.equal(effectiveQuestionAnswer(baseAttempt.answers, "q1", undefined, pending), "C");

  // Once server confirms choice, pending choice clears
  const confirmed = reconcilePendingChoice(
    pending,
    { answers: { q1: "C" }, submittedAt: null },
    "q1",
    false,
  );
  assert.equal(confirmed, undefined);

  // Server submittedAt clears pending choice
  const submitted = reconcilePendingChoice(
    pending,
    { answers: { q1: "A" }, submittedAt: 1_700_000_000_000 },
    "q1",
    true,
  );
  assert.equal(submitted, undefined);

  // Device revision conflict (mismatch without submittedAt) clears pending choice
  const conflicted = reconcilePendingChoice(
    pending,
    { answers: { q1: "B" }, submittedAt: null },
    "q1",
    true,
  );
  assert.equal(conflicted, undefined);

  // Written draft also resolves as pending answer
  const writtenPending = resolvePendingAnswer(
    { answers: { q2: { dose: "5" } }, submittedAt: null },
    { qid: "q2", values: { dose: "10" } },
    undefined,
  );
  assert.deepEqual(writtenPending, { qid: "q2", answer: { dose: "10" } });
}

function verifyRecoveryUiContracts() {
  const root = process.cwd();
  const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

  const routeError = read("app/error.tsx");
  const routeErrorSurface = read("components/finals/RouteErrorSurface.tsx");
  assert.match(routeError, /"use client"/);
  assert.match(routeError, /RouteErrorSurface/);
  assert.match(routeError, /reset=\{reset\}/);
  assert.match(routeError, /All courses/);
  assert.match(routeError, /exitHref="\/"/);
  assert.match(routeErrorSurface, /"use client"/);
  assert.match(routeErrorSurface, /Try again/);
  assert.match(routeErrorSurface, /reset\(\)/);

  const globalError = read("app/global-error.tsx");
  assert.match(globalError, /"use client"/);
  assert.match(globalError, /<html\b/);
  assert.match(globalError, /<body\b/);
  assert.match(globalError, /Try again/);
  assert.match(globalError, /href="\/"/);

  const guestMerge = read("components/finals/GuestMerge.tsx");
  assert.match(guestMerge, /setStudyError\(/, "GuestMerge must record importStudy() rejections in state");
  assert.match(guestMerge, /if \(force\) await runStudyImport\(\)/, "GuestMerge must re-run importStudy() in run(true)");
  assert.match(guestMerge, /import-banner is-error/, "GuestMerge must render a visible error banner");
  assert.match(guestMerge, /Retry sync/, "GuestMerge must render a visible Retry sync button");
  assert.doesNotMatch(guestMerge, /<details\b/, "GuestMerge must not hide sync error recovery inside <details>");

  const exam = read("components/finals/Exam.tsx");
  assert.match(exam, /addEventListener\("online"/, "Exam must listen for window online events");
  assert.match(exam, /pendingAnswer && !expired/, "Exam Retry save must support both written drafts and pending MCQs");

  const composer = read("components/chat/ChatComposer.tsx");
  assert.match(composer, /chat-error-retry/, "ChatComposer must render an inline retry button");
  assert.match(composer, /retryAfterSeconds/, "ChatComposer must respect Retry-After cooldowns");
}

await verifyChatErrorParsing();
verifyRetryAfterFormatting();
verifyMcqRetryState();
verifyRecoveryUiContracts();
console.log("Error recovery verification checks passed.");
