# /// script
# requires-python = ">=3.12"
# dependencies = ["pypdf>=6", "cryptography>=3.1", "fonttools>=4"]
# ///
"""Build the Finals Launcher private page corpus from verified original PDFs."""

import argparse
from collections import Counter
from hashlib import sha256
import json
import logging
from pathlib import Path
import re
import subprocess
import tempfile

from pypdf import PdfReader


EMAIL = re.compile(r"\b[\w.%+\-]+\s*@\s*[\w\-]+(?:\s*\.\s*[\w\-]+)+\b", re.I)
PHONE = re.compile(
    r"(?<!\d)(?:\+?1[-. ]+)?(?:\(\d{3}\)[-. ]*|\d{3}[-. ]+)\d{3}[-. ]+\d{4}(?!\d)"
)
CASE_IDENTIFIER = re.compile(r"(?i)(\b(?:MRN|medical record number)\s*[:#]\s*)[A-Z0-9-]{4,}")
FOOTER = re.compile(r"(?:page\s+)?\d+\s+of\s+\d+|\d+|\d+\s*/\s*\d+", re.I)
EXAM_HEADER = re.compile(
    r"^(?:PHAR\s+7834\s*[–—-]\s*Pharmacokinetics\s+)?"
    r"PK Practice Final Exam V[1-5](?: KEY)?$", re.I,
)
BULLETS = str.maketrans({"\uf075": "•", "\uf076": "•", "\uf0b7": "•", "\uf0a7": "•"})

NODE_OCR = """
const fs = require('node:fs');
const path = require('node:path');
const {createWorker} = require(path.join(process.argv[1], 'tesseract.js'));
(async () => {
  const worker = await createWorker('eng', 1, {
    langPath: path.join(process.argv[1], '@tesseract.js-data', 'eng', '4.0.0_best_int'),
    cacheMethod: 'none',
  });
  try {
    await worker.setParameters({tessedit_pageseg_mode: '11'});
    const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    const results = {};
    for (const job of input) {
      const {data} = await worker.recognize(job.path);
      results[job.id] = {text: data.text, confidence: data.confidence};
    }
    fs.writeFileSync(process.argv[3], JSON.stringify(results), 'utf8');
  } finally { await worker.terminate(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
"""


def alnum_count(text):
    return sum(char.isalnum() for char in text)


def clean_text(raw, *, keep_columns=True):
    rows = []
    for line in raw.replace("\x00", " ").translate(BULLETS).splitlines():
        # Keep internal column boundaries. The generation/search layer can
        # normalize whitespace separately without flattening the source.
        line = line.strip()
        if not line or FOOTER.fullmatch(line) or EXAM_HEADER.fullmatch(line):
            continue
        line = CASE_IDENTIFIER.sub(r"\1[omitted]", PHONE.sub("[phone omitted]", EMAIL.sub("[email omitted]", line)))
        if keep_columns:
            line = re.sub(r"[ \t]{3,}", " | ", line)
        else:
            line = re.sub(r"[ \t]+", " ", line)
        rows.append(line)
    return "\n".join(rows)


def native_text(page, purpose):
    if purpose == "formula":
        # The identical PK reference sheet in each booklet flows down its
        # first column and then down the second. Layout mode interleaves rows
        # from the two columns and can split unrelated equations together.
        return clean_text(page.extract_text() or "", keep_columns=False)
    native = clean_text(page.extract_text(extraction_mode="layout") or "")
    # Layout mode can omit rotated text entirely. Retain its row/column
    # order unless the fallback recovered substantial missing content.
    if alnum_count(native) < 120:
        plain = clean_text(page.extract_text() or "", keep_columns=False)
        if alnum_count(plain) > alnum_count(native) + 25:
            return plain
    rotated = clean_text(page.extract_text(orientations=(90, 180, 270)) or "", keep_columns=False)
    horizontal_text = re.sub(r"\W", "", native.casefold())
    labels = [
        line for line in rotated.splitlines()
        if alnum_count(line) >= 3 and re.sub(r"\W", "", line.casefold()) not in horizontal_text
    ]
    if labels:
        return "\n\n".join(filter(None, (native, "Rotated labels from PDF text:\n" + "\n".join(labels))))
    return native


def page_purpose(document, number):
    if document.get("formulaPage") == number:
        return "formula"
    return {
        "exam": "practice",
        "exam-key": "key",
        "reference": "reference",
        "scope-guide": "reference",
    }.get(document["kind"], "teaching")


def write_json(path, payload):
    path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")


def recognize_pages(jobs, scratch, node_modules, renderer):
    input_jobs = []
    for key, (file, number) in jobs.items():
        image = scratch / key
        subprocess.run(
            [renderer, "-f", str(number), "-l", str(number), "-r", "145", "-png", "-singlefile", str(file), str(image)],
            capture_output=True, check=True,
        )
        input_jobs.append({"id": key, "path": str(image.with_suffix(".png"))})
    request, response = scratch / "ocr-request.json", scratch / "ocr-response.json"
    write_json(request, input_jobs)
    subprocess.run(
        ["node", "-e", NODE_OCR, str(node_modules), str(request), str(response)],
        capture_output=True, text=True, check=True,
    )
    return json.loads(response.read_text(encoding="utf-8"))


