# /// script
# requires-python = ">=3.12"
# dependencies = ["pymupdf", "pypdf", "pydantic>=2", "typer", "pillow"]
# ///
"""Import and cross-check the existing Biotechnology, Pharmacy Practice III, and PDA II mocks."""

from argparse import ArgumentParser
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import unicodedata

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
PDA = runpy.run_path(str(ROOT / "scripts/import-pda-final.py"))
COURSES = {
    "pharmaceutical-biotechnology": ("Pharmaceutical Biotechnology", "Biotech", 30),
    "pharmacy-practice-iii": ("Pharmacy Practice III", "Pharmacy Practice III", 40),
    "principles-of-drug-action-ii": ("Principles of Drug Action II", "PDA II", 50),
}
QUESTION = re.compile(r"^(\d{1,2})\.(?:\s+(.*))?$")
OPTION = re.compile(r"^([A-E])\.(?:\s+(.*))?$")
BANNER = re.compile(
    r"^(?:Dr\..*· Lectures? |Page \d+ of \d+$|PHAR (?:7422|7214)|"
    r"(?:Biotech|PDA II|Pharmacy Practice III) Mock Exam V[1-5]|Mock Exam V[1-5]|"
    r"UNIVERSITY OF OKLAHOMA COLLEGE OF PHARMACY)"
)
FOOTER = re.compile(r"^(?:Appendix A|Answer Sheet|Bubble Sheet|Student Answer Sheet)", re.I)
BIOLOGY_STUDY = re.compile(r"Lecture\s+(\d{2}),?\s*slide\(s\)\s*([\d,\s\-–]+)", re.I)
PRACTICE_STUDY = re.compile(
    r"(?:^|;\s*)((?:Lecture\s+\d+\s+-\s+[^;]*?|Top Drugs)\.pdf)\s*—\s*"
    r"(?:Slides?|Pages?)\(s\)?\s*([\d,\s\-–]+)", re.I
)
PRACTICE_OBJ = re.compile(r"\b(?:L[1-6]-LO\d+|TOP-DRUGS(?:-OBJ1)?)\b")
BIO_QUOTAS = {f"L{n}": 5 for n in range(28, 34)}
PDA_SECTIONS = [
    ("L20", 6), ("L22", 12), ("L23", 18), ("L26", 24),
    ("L21", 30), ("L24", 40), ("L27", 45), ("L28", 50),
]


@dataclass
class Block:
    page: int
    lines: list[str]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def prose(lines):
    if not isinstance(lines, str):
        lines = "\n".join(lines)
    lines = re.sub(r"(?<=\w)-[ \t]*\n(?=\w)", "-", lines)
    return re.sub(r"\s+", " ", lines).strip()


def compare(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).translate(
        str.maketrans({"’": "'", "‘": "'", "“": '"', "”": '"', "‑": "-", "−": "-"})
    )


def document(pdf, path, root, identifier, kind, group="Practice exams"):
    content = path.read_bytes()
    return {
        "id": identifier, "title": path.stem, "file": path.name, "bytes": len(content),
        "sha256": sha256(content).hexdigest(), "pages": len(pdf), "group": group,
        "kind": kind, "relativePath": path.relative_to(root).as_posix(),
    }


def blocks(pdf, count, key=False):
    found = []
    for page_number, page in enumerate(pdf, 1):
        for raw in page.get_text().splitlines():
            line = raw.strip()
            if not line or BANNER.match(line):
                continue
            if len(found) == count and FOOTER.match(line):
                return found
            match = QUESTION.fullmatch(line)
            if (len(found) < count and match and int(match[1]) == len(found) + 1
                    and (not found or any(("Study:" in old or "Study Reference:" in old) if key else
                                          (old.startswith(("D.", "E.", "Answer:"))) for old in found[-1].lines))):
                found.append(Block(page_number, [match[2]] if match[2] else []))
            elif found:
                found[-1].lines.append(line)
    require(len(found) == count, f"{pdf.name}: read {len(found)}/{count} questions")
    return found


