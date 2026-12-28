import { expect, test } from "@playwright/test";
import {
  attachOfflineAndCspGuards,
  MOCK_SUPABASE_URL,
  signInViaForm,
} from "./helpers";

test("Timed exam counts down, enforces exit guards, and drains finalSync queue on expiry", async ({
  page,
}) => {
  const guards = await attachOfflineAndCspGuards(page);
  await signInViaForm(page, "/courses/pharmacokinetics");

  // Start a timed V1 exam via the real Worker API using the authenticated browser session.
  const attemptId = crypto.randomUUID();
  const started = await page.evaluate(async (id) => {
    const res = await fetch("/api/finals/pharmacokinetics", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "start",
        id,
        version: "V1",
        mode: "exam",
        minutes: 10,
      }),
    });
    if (!res.ok) {
      throw new Error(`Failed to start exam: ${res.status} ${await res.text()}`);
    }
    return res.json() as Promise<{
      questions: Array<{ id: string; fields?: Array<{ id: string }> }>;
    }>;
  }, attemptId);

  const writtenIndex = started.questions.findIndex((q) =>
    Boolean(q.fields?.length),
  );
  expect(writtenIndex).toBeGreaterThanOrEqual(0);
  const writtenQuestion = started.questions[writtenIndex];

  // Track finalSync saves sent by Exam.tsx when the timer expires.
  const finalSyncBodies: Array<{
    action?: string;
    finalSync?: boolean;
    qid?: string;
    answer?: Record<string, string>;
  }> = [];
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      new URL(req.url()).pathname === "/api/finals/pharmacokinetics"
    ) {
      try {
        const body = JSON.parse(req.postData() ?? "{}");
        if (body.finalSync === true) {
          finalSyncBodies.push(body);
        }
      } catch {
        // Ignore non-JSON body.
      }
    }
  });

  await page.goto(
    `/courses/pharmacokinetics?view=practice&attempt=${encodeURIComponent(attemptId)}`,
    { waitUntil: "networkidle" },
  );

  // 1. Verify ExamClock renders and ticks down in real browser time.
  const timerButton = page.locator("button.timer.timer-toggle");
  await expect(timerButton).toBeVisible();
  const initialTimerText = (await timerButton.innerText()).trim();
  expect(initialTimerText).toMatch(/\d+:\d{2}/);

  await expect
    .poll(async () => (await timerButton.innerText()).trim(), {
      timeout: 5_000,
    })
    .not.toBe(initialTimerText);

  // 2. Verify active-exam exit guards:
  //    (a) beforeunload event is prevented.
  const beforeUnloadPrevented = await page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(beforeUnloadPrevented).toBe(true);

  //    (b) Clicking an in-app navigation link intercepts navigation and opens the confirmation modal.
  const exitLink = page.getByRole("link", { name: "Exit focus" });
  await expect(exitLink).toBeVisible();
  await exitLink.click();

  const exitDialog = page.getByRole("dialog");
  await expect(exitDialog).toBeVisible();
  expect(page.url()).toContain(`attempt=${attemptId}`);

  // Dismiss the exit confirmation dialog to stay in the active exam.
  await exitDialog.getByRole("button", { name: /Stay|Keep|Cancel/i }).click();
  await expect(exitDialog).toBeHidden();

  // 3. Navigate to a written-response question and type an unsaved draft right before expiry.
  const navQuestionBtn = page.getByRole("button", {
    name: new RegExp(`^Question ${writtenIndex + 1}\\b`, "i"),
  });
  if (await navQuestionBtn.isVisible()) {
    await navQuestionBtn.click();
  } else {
    // Open navigator if collapsed, or jump directly to the question via URL.
    await page.goto(
      `/courses/pharmacokinetics?view=practice&attempt=${encodeURIComponent(attemptId)}&question=${encodeURIComponent(writtenQuestion.id)}`,
      { waitUntil: "networkidle" },
    );
  }

  const writtenInput = page
    .locator('main input[type="text"], main textarea')
    .first();
  await expect(writtenInput).toBeVisible();

  if (process.env.E2E_SAVE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/e2e-timed-exam-active.png" });
  }

  // Shorten the attempt deadline in the mock Supabase DB to 2 seconds from now,
  // reload to sync serverClock, type a fresh draft answer, and let ExamClock expire.
  const soonDeadline = Date.now() + 2_200;
  const updateRes = await page.request.post(
    `${MOCK_SUPABASE_URL}/__e2e__/set-attempt-deadline`,
    {
      data: { attemptId, deadline: soonDeadline },
    },
  );
  expect(updateRes.status()).toBe(200);

  await page.reload({ waitUntil: "networkidle" });
  const reloadedInput = page
    .locator('main input[type="text"], main textarea')
    .first();
  await expect(reloadedInput).toBeVisible();
  await reloadedInput.fill("42.5");

  // Wait for ExamClock to reach 0, drain finalSync, and transition to submitted results.
  await expect
    .poll(() => finalSyncBodies.length, { timeout: 15_000 })
    .toBeGreaterThan(0);
  expect(finalSyncBodies.some((b) => b.finalSync === true)).toBe(true);

  await expect(
    page.getByRole("heading", { name: /Exam results|Results|Score/i }).first(),
  ).toBeVisible({ timeout: 15_000 });

  guards.assertClean();
});
