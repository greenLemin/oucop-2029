from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys

DEFAULT_ROOT = pathlib.Path("outputs/migrate")
DEFAULT_TIMEOUT_SECONDS = 60
DEFAULT_MIN_CONFIDENCE = 55.0
DEFAULT_WORKERS = 4
LEGACY_OCR_RE = re.compile(r"^\d+\.(?:txt|png)$")


def page_artifact_key(course: str, document_id: str, page: int) -> str:
    """Return a deterministic, filesystem-safe key for a (course, documentId, page) tuple."""
    digest = hashlib.sha256(
        f"{course}\0{document_id}\0{page}".encode("utf-8")
    ).hexdigest()[:12]
    slug = re.sub(
        r"[^A-Za-z0-9._-]+", "_", f"{course}__{document_id}__p{page}"
    ).strip("_")
    return f"{slug}__{digest}"


def warn_legacy_artifacts(root: pathlib.Path, stream=None) -> list[str]:
    """Detect legacy positional <index>.txt/.png files, warn, and ignore them."""
    if not root.exists():
        return []
    legacy = sorted(
        entry.name
        for entry in root.iterdir()
        if entry.is_file() and LEGACY_OCR_RE.match(entry.name)
    )
    if legacy:
        target = stream if stream is not None else sys.stderr
        preview = ", ".join(legacy[:5])
        suffix = f" (+{len(legacy) - 5} more)" if len(legacy) > 5 else ""
        print(
            f"[ocr] warning: found {len(legacy)} legacy positional OCR artifact(s) in {root} "
            f"({preview}{suffix}); ignoring them in favor of content-keyed artifacts.",
            file=target,
            flush=True,
        )
    return legacy


def parse_tesseract_tsv(tsv_output: str) -> tuple[str, float]:
    """Parse Tesseract TSV output into (text, mean_word_confidence)."""
    lines_by_key: dict[tuple[str, str, str, str], list[str]] = {}
    confidences: list[float] = []

    for row_index, raw_line in enumerate(tsv_output.splitlines()):
        if not raw_line:
            continue
        cols = raw_line.split("\t")
        if row_index == 0 and cols[0] == "level":
            continue
        if len(cols) < 12:
            continue
        word = cols[11].strip()
        if not word:
            continue
        try:
            conf = float(cols[10])
        except ValueError:
            continue
        if conf < 0:
            continue
        confidences.append(conf)
        line_key = (cols[1], cols[2], cols[3], cols[4])
        lines_by_key.setdefault(line_key, []).append(word)

    if not confidences:
        return "", 0.0
    text = "\n".join(" ".join(words) for words in lines_by_key.values()).strip()
    mean_confidence = sum(confidences) / len(confidences)
    return text, mean_confidence


def run_tesseract(
    image_bytes: bytes,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    page_label: str = "",
    tesseract_bin: str = "tesseract",
) -> tuple[str, float]:
    """Run Tesseract in TSV mode with a hard timeout and return (text, mean_confidence)."""
    try:
        completed = subprocess.run(
            [tesseract_bin, "stdin", "stdout", "-l", "eng", "tsv"],
            input=image_bytes,
            capture_output=True,
            check=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        label = f" for {page_label}" if page_label else ""
        raise TimeoutError(
            f"Tesseract timed out after {timeout}s{label}"
        ) from exc
    return parse_tesseract_tsv(completed.stdout.decode("utf-8", errors="replace"))


def process_page(
    page_entry: dict,
    docs: dict[tuple[str, str], str],
    root: pathlib.Path,
    *,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    min_confidence: float = DEFAULT_MIN_CONFIDENCE,
    tesseract_bin: str = "tesseract",
) -> str | None:
    import pymupdf

    course = page_entry["course"]
    document_id = page_entry["documentId"]
    page_num = int(page_entry["page"])
    key = page_artifact_key(course, document_id, page_num)
    page_label = f"{course}/{document_id}#p{page_num}"

    with pymupdf.open(docs[(course, document_id)]) as pdf:
        pic = pdf[page_num - 1].get_pixmap(dpi=160)
        image_bytes = pic.tobytes()

    if not page_entry["text"].strip():
        (root / f"{key}.png").write_bytes(image_bytes)

    result_text, mean_conf = run_tesseract(
        image_bytes,
        timeout=timeout,
        page_label=page_label,
        tesseract_bin=tesseract_bin,
    )
    txt_path = root / f"{key}.txt"
    if mean_conf >= min_confidence and len(result_text) > len(page_entry["text"]) + 12:
        txt_path.write_text(result_text, encoding="utf-8")
        return key
    if txt_path.exists():
        txt_path.unlink()
    return None


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run Tesseract OCR for low-text migration pages with content-keyed artifacts."
    )
    parser.add_argument(
        "--root",
        type=pathlib.Path,
        default=DEFAULT_ROOT,
        help="Migration staging directory containing docs.json and pages.json (default: outputs/migrate).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"Per-page Tesseract timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS}).",
    )
    parser.add_argument(
        "--min-confidence",
        type=float,
        default=DEFAULT_MIN_CONFIDENCE,
        help=f"Minimum mean Tesseract word confidence required to accept OCR text (default: {DEFAULT_MIN_CONFIDENCE}).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=DEFAULT_WORKERS,
        help=f"Number of parallel OCR workers (default: {DEFAULT_WORKERS}).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.timeout <= 0:
        raise ValueError("--timeout must be greater than 0")
    if not (0 <= args.min_confidence <= 100):
        raise ValueError("--min-confidence must be between 0 and 100")
    if args.workers < 1:
        raise ValueError("--workers must be at least 1")

    root = args.root
    warn_legacy_artifacts(root)

    with (root / "docs.json").open(encoding="utf-8") as handle:
        docs_list = json.load(handle)
    docs = {(d["course"], d["id"]): d["source"] for d in docs_list}

    with (root / "pages.json").open(encoding="utf-8") as handle:
        pages = json.load(handle)

    candidates = [p for p in pages if len(p["text"].strip()) < 65]
    os.environ["OMP_THREAD_LIMIT"] = "1"
    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        list(
            pool.map(
                lambda p: process_page(
                    p,
                    docs,
                    root,
                    timeout=args.timeout,
                    min_confidence=args.min_confidence,
                ),
                candidates,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

