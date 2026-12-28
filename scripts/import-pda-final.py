# /// script
# requires-python = ">=3.12"
# dependencies = ["pypdf", "pymupdf", "pydantic>=2", "typer", "pillow"]
# ///
# How to run: uv run scripts/import-pda-final.py SOURCE OUTPUT --evidence .omo/evidence/pda-import
"""Import the five PDA II final booklets, preserving authored questions as drills."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import unicodedata
from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from typing import Final

import pymupdf
import typer
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field
from pypdf import PdfReader

from lib.pdf_text import normalize_pua_text

VERSIONS: Final = ("V1", "V2", "V3", "V4", "V5")
EXPECTED_QUESTIONS: Final = 50
QUESTION: Final = re.compile(r"^\s*(\d{1,2})\.\s+")
CHOICE: Final = re.compile(r"^\s*([A-E])\.\s+")
CHECK: Final = re.compile(r"\s*✓\s*$")
OBJECTIVE: Final = re.compile(r"\b(L\d{2}-[A-Z]\d+):\s*(.*?)(?=;\s*L\d{2}-[A-Z]\d+:|\s*$)")
SECTION_HEADING: Final = re.compile(r"^Lectures? \d+(?:–\d+)?\s+—\s+.+$")
EMAIL: Final = re.compile(r"\b[\w.%+\-]+\s*@\s*[\w\-]+(?:\s*\.\s*[\w\-]+)+\b", re.IGNORECASE)
PHONE: Final = re.compile(r"(?<!\d)(?:\+?1[-. ]+)?(?:\(\d{3}\)[-. ]*|\d{3}[-. ]+)\d{3}[-. ]+\d{4}(?!\d)")
CASE_IDENTIFIER: Final = re.compile(r"(?i)(\b(?:MRN|medical record number)\s*[:#]\s*)[A-Z0-9-]{4,}")


class ImportFailure(RuntimeError):
    """A source invariant was violated; no output should be published."""

    def __init__(self, detail: str) -> None:
        self.detail = detail
        super().__init__(detail)


def require(ok: bool, detail: str) -> None:
    if not ok:
        raise ImportFailure(detail)


class Record(BaseModel):
    model_config = ConfigDict(extra="allow")


class Document(Record):
    id: str
    title: str
    file: str
    bytes: int
    sha256: str
    pages: int
    group: str
    kind: str
    relativePath: str


class Source(Record):
    documentId: str
    page: int | None
    label: str


class Objective(Record):
    id: str
    title: str
    topic: str
    evidencePages: list[dict[str, str | int]] = Field(default_factory=list)


class SourceObjective(Record):
    id: str
    title: str


class QuestionRecord(Record):
    id: str
    number: int
    stem: str
    options: list[str]
    answer: str
    rationale: str
    objectiveIds: list[str]
    sourceObjectives: list[SourceObjective] = Field(default_factory=list)
    sourceReference: str = ""
    sources: list[Source]
    figures: list[dict[str, str | int]] = Field(default_factory=list)


class Course(Record):
    documents: list[Document]
    pages: list[dict[str, str | int]]
    objectives: list[Objective]
    exams: dict[str, list[QuestionRecord]]
    drills: list[QuestionRecord]


@dataclass(frozen=True, slots=True)
class Block:
    page: int
    lines: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class DocumentSpec:
    id: str
    title: str
    file: str
    relativePath: str
    group: str
    kind: str


TOPICS: Final = {
    "L20": "Histamine and Kinins Pharmacology",
    "L21": "Chemistry of Antihistamines",
    "L22": "Eicosanoids and Adrenal Steroids",
    "L23": "Eicosanoids and Adrenal Steroids",
    "L24": "Chemistry of Prostaglandins",
    "L25": "Chemistry of Prostaglandins",
    "L26": "Sex Hormone Pharmacology",
    "L27": "Steroid Chemistry",
    "L28": "Steroid Chemistry",
}

DOCUMENT_SPECS: Final = (
    DocumentSpec("l20-histamine-kinins", "Lecture 20 - Histamine & Kinins Pharmacology",
                 "Lecture 20 - Histamine & Kinins Pharmacology.pdf",
                 "Lecture 20 - Histamine & Kinins Pharmacology.pdf", TOPICS["L20"], "slide"),
    DocumentSpec("l21-antihistamines-slides", "Lecture 21 - Chemistry of Antihistamines Slides",
                 "Lecture 21 - Chemistry of Antihistamines Slides.pdf",
                 "Lecture 21 - Chemistry of Antihistamines Slides.pdf", TOPICS["L21"], "slide"),
    DocumentSpec("l21-antihistamines-study-pack", "Lecture 21 - Chemistry of Antihistamines Study Pack",
                 "Lecture 21 - Chemistry of Antihistamines Study Pack.pdf",
                 "Lecture 21 - Chemistry of Antihistamines Study Pack.pdf", TOPICS["L21"], "supplement"),
    DocumentSpec("l22-23-eicosanoids-adrenal-simplified-study-guide",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Simplified Study Guide",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Simplified Study Guide.pdf",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Simplified Study Guide.pdf",
                 TOPICS["L22"], "study-guide"),
    DocumentSpec("l22-23-eicosanoids-adrenal", "Lecture 22-23 - Eicosanoids & Adrenal Steroids Slides",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Slides.pdf",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Slides.pdf", TOPICS["L22"], "slide"),
    DocumentSpec("l22-23-eicosanoids-adrenal-study-deck",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Study Deck",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Study Deck.pdf",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Study Deck.pdf", TOPICS["L22"], "supplement"),
    DocumentSpec("l22-23-eicosanoids-adrenal-study-guide",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Study Guide",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Study Guide.pdf",
                 "Lecture 22-23 - Eicosanoids & Adrenal Steroids Study Guide.pdf", TOPICS["L22"], "study-guide"),
    DocumentSpec("l24-25-prostaglandins-slides", "Lecture 24-25 - Chemistry of Prostaglandins Slides",
                 "Lecture 24-25 - Chemistry of Prostaglandins Slides.pdf",
                 "Lecture 24-25 - Chemistry of Prostaglandins Slides.pdf", TOPICS["L24"], "slide"),
    DocumentSpec("l24-25-prostaglandins-study-pack", "Lecture 24-25 - Chemistry of Prostaglandins Study Pack",
                 "Lecture 24-25 - Chemistry of Prostaglandins Study Pack.pdf",
                 "Lecture 24-25 - Chemistry of Prostaglandins Study Pack.pdf", TOPICS["L24"], "supplement"),
    DocumentSpec("l26-sex-hormones", "Lecture 26 - Sex Hormones Slides",
                 "Lecture 26 - Sex Hormones Slides.pdf", "Lecture 26 - Sex Hormones Slides.pdf",
                 TOPICS["L26"], "slide"),
    DocumentSpec("l26-sex-hormones-study-deck", "Lecture 26 - Sex Hormones Study Deck",
                 "Lecture 26 - Sex Hormones Study Deck.pdf", "Lecture 26 - Sex Hormones Study Deck.pdf",
                 TOPICS["L26"], "supplement"),
    DocumentSpec("l26-sex-hormones-study-guide", "Lecture 26 - Sex Hormones Study Guide",
                 "Lecture 26 - Sex Hormones Study Guide.pdf", "Lecture 26 - Sex Hormones Study Guide.pdf",
                 TOPICS["L26"], "study-guide"),
    DocumentSpec("l27-adrenal-steroids-slides", "Lecture 27 - Chemistry of Adrenal Steroids Slides",
                 "Lecture 27 - Chemistry of Adrenal Steroids Slides.pdf",
                 "Lecture 27 - Chemistry of Adrenal Steroids Slides.pdf", TOPICS["L27"], "slide"),
    DocumentSpec("l27-28-steroids-study-pack", "Lecture 27-28 - Adrenal Steroids Study Pack",
                 "Lecture 27-28 - Adrenal Steroids Study Pack.pdf",
                 "Lecture 27-28 - Adrenal Steroids Study Pack.pdf", TOPICS["L27"], "supplement"),
    DocumentSpec("l28-sex-hormone-chemistry", "Lecture 28 - Chemistry of Sex Hormones",
                 "Lecture 28 - Chemistry of Sex Hormones.pdf",
                 "Lecture 28 - Chemistry of Sex Hormones.pdf", TOPICS["L28"], "slide"),
) + tuple(
    DocumentSpec(
        f"practice-{version.lower()}" + ("-key" if key else ""),
        f"PDA II Practice Final Exam {version}" + (" KEY" if key else ""),
        f"PDA II Practice Final Exam {version}" + (" KEY" if key else "") + ".pdf",
        f"Practice Exams/PDA II Practice Final Exam {version}" + (" KEY" if key else "") + ".pdf",
        "Practice exams",
        "exam-key" if key else "exam",
    )
    for key in (True, False)
    for version in VERSIONS
)

REFERENCE_DOCUMENTS: Final = {
    "L20": {"Slides": "l20-histamine-kinins"},
    "L21": {"Slides": "l21-antihistamines-slides", "Study Pack": "l21-antihistamines-study-pack"},
    "L22": {
        "Slides": "l22-23-eicosanoids-adrenal",
        "Study Deck": "l22-23-eicosanoids-adrenal-study-deck",
        "Study Guide": "l22-23-eicosanoids-adrenal-study-guide",
        "Simplified Study Guide": "l22-23-eicosanoids-adrenal-simplified-study-guide",
    },
    "L23": {
        "Slides": "l22-23-eicosanoids-adrenal",
        "Study Deck": "l22-23-eicosanoids-adrenal-study-deck",
        "Study Guide": "l22-23-eicosanoids-adrenal-study-guide",
        "Simplified Study Guide": "l22-23-eicosanoids-adrenal-simplified-study-guide",
    },
    "L24": {
        "Slides": "l24-25-prostaglandins-slides",
        "Study Pack": "l24-25-prostaglandins-study-pack",
    },
    "L25": {
        "Slides": "l24-25-prostaglandins-slides",
        "Study Pack": "l24-25-prostaglandins-study-pack",
    },
    "L26": {
        "Slides": "l26-sex-hormones",
        "Study Deck": "l26-sex-hormones-study-deck",
        "Study Guide": "l26-sex-hormones-study-guide",
    },
    "L27": {"Slides": "l27-adrenal-steroids-slides", "Study Pack": "l27-28-steroids-study-pack"},
    "L28": {"Slides": "l28-sex-hormone-chemistry", "Study Pack": "l27-28-steroids-study-pack"},
}

# Source objectives are more granular than the existing site catalog. This
# explicit translation keeps imported question tags stable across every run.
OBJECTIVE_MAP: Final = {
    "L20-H1": ("L20-LO1",),
    "L20-H2": ("L20-LO1",),
    "L20-H3": ("L20-LO2",),
    "L20-H4": ("L20-LO3",),
    "L20-H5": ("L20-LO3",),
    "L20-K1": ("L20-LO4",),
    "L20-K2": ("L20-LO4",),
    "L20-K3": ("L20-LO4",),
    "L20-K4": ("L20-LO4",),
    "L21-R1": ("L21-LO1",),
    "L21-R2": ("L21-LO1",),
    "L21-R3": ("L21-LO2",),
    "L21-R4": ("L21-LO2",),
    "L21-R5": ("L21-LO3",),
    "L21-R6": ("L21-LO4",),
    "L22-E1": ("L22-LO1",),
    "L22-E2": ("L22-LO1",),
    "L22-E3": ("L22-LO2",),
    "L22-E4": ("L22-LO3",),
    "L23-A1": ("L23-LO1",),
    "L23-A2": ("L23-LO1",),
    "L23-A3": ("L23-LO1",),
    "L23-A4": ("L23-LO2",),
    "L23-A5": ("L23-LO3",),
    "L23-A6": ("L23-LO3",),
    "L24-R1": ("L24-LO1",),
    "L24-R2": ("L24-LO1",),
    "L24-R3": ("L24-LO1",),
    "L24-R4": ("L24-LO1",),
    "L24-R5": ("L24-LO2",),
    "L24-R6": ("L25-LO1",),
    "L24-R7": ("L25-LO1",),
    "L24-R8": ("L25-LO2",),
    "L26-O1": ("L26-LO1",),
    "L26-O2": ("L26-LO2", "L26-LO3", "L26-LO4"),
    "L26-O3": ("L26-LO2", "L26-LO3", "L26-LO4"),
    "L26-O4": ("L26-LO2", "L26-LO3", "L26-LO4"),
    "L27-R1": ("L27-LO1",),
    "L27-R2": ("L27-LO2",),
    "L27-R3": ("L27-LO3",),
    "L27-R4": ("L27-LO4",),
    "L27-R5": ("L27-LO5",),
    "L28-R1": ("L28-LO1",),
    "L28-R2": ("L28-LO2",),
    "L28-R3": ("L28-LO3",),
    "L28-R4": ("L28-LO4",),
    "L28-R5": ("L28-LO5",),
}


def compact(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def sanitize(text: str) -> str:
    return normalize_pua_text(
        CASE_IDENTIFIER.sub(r"\1[omitted]", PHONE.sub("[phone omitted]", EMAIL.sub("[email omitted]", text)))
    )


def comparable(text: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))


def section_for(number: int) -> str:
    if 1 <= number <= 7:
        return "L20"
    if 8 <= number <= 13:
        return "L21"
    if 14 <= number <= 18:
        return "L22"
    if 19 <= number <= 24:
        return "L23"
    if 25 <= number <= 34:
        return "L24"
    if 35 <= number <= 40:
        return "L26"
    if 41 <= number <= 45:
        return "L27"
    if 46 <= number <= 50:
        return "L28"
    raise ImportFailure(f"Unexpected question number: {number}")


def unique(values: list[str]) -> list[str]:
    return list(dict.fromkeys(values))


def is_running_header(line: str) -> bool:
    return (
        line.startswith(("PDA II Practice Final Exam", "PHAR 7422"))
        or re.match(r"^Page \d+ of \d+$", line) is not None
        or (bool(re.search(r"Practice Final Exam V[1-5](?: KEY)?", line)) and "Page " in line)
    )


def can_close_block(lines: list[str], key: bool) -> bool:
    choices = [CHOICE.match(line)[1] for line in lines if CHOICE.match(line)]
    if "".join(choices) != "ABCDE":
        return False
    if not key:
        return True
    raw = "\n".join(lines)
    return all(marker in raw for marker in ("Answer:", "Rationale:", "Learning Objective(s):", "Study:"))


def blocks(path: Path, evidence: Path, *, key: bool) -> list[Block]:
    """Use the Health importer's sequential block guard and preserve page starts."""
    result: list[Block] = []
    lines: list[str] = []
    start_page: int | None = None
    transcript: list[str] = []
    finished = False
    reader = PdfReader(path)
    for page_number, page in enumerate(reader.pages, 1):
        text = page.extract_text()
        transcript.append(f"=== PAGE {page_number} ===\n{text}")
        for raw in text.splitlines():
            line = raw.strip()
            if not line or is_running_header(line) or SECTION_HEADING.fullmatch(line):
                continue
            if line.startswith((
                "Section", "Questions", "Instructor / Study Key:",
                "Answer Sheet", "Appendix A", "Appendix B",
            )):
                if line.startswith(("Answer Sheet", "Appendix A", "Appendix B")):
                    finished = True
                    break
                continue
            match = QUESTION.match(raw)
            expected = len(result) + (2 if start_page is not None else 1)
            if match and int(match[1]) == expected and (
                start_page is None or can_close_block(lines, key)
            ):
                if start_page is not None:
                    result.append(Block(start_page, tuple(lines)))
                start_page = page_number
                lines = [raw[match.end():]]
            elif start_page is not None:
                lines.append(raw)
        if finished:
            break
    if start_page is not None:
        result.append(Block(start_page, tuple(lines)))
    require(len(result) == EXPECTED_QUESTIONS,
            f"{path.name}: expected {EXPECTED_QUESTIONS} questions, got {len(result)}")
    require(all(can_close_block(list(block.lines), key) for block in result),
            f"{path.name}: a question block is incomplete")
    (evidence / f"{path.stem}.txt").write_text("\n".join(transcript), encoding="utf-8")
    return result


