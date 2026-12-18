import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
  ALL_COURSE_IDS,
  resolveSmokeCourses,
  resolveTargetUrl,
} from "../lib/smoke-config.mjs";

const rawArgs = process.argv.slice(2);
const allCourseIds = new Set(ALL_COURSE_IDS);
const courseFilter = rawArgs.find(
  (arg) => !arg.startsWith("-") && allCourseIds.has(arg),
);
const urlArgs = rawArgs.filter((arg) => arg !== courseFilter);
const base = resolveTargetUrl({ mode: "mutating", argv: urlArgs });
const courses = resolveSmokeCourses();

for (const course of courses) {
  if (courseFilter && course !== courseFilter) continue;
  const data = JSON.parse(
    readFileSync(new URL(`../../data/${course}.json`, import.meta.url), "utf8"),
  );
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
