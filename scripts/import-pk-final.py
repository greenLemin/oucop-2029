"""Import the original PHAR 7834 final PDFs. Requires Python and pypdf."""

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import re
import unicodedata

from pypdf import PdfReader

from lib.pdf_text import normalize_pua_text


TOPICS = {
    1: "Vancomycin",
    2: "Warfarin PK",
    3: "Non-Compartmental Analysis",
    4: "Non-Linear PK",
    5: "Phenytoin",
}
MARKERS = ("CORRECT ANSWER", "RATIONALE & STEP-BY-STEP SOLUTION", "LEARNING OBJECTIVE(S)",
           "STUDY REFERENCE (LECTURE & EXACT SLIDE #S)")
CHOICE = re.compile(r"^([A-E])\.\s+")
CORRECT = re.compile(r"\s*✓\s*Correct\b")
QUESTION = re.compile(r"^Question (\d{1,2})$")
FOOTER = re.compile(r"^Page \d+ of \d+$")
HEADER = re.compile(r"^PHAR 7834\s*[—–-]\s*Pharmacokinetics\s+PK Practice Final Exam V[1-5](?: KEY)?$", re.I)
FORMULA = re.compile(r"^(?:PHAR 7834\s*[—–:-]?\s*)?Formula\s*(?:&|and)\s*Reference Sheet\b", re.I)
EXAM_FILE = re.compile(r"PK Practice Final Exam (V[1-5])( KEY)?\.pdf$")
OBJECTIVE = re.compile(r"^(L[1-5]-LO\d+):\s*")
PART = re.compile(r"(?<!\S)([a-j])\)\s+")
NUMERIC = re.compile(r"(?<![a-zA-Z0-9_/])[-−+]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)(?![a-zA-Z0-9_])")
EMAIL = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.I)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def compact(text):
    return re.sub(r"\s+", " ", text).strip()


def prose(lines):
    text = "\n".join(line.strip() for line in lines)
    return compact(re.sub(r"(?<=\w)-\n(?=\w)", "-", text))


def compare(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))


def display_stem(lines):
    """Preserve every table row and paper subpart while joining wrapped prose."""
    paragraphs = []
    words = []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        new_part = re.match(r"^[a-j]\)\s", line)
        table_row = bool(re.search(r"\S\s{3,}\S", line))
        if table_row or new_part:
            if words:
                paragraphs.append(prose(words))
                words = []
        if table_row:
            paragraphs.append(re.sub(r"\s{3,}", "  |  ", line))
        else:
            words.append(line)
    if words:
        paragraphs.append(prose(words))
    return "\n".join(paragraphs)


def document(path, root, reader, content):
    exam = EXAM_FILE.fullmatch(path.name)
    formula_page = None
    if exam:
        version, key = exam.groups()
        identifier = f"practice-{version.lower()}" + ("-key" if key else "")
        group, kind = "Practice exams", "exam-key" if key else "exam"
        formula = reader.pages[-1].extract_text(extraction_mode="layout")
        require(any(FORMULA.match(line.strip()) for line in formula.splitlines()),
                f"{path.name}: the formula sheet is missing from the final page")
        formula_page = len(reader.pages)
    else:
        lecture = re.fullmatch(r"Lecture ([1-5]) - (.+)\.pdf", path.name)
        require(lecture is not None, f"Unexpected file: {path.name}")
        number, name = lecture.groups()
        kind = "slide" if name.endswith("Slides") else "reference"
        suffix = "slides" if kind == "slide" else "handout" if name.endswith("Handout") else "appendices"
        identifier, group = f"l{number}-{suffix}", TOPICS[int(number)]
    result = {
        "id": identifier, "title": path.stem, "file": path.name, "bytes": len(content),
        "sha256": sha256(content).hexdigest(), "pages": len(reader.pages),
        "group": group, "kind": kind, "relativePath": path.relative_to(root).as_posix(),
    }
    if formula_page is not None:
        result["formulaPage"] = formula_page
    return result


def index_text(page, number):
    text = page.extract_text()
    return "\n".join(
        normalize_pua_text(EMAIL.sub("[email omitted]", line))
        for raw in text.splitlines()
        if (line := compact(raw)) and line != str(number) and not FOOTER.fullmatch(line)
    )


