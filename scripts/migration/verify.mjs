import { createClient } from "@supabase/supabase-js";
import assert from "node:assert/strict";
const base = process.argv[2];
if (
  !base ||
  !/^https:\/\/[a-z0-9-]+-oucop-2029\.jacobalmeida200211\.workers\.dev$/.test(
    base,
  )
)
  throw Error("Preview URL required");
const {
  SUPABASE_URL: url,
  SUPABASE_SECRET_KEY: key,
  SUPABASE_PUBLISHABLE_KEY: pub,
} = process.env;
const db = createClient(url, key),
  anon = createClient(url, pub);
const email = "migration-" + crypto.randomUUID() + "@example.com",
  password = crypto.randomUUID() + "A3!";
const {
  data: { user },
  error,
} = await db.auth.admin.createUser({ email, password, email_confirm: true });
if (error) throw error;
const endpoint = "/api/finals/pharmacokinetics";
let cookie = "";
async function call(path, body, status = 200) {
  const r = await fetch(base + path, {
    headers: { cookie, origin: base, "content-type": "application/json" },
    method: body ? "POST" : "GET",
    body: body && JSON.stringify(body),
  });
  const text = await r.text();
  console.log(body?.action || path, r.status);
  if (r.status !== status) throw Error(text.slice(0, 140));
  return r.headers.get("content-type")?.includes("application/json")
    ? JSON.parse(text)
    : text;
}
try {
  assert.ok((await anon.rpc("study_batch", { statements: [] })).error);
  assert.ok((await anon.from("pages").select().limit(1)).error);
  await call(endpoint + "?view=attempts", null, 401);
  const login = await fetch(base + "/signin", {
    method: "POST",
    redirect: "manual",
    headers: { origin: base },
    body: new URLSearchParams({ email, password, action: "login" }),
  });
  assert.equal(login.status, 303);
  cookie = login.headers
    .getSetCookie()
    .map((x) => x.split(";")[0])
    .join("; ");
  assert.equal((await call("/api/session")).userId, user.id);
  await call("/api/finals-admin?view=question-reports", null, 403);
  if (process.argv.includes("--chat")) {
    await call("/api/chat/models/probe", { key: "deepseek" }, 403);
    for (const prefix of ["/api/chat", endpoint + "/tutor-chat"]) {
      const { thread } = await call(prefix + "/threads", { title: "Signed-in Chat verification" }, 201);
      const path = prefix + "/threads/" + thread.id;
      try {
        const ask = { id: crypto.randomUUID(), text: "yooooooo!", model: "deepseek", effort: "auto" };
        const answer = await call(path + "/runs", ask);
        assert.match(answer, /event: done/);
        const saved = await call(path);
        assert.equal(saved.messages.at(-1).status, "complete");
        assert.ok(!saved.thread.activeRunId);
        await call(path + "/runs", ask, 409);
        const fail = await call(path + "/runs", {
          ...ask,
          id: crypto.randomUUID(),
          attachmentIds: [crypto.randomUUID()],
        });
        assert.match(fail, /event: error/);
        const recovered = await call(path);
        assert.ok(!recovered.thread.activeRunId);
        assert.equal(recovered.messages.at(-1).status, "interrupted");
        const retry = await call(path + "/runs", {
          ...ask,
          id: crypto.randomUUID(),
          regenerateId: recovered.messages.at(-1).id,
          attachmentIds: [],
        });
        assert.match(retry, /event: done/);
        const id = crypto.randomUUID();
        const stream = await fetch(base + path + "/runs", {
          method: "POST",
          headers: { cookie, origin: base, "content-type": "application/json" },
          body: JSON.stringify({ ...ask, id, text: "Explain vancomycin dosing from lecture 1." }),
        });
        assert.ok(stream.ok);
        const reader = stream.body.getReader();
        await reader.read();
        const stop = await fetch(base + path + "/runs/" + id, {
          method: "DELETE",
          headers: { cookie, origin: base },
        });
        assert.equal(stop.status, 204);
        await reader.cancel();
        const stopped = await call(path);
        assert.ok(!stopped.thread.activeRunId);
        assert.equal(stopped.messages.at(-1).status, "cancelled");
        console.log(prefix, "signed-in retry, duplicate protection, cancellation passed");
      } finally {
        const response = await fetch(base + path, { method: "DELETE", headers: { cookie, origin: base } });
        assert.ok(response.ok);
      }
    }
  }
  await call("/");
  await call("/courses/pharmacokinetics");
  const id = crypto.randomUUID();
  const start = await call(endpoint, {
    action: "start",
    id,
    mode: "exam",
    version: "V1",
  });
  assert.equal(start.questions.length, 34);
  const qid = start.questions[0].id;
  await call(endpoint, {
    action: "save",
    id,
    revision: start.revision,
    qid,
    answer: "A",
    flagged: true,
  });
  const importedId = crypto.randomUUID(),
    now = Date.now();
  const guest = {
    version: 1,
    records: [
      {
        id: importedId,
        course: "pharmacokinetics",
        version: "V1",
        mode: "study",
        createdAt: now - 1000,
        updatedAt: now,
        deadline: null,
        submittedAt: null,
        answers: { [qid]: "B" },
        flags: [],
        checked: [],
        cursor: 0,
      },
    ],
  };
  await call("/api/guest/import", guest);
  await call("/api/guest/import", guest);
  assert.equal(
    (await call(endpoint + "?view=attempt&id=" + importedId)).answers[qid],
    "B",
  );
  const resume = await call(endpoint + "?view=attempt&id=" + id);
  assert.equal(resume.answers[qid], "A");
  const graded = await call(endpoint, {
    action: "submit",
    id,
    revision: resume.revision,
  });
  assert.ok(graded.submittedAt);
  await call(endpoint + "?view=review");
  await call(endpoint + "?view=attempts");
  await db.auth.admin.updateUserById(user.id, {
    app_metadata: { oucop_admin: true },
  });
  await call("/api/finals-admin?view=question-reports");
  assert.match(await call("/"), /Study Chat/);
  await call("/chat");
  await call("/api/chat/models");
  await call("/api/chat/threads");
  const refreshed = await fetch(base + "/api/session",{headers:{cookie:cookie.split("; ").find(c=>c.startsWith("oucop_refresh="))}});
  assert.equal((await refreshed.json()).userId,user.id);
  cookie=refreshed.headers.getSetCookie().map(x=>x.split(";")[0]).join("; ");
  if (process.argv.includes("--embedding"))
    console.log(await call("/api/chat/models/probe", { key: "embeddings" }));
  if (process.argv.includes("--probe")) {
    const output = await call(
      "/api/finals-admin?action=builder-probe&profile=primary",
      {},
    );
    console.log(JSON.stringify(output).slice(0, 480));
  }
  const signedOut=await fetch(base+"/signout",{headers:{cookie},redirect:"manual"});
  assert.equal(signedOut.status,303);
  assert.equal(signedOut.headers.getSetCookie().filter(c=>c.includes("Max-Age=0")).length,2);
} finally {
  const statements = [
    "finals_review_state",
    "finals_attempts",
    "finals_ai_calls",
  ].map((table) => ({
    query: "DELETE FROM " + table + " WHERE user_id=($1->>0)",
    args: [user.id],
  }));
  const result = await db.rpc("study_batch", { statements });
  if (result.error) console.error(result.error.message);
  await db.auth.admin.deleteUser(user.id);
}
