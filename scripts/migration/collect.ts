import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { edition, editionPages } from "../../lib/finals/editions";

export function compareLexicographical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function listCourseDataFiles(dataDir = "data"): string[] {
  return fs
    .readdirSync(dataDir)
    .filter((file) => file.endsWith(".json"))
    .sort(compareLexicographical);
}

export interface CollectOptions {
  exportDir: string;
  outDir: string;
  dataDir: string;
  subdirs?: string[];
  expectedDocs?: number;
  expectedPages?: number;
}

interface CourseDocument {
  id: string;
  file: string;
  sha256: string;
  bytes: number;
  pages: number;
  [key: string]: unknown;
}

interface CoursePage {
  documentId: string;
  page: number;
  text: string;
  purpose: string;
  [key: string]: unknown;
}

interface CourseManifest {
  documents?: CourseDocument[];
  [key: string]: unknown;
}

interface BaseCorpus {
  documents: Array<{ id: string; sha256: string }>;
  pages: CoursePage[];
}

function parseNonNegativeInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for ${flag}: "${raw}"`);
  }
  return Number.parseInt(raw, 10);
}

function readFlagValue(argv: string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return next;
}

export function parseCollectArgs(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): CollectOptions {
  let exportDir = env.P2_EXPORT?.trim() || "";
  let outDir = "outputs/migrate";
  let dataDir = "data";
  let subdirs: string[] | undefined;
  let expectedDocs: number | undefined;
  let expectedPages: number | undefined;
  let positionalExport: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--export-dir") {
      exportDir = readFlagValue(argv, i, "--export-dir");
      i += 1;
    } else if (arg.startsWith("--export-dir=")) {
      exportDir = arg.slice("--export-dir=".length).trim();
    } else if (arg === "--out-dir") {
      outDir = readFlagValue(argv, i, "--out-dir");
      i += 1;
    } else if (arg.startsWith("--out-dir=")) {
      outDir = arg.slice("--out-dir=".length).trim();
    } else if (arg === "--data-dir") {
      dataDir = readFlagValue(argv, i, "--data-dir");
      i += 1;
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length).trim();
    } else if (arg === "--subdirs") {
      subdirs = readFlagValue(argv, i, "--subdirs")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (arg.startsWith("--subdirs=")) {
      subdirs = arg
        .slice("--subdirs=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--expected-docs") {
      expectedDocs = parseNonNegativeInt(
        "--expected-docs",
        readFlagValue(argv, i, "--expected-docs"),
      );
      i += 1;
    } else if (arg.startsWith("--expected-docs=")) {
      expectedDocs = parseNonNegativeInt(
        "--expected-docs",
        arg.slice("--expected-docs=".length),
      );
    } else if (arg === "--expected-pages") {
      expectedPages = parseNonNegativeInt(
        "--expected-pages",
        readFlagValue(argv, i, "--expected-pages"),
      );
      i += 1;
    } else if (arg.startsWith("--expected-pages=")) {
      expectedPages = parseNonNegativeInt(
        "--expected-pages",
        arg.slice("--expected-pages=".length),
      );
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (positionalExport === undefined) {
      positionalExport = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  const resolvedExport = (positionalExport ?? exportDir).trim();
  if (!resolvedExport) {
    throw new Error(
      "Missing export directory. Pass --export-dir <path> or set P2_EXPORT.",
    );
  }

  return {
    exportDir: resolvedExport,
    outDir,
    dataDir,
    subdirs: subdirs && subdirs.length > 0 ? subdirs : undefined,
    expectedDocs,
    expectedPages,
  };
}

export function findCourseCorpus(
  exportDir: string,
  course: string,
  subdirs?: string[],
): string {
  const candidates: string[] = [];
  if (subdirs && subdirs.length > 0) {
    for (const sub of subdirs) {
      candidates.push(path.join(exportDir, sub, course, "corpus.json"));
    }
  } else {
    candidates.push(path.join(exportDir, course, "corpus.json"));
    const entries = fs
      .readdirSync(exportDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => entry.name)
      .sort(compareLexicographical);
    for (const entryName of entries) {
      candidates.push(path.join(exportDir, entryName, course, "corpus.json"));
    }
  }

  const matches = candidates.filter((candidate) => fs.existsSync(candidate));
  if (matches.length === 0) {
    throw new Error(
      `Could not locate corpus.json for course "${course}" under "${exportDir}" (checked ${candidates.length} path(s)).`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous corpus.json for course "${course}": found multiple matches (${matches.join(", ")}). Pass --subdirs to disambiguate.`,
    );
  }
  return matches[0];
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

