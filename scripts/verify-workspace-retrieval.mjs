/** Run against locally prepared, hash-checked course JSON indexes. Set FINALS_CORPUS_ROOT for a common directory.
 * Report authored questions separately from deterministic passage lookup checks.
 */
import { build } from "esbuild";
import fs from "node:fs";
import { createHash } from "node:crypto";
const bundled = await build({
  stdin: {
    contents:
      "export {tokens} from './lib/finals/evidence';export {findCourse} from './lib/finals/catalog';export {retrieveWorkspaceCourseEvidence, generationCorpusReady} from './lib/finals/corpus';",
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "db",
      setup(b) {
        b.onResolve({ filter: /^\.\/db$/ }, () => ({
          path: "fixture",
          namespace: "fixture",
        }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents:
            "export const config={};export const bucket=()=>globalThis.fixture;export const db=()=>{throw Error()};export class FinalsError extends Error{};export const isFinalsError=()=>false;",
        }));
      },
    },
  ],
});
const {
  tokens,
  findCourse,
  retrieveWorkspaceCourseEvidence,
  generationCorpusReady,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundled.outputFiles[0].text).toString("base64")
);
const read = (p) => JSON.parse(fs.readFileSync(p));
const prompts = read("scripts/finals-rag-benchmark.json").prompts;
let n = 0,
  ok = 0,
  excluded = 0,
  passages = 0,
  matches = 0;

for (const course of new Set(prompts.map((p) => p.course))) {
  const path = [
    process.env.FINALS_CORPUS_ROOT,
    "outputs/final-mock-release",
    "outputs/upchecks",
  ]
    .filter(Boolean)
    .map((root) => root + "/" + course + "/corpus.json")
    .find((p) => fs.existsSync(p));
  if (!path) throw Error("Missing index for " + course);
  const corpus = read(path),
    { data } = findCourse(course),
    scope = { course, data };
  const manifest = createHash("sha256")
    .update(
      JSON.stringify(
        [...corpus.documents]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((d) => [d.id, d.sha256, d.pages]),
      ),
    )
    .digest("hex");
  const item = {
    size: fs.statSync(path).size,
    customMetadata: { revision: "fixture", manifest },
    json: async () => corpus,
  };
  globalThis.fixture = { get: async () => item, head: async () => item };
  if (!(await generationCorpusReady(scope)))
    throw Error("Index mismatch " + course);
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
    const counts = {};
    return found
      .filter(
        (e) =>
          (counts[e.source.documentId] =
            (counts[e.source.documentId] || 0) + 1) <= 3,
      )
      .slice(0, 5)
      .map((e) => e.source);
  }
  const same = (t, e) => t.documentId === e.documentId && t.page === e.page;
  for (const p of prompts.filter(
    (p) => p.course === course && p.expected === "answerable",
  )) {
    const targets = p.checks.map((c) =>
      [c, ...(c.alternatives || [])].filter(active),
    );
    if (targets.some((ts) => !ts.length)) {
      excluded++;
      continue;
    }
    const selected = await top(p.query);
    n++;
    if (targets.every((ts) => ts.some((t) => selected.some((e) => same(t, e)))))
      ok++;
    else console.log("Authored miss", p.id);
  }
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