def prose(lines: tuple[str, ...] | list[str]) -> str:
    return sanitize(compact("\n".join(lines)))


def split_options(lines: tuple[str, ...] | list[str], location: str) -> tuple[list[str], list[str], list[str]]:
    starts = [index for index, line in enumerate(lines) if CHOICE.match(line)]
    letters = "".join(CHOICE.match(lines[index])[1] for index in starts)
    require(letters == "ABCDE", f"{location}: expected A-E options, found {letters}")
    raw_options = [
        prose([CHOICE.sub("", lines[first], count=1), *lines[first + 1:last]])
        for first, last in zip(starts, starts[1:] + [len(lines)], strict=True)
    ]
    marked = [letter for letter, value in zip("ABCDE", raw_options, strict=True) if "✓" in value]
    options = [CHECK.sub("", value).replace("✓", "").strip() for value in raw_options]
    return list(lines[:starts[0]]), options, marked


def source_objectives(text: str, location: str) -> list[SourceObjective]:
    compact_text = compact(text)
    result = [SourceObjective(id=match[1], title=compact(match[2]))
              for match in OBJECTIVE.finditer(compact_text)]
    require(bool(result), f"{location}: missing source objectives")
    require(all(item.id in OBJECTIVE_MAP for item in result),
            f"{location}: unmapped source objective")
    require(all(item.title for item in result), f"{location}: objective title missing")
    return result


