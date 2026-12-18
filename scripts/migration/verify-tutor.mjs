import assert from "node:assert/strict";
const origin = process.argv[2];
if (!/^https:\/\/[a-z0-9-]+-oucop-2029\.jacobalmeida200211\.workers\.dev$/.test(origin))
  throw Error("Preview URL required");
const api = origin + "/api/finals/pharmacokinetics/tutor-chat/";
let cookie = "";
async function call(path, body, method = body ? "POST" : "GET") {
  const r = await fetch(api + path, {
    method,
    headers: { cookie, origin, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  cookie =
    r.headers
      .getSetCookie()
      .find((x) => x.startsWith("p2_finals_guest="))
      ?.split(";")[0] ?? cookie;
  if (!r.ok) throw Error(r.status + " " + (await r.text()).slice(0, 135));
  return r;
}
const thread = (await (await call("threads", { title: "Tutor verification" })).json()).thread;
const path = "threads/" + thread.id;

async function send(text, mode = "ask", extra = {}) {
  const now = Date.now();
  const res = await call(path + "/runs", {
    id: crypto.randomUUID(),
    text,
    model: "deepseek",
    effort: "off",
    preferences: { mode, depth: "brief", difficulty: "exam", count: 1 },
    ...extra,
  });
  const events = (await res.text())
    .split("\n\n")
    .filter(Boolean)
    .map((e) => e.split("\n"));
  const event = events.find(([n]) => n === "event: done");
  if (!event) throw Error(events.at(-1)?.[1]);
  const { message } = JSON.parse(event[1].slice(6));
  console.log(
    mode,
    Date.now() - now,
    message.status,
    message.citations?.map((c) => c.label),
  );
  assert.ok(message.citations.every((c) => c.href.includes("/pharmacokinetics/")));
  return message;
}
try {
  const src = { sourceIds: ["pharmacokinetics:l1-slides"], evidenceOnly: true };
  const first = await send("Explain slide 43 of vancomycin in 2 sentences.", "ask", src);
  assert.ok(first.citations.some((c) => c.href.endsWith("#page=43")));
  const follow = await send("Why is it rounded that way?");
  assert.ok(follow.citations.length && follow.citations.every((c) => c.href.endsWith("#page=43")));
  const card = await send("Make a flashcard about the Matzke method.", "cards", src);
  assert.ok(card.text.includes("::") && card.citations.length);
  const quiz = (await send("Quiz me on vancomycin pharmacokinetics", "quiz", src)).quiz;
  assert.equal(quiz.questions.length, 1);
  assert.equal(quiz.questions[0].answer, undefined);
  const { attempt } = await (
    await call(path + "/quizzes/" + quiz.id + "/attempts", {
      answers: { [quiz.questions[0].id]: 0 },
    })
  ).json();
  assert.ok(attempt.results[0].source);
  console.log("quiz checked", attempt.total, attempt.score);
  if (!attempt.score) await send(undefined, "ask", { drillQuizId: quiz.id });
} finally {
  assert.equal((await call(path, null, "DELETE")).status, 204);
}
