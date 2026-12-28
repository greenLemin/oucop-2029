"""Import the original PHAR 7214 final-review PDFs (requires pypdf)."""

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
import logging
from pathlib import Path
import re
import unicodedata

from pypdf import PdfReader

from lib.pdf_text import normalize_pua_text


TOPICS = {
    1: "PPCP Documentation",
    2: "Topical Corticosteroids",
    3: "Communication with Special Populations",
    4: "ASD & Neurodivergence",
    5: "KIDs & Beers",
}
EXAM_COUNT = 5
QUESTIONS_PER_EXAM = 50
EXAM_BASENAME = "Pharmacy Practice III Practice Final Exam"
CHOICES = "ABCD"
EXAM_FILE = re.compile(rf"{EXAM_BASENAME} (V[1-5])( KEY)?\.pdf$")
EXAM_HEADER = re.compile(rf"^PHAR 7214\s*[—–-]\s*{EXAM_BASENAME.removesuffix(' Practice Final Exam')}\s+Practice Final Exam V[1-5](\s*[—–-]\s*ANSWER KEY)?$")
PAGE_FOOTER = re.compile(r"^Page \d+ of \d+$")
CHOICE_START = re.compile(r"^([A-D])\.\s+")
CORRECT_MARK = re.compile(r"(?:\s+|^)CORRECT$")
OBJECTIVE_START = re.compile(r"^(L[1-5]-LO\d+|TOP-DRUGS)\b[ \t]*")
EMAIL = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.IGNORECASE)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def compact(text):
    return re.sub(r"\s+", " ", text).strip()


def prose(lines):
    text = "\n".join(lines)
    text = re.sub(r"(?<=\w)-\n(?=\w)", "-", text)
    return compact(text)