def target_objectives(items: list[SourceObjective]) -> list[str]:
    return unique([target for item in items for target in OBJECTIVE_MAP[item.id]])


def page_spans(value: str, location: str) -> list[tuple[int, int, str]]:
    spans: list[tuple[int, int, str]] = []
    for piece in value.split(","):
        token = piece.strip()
        match = re.fullmatch(r"(\d+)(?:\s*[–-]\s*(\d+))?", token)
        require(match is not None, f"{location}: unrecognized page range {token!r}")
        first = int(match[1])
        last = int(match[2] or first)
        require(1 <= first <= last, f"{location}: invalid page range {token!r}")
        spans.append((first, last, token))
    return spans


def resolve_references(reference: str, number: int, documents: list[Document],
                       version: str, booklet_page: int, key_page: int) -> list[Source]:
    docs = {document.id: document for document in documents}
    section = section_for(number)
    result: list[Source] = []
    segments = [compact(segment) for segment in reference.split("·")]
    require(bool(segments), f"pda-{version.lower()}-q{number:02}: missing study references")
    for segment in segments:
        match = re.fullmatch(
            r"(Slides?|Study Deck|Study Pack|Study Guide|Simplified Study Guide):\s*"
            r"(slides?|pp?\.)\s*(.+)", segment, re.IGNORECASE,
        )
        require(match is not None, f"pda-{version.lower()}-q{number:02}: unrecognized reference {segment!r}")
        printed_kind = "Slides" if match[1].lower().startswith("slide") else match[1]
        document_id = REFERENCE_DOCUMENTS[section].get(printed_kind)
        require(document_id is not None,
                f"{section}: reference type {printed_kind!r} has no document mapping")
        document = docs[document_id]
        for first, last, token in page_spans(match[3], f"pda-{version.lower()}-q{number:02}"):
            require(last <= document.pages,
                    f"pda-{version.lower()}-q{number:02}: {document_id} page {last} exceeds {document.pages}")
            label = f"{document.title} · {match[2]} {token}"
            for page in range(first, last + 1):
                result.append(Source(documentId=document_id, page=page, label=label))
    slug = f"practice-{version.lower()}"
    result.extend([
        Source(documentId=slug, page=booklet_page,
               label=f"{version} original booklet · Q{number}"),
        Source(documentId=slug + "-key", page=key_page,
               label=f"{version} official answer key · Q{number}"),
    ])
    return result