def additional_ocr(native, result):
    if result.get("confidence", 0) < 55:
        return ""
    seen = {re.sub(r"\W", "", line.casefold()) for line in native.splitlines()}
    extra = [
        line for line in clean_text(result["text"], keep_columns=False).splitlines()
        if alnum_count(line) >= 7 and re.sub(r"\W", "", line.casefold()) not in seen
    ]
    return "\n".join(extra)


def build(course, manifest, originals, node_modules=None, renderer="pdftoppm", annotations=None):
    source = json.loads(manifest.read_text(encoding="utf-8-sig"))
    indexed_documents, pages, jobs = [], [], {}
    native_count = 0
    for doc in source["documents"]:
        file = originals / doc["relativePath"]
        content = file.read_bytes()
        identifier = doc["id"]
        digest = sha256(content).hexdigest()
        if len(content) != doc["bytes"] or digest != doc["sha256"]:
            raise ValueError(f"{identifier}: original file differs from Site manifest")
        reader = PdfReader(file)
        if len(reader.pages) != doc["pages"]:
            raise ValueError(f"{identifier}: page count differs from Site manifest")
        indexed_documents.append({"id": identifier, "sha256": digest, "pages": len(reader.pages)})
        for number, page in enumerate(reader.pages, 1):
            purpose = page_purpose(doc, number)
            native = native_text(page, purpose)
            native_count += bool(native)
            key = f"{identifier}-{number}"
            pages.append({"documentId": identifier, "page": number, "text": native, "purpose": purpose})
            if alnum_count(native) < 105:
                jobs[key] = (file, number)

    annotations = annotations or {}
    ocr = {}
    ocr_jobs = {key: job for key, job in jobs.items() if key not in annotations}
    if node_modules and ocr_jobs:
        with tempfile.TemporaryDirectory(prefix="finals-corpus-") as temporary:
            ocr = recognize_pages(ocr_jobs, Path(temporary), node_modules, renderer)
    annotated, supplemented, visual_only = 0, 0, []
    used_notes = set()
    for page in pages:
        key = f"{page['documentId']}-{page['page']}"
        if key in annotations:
            used_notes.add(key)
            item = annotations[key]
            if isinstance(item, str):
                page["text"] += ("\n\n" if page["text"] else "") + clean_text(item, keep_columns=False)
                annotated += 1
            elif item is None:
                # Explicitly reviewed without usable instructional evidence.
                page["purpose"] = "noncontent"
                page["text"] = ""
        if key in ocr:
            extra = additional_ocr(page["text"], ocr[key])
            if extra:
                page["text"] += ("\n\n" if page["text"] else "") + "Image text (OCR):\n" + extra
                supplemented += 1
        if not page["text"]:
            page["purpose"] = "noncontent"
        if alnum_count(page["text"]) < 50:
            visual_only.append({"id": key, "purpose": page["purpose"], "characters": len(page["text"])})
    unused_notes = annotations.keys() - used_notes
    if unused_notes:
        raise ValueError(f"{course}: unknown page annotation IDs {sorted(unused_notes)}")

    expected_pages = sum(doc["pages"] for doc in indexed_documents)
    if len(pages) != expected_pages or len({(page["documentId"], page["page"]) for page in pages}) != expected_pages:
        raise ValueError(f"{course}: invalid page coverage")
    coverage = {
        "course": course,
        "verifiedOriginals": len(indexed_documents),
        "physicalPages": len(pages),
        "pagesWithNativeText": native_count,
        "ocrCandidates": len(jobs),
        "ocrAttempted": len(ocr),
        "pagesSupplementedByOcr": supplemented,
        "pagesSupplementedByVisualReview": annotated,
        "pagesClassifiedAsNoncontentByVisualReview": sum(value is None for value in annotations.values()),
        "purposeCounts": dict(Counter(page["purpose"] for page in pages)),
        "lowTextPagesAfterReview": visual_only,
    }
    return {"course": course, "documents": indexed_documents, "pages": pages}, coverage


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("course", help="Course ID from the Finals Launcher catalog")
    parser.add_argument("manifest", type=Path)
    parser.add_argument("originals", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--node-modules", type=Path, help="Installed repository modules with local Tesseract assets")
    parser.add_argument("--pdftoppm", default="pdftoppm")
    parser.add_argument("--annotations", type=Path)
    args = parser.parse_args()
    # This known layout-mode limitation is handled in native_text.
    class RotatedLayoutWarning(logging.Filter):
        def filter(self, record):
            return record.getMessage() != "Rotated text discovered. Output will be incomplete."

    logging.getLogger("pypdf._text_extraction._layout_mode._fixed_width_page").addFilter(RotatedLayoutWarning())
    notes = json.loads(args.annotations.read_text(encoding="utf-8"))[args.course] if args.annotations else None
    payload, coverage = build(args.course, args.manifest, args.originals,
                              args.node_modules.resolve() if args.node_modules else None, args.pdftoppm, notes)
    write_json(args.output, payload)
    write_json(args.output.with_suffix(".coverage.json"), coverage)
    print(json.dumps({key: value for key, value in coverage.items() if key != "lowTextPagesAfterReview"}))


if __name__ == "__main__":
    main()
