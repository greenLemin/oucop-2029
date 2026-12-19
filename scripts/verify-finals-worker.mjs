import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

const origin = process.env.FINALS_TEST_ORIGIN ?? "http://127.0.0.1:4173";
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  throw Error("Use a loopback Worker with isolated D1 and R2.");
const course = "pharmacy-practice-iii";
const base = origin + "/api/finals/" + course;
const admin = origin + "/api/finals-admin";
const data = JSON.parse(
  await readFile(
    new URL("../data/pharmacy-practice-iii.json", import.meta.url),
    "utf8",
  ),
);
const headersFor = (user) =>
  user
    ? {
        "oai-authenticated-user-id": user,
        "oai-authenticated-user-email": user + "@sites.test",
      }
    : {};
const learner = "finals-test-" + crypto.randomUUID();
const owner = "finals-test";

async function get(path, user = learner) {
  const response = await fetch(path, { headers: headersFor(user) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
async function post(action, user = learner) {
  const response = await fetch(base, {
    method: "POST",
    headers: { ...headersFor(user), "Content-Type": "application/json" },
    body: JSON.stringify(action),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.get("Content-Type")?.includes("ndjson")
    ? response.text()
    : response.json();
}

assert.equal((await fetch(base + "?view=review")).status, 401);
assert.equal(
  (await fetch(admin, { headers: headersFor(learner) })).status,
  403,
);
assert.equal((await fetch(base + "/file/does-not-exist")).status, 404);
assert.equal(
  (await fetch(origin + "/downloads/pdf/PK%20Practice%20Exam%204%20V1.pdf"))
    .status,
  404,
);

for (const [version, questions] of Object.entries(data.exams)) {
  const id = crypto.randomUUID();
  const created = await post({ action: "start", id, version, mode: "exam" });
  assert.equal(created.total, 50);
  assert.ok(
    created.questions.every(
      (question) => !("answer" in question) && !("rationale" in question),
    ),
  );
  assert.deepEqual(created.feedback, {});
  assert.equal(
    (
      await fetch(base + "?view=attempt&id=" + id, {
        headers: headersFor("different-user"),
      })
    ).status,
    404,
  );
  let attempt = created;
  for (const [index, question] of questions.entries()) {
    attempt = await post({
      action: "save",
      id,
      revision: attempt.revision,
      qid: question.id,
      answer:
        index === 0
          ? ["A", "B", "C", "D"].find((letter) => letter !== question.answer)
          : question.answer,
      ...(index === 0 ? { flagged: true } : {}),
      cursor: index,
    });
    assert.deepEqual(attempt.feedback, {});
  }
  assert.equal((await get(base + "?view=attempt&id=" + id)).cursor, 49);
  const final = await post({
    action: "submit",
    id,
    revision: attempt.revision,
  });
  assert.equal(final.score, 49, version);
  assert.equal(
    final.feedback[questions[0].id].rationale,
    questions[0].rationale,
  );
  assert.equal(final.feedback[questions[0].id].answer, questions[0].answer);
  assert.ok(final.objectives.length > 0);
  assert.equal(
    (await post({ action: "submit", id, revision: attempt.revision }))
      .submittedAt,
    final.submittedAt,
  );
}
const queue = await get(base + "?view=review");
assert.equal(queue.items.length, 5);
assert.ok(queue.items.every((item) => item.missed && item.flagged));
const mixed = await post({
  action: "start",
  id: crypto.randomUUID(),
  mode: "study",
  focus: "mixed",
});
const question = mixed.questions[0].id;
const answer = await post({
  action: "save",
  id: mixed.id,
  revision: mixed.revision,
  qid: question,
  answer: "A",
  check: true,
});
assert.equal(answer.feedback[question].response, "A");
assert.ok(answer.feedback[question].rationale);

const chatId = crypto.randomUUID();
const turnId = crypto.randomUUID();
const turn = {
  action: "send",
  chatId,
  turnId,
  runId: crypto.randomUUID(),
  mode: "ask",
  text: "zzzzunmatchablex9",
};
assert.match(await post(turn), /No matching course material/);
assert.match(
  await post({ ...turn, runId: crypto.randomUUID() }),
  /No matching course material/,
);
assert.equal((await get(base + "?view=chat&id=" + chatId)).messages.length, 2);
assert.equal(
  (
    await fetch(base + "?view=chat&id=" + chatId, {
      headers: headersFor("different-user"),
    })
  ).status,
  404,
);
const matches = await get(base + "?view=materials&q=steroid%20ointment");
assert.ok(matches.matches.length);
assert.ok(
  matches.matches.every(
    ({ source }) => !source.documentId.startsWith("practice-v"),
  ),
);

const originalFolder = process.env.FINALS_TEST_PDF_DIR;
if (originalFolder) {
  const mismatched = await fetch(admin + "?file=top-drugs", {
    method: "POST",
    headers: { ...headersFor(owner), "Content-Type": "application/pdf" },
    body: "wrong",
  });
  assert.equal(mismatched.status, 400);
  for (const file of data.documents) {
    const bytes = await readFile(join(originalFolder, file.relativePath));
    const upload = await fetch(admin + "?file=" + file.id, {
      method: "POST",
      headers: { ...headersFor(owner), "Content-Type": "application/pdf" },
      body: bytes,
    });
    assert.equal(upload.status, 200, await upload.text());
    const retrieved = await fetch(base + "/file/" + file.id, {
      headers: headersFor(learner),
    });
    assert.equal(retrieved.status, 200);
    assert.equal(retrieved.headers.get("Content-Type"), "application/pdf");
    assert.equal(
      createHash("sha256")
        .update(Buffer.from(await retrieved.arrayBuffer()))
        .digest("hex"),
      file.sha256,
    );
  }
  const status = await get(admin, owner);
  assert.equal(status.files.filter(({ available }) => available).length, 30);
  assert.equal((await get(base + "?view=review")).items.length, 5);
}
console.log(
  "Worker checks passed for all five live-shaped exam flows, separate accounts, review, tutor replay" +
    (originalFolder ? " and all 30 PDF uploads/downloads." : "."),
);
