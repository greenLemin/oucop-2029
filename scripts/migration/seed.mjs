import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createPostgrestClient } from "./supabase-clients.mjs";

const LEGACY_OCR_RE = /^\d+\.(?:txt|png)$/;

export function pageKey(course, documentId, page) {
  return `${course}\0${documentId}\0${page}`;
}

export function pageArtifactKey(course, documentId, page) {
  const digest = createHash("sha256")
    .update(`${course}\0${documentId}\0${page}`)
    .digest("hex")
    .slice(0, 12);
  const slug = `${course}__${documentId}__p${page}`
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${slug}__${digest}`;
}

export function warnLegacyOcrArtifacts(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const legacy = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LEGACY_OCR_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (legacy.length > 0) {
    const preview = legacy.slice(0, 5).join(", ");
    const suffix = legacy.length > 5 ? ` (+${legacy.length - 5} more)` : "";
    console.warn(
      `[seed] warning: found ${legacy.length} legacy positional OCR artifact(s) in ${rootDir} (${preview}${suffix}); ignoring them in favor of content-keyed artifacts.`,
    );
  }
  return legacy;
}

export const OCR_TEACHING_PAGE_OVERRIDES = [
  { course: "pharmacokinetics", documentId: "l5-slides", page: 23 },
  { course: "public-health-policy", documentId: "l1-government-insurance", page: 9 },
  { course: "public-health-policy", documentId: "l1-government-insurance", page: 14 },
  { course: "public-health-policy", documentId: "l1-government-insurance", page: 30 },
  { course: "public-health-policy", documentId: "l1-government-insurance", page: 41 },
  { course: "public-health-policy", documentId: "l1-government-insurance", page: 48 },
  { course: "public-health-policy", documentId: "l1-government-insurance", page: 50 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 2 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 3 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 20 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 23 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 24 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 25 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 26 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 34 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 35 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 36 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 38 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 39 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 44 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 45 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 57 },
  { course: "public-health-policy", documentId: "l2-medicare-medicaid", page: 63 },
  { course: "public-health-policy", documentId: "l3-counter-detailing", page: 12 },
  { course: "public-health-policy", documentId: "l3-counter-detailing", page: 19 },
  { course: "public-health-policy", documentId: "l4-hospitals", page: 16 },
  { course: "public-health-policy", documentId: "l4-hospitals", page: 28 },
  { course: "public-health-policy", documentId: "l4-hospitals", page: 34 },
  { course: "public-health-policy", documentId: "l4-hospitals", page: 55 },
];

export const PAGE_TEXT_OVERRIDES = [
  {
    course: "pharmacy-practice-iii",
    documentId: "l4-slides",
    page: 31,
    text: "Questions?",
  },
];

const OCR_TEACHING_PAGE_KEYS = new Set(
  OCR_TEACHING_PAGE_OVERRIDES.map(({ course, documentId, page }) =>
    pageKey(course, documentId, page),
  ),
);

const PAGE_TEXT_OVERRIDE_MAP = new Map(
  PAGE_TEXT_OVERRIDES.map(({ course, documentId, page, text }) => [
    pageKey(course, documentId, page),
    text,
  ]),
);

const hash = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");

export function applyPageOverrides(rows, { readOcrText } = {}) {
  return rows.map((row, index) => {
    const page = { ...row };
    const key = pageKey(page.course, page.documentId, page.page);
    const ocrText = readOcrText ? readOcrText(index, page) : null;
    if (ocrText !== null && ocrText !== undefined) {
      page.text = [page.text.trim(), ocrText.trim()].filter(Boolean).join("\n");
      if (page.purpose === "noncontent" && OCR_TEACHING_PAGE_KEYS.has(key)) {
        page.purpose = "teaching";
      }
    }
    if (PAGE_TEXT_OVERRIDE_MAP.has(key)) {
      page.text = PAGE_TEXT_OVERRIDE_MAP.get(key);
    }
    page.text = page.text.replaceAll(String.fromCharCode(0), " ");
    return page;
  });
}

export async function seedDatabase(db, tables, snapshots, { log = console.log } = {}) {
  for (const [table, items] of Object.entries(tables)) {
    for (let i = 0; i < items.length; i += 150) {
      const { error } = await db.from(table).upsert(items.slice(i, i + 150));
      if (error) throw Error(table + ": " + error.message);
    }
    log(table, items.length);
  }
  for (const { course, manifest, revision, corpus } of snapshots) {
    const { error } = await db.rpc("replace_corpus", {
      course_id: course,
      expected_manifest: manifest,
      new_revision: revision,
      items: corpus.pages,
    });
    if (error) throw Error(`replace_corpus (${course}): ${error.message}`);
    log("replace_corpus", course, corpus.pages.length);
  }
}

export async function runSeed() {
  const db = createPostgrestClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY,
  );
  const root = "outputs/migrate/";
  warnLegacyOcrArtifacts(root);
  const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
  const docs = read(root + "docs.json");
  const rows = applyPageOverrides(read(root + "pages.json"), {
    readOcrText(_i, p) {
      const ocr = path.join(
        root,
        `${pageArtifactKey(p.course, p.documentId, p.page)}.txt`,
      );
      return fs.existsSync(ocr) ? fs.readFileSync(ocr, "utf8") : null;
    },
  });
  const tables = {
    courses: [],
    documents: [],
    objectives: [],
    practice_exams: [],
    practice_questions: [],
    drills: [],
  };
  const snapshots = [];
  for (const course of new Set(docs.map((d) => d.course))) {
    const data = read("data/" + course + ".json");
    const manifest = hash(
      [...data.documents]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((d) => [d.id, d.sha256, d.pages]),
    );
    const courseDocs = docs.filter((d) => d.course === course);
    const courseRows = rows.filter((p) => p.course === course);
    const corpus = {
      course,
      manifest,
      documents: courseDocs.map(({ id, sha256, pages }) => ({
        id,
        sha256,
        pages,
      })),
      pages: courseRows.map(({ documentId, page, text, purpose }) => ({
        documentId,
        page,
        text,
        purpose,
      })),
    };
    // Revision is the SHA-256 of the exact canonical snapshot uploaded to R2 so
    // readCorpus can verify content integrity against courses.revision.
    const revision = hash(corpus);
    snapshots.push({ course, manifest, revision, corpus });
    tables.courses.push({
      id: course,
      manifest,
      revision,
      final_scope: data.finalScope ?? null,
    });
    for (const d of courseDocs) {
      const { source, r2_key, ...metadata } = d;
      if (!fs.existsSync(source) && !fs.existsSync(root + d.sha256))
        throw Error(d.file);
      if (fs.readFileSync(root + d.sha256, "utf8") !== "course-pdfs/" + r2_key)
        throw Error(d.file);
      tables.documents.push({
        course,
        id: d.id,
        r2_key,
        sha256: d.sha256,
        pages: d.pages,
        metadata,
      });
    }
    data.objectives.forEach((payload) =>
      tables.objectives.push({ course, id: payload.id, payload }),
    );
    data.drills.forEach((payload, ordinal) =>
      tables.drills.push({ course, ordinal, payload }),
    );
    for (const [version, items] of Object.entries(data.exams)) {
      tables.practice_exams.push({ course, version });
      items.forEach((payload, ordinal) =>
        tables.practice_questions.push({ course, version, ordinal, payload }),
      );
    }
  }
  const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "oucop-corpus-"));
  try {
    for (const { course, revision, corpus } of snapshots) {
      const file = path.join(snapshotDir, `${course}-${revision}.json`);
      fs.writeFileSync(file, JSON.stringify(corpus));
      const key = `course-pdfs/finals/${course}/corpus-${revision}.json`;
      execFileSync(
        "node",
        [
          "node_modules/wrangler/bin/wrangler.js",
          "r2",
          "object",
          "put",
          key,
          "--file",
          file,
          "--remote",
          "--content-type",
          "application/json",
        ],
        { stdio: "inherit" },
      );
      console.log("snapshot", key);
    }
  } finally {
    fs.rmSync(snapshotDir, { recursive: true, force: true });
  }
  await seedDatabase(db, tables, snapshots);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  await runSeed();
}