def read_prefix(lines, location):
    labels, choices, stem, marked = [], [], [], []
    for line in lines:
        option = OPTION.fullmatch(line)
        if option:
            labels.append(option[1])
            choices.append([option[2]] if option[2] else [])
        elif choices:
            choices[-1].append(line)
        else:
            stem.append(line)
    require("".join(labels) in ("", "ABCD", "ABCDE"), f"{location}: unexpected choice labels {labels}")
    for letter, option in zip(labels, choices, strict=True):
        if "\u2713" in "\n".join(option) or any(line == "CORRECT" for line in option):
            marked.append(letter)
    answers = [prose([line.replace("\u2713", "") for line in option if line != "CORRECT"]) for option in choices]
    return prose(stem), answers, marked


def source(doc, page, label):
    require(1 <= page <= doc["pages"], f'{doc["file"]}: citation to p. {page} exceeds {doc["pages"]}')
    return {"documentId": doc["id"], "page": page, "label": label}


def cited_pages(doc, raw):
    results = []
    for first, last in re.findall(r"(\d+)(?:\s*[-–]\s*(\d+))?", raw):
        label = f'{doc["title"]} · pp. {first}–{last}' if last else f'{doc["title"]} · p. {first}'
        results.extend(source(doc, n, label) for n in range(int(first), int(last or first) + 1))
    return results


def references(course, lecture, raw, docs):
    results = []
    if course == "principles-of-drug-action-ii":
        for segment in raw.split("·"):
            match = re.fullmatch(r"(?i)\s*(Slides?|Study Deck|Study Pack|Study Guide|Simplified Study Guide):\s*"
                                 r"(?:slides?|pp?\.)\s*([\d,\s–-]+)", segment)
            require(match, f"{lecture}: unrecognized PDA source: {segment}")
            label = "Slides" if match[1].lower().startswith("slide") else match[1]
            document_id = PDA["REFERENCE_DOCUMENTS"][lecture][label]
            results.extend(cited_pages(docs[document_id], match[2]))
    elif course == "pharmaceutical-biotechnology":
        for match in BIOLOGY_STUDY.finditer(raw):
            lnum = int(match[1])
            if 28 <= lnum <= 33:
                doc = next(doc for key, doc in docs.items() if key.startswith(f"l{lnum}-"))
                results.extend(cited_pages(doc, match[2]))
    else:
        by_filename = {compare(doc["file"]).casefold(): doc for doc in docs.values()}
        for match in PRACTICE_STUDY.finditer(raw):
            lookup = compare(match[1]).casefold()
            require(lookup in by_filename, f"Unknown PP III source {match[1]}")
            results.extend(cited_pages(by_filename[lookup], match[2]))
    return list({(item["documentId"], item["page"]): item for item in results}.values())


def biotech_objectives(lecture, text, prompt):
    selectors = {
        "L28": [(3, r"single.domain|sdabs|nanobod|vhh"), (2, r"emicizumab|hemophilia")],
        "L29": [(1, r"trastuzumab|her2"), (2, r"checkpoint|ctla|pd-?1"), (3, r"hot/cold|cold tumor|t-cell infiltration")],
        "L30": [(1, r"antibody.drug conjugate|adc|vedotin"), (2, r"pancreatic|pert"),
                (3, r"lysosomal|\blsd\b"), (4, r"botox|botulinum|therapeutic toxins")],
        "L31": [(3, r"\bsirna\b|rnai|interference|\brisc\b|viral vectors"),
                (2, r"splice switch|translational repression|rnase h|\bgapmer\b"),
                (1, r"hybridization|antisense")],
        "L32": [(1, r"expression of a specific gene|inheritance patterns|chromosomes|genetic variants|molecular genetics terms"),
                (2, r"sickle cell anemia, vaso-occlusive|define the following new terms"),
                (3, r"hemoglobin|\bhbf\b")],
        "L33": [(1, r"packag|histone.{0,30}octamer"), (2, r"three levels|chromatin remodeling|histone modification"),
                (3, r"hydroxyurea"), (4, r"pluripotent|progenitor|differentiated cells"),
                (5, r"allogenic|allogeneic|autologous|two major challenges|permanen")],
    }
    matches = [n for n, pattern in selectors[lecture] if re.search(pattern, text, re.I)]
    if not matches:
        matches = [n for n, pattern in selectors[lecture] if re.search(pattern, prompt, re.I)]
    return [f"{lecture}-LO{n}" for n in matches or [1]]