function scanPdfs(dir: string, files: Map<string, string>): void {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => compareLexicographical(a.name, b.name));
  for (const item of entries) {
    const file = path.join(dir, item.name);
    if (item.isDirectory() && item.name !== "node_modules") {
      scanPdfs(file, files);
    }
    if ((item.isFile() || item.isSymbolicLink()) && /\.pdf$/i.test(item.name)) {
      files.set(
        createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
        file,
      );
    }
  }
}

export function collectMigrationData(options: CollectOptions): {
  docsCount: number;
  pagesCount: number;
  manifestDocs: number;
  manifestPages: number;
} {
  if (!fs.existsSync(options.exportDir)) {
    throw new Error(`Export directory does not exist: ${options.exportDir}`);
  }
  const files = new Map<string, string>();
  scanPdfs(options.exportDir, files);
  const originalEditions = path.resolve(
    options.exportDir,
    "../public/finals/editions",
  );
  if (fs.existsSync(originalEditions)) scanPdfs(originalEditions, files);
  if (fs.existsSync("outputs/backup/editions")) {
    scanPdfs("outputs/backup/editions", files);
  }
  if (fs.existsSync("public/finals/editions")) {
    scanPdfs("public/finals/editions", files);
  }

  fs.mkdirSync(options.outDir, { recursive: true });
  const docs: Array<Record<string, unknown>> = [];
  const pages: Array<Record<string, unknown>> = [];
  let manifestDocs = 0;
  let manifestPages = 0;

  const dataFiles = listCourseDataFiles(options.dataDir);

  for (const file of dataFiles) {
    const data = readJson<CourseManifest>(path.join(options.dataDir, file));
    if (!data.documents) continue;
    const course = file.slice(0, -5);
    manifestDocs += data.documents.length;
    manifestPages += data.documents.reduce((sum, doc) => sum + doc.pages, 0);

    const corpusPath = findCourseCorpus(
      options.exportDir,
      course,
      options.subdirs,
    );
    const base = readJson<BaseCorpus>(corpusPath);
    const patch = edition(course);
    const revised = patch ? editionPages(data as never, patch) : [];

    for (const d of data.documents) {
      const source = files.get(d.sha256);
      if (!source || fs.statSync(source).size !== d.bytes) {
        throw new Error(`Missing or mismatched PDF for ${course}/${d.file}`);
      }
      const r2_key = `finals/${course}/${d.id}/${d.sha256}.pdf`;
      docs.push({ course, ...d, r2_key, source: path.resolve(source) });
      const list = base.documents.some(
        (q) => q.id === d.id && q.sha256 === d.sha256,
      )
        ? base.pages
        : patch?.files[d.id] === d.sha256
          ? revised
          : [];
      for (let page = 1; page <= d.pages; page += 1) {
        const found = list.filter(
          (r) => r.documentId === d.id && r.page === page,
        );
        if (found.length !== 1) {
          throw new Error(
            `Expected exactly 1 page entry for ${course}/${d.file} page ${page}, found ${found.length}`,
          );
        }
        pages.push({ course, ...found[0] });
      }
    }
  }

  if (docs.length !== manifestDocs || pages.length !== manifestPages) {
    throw new Error(
      `Collected counts (${docs.length} docs, ${pages.length} pages) do not match manifest totals (${manifestDocs} docs, ${manifestPages} pages).`,
    );
  }
  if (
    options.expectedDocs !== undefined &&
    docs.length !== options.expectedDocs
  ) {
    throw new Error(
      `Expected ${options.expectedDocs} documents (--expected-docs), collected ${docs.length}.`,
    );
  }
  if (
    options.expectedPages !== undefined &&
    pages.length !== options.expectedPages
  ) {
    throw new Error(
      `Expected ${options.expectedPages} pages (--expected-pages), collected ${pages.length}.`,
    );
  }

  for (const [name, rows] of Object.entries({ docs, pages })) {
    fs.writeFileSync(
      path.join(options.outDir, `${name}.json`),
      JSON.stringify(rows),
    );
  }

  return {
    docsCount: docs.length,
    pagesCount: pages.length,
    manifestDocs,
    manifestPages,
  };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const options = parseCollectArgs();
  const summary = collectMigrationData(options);
  console.log(
    `Collected ${summary.docsCount} documents and ${summary.pagesCount} pages into ${options.outDir}`,
  );
}
