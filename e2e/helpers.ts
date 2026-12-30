import { expect, type Page } from "@playwright/test";

export const E2E_USER = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "e2e-student@ouhsc.edu",
  password: "e2e-password-123!",
};

export const MOCK_SUPABASE_URL = `http://127.0.0.1:${process.env.E2E_SUPABASE_PORT || 4174}`;

const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost"]);

/**
 * Installs an offline network guard and CSP violation recorder on a Playwright
 * page. Any outbound HTTP(S) request to a non-local host is aborted and
 * recorded so the test fails deterministically if external network calls occur.
 */
export async function attachOfflineAndCspGuards(page: Page) {
  const externalRequests: string[] = [];
  const cspViolations: Array<{
    blockedURI: string;
    violatedDirective: string;
    effectiveDirective: string;
  }> = [];

  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (
      url.startsWith("data:") ||
      url.startsWith("blob:") ||
      url.startsWith("about:")
    ) {
      return route.continue();
    }
    try {
      const parsed = new URL(url);
      if (ALLOWED_HOSTS.has(parsed.hostname)) {
        return route.continue();
      }
    } catch {
      // Fall through to abort unexpected URLs.
    }
    externalRequests.push(url);
    return route.abort("blockedbyclient");
  });

  await page.exposeFunction(
    "__e2eRecordCspViolation",
    (violation: {
      blockedURI: string;
      violatedDirective: string;
      effectiveDirective: string;
    }) => {
      cspViolations.push(violation);
    },
  );

  await page.addInitScript(() => {
    window.addEventListener("securitypolicyviolation", (event) => {
      const record = (
        window as unknown as {
          __e2eRecordCspViolation?: (v: {
            blockedURI: string;
            violatedDirective: string;
            effectiveDirective: string;
          }) => void;
        }
      ).__e2eRecordCspViolation;
      record?.({
        blockedURI: event.blockedURI,
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
      });
    });
  });

  return {
    externalRequests,
    cspViolations,
    assertClean() {
      expect(
        externalRequests,
        `Unexpected external network requests: ${externalRequests.join(", ")}`,
      ).toEqual([]);
      expect(
        cspViolations,
        `Unexpected CSP violations: ${JSON.stringify(cspViolations)}`,
      ).toEqual([]);
    },
  };
}

/**
 * Signs in via the real POST /signin form flow against the built Worker and
 * waits for the 303 redirect to complete.
 */
export async function signInViaForm(page: Page, returnTo = "/") {
  const target =
    returnTo === "/"
      ? "/signin"
      : `/signin?return_to=${encodeURIComponent(returnTo)}`;
  await page.goto(target, { waitUntil: "networkidle" });
  const emailInput = page.locator('input[name="email"]');
  const passwordInput = page.locator('input[name="password"]');
  await emailInput.fill(E2E_USER.email);
  await passwordInput.fill(E2E_USER.password);
  await expect(emailInput).toHaveValue(E2E_USER.email);
  await expect(passwordInput).toHaveValue(E2E_USER.password);

  const [postResponse] = await Promise.all([
    page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/signin" &&
        res.request().method() === "POST",
    ),
    page.locator("form").getByRole("button", { name: /^Sign in$/ }).click(),
  ]);

  expect(postResponse.status()).toBe(303);
  await page.waitForURL((url) => url.pathname !== "/signin");
  return postResponse;
}