def quick_answers(path: Path) -> dict[int, str]:
    reader = PdfReader(path)
    marker = False
    chunks: list[str] = []
    for page in reader.pages:
        text = page.extract_text(extraction_mode="layout")
        if "Appendix A" in text:
            marker = True
        if marker:
            chunks.append(text.split("Appendix B", 1)[0])
        if "Appendix B" in text:
            break
    require(marker, f"{path.name}: answer grid missing")
    pairs = [(int(number), answer) for number, answer in
             re.findall(r"\b(\d{1,2})\s+([A-E])\b", "\n".join(chunks))]
    answers = {number: answer for number, answer in pairs}
    require(set(answers) == set(range(1, EXPECTED_QUESTIONS + 1)),
            f"{path.name}: answer grid does not contain questions 1-{EXPECTED_QUESTIONS}")
    require(len(pairs) == EXPECTED_QUESTIONS, f"{path.name}: duplicate answer-grid entries")
    return answers


def document_for(spec: DocumentSpec, source: Path) -> Document:
    path = source / spec.relativePath
    require(path.is_file(), f"Missing source document: {spec.relativePath}")
    digest = sha256(path.read_bytes()).hexdigest()
    with pymupdf.open(path) as pdf:
        pages = len(pdf)
    return Document(
        id=spec.id, title=spec.title, file=spec.file, bytes=path.stat().st_size,
        sha256=digest, pages=pages, group=spec.group, kind=spec.kind,
        relativePath=spec.relativePath,
    )


