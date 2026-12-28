import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, defineConfig, devices } from "@playwright/test";

const workerPort = Number(process.env.E2E_PORT || 4173);
const supabasePort = Number(process.env.E2E_SUPABASE_PORT || 4174);
const baseURL = `http://127.0.0.1:${workerPort}`;

function resolveChromiumExecutablePath(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const managed = chromium.executablePath();
  if (managed && existsSync(managed)) {
    return undefined;
  }
  const cacheDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    path.join(os.homedir(), ".cache", "ms-playwright");
  if (existsSync(cacheDir)) {
    const entries = readdirSync(cacheDir)
      .filter((name) => name.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = path.join(cacheDir, entry, "chrome-linux64", "chrome");
      if (existsSync(candidate)) return candidate;
      const legacy = path.join(cacheDir, entry, "chrome-linux", "chrome");
      if (existsSync(legacy)) return legacy;
    }
  }
  if (existsSync("/usr/bin/google-chrome")) {
    return "/usr/bin/google-chrome";
  }
  return undefined;
}

const executablePath = resolveChromiumExecutablePath();
const launchOptions = executablePath ? { executablePath } : undefined;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never" }]]
    : [["list"]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions,
  },
  projects: [
    {
      name: "desktop-chromium",
      testIgnore: /mobile-input\.spec\.ts/,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 800 },
        launchOptions,
      },
    },
    {
      name: "mobile-chromium",
      testMatch: /mobile-input\.spec\.ts/,
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        launchOptions,
      },
    },
  ],
  webServer: {
    command: "node e2e/harness/start-server.mjs",
    url: `${baseURL}/signin`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: {
      ...process.env,
      E2E_PORT: String(workerPort),
      E2E_SUPABASE_PORT: String(supabasePort),
    },
  },
});
