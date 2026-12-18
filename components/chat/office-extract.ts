import { unzipSync, strFromU8 } from "fflate";

export type ExtractedPage = {
  content: string;
  locator: { page?: number; slide?: number; section?: string };
};

export const LIMIT = 25 * 1024 * 1024;
export const MAX_EXPANDED = 100 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 5000;

const QNAME_RE =
  /^[^\s<>&"'/=:\d.-][^<>&"'/=\s:]*(?::[^\s<>&"'/=:\d.-][^<>&"'/=\s:]*)?$/;
const NCNAME_RE = /^[^\s<>&"'/=:\d.-][^<>&"'/=\s:]*$/;
const DEC_RE = /^\d+$/;
const HEX_RE = /^[0-9a-fA-F]+$/;

function invalidXml(): never {
  throw new Error("Invalid document XML");
}

function isWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isValidXmlCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXmlEntities(raw: string): string {
  let amp = raw.indexOf("&");
  if (amp === -1) return raw;
  let out = "";
  let last = 0;
  while (amp !== -1) {
    if (amp > last) out += raw.slice(last, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1) invalidXml();
    const entity = raw.slice(amp + 1, semi);
    if (entity === "amp") out += "&";
    else if (entity === "lt") out += "<";
    else if (entity === "gt") out += ">";
    else if (entity === "quot") out += '"';
    else if (entity === "apos") out += "'";
    else if (entity.startsWith("#")) {
      let cp: number;
      if (entity[1] === "x" || entity[1] === "X") {
        const hex = entity.slice(2);
        if (!HEX_RE.test(hex)) invalidXml();
        cp = Number.parseInt(hex, 16);
      } else {
        const dec = entity.slice(1);
        if (!DEC_RE.test(dec)) invalidXml();
        cp = Number.parseInt(dec, 10);
      }
      if (!Number.isSafeInteger(cp) || !isValidXmlCodePoint(cp)) invalidXml();
      out += String.fromCodePoint(cp);
    } else {
      invalidXml();
    }
    last = semi + 1;
    amp = raw.indexOf("&", last);
  }
  if (last < raw.length) out += raw.slice(last);
  return out;
}

export function xmlText(xml: string): string {
  const normalized = (
    xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml
  ).replace(/\r\n?/g, "\n");
  const len = normalized.length;

  const stack: { qname: string; local: string; nsAdded: string[] }[] = [];
  const nsCounts = new Map<string, number>([
    ["xml", 1],
    ["xmlns", 1],
  ]);
  const paragraphs: string[] = [];
  const activePIndices: number[] = [];
  let tDepth = 0;
  let rootSeen = false;
  let rootClosed = false;
  let pos = 0;

  const appendText = (text: string) => {
    if (!text || tDepth === 0 || activePIndices.length === 0) return;
    const chunk = tDepth === 1 ? text : text.repeat(tDepth);
    for (let i = 0; i < activePIndices.length; i++) {
      paragraphs[activePIndices[i]] += chunk;
    }
  };

  while (pos < len) {
    const lt = normalized.indexOf("<", pos);
    const textEnd = lt === -1 ? len : lt;
    if (textEnd > pos) {
      const rawText = normalized.slice(pos, textEnd);
      if (stack.length === 0) {
        if (rawText.trim().length > 0) invalidXml();
      } else {
        if (rawText.includes("]]>")) invalidXml();
        if (rawText.includes("&")) {
          const decoded = decodeXmlEntities(rawText);
          appendText(decoded);
        } else {
          appendText(rawText);
        }
      }
    }
    if (lt === -1) break;
    pos = lt;
    if (pos + 1 >= len) invalidXml();
    const next = normalized.charCodeAt(pos + 1);

    // Comment, CDATA, or DOCTYPE
    if (next === 0x21 /* ! */) {
      if (normalized.startsWith("<!--", pos)) {
        const end = normalized.indexOf("-->", pos + 4);
        if (end === -1) invalidXml();
        const comment = normalized.slice(pos + 4, end);
        if (comment.includes("--") || comment.endsWith("-")) invalidXml();
        pos = end + 3;
        continue;
      }
      if (normalized.startsWith("<![CDATA[", pos)) {
        if (stack.length === 0) invalidXml();
        const end = normalized.indexOf("]]>", pos + 9);
        if (end === -1) invalidXml();
        appendText(normalized.slice(pos + 9, end));
        pos = end + 3;
        continue;
      }
      if (normalized.startsWith("<!DOCTYPE", pos)) {
        if (rootSeen || stack.length > 0) invalidXml();
        pos += 9;
        let depth = 1;
        let quote = 0;
        while (pos < len && depth > 0) {
          const c = normalized.charCodeAt(pos);
          if (quote) {
            if (c === quote) quote = 0;
          } else if (c === 0x22 || c === 0x27) {
            quote = c;
          } else if (c === 0x3c /* < */) {
            depth++;
          } else if (c === 0x3e /* > */) {
            depth--;
          }
          pos++;
        }
        if (depth !== 0) invalidXml();
        continue;
      }
      invalidXml();
    }

    // Processing instruction or XML declaration
    if (next === 0x3f /* ? */) {
      const end = normalized.indexOf("?>", pos + 2);
      if (end === -1) invalidXml();
      let nameEnd = pos + 2;
      while (nameEnd < end && !isWs(normalized.charCodeAt(nameEnd))) nameEnd++;
      const target = normalized.slice(pos + 2, nameEnd);
      if (!NCNAME_RE.test(target)) invalidXml();
      if (target.toLowerCase() === "xml") {
        if (target !== "xml" || pos !== 0) invalidXml();
      }
      pos = end + 2;
      continue;
    }

    // Closing tag
    if (next === 0x2f /* / */) {
      pos += 2;
      const nameStart = pos;
      while (
        pos < len &&
        !isWs(normalized.charCodeAt(pos)) &&
        normalized.charCodeAt(pos) !== 0x3e
      ) {
        pos++;
      }
      const qname = normalized.slice(nameStart, pos);
      while (pos < len && isWs(normalized.charCodeAt(pos))) pos++;
      if (pos >= len || normalized.charCodeAt(pos) !== 0x3e /* > */) {
        invalidXml();
      }
      pos++;
      const top = stack.pop();
      if (!top || top.qname !== qname) invalidXml();
      for (let i = 0; i < top.nsAdded.length; i++) {
        const prefix = top.nsAdded[i];
        const count = (nsCounts.get(prefix) ?? 1) - 1;
        if (count <= 0) nsCounts.delete(prefix);
        else nsCounts.set(prefix, count);
      }
      if (top.local === "t") tDepth--;
      if (top.local === "p") activePIndices.pop();
      if (stack.length === 0) rootClosed = true;
      continue;
    }

    // Opening or self-closing tag
    if (rootClosed) invalidXml();
    pos += 1;
    const nameStart = pos;
    while (pos < len) {
      const c = normalized.charCodeAt(pos);
      if (isWs(c) || c === 0x3e /* > */ || c === 0x2f /* / */) break;
      pos++;
    }
    const qname = normalized.slice(nameStart, pos);
    if (!QNAME_RE.test(qname)) invalidXml();

    const seenAttrs = new Set<string>();
    const attrPrefixes: string[] = [];
    const nsAdded: string[] = [];
    let selfClosing = false;

    while (pos < len) {
      const wsStart = pos;
      while (pos < len && isWs(normalized.charCodeAt(pos))) pos++;
      if (pos >= len) invalidXml();
      const c = normalized.charCodeAt(pos);
      if (c === 0x3e /* > */) {
        pos++;
        break;
      }
      if (c === 0x2f /* / */) {
        if (pos + 1 >= len || normalized.charCodeAt(pos + 1) !== 0x3e) {
          invalidXml();
        }
        selfClosing = true;
        pos += 2;
        break;
      }
      if (pos === wsStart) invalidXml(); // whitespace required before attribute

      const attrStart = pos;
      while (pos < len) {
        const ac = normalized.charCodeAt(pos);
        if (isWs(ac) || ac === 0x3d /* = */) break;
        pos++;
      }
      const attrName = normalized.slice(attrStart, pos);
      if (!QNAME_RE.test(attrName) || seenAttrs.has(attrName)) invalidXml();
      seenAttrs.add(attrName);

      while (pos < len && isWs(normalized.charCodeAt(pos))) pos++;
      if (pos >= len || normalized.charCodeAt(pos) !== 0x3d /* = */) {
        invalidXml();
      }
      pos++;
      while (pos < len && isWs(normalized.charCodeAt(pos))) pos++;
      if (pos >= len) invalidXml();
      const quote = normalized.charCodeAt(pos);
      if (quote !== 0x22 /* " */ && quote !== 0x27 /* ' */) invalidXml();
      pos++;
      const valStart = pos;
      const valEnd = normalized.indexOf(quote === 0x22 ? '"' : "'", valStart);
      if (valEnd === -1) invalidXml();
      const rawVal = normalized.slice(valStart, valEnd);
      if (rawVal.includes("<")) invalidXml();
      const decodedVal = rawVal.includes("&")
        ? decodeXmlEntities(rawVal)
        : rawVal;
      pos = valEnd + 1;

      if (attrName.startsWith("xmlns:")) {
        const prefix = attrName.slice(6);
        if (!prefix || !decodedVal) invalidXml();
        nsAdded.push(prefix);
        nsCounts.set(prefix, (nsCounts.get(prefix) ?? 0) + 1);
      } else if (attrName !== "xmlns") {
        const colon = attrName.indexOf(":");
        if (colon > 0) attrPrefixes.push(attrName.slice(0, colon));
      }
    }

    const qColon = qname.indexOf(":");
    if (qColon > 0) {
      const elemPrefix = qname.slice(0, qColon);
      if (!nsCounts.has(elemPrefix)) invalidXml();
    }
    for (let i = 0; i < attrPrefixes.length; i++) {
      if (!nsCounts.has(attrPrefixes[i])) invalidXml();
    }

    rootSeen = true;
    const local = qColon >= 0 ? qname.slice(qColon + 1) : qname;

    if (selfClosing) {
      for (let i = 0; i < nsAdded.length; i++) {
        const prefix = nsAdded[i];
        const count = (nsCounts.get(prefix) ?? 1) - 1;
        if (count <= 0) nsCounts.delete(prefix);
        else nsCounts.set(prefix, count);
      }
      if (stack.length === 0) rootClosed = true;
    } else {
      stack.push({ qname, local, nsAdded });
      if (local === "p") {
        activePIndices.push(paragraphs.length);
        paragraphs.push("");
      } else if (local === "t") {
        tDepth++;
      }
    }
  }

  if (!rootSeen || stack.length !== 0) invalidXml();
  return paragraphs.filter(Boolean).join("\n");
}

export function extractOfficeArchive(
  bytes: Uint8Array,
  fileName: string,
): ExtractedPage[] {
  if (bytes.byteLength > LIMIT) throw new Error("File exceeds the 25 MB limit");
  const name = fileName.toLowerCase();
  if (!name.endsWith(".docx") && !name.endsWith(".pptx")) {
    throw new Error("Invalid document archive");
  }
  // Inspect central directory sizes before decompression to prevent ZIP bombs.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let total = 0;
  let entries = 0;
  for (let i = 0; i + 46 <= bytes.length; i++) {
    if (view.getUint32(i, true) === 0x02014b50) {
      const size = view.getUint32(i + 24, true);
      const compressed = view.getUint32(i + 20, true);
      total += size;
      entries++;
      if (
        size > MAX_EXPANDED ||
        total > MAX_EXPANDED ||
        entries > MAX_ARCHIVE_ENTRIES ||
        (size > 1024 * 1024 && size > compressed * 200)
      ) {
        throw new Error("Document archive exceeds extraction limits");
      }
      i +=
        45 +
        view.getUint16(i + 28, true) +
        view.getUint16(i + 30, true) +
        view.getUint16(i + 32, true);
    }
  }
  if (!entries) throw new Error("Invalid document archive");

  const zip = unzipSync(bytes, {
    filter: (f) =>
      name.endsWith(".docx")
        ? f.name === "word/document.xml"
        : /^ppt\/slides\/slide\d+\.xml$/.test(f.name),
  });

  if (name.endsWith(".docx")) {
    const data = zip["word/document.xml"];
    if (!data) throw new Error("Document text is missing");
    return [
      { content: xmlText(strFromU8(data)), locator: { section: "Document" } },
    ];
  }

  return Object.entries(zip)
    .sort(
      ([a], [b]) =>
        Number(a.match(/slide(\d+)/)?.[1]) - Number(b.match(/slide(\d+)/)?.[1]),
    )
    .map(([path, data]) => ({
      content: xmlText(strFromU8(data)),
      locator: { slide: Number(path.match(/slide(\d+)/)?.[1]) },
    }));
}
