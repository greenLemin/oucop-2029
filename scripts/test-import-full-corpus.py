"""Unit tests for clean_text NUL byte sanitization in scripts/import-full-corpus.py."""

import importlib.util
from pathlib import Path
import sys
import types
import unittest


def load_import_full_corpus():
    script_path = Path(__file__).resolve().parent / "import-full-corpus.py"
    if "pypdf" not in sys.modules:
        stub = types.ModuleType("pypdf")
        stub.PdfReader = object
        sys.modules["pypdf"] = stub
    spec = importlib.util.spec_from_file_location("import_full_corpus", script_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


import_full_corpus = load_import_full_corpus()
clean_text = import_full_corpus.clean_text


class CleanTextNulByteTests(unittest.TestCase):
    def test_replaces_nul_bytes_with_space_between_words(self):
        raw = "Vancomycin\x00clearance\x00rate"
        cleaned = clean_text(raw, keep_columns=True)
        self.assertNotIn("\x00", cleaned)
        self.assertEqual(cleaned, "Vancomycin clearance rate")

    def test_preserves_column_spacing_with_nul_bytes(self):
        raw = "Drug\x00Name   Half-life   Route\nVancomycin   6\x00h   IV"
        cleaned = clean_text(raw, keep_columns=True)
        self.assertNotIn("\x00", cleaned)
        self.assertEqual(
            cleaned,
            "Drug Name | Half-life | Route\nVancomycin | 6 h | IV",
        )

    def test_collapses_spaces_when_keep_columns_is_false(self):
        raw = "Formula\x00A   =   Cl\x00*\x00Css"
        cleaned = clean_text(raw, keep_columns=False)
        self.assertNotIn("\x00", cleaned)
        self.assertEqual(cleaned, "Formula A = Cl * Css")

    def test_drops_nul_only_lines(self):
        raw = "Header\n\x00\x00\x00\nBody text"
        cleaned = clean_text(raw, keep_columns=True)
        self.assertNotIn("\x00", cleaned)
        self.assertEqual(cleaned, "Header\nBody text")

    def test_preserves_clean_text_and_bullet_translation(self):
        raw = "\uf0b7 First item   Second column\nContact test@example.com"
        cleaned = clean_text(raw, keep_columns=True)
        self.assertEqual(
            cleaned,
            "• First item | Second column\nContact [email omitted]",
        )


if __name__ == "__main__":
    unittest.main()