def align(course, number, key_objective, stem):
    if course == "principles-of-drug-action-ii":
        lecture = next(lecture for lecture, end in PDA_SECTIONS if number <= end)
        source_ids = re.findall(r"\bL\d{2}-[A-Z]\d+(?=:)", key_objective)
        objectives = [objective for item in source_ids for objective in PDA["OBJECTIVE_MAP"][item]]
        require(all(item.startswith(lecture) for item in source_ids), f"PDA Q{number}: objective outside its section")
    elif course == "pharmaceutical-biotechnology":
        lectures = set(re.findall(r"Lecture\s+(\d+)\s+LO", key_objective, re.I))
        require(len(lectures) == 1, f"Biotech Q{number}: expected exactly one lecture, got {lectures}")
        lecture = "L" + lectures.pop()
        require(lecture in BIO_QUOTAS, f"Biotech Q{number}: removed lecture {lecture}")
        objectives = biotech_objectives(lecture, key_objective, stem)
    else:
        source_ids = PRACTICE_OBJ.findall(key_objective)
        require(source_ids, f"PP III Q{number}: objective missing")
        lecture = source_ids[0].split("-")[0]
        objectives = ["TOP-DRUGS" if item.startswith("TOP-DRUGS") else item for item in source_ids]
    require(objectives, f"{course}, Q{number}: objective missing")
    return lecture, list(dict.fromkeys(objectives))


def fields_for(printed, variants):
    number = re.fullmatch(r"([\d,.]+)\s*(.*)", printed)
    if not number:
        return [{"id": "response", "label": "Answer", "unit": "", "expected": printed, "accepted": variants}]
    value, units = number.groups()
    precision = len(value.split(".")[1]) if "." in value else 0
    return [{
        "id": "response", "label": "Answer", "unit": units, "expected": value, "decimals": precision,
        "exactPrecision": True, "accepted": list(dict.fromkeys(variants)),
    }]


def grid_from(pdf, course):
    text = "\n".join(page.get_text() for page in pdf)
    if course == "principles-of-drug-action-ii":
        raw = text.split("Appendix A", 1)[1].split("Appendix B", 1)[0]
        return {int(n): choice for n, choice in re.findall(r"(?m)^(\d{1,2})\s*\n([A-E])$", raw)}
    if course == "pharmacy-practice-iii":
        raw = text.split("QUICK-REFERENCE ANSWER GRID", 1)[1]
        raw = re.split(r"(?m)^1\.\s", raw, maxsplit=1)[0]
        return {int(n): choice.strip() for n, choice in re.findall(r"(?m)^(\d{1,2})\s*\n([^\n]+)$", raw)}
    return None


