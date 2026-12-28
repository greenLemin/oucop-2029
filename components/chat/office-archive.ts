import { unzipSync, strFromU8 } from "fflate";

export const MAX_EXPANDED = 100 * 1024 * 1024;

export type OfficeKind = "docx" | "pptx";

export type OfficeXmlEntry = {
  xml: string;
  locator: { section?: string; slide?: number };
};

const PRESENTATION_XML_PATH = "ppt/presentation.xml";
const PRESENTATION_RELS_PATH = "ppt/_rels/presentation.xml.rels";
const PPTX_SLIDE_PATH_RE = /^ppt\/slides\/slide\d+\.xml$/;
const XML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const XML_ATTR_RE = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const PREFIXED_ID_ATTR_RE = /^[A-Za-z_][\w.-]*:id$/;
const SLD_ID_LST_RE =
  /<(?:[A-Za-z_][\w.-]*:)?sldIdLst(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?sldIdLst\s*>/;
const SLD_ID_TAG_RE =
  /<(?:[A-Za-z_][\w.-]*:)?sldId(?=\s|\/|>)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;
const RELATIONSHIP_TAG_RE =
  /<(?:[A-Za-z_][\w.-]*:)?Relationship(?=\s|\/|>)((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/g;

function decodeXmlAttr(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parsePresentationSlideRelIds(presentationXml: string): string[] {
  const cleaned = presentationXml.replace(XML_COMMENT_RE, "");
  const listMatch = SLD_ID_LST_RE.exec(cleaned);
  if (!listMatch) return [];
  const relIds: string[] = [];
  SLD_ID_TAG_RE.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = SLD_ID_TAG_RE.exec(listMatch[1])) !== null) {
    const attrs = tagMatch[1];
    XML_ATTR_RE.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = XML_ATTR_RE.exec(attrs)) !== null) {
      const name = attrMatch[1];
      if (!name.startsWith("xmlns:") && PREFIXED_ID_ATTR_RE.test(name)) {
        const relId = decodeXmlAttr(attrMatch[2] ?? attrMatch[3] ?? "").trim();
        if (relId) relIds.push(relId);
        break;
      }
    }
  }
  return relIds;
}

function parsePresentationRelationships(relsXml: string): Map<string, string> {
  const cleaned = relsXml.replace(XML_COMMENT_RE, "");
  const rels = new Map<string, string>();
  RELATIONSHIP_TAG_RE.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = RELATIONSHIP_TAG_RE.exec(cleaned)) !== null) {
    const attrs = tagMatch[1];
    let id = "";
    let target = "";
    let targetMode = "";
    XML_ATTR_RE.lastIndex = 0;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = XML_ATTR_RE.exec(attrs)) !== null) {
      const name = attrMatch[1];
      const value = decodeXmlAttr(attrMatch[2] ?? attrMatch[3] ?? "").trim();
      if (name === "Id") id = value;
      else if (name === "Target") target = value;
      else if (name === "TargetMode") targetMode = value;
    }
    if (id && target && targetMode.toLowerCase() !== "external") {
      rels.set(id, target);
    }
  }
  return rels;
}

function normalizePresentationTarget(rawTarget: string): string | null {
  const target = rawTarget.trim().replace(/\\/g, "/");
  if (!target) return null;
  const segments = target.startsWith("/") ? [] : ["ppt"];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? segments.join("/") : null;
}

function resolvePptxSlidePaths(zip: Record<string, Uint8Array>): string[] {
  const presentationData = zip[PRESENTATION_XML_PATH];
  const relsData = zip[PRESENTATION_RELS_PATH];
  if (presentationData && relsData) {
    const relIds = parsePresentationSlideRelIds(strFromU8(presentationData));
    if (relIds.length > 0) {
      const rels = parsePresentationRelationships(strFromU8(relsData));
      const orderedPaths: string[] = [];
      const seenPaths = new Set<string>();
      for (const relId of relIds) {
        const target = rels.get(relId);
        if (!target) continue;
        const slidePath = normalizePresentationTarget(target);
        if (
          !slidePath ||
          seenPaths.has(slidePath) ||
          !PPTX_SLIDE_PATH_RE.test(slidePath) ||
          !Object.prototype.hasOwnProperty.call(zip, slidePath)
        ) {
          continue;
        }
        seenPaths.add(slidePath);
        orderedPaths.push(slidePath);
      }
      if (orderedPaths.length > 0) {
        return orderedPaths;
      }
    }
  }
  return Object.keys(zip)
    .filter((path) => PPTX_SLIDE_PATH_RE.test(path))
    .sort(
      (a, b) =>
        Number(a.match(/slide(\d+)/)?.[1]) - Number(b.match(/slide(\d+)/)?.[1]),
    );
}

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
        : f.name === PRESENTATION_XML_PATH ||
          f.name === PRESENTATION_RELS_PATH ||
          PPTX_SLIDE_PATH_RE.test(f.name),
  });
  if (kind === "docx") {
    const data = zip["word/document.xml"];
    if (!data) throw new Error("Document text is missing");
    return [{ xml: strFromU8(data), locator: { section: "Document" } }];
  }
  return resolvePptxSlidePaths(zip).map((path, index) => ({
    xml: strFromU8(zip[path]),
    locator: { slide: index + 1 },
  }));
}
