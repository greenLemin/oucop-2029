// Optional private corpus acceptance test. No original course text is copied into the repository.
// Usage: node scripts/verify-finals-rag-imported.mjs [--corpus-dir=DIR] [--pk-corpus=FILE] [--pp3-corpus=FILE]
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { build } from "esbuild";

const directory = process.argv
  .find((arg) => arg.startsWith("--corpus-dir="))
  ?.slice(13);
if (
  !directory &&
  !process.argv.some(
    (arg) => arg.startsWith("--pk-corpus=") || arg.startsWith("--pp3-corpus="),
  )
) {
  console.log(
    "Imported RAG checks skipped: supply --corpus-dir=PATH, --pk-corpus=PATH, or --pp3-corpus=PATH.",
  );
  process.exit(0);
}
const manifest = JSON.parse(
  await readFile(
    new URL("./finals-rag-benchmark.json", import.meta.url),
    "utf8",
  ),
);
const holdout = JSON.parse(
  await readFile(new URL("./finals-rag-holdout.json", import.meta.url), "utf8"),
);
const liveQa = JSON.parse(
  await readFile(new URL("./finals-rag-live-qa.json", import.meta.url), "utf8"),
);
const newDocFixtures = JSON.parse(
  await readFile(new URL("./finals-new-doc-rag.json", import.meta.url), "utf8"),
);
const bundled = await build({
  stdin: {
    contents: `export { findCourse } from './lib/finals/catalog'; export { retrieveEvidence, verifyTeachingQuote } from './lib/finals/corpus'; export { packTutorEvidence } from './lib/finals/tutor-ai'; export { requestsLivePersonalData, tutorQuery } from './lib/finals/tutor-study';`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [
    {
      name: "fixture-storage",
      setup(builder) {
        builder.onResolve(
          { filter: /^(\.\/db|@\/app\/chatgpt-auth)$/ },
          (args) =>
            args.path === "./db" && !args.importer.includes("/lib/finals/")
              ? undefined
              : { path: args.path, namespace: "fixture" },
        );
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: `export const config = {}; export const bucket = () => globalThis.__fixtureBucket; export const db = () => { throw Error('Unexpected database call'); }; export class FinalsError extends Error { constructor(message, status = 400) { super(message); this.status = status; } } export const isFinalsError = (error) => Boolean(error && error.isFinalsError); export const getChatGPTUser = () => null;`,
          loader: "js",
        }));
      },
    },
  ],
});
const temp = await mkdtemp(join(tmpdir(), "finals-rag-"));
const modulePath = join(temp, "fixture.mjs");
await writeFile(modulePath, bundled.outputFiles[0].text);
const {
  findCourse,
  retrieveEvidence,
  verifyTeachingQuote,
  packTutorEvidence,
  requestsLivePersonalData,
  tutorQuery,
} = await import(modulePath);
await rm(temp, { recursive: true });
const hash = (value) => createHash("sha256").update(value).digest("hex");
// Preserve operators and units, while tolerating common PDF line wraps and typography.
const norm = (s) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/-\s*\n\s*/g, "")
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/\|/g, " ")
    .replace(/\s*([=:/×*<>-])\s*/g, "$1")
    .replace(/(?<=\d)\s+(?=(?:mg|ml|hr|kg)\b)/g, "")
    .replace(/\s+/g, " ")
    .trim();