def figures_for(pdf, paper, office, prefix):
    result = defaultdict(list)
    for physical, page in enumerate(pdf, 1):
        if physical > paper[-1].page:
            break
        headings = []
        for line in page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT)["blocks"]:
            for row in line.get("lines", []):
                row_text = "".join(span["text"] for span in row["spans"]).strip()
                match = QUESTION.fullmatch(row_text)
                if match:
                    n = int(match[1])
                    if 1 <= n <= len(paper) and paper[n - 1].page == physical:
                        headings.append((row["bbox"][1], n))
        for rect in page.get_image_info():
            area = pymupdf.Rect(rect["bbox"])
            if area.width < 66 or area.height < 48:
                continue
            before = [heading for heading in headings if heading[0] <= area.y0 + 1]
            if before:
                number = max(before)[1]
            else:
                number = max((n for n, block in enumerate(paper, 1) if block.page < physical), default=0)
            require(number, f"{pdf.name}: unassigned original figure, page {physical}")
            ident = f"{prefix}-q{number:02}-figure-{len(result[number]) + 1}"
            clip = (area + (-3, -3, 3, 3)) & page.rect
            crop = page.get_pixmap(matrix=pymupdf.Matrix(2, 2), clip=clip)
            from PIL import Image
            Image.frombytes("RGB", (crop.width, crop.height), crop.samples).save(
                office / f"{ident}.webp", "WEBP", lossless=True
            )
            result[number].append({
                "id": ident, "alt": f"Original structure figure for question {number}",
                "documentId": prefix[prefix.index("mock-"):], "page": physical,
                "image": f"/finals/figures/{ident}.webp",
            })
    return result


def key_sections(course, lines, location):
    divider = r"^Answer:\s*([A-E])\s*Rationale:\s*" if course == "principles-of-drug-action-ii" else (
        r"^Correct answer:\s*([A-E])\s*\nRationale:\s*" if course == "pharmaceutical-biotechnology" else
        r"^Correct Answer:\s*([\s\S]+?)\nRationale:\s*"
    )
    raw = "\n".join(lines)
    parts = re.split(divider, raw, flags=re.M, maxsplit=1)
    require(len(parts) == 3, f"{location}: unrecognized answer")
    lead, answer, after = parts
    rationale, tail = after.split("Learning Objective(s):", 1)
    objective, ref = re.split(r"\nStudy(?: Reference)?:", tail, maxsplit=1)
    return lead.splitlines(), prose(answer), prose(rationale), prose(objective), prose(ref)


