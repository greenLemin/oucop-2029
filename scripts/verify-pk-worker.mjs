import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const origin = process.env.FINALS_TEST_ORIGIN ?? "http://127.0.0.1:4173";
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  throw new Error("Run against the isolated loopback Worker.");
const root = origin + "/api/finals/";
const pk = "pharmacokinetics";
const pp = "pharmacy-practice-iii";
const user = "pk-test-" + crypto.randomUUID();
const headers = {
  "oai-authenticated-user-id": user,
  "oai-authenticated-user-email": user + "@sites.test",
};
const data = JSON.parse(
  await readFile(
    new URL("../data/pharmacokinetics.json", import.meta.url),
    "utf8",
  ),
);
const body = (action) => ({
  method: "POST",
  headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify(action),
});
async function call(path = "", options = { headers }) {
  const response = await fetch(root + pk + path, options);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

assert.equal((await fetch(root + pk + "?view=attempts")).status, 401);
for (const [version, questions] of Object.entries(data.exams)) {
  const id = crypto.randomUUID();
  let attempt = await call(
    "",
    body({ action: "start", id, version, mode: "exam", minutes: 120 }),
  );
  assert.equal(attempt.total, 34);
  assert.equal(attempt.answered, 0);
  assert.equal(attempt.deadline - attempt.createdAt, 120 * 60_000);
  assert.ok(
    attempt.questions.every(
      (q) =>
        !q.answer &&
        !q.answerText &&
        q.fields?.every((f) => !f.expected && !f.accepted) !== false,
    ),
  );

  for (const [cursor, question] of questions.entries()) {
    const correct = question.fields?.length
      ? Object.fromEntries(
          question.fields.map(({ id, expected }) => [id, expected]),
        )
      : question.answer;
    if (cursor === 20) {
      const first = question.fields[0];
      const partial = { [first.id]: first.expected };
      attempt = await call(
        "",
        body({
          action: "save",
          id,
          revision: attempt.revision,
          qid: question.id,
          cursor,
          answer: partial,
        }),
      );
      assert.equal(attempt.answered, 20);
      assert.deepEqual(
        (await call("?view=attempt&id=" + id)).answers[question.id],
        partial,
      );
      assert.equal(
        (await fetch(root + pp + "?view=attempt&id=" + id, { headers })).status,
        404,
      );
    }
    const answer =
      version === "V1" && cursor === 20
        ? { ...correct, [question.fields[0].id]: "999999" }
        : correct;
    attempt = await call(
      "",
      body({
        action: "save",
        id,
        revision: attempt.revision,
        qid: question.id,
        cursor,
        answer,
      }),
    );
    assert.deepEqual(attempt.feedback, {});
  }
  assert.equal(attempt.answered, 34);
  const graded = await call(
    "",
    body({ action: "submit", id, revision: attempt.revision }),
  );
  assert.equal(graded.score, version === "V1" ? 33 : 34);
  const fields = graded.feedback[questions[20].id].fieldResults;
  assert.ok(fields[1].correct);
  assert.equal(fields[0].correct, version !== "V1");
}

const queue = await call("?view=review");
assert.equal(queue.items.length, 1);
assert.equal(queue.items[0].id, data.exams.V1[20].id);
const id = crypto.randomUUID();
const study = await call(
  "",
  body({ action: "start", id, version: "V1", mode: "study" }),
);
const written = data.exams.V1[20];
const first = written.fields[0];
const partialStudySave = {
  action: "save",
  id,
  revision: study.revision,
  qid: written.id,
  answer: { [first.id]: first.expected, unknown: "discard" },
};
const incomplete = await fetch(
  root + pk,
  body({ ...partialStudySave, check: true }),
);
assert.equal(incomplete.status, 400);
assert.match((await incomplete.json()).error, /complete every answer field/i);
const savedStudy = await call("", body(partialStudySave));
assert.deepEqual(savedStudy.answers[written.id], {
  [first.id]: first.expected,
});
assert.equal(savedStudy.answered, 0);
const complete = Object.fromEntries(
  written.fields.map(({ id, expected }) => [id, expected]),
);
const feedback = await call(
  "",
  body({
    ...partialStudySave,
    revision: savedStudy.revision,
    answer: { ...complete, unknown: "discard" },
    check: true,
  }),
);
assert.deepEqual(feedback.answers[written.id], complete);
assert.ok(
  feedback.feedback[written.id].fieldResults.every(({ correct }) => correct),
);
assert.equal(feedback.answered, 1);

if (process.env.FINALS_TEST_PROVIDER_FREE === "1") {
  assert.equal(
    (await call("?view=chats")).available,
    false,
    "Use a Worker without an AI key for this fixture",
  );
  const tutor = async (action, payload) => {
    const response = await fetch(
      root + pk,
      body({
        action: "send",
        chatId: crypto.randomUUID(),
        turnId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
        text: "",
        mode: action,
        ...payload,
      }),
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text.trim().split("\n").at(-1));
  };
  const courseMatches = await call("?view=materials&q=Vd");
  assert.ok(
    courseMatches.matches.some(({ text }) => /\bVd\b/i.test(text)),
    "Two-letter Materials search reaches retrieval",
  );
  const { chat: quiz } = await tutor("quiz", { topic: "Vancomycin" });
  const quizMessage = quiz.messages.at(-1);
  assert.equal(quizMessage.items.length, 3);
  const { prompt, options, sources, ...hidden } = quizMessage.items[0];
  assert.deepEqual(sources, []);
  assert.deepEqual(
    hidden,
    {},
    "The scored answer, rationale, and question ID stay hidden until checking",
  );
  const bank = Object.values(data.exams)
    .flat()
    .find(({ stem }) => stem === prompt);
  assert.ok(
    bank &&
      bank.objectiveIds.some((id) =>
        data.objectives.some(
          (item) => item.id === id && item.topic === "Vancomycin",
        ),
      ),
  );
  const choice = options.indexOf(bank.options["ABCD".indexOf(bank.answer)]);
  const checked = await call(
    "",
    body({
      action: "gradeTutor",
      chatId: quiz.id,
      messageId: quizMessage.id,
      index: 0,
      choice,
    }),
  );
  const gradedItem = checked.messages.at(-1).items[0];
  assert.equal(gradedItem.answer, choice);
  assert.equal(gradedItem.explanation, bank.rationale);
  assert.ok(gradedItem.sources[0].documentId.endsWith("-key"));
  assert.equal(
    (await call("?view=chat&id=" + quiz.id)).messages.at(-1).items[0].selected,
    choice,
  );

  const noGrade = await tutor("explain", {
    attemptId: study.id,
    qid: study.questions[0].id,
  });
  assert.match(noGrade.error, /grade this question/i);
  const { chat: explanation } = await tutor("explain", {
    attemptId: study.id,
    qid: written.id,
  });
  const reply = explanation.messages.at(-1);
  assert.equal(reply.status, "unavailable");
  assert.equal(reply.graded.question.id, written.id);
  assert.equal(reply.graded.feedback.rationale, written.rationale);
  assert.equal(
    reply.graded.feedback.rationaleSource.documentId,
    "practice-v1-key",
  );
  assert.deepEqual(
    reply.graded.feedback.fieldResults,
    feedback.feedback[written.id].fieldResults,
  );

  for (const course of [pk, pp]) {
    const url = root + course + "/custom-exams";
    const builderId = crypto.randomUUID();
    const start = await fetch(
      url,
      body({
        action: "create",
        id: builderId,
        title: "Provider-free practice",
        settings: {
          total: 2,
          multipleChoice: 0,
          calculations: 2,
          mode: "study",
          focus: { kind: "all" },
        },
      }),
    );
    assert.equal(start.status, 503, await start.clone().text());
    assert.match(
      (await start.json()).error,
      /start preset practice or open a saved exam/i,
    );
  }
  console.log(
    "Provider-free Worker checks passed for short search, quiz grading, graded explanations and the preset-practice fallback.",
  );
}
console.log(
  "PK Worker verified all 170 live-shaped responses, per-part feedback, saved drafts, and cross-course isolation.",
);
