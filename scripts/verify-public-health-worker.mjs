import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "public-health-fixture" },
  r2Buckets: ["BUCKET"],
});

const course = "public-health-policy";
const url = "http://localhost/api/finals/" + course;
const identity = {
  "oai-authenticated-user-id": "public-health-test",
  "oai-authenticated-user-email": "public-health-test@sites.test",
};
const outsider = {
  "oai-authenticated-user-id": "public-health-outsider",
  "oai-authenticated-user-email": "public-health-outsider@sites.test",
};
const data = JSON.parse(
  await readFile(
    new URL("../data/" + course + ".json", import.meta.url),
    "utf8",
  ),
);

async function call(query = "", payload, headers = identity, expected = 200) {
  const response = await worker.dispatchFetch(
    url + query,
    payload
      ? {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : { headers },
  );
  assert.equal(response.status, expected, await response.clone().text());
  return response.json();
}

try {
  const db = await worker.getD1Database("DB");
  const migrationDir = new URL("../drizzle/", import.meta.url);
  for (const file of (await readdir(migrationDir))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const sql = await readFile(new URL(file, migrationDir), "utf8");
    for (const statement of sql
      .split("--> statement-breakpoint")
      .map((value) => value.trim())
      .filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }

  assert.deepEqual(Object.keys(data.exams), ["V1", "V2", "V3", "V4", "V5"]);
  assert.equal(data.documents.length, 16);
  assert.equal(
    data.documents.find(({ id }) => id === "public-health-final-notes")?.pages,
    30,
  );
  await call("?view=attempts", undefined, {}, 401);
  assert.equal(
    (await worker.dispatchFetch(url + "/file/practice-v1-key")).status,
    404,
  );

  for (const [version, questions] of Object.entries(data.exams)) {
    assert.equal(questions.length, 50);
    const id = crypto.randomUUID();
    let attempt = await call("", {
      action: "start",
      id,
      version,
      mode: "exam",
    });
    assert.equal(attempt.total, 50);
    assert.ok(
      attempt.questions.every(
        (question) =>
          question.options.length === 5 &&
          !("answer" in question) &&
          !("rationale" in question),
      ),
    );
    await call("?view=attempt&id=" + id, undefined, outsider, 404);

    for (const [cursor, question] of questions.entries()) {
      attempt = await call("", {
        action: "save",
        id,
        revision: attempt.revision,
        qid: question.id,
        cursor,
        answer: question.answer,
        ...(cursor === 24 ? { flagged: true } : {}),
      });
      if (cursor === 24) {
        const resumed = await call("?view=attempt&id=" + id);
        assert.deepEqual(resumed.answers[question.id], question.answer);
        assert.ok(resumed.flags.includes(question.id));
        assert.deepEqual(resumed.feedback, {});
      }
    }

    const graded = await call("", {
      action: "submit",
      id,
      revision: attempt.revision,
    });
    const misses = Object.values(graded.feedback)
      .filter(({ correct }) => !correct)
      .map(({ id: qid }) => qid);
    assert.equal(graded.score, 50, version + " misses " + misses.join(", "));
    assert.ok(Object.values(graded.feedback).every(({ correct }) => correct));
    assert.ok(
      Object.values(graded.feedback).every(({ sources }) =>
        sources.some(
          ({ documentId }) =>
            documentId === "practice-" + version.toLowerCase() + "-key",
        ),
      ),
    );
    console.log(version + " scored 50/50 with its paired five-choice key.");
  }

  console.log(
    "Public Health worker verified hidden keys, account isolation, reload, flags, and A-E grading.",
  );
} finally {
  await worker.dispose();
}
