import assert from "node:assert/strict";
import {
  compareCardAnswer,
  normalizeAnswerText,
  stripBasicMarkdown,
} from "../lib/finals/card-diff";

// 1. Exact matches and whitespace normalization
{
  const exact = compareCardAnswer("Lisinopril", "Lisinopril");
  assert.equal(exact.exactMatch, true);
  assert.equal(exact.granularity, "char");
  assert.deepEqual(exact.segments, [{ kind: "match", text: "Lisinopril" }]);
  assert.deepEqual(exact.typedSegments, [{ kind: "match", text: "Lisinopril" }]);
  assert.deepEqual(exact.expectedSegments, [{ kind: "match", text: "Lisinopril" }]);

  const ws = compareCardAnswer("  ACE   inhibitor \n ", "ACE inhibitor");
  assert.equal(ws.exactMatch, true);
  assert.equal(ws.typedText, "ACE inhibitor");
  assert.equal(ws.expectedText, "ACE inhibitor");
}

// 2. Case-insensitive normalization for drug names and pharmacokinetic formulas
{
  const drugCase = compareCardAnswer(
    "lipitor - hmg-coa reductase inhibitor",
    "Lipitor - HMG-CoA reductase inhibitor",
  );
  assert.equal(drugCase.exactMatch, true);
  assert.deepEqual(drugCase.expectedSegments, [
    { kind: "match", text: "Lipitor - HMG-CoA reductase inhibitor" },
  ]);

  const formula = compareCardAnswer(
    "t_1/2 = 0.693 / ke",
    "`t_1/2 = 0.693 / ke`",
  );
  assert.equal(formula.exactMatch, true);
  assert.equal(formula.expectedText, "t_1/2 = 0.693 / ke");

  const cmax = compareCardAnswer("C_max increases", "**C_max** increases");
  assert.equal(cmax.exactMatch, true);
  assert.equal(cmax.expectedText, "C_max increases");
}

// 3. Spelling typos produce match, extra, and missing segments
{
  const typo = compareCardAnswer(
    "Zestril - ACE inhibiter",
    "Zestril - ACE inhibitor (blocks conversion of angiotensin I to II)",
  );
  assert.equal(typo.exactMatch, false);
  assert.equal(typo.granularity, "char");
  assert.ok(
    typo.segments.some((s) => s.kind === "match" && s.text.includes("Zestril - ACE inhibit")),
    "expected shared prefix to match",
  );
  assert.ok(
    typo.typedSegments.some((s) => s.kind === "extra" && s.text === "e"),
    "expected typo character 'e' to be marked extra",
  );
  assert.ok(
    typo.expectedSegments.some((s) => s.kind === "missing" && s.text.includes("o")),
    "expected missing character 'o' to be marked missing",
  );
  assert.ok(
    typo.expectedSegments.some(
      (s) => s.kind === "missing" && s.text.includes("blocks conversion of angiotensin I to II"),
    ),
    "expected omitted suffix to be marked missing",
  );
}

// 4. Missing words and extra characters
{
  const missingWord = compareCardAnswer("Blocks conversion", "Blocks rapid conversion");
  assert.equal(missingWord.exactMatch, false);
  assert.equal(
    missingWord.expectedSegments
      .filter((s) => s.kind === "missing")
      .map((s) => s.text)
      .join("")
      .trim(),
    "rapid",
  );

  const extraChars = compareCardAnswer("Atorvastatinn", "Atorvastatin");
  assert.equal(extraChars.exactMatch, false);
  assert.deepEqual(extraChars.typedSegments, [
    { kind: "match", text: "Atorvastatin" },
    { kind: "extra", text: "n" },
  ]);
  assert.deepEqual(extraChars.expectedSegments, [
    { kind: "match", text: "Atorvastatin" },
  ]);
}

// 5. Markdown stripping
{
  const md = [
    "## Mechanism",
    "- **Irreversible** _COX-1/COX-2_ inhibitor",
    "- See [Pharmacology Notes](/courses/pda) and `aspirin`",
    "> Decreases $TXA_2$ synthesis",
  ].join("\n");
  const stripped = normalizeAnswerText(md);
  assert.equal(
    stripped,
    "Mechanism Irreversible COX-1/COX-2 inhibitor See Pharmacology Notes and aspirin Decreases TXA_2 synthesis",
  );

  const mdMatch = compareCardAnswer(
    "irreversible cox-1/cox-2 inhibitor",
    "**Irreversible** *COX-1/COX-2* inhibitor",
  );
  assert.equal(mdMatch.exactMatch, true);

  assert.equal(stripBasicMarkdown("~~old~~ **new**"), "old new");
}

// 6. Long multi-line answers fall back cleanly to word-level diffing
{
  const longExpected = [
    "1. First-order elimination removes a constant fraction of drug per unit time.",
    "2. Half-life is independent of dose and plasma concentration.",
    "3. Clearance remains constant across therapeutic concentrations.",
  ].join("\n");
  const longTyped =
    "First-order elimination removes a constant amount of drug per unit time. Half-life is independent of dose and plasma concentration.";
  const diff = compareCardAnswer(longTyped, longExpected);
  assert.equal(diff.exactMatch, false);
  assert.equal(diff.granularity, "word");
  assert.ok(
    diff.typedSegments.some((s) => s.kind === "extra" && s.text.includes("amount")),
    "expected wrong word 'amount' to be marked extra",
  );
  assert.ok(
    diff.expectedSegments.some((s) => s.kind === "missing" && s.text.includes("fraction")),
    "expected omitted word 'fraction' to be marked missing",
  );
  assert.ok(
    diff.expectedSegments.some(
      (s) => s.kind === "missing" && s.text.includes("Clearance"),
    ),
    "expected omitted third sentence to be marked missing",
  );
}

// 7. Empty input edge cases
{
  const emptyTyped = compareCardAnswer("", "Metoprolol");
  assert.equal(emptyTyped.exactMatch, false);
  assert.deepEqual(emptyTyped.typedSegments, []);
  assert.deepEqual(emptyTyped.expectedSegments, [{ kind: "missing", text: "Metoprolol" }]);

  const bothEmpty = compareCardAnswer("   ", "  ");
  assert.equal(bothEmpty.exactMatch, true);
  assert.deepEqual(bothEmpty.segments, []);
}

console.log("verify-card-diff: all assertions passed");
