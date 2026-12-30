import { expect, test } from "@playwright/test";
import { buildScannedOcrPdfFromGrayscale } from "./harness/pdf-fixtures.mjs";
import { attachOfflineAndCspGuards, signInViaForm } from "./helpers";

test("Local OCR loads Tesseract WASM assets from /guided-ocr under CSP and extracts text from a scanned PDF", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const guards = await attachOfflineAndCspGuards(page);

  const guidedOcrResponses = new Map<string, number>();
  const extractedState: { payload: { pages?: Array<{ content: string }> } | null } = {
    payload: null,
  };

  page.on("response", (res) => {
    const pathname = new URL(res.url()).pathname;
    if (pathname.startsWith("/guided-ocr/")) {
      guidedOcrResponses.set(pathname, res.status());
    }
  });

  page.on("request", (req) => {
    const pathname = new URL(req.url()).pathname;
    if (
      req.method() === "POST" &&
      pathname.includes("/attachments/") &&
      pathname.endsWith("/extract")
    ) {
      try {
        extractedState.payload = JSON.parse(req.postData() ?? "null") as {
          pages?: Array<{ content: string }>;
        } | null;
      } catch {
        // Ignore malformed payload; assertion below will catch it.
      }
    }
  });

  await signInViaForm(page, "/courses/pharmacokinetics?view=tutor");
  const navResponse = await page.goto("/courses/pharmacokinetics?view=tutor", {
    waitUntil: "networkidle",
  });
  expect(navResponse).not.toBeNull();
  const cspHeader = navResponse!.headers()["content-security-policy"] ?? "";
  expect(cspHeader).toContain("'wasm-unsafe-eval'");
  expect(cspHeader).toContain("worker-src 'self' blob:");

  // Enable local OCR ("Scan PDFs"), expanding StudyOptions first if collapsed.
  const scanPdfsCheckbox = page.getByLabel(/Scan PDFs/i);
  if (!(await scanPdfsCheckbox.isVisible())) {
    const optionsToggle = page.getByRole("button", { name: /Study:.*Options/i });
    await optionsToggle.click();
  }
  await expect(scanPdfsCheckbox).toBeVisible();
  await scanPdfsCheckbox.check();
  await expect(scanPdfsCheckbox).toBeChecked();

  // Attach a deterministic scanned-image PDF (no selectable text layer) rendered
  // with Chromium's native font rasterizer so Tesseract WASM recognizes it cleanly.
  const raster = await page.evaluate(() => {
    const width = 900;
    const height = 220;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#000000";
    ctx.font = "bold 64px sans-serif";
    ctx.textBaseline = "middle";
    ctx.fillText("PHAR 7834 OCR TEST", 48, height / 2);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const gray = new Array<number>(width * height);
    for (let i = 0; i < width * height; i += 1) {
      const idx = i * 4;
      gray[i] = Math.round(
        0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2],
      );
    }
    return { width, height, gray };
  });
  const scannedPdf = buildScannedOcrPdfFromGrayscale(
    raster.width,
    raster.height,
    raster.gray,
  );
  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: "scanned-pk-notes.pdf",
    mimeType: "application/pdf",
    buffer: scannedPdf,
  });

  // Type a short message and click Send to trigger upload + extractDocument(file, { ocr: true }).
  const composer = page.getByRole("combobox", { name: "Message" });
  await composer.fill("Summarize this scanned handout");

  const extractResponsePromise = page.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      new URL(res.url()).pathname.endsWith("/extract"),
    { timeout: 60_000 },
  );

  await page.getByRole("button", { name: "Send message" }).click();

  const extractResponse = await extractResponsePromise;
  expect(extractResponse.status()).toBe(200);

  // Verify all three local Tesseract assets were served with HTTP 200.
  expect(guidedOcrResponses.get("/guided-ocr/worker.min.js")).toBe(200);
  expect(
    guidedOcrResponses.get("/guided-ocr/tesseract-core-lstm.wasm.js"),
  ).toBe(200);
  expect(guidedOcrResponses.get("/guided-ocr/eng.traineddata.gz")).toBe(200);

  // Verify Tesseract WASM recognized text from the scanned raster image.
  expect(extractedState.payload).not.toBeNull();
  const pageText = (extractedState.payload?.pages ?? [])
    .map((p) => p.content)
    .join(" ")
    .toUpperCase();
  expect(pageText).toMatch(/PHAR|7834|OCR/);

  if (process.env.E2E_SAVE_SCREENSHOTS === "1") {
    await page.screenshot({ path: "/tmp/e2e-local-ocr.png" });
  }

  guards.assertClean();
});