def question_headings(path: Path, question_pages: list[int]) -> list[tuple[int, float, int]]:
    result: list[tuple[int, float, int]] = []
    with pymupdf.open(path) as pdf:
        for number, page_number in enumerate(question_pages, 1):
            page = pdf[page_number - 1]
            hits = [
                block for block in page.get_text("blocks")
                if re.match(rf"^\s*{number}\.\s+", block[4])
            ]
            require(len(hits) == 1,
                    f"{path.name}: expected one heading for question {number} on page {page_number}")
            result.append((page_number, float(hits[0][1]), number))
    return result


def render_crop(path: Path, page: int, rect: pymupdf.Rect, target: Path) -> str:
    """Render the original PDF region into a static WebP asset."""
    renderer = shutil.which("pdftoppm")
    require(renderer is not None, "pdftoppm is required to render source figures")
    scale = 2
    subprocess.run(
        [renderer, "-f", str(page), "-l", str(page), "-r", "144", "-png", "-singlefile",
         "-x", str(int(rect.x0 * scale)), "-y", str(int(rect.y0 * scale)),
         "-W", str(int(rect.width * scale)), "-H", str(int(rect.height * scale)),
         str(path), str(target.with_suffix(""))],
        check=True, capture_output=True,
    )
    with Image.open(target) as rendered, BytesIO() as buffer:
        rendered.save(buffer, format="WEBP", lossless=True, method=6)
        buffer.seek(0)
        target.with_suffix(".webp").write_bytes(buffer.getvalue())
    target.with_suffix(".png").unlink(missing_ok=True)
    return "/finals/figures/" + target.with_suffix(".webp").name


