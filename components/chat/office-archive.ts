import { unzipSync, strFromU8 } from "fflate";

export const MAX_EXPANDED = 100 * 1024 * 1024;

export type OfficeKind = "docx" | "pptx";

export type OfficeXmlEntry = {
  xml: string;
  locator: { section?: string; slide?: number };
};

export function extractOfficeXmlEntries(
  buffer: ArrayBuffer,
  kind: OfficeKind,
): OfficeXmlEntry[] {
  const bytes = new Uint8Array(buffer);
  // Inspect central directory sizes before decompression to prevent ZIP bombs.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let total = 0,
    entries = 0;
  for (let i = 0; i + 46 <= bytes.length; i++)
    if (view.getUint32(i, true) === 0x02014b50) {
      const size = view.getUint32(i + 24, true),
        compressed = view.getUint32(i + 20, true);
      total += size;
      entries++;
      if (
        size > MAX_EXPANDED ||
        total > MAX_EXPANDED ||
        entries > 5000 ||
        (size > 1024 * 1024 && size > compressed * 200)
      )
        throw new Error("Document archive exceeds extraction limits");
      i +=
        45 +
        view.getUint16(i + 28, true) +
        view.getUint16(i + 30, true) +
        view.getUint16(i + 32, true);
    }
  if (!entries) throw new Error("Invalid document archive");
  const zip = unzipSync(bytes, {
    filter: (f) =>
      kind === "docx"
        ? f.name === "word/document.xml"
        : /^ppt\/slides\/slide\d+\.xml$/.test(f.name),
  });
  if (kind === "docx") {
    const data = zip["word/document.xml"];
    if (!data) throw new Error("Document text is missing");
    return [{ xml: strFromU8(data), locator: { section: "Document" } }];
  }
  return Object.entries(zip)
    .sort(
      ([a], [b]) =>
        Number(a.match(/slide(\d+)/)?.[1]) - Number(b.match(/slide(\d+)/)?.[1]),
    )
    .map(([path, data]) => ({
      xml: strFromU8(data),
      locator: { slide: Number(path.match(/slide(\d+)/)?.[1]) },
    }));
}
