# /// script
# requires-python = ">=3.12"
# dependencies = ["pypdf", "pymupdf", "pydantic>=2", "typer", "pillow"]
# ///
# How to run: uv run scripts/import-health-final.py SOURCE OUTPUT --evidence .omo/evidence/health-import
"""Import the five official Health final booklets and keys, retaining authored drills."""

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

QUESTION: Final = re.compile(r"^\s*(\d{1,2})\. {2}")
CHOICE: Final = re.compile(r"^\s*([A-D])\.\s+")
EMAIL: Final = re.compile(r"\b[\w.%+\-]+\s*@\s*[\w\-]+(?:\s*\.\s*[\w\-]+)+\b", re.IGNORECASE)
PHONE: Final = re.compile(r"(?<!\d)(?:\+?1[-. ]+)?(?:\(\d{3}\)[-. ]*|\d{3}[-. ]+)\d{3}[-. ]+\d{4}(?!\d)")
CASE_IDENTIFIER: Final = re.compile(r"(?i)(\b(?:MRN|medical record number)\s*[:#]\s*)[A-Z0-9-]{4,}")
TOPICS: Final = ["Mental Health Literacy", "Pediatrics", "Older Adults", "Non-Narcotic Analgesics",
                 "Narcotic Analgesics", "Medicinal Chemistry of Analgesics", "Therapeutics of Pain Management"]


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


class QuestionRecord(Record):
    id: str
    number: int
    stem: str
    options: list[str]
    rationale: str
    objectiveIds: list[str]
    sources: list[Source]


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


def compact(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def sanitize(text: str) -> str:
    return CASE_IDENTIFIER.sub(r"\1[omitted]", PHONE.sub("[phone omitted]", EMAIL.sub("[email omitted]", text)))


def comparable(text: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))


def blocks(path: Path, evidence: Path) -> list[Block]:
    """Use two spaces after the number to distinguish question headings from worked steps."""
    result: list[Block] = []
    lines: list[str] = []
    start = 0
    transcript: list[str] = []
    reader = PdfReader(path)
    for page_number, page in enumerate(reader.pages, 1):
        text = page.extract_text(extraction_mode="layout")
        transcript.append(f"=== PAGE {page_number} ===\n{text}")
        for raw in text.splitlines():
            line = raw.strip()
            if line.startswith(("PHAR 7813", "Health Module Practice Final", "Section I:", "Section II:",
                                "Answer Key & Study Guide", "Do NOT round intermediate steps")):
                continue
            match = QUESTION.match(raw)
            if match:
                if start:
                    result.append(Block(start, tuple(lines)))
                require(int(match[1]) == len(result) + 1, f"{path.name}: unexpected heading {match[1]}")
                start, lines = page_number, [raw[match.end():]]
            elif start:
                lines.append(raw)
    if start:
        result.append(Block(start, tuple(lines)))
    require(len(result) == 65, f"{path.name}: expected 65 questions, got {len(result)}")
    (evidence / f"{path.stem}.txt").write_text("\n".join(transcript), encoding="utf-8")
    return result


def prose(lines: tuple[str, ...] | list[str]) -> str:
    return sanitize(compact("\n".join(lines)))


def split_options(lines: tuple[str, ...], location: str) -> tuple[list[str], list[str]]:
    starts = [i for i, line in enumerate(lines) if CHOICE.match(line)]
    require("".join(CHOICE.match(lines[i])[1] for i in starts) == "ABCD", f"{location}: expected A-D options")
    values = [prose([CHOICE.sub("", lines[a]), *lines[a+1:b]]) for a, b in zip(starts, starts[1:] + [len(lines)], strict=True)]
    return list(lines[:starts[0]]), values


def document_for(path: Path, root: Path, existing: dict[str, Document]) -> Document:
    """Retain existing IDs and metadata; reject changed source files."""
    digest = sha256(path.read_bytes()).hexdigest()
    if path.name in existing:
        doc = existing[path.name]
        require(doc.sha256 == digest, f"Source changed: {path.name}")
        return doc
    exam = re.fullmatch(r"Health Module Practice Final Exam (V[1-5])( KEY)?\.pdf", path.name)
    if exam:
        identifier = f"practice-{exam[1].lower()}" + ("-key" if exam[2] else "")
        group, kind = "Practice exams", "exam-key" if exam[2] else "exam"
    else:
        lecture = re.match(r"Lecture (\d+)", path.name)
        identifier = f"l{lecture[1]}-slides" if lecture else "calc-" + re.sub(r"[^a-z0-9]+", "-", path.stem.lower()).strip("-")
        group = TOPICS[int(lecture[1])-1] if lecture else "Cumulative calculations"
        kind = "slide" if "Slides" in path.stem else "reference"
    with pymupdf.open(path) as pdf:
        count = len(pdf)
    return Document(id=identifier, title=path.stem, file=path.name, bytes=path.stat().st_size,
                    sha256=digest, pages=count, group=group, kind=kind, relativePath=path.relative_to(root).as_posix())