def figures_by_question(path: Path, question_pages: list[int], version: str,
                        figure_dir: Path) -> tuple[dict[int, list[dict[str, str | int]]], int]:
    headings = question_headings(path, question_pages)
    result: dict[int, list[dict[str, str | int]]] = defaultdict(list)
    total = 0
    with pymupdf.open(path) as pdf:
        for page_number, page in enumerate(pdf, 1):
            image_ids = {image[0] for image in page.get_images(full=True)}
            rectangles: list[pymupdf.Rect] = []
            for image_id in sorted(image_ids):
                for rect in page.get_image_rects(image_id):
                    if rect.width >= 80 and rect.height >= 60:
                        rectangles.append(rect)
            for rect in sorted(rectangles, key=lambda item: (item.y0, item.x0)):
                before = [
                    heading for heading in headings
                    if heading[0] < page_number
                    or (heading[0] == page_number and heading[1] <= rect.y0 + 1)
                ]
                require(bool(before), f"{path.name}: image on page {page_number} has no question")
                number = max(before, key=lambda heading: (heading[0], heading[1]))[2]
                index = len(result[number]) + 1
                identifier = f"pda-{version.lower()}-q{number:02}"
                target = figure_dir / f"{identifier}-figure-{index}.png"
                figure_dir.mkdir(parents=True, exist_ok=True)
                crop = pymupdf.Rect(
                    max(0, rect.x0 - 4), max(0, rect.y0 - 4),
                    min(page.rect.width, rect.x1 + 4), min(page.rect.height, rect.y1 + 4),
                )
                result[number].append({
                    "id": f"{identifier}-figure-{index}",
                    "alt": f"Original figure for {version} question {number}",
                    "documentId": f"practice-{version.lower()}",
                    "page": page_number,
                    "image": render_crop(path, page_number, crop, target),
                })
                total += 1
    require(total == sum(len(items) for items in result.values()), f"{path.name}: image accounting failed")
    return dict(result), total


def find_marker(raw: str, marker: str, location: str) -> int:
    position = raw.find(marker)
    require(position >= 0, f"{location}: missing {marker}")
    return position


