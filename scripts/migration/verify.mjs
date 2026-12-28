import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_COURSE_IDS,
  resolveSmokeCourses,
  resolveTargetUrl,
} from "../lib/smoke-config.mjs";
import {
  createAuthClient,
  createPostgrestClient,
} from "./supabase-clients.mjs";
import { verificationTarget } from "./verification-target.mjs";

export const DEFAULT_VERIFY_COURSE = "pharmacokinetics";

function normalizeOriginUrl(raw, label) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new Error(`Missing required ${label}.`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: "${trimmed}".`);
  }
  const isLocal =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (
    parsed.protocol !== "https:" &&
    !(isLocal && parsed.protocol === "http:")
  ) {
    throw new Error(
      `${label} must use https:// (or http:// for localhost/127.0.0.1); received "${trimmed}".`,
    );
  }
  return parsed.origin;
}

export function resolveSupabaseUrl({ env = process.env } = {}) {
  const url = normalizeOriginUrl(env?.SUPABASE_URL, "SUPABASE_URL");
  const expectedRaw = env?.EXPECTED_SUPABASE_URL?.trim();
  if (expectedRaw) {
    const expected = normalizeOriginUrl(expectedRaw, "EXPECTED_SUPABASE_URL");
    if (url !== expected) {
      throw new Error(
        `SUPABASE_URL "${url}" does not match EXPECTED_SUPABASE_URL "${expected}".`,
      );
    }
  }
  return url;
}

export function parseVerifyArgs({
  argv = process.argv.slice(2),
  env = process.env,
} = {}) {
  const requestedCourses = [];
  let allCourses = false;
  let ai = false;
  let embedding = false;
  let probe = false;
  const urlArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--course") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --course");
      }
      requestedCourses.push(next.trim());
      i += 1;
    } else if (arg.startsWith("--course=")) {
      const value = arg.slice("--course=".length).trim();
      if (!value) {
        throw new Error("Missing value for --course");
      }
      requestedCourses.push(value);
    } else if (arg === "--all-courses") {
      allCourses = true;
    } else if (arg === "--ai") {
      ai = true;
    } else if (arg === "--embedding") {
      embedding = true;
    } else if (arg === "--probe") {
      probe = true;
    } else {
      urlArgs.push(arg);
    }
  }

  if (allCourses && requestedCourses.length > 0) {
    throw new Error("Cannot combine --all-courses with --course.");
  }

  const allowedCourses = resolveSmokeCourses({ env });
  const allKnown = new Set(ALL_COURSE_IDS);

  let courses;
  if (allCourses) {
    courses = allowedCourses;
  } else if (requestedCourses.length > 0) {
    const deduped = [...new Set(requestedCourses)];
    for (const course of deduped) {
      if (!allKnown.has(course)) {
        throw new Error(
          `Unknown course "${course}". Valid courses: ${ALL_COURSE_IDS.join(", ")}.`,
        );
      }
      if (!allowedCourses.includes(course)) {
        throw new Error(
          `Course "${course}" is inactive. Set INCLUDE_INACTIVE_COURSES=1 to verify it.`,
        );
      }
    }
    courses = deduped;
  } else {
    courses = [DEFAULT_VERIFY_COURSE];
  }

  return { courses, allCourses, ai, embedding, probe, urlArgs };
}

function loadCourseManifest(course) {
  return JSON.parse(
    readFileSync(new URL(`../../data/${course}.json`, import.meta.url), "utf8"),
  );
}