def cited_sources(reference: str, documents: list[Document]) -> list[Source]:
    """Preserve exact key reference wording; resolve unambiguous printed locations."""
    result: list[Source] = []
    for segment in reference.split(" | "):
        matches = [doc for doc in documents if doc.file in segment]
        if matches:
            doc = matches[0]
            tail = segment.split(doc.file, 1)[1]
            for match in re.finditer(r"\b(?:Slides?|Pages?|pp?\.)\s*([\d, /–-]+)", tail):
                for value in re.findall(r"\d+(?:\s*[-–]\s*\d+)?", match[1]):
                    ends = re.split(r"\s*[-–]\s*", value)
                    for page in range(int(ends[0]), int(ends[-1]) + 1):
                        require(1 <= page <= doc.pages, f"Invalid citation: {segment}")
                        result.append(Source(documentId=doc.id, page=page, label=segment))
        else:
            # Calculation key aliases differ from filenames; retain their exact locator in the label.
            aliases = [("Intro to Lab Monitoring", "intro-to-lab-monitoring"),
                       ("Acid and Base Disorders", "acid-base-disorders"),
                       ("Fluid & Electrolyte Disorders", "fluid-electrolytes-disorders"),
                       ("Parenteral Nutrition", "parenteral-nutrition")]
            for alias, prefix in aliases:
                if alias in segment:
                    for doc in documents:
                        if doc.id.startswith("calc-" + prefix) and ("Handout" in segment or "handout" not in doc.id):
                            result.append(Source(documentId=doc.id, page=None, label=segment))
    require(bool(result), f"No study document mapping: {reference}")
    return result


def render_crop(path: Path, page: int, rect: pymupdf.Rect, target: Path) -> str:
    """Render the original PDF region into a static WebP asset."""
    renderer = shutil.which("pdftoppm")
    require(renderer is not None, "pdftoppm is required to render source figures")
    scale = 2
    subprocess.run([renderer, "-f", str(page), "-l", str(page), "-r", "144", "-png", "-singlefile",
                    "-x", str(int(rect.x0*scale)), "-y", str(int(rect.y0*scale)),
                    "-W", str(int(rect.width*scale)), "-H", str(int(rect.height*scale)),
                    str(path), str(target.with_suffix(""))], check=True, capture_output=True)
    with Image.open(target) as rendered, BytesIO() as buffer:
        rendered.save(buffer, format="WEBP", lossless=True, method=6)
        buffer.seek(0)
        target.with_suffix(".webp").write_bytes(buffer.getvalue())
    target.with_suffix(".png").unlink(missing_ok=True)
    return "/finals/figures/" + target.with_suffix(".webp").name


def official_objective_titles(source: Path, docs: dict[str, Document]) -> dict[str, str]:
    """Read the numbered objectives from the supplied lecture and calculation scope pages."""
    titles: dict[str, str] = {}
    for lecture, count in enumerate([6, 6, 6, 5, 5, 8, 9], 1):
        doc = docs[f"l{lecture}-slides"]
        page_number = 3 if lecture == 2 else 2
        with pymupdf.open(source / doc.relativePath) as pdf:
            text = pdf[page_number-1].get_text()
        if lecture == 5:
            values = [compact(value) for value in re.split(r"[•\u2022]", text)[1:]]
        else:
            text = re.sub(r"CONCLUSION.*", "", text, flags=re.DOTALL)
            first = re.search(r"(?m)^1[.)]?\s", text)
            require(first is not None, f"Lecture {lecture}: objective 1 missing")
            pieces = re.split(r"(?m)^([1-9])[.)]?\s+", text[first.start():].strip())
            values = [compact(re.sub(r"\s+\d+\s*$", "", item)) for item in pieces[2::2]]
        require(len(values) == count, f"Lecture {lecture}: expected {count} objective titles, got {len(values)}")
        titles.update({f"LEC{lecture}-LO{i}": title for i, title in enumerate(values, 1)})
    with pymupdf.open(source / docs["exam3-calculations"].relativePath) as pdf:
        text = pdf[0].get_text()
    pieces = re.split(r"(?m)^([1-4])\.\s+", text)
    require(len(pieces[2::2]) == 4, "Calculation objective titles missing")
    titles.update({f"CALC-LO{i}": compact(title) for i, title in enumerate(pieces[2::2], 1)})
    return titles