@dataclass
class Block:
    page: int
    lines: list[str]


def blocks(reader, location):
    result = []
    for page_number, page in enumerate(reader.pages, 1):
        for raw in page.extract_text(extraction_mode="layout").splitlines():
            line = raw.strip()
            if not line or HEADER.fullmatch(compact(line)) or FOOTER.fullmatch(line):
                continue
            if FORMULA.match(line):
                break
            marker = QUESTION.fullmatch(line)
            if marker:
                require(int(marker[1]) == len(result) + 1, f"{location}: out-of-order question {marker[1]}")
                result.append(Block(page_number, []))
                continue
            if result and not line.startswith(("Part I:", "Part II:")):
                result[-1].lines.append(line)
    require(len(result) == 34, f"{location}: expected 34 questions, found {len(result)}")
    return result


def exercise(lines):
    for index, line in enumerate(lines):
        if line.startswith("Calculation Workspace") or re.match(r"^[a-j]\)\s*Final Answer:", line):
            return lines[:index]
    return lines


def key_sections(lines, location):
    positions = [lines.index(marker) for marker in MARKERS]
    require(positions == sorted(positions), f"{location}: out-of-order key sections")
    answer, rationale, objectives, refs = positions
    return (lines[:answer], prose(lines[answer+1:rationale]), lines[rationale+1:objectives],
            lines[objectives+1:refs], prose(lines[refs+1:]))


def options(lines, location):
    starts = [index for index, line in enumerate(lines) if CHOICE.match(line)]
    found = "".join(CHOICE.match(lines[index])[1] for index in starts)
    require(found in {"ABCD", "ABCDE"}, f"{location}: unexpected options {found}")
    marked, values = [], []
    for start, end in zip(starts, starts[1:] + [len(lines)], strict=True):
        letter = CHOICE.match(lines[start])[1]
        parts = [CHOICE.sub("", lines[start], count=1), *lines[start+1:end]]
        value = prose(parts)
        if CORRECT.search(value):
            marked.append(letter)
        values.append(CORRECT.sub("", value))
    return lines[:starts[0]], values, marked


def objective_text(lines, location):
    result = {}
    identifier = None
    for line in lines:
        start = OBJECTIVE.match(line)
        if start:
            identifier = start[1]
            require(identifier not in result, f"{location}: duplicate objective {identifier}")
            result[identifier] = line[start.end():]
        else:
            require(identifier is not None, f"{location}: objective text without ID")
            result[identifier] = compact(result[identifier] + " " + line)
    require(result, f"{location}: no objectives")
    return result


def reference_spans(text):
    match = re.match(r"Slides?\s+((?:\d+(?:\s*[-–]\s*\d+)?(?:,\s*)?)+)", text)
    if not match:
        return []
    spans = []
    for value in match[1].strip(", ").split(","):
        parts = re.split(r"\s*[-–]\s*", value.strip())
        first = int(parts[0])
        spans.append((first, int(parts[-1])))
    return spans


def references(text, docs, version, key_page, location):
    match = re.match(r"Lecture ([1-5]) - .*? Slides:\s*(.*)$", text)
    require(match is not None, f"{location}: missing slide references: {text}")
    number, rest = match.groups()
    output = [{
        "documentId": f"practice-{version.lower()}-key", "page": key_page,
        "label": f"Official key · {version}, p. {key_page}",
    }]

    def append(identifier, spans):
        source = docs[identifier]
        for first, last in spans:
            require(1 <= first <= last <= source["pages"], f"{location}: invalid reference {identifier}:{first}-{last}")
            page = f"p. {first}" if first == last else f"pp. {first}–{last}"
            output.append({"documentId": identifier, "page": first, "label": f"{source['title']} · {page}"})

    slides = reference_spans(rest)
    require(slides, f"{location}: no slide numbers")
    append(f"l{number}-slides", slides)
    if "(Handout:" in rest:
        append("l1-handout", reference_spans(rest.split("(Handout:", 1)[1].strip()))
    if "Appendix B" in rest:
        append("l2-appendices", [(2, 2)])
    return output


def rationale_text(lines):
    steps, paragraph = [], []
    for line in lines:
        if re.match(r"^\d+\.\s+Step\b", line) and paragraph:
            steps.append(prose(paragraph))
            paragraph = []
        paragraph.append(line)
    if paragraph:
        steps.append(prose(paragraph))
    return "\n".join(steps)


