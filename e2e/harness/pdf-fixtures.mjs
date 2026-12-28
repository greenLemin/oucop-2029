// Pure-JS deterministic PDF fixture generators for offline Playwright E2E tests.

function buildPdfFromObjects(objects, exactByteLength = null) {
  const header = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const chunks = [Buffer.from(header, "binary")];
  const offsets = [0];
  let currentOffset = chunks[0].length;

  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(currentOffset);
    const objId = i + 1;
    const prefix = Buffer.from(`${objId} 0 obj\n`, "binary");
    const body = Buffer.isBuffer(objects[i])
      ? objects[i]
      : Buffer.from(objects[i], "binary");
    const suffix = Buffer.from("\nendobj\n", "binary");
    chunks.push(prefix, body, suffix);
    currentOffset += prefix.length + body.length + suffix.length;
  }

  // If exactByteLength is requested, insert a PDF comment block right before
  // the xref table so the xref byte offsets remain exact and total file size
  // equals exactByteLength.
  if (exactByteLength !== null) {
    const buildTail = (xrefPos) => {
      let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i += 1) {
        xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
      }
      xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
      return Buffer.from(xref, "binary");
    };

    const unpaddedTail = buildTail(currentOffset);
    const needed = exactByteLength - (currentOffset + unpaddedTail.length);
    if (needed < 0) {
      throw new Error(
        `Generated PDF (${currentOffset + unpaddedTail.length} bytes) already exceeds exactByteLength (${exactByteLength})`,
      );
    }
    if (needed > 0) {
      // Adjust iteratively in case xrefPos digit length changes by 1.
      let padLen = needed;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const candidateTail = buildTail(currentOffset + padLen);
        const diff = exactByteLength - (currentOffset + padLen + candidateTail.length);
        if (diff === 0) break;
        padLen += diff;
      }
      if (padLen > 0) {
        const padLines = [];
        let remaining = padLen;
        while (remaining > 0) {
          if (remaining === 1) {
            padLines.push("\n");
            remaining = 0;
          } else {
            const lineLen = Math.min(remaining, 80);
            padLines.push("%" + "A".repeat(lineLen - 2) + "\n");
            remaining -= lineLen;
          }
        }
        const padBuf = Buffer.from(padLines.join(""), "binary");
        chunks.push(padBuf);
        currentOffset += padBuf.length;
      }
    }
    chunks.push(buildTail(currentOffset));
    const finalBuf = Buffer.concat(chunks);
    if (finalBuf.length !== exactByteLength) {
      throw new Error(
        `Exact PDF length mismatch: got ${finalBuf.length}, expected ${exactByteLength}`,
      );
    }
    return finalBuf;
  }

  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${currentOffset}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, "binary"));
  return Buffer.concat(chunks);
}

/**
 * Generates a valid multi-page PDF with vector graphics and text, padded to
 * `exactByteLength` so R2 Content-Length and 65,536-byte HTTP Range requests
 * match the course catalog metadata exactly.
 */
