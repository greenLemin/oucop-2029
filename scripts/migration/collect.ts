import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { edition, editionPages } from "../../lib/finals/editions";

export function compareLexicographical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function listCourseDataFiles(dataDir = "data"): string[] {
  return fs.readdirSync(dataDir).sort(compareLexicographical);
}

export function runCollect() {
  const src = process.env.P2_EXPORT || "../P2 Finals Launcher/outputs";
  const read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
  const files = new Map<string, string>();
  function scan(dir: string) {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => compareLexicographical(a.name, b.name));
    for (const item of entries) {
      const file = path.join(dir, item.name);
      if (item.isDirectory() && item.name !== "node_modules") scan(file);
      if ((item.isFile() || item.isSymbolicLink()) && /\.pdf$/i.test(item.name))
        files.set(
          createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
          file,
        );
    }
  }
  scan(src);
  const originalEditions = path.resolve(src, "../public/finals/editions");
  if (fs.existsSync(originalEditions)) scan(originalEditions);
  if (fs.existsSync("outputs/backup/editions")) scan("outputs/backup/editions");
  if (fs.existsSync("public/finals/editions")) scan("public/finals/editions");
  const out = "outputs/migrate";
  fs.mkdirSync(out, { recursive: true });
  const docs = [],
    pages = [];
  for (const file of listCourseDataFiles("data")) {
    const data = read("data/" + file);
    if (!data.documents) continue;
    const course = file.slice(0, -5);
    const base = read(
      path.join(
        src,
        ["pharmaceutical-care-i-health-module", "public-health-policy"].includes(
          course,
        )
          ? "upchecks"
          : "final-mock-release",
        course,
        "corpus.json",
      ),
    );
    const patch = edition(course);
    const revised = patch ? editionPages(data, patch) : [];
    for (const d of data.documents) {
      const source = files.get(d.sha256);
      if (!source || fs.statSync(source).size !== d.bytes) throw Error(d.file);
      const r2_key = "finals/" + course + "/" + d.id + "/" + d.sha256 + ".pdf";
      docs.push({ course, ...d, r2_key, source: path.resolve(source) });
      const list = base.documents.some(
        (q: { id: string; sha256: string }) =>
          q.id === d.id && q.sha256 === d.sha256,
      )
        ? base.pages
        : patch?.files[d.id] === d.sha256
          ? revised
          : [];
      for (let page = 1; page <= d.pages; page++) {
        const found = list.filter(
          (r: { documentId: string; page: number }) =>
            r.documentId === d.id && r.page === page,
        );
        if (found.length !== 1) throw Error(d.file + " " + page);
        pages.push({ course, ...found[0] });
      }
    }
  }
  if (docs.length !== 202 || pages.length !== 5741)
    throw Error("Catalog changed");
  for (const [name, rows] of Object.entries({ docs, pages }))
    fs.writeFileSync(out + "/" + name + ".json", JSON.stringify(rows));
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  runCollect();
}