def figure_for(path: Path, page_number: int, number: int, identifier: str,
               figure_dir: Path) -> dict[str, str | int] | None:
    """Find the figure/table between the question paragraph and its first answer/workspace."""
    with pymupdf.open(path) as pdf:
        page = pdf[page_number-1]
        text_blocks = sorted(page.get_text("blocks"), key=lambda block: (block[1], block[0]))
        headings = [b for b in text_blocks if re.match(rf"^{number}\.\s", b[4])]
        require(len(headings) == 1, f"{identifier}: missing visual heading")
        heading = headings[0]
        following = [b for b in text_blocks if b[1] > heading[1] and
                     (re.match(r"^A\.\s", b[4]) or b[4].startswith("Show work here"))]
        require(bool(following), f"{identifier}: missing visual answer boundary")
        end = min(b[1] for b in following)
        start = heading[3] + 2
        # The ordinary question-to-choice gap is < 15pt; diagrams/tables occupy substantial space.
        if end - start < 35:
            return None
        rect = pymupdf.Rect(43, start, 570, end-3)
        content = page.get_textbox(rect).strip()
        drawings = [d for d in page.get_drawings() if rect.contains(d["rect"]) and d["rect"].height > 5]
        if not content and not drawings:
            return None
        figure_dir.mkdir(parents=True, exist_ok=True)
        image = render_crop(path, page_number, rect, figure_dir / f"{identifier}.png")
    return {"id": f"{identifier}-figure", "alt": f"Original question {number} diagram or data table",
            "documentId": f"practice-{identifier.split('-')[1]}", "page": page_number, "image": image}