export function buildMultiPageRangePdf(exactByteLength) {
  const page1Stream = [
    "q",
    "0.13 0.35 0.33 rg",
    "48 680 516 64 re f",
    "0.92 0.95 0.94 rg",
    "48 520 516 140 re f",
    "0.11 0.19 0.18 rg",
    "48 440 240 48 re f",
    "310 440 254 48 re f",
    "BT /F1 22 Tf 1 1 1 rg 64 704 Td (PHAR 7834 Pharmacokinetics Fixture) Tj ET",
    "BT /F1 14 Tf 0.1 0.1 0.1 rg 64 620 Td (Page 1: Range Request and Canvas Rendering Test) Tj ET",
    "BT /F1 12 Tf 0.1 0.1 0.1 rg 64 590 Td (Clearance CL = Dose / AUC; Half-life t1/2 = 0.693 * Vd / CL) Tj ET",
    "Q",
  ].join("\n");

  const page2Stream = [
    "q",
    "0.2 0.3 0.45 rg",
    "48 680 516 64 re f",
    "BT /F1 20 Tf 1 1 1 rg 64 704 Td (Page 2: Multi-page Navigation Fixture) Tj ET",
    "Q",
  ].join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(page1Stream, "binary")} >>\nstream\n${page1Stream}\nendstream`,
    `<< /Length ${Buffer.byteLength(page2Stream, "binary")} >>\nstream\n${page2Stream}\nendstream`,
  ];

  return buildPdfFromObjects(objects, exactByteLength);
}

// Crisp 5x7 uppercase bitmap font for deterministic offline Tesseract OCR.
const FONT_5X7 = {
  A: [
    "01110",
    "10001",
    "10001",
    "11111",
    "10001",
    "10001",
    "10001",
  ],
  C: [
    "01110",
    "10001",
    "10000",
    "10000",
    "10000",
    "10001",
    "01110",
  ],
  E: [
    "11111",
    "10000",
    "10000",
    "11110",
    "10000",
    "10000",
    "11111",
  ],
  H: [
    "10001",
    "10001",
    "10001",
    "11111",
    "10001",
    "10001",
    "10001",
  ],
  O: [
    "01110",
    "10001",
    "10001",
    "10001",
    "10001",
    "10001",
    "01110",
  ],
  P: [
    "11110",
    "10001",
    "10001",
    "11110",
    "10000",
    "10000",
    "10000",
  ],
  R: [
    "11110",
    "10001",
    "10001",
    "11110",
    "10100",
    "10010",
    "10001",
  ],
  S: [
    "01111",
    "10000",
    "10000",
    "01110",
    "00001",
    "00001",
    "11110",
  ],
  T: [
    "11111",
    "00100",
    "00100",
    "00100",
    "00100",
    "00100",
    "00100",
  ],
  "3": [
    "11110",
    "00001",
    "00001",
    "01110",
    "00001",
    "00001",
    "11110",
  ],
  "4": [
    "10001",
    "10001",
    "10001",
    "11111",
    "00001",
    "00001",
    "00001",
  ],
  "7": [
    "11111",
    "00001",
    "00010",
    "00100",
    "01000",
    "01000",
    "01000",
  ],
  "8": [
    "01110",
    "10001",
    "10001",
    "01110",
    "10001",
    "10001",
    "01110",
  ],
  " ": [
    "00000",
    "00000",
    "00000",
    "00000",
    "00000",
    "00000",
    "00000",
  ],
};

/**
 * Wraps an 8-bit grayscale raster image buffer into a 1-page PDF containing
 * ONLY the image (no PDF text layer) so `extractDocument(..., { ocr: true })`
 * runs Tesseract.js WASM OCR against `/guided-ocr/*`.
 */
export function buildScannedOcrPdfFromGrayscale(width, height, grayscaleBytes) {
  const pixels = Buffer.from(grayscaleBytes);
  const pageWidth = 612;
  const pageHeight = 240;
  const drawW = 540;
  const drawH = Math.round((height / width) * drawW);
  const drawX = Math.round((pageWidth - drawW) / 2);
  const drawY = Math.round((pageHeight - drawH) / 2);
  const contentStream = `q\n${drawW} 0 0 ${drawH} ${drawX} ${drawY} cm\n/Im0 Do\nQ\n`;

  const imageHeader = Buffer.from(
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n`,
    "binary",
  );
  const imageFooter = Buffer.from("\nendstream", "binary");
  const imageObj = Buffer.concat([imageHeader, pixels, imageFooter]);

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
    imageObj,
    `<< /Length ${Buffer.byteLength(contentStream, "binary")} >>\nstream\n${contentStream}\nendstream`,
  ];

  return buildPdfFromObjects(objects);
}

/**
 * Generates a 1-page scanned PDF containing ONLY an embedded grayscale raster
 * image (no PDF text layer) so `extractDocument(..., { ocr: true })` runs
 * Tesseract.js WASM OCR against `/guided-ocr/*`.
 */
export function buildScannedOcrPdf(text = "PHAR TEST OCR") {
  const upper = text.toUpperCase();
  const scale = 6;
  const charW = 5 * scale;
  const charH = 7 * scale;
  const gap = 2 * scale;
  const marginX = 48;
  const marginY = 48;
  const width = marginX * 2 + upper.length * (charW + gap);
  const height = marginY * 2 + charH;

  // White background (255), crisp black foreground (0).
  const pixels = Buffer.alloc(width * height, 255);

  for (let idx = 0; idx < upper.length; idx += 1) {
    const ch = upper[idx];
    const glyph = FONT_5X7[ch] ?? FONT_5X7[" "];
    const x0 = marginX + idx * (charW + gap);
    for (let row = 0; row < 7; row += 1) {
      for (let col = 0; col < 5; col += 1) {
        if (glyph[row][col] !== "1") continue;
        for (let dy = 0; dy < scale; dy += 1) {
          const py = marginY + row * scale + dy;
          const rowStart = py * width;
          for (let dx = 0; dx < scale; dx += 1) {
            pixels[rowStart + x0 + col * scale + dx] = 0;
          }
        }
      }
    }
  }

  return buildScannedOcrPdfFromGrayscale(width, height, pixels);
}