def examiner_parts(text):
    matches = list(PART.finditer(text))
    return {
        match[1]: text[match.end() : matches[i+1].start() if i+1 < len(matches) else len(text)].strip(" ;|")
        for i, match in enumerate(matches)
    }


def numeric(text):
    return [match.replace(",", "").replace("−", "-") for match in NUMERIC.findall(text)]


def field(label, unit, expected, decimals=None, accepted=None):
    item = {"label": label, "unit": unit, "expected": expected}
    if decimals is not None:
        item["decimals"] = decimals
    if accepted:
        item["accepted"] = accepted
    return item


# Explicit splits for compound responses. The full answer remains available in
# answerText, including the key's explanation for qualitative subparts.
def compound_fields():
    n = field

    def table_cells(time, values, decimals):
        labels = ("Cp × t", "Interval AUC", "Cumulative AUC", "Interval AUMC", "Cumulative AUMC")
        units = ("mg·hr/L", "mg·hr/L", "mg·hr/L", "mg·hr²/L", "mg·hr²/L")
        return [n(f"At {time} hr · {label}", unit, expected, places)
                for label, unit, expected, places in zip(labels, units, values, decimals, strict=True)]

    def minutes(expected, places=1):
        return n("Minimum infusion duration", "minutes", expected, places)

    def regimen(dose, interval):
        return n("Practical dose per administration", f"mg IV q{interval}h", dose, 0)

    def yes_no(label, answer):
        return n(label + " (yes or no)", "", answer)

    return {
        ("V1", 21): {"d": [regimen("500", 12)]},
        ("V1", 22): {
            "a": [n("Ideal body weight (IBW)", "kg", "52.4", 1), n("Volume of distribution (Vd)", "L", "36.68", 2)],
            "b": [n("Matzke elimination rate constant (kel)", "hr^-1", "0.0691", 4), n("Vancomycin clearance (Cl)", "L/hr", "2.54", 2)],
            "d": [regimen("500", 12)],
        },
        ("V1", 23): {
            "c": [n("Single-interval AUC", "mg·hr/L", "248.4", 1), n("24-hour AUC", "mg·hr/L", "496.8", 1)],
            "d": [yes_no("Is steady state required?", "yes"), yes_no("Is the target achieved?", "yes")],
        },
        ("V1", 24): {
            "b": [n("Extrapolated post-infusion peak", "mg/L", "31.26", 2), n("Extrapolated pre-dose minimum concentration", "mg/L", "6.11", 2)],
            "c": [n("Volume of distribution (Vd)", "L", "36.39", 2), n("Clearance (Cl)", "L/hr", "4.47", 2)],
            "d": [n("Exact total daily dose", "mg/day", "2012.5", 1), regimen("1000", 12)],
            "e": [n("Steady-state peak", "mg/L", "33.53", 2), n("Steady-state trough", "mg/L", "8.68", 2)],
        },
        ("V1", 25): {
            "a": table_cells("2", ["19.2","10.9","25.0","15.7","21.8"], [1]*5) +
                 table_cells("12", ["35.4","14.7","78.5","141.2","334.2"], [1]*5),
            "b": [n("Extrapolated tail AUC", "mg·hr/L", "8.90", 2), n("Total AUC", "mg·hr/L", "110.44", 2)],
            "c": [n("Extrapolated tail AUMC", "mg·hr²/L", "302.60", 2), n("Total AUMC", "mg·hr²/L", "977.36", 2)],
            "d": [n("IV mean residence time", "hr", "8.85", 2), n("Systemic clearance", "L/hr", "3.62", 2),
                  n("Steady-state volume of distribution", "L", "32.05", 2), n("Terminal half-life", "hr", "6.93", 2)],
        },
        ("V1", 26): {
            "a": [n("IV mean residence time", "hr", "7.00", 2), n("Oral mean residence time", "hr", "8.80", 2),
                  n("Mean absorption time", "hr", "1.80", 2)],
            "b": [n("Apparent absorption rate constant", "hr^-1", "0.556", 3), n("Apparent elimination rate constant", "hr^-1", "0.143", 3)],
            "c": [n("Systemic clearance", "L/hr", "4.00", 2), n("Steady-state volume of distribution", "L", "28.00", 2),
                  n("Absolute oral bioavailability", "fraction", "0.72", 2)],
        },
        ("V1", 27): {
            "a": [n("Arm A apparent oral clearance", "L/hr", "0.500", 3), n("Arm B apparent oral clearance", "L/hr", "0.156", 3)],
            "b": [n("Terminal half-life in both arms", "hr", "4.62", 2), n("Increase in AUC", "fold", "3.2", 1)],
            "c": [n("Effect on oral bioavailability (increased, unchanged, or decreased)", "", "increased", accepted=["increases", "higher"]),
                  n("Process altered by ketoconazole", "", "first-pass CYP3A4 extraction",
                    accepted=["reduced first-pass CYP3A4 extraction", "first-pass metabolism", "reduced first-pass metabolism",
                              "CYP3A4 inhibition", "inhibition of first-pass metabolism", "first-pass CYP3A4 metabolism"])],
        },
        ("V1", 28): {
            "a": [n("Elimination rate at 2.0 mg/L", "mg/day", "128.57", 2), n("dCp/dt at 2.0 mg/L", "mg/L/day", "-2.857", 3),
                  n("Elimination rate at 20.0 mg/L", "mg/day", "360.00", 2), n("dCp/dt at 20.0 mg/L", "mg/L/day", "-8.000", 3)],
            "b": [n("Clearance at 2.0 mg/L", "L/day", "64.29", 2), n("Clearance at 20.0 mg/L", "L/day", "18.00", 2)],
            "c": [n("Apparent half-life at 2.0 mg/L", "hr", "11.64", 2), n("Apparent half-life at 20.0 mg/L", "hr", "41.58", 2)],
        },
        ("V1", 30): {"a": [n("Population Vmax", "mg/day", "490.0", 1), n("Exact daily dose", "mg/day", "420.48", 2)]},
        ("V1", 32): {
            "a": [n("Ideal body weight", "kg", "73.0", 1), yes_no("Does the obesity adjustment apply?", "no"),
                  n("Volume of distribution", "L", "48.75", 2)],
            "b": [n("Exact fosphenytoin loading dose", "mg PE", "953.8", 1), n("Rounded loading dose", "mg PE", "950", 0)],
        },
        ("V1", 33): {
            "a": [n("Ideal body weight", "kg", "59.3", 1), n("Body weight basis (TBW or IBW)", "", "IBW", accepted=["ideal body weight"])],
            "b": [n("Population Vmax", "mg/day", "415.1", 1), n("Phenytoin acid maintenance dose", "mg/day", "322.9", 1)],
        },
        ("V1", 34): {
            "a": [n("Apparent clearance for regimen A", "L/day", "40.0", 1), n("Apparent clearance for regimen B", "L/day", "18.0", 1)],
            "b": [n("Ludden line slope", "mg/L", "-5.0", 1), n("Km", "mg/L", "5.0", 1), n("Vmax", "mg/day", "450.0", 1)],
        },
        ("V3", 21): {
            "a": [n("Ideal body weight", "kg", "68.4", 1), n("Cockcroft–Gault creatinine clearance", "mL/min", "115", 0)],
            "d": [n("Exact total daily dose", "mg/day", "2560", 0), regimen("1250", 12)],
        },
        ("V3", 22): {
            "a": [n("Ideal body weight", "kg", "57.0", 1), n("Percent above ideal body weight", "%", "12.3", 1),
                  n("Matzke volume of distribution", "L", "44.8", 1)],
            "d": [n("Exact total daily dose", "mg/day", "747.5", 1), regimen("750", 24)],
        },
        ("V3", 23): {"d": [n("Single-interval AUC", "mg·hr/L", "462.9", 1), n("24-hour AUC", "mg·hr/L", "462.9", 1),
                            yes_no("Is the target achieved?", "yes")]},
        ("V3", 24): {
            "a": [n("Elimination rate constant (kel)", "hr^-1", "0.1115", 4), n("Extrapolated end-of-infusion peak", "mg/L", "35.78", 2),
                  n("Extrapolated pre-dose minimum concentration", "mg/L", "8.7", 1)],
            "b": [n("Volume of distribution (Vd)", "L", "42.25", 2), n("Clearance (Cl)", "L/hr", "4.71", 2)],
            "c": [n("Exact total daily dose", "mg/day", "2120.6", 1), regimen("1000", 12)],
            "d": [n("Predicted steady-state peak", "mg/L", "30.36", 2), n("Predicted steady-state trough", "mg/L", "8.9", 1)],
        },
        ("V3", 25): {
            "a": table_cells("1.5", ["16.8","13.6","23.1","12.4","14.4"], [1]*5),
            "b": table_cells("18", ["17.46","15.76","89.175","188.64","437.565"], [2,2,3,2,3]),
            "c": [n("Extrapolated tail AUC", "mg·hr/L", "6.93", 2), n("Extrapolated tail AUMC", "mg·hr²/L", "174.20", 2),
                  n("Total AUC", "mg·hr/L", "96.10", 2), n("Total AUMC", "mg·hr²/L", "611.77", 2)],
            "d": [n("IV mean residence time", "hr", "6.37", 2), n("Systemic clearance", "L/hr", "6.24", 2),
                  n("Steady-state volume of distribution", "L", "39.74", 2), n("Terminal half-life", "hr", "4.95", 2)],
        },
        ("V3", 26): {
            "a": [n("IV mean residence time", "hr", "6.0", 1), n("Oral mean residence time", "hr", "11.0", 1),
                  n("Mean absorption time", "hr", "5.0", 1)],
            "b": [n("Apparent elimination rate constant", "hr^-1", "0.167", 3), n("Apparent absorption rate constant", "hr^-1", "0.20", 2)],
            "c": [n("Systemic clearance", "L/hr", "5.0", 1), n("Steady-state volume of distribution", "L", "30.0", 1)],
        },
        ("V3", 27): {
            "a": [n("IV mean residence time", "hr", "6.0", 1), n("Reference mean residence time", "hr", "7.0", 1),
                  n("Test mean residence time", "hr", "10.0", 1)],
            "b": [n("Reference mean absorption time", "hr", "1.0", 1), n("Reference apparent absorption rate constant", "hr^-1", "1.00", 2),
                  n("Test mean absorption time", "hr", "4.0", 1), n("Test apparent absorption rate constant", "hr^-1", "0.25", 2)],
            "c": [n("Reference absolute bioavailability", "fraction", "0.80", 2), n("Test absolute bioavailability", "fraction", "0.60", 2),
                  n("Test relative bioavailability", "fraction", "0.75", 2)],
            "d": [n("Test extent of absorption vs. reference (higher, same, or lower)", "", "lower", accepted=["decreased", "less"]),
                  n("Test rate of absorption vs. reference (faster, same, or slower)", "", "slower", accepted=["lower", "decreased"])],
        },
        ("V3", 28): {
            "a": [n("Clearance at 3.0 mg/L", "L/day", "44.44", 2), n("Elimination rate at 3.0 mg/L", "mg/day", "133.33", 2),
                  n("dCp/dt at 3.0 mg/L", "mg/L/day", "-3.333", 3), n("Half-life at 3.0 mg/L", "days", "0.624", 3),
                  n("Half-life at 3.0 mg/L", "hr", "14.97", 2)],
            "b": [n("Clearance at 18.0 mg/L", "L/day", "16.67", 2), n("Elimination rate at 18.0 mg/L", "mg/day", "300.00", 2),
                  n("dCp/dt at 18.0 mg/L", "mg/L/day", "-7.500", 3), n("Half-life at 18.0 mg/L", "days", "1.663", 3),
                  n("Half-life at 18.0 mg/L", "hr", "39.92", 2)],
        },
        ("V3", 30): {"a": [n("Population Vmax", "mg/day", "560", 0), n("Exact daily dose", "mg/day", "448", 0)]},
        ("V3", 31): {
            "a": [n("Winter–Tozer correction denominator", "", "0.55", 2), n("Corrected phenytoin concentration", "mg/L", "20.36", 2)],
            "c": [yes_no("Is the patient likely at steady state?", "yes"), yes_no("Does the corrected concentration explain nystagmus?", "yes")],
        },
        ("V3", 32): {
            "a": [n("Ideal body weight", "kg", "70.7", 1), yes_no("Does the obesity adjustment apply?", "no"),
                  n("Volume of distribution", "L", "46.8", 1)],
            "b": [n("Exact IV phenytoin sodium loading dose", "mg", "610.4", 1), n("Rounded loading dose", "mg", "600", 0)],
            "c": [minutes("12.0")],
        },
        ("V3", 33): {
            "a": [n("Ideal body weight", "kg", "73.0", 1), n("Weight used for maintenance dosing", "kg", "76.0", 1),
                  n("Population Vmax", "mg/day", "532.0", 1)],
            "c": [n("Phenytoin acid equivalent", "mg/day", "276.0", 1), n("Oral suspension volume", "mL/day", "11.04", 2)],
        },
        ("V3", 34): {"b": [n("Weight-normalized maintenance dose", "mg/kg/day", "4.875", 3),
                            n("Total daily maintenance dose", "mg/day", "365.6", 1)]},
        ("V4", 21): {"c": [n("Dosing interval", "hr", "24", 0, ["q24h", "q24", "daily", "once daily"])]},
        ("V5", 27): {
            "a": [n("Control systemic clearance", "L/hr", "10.0", 1)],
            "b": [n("Edema group systemic clearance", "L/hr", "10.0", 1)],
            "c": [n("Control IV mean residence time", "hr", "6.0", 1)],
            "d": [n("Edema group IV mean residence time", "hr", "12.0", 1)],
            "e": [n("Control steady-state volume of distribution", "L", "60.0", 1)],
            "f": [n("Edema group steady-state volume of distribution", "L", "120.0", 1)],
            "g": [n("Control terminal half-life", "hr", "4.2", 1)],
            "h": [n("Edema group terminal half-life", "hr", "8.4", 1)],
        },
        ("V5", 28): {
            "a": [n("Elimination rate at 1.5 mg/L", "mg/day", "90.0", 1)],
            "b": [n("dCp/dt at 1.5 mg/L", "mg/L/day", "-2.14", 2)],
            "c": [n("Clearance at 1.5 mg/L", "L/day", "60.0", 1)],
            "d": [n("Apparent half-life at 1.5 mg/L", "hr", "11.64", 2)],
            "e": [n("Elimination rate at 13.5 mg/L", "mg/day", "270.0", 1)],
            "f": [n("dCp/dt at 13.5 mg/L", "mg/L/day", "-6.43", 2)],
            "g": [n("Clearance at 13.5 mg/L", "L/day", "20.0", 1)],
            "h": [n("Apparent half-life at 13.5 mg/L", "hr", "34.93", 2)],
        },
    }


