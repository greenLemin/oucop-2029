import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  attachOfflineAndCspGuards,
  E2E_USER,
  MOCK_SUPABASE_URL,
  signInViaForm,
} from "./helpers";

test("Guest sign-in follows POST /signin 303 redirect, persists auth cookies, hydrates, and imports IndexedDB guest attempt", async ({
  page,
  context,
}) => {
  const guards = await attachOfflineAndCspGuards(page);

  // Load a real V1 question from pharmacokinetics.json so the seeded guest attempt is valid.
  const pkData = JSON.parse(
    await readFile(
      path.join(process.cwd(), "data", "pharmacokinetics.json"),
      "utf8",
    ),
  ) as {
    exams: Record<
      string,
      Array<{ id: string; answer: string | Record<string, string> }>
    >;
  };
  const v1Questions = pkData.exams.V1;
  const firstQuestion = v1Questions[0];
  const guestAttemptId = crypto.randomUUID();

  // 1. Visit the app as a guest and seed IndexedDB (p2-finals-guest-v1) + tutor sync marker.
  await page.goto("/courses/pharmacokinetics", { waitUntil: "networkidle" });
  await page.evaluate(
    async ({ attemptId, questions, firstQ }) => {
      const now = Date.now();
      const record = {
        id: attemptId,
        course: "pharmacokinetics",
        version: "V1",
        kind: "premade",
        mode: "study",
        createdAt: now - 60_000,
        updatedAt: now,
        deadline: null,
        submittedAt: null,
        answers: { [firstQ.id]: firstQ.answer },
        flags: [firstQ.id],
        checked: [],
        cursor: 0,
        questions,
      };

      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("p2-finals-guest-v1", 6);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("attempts")) {
            const store = db.createObjectStore("attempts", { keyPath: "id" });
            store.createIndex("course", "course", { unique: false });
            store.createIndex("updatedAt", "updatedAt", { unique: false });
            store.createIndex("guestAIId", "guestAIId", { unique: false });
          }
          if (!db.objectStoreNames.contains("guest-ai")) {
            const store = db.createObjectStore("guest-ai", { keyPath: "id" });
            store.createIndex("course", "course", { unique: false });
            store.createIndex("updatedAt", "updatedAt", { unique: false });
          }
          if (!db.objectStoreNames.contains("guest-tutor")) {
            const store = db.createObjectStore("guest-tutor", { keyPath: "id" });
            store.createIndex("course", "course", { unique: false });
            store.createIndex("updatedAt", "updatedAt", { unique: false });
          }
          if (!db.objectStoreNames.contains("guest-readiness")) {
            const store = db.createObjectStore("guest-readiness", {
              keyPath: "id",
            });
            store.createIndex("course", "course", { unique: false });
          }
          if (!db.objectStoreNames.contains("guest-readiness-meta")) {
            db.createObjectStore("guest-readiness-meta", { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains("guest-review-flags")) {
            const store = db.createObjectStore("guest-review-flags", {
              keyPath: "key",
            });
            store.createIndex("course", "course", { unique: false });
          }
        };
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("attempts", "readwrite");
          tx.objectStore("attempts").put(record);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        };
      });

      // Mark guest local data presence and tutor sync marker.
      localStorage.setItem("p2-tutor-sync", "pending");
      localStorage.removeItem("p2-guest-empty-v1");
    },
    { attemptId: guestAttemptId, questions: v1Questions, firstQ: firstQuestion },
  );

  // Track GuestMerge & tutorSync API calls triggered after sign-in hydration.
  let guestImportStatus = 0;
  let tutorImportStatus = 0;
  page.on("response", (res) => {
    const pathname = new URL(res.url()).pathname;
    if (pathname === "/api/guest/import") guestImportStatus = res.status();
    if (pathname === "/api/finals/tutor-import") tutorImportStatus = res.status();
  });

  // 2. Submit POST /signin and verify 303 redirect to /courses/pharmacokinetics with auth cookies.
  const postResponse = await signInViaForm(page, "/courses/pharmacokinetics");
  expect(postResponse.status()).toBe(303);
  expect(postResponse.headers()["location"]).toBe("/courses/pharmacokinetics");

  const cookies = await context.cookies();
  const accessCookie = cookies.find((c) => c.name === "oucop_access");
  const refreshCookie = cookies.find((c) => c.name === "oucop_refresh");
  expect(accessCookie?.value).toBeTruthy();
  expect(accessCookie?.httpOnly).toBe(true);
  expect(refreshCookie?.value).toBeTruthy();
  expect(refreshCookie?.httpOnly).toBe(true);

  // 3. Verify GuestMerge imports the seeded IndexedDB attempt and calls tutorSync.
  await expect
    .poll(() => guestImportStatus, { timeout: 15_000 })
    .toBe(200);
  await expect
    .poll(() => tutorImportStatus, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(200);

  // Verify the guest attempt was cleared from IndexedDB after server acknowledgement.
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          return new Promise<number>((resolve, reject) => {
            const req = indexedDB.open("p2-finals-guest-v1", 6);
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction("attempts", "readonly");
              const countReq = tx.objectStore("attempts").count();
              countReq.onsuccess = () => {
                db.close();
                resolve(countReq.result);
              };
              countReq.onerror = () => {
                db.close();
                reject(countReq.error);
              };
            };
          });
        }),
      { timeout: 15_000 },
    )
    .toBe(0);

  // Verify the imported attempt exists in the mock Supabase database for the signed-in user.
  const dbRes = await page.request.get(
    `${MOCK_SUPABASE_URL}/__e2e__/attempts?userId=${encodeURIComponent(E2E_USER.id)}`,
  );
  expect(dbRes.status()).toBe(200);
  const dbData = (await dbRes.json()) as {
    attempts: Array<{ id: string; course: string; version: string }>;
  };
  expect(
    dbData.attempts.some(
      (a) => a.course === "pharmacokinetics" && a.version === "V1",
    ),
  ).toBe(true);

  if (process.env.E2E_SAVE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/e2e-guest-merge.png" });
  }

  guards.assertClean();
});
