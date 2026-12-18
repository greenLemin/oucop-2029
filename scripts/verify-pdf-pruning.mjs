import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { build } from "esbuild";

const bundled = await build({
  stdin: {
    contents: `export { coursePdfObjectKey, importPdf, pruneOrphanCoursePdfs } from './lib/finals/files';`,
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
        builder.onResolve({ filter: /^\.\/db$/ }, () => ({
          path: "fixture-db",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: `
            export const bucket = () => globalThis.__pdfPruneFixtureBucket;
            export class FinalsError extends Error {
              readonly isFinalsError = true;
              constructor(message, status = 400) {
                super(message);
                this.status = status;
              }
            }
          `,
          loader: "ts",
        }));
      },
    },
  ],
});

const { coursePdfObjectKey, importPdf, pruneOrphanCoursePdfs } = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundled.outputFiles[0].text).toString("base64")
);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeDoc(id, content) {
  const bytes = Buffer.from(content);
  return {
    bytes,
    doc: {
      id,
      title: id,
      file: `${id}.pdf`,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
      pages: 1,
      group: "Lectures",
      kind: "lecture",
      relativePath: `${id}.pdf`,
    },
  };
}

function makePdfRequest(bytes, contentType = "application/pdf") {
  return new Request("https://example.test/api/finals-admin", {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: bytes,
  });
}

function createFakeBucket(initialKeys = [], options = {}) {
  const store = new Map(initialKeys.map((key) => [key, new Uint8Array([1, 2, 3])]));
  const calls = { put: [], list: [], delete: [] };
  const maxPageSize = options.maxPageSize ?? 1000;

  return {
    store,
    calls,
    async put(key, value) {
      calls.put.push(key);
      if (options.failPut) throw new Error("Simulated R2 put failure");
      store.set(key, value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array());
      return { key };
    },
    async list(listOptions = {}) {
      calls.list.push(listOptions);
      if (options.failList) throw new Error("Simulated R2 list failure");
      const prefix = listOptions.prefix ?? "";
      const requestedLimit = listOptions.limit ?? 1000;
      const limit = Math.min(requestedLimit, maxPageSize);
      const matching = [...store.keys()].filter((key) => key.startsWith(prefix)).sort();
      const startIndex = listOptions.cursor
        ? matching.findIndex((key) => key > listOptions.cursor)
        : 0;
      if (startIndex === -1) {
        return { objects: [], delimitedPrefixes: [], truncated: false };
      }
      const slice = matching.slice(startIndex, startIndex + limit);
      const truncated = startIndex + slice.length < matching.length;
      const objects = slice.map((key) => ({ key }));
      return truncated
        ? { objects, delimitedPrefixes: [], truncated: true, cursor: slice[slice.length - 1] }
        : { objects, delimitedPrefixes: [], truncated: false };
    },
    async delete(keys) {
      const batch = Array.isArray(keys) ? keys : [keys];
      calls.delete.push(batch);
      if (options.failDelete) throw new Error("Simulated R2 delete failure");
      for (const key of batch) store.delete(key);
    },
  };
}

// 1. Re-importing a document with a new SHA-256 deletes old hash keys, keeps the active hash key,
//    and preserves other documents (including prefix-similar IDs) and other courses.
{
  const oldV1 = makeDoc("doc-1", "%PDF-1.4 old version 1");
  const oldV2 = makeDoc("doc-1", "%PDF-1.4 old version 2");
  const current = makeDoc("doc-1", "%PDF-1.4 current version 3");
  const siblingPrefixDoc = makeDoc("doc-10", "%PDF-1.4 sibling prefix");
  const otherCourseDoc = makeDoc("doc-1", "%PDF-1.4 other course");

  const oldV1Key = coursePdfObjectKey("pharmacokinetics", oldV1.doc);
  const oldV2Key = coursePdfObjectKey("pharmacokinetics", oldV2.doc);
  const currentKey = coursePdfObjectKey("pharmacokinetics", current.doc);
  const siblingKey = coursePdfObjectKey("pharmacokinetics", siblingPrefixDoc.doc);
  const otherCourseKey = coursePdfObjectKey("pharmacy-practice-iii", otherCourseDoc.doc);
  const corpusKey = "finals-index/pharmacokinetics/corpus.json";

  const fake = createFakeBucket([oldV1Key, oldV2Key, siblingKey, otherCourseKey, corpusKey]);
  globalThis.__pdfPruneFixtureBucket = fake;

  await importPdf("pharmacokinetics", current.doc, makePdfRequest(current.bytes));

  assert.equal(fake.store.has(currentKey), true, "active hash key must be stored");
  assert.equal(fake.store.has(oldV1Key), false, "superseded hash v1 must be deleted");
  assert.equal(fake.store.has(oldV2Key), false, "superseded hash v2 must be deleted");
  assert.equal(fake.store.has(siblingKey), true, "prefix-similar document must be preserved");
  assert.equal(fake.store.has(otherCourseKey), true, "same doc id in another course must be preserved");
  assert.equal(fake.store.has(corpusKey), true, "non-finals corpus key must be preserved");
}

