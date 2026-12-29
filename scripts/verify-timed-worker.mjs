import assert from "node:assert/strict";
import { authCookie, createSupabaseWorkerFixture } from "./lib/supabase-worker-fixture.mjs";

const fixture = await createSupabaseWorkerFixture();
const { worker, sqlite } = fixture;
const course = "pharmacokinetics";
const user = "timed-fixture";
const cookieHeader = { Cookie: authCookie(user) };
const postHeaders = {
  "Content-Type": "application/json",
  Origin: "http://localhost",
  "Sec-Fetch-Site": "same-origin",
  ...cookieHeader,
};

async function call(query = "", payload) {
  const res = await worker.dispatchFetch("http://localhost/api/finals/" + course + query, {
    method: payload ? "POST" : "GET",
    headers: payload ? postHeaders : cookieHeader,
    body: payload && JSON.stringify(payload),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

try {
  const id = crypto.randomUUID();
  let exam = await call("", { action: "start", id, version: "V1", mode: "exam", minutes: 1 });
  assert.ok(Math.abs(exam.serverTime - Date.now()) < 5000);
  const launcher = async () => (await worker.dispatchFetch("http://localhost/", { headers: cookieHeader })).text();
  const coursePage = async () => (await worker.dispatchFetch("http://localhost/courses/" + course, { headers: cookieHeader })).text();
  const firstLaunch = await launcher();
  assert.match(firstLaunch, /Continue studying/);
  assert.ok(firstLaunch.includes("?view=practice&amp;attempt=" + id));
  assert.match(firstLaunch, /remaining/);

  const another = crypto.randomUUID();
  const anotherResponse = await worker.dispatchFetch("http://localhost/api/finals/public-health-policy", {
    method: "POST",
    headers: postHeaders,
    body: JSON.stringify({ action: "start", id: another, version: "V1", mode: "exam" }),
  });
  assert.equal(anotherResponse.status, 200, await anotherResponse.clone().text());
  const hiddenCourseLaunch = await launcher();
  assert.ok(!hiddenCourseLaunch.includes("/courses/public-health-policy?view=practice&amp;attempt=" + another));
  assert.ok(hiddenCourseLaunch.includes("/courses/" + course + "?view=practice&amp;attempt=" + id));

  const activeAnother = crypto.randomUUID();
  const activeAnotherResponse = await worker.dispatchFetch("http://localhost/api/finals/pharmacy-practice-iii", {
    method: "POST",
    headers: postHeaders,
    body: JSON.stringify({ action: "start", id: activeAnother, version: "V1", mode: "exam" }),
  });
  assert.equal(activeAnotherResponse.status, 200, await activeAnotherResponse.clone().text());
  assert.ok((await launcher()).includes("/courses/pharmacy-practice-iii?view=practice&amp;attempt=" + activeAnother));

  const written = exam.questions.find((q) => q.fields?.length);
  const answer = { [written.fields[0].id]: "123" };
  sqlite.prepare("UPDATE finals_attempts SET deadline=? WHERE id=?").run(Date.now() - 100, id);
  const gracePage = await coursePage();
  assert.doesNotMatch(gracePage, /Time ended/);
  assert.doesNotMatch(gracePage, /Resume exam/);
  let denied = await call("", { action: "save", id, revision: exam.revision, qid: written.id, answer });
  assert.equal(denied.answers[written.id], undefined, "ordinary edits close at deadline");
  const finalSyncAck = await call("", { action: "save", id, revision: exam.revision, finalSync: true, qid: written.id, answer });
  assert.equal(finalSyncAck.kind, "ack");
  assert.equal(finalSyncAck.qid, written.id);
  assert.deepEqual(finalSyncAck.answer, answer, "written final sync accepted");
  const mc = exam.questions.find((q) => !q.fields?.length);
  denied = await call("", { action: "save", id, revision: finalSyncAck.revision, finalSync: true, qid: mc.id, answer: { bogus: "A" } });
  assert.equal(denied.answers[mc.id], undefined, "multiple choice cannot be changed during grace");
  const conflict = await call("", {
    action: "save",
    id,
    revision: finalSyncAck.revision - 1,
    finalSync: true,
    qid: written.id,
    answer: { [written.fields[0].id]: "456" },
  });
  assert.deepEqual(conflict.answers[written.id], answer, "conflict returns latest revision");
  const updatedAck = await call("", {
    action: "save",
    id,
    revision: conflict.revision,
    finalSync: true,
    qid: written.id,
    answer: { [written.fields[0].id]: "456" },
  });
  assert.equal(updatedAck.kind, "ack");
  assert.equal(updatedAck.answer[written.fields[0].id], "456");

  sqlite.prepare("UPDATE finals_attempts SET deadline=? WHERE id=?").run(Date.now() - 3000, id);
  // Place the expired attempt behind more than one page of open history.
  sqlite.prepare("UPDATE finals_attempts SET updated_at=1 WHERE id=?").run(id);
  for (let i = 0; i < 32; i++) {
    await call("", { action: "start", id: crypto.randomUUID(), version: "V1", mode: "exam" });
  }
  const expiredPage = await coursePage();
  assert.match(expiredPage, /Time ended/);
  assert.match(expiredPage, /View results/);
  const queue = await call("?view=review");
  assert.ok(queue.items.some((q) => q.attemptId === id), "review finalizes expired attempts");
  exam = await call("?view=attempt&id=" + id);
  assert.ok(exam.submittedAt);
  assert.equal(exam.answers[written.id][written.fields[0].id], "456");

  const manualId = crypto.randomUUID();
  const manual = await call("", { action: "start", id: manualId, version: "V1", mode: "exam", minutes: 1 });
  assert.ok(
    (await call("", { action: "submit", id: manualId, revision: manual.revision })).submittedAt,
    "manual early submission remains available",
  );
  assert.doesNotMatch(
    await coursePage(),
    /Time ended/,
    "recent manually submitted exams are not reported as expired",
  );

  const makeCalculation = (calculationFocus) =>
    call("", {
      action: "start",
      id: crypto.randomUUID(),
      calculationFocus,
      mode: "exam",
      minutes: 1,
    });
  let calculations = await makeCalculation("Vancomycin");
  const again = await makeCalculation("Vancomycin");
  assert.equal(calculations.total, 3);
  assert.equal(calculations.mode, "study");
  assert.equal(calculations.deadline, null);
  assert.ok(calculations.questions.every((q) => q.fields?.length && !("expected" in q.fields[0])));
  assert.ok(again.questions.every((q) => !calculations.questions.some((previous) => previous.stem === q.stem)));
  assert.deepEqual((await call("?view=attempt&id=" + calculations.id)).questions, calculations.questions);
  const keyRow = sqlite.prepare("SELECT state FROM finals_attempts WHERE id=?").get(calculations.id);
  const [problem] = JSON.parse(keyRow.state).snapshot;
  const checkedAck = await call("", {
    action: "save",
    id: calculations.id,
    revision: calculations.revision,
    qid: problem.id,
    answer: { result: problem.fields[0].expected + " " + problem.fields[0].unit },
    check: true,
  });
  assert.equal(checkedAck.kind, "ack");
  assert.equal(checkedAck.feedback.correct, true);
  assert.ok(checkedAck.feedback.sources.length > 0);
  await call("", { action: "submit", id: calculations.id, revision: checkedAck.revision });
  const retry = await call("", {
    action: "start",
    id: crypto.randomUUID(),
    mode: "study",
    sourceAttemptId: calculations.id,
  });
  assert.deepEqual(
    retry.questions.map(({ id: qid }) => qid),
    calculations.questions.slice(1).map(({ id: qid }) => qid),
  );
  console.log("Timed attempts, launcher resume, and PK calculation drill regression checks passed.");
} finally {
  await fixture.dispose();
}
