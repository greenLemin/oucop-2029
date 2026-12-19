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
  d1Databases: { DB: "health-fixture" },
  r2Buckets: ["BUCKET"],
});
const course = "pharmaceutical-care-i-health-module";
const url = "http://localhost/api/finals/" + course;
const identity = {
  "oai-authenticated-user-id": "health-test",
  "oai-authenticated-user-email": "health-test@sites.test",
};
const outsider = {
  "oai-authenticated-user-id": "outsider",
  "oai-authenticated-user-email": "outsider@sites.test",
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
  assert.deepEqual(
    Object.keys(data.exams),
    Array.from({ length: 10 }, (_, i) => "V" + (i + 1)),
  );
  assert.equal(data.documents.length, 44);
  await call("?view=attempts", undefined, {}, 401);
  assert.equal(
    (await worker.dispatchFetch(url + "/file/practice-v1-key")).status,
    404,
  );
  const figure = data.exams.V1.find(({ figures }) => figures?.length)
    .figures[0];
  const figureUrl = url + "/file/" + figure.documentId + "?figure=" + figure.id;
  const figureResponse = await worker.dispatchFetch(figureUrl, {
    headers: identity,
    redirect: "manual",
  });
  assert.equal(figureResponse.status, 307);
  assert.match(
    figureResponse.headers.get("Location"),
    /^\/finals\/figures\/.+\.webp$/,
  );

  for (const [version, questions] of Object.entries(data.exams)) {
    assert.equal(questions.length, 65);
    assert.equal(
      questions.filter(({ fields }) => fields?.length).length,
      Number(version.slice(1)) > 5 ? 10 : 5,
    );
    const id = crypto.randomUUID();
    let attempt = await call("", {
      action: "start",
      id,
      version,
      mode: "exam",
    });
    assert.equal(attempt.total, 65);
    assert.ok(
      attempt.questions.every(
        (question) =>
          !question.answer &&
          !question.rationale &&
          !question.fields?.some((field) => "expected" in field),
      ),
    );
    for (const [cursor, question] of questions.entries()) {
      const answer = question.fields?.length
        ? Object.fromEntries(
            question.fields.map(({ id, expected }) => [id, expected]),
          )
        : question.answer;
      assert.ok(answer, version + " Q" + question.number);
      attempt = await call("", {
        action: "save",
        id,
        revision: attempt.revision,
        qid: question.id,
        cursor,
        answer,
        ...(cursor === 31 ? { flagged: true } : {}),
      });
      if (cursor === 31) {
        await call("?view=attempt&id=" + id, undefined, outsider, 404);
        const resumed = await call("?view=attempt&id=" + id);
        assert.deepEqual(resumed.answers[question.id], answer);
        assert.ok(resumed.flags.includes(question.id));
        assert.deepEqual(resumed.feedback, {});
      }
    }
    const graded = await call("", {
      action: "submit",
      id,
      revision: attempt.revision,
    });
    assert.equal(graded.score * 2, 130);
    assert.ok(Object.values(graded.feedback).every(({ correct }) => correct));
    console.log(version + " scored 130/130 with its paired key.");
  }
  const version = "V3";
  const id = crypto.randomUUID();
  const { revision } = await call("", {
    action: "start",
    id,
    version,
    mode: "study",
  });
  const question = data.exams[version][60];
  const field = question.fields[0];
  const attempted = await call("", {
    action: "save",
    id,
    revision,
    qid: question.id,
    answer: { [field.id]: String(Number(field.expected) + 0.001) },
    check: true,
  });
  assert.equal(attempted.feedback[question.id].correct, false);
  assert.equal(
    attempted.feedback[question.id].rationaleSource.documentId,
    "practice-v3-key",
  );
  console.log(
    "Health worker verified hidden keys, account isolation, reload, flags, and precise numeric grading.",
  );
} finally {
  await worker.dispose();
}