def main(
    source: Path,
    output: Path,
    evidence: Path = Path(".omo/evidence/pda-import"),
) -> None:
    """Import only after all document, booklet, key, figure, and citation checks pass."""
    evidence.mkdir(parents=True, exist_ok=True)
    figure_dir = output.parent.parent / "public" / "finals" / "figures"
    figure_dir.mkdir(parents=True, exist_ok=True)
    original = Course.model_validate_json(output.read_text(encoding="utf-8"))
    expected_paths = {spec.relativePath for spec in DOCUMENT_SPECS}
    found_paths = {path.relative_to(source).as_posix() for path in source.rglob("*.pdf")}
    require(found_paths == expected_paths,
            "PDF inventory differs: missing=" + str(sorted(expected_paths - found_paths)) +
            " extra=" + str(sorted(found_paths - expected_paths)))
    documents = [document_for(spec, source) for spec in DOCUMENT_SPECS]
    require(len({document.id for document in documents}) == len(documents), "Duplicate document IDs")
    require(len({document.relativePath for document in documents}) == len(documents), "Duplicate document paths")
    docs = {document.id: document for document in documents}

    pages: list[dict[str, str | int]] = []
    for document in documents:
        if document.kind in {"exam", "exam-key"}:
            continue
        with pymupdf.open(source / document.relativePath) as pdf:
            for number, page in enumerate(pdf, 1):
                pages.append({"documentId": document.id, "page": number, "text": sanitize(page.get_text())})

    original_objectives = {objective.id: objective for objective in original.objectives}
    require(len(original_objectives) == 32,
            f"Expected 32 existing PDA objectives, got {len(original_objectives)}")
    mapped_targets = {target for targets in OBJECTIVE_MAP.values() for target in targets}
    require(mapped_targets == set(original_objectives),
            "Source objective map does not cover the existing 32 objectives")

    drills = {question.id: question for question in original.drills}
    active_preserved_ids = {
        question.id
        for questions in original.exams.values()
        for question in questions
        if question.id.startswith("pda2-v1-q")
    }
    drill_preserved_ids = {question_id for question_id in drills if question_id.startswith("pda2-v1-q")}
    expected_preserved_ids = {f"pda2-v1-q{number:02}" for number in range(1, 33)}
    require(active_preserved_ids | drill_preserved_ids == expected_preserved_ids,
            "The existing pda2-v1-q01..q32 set is incomplete")
    for questions in original.exams.values():
        for question in questions:
            if question.id.startswith("pda2-v1-q"):
                drills.setdefault(question.id, question)

    source_titles: dict[str, set[str]] = defaultdict(set)
    objective_evidence: dict[str, list[Source]] = defaultdict(list)
    exams: dict[str, list[QuestionRecord]] = {}
    provenance: list[dict[str, object]] = []
    figure_ids: list[str] = []
    figure_count = 0
    version_figure_counts: dict[str, int] = {}
    version_section_counts: dict[str, dict[str, int]] = {}
    for version in VERSIONS:
        slug = f"practice-{version.lower()}"
        booklet_path = source / docs[slug].relativePath
        key_path = source / docs[slug + "-key"].relativePath
        booklet = blocks(booklet_path, evidence, key=False)
        key = blocks(key_path, evidence, key=True)
        grid = quick_answers(key_path)
        figures, version_figures = figures_by_question(
            booklet_path, [block.page for block in booklet], version, figure_dir,
        )
        figure_count += version_figures
        version_figure_counts[version] = version_figures
        section_counts: dict[str, int] = defaultdict(int)
        questions: list[QuestionRecord] = []
        for number, (book, official) in enumerate(zip(booklet, key, strict=True), 1):
            identifier = f"pda-{version.lower()}-q{number:02}"
            stem_lines, book_options, marked_book = split_options(book.lines, identifier + " booklet")
            require(not marked_book, f"{identifier}: booklet contains a correct-answer mark")

            raw = "\n".join(official.lines)
            answer_match = re.search(r"(?m)^\s*Answer:\s*([A-E])\s+Rationale:\s*", raw)
            require(answer_match is not None, f"{identifier}: malformed answer/rationale header")
            answer = answer_match[1]
            learning_at = find_marker(raw, "Learning Objective(s):", identifier)
            study_at = find_marker(raw, "Study:", identifier)
            require(answer_match.end() < learning_at < study_at,
                    f"{identifier}: key sections are out of order")
            key_prefix = raw[:answer_match.start()]
            key_stem_lines, key_options, marked = split_options(
                key_prefix.splitlines(), identifier + " key",
            )
            require(marked == [answer], f"{identifier}: checkmark {marked} disagrees with Answer: {answer}")
            require(grid[number] == answer, f"{identifier}: quick grid disagrees with Answer: {answer}")
            require(comparable(prose(stem_lines)) == comparable(prose(key_stem_lines)),
                    f"{identifier}: booklet and key stems differ")
            require([comparable(item) for item in book_options] ==
                    [comparable(item) for item in key_options],
                    f"{identifier}: booklet and key options differ")

            objectives = source_objectives(raw[learning_at + len("Learning Objective(s):"):study_at], identifier)
            for item in objectives:
                source_titles[item.id].add(item.title)
            targets = target_objectives(objectives)
            require(bool(targets), f"{identifier}: no mapped site objectives")
            study_reference = compact(raw[study_at + len("Study:"):])
            require(bool(study_reference), f"{identifier}: missing Study reference")
            sources = resolve_references(
                study_reference, number, documents, version, book.page, official.page,
            )
            for target in targets:
                objective_evidence[target].extend(sources)
            rationale = compact(raw[answer_match.end():learning_at])
            require(bool(rationale), f"{identifier}: missing rationale")
            question_figures = figures.get(number, [])
            figure_ids.extend(str(figure["id"]) for figure in question_figures)
            section_counts[section_for(number)] += 1
            questions.append(QuestionRecord(
                id=identifier,
                number=number,
                stem=prose(stem_lines),
                options=book_options,
                answer=answer,
                rationale=rationale,
                objectiveIds=targets,
                sourceObjectives=objectives,
                sourceReference=study_reference,
                sources=sources,
                figures=question_figures,
            ))
            provenance.append({
                "id": identifier,
                "bookletPage": book.page,
                "keyPage": official.page,
                "bookletSha256": docs[slug].sha256,
                "keySha256": docs[slug + "-key"].sha256,
                "answer": answer,
                "stemMatched": True,
                "sourceReference": study_reference,
                "sourceObjectiveIds": [item.id for item in objectives],
                "figureCount": len(question_figures),
            })
        exams[version] = questions
        version_section_counts[version] = dict(section_counts)

    require(set(source_titles) == set(OBJECTIVE_MAP),
            "Question source references do not cover all 47 mapped objectives")
    require(all(len(titles) == 1 for titles in source_titles.values()),
            "A source objective has inconsistent titles across keys")
    require(set(objective_evidence) == set(original_objectives),
            "Not every existing site objective has imported evidence")

    objectives: list[Objective] = []
    for objective_id, existing in original_objectives.items():
        evidence_pages = [
            {"documentId": document_id, "page": page}
            for document_id, page in sorted({
                (source_item.documentId, source_item.page)
                for source_item in objective_evidence[objective_id]
                if source_item.page is not None
            })
        ]
        require(bool(evidence_pages), f"{objective_id}: no resolvable evidence pages")
        objectives.append(Objective(
            id=existing.id, title=existing.title, topic=existing.topic,
            evidencePages=evidence_pages,
        ))

    result = Course(
        documents=documents,
        pages=pages,
        objectives=objectives,
        exams=exams,
        drills=list(drills.values()),
    )
    serialized = result.model_dump_json(indent=2, exclude_unset=True) + "\n"
    temporary = output.with_name(output.name + ".tmp")
    temporary.write_text(serialized, encoding="utf-8")
    temporary.replace(output)

    report = {
        "scenario": "Official PDA II source import",
        "invocation": [
            "uv", "run", "scripts/import-pda-final.py", str(source), str(output), "--evidence", str(evidence),
        ],
        "passed": True,
        "versions": {
            version: {
                "questions": len(questions),
                "multipleChoice": len(questions),
                "fiveOptionQuestions": sum(len(question.options) == 5 for question in questions),
                "figures": version_figure_counts[version],
                "sections": version_section_counts[version],
            }
            for version, questions in exams.items()
        },
        "totals": {
            "questions": sum(len(questions) for questions in exams.values()),
            "sourceObjectives": len(source_titles),
            "siteObjectives": len(objectives),
            "studyDocuments": sum(document.kind not in {"exam", "exam-key"} for document in documents),
            "documents": len(documents),
            "indexedPages": len(pages),
            "figureCrops": figure_count,
            "figureQuestions": len(figure_ids),
            "preservedDrills": len(drills),
            "preservedPda2Questions": len(expected_preserved_ids),
        },
        "objectiveTitles": {
            objective_id: next(iter(titles)) for objective_id, titles in sorted(source_titles.items())
        },
        "provenance": provenance,
        "outputSha256": sha256(output.read_bytes()).hexdigest(),
    }
    (evidence / "validation.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(
        f"PASS: 250 source-matched questions, {figure_count} original figure crops, "
        f"{len(documents)} documents, {len(pages)} indexed pages, "
        f"{len(objectives)} objectives, {len(drills)} preserved drills."
    )


if __name__ == "__main__":
    typer.run(main)