def compare_text(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def document_info(path, relative, content, count):
    title = path.stem
    exam = EXAM_FILE.fullmatch(path.name)
    if exam:
        version, key = exam.groups()
        group = "Practice exams"
        kind = "exam-key" if key else "exam"
        identifier = f"practice-{version.lower()}" + ("-key" if key else "")
    elif title == "Top Drugs":
        identifier, group, kind = "top-drugs", "Top Drugs", "drugs"
    else:
        lecture = re.fullmatch(r"Lecture ([1-5]) - (.+)", title)
        require(lecture is not None, f"Unrecognized course file: {path.name}")
        number, label = lecture.groups()
        group = TOPICS[int(number)]
        if label.endswith("Slides"):
            identifier, kind = f"l{number}-slides", "slide"
        else:
            identifier = f"l{number}-{slug(label)}"
            if label.endswith((" KEY", "(COMPLETE)")):
                kind = "assignment-key"
            elif label.endswith("Assignment"):
                kind = "assignment"
            elif "Case" in label:
                kind = "case"
            else:
                kind = "reference"
    return {
        "id": identifier,
        "title": title,
        "file": path.name,
        "bytes": len(content),
        "sha256": sha256(content).hexdigest(),
        "pages": count,
        "group": group,
        "kind": kind,
        "relativePath": relative,
    }


def index_text(page, document, number):
    if document["kind"] == "drugs":
        layout = page.extract_text(extraction_mode="layout")
        lines = [re.sub(r" {3,}", " | ", line.strip()) for line in layout.splitlines()]
    else:
        lines = [compact(line) for line in page.extract_text().splitlines()]
    lines = [
        normalize_pua_text(EMAIL.sub("[email omitted]", line))
        for line in lines
        if line and line != str(number) and not PAGE_FOOTER.fullmatch(line)
    ]
    return "\n".join(lines).strip()


def exam_text(reader):
    lines = []
    for page in reader.pages:
        for raw in page.extract_text(extraction_mode="layout").splitlines():
            line = raw.strip()
            if line and not EXAM_HEADER.fullmatch(compact(line)) and not PAGE_FOOTER.fullmatch(line):
                lines.append(line)
    return lines


def question_blocks(lines, location):
    option_starts = [index for index, line in enumerate(lines) if CHOICE_START.match(line) and line.startswith("A.")]
    require(len(option_starts) == QUESTIONS_PER_EXAM, f"{location}: {len(option_starts)} A choices")
    question_starts = []
    for number, option_start in enumerate(option_starts, 1):
        previous_option = option_starts[number - 2] if number > 1 else -1
        marker = re.compile(rf"^{number}\.\s+")
        matches = [index for index in range(previous_option + 1, option_start) if marker.match(lines[index])]
        require(len(matches) == 1, f"{location} question {number}: {len(matches)} possible stem starts")
        question_starts.append(matches[0])
    question_ends = question_starts[1:] + [len(lines)]
    return [lines[start:end] for start, end in zip(question_starts, question_ends)], lines[:question_starts[0]]


@dataclass
class Wording:
    stem: str
    options: list[str]
    marked: str


def question_wording(lines, number, location):
    starts = [(index, CHOICE_START.match(line)) for index, line in enumerate(lines) if CHOICE_START.match(line)]
    require("".join(marker.group(1) for _, marker in starts) == CHOICES, f"{location}: choices are out of order")
    stem_start = re.sub(rf"^{number}\.\s+", "", lines[0])
    stem = prose([stem_start, *lines[1:starts[0][0]]])
    options = []
    marked = []
    for index, (start, marker) in enumerate(starts):
        end = starts[index + 1][0] if index + 1 < len(starts) else len(lines)
        parts = [lines[start][marker.end():], *lines[start + 1:end]]
        if any(CORRECT_MARK.search(part) for part in parts):
            marked.append(marker.group(1))
        options.append(prose([value for part in parts if (value := CORRECT_MARK.sub("", part))]))
    require(stem and all(options) and len(marked) <= 1, f"{location}: empty wording or multiple marked choices")
    return Wording(stem, options, "".join(marked))


def key_sections(lines, location):
    positions = []
    for label in ("Correct Answer:", "Rationale:", "Learning Objective(s):", "Study Reference:"):
        matches = [index for index, line in enumerate(lines) if line.startswith(label)]
        require(len(matches) == 1, f"{location}: has {len(matches)} instances of {label}")
        position = matches[0]
        positions.append(position)
        lines[position] = lines[position][len(label):].strip()
    require(positions == sorted(positions), f"{location}: key sections are out of order")
    answer_start, rationale_start, objective_start, reference_start = positions
    answer = prose(lines[answer_start:rationale_start])
    require(answer in CHOICES and len(answer) == 1, f"{location}: invalid correct letter {answer!r}")
    return (
        lines[:answer_start], answer, prose(lines[rationale_start:objective_start]),
        lines[objective_start:reference_start], prose(lines[reference_start:]),
    )


def objective_text(lines, location):
    objectives = {}
    current = None
    for line in lines:
        marker = OBJECTIVE_START.match(line)
        if marker:
            current = marker.group(1)
            require(current not in objectives, f"{location}: duplicate objective {current}")
            objectives[current] = []
            line = line[marker.end():]
        if line:
            require(current is not None, f"{location}: objective text without ID {line!r}")
            objectives[current].append(line)
    result = {identifier: prose(parts) for identifier, parts in objectives.items()}
    require(result and all(result.values()), f"{location}: missing objective")
    return result


def reference_sources(text, documents, location):
    parts = re.split(r"(?i)\.pdf\s*[—–-]\s*(Slide|Page)\(s\)\s*", text)
    require(len(parts) >= 3 and len(parts) % 2 == 1, f"{location}: invalid study references {text!r}")
    sources = []
    for index in range(0, len(parts) - 1, 2):
        preceding_text, location_type, rest = parts[index:index + 3]
        matching = [document for name, document in documents.items() if preceding_text.casefold().endswith(name.removesuffix(".pdf").casefold())]
        require(len(matching) == 1, f"{location}: source file missing or ambiguous at {preceding_text!r}")
        document = matching[0]
        require(document["kind"] not in ("exam", "exam-key"), f"{location}: study reference points to an exam")
        numbers = re.match(r"(\d+(?:\s*,\s*\d+)*)\b", rest)
        require(numbers is not None, f"{location}: source cites no pages in {rest!r}")
        for number in numbers.group().split(","):
            page = int(number.strip())
            require(1 <= page <= document["pages"], f"{location}: {document['file']} reference page {page} is out of bounds")
            citation = {
                "documentId": document["id"],
                "page": page,
                "label": f"{document['title']} · {location_type.lower()} {page}",
            }
            if citation not in sources:
                sources.append(citation)
    return sources


def answer_grid(lines, location):
    begin = next((index for index, line in enumerate(lines) if line.startswith("QUICK-REFERENCE ANSWER GRID")), None)
    require(begin is not None, f"{location}: missing quick-reference answer grid")
    choices = [pair for line in lines[begin + 1:] for pair in re.findall(r"\b(\d+)\s+([A-D])\b", line)]
    require([int(number) for number, _ in choices] == list(range(1, QUESTIONS_PER_EXAM + 1)), f"{location}: malformed quick-reference answer grid")
    return dict((int(number), letter) for number, letter in choices)


def parse_exam(version, exams, documents, objectives):
    raw_questions, _ = question_blocks(exams[(version, "exam")], version)
    raw_keys, grid_lines = question_blocks(exams[(version, "exam-key")], f"{version} KEY")
    grid = answer_grid(grid_lines, version)
    result = []
    for number, (raw_question, raw_key) in enumerate(zip(raw_questions, raw_keys), 1):
        location = f"{version} question {number}"
        raw_wording, answer, rationale, raw_objectives, references = key_sections(raw_key, location)
        question = question_wording(raw_question, number, location)
        key = question_wording(raw_wording, number, location)
        require(not question.marked and answer == key.marked == grid[number], f"{location}: inconsistent correct letters")
        require(compare_text(question.stem) == compare_text(key.stem), f"{location}: book and key stems differ")
        for letter, option, key_option in zip(CHOICES, question.options, key.options):
            require(compare_text(option) == compare_text(key_option), f"{location}: book and key choice {letter} differ")
        require(rationale, f"{location}: missing rationale")
        question_objectives = objective_text(raw_objectives, location)
        for identifier, title in question_objectives.items():
            objectives[identifier][title] += 1
        result.append({
            "id": f"{version.lower()}-q{number:02d}",
            "number": number,
            "stem": question.stem,
            "options": question.options,
            "answer": answer,
            "rationale": rationale,
            "objectiveIds": list(question_objectives),
            "sources": reference_sources(references, documents, location),
        })
    return result


def build(folder):
    documents = {}
    pages = []
    exams = {}
    for path in sorted(folder.rglob("*.pdf")):
        content = path.read_bytes()
        reader = PdfReader(path)
        document = document_info(path, path.relative_to(folder).as_posix(), content, len(reader.pages))
        require(path.name not in documents, f"Ambiguous filename: {path}")
        documents[path.name] = document
        if document["kind"] in ("exam", "exam-key"):
            version = EXAM_FILE.fullmatch(path.name).group(1)
            exams[(version, document["kind"])] = exam_text(reader)
        else:
            pages.extend({
                "documentId": document["id"],
                "page": number,
                "text": index_text(page, document, number),
            } for number, page in enumerate(reader.pages, 1))
    require(len(documents) == 30, f"Expected 30 original PDFs, found {len(documents)}")
    require(len({doc["id"] for doc in documents.values()}) == len(documents), "Document IDs are not unique")
    require(len(exams) == 2 * EXAM_COUNT, f"Expected {EXAM_COUNT} matching exam/key pairs")
    required_objectives = defaultdict(Counter)
    bank = {version: parse_exam(version, exams, documents, required_objectives) for version in (f"V{n}" for n in range(1, EXAM_COUNT + 1))}
    objectives = [
        {
            "id": identifier,
            "title": variants.most_common(1)[0][0],
            "topic": TOPICS[int(identifier[1])] if identifier.startswith("L") else "Top Drugs",
        }
        for identifier, variants in sorted(required_objectives.items())
    ]
    return {"documents": list(documents.values()), "pages": pages, "objectives": objectives, "exams": bank}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="Final Exam folder containing the original PDFs")
    parser.add_argument("output", type=Path, help="JSON output path")
    options = parser.parse_args()
    logging.getLogger("pypdf").setLevel(logging.ERROR)
    data = build(options.folder)
    options.output.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    total = sum(len(questions) for questions in data["exams"].values())
    print(f"Verified {total} questions across {len(data['exams'])} exams, {len(data['objectives'])} objectives, "
          f"and {len(data['pages'])} indexed pages across {len(data['documents'])} original PDFs.")


if __name__ == "__main__":
    main()