COMPOUND = compound_fields()


def decimal_places(value):
    return len(value.rsplit(".", 1)[1]) if "." in value else 0


def single_field(prompt, answer, location):
    unit_match = re.search(r"\(Units:\s*([^;)]*)", prompt, re.I)
    unit = unit_match[1] if unit_match else ""
    digits = re.search(r"Round:\s*(\d+) decimal places?", prompt, re.I)
    label = re.split(r"\((?:Units|Round):", prompt, maxsplit=1)[0].strip(" .")
    label = re.sub(r"^(?:Calculate|Determine|Estimate|Select|Recommend|Convert|Extrapolate|Predict)\s+", "", label)
    if label:
        label = label[0].upper() + label[1:]
    if unit.lower() in {"text", "category", "boolean", "yes/no", "status"}:
        expected = re.match(r"(?i)^(yes|no|subtherapeutic|therapeutic|supratherapeutic)\b", answer)
        require(expected, f"{location}: unrecognized text response {answer}")
        return field(label, "", expected[1].lower())
    # Discard parameter labels before the result, such as the 3 in Cpss,3.
    answer_value = re.sub(r"^[A-Za-z\[][^=]*=\s*(?=[-−+.\d])", "", answer, count=1)
    values = numeric(answer_value)
    require(values, f"{location}: no numeric answer in {answer!r}")
    expected = values[0]
    places = int(digits[1]) if digits else decimal_places(expected)
    require(decimal_places(expected) == places, f"{location}: displayed answer {expected} does not match the requested precision {places}")
    return field(label, unit, expected, places)


