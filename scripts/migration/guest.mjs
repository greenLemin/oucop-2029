import { readdirSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
const base = process.argv[2];
if (
  !/^https:\/\/[a-z0-9-]+-oucop-2029\.jacobalmeida200211\.workers\.dev$/.test(
    base,
  )
)
  throw Error("Preview required");
for (const file of readdirSync("data").filter(
  (f) => !["edition-pages.json", "calculation-templates.json"].includes(f),
)) {
  const course = file.slice(0, -5);
  if (process.argv[3] && course !== process.argv[3]) continue;
  const data = JSON.parse(readFileSync("data/" + file));
  const topic =
    course === "pharmaceutical-care-i-health-module"
      ? "Mental Health Literacy"
      : data.objectives.find(
          (o) => !data.finalScope?.excludedObjectiveIds?.includes(o.id),
        ).topic;
  let cookie = "";
  async function call(body) {
    const r = await fetch(base + "/api/finals/" + course + "/guest-ai", {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    cookie = r.headers.getSetCookie()[0]?.split(";")[0] || cookie;
    const result = await r.json();
    if (!r.ok) throw Error(course + " " + r.status + " " + result.error);
    return result;
  }
  try {
    const initial = await call({
      action: "create",
      id: crypto.randomUUID(),
      title: "Migration verification",
      settings: {
        total: 1,
        mode: "exam",
        focus: { kind: "lectures", ids: [topic] },
        multipleChoice: 1,
        calculations: 0,
        grounded: true,
      },
    });
    let result = initial;
    for (let i = 0; i < 12 && result.build.status === "building"; i++) {
      const step = {
        action: "advance",
        stepId: crypto.randomUUID(),
        continuation: result.continuation,
      };
      result = await call(step);
      console.log(
        course,
        i,
        result.build.stage,
        result.build.status,
        result.build.issue,
      );
      if (!i) assert.deepEqual(await call(step), result);
    }
    assert.ok(result.artifact && result.build.readyCount === 1);
    await call({ action: "delete", continuation: initial.continuation });
  } catch (error) {
    console.error(course, error.message);
    process.exitCode = 1;
  }
}
