"""Shared deterministic PUA-to-Unicode normalization and OCR fallback helpers for PDF importers."""

from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
from typing import Any, Final

# Confidence floor for Tesseract OCR supplementation so intentionally blank
# divider slides are not polluted with low-confidence OCR noise.
OCR_CONFIDENCE_FLOOR: Final = 55
OCR_MIN_ALNUM_CHARS: Final = 105

# Deterministic mapping for Symbol, MT Extra, and Wingdings Private Use Area
# (U+E000-U+F8FF) glyphs observed in lecture slide PDFs, aligned with
# components/finals/Shared.tsx `puaSymbolMap`.
PUA_SYMBOL_MAP: Final[dict[str, str]] = {
    # Math operators & punctuation (Symbol font)
    "\uf02b": "+",
    "\uf02d": "-",
    "\uf03d": "=",
    "\uf0a2": "′",
    "\uf0a3": "≤",
    "\uf0a5": "∞",
    "\uf0b0": "°",
    "\uf0b1": "±",
    "\uf0b3": "≥",
    "\uf0b4": "×",
    "\uf0b8": "÷",
    "\uf0b9": "≠",
    "\uf0bb": "≈",
    "\uf0d6": "√",
    "\uf0d7": "×",
    "\uf0f2": "∫",
    # Greek letters (Symbol font)
    "\uf044": "Δ",
    "\uf053": "Σ",
    "\uf061": "α",
    "\uf062": "β",
    "\uf064": "δ",
    "\uf067": "γ",
    "\uf06c": "λ",
    "\uf06d": "μ",
    "\uf070": "π",
    "\uf073": "σ",
    "\uf074": "τ",
    # Arrows (Symbol & Wingdings)
    "\uf0ac": "←",
    "\uf0ad": "↑",
    "\uf0ae": "→",
    "\uf0af": "↓",
    "\uf0dd": "↑",
    "\uf0de": "⇒",
    "\uf0df": "↓",
    "\uf0e0": "→",
    "\uf0e1": "↑",
    "\uf0e2": "↓",
    "\uf0e8": "→",
    "\uf0e9": "↑",
    "\uf0ea": "↓",
    # Bullets & checkmarks (Symbol & Wingdings)
    "\uf071": "•",
    "\uf075": "•",
    "\uf076": "•",
    "\uf0a7": "•",
    "\uf0b7": "•",
    "\uf0d8": "•",
    "\uf0fc": "✓",
    # Standalone decorative PowerPoint master glyph (Wingdings 0x7A)
    "\uf07a": "",
}

_PUA_TABLE: Final = str.maketrans(PUA_SYMBOL_MAP)
_REMAINING_PUA: Final = re.compile(r"[\ue000-\uf8ff]")
_LEADING_BLANK_LINES: Final = re.compile(r"^(?:[ \t]*\n)+")

NODE_OCR: Final = """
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


def normalize_pua_text(text: str) -> str:
    """Deterministically normalize Private Use Area glyphs to standard Unicode."""
    if not text:
        return text
    had_leading_decorative = text.startswith("\uf07a")
    normalized = text.translate(_PUA_TABLE)
    normalized = _REMAINING_PUA.sub("", normalized)
    if had_leading_decorative:
        normalized = _LEADING_BLANK_LINES.sub("", normalized)
    return normalized


def alnum_count(text: str) -> int:
    return sum(char.isalnum() for char in text)


def recognize_pages(
    jobs: dict[str, tuple[Path, int]],
    scratch: Path,
    node_modules: Path,
    renderer: str = "pdftoppm",
) -> dict[str, dict[str, Any]]:
    input_jobs = []
    for key, (file, number) in jobs.items():
        image = scratch / key
        subprocess.run(
            [renderer, "-f", str(number), "-l", str(number), "-r", "145", "-png", "-singlefile", str(file), str(image)],
            capture_output=True,
            check=True,
        )
        input_jobs.append({"id": key, "path": str(image.with_suffix(".png"))})
    request, response = scratch / "ocr-request.json", scratch / "ocr-response.json"
    request.write_text(json.dumps(input_jobs, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    subprocess.run(
        ["node", "-e", NODE_OCR, str(node_modules), str(request), str(response)],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(response.read_text(encoding="utf-8"))


def filter_ocr_text(
    native: str,
    result: dict[str, Any],
    *,
    confidence_floor: int = OCR_CONFIDENCE_FLOOR,
    min_line_alnum: int = 7,
) -> str:
    """Return high-confidence OCR lines not already present in native text."""
    if result.get("confidence", 0) < confidence_floor:
        return ""
    seen = {re.sub(r"\W", "", line.casefold()) for line in native.splitlines()}
    extra = []
    for raw in normalize_pua_text(result.get("text") or "").splitlines():
        line = re.sub(r"[ \t]+", " ", raw).strip()
        if alnum_count(line) >= min_line_alnum and re.sub(r"\W", "", line.casefold()) not in seen:
            extra.append(line)
    return "\n".join(extra)
