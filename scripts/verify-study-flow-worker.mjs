import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const files = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const worker = new Miniflare({
  modules: ["index.js", ...files].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "study-flow" },
  r2Buckets: ["BUCKET"],
});
async function request(path, payload, user = "student") {
  const response = await worker.dispatchFetch("http://localhost" + path, {
    headers: {
      "oai-authenticated-user-id": user,
      "oai-authenticated-user-email": user + "@sites.test",
      "Content-Type": "application/json",
    },
    method: payload ? "POST" : "GET",
    body: payload && JSON.stringify(payload),
  });
  if (!response.ok)
    throw new Error(
      path +
        " " +
        response.status +
        " " +
        (await response.text()).slice(0, 200),
    );
  return response;
}

try {
  const db = await worker.getD1Database("DB");
  const migrations = new URL("../drizzle/", import.meta.url);
  for (const name of (await readdir(migrations))
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    const sql = await readFile(new URL(name, migrations), "utf8");
    for (const statement of sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean))
      await db.prepare(statement).run();
  }
  const bucket = await worker.getR2Bucket("BUCKET");
  const home = await (await request("/")).text();
  const courses = [...home.matchAll(/href="\/courses\/([a-z0-9-]+)"/g)].map(
    (match) => match[1],
  );
  assert.equal(new Set(courses).size, 5);
  let count = 0;
  for (const course of new Set(courses)) {
    const coursePath = "/courses/" + course;
    const api = "/api/finals/" + course;
    const data = JSON.parse(
      await readFile(
        new URL("../data/" + course + ".json", import.meta.url),
        "utf8",
      ),
    );
    // Local object metadata only. The course page gates Health Module on R2 presence.
    for (const doc of data.documents.filter((doc) =>
      ["exam", "exam-key"].includes(doc.kind),
    )) {
      await bucket.put(
        "finals/" + course + "/" + doc.id + "/" + doc.sha256 + ".pdf",
        "fixture",
      );
    }
    const call = async (body, query = "") =>
      (await request(api + query, body)).json();
    const page = async (user) =>
      (await request(coursePath, undefined, user)).text();
    const versions = Object.keys(data.exams);
    const ids = [];
    for (const version of versions) {
      const id = crypto.randomUUID();
      ids.push(id);
      const started = await call({
        action: "start",
        id,
        version,
        mode: "exam",
      });
      const q = data.exams[version][0];
      const answer = q.fields?.length
        ? Object.fromEntries(
            q.fields.map((field) => [field.id, field.expected]),
          )
        : q.answer;
      const saved = await call({
        action: "save",
        id,
        revision: started.revision,
        qid: q.id,
        answer,
        flagged: true,
      });
      const resumed = await call(undefined, "?view=attempt&id=" + id);
      assert.deepEqual(resumed.answers[q.id], answer);
      assert.ok(resumed.flags.includes(q.id));
      if (version === "V1") {
        const picker = await page();
        assert.ok(
          picker.includes('href="' + coursePath + "?attempt=" + id + '"'),
          course + " resume",
        );
        assert.match(picker, /Practice exam V1 [^"]+ · Saved"/);
      }
      const graded = await call({
        action: "submit",
        id,
        revision: saved.revision,
      });
      assert.equal(graded.score, 1);
      assert.equal(Object.keys(graded.feedback).length, started.total);
      count++;
    }
    const done = await page();
    assert.equal(
      (
        done.match(/aria-label="(?:Mock|Practice) exam V\d+ [^"]+ · Done"/g) ??
        []
      ).length,
      versions.length,
      course,
    );
    assert.ok(
      done.includes("?attempt=" + ids[0] + "&amp;section=history"),
      course + " results",
    );
    const again = crypto.randomUUID();
    await call({ action: "start", id: again, version: "V1", mode: "study" });
    assert.ok(
      (await page()).includes(
        'href="' + coursePath + "?attempt=" + again + '"',
      ),
    );
    const other = await page("another");
    assert.ok(![...ids, again].some((id) => other.includes(id)));
    console.log(course, versions.length, "versions passed");
  }
  console.log(
    count,
    "signed-in exam journeys passed, including picker state and student isolation.",
  );
} finally {
  await worker.dispose();
}
