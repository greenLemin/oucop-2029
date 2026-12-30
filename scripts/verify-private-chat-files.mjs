import assert from "node:assert/strict";
import { authCookie, createSupabaseWorkerFixture } from "./lib/supabase-worker-fixture.mjs";

const fixture = await createSupabaseWorkerFixture({
  adminUsers: ["owner"],
  bindings: {
    FINALS_PRIVATE_CHAT: "true",
  },
});
const { worker, sqlite } = fixture;
const csrf = { Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" };
const owner = { ...csrf, Cookie: authCookie("owner") };
const other = { ...csrf, Cookie: authCookie("other") };
const request = (path, method = "GET", headers = owner, body) =>
  worker.dispatchFetch(`http://localhost/api/chat${path}`, {
    method,
    headers,
    ...(body !== undefined && { body }),
  });
const json = (path, method, body, headers = owner) =>
  request(
    path,
    method,
    { ...headers, "content-type": "application/json" },
    JSON.stringify(body),
  );
async function expect(response, status) {
  assert.equal(response.status, status, await response.clone().text());
  return response;
}
try {
  async function newThread(title) {
    return (
      await (
        await expect(await json("/threads", "POST", { title }), 201)
      ).json()
    ).thread.id;
  }
  const thread = await newThread("File limit");
  const root = `/threads/${thread}/attachments`;
  await expect(await request(root, "GET", {}), 404);
  await expect(await request(root, "GET", other), 404);
  const ids = new Set();
  for (let i = 0; i < 50; i++) {
    const body = `source text ${i}`;
    const result = await expect(
      await request(
        `${root}?name=${i}.txt`,
        "POST",
        {
          ...owner,
          "content-type": "text/plain",
          "content-length": String(Buffer.byteLength(body)),
        },
        body,
      ),
      201,
    );
    ids.add((await result.json()).attachment.id);
  }
  assert.equal(ids.size, 50);
  await expect(
    await request(
      `${root}?name=extra.txt`,
      "POST",
      { ...owner, "content-type": "text/plain", "content-length": "1" },
      "x",
    ),
    400,
  );
  const listing = await (await expect(await request(root), 200)).json();
  assert.equal(listing.attachments.length, 50);
  const second = await newThread("Multipart");
  const base = `/threads/${second}/attachments`;
  const size = 8 * 1024 * 1024 + 13;
  const started = await (
    await expect(
      await json(`${base}/multipart`, "POST", {
        name: "fixture.pdf",
        mimeType: "application/pdf",
        size,
      }),
      200,
    )
  ).json();
  const id = started.attachment.id;
  assert.deepEqual(started.parts, []);
  const first = Buffer.alloc(8 * 1024 * 1024, 65);
  first.write("%PDF-");
  const p1 = await expect(
    await request(
      `${base}/${id}/parts/1`,
      "PUT",
      { ...owner, "content-length": String(first.length) },
      first,
    ),
    200,
  );
  assert.equal((await p1.json()).part.partNumber, 1);
  const resumed = await (
    await expect(
      await json(`${base}/multipart`, "POST", { attachmentId: id }),
      200,
    )
  ).json();
  assert.equal(resumed.parts.length, 1);
  assert.equal(resumed.parts[0].partNumber, 1);
  const last = Buffer.from("last-13-bytes");
  assert.equal(last.length, 13);
  await expect(
    await request(
      `${base}/${id}/parts/2`,
      "PUT",
      { ...owner, "content-length": "13" },
      last,
    ),
    200,
  );
  await expect(await json(`${base}/${id}/complete`, "POST", {}), 200);
  await expect(await json(`${base}/${id}/complete`, "POST", {}), 200);
  const range = await expect(
    await request(`${base}/${id}`, "GET", { ...owner, range: "bytes=0-4" }),
    206,
  );
  assert.equal(await range.text(), "%PDF-");
  await expect(
    await json(`${base}/${id}/extract`, "POST", {
      pages: [{ content: "located source", locator: { page: 3 } }],
      offset: 0,
      done: true,
    }),
    200,
  );
  const chunk = sqlite
    .prepare(
      "SELECT content, locator FROM chat_attachment_chunks WHERE attachment_id=?",
    )
    .get(id);
  assert.equal(chunk.content, "located source");
  assert.equal(JSON.parse(chunk.locator).page, 3);
  await expect(await request(`${base}/${id}`, "DELETE"), 204);
  await expect(await request(`${base}/${id}`), 404);
  console.log("Private Chat files verification passed.");
} finally {
  await fixture.dispose();
}