const contains = (text, fact) => norm(text).includes(norm(fact));
assert.ok(contains("400 mg * hr / L", "400mg*hr/L"));
assert.ok(
  !contains("400 mg / hr / L", "400mg*hr/L"),
  "normalization must preserve operators",
);
assert.ok(
  !contains("400 mg*hr/L", "400 mg*hr/mL"),
  "normalization must preserve units",
);
async function checkNewDocumentCases(courseId, course, corpus) {
  for (const test of newDocFixtures.cases.filter(
    (item) => item.course === courseId,
  )) {
    const page = corpus.pages.find(
      (item) => item.documentId === test.documentId && item.page === test.page,
    );
    assert.ok(
      page && test.facts.every((fact) => contains(page.text, fact)),
      `${test.id}: fixture fact absent from ${test.documentId} p.${test.page}`,
    );
    const found = await retrieveEvidence(
      {
        course: courseId,
        data: course.data,
        customOnly: Boolean(course.customOnly),
      },
      test.query,
      undefined,
      { purpose: "materials" },
    );
    assert.ok(
      found.some(
        (entry) =>
          entry.source.documentId === test.documentId &&
          entry.source.page === test.page &&
          test.facts.every((fact) => contains(entry.text, fact)),
      ),
      `${test.id}: materials retrieval did not return ${test.documentId} p.${test.page}`,
    );
  }
}
const grouped = Map.groupBy(
  manifest.prompts.filter((p) => directory && p.case),
  (p) => p.course,
);
const newLectureLookups = {
  "pharmaceutical-biotechnology": [
    {
      query: "ADC bystander effect",
      doc: "l30-adc-ert-toxins",
      page: 5,
      facts: ["bystander effect"],
    },
    {
      query: "RISC mediated regulation RNase H",
      doc: "l31-rna-therapeutics",
      page: 17,
      facts: ["RISC"],
    },
    {
      query: "RISC mediated regulation RNase H",
      doc: "l31-rna-therapeutics",
      page: 2,
      facts: ["Rnase H"],
    },
  ],
  "public-health-policy": [
    {
      query: "nonteaching not-for-profit hospitals quality difference",
      doc: "l4-hospitals",
      page: 32,
      facts: ["No significant difference", "nonteaching"],
    },
  ],
  "principles-of-drug-action-ii": [
    {
      query: "5α-reductase testosterone dihydrotestosterone DHT",
      doc: "l26-sex-hormones",
      page: 34,
      facts: ["5α-reductase", "dihydrotestosterone"],
    },
    {
      query: "cortisone C11 ketone skin hydrocortisone",
      doc: "l27-28-steroids-study-pack",
      page: 4,
      facts: ["C11 ketone", "skin cannot reduce"],
    },
  ],
};
let checked = 0;
for (const [courseId, cases] of grouped) {
  assert.deepEqual(
    cases.map((p) => p.case).sort(),
    [
      "direct",
      "paraphrase",
      "multi-source",
      "missing-info",
      "unsupported",
      "wrong-course",
    ].sort(),
  );
  const course = findCourse(courseId);
  assert.ok(course, courseId);
  const corpus = JSON.parse(
    await readFile(resolve(directory, courseId + ".corpus.json"), "utf8"),
  );
  assert.equal(corpus.course, courseId);
  const identity = [...course.data.documents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  assert.deepEqual(
    [...corpus.documents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, sha256, pages }) => [id, sha256, pages]),
    identity,
    "index must match the actual catalog",
  );
  const body = JSON.stringify(corpus);
  const obj = {
    size: Buffer.byteLength(body),
    customMetadata: {
      revision: hash(body),
      manifest: hash(JSON.stringify(identity)),
    },
    json: async () => JSON.parse(body),
  };
  globalThis.__fixtureBucket = {
    get: async (key) =>
      key === `finals-index/${courseId}/corpus.json` ? obj : null,
    head: async (key) =>
      key === `finals-index/${courseId}/corpus.json` ? obj : null,
  };
  for (const test of cases.filter((c) => c.expected === "answerable")) {
    const found = await retrieveEvidence(
      { course: courseId, data: course.data, customOnly: true },
      test.query,
      undefined,
      { purpose: "course-ask" },
    );
    const packed = packTutorEvidence({
      courseTitle: course.title,
      mode: "ask",
      question: test.query,
      evidence: found,
      context: "",
      history: [],
    });
    assert.ok(packed.evidence.length, `${test.id}: no evidence packed`);
    for (const check of test.checks) {
      const alternatives = check.alternatives ?? [check];
      const matched = alternatives.some((alt) => {
        const page = corpus.pages.find(
          (p) => p.documentId === alt.documentId && p.page === alt.page,
        );
        assert.ok(
          page && alt.facts.every((fact) => contains(page.text, fact)),
          `${test.id}: fixture fact absent from original index at ${alt.documentId}:${alt.page}`,
        );
        return packed.evidence.some(
          (e) =>
            e.source.documentId === alt.documentId &&
            e.source.page === alt.page &&
            alt.facts.every((fact) => contains(e.text, fact)),
        );
      });
      assert.ok(
        matched,
        `${test.id}: no acceptable source alternative survived retrieval and prompt packing; expected ${alternatives.map(({ documentId, page, facts }) => `${documentId}:${page}[${facts.join("|")}]`).join(" OR ")}; got ${packed.evidence.map((e) => `${e.source.documentId}:${e.source.page}`).join(", ")}`,
      );
    }
    checked++;
  }
  for (const { query, doc, page, facts } of newLectureLookups[courseId] ?? []) {
    const found = await retrieveEvidence(
      { course: courseId, data: course.data, customOnly: true },
      query,
      undefined,
      { purpose: "materials" },
    );
    assert.ok(
      found.some(
        ({ source, text }) =>
          source.documentId === doc &&
          source.page === page &&
          facts.every((fact) => contains(text, fact)),
      ),
      `${courseId} new lecture lookup ${doc} p.${page}`,
    );
  }
  await checkNewDocumentCases(courseId, course, corpus);
  // A wrong-course query must never leak a different course's physical documents.
  const wrongCourse = cases.find((c) => c.case === "wrong-course");
  const wrongEvidence = await retrieveEvidence(
    { course: courseId, data: course.data, customOnly: true },
    wrongCourse.query,
    undefined,
    { purpose: "course-ask" },
  );
  assert.ok(
    wrongEvidence.every((entry) =>
      course.data.documents.some((doc) => doc.id === entry.source.documentId),
    ),
    `${wrongCourse.id}: cross-course source`,
  );
  // Negative outcomes are rubric fixtures, not a claim that an LLM was evaluated offline.
  for (const test of cases.filter((c) => c.expected !== "answerable"))
    assert.ok(
      test.expected === "clarify"
        ? test.clarification?.includes("?")
        : test.abstention,
    );
}
if (directory)
  console.log(
    `Imported RAG checks passed: ${checked} answerable cases across ${grouped.size} courses; ${grouped.size * 3} negative rubrics validated (model outcomes not tested).`,
  );