function resolveAiFocusLectures(course, manifest) {
  if (course === "pharmacokinetics") {
    return ["Vancomycin", "Warfarin PK"];
  }
  const excluded = new Set(manifest.finalScope?.excludedObjectiveIds ?? []);
  const topics = [];
  for (const objective of manifest.objectives ?? []) {
    if (excluded.has(objective.id)) continue;
    if (objective.topic && !topics.includes(objective.topic)) {
      topics.push(objective.topic);
    }
    if (topics.length === 2) break;
  }
  if (topics.length === 0) {
    throw new Error(`No eligible lecture topics found for course "${course}".`);
  }
  return topics;
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const { courses, ai, embedding, probe, urlArgs } = parseVerifyArgs();
  const base = verificationTarget(
    resolveTargetUrl({ mode: "mutating", argv: urlArgs }),
  );
  const url = resolveSupabaseUrl();
  const { SUPABASE_SECRET_KEY: key, SUPABASE_PUBLISHABLE_KEY: pub } =
    process.env;
  assert.ok(key, "Missing required SUPABASE_SECRET_KEY");
  assert.ok(pub, "Missing required SUPABASE_PUBLISHABLE_KEY");

  const rest = createPostgrestClient(url, key),
    auth = createAuthClient(url, key),
    db = {
      from: rest.from.bind(rest),
      rpc: rest.rpc.bind(rest),
      auth,
    },
    anon = createPostgrestClient(url, pub);
  const email = "migration-" + crypto.randomUUID() + "@example.com",
    password = crypto.randomUUID() + "A3!";
  const {
    data: { user },
    error,
  } = await db.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;

  let cookie = "";
  async function call(reqPath, body, status = 200) {
    const r = await fetch(base + reqPath, {
      headers: { cookie, origin: base, "content-type": "application/json" },
      method: body ? "POST" : "GET",
      body: body && JSON.stringify(body),
    });
    const text = await r.text();
    console.log(body?.action || reqPath, r.status);
    if (r.status !== status) throw Error(text.slice(0, 140));
    return r.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(text)
      : text;
  }
  async function postStatus(reqPath, headers = {}) {
    const r = await fetch(base + reqPath, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", ...headers },
      body: "{}",
    });
    await r.text();
    return r.status;
  }
  async function signIn(userEmail, userPassword) {
    const login = await fetch(base + "/signin", {
      method: "POST",
      redirect: "manual",
      headers: { origin: base },
      body: new URLSearchParams({
        email: userEmail,
        password: userPassword,
        action: "login",
      }),
    });
    assert.equal(login.status, 303);
    return login.headers
      .getSetCookie()
      .map((x) => x.split(";")[0])
      .join("; ");
  }

  try {
    assert.ok((await anon.rpc("study_batch", { statements: [] })).error);
    assert.ok((await anon.from("pages").select().limit(1)).error);
    for (const course of courses) {
      await call(`/api/finals/${course}?view=attempts`, null, 401);
    }
    await call("/api/finals-admin?view=question-reports", null, 401);
    const strictAction =
      "/api/finals-admin?action=approve-question-report&id=invalid";
    assert.equal(await postStatus(strictAction, { origin: base }), 401);
    assert.equal(
      await postStatus(strictAction, { origin: "https://evil.example" }),
      403,
    );
    assert.equal(
      await postStatus(strictAction, {
        origin: base,
        "sec-fetch-site": "same-site",
      }),
      403,
    );
    assert.equal(
      await postStatus(strictAction, {
        origin: base,
        "sec-fetch-site": "cross-site",
      }),
      403,
    );
    assert.equal(await postStatus(strictAction), 403);

    cookie = await signIn(email, password);
    await call("/api/chat/threads", null, 404);
    assert.equal((await call("/api/session")).userId, user.id);
    await call("/api/finals-admin?view=question-reports", null, 403);
    await call("/");

    for (const course of courses) {
      const endpoint = `/api/finals/${course}`;
      const manifest = loadCourseManifest(course);
      const expectedV1Count = manifest.exams.V1.length;

      await call(`/courses/${course}`);
      const id = crypto.randomUUID();
      const start = await call(endpoint, {
        action: "start",
        id,
        mode: "exam",
        version: "V1",
      });
      assert.equal(start.questions.length, expectedV1Count);
      const qid = start.questions[0].id;
      await call(endpoint, {
        action: "save",
        id,
        revision: start.revision,
        qid,
        answer: "A",
        flagged: true,
      });
      const importedId = crypto.randomUUID(),
        now = Date.now();
      const guest = {
        version: 1,
        records: [
          {
            id: importedId,
            course,
            version: "V1",
            mode: "study",
            createdAt: now - 1000,
            updatedAt: now,
            deadline: null,
            submittedAt: null,
            answers: { [qid]: "B" },
            flags: [],
            checked: [],
            cursor: 0,
          },
        ],
      };
      await call("/api/guest/import", guest);
      await call("/api/guest/import", guest);
      const digest = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            `${user.id}\0guest-attempt-v1\0${importedId}`,
          ),
        ),
      );
      digest[6] = (digest[6] & 0x0f) | 0x50;
      digest[8] = (digest[8] & 0x3f) | 0x80;
      const hex = [...digest.subarray(0, 16)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      const derivedImportedId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      assert.equal(
        (await call(endpoint + "?view=attempt&id=" + derivedImportedId))
          .answers[qid],
        "B",
      );
      // A separate account cannot open or update the first student's attempt.
      const otherEmail = "isolation-" + crypto.randomUUID() + "@example.com";
      const otherPassword = crypto.randomUUID() + "B4!";
      const other = await db.auth.admin.createUser({
        email: otherEmail,
        password: otherPassword,
        email_confirm: true,
      });
      if (other.error) throw other.error;
      try {
        cookie = await signIn(otherEmail, otherPassword);
        await call(endpoint + "?view=attempt&id=" + id, null, 404);
        await call(
          endpoint,
          { action: "save", id, revision: 1, qid, answer: "C" },
          404,
        );
        assert.equal(
          (await call(endpoint + "?view=attempts")).attempts.length,
          0,
        );
      } finally {
        const removed = await db.auth.admin.deleteUser(other.data.user.id);
        if (removed.error) throw removed.error;
      }
      cookie = await signIn(email, password);
      assert.equal(
        (await call(endpoint + "?view=attempts")).attempts.length,
        2,
      );
      const resume = await call(endpoint + "?view=attempt&id=" + id);
      assert.equal(resume.answers[qid], "A");
      const graded = await call(endpoint, {
        action: "submit",
        id,
        revision: resume.revision,
      });
      assert.ok(graded.submittedAt);
      assert.equal(graded.total, expectedV1Count);
      assert.equal(Object.keys(graded.feedback).length, expectedV1Count);
      const retry = await call(endpoint, {
        action: "submit",
        id,
        revision: resume.revision,
      });
      assert.equal(retry.submittedAt, graded.submittedAt);
      assert.equal(retry.score, graded.score);
      await call(endpoint + "?view=review");
      await call(endpoint + "?view=attempts");

      if (ai) {
        const customPath = endpoint + "/custom-exams";
        const customExamId = crypto.randomUUID();
        const total = 4;
        const focusIds = resolveAiFocusLectures(course, manifest);
        let exam = await call(
          customPath,
          {
            action: "create",
            id: customExamId,
            title: "Parity verification",
            settings: {
              total,
              mode: "exam",
              multipleChoice: total,
              calculations: 0,
              grounded: true,
              focus: { kind: "lectures", ids: focusIds },
            },
          },
          201,
        );
        const action = (actionName) =>
          call(customPath, {
            action: actionName,
            id: customExamId,
            revision: exam.revision,
          });
        exam = await action("pause");
        assert.equal(exam.status, "paused");
        cookie = await signIn(email, password);
        exam = await call(customPath + "?id=" + customExamId);
        assert.equal(exam.status, "paused");
        exam = await action("resume");
        for (let n = 0; n < 18 && exam.status === "building"; n++) {
          exam = await action("advance");
          console.log(
            "AI exam",
            course,
            exam.stage,
            exam.readyCount,
            exam.status,
            exam.issue,
          );
        }
        assert.equal(exam.status, "ready");
        assert.equal(exam.readyCount, total);
        const attempt = await call(endpoint, {
          action: "start",
          id: crypto.randomUUID(),
          mode: "exam",
          customExamId,
        });
        assert.equal(new Set(attempt.questions.map((q) => q.stem)).size, total);
        const result = await call(endpoint, {
          action: "submit",
          id: attempt.id,
          revision: attempt.revision,
        });
        assert.equal(Object.keys(result.feedback).length, total);
        assert.ok(
          Object.values(result.feedback).every((item) => item.sources?.length),
        );
        const sources = Object.values(result.feedback).map(
          (item) => item.sources[0].documentId,
        );
        console.log("AI sources", course, sources);
        if (course === "pharmacokinetics") {
          assert.deepEqual(
            sources.map((docId) => docId.split("-")[0]).sort(),
            ["l1", "l1", "l2", "l2"],
          );
        }
        exam = await call(customPath + "?id=" + customExamId);
        await action("delete");
        const history = await call(
          endpoint + "?view=attempt&id=" + attempt.id,
        );
        assert.equal(history.submittedAt, result.submittedAt);
      }
    }

    await db.auth.admin.updateUserById(user.id, {
      app_metadata: { oucop_admin: true },
    });
    await call("/api/finals-admin?view=question-reports");
    assert.equal(await postStatus(strictAction, { origin: base }), 400);
    assert.equal(
      await postStatus(strictAction, {
        origin: base,
        "sec-fetch-site": "same-origin",
      }),
      400,
    );
    assert.equal(
      await postStatus(strictAction, { origin: "https://evil.example" }),
      403,
    );
    assert.equal(
      await postStatus(strictAction, {
        origin: base,
        "sec-fetch-site": "same-site",
      }),
      403,
    );
    assert.equal(
      await postStatus(strictAction, {
        origin: base,
        "sec-fetch-site": "cross-site",
      }),
      403,
    );
    assert.equal(await postStatus(strictAction), 403);
    await call("/chat");
    await call("/api/chat/models");
    await call("/api/chat/threads");
    const refreshed = await fetch(base + "/api/session", {
      headers: {
        cookie: cookie.split("; ").find((c) => c.startsWith("oucop_refresh=")),
      },
    });
    assert.equal((await refreshed.json()).userId, user.id);
    cookie = refreshed.headers
      .getSetCookie()
      .map((x) => x.split(";")[0])
      .join("; ");
    if (embedding) {
      const { capability } = await call("/api/chat/models/probe", {
        key: "embeddings",
      });
      console.log("Embedding probe", capability);
      assert.ok(capability.alias, "Embedding endpoint unavailable");
    }
    if (probe) {
      const output = await call(
        "/api/finals-admin?action=builder-probe&profile=primary",
        {},
      );
      console.log(JSON.stringify(output).slice(0, 480));
    }
    const getSignOut = await fetch(base + "/signout", {
      headers: { cookie },
      redirect: "manual",
    });
    assert.equal(getSignOut.status, 405);
    assert.equal(getSignOut.headers.get("allow"), "POST");
    assert.equal(getSignOut.headers.getSetCookie().length, 0);
    const missingOriginSignOut = await fetch(base + "/signout", {
      method: "POST",
      headers: { cookie },
      redirect: "manual",
    });
    assert.equal(missingOriginSignOut.status, 403);
    assert.equal(missingOriginSignOut.headers.getSetCookie().length, 0);
    const crossOriginSignOut = await fetch(base + "/signout", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
      redirect: "manual",
    });
    assert.equal(crossOriginSignOut.status, 403);
    assert.equal(crossOriginSignOut.headers.getSetCookie().length, 0);
    const signedOut = await fetch(base + "/signout", {
      method: "POST",
      headers: { cookie, origin: new URL(base).origin },
      redirect: "manual",
    });
    assert.equal(signedOut.status, 303);
    assert.equal(
      signedOut.headers.getSetCookie().filter((c) => c.includes("Max-Age=0"))
        .length,
      2,
    );
  } finally {
    const statements = [
      "finals_review_state",
      "finals_attempts",
      "finals_custom_exams",
      "finals_study_items",
      "finals_ai_calls",
    ].map((table) => ({
      query: "DELETE FROM " + table + " WHERE user_id=($1->>0)",
      args: [user.id],
    }));
    const result = await db.rpc("study_batch", { statements });
    const removed = await db.auth.admin.deleteUser(user.id);
    if (removed.error) throw removed.error;
    if (result.error) throw result.error;
  }
}