def main(source: Path, output: Path, evidence: Path = Path(".omo/evidence/health-import")) -> None:
    """Import only after every booklet/key pair passes the source consistency checks."""
    evidence.mkdir(parents=True, exist_ok=True)
    figure_dir = output.parent.parent / "public" / "finals" / "figures"
    figure_dir.mkdir(parents=True, exist_ok=True)
    original = Course.model_validate_json(output.read_text(encoding="utf-8"))
    existing = {doc.file: doc for doc in original.documents}
    documents = [document_for(path, source, existing) for path in sorted(source.rglob("*.pdf"))]
    require(len(documents) == 34, f"Expected 34 documents, got {len(documents)}")
    docs = {doc.id: doc for doc in documents}
    objective_titles = official_objective_titles(source, docs)
    pages: list[dict[str, str | int]] = []
    for doc in documents:
        if doc.kind not in {"exam", "exam-key"}:
            with pymupdf.open(source / doc.relativePath) as pdf:
                for number, page in enumerate(pdf, 1):
                    pages.append({"documentId": doc.id, "page": number, "text": sanitize(page.get_text())})
    drills = {q.id: q for q in original.drills}
    for questions in original.exams.values():
        for question in questions:
            if not question.id.startswith("health-v"):
                drills.setdefault(question.id, question)
    require(len(drills) == 75, f"Expected 75 preserved authored drills, got {len(drills)}")
    exams: dict[str, list[QuestionRecord]] = {}
    objective_evidence: dict[str, list[Source]] = defaultdict(list)
    provenance: list[dict[str, str | int | bool]] = []
    figure_ids: list[str] = []
    equianalgesic = render_crop(source / docs["l7-slides"].relativePath, 84,
                                pymupdf.Rect(0, 0, 960, 540), figure_dir / "health-equianalgesic.png")
    for version in ("V1", "V2", "V3", "V4", "V5"):
        slug = f"practice-{version.lower()}"
        path = source / docs[slug].relativePath
        book, key = blocks(path, evidence), blocks(source / docs[slug+"-key"].relativePath, evidence)
        questions: list[QuestionRecord] = []
        for number, (question, official) in enumerate(zip(book, key, strict=True), 1):
            identifier = f"health-{version.lower()}-q{number:02}"
            raw = "\n".join(official.lines)
            sections = re.split(r"\s*(Correct Answer:|Rationale:|Step-by-Step Calculation \(No Intermediate Rounding\):|Learning Objective\(s\):|Study Reference:)\s*", raw)
            parts = dict(zip(sections[1::2], sections[2::2], strict=True))
            answer = compact(parts["Correct Answer:"])
            objective_ids = re.findall(r"(?:LEC\d|CALC)-LO\d+", parts["Learning Objective(s):"])
            require(bool(objective_ids), f"{identifier}: missing objectives")
            refs = cited_sources(compact(parts["Study Reference:"]), documents)
            refs.extend([Source(documentId=slug, page=question.page, label=f"{version} original booklet · Q{number}"),
                         Source(documentId=slug+"-key", page=official.page, label=f"{version} official answer key · Q{number}")])
            for objective_id in objective_ids:
                objective_evidence[objective_id].extend(refs)
            extra: dict[str, str | list | bool] = {}
            if number <= 60:
                stem_lines, options = split_options(question.lines, identifier)
                key_stem = re.split(r"^\s*(?:✓|[A-D]\.)", sections[0], maxsplit=1, flags=re.MULTILINE)[0]
                book_prose = re.split(r"\n\s*\n", "\n".join(stem_lines).strip(), maxsplit=1)[0]
                key_prose = re.split(r"\n\s*\n", key_stem.strip(), maxsplit=1)[0]
                require(comparable(book_prose) == comparable(key_prose), f"{identifier}: stem mismatch")
                match = re.fullmatch(r"([A-D]) \((.*)\)", answer)
                require(match is not None, f"{identifier}: malformed answer {answer}")
                require(comparable(match[2]) == comparable(options[ord(match[1])-65]), f"{identifier}: official answer disagrees with option")
                extra["answer"] = match[1]
                rationale = compact(parts["Rationale:"])
            else:
                stem_lines = list(question.lines[:next(i for i, line in enumerate(question.lines) if "Show work here" in line)])
                options = []
                require(comparable(prose(stem_lines)) == comparable(sections[0]), f"{identifier}: calculation stem mismatch")
                match = re.fullmatch(r"([\d,.]+)(?: (.*))?", answer)
                require(match is not None, f"{identifier}: unrecognized numeric answer {answer}")
                expected = match[1].replace(",", "")
                decimals = len(expected.split(".")[1]) if "." in expected else 0
                stem_text = prose(stem_lines)
                requested = 2 if "hundredth" in stem_text else 1 if "tenth" in stem_text else 0
                require(decimals == requested, f"{identifier}: key precision does not match question")
                extra.update(answerText=answer, fields=[{"id": "answer", "label": "Final answer", "unit": match[2] or "",
                                                       "expected": expected, "decimals": decimals, "exactPrecision": True}])
                calculation_section = raw.split("Step-by-Step Calculation (No Intermediate Rounding):", 1)[1].split("Learning Objective(s):", 1)[0]
                rationale = "Step-by-Step Calculation (No Intermediate Rounding):\n" + "\n".join(line.strip() for line in calculation_section.splitlines() if line.strip())
            figure = figure_for(path, question.page, number, identifier, figure_dir)
            # Keep prose outside the diagram/table and preserve its exact original appearance inside the crop.
            stem = prose(stem_lines)
            if figure:
                first_gap = next((i for i, line in enumerate(stem_lines) if i > 0 and not line.strip()), len(stem_lines))
                stem = prose(stem_lines[:first_gap])
                extra["figures"] = [figure]
                figure_ids.append(identifier)
            if "equianalgesic" in stem.lower():
                extra.setdefault("figures", []).append({"id": identifier+"-equianalgesic", "alt": "Course equianalgesic dosing table",
                    "documentId": "l7-slides", "page": 84, "image": equianalgesic})
            require(bool(stem and rationale), f"{identifier}: missing content")
            questions.append(QuestionRecord(id=identifier, number=number, stem=stem, options=options,
                rationale=rationale, objectiveIds=objective_ids, sources=refs, **extra))
            provenance.append({"id": identifier, "bookletPage": question.page, "keyPage": official.page,
                               "bookletSha256": docs[slug].sha256, "keySha256": docs[slug+"-key"].sha256,
                               "answer": answer, "stemMatched": True})
        exams[version] = questions
    objectives = {objective.id: objective for objective in original.objectives}
    require(set(objective_evidence) <= objective_titles.keys(), "Official key references an unknown objective")
    for identifier, refs in objective_evidence.items():
        if identifier in objective_titles:
            topic = TOPICS[int(identifier[3])-1] if identifier.startswith("LEC") else "Cumulative calculations"
            objectives[identifier] = Objective(id=identifier, title=objective_titles[identifier],
                topic=topic, evidencePages=[{"documentId": doc_id, "page": page} for doc_id, page in sorted(
                    {(ref.documentId, ref.page) for ref in refs if ref.page is not None})])
    result = Course(documents=documents, pages=pages, objectives=list(objectives.values()), exams=exams, drills=list(drills.values()))
    output.write_text(result.model_dump_json(indent=2, exclude_unset=True)+"\n", encoding="utf-8")
    report = {"scenario": "Official Health source import", "invocation": ["uv", "run", "scripts/import-health-final.py", str(source), str(output), "--evidence", str(evidence)],
              "passed": True, "versions": {v: {"questions": len(q), "multipleChoice": 60, "numeric": 5} for v, q in exams.items()},
              "documents": len(documents), "pages": len(pages), "preservedDrills": len(drills), "objectives": len(objectives),
              "figureQuestionIds": figure_ids, "provenance": provenance, "outputSha256": sha256(output.read_bytes()).hexdigest()}
    (evidence / "validation.json").write_text(json.dumps(report, indent=2)+"\n", encoding="utf-8")
    print(f"PASS: 325 source-matched questions, 25 exact numeric answers, {len(figure_ids)} diagram/table crops, 34 documents, 75 preserved drills.")


if __name__ == "__main__":
    typer.run(main)

