// Exercise the real, service-only OUCOP page search with embeddings unavailable.
import { build } from "esbuild";
import fs from "node:fs";
import { createClient } from "@supabase/supabase-js";
const client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
globalThis.chatTestClient = client;
const bundled = await build({
  stdin: {
    contents:
      "export {tokens} from './lib/finals/evidence';export {findCourse} from './lib/finals/catalog';export {retrieveWorkspaceCourseEvidence} from './lib/finals/corpus';",
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "test-runtime",
      setup(b) {
        b.onResolve({ filter: /^(?:@\/db|\.\/db)$/ }, () => ({ path: "fixture", namespace: "fixture" }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents:
            "export const database=()=>globalThis.chatTestClient; export const config={};export const bucket=()=>{};export const db=()=>{throw Error()};export class FinalsError extends Error{};export const isFinalsError=()=>false;",
        }));
      },
    },
  ],
});
const { tokens, findCourse, retrieveWorkspaceCourseEvidence } = await import(
  "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64")
);
const read = (p) => JSON.parse(fs.readFileSync(p));
const prompts = read("scripts/finals-rag-benchmark.json").prompts;
let n = 0,
  ok = 0,
  excluded = 0,
  passages = 0,
  matches = 0;

for (const course of new Set(prompts.map((p) => p.course))) {
  const { data } = findCourse(course),
    scope = { course, data };
  const corpus = { pages: [] };
  for (let start = 0; ; start += 500) {
    const result = await client
      .from("pages")
      .select("documentId:document_id,page,purpose,text:body")
      .eq("course", course)
      .order("document_id")
      .order("page")
      .range(start, start + 499);
    if (result.error) throw Error(result.error.message);
    corpus.pages.push(...result.data);
    if (result.data.length < 500) break;
  }
  const active = (t) =>
    !data.finalScope ||
    data.finalScope.teaching[t.documentId] === true ||
    data.finalScope.teaching[t.documentId]?.includes(t.page);
  async function top(query) {
    const found = await retrieveWorkspaceCourseEvidence(
      scope,
      query,
      undefined,
      undefined,
      new AbortController().signal,
      query,
    );
    if (process.argv.includes("--debug")) {
      const test = prompts.find((p) => p.query === query);
      if (test)
        console.log(
          test.id,
          found
            .slice(0, 6)
            .map((e) => e.source.documentId + ":" + e.source.page + "=" + e.score.toFixed(1))
            .join(","),
          test.checks.map((c) => found.findIndex((e) => same(c, e.source))),
        );
    }
    const counts = {};
    return found
      .filter((e) => (counts[e.source.documentId] = (counts[e.source.documentId] || 0) + 1) <= 3)
      .slice(0, 5)
      .map((e) => e.source);
  }
  const same = (t, e) => t.documentId === e.documentId && t.page === e.page;
  for (const p of prompts.filter((p) => p.course === course && p.expected === "answerable")) {
    const targets = p.checks.map((c) => [c, ...(c.alternatives || [])].filter(active));
    if (targets.some((ts) => !ts.length)) {
      excluded++;
      continue;
    }
    const selected = await top(p.query);
    n++;
    if (targets.every((ts) => ts.some((t) => selected.some((e) => same(t, e))))) ok++;
    else console.log("Authored miss", p.id);
  }
  if (process.argv.includes("--authored")) continue;
  const pages = corpus.pages.filter(
    (p) =>
      active(p) &&
      p.purpose === "teaching" &&
      p.text.length > 160 &&
      !["scope-guide", "exam", "exam-key", "assignment-key"].includes(
        data.documents.find((d) => d.id === p.documentId)?.kind,
      ),
  );
  if (pages.length < 30) throw Error("Insufficient active pages in " + course);
  let hit = 0;
  for (let i = 0; i < 30; i++) {
    const p = pages[Math.floor((i * pages.length) / 30)];
    const query = tokens(p.text)
      .filter((t) => t.length > 4)
      .slice(1, 10)
      .join(" ");
    if ((await top(query)).some((e) => same(p, e))) hit++;
  }
  console.log(course, hit + "/30 passage lookups");
  passages += 30;
  matches += hit;
}
console.log({ authored: ok, total: n, excluded, matches, passages });
if (ok / n < 0.95 || matches / passages < 0.95) process.exitCode = 1;