else console.log("Four-course checks skipped: supply --corpus-dir=PATH.");

// Original exams use the imported physical pages here; bundled facts remain checked by
// verify-finals-rag.ts. importedFacts are used only where OCR/text extraction differs.
async function checkOriginal(courseId, file) {
  const corpus = JSON.parse(await readFile(file, "utf8"));
  const course = findCourse(courseId);
  assert.equal(corpus.course, courseId);
  const identity = [...course.data.documents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  assert.deepEqual(
    [...corpus.documents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, sha256, pages }) => [id, sha256, pages]),
    identity,
  );
  const body = JSON.stringify(corpus);
  const obj = {
    size: Buffer.byteLength(body),
    customMetadata: { revision: hash(body) },
    json: async () => JSON.parse(body),
  };
  globalThis.__fixtureBucket = {
    get: async (key) =>
      key === `finals-index/${courseId}/corpus.json` ? obj : null,
    head: async () => obj,
  };
  let passed = 0;
  for (const test of manifest.prompts.filter(
    (p) => p.course === courseId && p.expected === "answerable" && !p.case,
  )) {
    const found = await retrieveEvidence(
      { course: courseId, data: course.data },
      test.query,
      undefined,
      { purpose: "tutor" },
    );
    const packed = packTutorEvidence({
      courseTitle: course.title,
      mode: "ask",
      question: test.query,
      evidence: found,
      context: "",
      history: [],
    });
    for (const check of test.checks) {
      const facts = check.importedFacts ?? check.facts;
      const page = corpus.pages.find(
        (p) => p.documentId === check.documentId && p.page === check.page,
      );
      assert.ok(
        page && facts.every((fact) => contains(page.text, fact)),
        `${test.id}: imported source lacks checked facts`,
      );
      assert.ok(
        packed.evidence.some(
          (e) =>
            e.source.documentId === check.documentId &&
            e.source.page === check.page &&
            facts.every((fact) => contains(e.text, fact)),
        ),
        `${test.id}: imported facts absent from packed evidence; got ${packed.evidence.map((e) => `${e.source.documentId}:${e.source.page}`).join(", ")}`,
      );
    }
    passed++;
  }
  assert.equal(passed, 6);
  console.log(
    `Imported ${courseId} checks passed: ${passed}/6 packed answerable prompts.`,
  );
}
const pp3Path = process.argv
  .find((arg) => arg.startsWith("--pp3-corpus="))
  ?.slice(13);
if (pp3Path) await checkOriginal("pharmacy-practice-iii", pp3Path);
else console.log("Imported PP3 checks skipped: supply --pp3-corpus=PATH.");
const pkPath = process.argv
  .find((arg) => arg.startsWith("--pk-corpus="))
  ?.slice(12);