// 2. Re-importing the exact same SHA-256 keeps the object and issues no delete calls.
{
  const current = makeDoc("doc-1", "%PDF-1.4 identical");
  const currentKey = coursePdfObjectKey("pharmacokinetics", current.doc);
  const fake = createFakeBucket([currentKey]);
  globalThis.__pdfPruneFixtureBucket = fake;

  await importPdf("pharmacokinetics", current.doc, makePdfRequest(current.bytes));

  assert.equal(fake.store.has(currentKey), true, "active hash key must remain stored");
  assert.equal(fake.calls.delete.length, 0, "no delete call when no superseded keys exist");
}

// 3. Multi-page superseded cleanup under a document prefix deletes all older hashes across pages.
{
  const old1 = makeDoc("doc-1", "%PDF-1.4 v1");
  const old2 = makeDoc("doc-1", "%PDF-1.4 v2");
  const old3 = makeDoc("doc-1", "%PDF-1.4 v3");
  const current = makeDoc("doc-1", "%PDF-1.4 v4");

  const old1Key = coursePdfObjectKey("pharmacokinetics", old1.doc);
  const old2Key = coursePdfObjectKey("pharmacokinetics", old2.doc);
  const old3Key = coursePdfObjectKey("pharmacokinetics", old3.doc);
  const currentKey = coursePdfObjectKey("pharmacokinetics", current.doc);

  const fake = createFakeBucket([old1Key, old2Key, old3Key], { maxPageSize: 2 });
  globalThis.__pdfPruneFixtureBucket = fake;

  await importPdf("pharmacokinetics", current.doc, makePdfRequest(current.bytes));

  assert.equal(fake.store.has(currentKey), true, "active hash key must remain stored");
  assert.equal(fake.store.has(old1Key), false, "page 1 stale hash must be deleted");
  assert.equal(fake.store.has(old2Key), false, "page 1/2 stale hash must be deleted");
  assert.equal(fake.store.has(old3Key), false, "page 2 stale hash must be deleted");
  assert.ok(fake.calls.list.length >= 2, "cleanup should paginate when list is truncated");
}

// 4. Failed validation or failed put() must never trigger list/delete or remove existing PDFs.
{
  const oldDoc = makeDoc("doc-1", "%PDF-1.4 old valid");
  const newDoc = makeDoc("doc-1", "%PDF-1.4 new expected");
  const wrongContent = Buffer.from("%PDF-1.4 wrong bytes!");
  const oldKey = coursePdfObjectKey("pharmacokinetics", oldDoc.doc);

  const fakeValidation = createFakeBucket([oldKey]);
  globalThis.__pdfPruneFixtureBucket = fakeValidation;
  await assert.rejects(
    () => importPdf("pharmacokinetics", newDoc.doc, makePdfRequest(wrongContent)),
    /does not match/,
  );
  assert.equal(fakeValidation.store.has(oldKey), true, "existing PDF preserved on hash mismatch");
  assert.equal(fakeValidation.calls.list.length, 0, "list must not run on validation failure");
  assert.equal(fakeValidation.calls.delete.length, 0, "delete must not run on validation failure");

  const fakePutFailure = createFakeBucket([oldKey], { failPut: true });
  globalThis.__pdfPruneFixtureBucket = fakePutFailure;
  await assert.rejects(
    () => importPdf("pharmacokinetics", newDoc.doc, makePdfRequest(newDoc.bytes)),
    /Simulated R2 put failure/,
  );
  assert.equal(fakePutFailure.store.has(oldKey), true, "existing PDF preserved on put failure");
  assert.equal(fakePutFailure.calls.list.length, 0, "list must not run when put fails");
  assert.equal(fakePutFailure.calls.delete.length, 0, "delete must not run when put fails");
}

// 5. Non-fatal cleanup errors (list or delete failure) must not fail importPdf().
{
  const oldDoc = makeDoc("doc-1", "%PDF-1.4 old");
  const current = makeDoc("doc-1", "%PDF-1.4 new");
  const oldKey = coursePdfObjectKey("pharmacokinetics", oldDoc.doc);
  const currentKey = coursePdfObjectKey("pharmacokinetics", current.doc);

  const fakeListFail = createFakeBucket([oldKey], { failList: true });
  globalThis.__pdfPruneFixtureBucket = fakeListFail;
  await importPdf("pharmacokinetics", current.doc, makePdfRequest(current.bytes));
  assert.equal(fakeListFail.store.has(currentKey), true, "new PDF stored despite list failure");

  const fakeDeleteFail = createFakeBucket([oldKey], { failDelete: true });
  globalThis.__pdfPruneFixtureBucket = fakeDeleteFail;
  await importPdf("pharmacokinetics", current.doc, makePdfRequest(current.bytes));
  assert.equal(fakeDeleteFail.store.has(currentKey), true, "new PDF stored despite delete failure");
}

