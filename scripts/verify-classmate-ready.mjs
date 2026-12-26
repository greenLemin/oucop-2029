import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolveSmokeCourses, resolveTargetUrl } from "./lib/smoke-config.mjs";

const base = resolveTargetUrl({ mode: "read-only" });
const courses = resolveSmokeCourses();

await Promise.all(courses.map(async course => {
  const data = JSON.parse(await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"));
  for (const document of data.documents) {
    const response = await fetch(`${base}/api/finals/${course}/file/${document.id}`, { method: "GET" });
    assert.equal(createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex"),document.sha256);
    assert.equal(response.status, 200, `${course}/${document.id}: file is unavailable (${response.status})`);
  }
  const availability = await fetch(`${base}/api/finals/${course}/guest-ai`, {
    headers: { Origin: base },
  });
  assert.equal(availability.status, 200, `${course}: guest AI availability failed`);
  const info = await availability.json();
  assert.equal(info.available, true, `${course}: AI generation is unavailable`);
  assert.equal(info.generationReady, true, `${course}: AI generation is not ready`);
  assert.equal(info.corpusReady, true, `${course}: course corpus is not ready`);
  assert.equal(info.generationMode, "grounded", `${course}: AI generation is not grounded`);
  const page = await fetch(`${base}/courses/${course}`);
  assert.equal(page.status, 200, `${course}: course page failed`);
  const html = await page.text();
  assert.doesNotMatch(html, /source PDFs finish importing/i, `${course}: course page still reports missing PDFs`);
  console.log(`${course}: files, corpus, guest AI, and course page ready`);
}));