def fields_for(version, number, stem, answer, location):
    prompt_parts = examiner_parts(prose(stem))
    answer_parts = examiner_parts(answer)
    splits = COMPOUND.get((version, number), {})
    require(prompt_parts, f"{location}: no subparts")
    require(list(prompt_parts) == list(answer_parts) or splits.keys() >= prompt_parts.keys(),
            f"{location}: subparts do not match prompts {list(prompt_parts)} vs keys {list(answer_parts)}")
    result = []
    for part, prompt in prompt_parts.items():
        part_fields = splits.get(part)
        if part_fields is None:
            part_fields = [single_field(prompt, answer_parts[part], f"{location}({part})")]
        require(part_fields, f"{location}: no fields for {part}")
        for index, item in enumerate(part_fields, start=1):
            result.append({"id": f"{part}{index}", **item, "label": f"({part}) {item['label']}"})
    return result


def import_course(root):
    docs, pages, readers = {}, [], {}
    for path in sorted(root.rglob("*.pdf")):
        content = path.read_bytes()
        reader = PdfReader(path)
        info = document(path, root, reader, content)
        require(info["id"] not in docs, f"Duplicate document: {info['id']}")
        docs[info["id"]] = info
        readers[info["id"]] = reader
        if info["kind"] not in {"exam", "exam-key"}:
            for number, page in enumerate(reader.pages, 1):
                pages.append({"documentId": info["id"], "page": number, "text": index_text(page, number)})
    require(len(docs) == 17 and len(pages) == 247, f"Unexpected course inventory {len(docs)} docs, {len(pages)} source pages")
    exams, objective_variants = {}, defaultdict(Counter)
    for version in ("V1", "V2", "V3", "V4", "V5"):
        slug = f"practice-{version.lower()}"
        book = blocks(readers[slug], version)
        key = blocks(readers[f"{slug}-key"], version + " key")
        questions = []
        for number, (exam, official) in enumerate(zip(book, key, strict=True), 1):
            location = f"{version} Q{number}"
            stem_key, answer, rationale, objectives, ref = key_sections(official.lines, location)
            objective_map = objective_text(objectives, location)
            for identifier, title in objective_map.items():
                objective_variants[identifier][title] += 1
            item = {
                "id": f"pk-{version.lower()}-q{number:02}", "number": number, "options": [],
                "rationale": rationale_text(rationale), "objectiveIds": list(objective_map),
                "sources": references(ref, docs, version, official.page, location),
            }
            if number <= 20:
                booklet_stem, choices, _ = options(exam.lines, location)
                key_stem, key_choices, marked = options(stem_key, location + " key")
                require(compare(prose(booklet_stem)) == compare(prose(key_stem)), f"{location}: MCQ stem mismatch")
                require(list(map(compare, choices)) == list(map(compare, key_choices)), f"{location}: option text mismatch")
                response = CHOICE.match(answer)
                require(response and marked == [response[1]], f"{location}: key choice mismatch {marked} {answer}")
                require(compare(answer[response.end():]) == compare(choices[ord(response[1]) - 65]), f"{location}: quoted key disagrees with choice")
                item.update(stem=display_stem(booklet_stem), options=choices, answer=response[1])
            else:
                booklet_stem = exercise(exam.lines)
                require(compare(prose(booklet_stem)) == compare(prose(stem_key)), f"{location}: free-response stem mismatch")
                item.update(stem=display_stem(booklet_stem), answerText=answer, fields=fields_for(version, number, booklet_stem, answer, location))
            require(item["stem"] and item["rationale"], f"{location}: missing wording")
            questions.append(item)
        exams[version] = questions
    objectives = [
        {"id": identifier, "title": variants.most_common(1)[0][0], "topic": TOPICS[int(identifier[1])]}
        for identifier, variants in sorted(objective_variants.items(), key=lambda x: (int(x[0][1]), int(x[0].split("LO")[1])))
    ]
    return dict(documents=list(docs.values()), pages=pages, objectives=objectives, exams=exams)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    result = import_course(args.source)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    all_questions = [question for exam in result["exams"].values() for question in exam]
    fields = sum(len(question.get("fields", [])) for question in all_questions)
    print(f"Verified {len(all_questions)} questions, {fields} graded fields, {len(result['documents'])} documents, "
          f"{len(result['pages'])} indexed pages and {len(result['objectives'])} objectives.")


if __name__ == "__main__":
    main()