def read_course(slug, metadata, base, output, figure_dir):
    folder, prefix, count = metadata
    root = base / folder / "Final Exam"
    catalog = json.loads((ROOT / "data" / f"{slug}.json").read_text())
    docs = {doc["id"]: doc for doc in catalog["documents"]}
    ids = {obj["id"] for obj in catalog["objectives"]}
    new_documents, exams = [], {}
    if slug == "pharmacy-practice-iii":
        ids.update(f"L6-LO{number}" for number in range(1, 6))
        for suffix, identifier, kind in (
            ("Worksheet", "l6-pca-opioid-worksheet", "assignment"),
            ("Worksheet Answers", "l6-pca-opioid-worksheet-key", "assignment-key"),
        ):
            path = root / f"Lecture 6 - PCA & Opioid Conversions {suffix}.pdf"
            with pymupdf.open(path) as pdf:
                doc = document(pdf, path, root, identifier, kind, docs["l6-slides"]["group"])
                docs[identifier] = doc
                new_documents.append(doc)
    for version in range(1, 6):
        mock = f"mock-v{version}"
        stem = f"{prefix} Mock Exam V{version}"
        path = root / "Practice Exams" / f"{stem}.pdf"
        key_path = path.with_name(stem + " KEY.pdf")
        with pymupdf.open(path) as booklet, pymupdf.open(key_path) as key:
            paper, solutions = blocks(booklet, count), blocks(key, count, key=True)
            original = document(booklet, path, root, mock, "exam")
            answerkey = document(key, key_path, root, mock + "-key", "exam-key")
            new_documents.extend((original, answerkey))
            grid = grid_from(key, slug)
            require(grid is None or sorted(grid) == list(range(1, count + 1)), f"{stem}: incomplete quick answer grid")
            handle = {"principles-of-drug-action-ii": "pda", "pharmaceutical-biotechnology": "biotech",
                      "pharmacy-practice-iii": "pp3"}[slug] + "-" + mock
            original_figures = figures_for(booklet, paper, figure_dir, handle)
            items = []
            quotas = Counter()
            for number, (question, solution) in enumerate(zip(paper, solutions, strict=True), 1):
                context = f"{stem} Q{number}"
                book_stem, options, marks = read_prefix(question.lines, context)
                require(not marks, f"{context}: question booklet marks the correct choice")
                prefix_lines, answer_label, rationale, key_objective, ref = key_sections(slug, solution.lines, context)
                key_stem, key_options, marked = read_prefix(prefix_lines, context + " key")
                answer, _, aliases = answer_label.partition("| Also Acceptable:")
                answer = answer.strip()
                book_stem = re.split(r"\s*\(2\.5\s*pts\)\s*", book_stem, maxsplit=1)[0]
                key_stem = re.split(r"\s*\(2\.5\s*pts\)\s*", key_stem, maxsplit=1)[0]
                require(compare(book_stem) == compare(key_stem),
                        f"{context}: booklet and key stem differ: {book_stem!r} vs {key_stem!r}")
                require(list(map(compare, options)) == list(map(compare, key_options)),
                        f"{context}: booklet and key options differ: {options!r} vs {key_options!r}")
                require(not options or marked == [answer], f"{context}: selected option {marked} disagrees with {answer}")
                require(grid is None or compare(grid[number]) == compare(answer),
                        f"{context}: answer grid {(grid or {}).get(number)!r} disagrees with {answer}")
                lecture, objectives = align(slug, number, key_objective, book_stem)
                require(set(objectives) <= ids, f"{context}: undefined objectives {set(objectives) - ids}")
                refs = references(slug, lecture, ref, docs)
                require(refs and rationale, f"{context}: missing teaching citation or rationale ({ref!r})")
                quotas[lecture] += 1
                item = {
                    "id": f"{handle}-q{number:02}", "number": number, "stem": book_stem,
                    "options": options, "rationale": rationale, "objectiveIds": objectives,
                    "sources": [
                        source(original, question.page, f"Mock V{version} booklet · Q{number}"),
                        source(answerkey, solution.page, f"Mock V{version} answer key · Q{number}"),
                        *refs,
                    ],
                }
                if options:
                    item["answer"] = answer
                else:
                    item["fields"] = fields_for(answer, [alias.strip() for alias in aliases.split(", ") if alias.strip()])
                if number in original_figures:
                    item["figures"] = original_figures[number]
                items.append(item)
            expected = {
                "pharmaceutical-biotechnology": BIO_QUOTAS,
                "pharmacy-practice-iii": {**{f"L{i}": 5 for i in range(1, 7)}, "TOP": 10},
                "principles-of-drug-action-ii": dict(zip((prefix for prefix, _ in PDA_SECTIONS),
                    (end - start for (_, end), start in zip(PDA_SECTIONS, [0] + [e for _, e in PDA_SECTIONS[:-1]], strict=True)), strict=True)),
            }[slug]
            require(dict(quotas) == expected, f"{stem}: topic distribution {quotas} differs from {expected}")
            format_mix = sum("fields" in item for item in items)
            require(format_mix == (7 if slug == "pharmacy-practice-iii" else 0), f"{stem}: wrong response mix")
            exams[f"V{version + 5}"] = items
            print(f"{stem}: verified {len(items)} questions, {format_mix} written, "
                  f"{sum(len(v) for v in original_figures.values())} figures, {dict(quotas)}", flush=True)
    (output / f"{slug}.json").write_text(json.dumps({"documents": new_documents, "exams": exams}, ensure_ascii=False, indent=2) + "\n")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="P2 Fall course-materials directory")
    parser.add_argument("output", type=Path, help="Directory for catalog supplements")
    parser.add_argument("--course", choices=tuple(COURSES))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    figure_dir = ROOT / "public/finals/figures"
    for slug, metadata in COURSES.items():
        if args.course is None or args.course == slug:
            read_course(slug, metadata, args.source, args.output, figure_dir)


if __name__ == "__main__":
    main()