// 6. pruneOrphanCoursePdfs aborts without listing or deleting when activeKeys is empty.
{
  const existing = "finals/pharmacokinetics/doc-1/aaa.pdf";
  const fake = createFakeBucket([existing]);
  globalThis.__pdfPruneFixtureBucket = fake;

  const result = await pruneOrphanCoursePdfs(new Set());
  assert.deepEqual(result, { scanned: 0, deleted: 0, truncated: false });
  assert.equal(fake.calls.list.length, 0, "must not list when activeKeys is empty");
  assert.equal(fake.calls.delete.length, 0, "must not delete when activeKeys is empty");
  assert.equal(fake.store.has(existing), true, "existing PDF must remain untouched");
}

// 7. pruneOrphanCoursePdfs removes only orphans under finals/ and preserves active & non-finals keys.
{
  const active1 = "finals/pharmacokinetics/doc-1/active1.pdf";
  const active2 = "finals/pharmacy-practice-iii/doc-2/active2.pdf";
  const orphanOldHash = "finals/pharmacokinetics/doc-1/stale.pdf";
  const orphanRemovedDoc = "finals/pharmacokinetics/removed-doc/old.pdf";
  const orphanRemovedCourse = "finals/retired-course/doc-9/old.pdf";
  const corpusKey = "finals-index/pharmacokinetics/corpus.json";
  const chatKey = "chat/thread-1/file.pdf";

  const fake = createFakeBucket([
    active1,
    active2,
    orphanOldHash,
    orphanRemovedDoc,
    orphanRemovedCourse,
    corpusKey,
    chatKey,
  ]);
  globalThis.__pdfPruneFixtureBucket = fake;

  const result = await pruneOrphanCoursePdfs(new Set([active1, active2]));
  assert.deepEqual(result, { scanned: 5, deleted: 3, truncated: false });
  assert.equal(fake.store.has(active1), true, "active key 1 preserved");
  assert.equal(fake.store.has(active2), true, "active key 2 preserved");
  assert.equal(fake.store.has(orphanOldHash), false, "superseded hash orphan deleted");
  assert.equal(fake.store.has(orphanRemovedDoc), false, "removed document orphan deleted");
  assert.equal(fake.store.has(orphanRemovedCourse), false, "removed course orphan deleted");
  assert.equal(fake.store.has(corpusKey), true, "finals-index key preserved");
  assert.equal(fake.store.has(chatKey), true, "non-finals key preserved");
}

// 8. pruneOrphanCoursePdfs respects bounded limit across multiple pages.
{
  const keys = [
    "finals/course-a/doc-1/a.pdf",
    "finals/course-a/doc-2/b.pdf",
    "finals/course-a/doc-3/c.pdf",
    "finals/course-a/doc-4/d.pdf",
    "finals/course-a/doc-5/e.pdf",
  ];
  const activeKeys = new Set([keys[0], keys[3]]);
  const fake = createFakeBucket(keys, { maxPageSize: 2 });
  globalThis.__pdfPruneFixtureBucket = fake;

  const firstRun = await pruneOrphanCoursePdfs(activeKeys, 3);
  assert.deepEqual(firstRun, { scanned: 3, deleted: 2, truncated: true });
  assert.equal(fake.store.has(keys[0]), true, "active key 0 preserved");
  assert.equal(fake.store.has(keys[1]), false, "orphan key 1 deleted in bounded pass");
  assert.equal(fake.store.has(keys[2]), false, "orphan key 2 deleted in bounded pass");
  assert.equal(fake.store.has(keys[3]), true, "active key 3 preserved");
  assert.equal(fake.store.has(keys[4]), true, "orphan key 4 deferred due to limit");

  const secondRun = await pruneOrphanCoursePdfs(activeKeys, 10);
  assert.deepEqual(secondRun, { scanned: 3, deleted: 1, truncated: false });
  assert.equal(fake.store.has(keys[0]), true, "active key 0 still preserved");
  assert.equal(fake.store.has(keys[3]), true, "active key 3 still preserved");
  assert.equal(fake.store.has(keys[4]), false, "deferred orphan key 4 deleted on next pass");
}

console.log("Course PDF pruning unit tests passed.");