if (pkPath) {
  await checkOriginal("pharmacokinetics", pkPath);
  const corpus = JSON.parse(await readFile(pkPath, "utf8"));
  const course = findCourse("pharmacokinetics");
  assert.equal(corpus.course, course.id);
  await checkNewDocumentCases("pharmacokinetics", course, corpus);
  const body = JSON.stringify(corpus);
  const obj = {
    size: Buffer.byteLength(body),
    customMetadata: { revision: hash(body) },
    json: async () => JSON.parse(body),
  };
  globalThis.__fixtureBucket = {
    get: async (key) =>
      key === "finals-index/pharmacokinetics/corpus.json" ? obj : null,
    head: async () => obj,
  };
  const scope = { course: course.id, data: course.data };
  const hintHistory = [
    {
      id: "student",
      role: "student",
      mode: "hint",
      text: "Give me a hint for V1 Q21",
    },
    {
      id: "reply",
      role: "tutor",
      mode: "hint",
      text: "Start by finding clearance.",
    },
  ];
  const follow = tutorQuery(
    "Can you show the answer?",
    "ask",
    undefined,
    hintHistory,
  );
  assert.deepEqual(follow.practiceReference, {
    version: "V1",
    question: "21",
    wantsKey: true,
  });
  const answerEvidence = await retrieveEvidence(
    scope,
    follow.query,
    undefined,
    { purpose: "tutor", practiceReference: follow.practiceReference },
  );
  assert.ok(
    answerEvidence.some(
      (entry) =>
        entry.source.documentId === "practice-v1-key" &&
        entry.source.page >= 21 &&
        entry.text.length > 100,
    ),
    "Ask after Hint must retrieve Q21 key",
  );
  const askHistory = [
    { id: "student", role: "student", mode: "ask", text: "Explain V1 Q21" },
    { id: "reply", role: "tutor", mode: "ask", text: "A prior answer." },
  ];
  const hint = tutorQuery("Why?", "hint", undefined, askHistory);
  assert.equal(hint.practiceReference?.wantsKey, false);
  assert.deepEqual(
    hint.history.map(({ role }) => role),
    ["student"],
  );
  const hintEvidence = await retrieveEvidence(scope, hint.query, undefined, {
    purpose: "hint",
    practiceReference: hint.practiceReference,
  });
  assert.ok(
    hintEvidence.some((entry) => entry.source.documentId === "practice-v1"),
  );
  assert.ok(
    hintEvidence.every(
      (entry) => entry.source.documentId !== "practice-v1-key",
    ),
    "Hint must not retrieve a key",
  );
  console.log(
    "Imported PK follow-up checks passed: Ask retrieves the requested key; Hint excludes it.",
  );
} else
  console.log("Imported PK follow-up checks skipped: supply --pk-corpus=PATH.");

// Fresh 24-case holdout: require every claimed fact in packed evidence, allowing
// source alternatives per claim where the physical material repeats the fact.
const holdoutSources = new Map();
if (directory)
  for (const id of [
    "pharmaceutical-biotechnology",
    "pharmaceutical-care-i-health-module",
    "public-health-policy",
    "principles-of-drug-action-ii",
  ]) {
    holdoutSources.set(
      id,
      JSON.parse(
        await readFile(resolve(directory, `${id}.corpus.json`), "utf8"),
      ),
    );
  }
if (pp3Path)
  holdoutSources.set(
    "pharmacy-practice-iii",
    JSON.parse(await readFile(pp3Path, "utf8")),
  );
if (pkPath)
  holdoutSources.set(
    "pharmacokinetics",
    JSON.parse(await readFile(pkPath, "utf8")),
  );
