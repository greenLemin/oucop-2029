import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectMigrationData,
  findCourseCorpus,
  parseCollectArgs,
} from "./migration/collect";
import {
  pageArtifactKey,
  warnLegacyOcrArtifacts,
} from "./migration/seed.mjs";
import {
  DEFAULT_VERIFY_COURSE,
  parseVerifyArgs,
  resolveSupabaseUrl,
} from "./migration/verify.mjs";
import {
  ALL_COURSE_IDS,
  resolveSmokeCourses,
  resolveTargetUrl,
} from "./lib/smoke-config.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

// 1. OCR & seed: deterministic content-key parity, TSV confidence floor, timeout, legacy warnings
function testOcrAndSeed(): void {
  const samples: Array<[string, string, number]> = [
    ["pharmacokinetics", "l1-vancomycin", 4],
    ["pharmaceutical-care-i-health-module", "doc with spaces/1", 12],
    ["pharmacy-practice-iii", "r2_guide", 1],
  ];

  const pyOut = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      `
import io, json, pathlib, sys, tempfile
sys.path.insert(0, "scripts/migration")
import ocr

samples = json.loads(sys.argv[1])
keys = [ocr.page_artifact_key(c, d, p) for c, d, p in samples]

# High-confidence TSV (>= 55)
high_tsv = "\\n".join([
    "level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext",
    "4\\t1\\t1\\t1\\t1\\t0\\t0\\t0\\t100\\t20\\t-1\\t",
    "5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t40\\t20\\t80\\tRenal",
    "5\\t1\\t1\\t1\\t1\\t2\\t45\\t0\\t55\\t20\\t90\\tclearance",
    "5\\t1\\t1\\t1\\t2\\t1\\t0\\t25\\t60\\t20\\t70\\tformula",
])
text_hi, conf_hi = ocr.parse_tesseract_tsv(high_tsv)
assert text_hi == "Renal clearance\\nformula", f"unexpected text: {text_hi!r}"
assert abs(conf_hi - 80.0) < 1e-6, f"unexpected conf: {conf_hi}"

# Low-confidence TSV (< 55)
low_tsv = "\\n".join([
    "level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext",
    "5\\t1\\t1\\t1\\t1\\t1\\t0\\t0\\t40\\t20\\t30\\tnoise",
    "5\\t1\\t1\\t1\\t1\\t2\\t45\\t0\\t55\\t20\\t40\\tgarbled",
])
text_lo, conf_lo = ocr.parse_tesseract_tsv(low_tsv)
assert text_lo == "noise garbled"
assert conf_lo < 55.0

# Timeout enforcement with a sleeping stub binary
with tempfile.TemporaryDirectory() as tmp:
    tmp_path = pathlib.Path(tmp)
    slow_bin = tmp_path / "slow-tesseract.sh"
    slow_bin.write_text("#!/bin/sh\\nsleep 5\\n", encoding="utf-8")
    slow_bin.chmod(0o755)
    try:
        ocr.run_tesseract(b"img", timeout=0.1, page_label="pk/l1#p2", tesseract_bin=str(slow_bin))
        raise AssertionError("Expected TimeoutError")
    except TimeoutError as exc:
        assert "pk/l1#p2" in str(exc), str(exc)

    # Legacy artifact warning
    (tmp_path / "0.txt").write_text("legacy", encoding="utf-8")
    (tmp_path / "42.png").write_bytes(b"png")
    (tmp_path / f"{keys[0]}.txt").write_text("modern", encoding="utf-8")
    buf = io.StringIO()
    legacy = ocr.warn_legacy_artifacts(tmp_path, stream=buf)
    assert legacy == ["0.txt", "42.png"], legacy
    assert "legacy positional OCR" in buf.getvalue()

print(json.dumps(keys))
`,
      JSON.stringify(samples),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(
    pyOut.status,
    0,
    `ocr.py test failed:\n${pyOut.stdout}\n${pyOut.stderr}`,
  );
  const pyKeys = JSON.parse(pyOut.stdout.trim()) as string[];
  const jsKeys = samples.map(([c, d, p]) => pageArtifactKey(c, d, p));
  assert.deepEqual(
    jsKeys,
    pyKeys,
    "JS seed.mjs and Python ocr.py artifact keys must match exactly",
  );
  assert.equal(new Set(jsKeys).size, samples.length);

  // Verify seed.mjs legacy artifact detection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oucop-seed-legacy-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "7.txt"), "legacy");
    fs.writeFileSync(path.join(tmpDir, `${jsKeys[0]}.txt`), "modern");
    const legacy = warnLegacyOcrArtifacts(tmpDir);
    assert.deepEqual(legacy, ["7.txt"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 2. Upload: ValueError under python3 -O, retry logging with attempt+key, --force and --verify-remote
function testUpload(): void {
  const pyOut = spawnSync(
    "python3",
    [
      "-B",
      "-O",
      "-c",
      `
import contextlib, hashlib, io, json, pathlib, sys, tempfile
sys.path.insert(0, "scripts/migration")
import upload

assert not __debug__, "Expected python3 -O to disable assertions"

with tempfile.TemporaryDirectory() as tmp:
    tmp_path = pathlib.Path(tmp)
    pdf_bytes = b"%PDF-1.4 sample content"
    sha = hashlib.sha256(pdf_bytes).hexdigest()
    src_pdf = tmp_path / "sample.pdf"
    src_pdf.write_bytes(pdf_bytes)

    bad_pdf = tmp_path / "bad.pdf"
    bad_pdf.write_bytes(b"corrupted")

    # 1) Explicit ValueError even under python -O
    try:
        upload.verify_file_sha256(bad_pdf, sha, "course-pdfs/finals/pk/d1/x.pdf")
        raise AssertionError("Expected ValueError under python -O")
    except ValueError as exc:
        assert "SHA-256 mismatch" in str(exc)

    # Mock wrangler script backed by a local state directory
    state_dir = tmp_path / "r2-state"
    state_dir.mkdir()
    mock_wrangler = tmp_path / "mock_wrangler.py"
    mock_wrangler.write_text(
        """
import pathlib, sys
state_dir = pathlib.Path(sys.argv[1])
# args: r2 object <action> <key> --file <path> --remote [--content-type ...]
action = sys.argv[4]
key = sys.argv[5]
file_idx = sys.argv.index("--file") + 1
file_path = pathlib.Path(sys.argv[file_idx])
obj_file = state_dir / (key.replace("/", "__"))
fail_once = state_dir / "fail_once"
if action == "put":
    if fail_once.exists():
        fail_once.unlink()
        print("transient network error", file=sys.stderr)
        sys.exit(1)
    obj_file.write_bytes(file_path.read_bytes())
elif action == "get":
    if not obj_file.exists():
        print("object not found", file=sys.stderr)
        sys.exit(1)
    file_path.write_bytes(obj_file.read_bytes())
""",
        encoding="utf-8",
    )
    wrangler_cmd = [sys.executable, str(mock_wrangler), str(state_dir)]

    doc = {
        "r2_key": f"finals/pharmacokinetics/l1/{sha}.pdf",
        "sha256": sha,
        "source": str(src_pdf),
    }

    # 2) Retry logs attempt number + document key, then succeeds on attempt 2
    (state_dir / "fail_once").write_text("1", encoding="utf-8")
    stderr_buf = io.StringIO()
    with contextlib.redirect_stderr(stderr_buf):
        status = upload.upload_document(
            doc,
            root=tmp_path,
            max_attempts=3,
            wrangler_cmd=wrangler_cmd,
            sleep_fn=lambda _: None,
        )
    assert status == "uploaded", status
    err_log = stderr_buf.getvalue()
    assert "attempt 1/3" in err_log, err_log
    assert f"course-pdfs/{doc['r2_key']}" in err_log, err_log
    assert (tmp_path / sha).read_text(encoding="utf-8") == f"course-pdfs/{doc['r2_key']}"

    # 3) Default mode skips when local marker matches
    assert upload.upload_document(doc, root=tmp_path, wrangler_cmd=wrangler_cmd) == "skipped"

    # 4) --verify-remote confirms intact remote object without re-uploading
    assert upload.upload_document(doc, root=tmp_path, verify_remote=True, wrangler_cmd=wrangler_cmd) == "verified"

    # 5) --verify-remote detects missing/corrupt remote object and re-uploads
    obj_file = state_dir / (f"course-pdfs/{doc['r2_key']}".replace("/", "__"))
    obj_file.write_bytes(b"stale-corrupt")
    stderr_buf2 = io.StringIO()
    with contextlib.redirect_stderr(stderr_buf2):
        status2 = upload.upload_document(
            doc,
            root=tmp_path,
            verify_remote=True,
            wrangler_cmd=wrangler_cmd,
            sleep_fn=lambda _: None,
        )
    assert status2 == "uploaded", status2
    assert "remote verification failed" in stderr_buf2.getvalue()
    assert obj_file.read_bytes() == pdf_bytes

    # 6) --force ignores local marker and re-uploads
    assert upload.upload_document(doc, root=tmp_path, force=True, wrangler_cmd=wrangler_cmd, sleep_fn=lambda _: None) == "uploaded"

print("upload checks ok")
`,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(
    pyOut.status,
    0,
    `upload.py test failed:\n${pyOut.stdout}\n${pyOut.stderr}`,
  );
}

// 3. Collect: parameterized paths, dynamic corpus.json discovery, manifest-derived & opt-in count checks
function testCollect(): void {
  assert.throws(
    () => parseCollectArgs([], {}),
    /Missing export directory/,
    "collect.ts should fail fast when neither --export-dir nor P2_EXPORT is set",
  );

  const parsedEnv = parseCollectArgs([], { P2_EXPORT: "/tmp/example-export" });
  assert.equal(parsedEnv.exportDir, "/tmp/example-export");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oucop-collect-test-"));
  try {
    const exportDir = path.join(tmpRoot, "exports");
    const dataDir = path.join(tmpRoot, "data");
    const outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(path.join(exportDir, "alpha-bucket", "course-a"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(exportDir, "beta-bucket", "course-b"), {
      recursive: true,
    });
    fs.mkdirSync(dataDir, { recursive: true });

    const pdfA = Buffer.from("%PDF-1.4 course-a");
    const pdfB = Buffer.from("%PDF-1.4 course-b-longer");
    const shaA = createHash("sha256").update(pdfA).digest("hex");
    const shaB = createHash("sha256").update(pdfB).digest("hex");
    fs.writeFileSync(path.join(exportDir, "alpha-bucket", "a.pdf"), pdfA);
    fs.writeFileSync(path.join(exportDir, "beta-bucket", "b.pdf"), pdfB);

    fs.writeFileSync(
      path.join(exportDir, "alpha-bucket", "course-a", "corpus.json"),
      JSON.stringify({
        documents: [{ id: "d1", sha256: shaA }],
        pages: [
          { documentId: "d1", page: 1, text: "Page 1", purpose: "teaching" },
          { documentId: "d1", page: 2, text: "Page 2", purpose: "teaching" },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(exportDir, "beta-bucket", "course-b", "corpus.json"),
      JSON.stringify({
        documents: [{ id: "d2", sha256: shaB }],
        pages: [
          { documentId: "d2", page: 1, text: "Only page", purpose: "teaching" },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(dataDir, "course-a.json"),
      JSON.stringify({
        documents: [
          { id: "d1", file: "a.pdf", sha256: shaA, bytes: pdfA.length, pages: 2 },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, "course-b.json"),
      JSON.stringify({
        documents: [
          { id: "d2", file: "b.pdf", sha256: shaB, bytes: pdfB.length, pages: 1 },
        ],
      }),
    );
    // Non-course JSON file without `documents` should be skipped
    fs.writeFileSync(
      path.join(dataDir, "meta.json"),
      JSON.stringify({ version: 1 }),
    );

    const summary = collectMigrationData({
      exportDir,
      dataDir,
      outDir,
    });
    assert.deepEqual(summary, {
      docsCount: 2,
      pagesCount: 3,
      manifestDocs: 2,
      manifestPages: 3,
    });

    // Opt-in count flags succeed when matching and fail when mismatched
    collectMigrationData({
      exportDir,
      dataDir,
      outDir,
      expectedDocs: 2,
      expectedPages: 3,
    });
    assert.throws(
      () =>
        collectMigrationData({
          exportDir,
          dataDir,
          outDir,
          expectedDocs: 99,
        }),
      /--expected-docs/,
    );
    assert.throws(
      () =>
        collectMigrationData({
          exportDir,
          dataDir,
          outDir,
          expectedPages: 99,
        }),
      /--expected-pages/,
    );

    // Ambiguous corpus.json across two subdirectories fails fast unless --subdirs disambiguates
    fs.mkdirSync(path.join(exportDir, "gamma-bucket", "course-a"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(exportDir, "gamma-bucket", "course-a", "corpus.json"),
      JSON.stringify({ documents: [], pages: [] }),
    );
    assert.throws(
      () => findCourseCorpus(exportDir, "course-a"),
      /Ambiguous corpus\.json/,
    );
    assert.equal(
      findCourseCorpus(exportDir, "course-a", ["alpha-bucket"]),
      path.join(exportDir, "alpha-bucket", "course-a", "corpus.json"),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function makeEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", ...overrides };
}

// 4. Verify: parameterized SUPABASE_URL / EXPECTED_SUPABASE_URL and --course / --all-courses
function testVerify(): void {
  // Staging & local URLs accepted without hardcoded production project
  assert.equal(
    resolveSupabaseUrl({
      env: makeEnv({ SUPABASE_URL: "https://staging-project.supabase.co/" }),
    }),
    "https://staging-project.supabase.co",
  );
  assert.equal(
    resolveSupabaseUrl({
      env: makeEnv({ SUPABASE_URL: "http://127.0.0.1:54321" }),
    }),
    "http://127.0.0.1:54321",
  );
  assert.throws(
    () => resolveSupabaseUrl({ env: makeEnv() }),
    /Missing required SUPABASE_URL/,
  );
  assert.equal(
    resolveSupabaseUrl({
      env: makeEnv({
        SUPABASE_URL: "https://staging-project.supabase.co/",
        EXPECTED_SUPABASE_URL: "https://staging-project.supabase.co",
      }),
    }),
    "https://staging-project.supabase.co",
  );
  assert.throws(
    () =>
      resolveSupabaseUrl({
        env: makeEnv({
          SUPABASE_URL: "https://staging-project.supabase.co",
          EXPECTED_SUPABASE_URL: "https://prod-project.supabase.co",
        }),
      }),
    /does not match EXPECTED_SUPABASE_URL/,
  );

  // Backward-compatible default: pharmacokinetics
  const defaultParsed = parseVerifyArgs({ argv: ["--embedding"], env: makeEnv() });
  assert.deepEqual(defaultParsed.courses, [DEFAULT_VERIFY_COURSE]);
  assert.equal(defaultParsed.embedding, true);

  // Explicit --course and URL separation
  const previewUrl =
    "https://pr-42-oucop-2029.jacobalmeida200211.workers.dev";
  const singleCourse = parseVerifyArgs({
    argv: ["--course", "pharmacy-practice-iii", previewUrl, "--ai"],
    env: makeEnv(),
  });
  assert.deepEqual(singleCourse.courses, ["pharmacy-practice-iii"]);
  assert.equal(singleCourse.ai, true);
  assert.equal(
    (
      resolveTargetUrl as (opts: {
        mode: "read-only" | "mutating";
        argv?: string[];
        env?: Record<string, string | undefined>;
      }) => string
    )({
      mode: "mutating",
      argv: singleCourse.urlArgs,
      env: makeEnv(),
    }),
    previewUrl,
  );

  // --all-courses matches resolveSmokeCourses
  const allActive = parseVerifyArgs({ argv: ["--all-courses"], env: makeEnv() });
  assert.deepEqual(allActive.courses, resolveSmokeCourses({ env: makeEnv() }));

  const allIncludingInactive = parseVerifyArgs({
    argv: ["--all-courses"],
    env: makeEnv({ INCLUDE_INACTIVE_COURSES: "1" }),
  });
  assert.deepEqual(allIncludingInactive.courses, [...ALL_COURSE_IDS]);

  // Inactive course rejected unless INCLUDE_INACTIVE_COURSES=1
  assert.throws(
    () =>
      parseVerifyArgs({
        argv: ["--course=public-health-policy"],
        env: makeEnv(),
      }),
    /INCLUDE_INACTIVE_COURSES=1/,
  );
  assert.deepEqual(
    parseVerifyArgs({
      argv: ["--course=public-health-policy"],
      env: makeEnv({ INCLUDE_INACTIVE_COURSES: "1" }),
    }).courses,
    ["public-health-policy"],
  );

  // Conflicting flags rejected
  assert.throws(
    () =>
      parseVerifyArgs({
        argv: ["--all-courses", "--course", "pharmacokinetics"],
        env: makeEnv(),
      }),
    /Cannot combine --all-courses with --course/,
  );
  assert.throws(
    () =>
      parseVerifyArgs({
        argv: ["--course", "nonexistent-course"],
        env: makeEnv(),
      }),
    /Unknown course/,
  );
}

testOcrAndSeed();
testUpload();
testCollect();
testVerify();
console.log("Migration script state, timeout, confidence, path, and URL checks passed");
