import { expect, test } from "@playwright/test";
import { attachOfflineAndCspGuards } from "./helpers";

test("PDF rendering loads pdf.worker under CSP, uses HTTP Range requests, renders non-blank canvas, and resizes via ResizeObserver", async ({
  page,
}) => {
  const guards = await attachOfflineAndCspGuards(page);

  const pdfResponses: Array<{
    status: number;
    acceptRanges: string | null;
    contentRange: string | null;
  }> = [];
  const workerResponses: Array<{ url: string; status: number }> = [];

  page.on("response", (res) => {
    const url = res.url();
    if (url.includes("/api/finals/pharmacokinetics/file/l2-slides")) {
      pdfResponses.push({
        status: res.status(),
        acceptRanges: res.headers()["accept-ranges"] ?? null,
        contentRange: res.headers()["content-range"] ?? null,
      });
    }
    if (/pdf\.worker/i.test(url)) {
      workerResponses.push({ url, status: res.status() });
    }
  });

  const navResponse = await page.goto(
    "/courses/pharmacokinetics?view=materials",
    { waitUntil: "networkidle" },
  );
  expect(navResponse).not.toBeNull();

  // Verify the real Content-Security-Policy header from public/_headers / worker.
  const cspHeader = navResponse!.headers()["content-security-policy"] ?? "";
  expect(cspHeader).toContain("'wasm-unsafe-eval'");
  expect(cspHeader).toContain("worker-src 'self' blob:");

  // Filter to the Warfarin PK group, expand it, and open the seeded >700 KiB fixture PDF in CitationDrawer -> PdfPageCanvas.
  await page.getByLabel("Material group:").selectOption({ label: "Warfarin PK" });
  const groupSummary = page.locator("details summary", { hasText: "Warfarin PK" });
  await groupSummary.click();
  const openBtn = page.getByRole("button", {
    name: /Open PDF: Lecture 2 - Warfarin PK Slides/i,
  });
  await openBtn.click();

  const canvas = page.locator("canvas[aria-label*='Lecture 2 - Warfarin PK Slides']");
  await expect(canvas).toBeVisible();

  // Wait for pdf.js to finish drawing non-blank pixels onto the 2D canvas.
  const initialStats = await expect
    .poll(
      async () =>
        canvas.evaluate((el: HTMLCanvasElement) => {
          if (el.width === 0 || el.height === 0) {
            return { width: 0, height: 0, nonWhitePixels: 0 };
          }
          const ctx = el.getContext("2d");
          if (!ctx) return { width: el.width, height: el.height, nonWhitePixels: 0 };
          const data = ctx.getImageData(0, 0, el.width, el.height).data;
          let nonWhite = 0;
          // Sample every 16th pixel for speed.
          for (let i = 0; i < data.length; i += 64) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];
            const a = data[i + 3];
            if (a > 0 && (r < 245 || g < 245 || b < 245)) {
              nonWhite += 1;
            }
          }
          return { width: el.width, height: el.height, nonWhitePixels: nonWhite };
        }),
      { timeout: 20_000 },
    )
    .toEqual(
      expect.objectContaining({
        nonWhitePixels: expect.any(Number),
      }),
    )
    .then(async () =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const ctx = el.getContext("2d")!;
        const data = ctx.getImageData(0, 0, el.width, el.height).data;
        let nonWhite = 0;
        for (let i = 0; i < data.length; i += 64) {
          if (
            data[i + 3] > 0 &&
            (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245)
          ) {
            nonWhite += 1;
          }
        }
        return {
          width: el.width,
          height: el.height,
          cssWidth: parseFloat(el.style.width || "0"),
          nonWhitePixels: nonWhite,
        };
      }),
    );

  expect(initialStats.width).toBeGreaterThan(100);
  expect(initialStats.height).toBeGreaterThan(100);
  expect(initialStats.nonWhitePixels).toBeGreaterThan(20);

  // Confirm pdf.worker.min.mjs loaded with HTTP 200 under CSP and the PDF
  // endpoint advertises byte-range support.
  expect(
    workerResponses.some((r) => r.status === 200),
    `Expected pdf.worker asset to load with 200, got: ${JSON.stringify(workerResponses)}`,
  ).toBe(true);
  expect(
    pdfResponses.some(
      (r) => (r.status === 200 || r.status === 206) && r.acceptRanges === "bytes",
    ),
    `Expected PDF response with Accept-Ranges: bytes, got: ${JSON.stringify(pdfResponses)}`,
  ).toBe(true);

  // Verify HTTP Range 206 Partial Content serving directly against the Worker's
  // local R2 PDF route (matching pdfjs-dist's 65,536-byte rangeChunkSize).
  const rangeRes = await page.request.get(
    "/api/finals/pharmacokinetics/file/l2-slides",
    {
      headers: { Range: "bytes=0-65535" },
    },
  );
  expect(rangeRes.status()).toBe(206);
  expect(rangeRes.headers()["accept-ranges"]).toBe("bytes");
  expect(rangeRes.headers()["content-range"]).toMatch(
    /^bytes 0-65535\/728960$/,
  );
  const rangeBody = await rangeRes.body();
  expect(rangeBody.byteLength).toBe(65536);
  expect(rangeBody.subarray(0, 8).toString("ascii")).toBe("%PDF-1.4");

  if (process.env.E2E_SAVE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/e2e-pdf-rendering.png" });
  }

  // Trigger ResizeObserver by shrinking the viewport width and confirm canvas updates.
  await page.setViewportSize({ width: 820, height: 800 });
  await expect
    .poll(
      async () =>
        canvas.evaluate((el: HTMLCanvasElement) => ({
          cssWidth: parseFloat(el.style.width || "0"),
          width: el.width,
        })),
      { timeout: 10_000 },
    )
    .not.toEqual({ cssWidth: initialStats.cssWidth, width: initialStats.width });

  guards.assertClean();
});
