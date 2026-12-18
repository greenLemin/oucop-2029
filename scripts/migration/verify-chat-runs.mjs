import assert from "node:assert/strict";
const origin = process.argv[2];
if (!/^https:\/\/[a-z0-9-]+-oucop-2029\.jacobalmeida200211\.workers\.dev$/.test(origin))
  throw Error("Preview URL required");
const page = await fetch(origin + "/chat");
const cookie = page.headers
  .getSetCookie()
  .find((v) => v.startsWith("oucop_chat_guest="))
  ?.split(";")[0];
assert.ok(cookie);
async function call(path, body, method = body ? "POST" : "GET") {
  return fetch(origin + "/api/chat/" + path, {
    headers: { cookie, origin, "content-type": "application/json" },
    method,
    body: body && JSON.stringify(body),
  });
}
const { models } = await (await call("models")).json();
assert.ok(models.some((m) => m.status === "verified"));
assert.equal((await call("models/probe", { key: "deepseek" })).status, 401);
async function check(model, effort, prompts) {
  const r = await call("threads", { title: "Study Chat verification" });
  assert.ok(r.ok);
  const { thread } = await r.json(),
    path = "threads/" + thread.id;
  try {
    for (const prompt of prompts) {
      const start = Date.now();
      const run = await call(path + "/runs", { id: crypto.randomUUID(), model, effort, ...prompt });
      const data = await run.text();
      const events = data
        .trim()
        .split("\n\n")
        .map((block) => {
          const [name, line] = block.split("\n");
          return [name.slice(7), line ? JSON.parse(line.slice(6)) : null];
        });
      const done = events.find(([e]) => e === "done")?.[1];
      const message = done?.message;
      if (done) console.log("requests", done.requests);
      console.log(
        model,
        effort,
        Date.now() - start,
        "ms",
        message?.status ?? events.find(([e]) => e === "error")?.[1]?.error ?? run.status,
        message?.citations?.length,
      );
      assert.ok(message?.text?.trim());
      if (prompt.text === "yooooooo!") assert.ok(!data.includes("Searching course"));
      if (prompt.evidenceOnly)
        assert.ok(
          message.citations.some(
            (c) => c.href.includes("/pharmacokinetics/file/") && c.href.includes("#page=") && c.excerpt,
          ),
        );
      const saved = await (await call(path)).json();
      assert.equal(saved.messages.at(-1).id, message.id);
      assert.equal(saved.messages.at(-1).status, "complete");
      assert.ok(!saved.thread.activeRunId);
    }
  } finally {
    assert.ok((await call(path, null, "DELETE")).ok, "test thread cleanup");
  }
}
if (process.argv.includes("--matrix")) {
  for (const m of models.filter((m) => m.status === "verified")) {
    for (const effort of m.efforts) {
      try {
        await check(m.key, effort, [{ text: "yooooooo!" }]);
      } catch (e) {
        console.error(m.key, effort, e.message);
        process.exitCode = 1;
      }
    }
  }
} else {
  await check("deepseek", "auto", [
    { text: "yooooooo!" },
    {
      text: "From my pharmacokinetics slides, define renal clearance in one sentence and cite a page.",
      evidenceOnly: true,
    },
  ]);
}
