# /// script
# requires-python = ">=3.12"
# dependencies = ["pypdf>=6"]
# ///
# How to run:
# uv run scripts/import-public-health-final.py SOURCE data/public-health-policy.json \
#   --report ../public-health-import-report.json
"""Import the five Public Health practice exams and paired answer keys.

The importer verifies each booklet/key pair before replacing the course bank. It
retains the authored drill questions while remapping their objective IDs to the
official lecture objectives used by the source keys.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import re
import tempfile
from typing import Any, Final
import unicodedata

from pypdf import PdfReader

from lib.pdf_text import (
    OCR_MIN_ALNUM_CHARS,
    alnum_count,
    filter_ocr_text,
    normalize_pua_text,
    recognize_pages,
)


QUESTION: Final = re.compile(r"^\s*(\d{1,2})\.\s{2,}")
CHOICE: Final = re.compile(r"^\s*([A-E])\.\s{2,}")
OBJECTIVE_ID: Final = re.compile(r"\bL[1-5]-LO\d+\b")
END_MATTER: Final = re.compile(r"\s+(?:Quick-Grade Answer Key|Learning Objective Study Map)\b")

LECTURE_TOPICS: Final = {
    "Lecture 1 - Govt Involvement in Healthcare & Insurance Concepts": "Government and Insurance Concepts",
    "Lecture 2 - Medicare & Medicaid": "Medicare and Medicaid",
    "Lecture 3 - Counter-Detailing & OK Medicaid": "Counter-Detailing and Oklahoma Medicaid",
    "Lecture 4 - Hospitals": "Hospitals",
    "Lecture 5 - Managed Care": "Managed Care",
}

DOCUMENT_IDS: Final = {
    "Lecture 1 - Govt Involvement in Healthcare & Insurance Concepts.pdf": "l1-government-insurance",
    "Lecture 2 - Medicare & Medicaid.pdf": "l2-medicare-medicaid",
    "Lecture 3 - Counter-Detailing & OK Medicaid.pdf": "l3-counter-detailing",
    "Lecture 4 - Hospitals.pdf": "l4-hospitals",
    "Lecture 5 - Managed Care.pdf": "l5-managed-care",
    "Public Health Final Exam (Exam 4) Notes.pdf": "public-health-final-notes",
}

# The incomplete prototype grouped several official objectives into one item.
# These explicit remaps retain every authored drill while aligning it with the
# Learning Objective IDs used by all 250 keyed questions.
DRILL_OBJECTIVE_REMAP: Final = {
    "php-drill-l1-lo4-01": ["L1-LO6"],
    "php-drill-l1-lo5-01": ["L1-LO4"],
    "php-drill-l1-lo6-01": ["L1-LO7", "L1-LO8"],
    "php-drill-l1-lo4-02": ["L1-LO5"],
    "php-drill-l1-lo5-02": ["L1-LO4"],
    "php-drill-l1-lo6-02": ["L1-LO7", "L1-LO8"],
    "php-drill-l2-lo3-01": ["L2-LO5"],
    "php-drill-l2-lo4-01": ["L2-LO4"],
    "php-drill-l2-lo3-02": ["L2-LO5"],
    "php-drill-l2-lo4-02": ["L2-LO4"],
    "php-drill-l3-lo1-01": ["L3-LO3"],
    "php-drill-l3-lo3-01": ["L3-LO4"],
    "php-drill-l3-lo4-01": ["L3-LO4"],
    "php-drill-l3-lo3-02": ["L3-LO4"],
}


class ImportFailure(RuntimeError):
    """A source invariant was violated, so no course data is written."""


def require(condition: bool, detail: str) -> None:
    if not condition:
        raise ImportFailure(detail)


@dataclass(frozen=True, slots=True)
class Block:
    page: int
    lines: tuple[str, ...]


def compact(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()


def comparable(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value)
    normalized = normalized.replace("\u2019", "'").replace("\u2018", "'")
    normalized = normalized.replace("\u201c", '"').replace("\u201d", '"')
    return re.sub(r"\s+", "", normalized)


def clean_objective_title(value: str) -> str:
    return compact(value).replace("tax- exempt", "tax-exempt")


def page_text(path: Path) -> list[str]:
    with path.open("rb") as handle:
        reader = PdfReader(handle)
        return [
            normalize_pua_text(page.extract_text(extraction_mode="layout") or "")
            for page in reader.pages
        ]


def clean_lines(text: str) -> list[str]:
    lines: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("Covers Lectures 1-5 Learning Objectives"):
            continue
        if line.startswith("OU College of Pharmacy | Public Health & Policy"):
            continue
        if re.match(r"^Public Health Practice Final Exam V[1-5](?: KEY)?$", line):
            continue
        if line == "UNIVERSITY OF OKLAHOMA COLLEGE OF PHARMACY • PUBLIC HEALTH & POLICY":
            continue
        lines.append(raw)
    return lines


def blocks(path: Path, expected_source: str) -> list[Block]:
    pages = page_text(path)
    result: list[Block] = []
    start_page = 0
    lines: list[str] = []
    for page_number, text in enumerate(pages, 1):
        for raw in clean_lines(text):
            match = QUESTION.match(raw)
            if match:
                if start_page:
                    result.append(Block(start_page, tuple(lines)))
                number = int(match[1])
                require(number == len(result) + 1, f"{path.name}: unexpected question {number}")
                start_page = page_number
                lines = [raw[match.end():]]
            elif start_page:
                lines.append(raw)
    if start_page:
        result.append(Block(start_page, tuple(lines)))
    require(len(result) == 50, f"{expected_source}: expected 50 questions, got {len(result)}")
    return result


def option_parts(lines: tuple[str, ...] | list[str], location: str, key: bool) -> tuple[str, list[str], str | None]:
    starts = [index for index, line in enumerate(lines) if CHOICE.match(line)]
    letters = "".join(CHOICE.match(lines[index])[1] for index in starts)
    require(letters == "ABCDE", f"{location}: expected A-E choices, got {letters or 'none'}")
    values: list[str] = []
    marked: str | None = None
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(lines)
        part = CHOICE.sub("", lines[start])
        part = "\n".join([part, *lines[start + 1:end]])
        part = re.split(
            r"\n\s*(?:Correct Answer:|Rationale:|Learning Objective\(s\):|Study Reference:)",
            part,
            maxsplit=1,
        )[0]
        if key:
            for raw in lines[start:end]:
                if "✓" in raw and marked is None:
                    marked = CHOICE.match(lines[start])[1]
            part = re.sub(r"\s*✓\s*Correct\s*", " ", part)
        values.append(compact(part))
    stem = compact("\n".join(lines[:starts[0]]))
    return stem, values, marked


def captured(value: str, label: str, next_label: str | None = None) -> str:
    pattern = rf"{re.escape(label)}\s*(.*)"
    if next_label:
        pattern += rf"(?=\s*{re.escape(next_label)})"
    match = re.search(pattern, value, flags=re.S)
    require(match is not None, f"Missing {label.rstrip(':')}")
    return compact(match[1])


def parse_key(block: Block, location: str) -> dict[str, Any]:
    raw = "\n".join(block.lines)
    stem, options, marked = option_parts(block.lines, location, True)
    answer = captured(raw, "Correct Answer:", "Rationale:")
    require(re.fullmatch(r"[A-E]", answer) is not None, f"{location}: malformed answer {answer}")
    require(marked == answer, f"{location}: marked answer {marked} disagrees with Correct Answer {answer}")
    rationale = captured(raw, "Rationale:", "Learning Objective(s):")
    objective_text = captured(raw, "Learning Objective(s):", "Study Reference:")
    reference = captured(raw, "Study Reference:")
    reference = END_MATTER.split(reference, maxsplit=1)[0].strip()
    objective_ids = OBJECTIVE_ID.findall(objective_text)
    require(bool(objective_ids), f"{location}: missing objective ID")
    require(len(set(objective_ids)) == len(objective_ids), f"{location}: duplicate objective ID")
    require(bool(rationale), f"{location}: empty rationale")
    require(bool(reference), f"{location}: empty study reference")
    return {
        "stem": stem,
        "options": options,
        "answer": answer,
        "rationale": rationale,
        "objectiveText": objective_text,
        "objectiveIds": objective_ids,
        "reference": reference,
    }


def parse_numbers(value: str) -> list[int]:
    result: list[int] = []
    for token in re.findall(r"\d+(?:\s*[-\u2013\u2014]\s*\d+)?", value):
        ends = [int(item) for item in re.split(r"\s*[-\u2013\u2014]\s*", token)]
        if len(ends) == 1:
            result.append(ends[0])
        else:
            require(ends[0] <= ends[-1], f"Descending page range {token}")
            result.extend(range(ends[0], ends[-1] + 1))
    return result


def location_pages(reference: str, marker: str) -> list[int]:
    if marker == "slides":
        pattern = re.compile(
            r"\bSlides?\s+(\d+(?:\s*[-\u2013\u2014]\s*\d+)?"
            r"(?:\s*,\s*\d+(?:\s*[-\u2013\u2014]\s*\d+)?)*)"
        )
    else:
        pattern = re.compile(
            r"Exam 4 Notes:\s*(?:pp?\.?\s*)?(\d+(?:\s*[-\u2013\u2014]\s*\d+)?"
            r"(?:\s*,\s*\d+(?:\s*[-\u2013\u2014]\s*\d+)?)*)"
        )
    match = pattern.search(reference)
    return parse_numbers(match[1]) if match else []


def document_record(path: Path, source: Path) -> dict[str, Any]:
    name = path.name
    if name in DOCUMENT_IDS:
        identifier = DOCUMENT_IDS[name]
    else:
        match = re.fullmatch(r"Public Health Practice Final Exam (V[1-5])( KEY)?\.pdf", name)
        require(match is not None, f"Unexpected source PDF: {name}")
        identifier = f"practice-{match[1].lower()}" + ("-key" if match[2] else "")
    if path.stem in LECTURE_TOPICS:
        group, kind = LECTURE_TOPICS[path.stem], "slide"
    elif name.startswith("Public Health Final Exam"):
        group, kind = "Final exam notes", "study-guide"
    else:
        group, kind = "Practice exams", "exam-key" if identifier.endswith("-key") else "exam"
    content = path.read_bytes()
    reader_pages = len(page_text(path))
    return {
        "id": identifier,
        "title": path.stem,
        "file": name,
        "bytes": path.stat().st_size,
        "sha256": sha256(content).hexdigest(),
        "pages": reader_pages,
        "group": group,
        "kind": kind,
        "relativePath": path.relative_to(source).as_posix(),
    }


def study_sources(
    reference: str,
    documents: list[dict[str, Any]],
    version: str,
    number: int,
) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for document in documents:
        title = document["title"]
        if title in LECTURE_TOPICS:
            if title not in reference:
                continue
            pages = location_pages(reference, "slides")
            require(bool(pages), f"{version} Q{number}: no slide pages for {title}")
            for page in pages:
                require(1 <= page <= document["pages"],
                        f"{version} Q{number}: {title} slide {page} exceeds {document['pages']} pages")
                result.append({
                    "documentId": document["id"],
                    "page": page,
                    "label": f"{title} · slide {page} · {version} key Q{number}",
                })
        elif document["id"] == "public-health-final-notes" and "Exam 4 Notes" in reference:
            pages = location_pages(reference, "notes")
            for page in pages:
                require(1 <= page <= document["pages"],
                        f"{version} Q{number}: notes page {page} exceeds {document['pages']} pages")
                result.append({
                    "documentId": document["id"],
                    "page": page,
                    "label": f"{title} · p. {page} · {version} key Q{number}",
                })
    require(bool(result), f"{version} Q{number}: no teaching-document source resolved from {reference}")
    return result


def add_unique_source(sources: list[dict[str, Any]], source: dict[str, Any]) -> None:
    if not any(
        item["documentId"] == source["documentId"] and item["page"] == source["page"]
        for item in sources
    ):
        sources.append(source)


def official_objective_titles(keys: dict[str, list[dict[str, Any]]]) -> dict[str, str]:
    titles: dict[str, str] = {}
    for version, questions in keys.items():
        for number, key in enumerate(questions, 1):
            text = key["objectiveText"]
            for match in re.finditer(r"(L[1-5]-LO\d+):\s*(.*)", text):
                identifier = match[1]
                title = clean_objective_title(match[2])
                require(bool(title), f"{version} Q{number}: objective {identifier} has no title")
                previous = titles.setdefault(identifier, title)
                require(previous == title, f"{identifier}: objective title changed between keys")
    require(len(titles) == 31, f"Expected 31 official objectives, got {len(titles)}")
    return titles


def objective_sort_key(identifier: str) -> tuple[int, int]:
    match = re.fullmatch(r"L([1-5])-LO(\d+)", identifier)
    require(match is not None, f"Malformed objective ID {identifier}")
    return int(match[1]), int(match[2])


def validate_course(data: dict[str, Any]) -> None:
    document_ids = {item["id"] for item in data["documents"]}
    objective_ids = {item["id"] for item in data["objectives"]}
    require(len(document_ids) == len(data["documents"]), "Duplicate document IDs")
    require(len(objective_ids) == len(data["objectives"]), "Duplicate objective IDs")
    questions = [question for exam in data["exams"].values() for question in exam] + data["drills"]
    require(len({item["id"] for item in questions}) == len(questions), "Duplicate question IDs")
    for version, exam in data["exams"].items():
        require(exam and [item["number"] for item in exam] == list(range(1, 51)),
                f"Invalid numbering in {version}")
    for question in questions:
        require(bool(question["stem"].strip()) and len(question["options"]) in {4, 5},
                f"{question['id']}: invalid question/options")
        require(question["answer"] in "ABCDE"[:len(question["options"])],
                f"{question['id']}: invalid answer")
        require(bool(question["rationale"].strip()), f"{question['id']}: missing rationale")
        require(bool(question["objectiveIds"])
                and set(question["objectiveIds"]) <= objective_ids,
                f"{question['id']}: invalid objective")
        require(bool(question["sources"]), f"{question['id']}: missing source")
        for source in question["sources"]:
            require(source["documentId"] in document_ids, f"{question['id']}: unknown source")
            document = next(item for item in data["documents"] if item["id"] == source["documentId"])
            require(source["page"] is None or 1 <= source["page"] <= document["pages"],
                    f"{question['id']}: invalid source page")
    covered = {identifier for question in data["exams"].values() for item in question
               for identifier in item["objectiveIds"]}
    require(covered == objective_ids, f"Uncovered objectives: {sorted(objective_ids - covered)}")


def main(
    source: Path,
    output: Path,
    report_path: Path | None,
    node_modules: Path | None = None,
    renderer: str = "pdftoppm",
) -> None:
    source = source.resolve()
    output = output.resolve()
    require(source.is_dir(), f"Source folder not found: {source}")
    require(output.is_file(), f"Course output not found: {output}")
    original = json.loads(output.read_text(encoding="utf-8"))

    pdfs = sorted(source.rglob("*.pdf"))
    require(len(pdfs) == 16, f"Expected 16 PDFs, got {len(pdfs)}")
    documents = [document_record(path, source) for path in pdfs]
    docs_by_id = {item["id"]: item for item in documents}
    require(len(docs_by_id) == len(documents), "Document IDs are not unique")
    require(sum(item["kind"] == "slide" for item in documents) == 5, "Expected five lecture PDFs")
    require(sum(item["kind"] == "exam" for item in documents) == 5, "Expected five practice exams")
    require(sum(item["kind"] == "exam-key" for item in documents) == 5, "Expected five answer keys")
    notes = docs_by_id["public-health-final-notes"]
    require(notes["pages"] == 30, f"Expected 30 notes pages, got {notes['pages']}")

    pages = []
    ocr_jobs: dict[str, tuple[Path, int]] = {}
    for document in documents:
        if document["kind"] in {"exam", "exam-key"}:
            continue
        path = source / document["relativePath"]
        for page_number, text in enumerate(page_text(path), 1):
            pages.append({"documentId": document["id"], "page": page_number, "text": text})
            if alnum_count(text) < OCR_MIN_ALNUM_CHARS:
                ocr_jobs[f"{document['id']}-{page_number}"] = (path, page_number)

    ocr_results: dict[str, dict[str, Any]] = {}
    if node_modules and ocr_jobs:
        with tempfile.TemporaryDirectory(prefix="public-health-ocr-") as temporary:
            ocr_results = recognize_pages(ocr_jobs, Path(temporary), node_modules.resolve(), renderer)
    ocr_supplemented = 0
    for page in pages:
        key = f"{page['documentId']}-{page['page']}"
        if key in ocr_results:
            extra = filter_ocr_text(page["text"], ocr_results[key])
            if extra:
                page["text"] = f"{page['text']}\n\n{extra}" if page["text"].strip() else extra
                ocr_supplemented += 1

    exams: dict[str, list[dict[str, Any]]] = {}
    keys: dict[str, list[dict[str, Any]]] = {}
    matches: list[dict[str, Any]] = []
    objective_evidence: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for version in ("V1", "V2", "V3", "V4", "V5"):
        slug = f"practice-{version.lower()}"
        booklet = blocks(source / docs_by_id[slug]["relativePath"], version)
        key_blocks = blocks(source / docs_by_id[slug + "-key"]["relativePath"], f"{version} key")
        questions: list[dict[str, Any]] = []
        parsed_keys: list[dict[str, Any]] = []
        for number, (question_block, key_block) in enumerate(zip(booklet, key_blocks, strict=True), 1):
            identifier = f"php-{version.lower()}-q{number:02}"
            stem, options, _ = option_parts(question_block.lines, identifier, False)
            key = parse_key(key_block, f"{version} key Q{number}")
            require(comparable(stem) == comparable(key["stem"]), f"{identifier}: stem mismatch")
            require(len(options) == len(key["options"]), f"{identifier}: option count mismatch")
            require(all(comparable(left) == comparable(right)
                        for left, right in zip(options, key["options"], strict=True)),
                    f"{identifier}: option text mismatch")
            sources = study_sources(key["reference"], documents, version, number)
            add_unique_source(sources, {
                "documentId": slug,
                "page": question_block.page,
                "label": f"{version} original booklet · Q{number}",
            })
            add_unique_source(sources, {
                "documentId": slug + "-key",
                "page": key_block.page,
                "label": f"{version} official answer key · Q{number}",
            })
            for objective_id in key["objectiveIds"]:
                for source_item in sources:
                    if docs_by_id[source_item["documentId"]]["kind"] not in {"exam", "exam-key"}:
                        add_unique_source(objective_evidence[objective_id], source_item)
            questions.append({
                "id": identifier,
                "number": number,
                "stem": stem,
                "options": options,
                "answer": key["answer"],
                "rationale": key["rationale"],
                "objectiveIds": key["objectiveIds"],
                "sources": sources,
            })
            matches.append({
                "version": version,
                "question": number,
                "id": identifier,
                "answer": key["answer"],
                "bookletPage": question_block.page,
                "keyPage": key_block.page,
                "objectiveIds": key["objectiveIds"],
                "stemMatched": True,
                "optionsMatched": True,
                "markedAnswerMatched": True,
            })
            parsed_keys.append(key)
        exams[version] = questions
        keys[version] = parsed_keys

    titles = official_objective_titles(keys)
    objectives = []
    for identifier, title in sorted(titles.items(), key=lambda item: objective_sort_key(item[0])):
        lecture = objective_sort_key(identifier)[0]
        topic = list(LECTURE_TOPICS.values())[lecture - 1]
        evidence = sorted(
            objective_evidence[identifier],
            key=lambda item: (int(item["documentId"].split("-", 1)[0][1:])
                              if item["documentId"].startswith("l") else 99,
                              item["documentId"], item["page"] or 0),
        )
        unique_evidence = []
        for item in evidence:
            pair = {"documentId": item["documentId"], "page": item["page"]}
            if pair not in unique_evidence:
                unique_evidence.append(pair)
        objectives.append({
            "id": identifier,
            "title": title,
            "topic": topic,
            "evidencePages": unique_evidence,
        })

    drills = []
    for drill in original.get("drills", []):
        copied = dict(drill)
        if copied["id"] in DRILL_OBJECTIVE_REMAP:
            copied["objectiveIds"] = DRILL_OBJECTIVE_REMAP[copied["id"]]
        drills.append(copied)
    require(len(drills) == 40, f"Expected 40 preserved drills, got {len(drills)}")

    result = {
        "documents": documents,
        "pages": pages,
        "objectives": objectives,
        "exams": exams,
        "drills": drills,
    }
    validate_course(result)
    require(len(matches) == 250, f"Expected 250 key matches, got {len(matches)}")
    require(all(len(exam) == 50 for exam in exams.values()), "Every version must contain 50 questions")

    serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    output.write_text(serialized, encoding="utf-8")
    report = {
        "scenario": "Public Health final materials import",
        "passed": True,
        "source": str(source),
        "output": str(output),
        "outputSha256": sha256(output.read_bytes()).hexdigest(),
        "documents": len(documents),
        "lectureDocuments": 5,
        "notesPages": notes["pages"],
        "practiceExams": 5,
        "answerKeys": 5,
        "indexedPages": len(pages),
        "ocrCandidates": len(ocr_jobs),
        "pagesSupplementedByOcr": ocr_supplemented,
        "objectives": len(objectives),
        "versions": {
            version: {
                "questions": len(questions),
                "answerDistribution": {
                    letter: sum(question["answer"] == letter for question in questions)
                    for letter in "ABCDE"
                },
            }
            for version, questions in exams.items()
        },
        "preservedDrills": len(drills),
        "keyMatches": len(matches),
        "matches": matches,
    }
    if report_path:
        report_path = report_path.resolve()
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        "PASS: 250 matched questions, 31 objectives, "
        f"{len(documents)} documents, {len(pages)} indexed teaching pages, "
        f"{notes['pages']} notes pages, {len(drills)} preserved drills."
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--node-modules", type=Path, help="Installed repository modules with local Tesseract assets")
    parser.add_argument("--pdftoppm", default="pdftoppm")
    args = parser.parse_args()
    main(args.source, args.output, args.report, args.node_modules, args.pdftoppm)