if (holdoutSources.size === 6) {
  const perCourse = new Map();
  let answerablePassed = 0;
  let controlsPassed = 0;
  const misses = [];
  for (const test of holdout.cases) {
    const corpus = holdoutSources.get(test.course);
    assert.ok(corpus, `${test.id}: missing imported corpus`);
    const course = findCourse(test.course);
    assert.equal(corpus.course, test.course, `${test.id}: wrong corpus course`);
    const body = JSON.stringify(corpus);
    const identity = [...course.data.documents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, sha256, pages }) => [id, sha256, pages]);
    const obj = {
      size: Buffer.byteLength(body),
      customMetadata: {
        revision: hash(body),
        manifest: hash(JSON.stringify(identity)),
      },
      json: async () => JSON.parse(body),
    };
    globalThis.__fixtureBucket = {
      get: async (key) =>
        key === `finals-index/${test.course}/corpus.json` ? obj : null,
      head: async (key) =>
        key === `finals-index/${test.course}/corpus.json` ? obj : null,
    };
    const result = await retrieveEvidence(
      { course: test.course, data: course.data, customOnly: course.customOnly },
      test.query,
      undefined,
      { purpose: course.customOnly ? "course-ask" : "tutor" },
    );
    const packed = packTutorEvidence({
      courseTitle: course.title,
      mode: "ask",
      question: test.query,
      evidence: result,
      context: "",
      history: [],
    });
    const bytes = Buffer.byteLength(packed.content, "utf8");
    assert.ok(
      bytes <= 3800,
      `${test.id}: UTF-8 tutor packet exceeds 3800 bytes (${bytes})`,
    );
    if (test.expected === "wrong-course") {
      assert.ok(
        result.every((entry) =>
          course.data.documents.some(
            (doc) => doc.id === entry.source.documentId,
          ),
        ),
        `${test.id}: wrong-course control leaked a foreign course document`,
      );
      controlsPassed++;
      continue;
    }
    let casePassed = packed.evidence.length > 0;
    const missingClaims = [];
    for (const claim of test.checks) {
      const alternatives = claim.alternatives ?? [claim];
      const sourceMatches = alternatives.filter((alt) => {
        const page = corpus.pages.find(
          (p) => p.documentId === alt.documentId && p.page === alt.page,
        );
        assert.ok(
          page && alt.facts.every((fact) => contains(page.text, fact)),
          `${test.id}: fixture fact absent from original physical corpus page ${alt.documentId}:${alt.page}`,
        );
        return packed.evidence.some(
          (e) =>
            e.source.documentId === alt.documentId &&
            e.source.page === alt.page &&
            alt.facts.every((fact) => contains(e.text, fact)),
        );
      });
      if (!sourceMatches.length) {
        casePassed = false;
        missingClaims.push(
          alternatives
            .map(({ documentId, page }) => `${documentId}:${page}`)
            .join(" OR "),
        );
      }
    }
    if (casePassed) {
      answerablePassed++;
      perCourse.set(test.course, (perCourse.get(test.course) ?? 0) + 1);
    } else
      misses.push(
        `${test.id}: missing ${missingClaims.join("; ") || "packed evidence"}; packed refs ${packed.evidence.map((e) => `${e.source.documentId}:${e.source.page}`).join(", ") || "(none)"}`,
      );
  }
  assert.equal(holdout.cases.length, 24);
  assert.equal(
    controlsPassed,
    6,
    "all wrong-course isolation controls must run",
  );
  for (const id of holdoutSources.keys())
    perCourse.set(id, perCourse.get(id) ?? 0);
  console.log(
    `Fresh imported holdout scored: ${answerablePassed}/18 packed answerable cases; ${controlsPassed}/6 wrong-course isolation controls.`,
  );
  for (const [id, count] of perCourse) console.log(`  ${id}: ${count}/3`);
  for (const miss of misses) console.log(`  MISS ${miss}`);
  assert.ok(
    answerablePassed >= holdout.targets.answerableTotal,
    `holdout answerable gate: ${answerablePassed}/${holdout.targets.answerableTotal}`,
  );
  for (const [id, count] of perCourse)
    assert.ok(
      count >= holdout.targets.answerablePerCourse,
      `${id}: ${count}/3 answerable cases packed`,
    );
  assert.equal(perCourse.size, 6);
} else
  console.log(
    "Fresh 24-case holdout skipped: supply --corpus-dir plus --pp3-corpus and --pk-corpus.",
  );

