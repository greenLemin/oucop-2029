import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createPostgrestClient } from "./supabase-clients.mjs";

const LEGACY_OCR_RE = /^\d+\.(?:txt|png)$/;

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

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const db = createPostgrestClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SECRET_KEY,
  );
  const root = "outputs/migrate/";
  warnLegacyOcrArtifacts(root);
  const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
  const docs = read(root + "docs.json"),
    rows = read(root + "pages.json");
  const hash = (x) =>
    createHash("sha256").update(JSON.stringify(x)).digest("hex");
  const tables = {
    courses: [],
    documents: [],
    pages: [],
    chunks: [],
    objectives: [],
    practice_exams: [],
    practice_questions: [],
    drills: [],
  };
  for (const [i, p] of rows.entries()) {
    const ocr = path.join(
      root,
      `${pageArtifactKey(p.course, p.documentId, p.page)}.txt`,
    );
    if (fs.existsSync(ocr)) {
      p.text = [p.text.trim(), fs.readFileSync(ocr, "utf8").trim()]
        .filter(Boolean)
        .join("\n");
      if (
        p.purpose === "noncontent" &&
        [
          2863, 5015, 5020, 5036, 5047, 5054, 5056, 5089, 5090, 5107, 5110, 5111,
          5112, 5113, 5121, 5122, 5123, 5125, 5126, 5131, 5132, 5144, 5150, 5176,
          5183, 5224, 5236, 5242, 5263,
        ].includes(i)
      )
        p.purpose = "teaching";
    }
    if (i === 3634) p.text = "Questions?";
    p.text = p.text.replaceAll(String.fromCharCode(0), " ");
    const ref = { course: p.course, document_id: p.documentId, page: p.page };
    tables.pages.push({ ...ref, purpose: p.purpose, body: p.text });
    const chars = Array.from(p.text.trim());
    for (let j = 0; j < chars.length; j += 1640) {
      tables.chunks.push({
        ...ref,
        id: tables.chunks.length + 1,
        ordinal: j / 1640,
        body: chars.slice(j, j + 1800).join(""),
      });
      if (j + 1800 >= chars.length) break;
    }
  }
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
      documents: courseDocs.map(({ id, sha256, pages }) => ({ id, sha256, pages })),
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
    snapshots.push({ course, revision, corpus });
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
  for (const [table, items] of Object.entries(tables)) {
    for (let i = 0; i < items.length; i += 150) {
      const { error } = await db.from(table).upsert(items.slice(i, i + 150));
      if (error) throw Error(table + ": " + error.message);
    }
    console.log(table, items.length);
  }
}
