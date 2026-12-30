import { expect, test } from "@playwright/test";
import { attachOfflineAndCspGuards, signInViaForm } from "./helpers";

test("Mobile input verifies touch targets, IME composition handling, and inert drawer focus trapping", async ({
  page,
}) => {
  const guards = await attachOfflineAndCspGuards(page);
  await signInViaForm(page, "/chat");

  await page.goto("/chat", { waitUntil: "networkidle" });

  // 1. Verify useIsMobile() activated mobile layout (< 768px) and touch targets meet minimum size.
  const openChatsButton = page.getByRole("button", { name: "Open chats" });
  await expect(openChatsButton).toBeVisible();

  const sendButton = page.getByRole("button", { name: "Send message" });
  await expect(sendButton).toBeVisible();

  const openChatsBox = await openChatsButton.boundingBox();
  const sendBox = await sendButton.boundingBox();
  expect(openChatsBox).not.toBeNull();
  expect(sendBox).not.toBeNull();
  expect(openChatsBox!.width).toBeGreaterThanOrEqual(36);
  expect(openChatsBox!.height).toBeGreaterThanOrEqual(36);
  expect(sendBox!.width).toBeGreaterThanOrEqual(36);
  expect(sendBox!.height).toBeGreaterThanOrEqual(36);

  // 2. Verify IME composition handling in ChatComposer:
  //    Enter while isComposing === true must NOT submit the message.
  let sendRequests = 0;
  page.on("request", (req) => {
    const pathname = new URL(req.url()).pathname;
    if (req.method() === "POST" && pathname.includes("/messages")) {
      sendRequests += 1;
    }
  });

  const textarea = page.getByRole("combobox", { name: "Message" });
  await expect(textarea).toBeVisible();
  await textarea.tap();
  await textarea.fill("Pharmacokinetics IME draft");

  await textarea.evaluate((el: HTMLTextAreaElement) => {
    el.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true, data: "薬" }),
    );
    const composingEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    el.dispatchEvent(composingEnter);
    el.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "薬" }),
    );
  });

  // Confirm Enter during IME composition did not trigger a send or clear the draft.
  await page.waitForTimeout(300);
  expect(sendRequests).toBe(0);
  await expect(textarea).toHaveValue("Pharmacokinetics IME draft");

  // 3. Open the mobile chats drawer via tap and verify inert focus trapping.
  await openChatsButton.tap();

  const drawer = page.locator("#chat-history");
  await expect(drawer).toHaveAttribute("role", "dialog");
  await expect(drawer).toHaveAttribute("aria-modal", "true");

  // Verify section.chat-main becomes inert while mobile drawer is open.
  const mainIsInert = await page
    .locator("section.chat-main")
    .evaluate((el: HTMLElement) => el.inert === true || el.hasAttribute("inert"));
  expect(mainIsInert).toBe(true);

  if (process.env.E2E_SAVE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/e2e-mobile-drawer.png" });
  }

  // Verify focus moved inside #chat-history and stays trapped inside when pressing Tab.
  const focusInsideDrawer = async () =>
    page.evaluate(() => {
      const aside = document.getElementById("chat-history");
      return Boolean(aside && aside.contains(document.activeElement));
    });

  await expect.poll(focusInsideDrawer, { timeout: 5_000 }).toBe(true);
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    expect(await focusInsideDrawer()).toBe(true);
  }

  // Pressing Escape closes the mobile drawer, removes inert, and returns focus to Open chats.
  await page.keyboard.press("Escape");
  await expect(drawer).not.toHaveAttribute("aria-modal", "true");

  const mainInertAfterClose = await page
    .locator("section.chat-main")
    .evaluate((el: HTMLElement) => el.inert === true || el.hasAttribute("inert"));
  expect(mainInertAfterClose).toBe(false);

  await expect(openChatsButton).toBeFocused();

  guards.assertClean();
});