// Check that the live QA rubric's paraphrases and clarification follow-ups put
// all required facts in the model prompt. Model responses are graded separately.
if (holdoutSources.size === 6) {
  assert.equal(liveQa.cases.length, 18);
  const counts = new Map();
  const misses = [];
  const followupMisses = [];
  for (const test of liveQa.cases) {
    counts.set(test.course, (counts.get(test.course) ?? 0) + 1);
    assert.ok(
      test.turns.length === (test.scenario === "clarify-followup" ? 2 : 1),
    );
    const corpus = holdoutSources.get(test.course);
    const course = findCourse(test.course);
    assert.ok(corpus && course);
    const body = JSON.stringify(corpus);
    const identity = [...course.data.documents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, sha256, pages }) => [id, sha256, pages]);
    const obj = {
      size: Buffer.byteLength(body),
      customMetadata: {
        revision: hash(body),
        manifest: hash(JSON.stringify(identity)),
      },
      json: async () => JSON.parse(body),
    };
    globalThis.__fixtureBucket = {
      get: async (key) =>
        key === `finals-index/${test.course}/corpus.json` ? obj : null,
      head: async (key) =>
        key === `finals-index/${test.course}/corpus.json` ? obj : null,
    };
    if (test.expected === "unsupported") {
      assert.ok(test.rubric);
      assert.ok(
        requestsLivePersonalData(test.turns[0]),
        `${test.id}: explicit live personal data lookup must not call the provider`,
      );
      continue;
    }
    for (const check of test.checks) {
      const alternatives = check.alternatives ?? [check];
      for (const alt of alternatives) {
        const page = corpus.pages.find(
          (p) => p.documentId === alt.documentId && p.page === alt.page,
        );
        assert.ok(
          page && alt.facts.every((fact) => contains(page.text, fact)),
          `${test.id}: invalid rubric reference ${alt.documentId}:${alt.page}`,
        );
      }
    }
    const followup = test.scenario === "clarify-followup";
    const question = test.turns.at(-1);
    const history = followup
      ? [
          { role: "student", text: test.turns[0], mode: "ask" },
          {
            role: "tutor",
            status: "clarify",
            text: "Which course topic, term, or worked example do you mean?",
          },
        ]
      : [];
    const focus = tutorQuery(question, "ask", undefined, history);
    const found = await retrieveEvidence(
      { course: test.course, data: course.data, customOnly: course.customOnly },
      focus.query,
      undefined,
      {
        purpose: course.customOnly ? "course-ask" : "tutor",
        practiceReference: focus.practiceReference,
      },
    );
    const packed = packTutorEvidence({
      courseTitle: course.title,
      mode: "ask",
      question,
      retrievalQuery: focus.query,
      evidence: found,
      context: "",
      history: focus.history,
    });
    const supported = test.checks.every((check) =>
      (check.alternatives ?? [check]).some((alt) =>
        packed.evidence.some(
          ({ source, text }) =>
            source.documentId === alt.documentId &&
            source.page === alt.page &&
            alt.facts.every((fact) => contains(text, fact)),
        ),
      ),
    );
    if (!supported) {
      const refs = packed.evidence
        .map(({ source }) => `${source.documentId}:${source.page}`)
        .join(", ");
      (followup ? followupMisses : misses).push(
        `${test.id} [${refs || "no evidence"}]`,
      );
    }
  }
  assert.equal(counts.size, 6);
  assert.ok([...counts.values()].every((count) => count === 3));
  for (const course of counts.keys())
    assert.deepEqual(
      liveQa.cases
        .filter((test) => test.course === course)
        .map((test) => test.scenario)
        .sort(),
      ["answerable-paraphrase", "clarify-followup", "unsupported"],
    );
  console.log(
    `Live-QA paraphrase evidence coverage: ${6 - misses.length}/6; misses: ${misses.join(", ") || "none"}. These queries informed synonym tuning; model outcomes remain untested.`,
  );
  assert.equal(misses.length, 0, "live-QA paraphrase evidence regression");
  console.log(
    `Live-QA clarification follow-up evidence: ${6 - followupMisses.length}/6; misses: ${followupMisses.join(" | ") || "none"}`,
  );
  assert.equal(
    followupMisses.length,
    0,
    "clarification follow-up packed evidence regression",
  );

  for (const [id, query] of [
    [
      "pp3-live-paraphrase",
      "For scaly skin, which preparation helps retain moisture?",
    ],
    [
      "pk-live-paraphrase",
      "How is vancomycin removed by the kidney and what proportion is removed there?",
    ],
    [
      "pk-live-clarify",
      "For the Matzke worked example, what daily amount and schedule were calculated?",
    ],
  ]) {
    const probe = liveQa.cases.find((entry) => entry.id === id);
    const corpus = holdoutSources.get(probe.course);
    const course = findCourse(probe.course);
    const body = JSON.stringify(corpus);
    const identity = [...course.data.documents]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, sha256, pages }) => [id, sha256, pages]);
    const obj = {
      size: Buffer.byteLength(body),
      customMetadata: {
        revision: hash(body),
        manifest: hash(JSON.stringify(identity)),
      },
      json: async () => JSON.parse(body),
    };
    globalThis.__fixtureBucket = {
      get: async () => obj,
      head: async () => obj,
    };
    const found = await retrieveEvidence(
      {
        course: probe.course,
        data: course.data,
        customOnly: course.customOnly,
      },
      query,
      undefined,
      { purpose: "tutor" },
    );
    const packed = packTutorEvidence({
      courseTitle: course.title,
      mode: "ask",
      question: query,
      evidence: found,
      context: "",
      history: [],
    });
    assert.ok(
      probe.checks.every((check) =>
        (check.alternatives ?? [check]).some((alt) =>
          packed.evidence.some(
            (e) =>
              e.source.documentId === alt.documentId &&
              e.source.page === alt.page &&
              alt.facts.every((fact) => contains(e.text, fact)),
          ),
        ),
      ),
      `${id}: independently worded probe missed expected evidence`,
    );
  }
  console.log("Independently worded retrieval probes passed.");

  const test = liveQa.cases.find(
    (entry) =>
      entry.course === "pharmaceutical-biotechnology" &&
      entry.scenario === "answerable-paraphrase",
  );
  const corpus = holdoutSources.get(test.course);
  const course = findCourse(test.course);
  const body = JSON.stringify(corpus);
  const identity = [...course.data.documents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  const obj = {
    size: Buffer.byteLength(body),
    customMetadata: {
      revision: hash(body),
      manifest: hash(JSON.stringify(identity)),
    },
    json: async () => JSON.parse(body),
  };
  globalThis.__fixtureBucket = { get: async () => obj, head: async () => obj };
  const scope = { course: test.course, data: course.data, customOnly: true };
  const ref = test.checks[0];
  const source = { documentId: ref.documentId, page: ref.page, label: "test" };
  assert.equal(await verifyTeachingQuote(scope, source, ref.facts[0]), true);
  assert.equal(
    await verifyTeachingQuote(
      scope,
      source,
      ref.facts[0].replace(/ /g, "  \n"),
    ),
    true,
    "whitespace normalization",
  );
  for (const kind of ["scope-guide", "exam", "exam-key", "assignment-key"]) {
    const altered = {
      ...scope,
      data: {
        ...scope.data,
        documents: scope.data.documents.map((doc) =>
          doc.id === source.documentId ? { ...doc, kind } : doc,
        ),
      },
    };
    assert.equal(
      await verifyTeachingQuote(altered, source, ref.facts[0]),
      false,
      `excluded kind ${kind}`,
    );
  }
  for (const purpose of ["noncontent", "practice", "key"]) {
    const changed = {
      ...corpus,
      pages: corpus.pages.map((page) =>
        page.documentId === source.documentId && page.page === source.page
          ? { ...page, purpose }
          : page,
      ),
    };
    const changedBody = JSON.stringify(changed);
    const changedObj = {
      size: Buffer.byteLength(changedBody),
      customMetadata: {
        revision: hash(changedBody),
        manifest: hash(JSON.stringify(identity)),
      },
      json: async () => JSON.parse(changedBody),
    };
    globalThis.__fixtureBucket = {
      get: async () => changedObj,
      head: async () => changedObj,
    };
    assert.equal(
      await verifyTeachingQuote(scope, source, ref.facts[0]),
      false,
      `excluded page purpose ${purpose}`,
    );
  }
  globalThis.__fixtureBucket = { get: async () => obj, head: async () => obj };
  assert.equal(
    await verifyTeachingQuote(scope, source, ref.facts[0] + " fabricated"),
    false,
  );
  assert.equal(
    await verifyTeachingQuote(scope, { ...source, page: null }, ref.facts[0]),
    false,
  );
  assert.equal(
    await verifyTeachingQuote(
      scope,
      { ...source, documentId: "not-a-document" },
      ref.facts[0],
    ),
    false,
  );
  globalThis.__fixtureBucket = {
    get: async () => null,
    head: async () => null,
  };
  assert.equal(
    await verifyTeachingQuote(scope, source, ref.facts[0]),
    false,
    "cached corpus must not bypass current revision check",
  );
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    verifyTeachingQuote(scope, source, ref.facts[0], aborted.signal),
  );
  console.log(
    "Teaching quote verification passed: literal source, missing, altered, stale, and abort checks.",
  );
}
