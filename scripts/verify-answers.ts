import assert from "node:assert/strict";
import { canonicalizeUnit, fieldCorrect } from "../lib/finals/answers";
import type { WrittenField } from "../lib/finals/types";

function numericField(
  unit: string,
  expected: string,
  decimals = 2,
  extra: Partial<WrittenField> = {},
): WrittenField {
  return { id: "test", label: "Test", unit, expected, decimals, ...extra };
}

// 1. Canonical unit probes (all 20 variants + reciprocal / alias / multiplication forms)
const aucField = numericField("mg·h/L", "480", 0);
for (const variant of [
  "480 mg*hr/L",
  "480 mg·hr/L",
  "480 mg*h/L",
  "480 mg hr/L",
  "480 mg·h/L",
  "480 mg×hr/L",
  "480 mg h/L",
  "480mg*hr/L",
]) {
  assert.ok(
    fieldCorrect(aucField, variant),
    `Expected AUC variant "${variant}" to pass for mg·h/L`,
  );
}

const rateField = numericField("h⁻¹", "0.125", 3);
for (const variant of [
  "0.125 hr^-1",
  "0.125 h^-1",
  "0.125 /hr",
  "0.125 1/h",
  "0.125 h⁻¹",
  "0.125 /h",
  "0.125/hr",
  "0.125 1/hr",
  "0.125 hr⁻¹",
]) {
  assert.ok(
    fieldCorrect(rateField, variant),
    `Expected rate variant "${variant}" to pass for h⁻¹`,
  );
}

const rateAsciiField = numericField("hr^-1", "0.125", 3);
for (const variant of [
  "0.125 h⁻¹",
  "0.125 /hr",
  "0.125 1/h",
  "0.125 /h",
  "0.125 h^-1",
]) {
  assert.ok(
    fieldCorrect(rateAsciiField, variant),
    `Expected rate variant "${variant}" to pass for hr^-1`,
  );
}

const clearanceField = numericField("L/hr", "2.07", 2);
for (const variant of [
  "2.07 L/hr",
  "2.07 L/h",
  "2.07 L/hrs",
  "2.07 L/hours",
  "2.07 L·h⁻¹",
]) {
  assert.ok(
    fieldCorrect(clearanceField, variant),
    `Expected clearance variant "${variant}" to pass for L/hr`,
  );
}

const timeField = numericField("hr", "6.5", 1);
for (const variant of ["6.5 hr", "6.5 h", "6.5 hrs", "6.5 hours", "6.5 hour"]) {
  assert.ok(
    fieldCorrect(timeField, variant),
    `Expected time variant "${variant}" to pass for hr`,
  );
}

const aumcField = numericField("mg·h²/L", "120", 0);
for (const variant of [
  "120 mg*hr^2/L",
  "120 mg·hr²/L",
  "120 mg·h²/L",
  "120 mg*h^2/L",
  "120 mg hr^2/L",
  "120 mg hr²/L",
]) {
  assert.ok(
    fieldCorrect(aumcField, variant),
    `Expected AUMC variant "${variant}" to pass for mg·h²/L`,
  );
}

const gramField = numericField("grams", "126", 0);
for (const variant of ["126 grams", "126 g", "126 gram", "126 gm"]) {
  assert.ok(
    fieldCorrect(gramField, variant),
    `Expected mass variant "${variant}" to pass for grams`,
  );
}

const dayField = numericField("mg/day", "500", 0);
for (const variant of ["500 mg/day", "500 mg/days", "500 mg/d"]) {
  assert.ok(
    fieldCorrect(dayField, variant),
    `Expected daily dose variant "${variant}" to pass for mg/day`,
  );
}

const minField = numericField("mL/min", "85", 0);
for (const variant of ["85 mL/min", "85 mL/minutes", "85 mL/minute"]) {
  assert.ok(
    fieldCorrect(minField, variant),
    `Expected minute rate variant "${variant}" to pass for mL/min`,
  );
}

// 2. Clinical suffix units preserved via case-folded whitespace normalization
assert.equal(canonicalizeUnit("mg IV q12h"), "mg iv q12h");
assert.equal(canonicalizeUnit("mg PE"), "mg pe");
assert.equal(canonicalizeUnit("mg MME"), "mg mme");
assert.equal(canonicalizeUnit("%"), "%");
assert.equal(canonicalizeUnit("fraction"), "fraction");
assert.equal(canonicalizeUnit("unitless"), "unitless");

assert.ok(
  fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q12h"),
);
assert.ok(
  fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg   iv  q12h"),
);
assert.ok(
  !fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q24h"),
);
assert.ok(
  !fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg*IV*q12h"),
);
assert.ok(fieldCorrect(numericField("mg PE", "200", 0), "200 mg pe"));
assert.ok(fieldCorrect(numericField("mg MME", "128", 0), "128 mg mme"));
assert.ok(!fieldCorrect(numericField("mg MME", "128", 0), "128 mg"));
assert.ok(fieldCorrect(numericField("%", "58.1", 1), "58.1%"));
assert.ok(fieldCorrect(numericField("%", "58.1", 1), "58.1 %"));
assert.ok(fieldCorrect(numericField("fraction", "0.75", 2), "0.75 fraction"));
assert.ok(fieldCorrect(numericField("unitless", "1.2", 1), "1.2 unitless"));

// 3. Incompatible units and cross-scale conversions remain rejected
assert.ok(!fieldCorrect(clearanceField, "2.07 mg/L"));
assert.ok(!fieldCorrect(aucField, "480 mg/L"));
assert.ok(!fieldCorrect(aumcField, "120 mg*hr/L"));
assert.ok(!fieldCorrect(gramField, "1000 mg"));
assert.ok(!fieldCorrect(numericField("g", "1", 0), "1000 mg"));
assert.ok(!fieldCorrect(numericField("h", "1", 0), "60 min"));
assert.ok(!fieldCorrect(rateField, "0.125 h"));
assert.ok(!fieldCorrect(clearanceField, "2.07 L/min"));
assert.ok(!fieldCorrect(numericField("", "7.9", 1), "7.9 mg"));

// 4. Symmetric half-ULP tolerance (positive and negative mirrors)
assert.ok(fieldCorrect(clearanceField, "2.065"));
assert.ok(fieldCorrect(clearanceField, "2.075"));
assert.ok(fieldCorrect(clearanceField, "2.0728197"));
assert.ok(!fieldCorrect(clearanceField, "2.0649"));
assert.ok(!fieldCorrect(clearanceField, "2.0751"));
assert.ok(!fieldCorrect(clearanceField, "2.08"));

const negativeField = numericField("L/hr", "-2.07", 2);
assert.ok(fieldCorrect(negativeField, "-2.065"));
assert.ok(fieldCorrect(negativeField, "-2.075"));
assert.ok(!fieldCorrect(negativeField, "-2.0649"));
assert.ok(!fieldCorrect(negativeField, "-2.0751"));

const intField = numericField("mg", "100", 0);
assert.ok(fieldCorrect(intField, "99.5"));
assert.ok(fieldCorrect(intField, "100.5"));
assert.ok(!fieldCorrect(intField, "99.49"));
assert.ok(!fieldCorrect(intField, "100.51"));

// 5. exactPrecision requires exact Decimal.equals after unit stripping
const exactField = numericField("grams", "126", 0, { exactPrecision: true });
assert.ok(fieldCorrect(exactField, "126"));
assert.ok(fieldCorrect(exactField, "126 g"));
assert.ok(fieldCorrect(exactField, "126.0 grams"));
assert.ok(!fieldCorrect(exactField, "126.4"));
assert.ok(!fieldCorrect(exactField, "125.6 g"));

// 6. Existing behaviors: commas, scientific notation, non-numeric, accepted aliases, verify-pk-finals L49-L55
assert.ok(fieldCorrect(numericField("mg", "1234.56", 2), "1,234.56"));
assert.ok(fieldCorrect(numericField("mg", "1234.56", 2), "1,234.56 mg"));
assert.ok(fieldCorrect(clearanceField, "2.07e0"));
assert.ok(fieldCorrect(clearanceField, "2.07e0 L/h"));
assert.ok(
  fieldCorrect(
    {
      ...clearanceField,
      expected: "yes",
      accepted: ["True"],
      decimals: undefined,
    },
    " TRUE ",
  ),
);
assert.ok(
  fieldCorrect(
    numericField("mg", "500", 0, { accepted: ["500 mg/day"] }),
    "500mg/day",
  ),
);
assert.ok(!fieldCorrect(clearanceField, "not a number"));
assert.ok(!fieldCorrect(clearanceField, ""));

console.log(
  "Verified canonical pharmacy unit normalization, clinical suffixes, incompatible unit rejection, and symmetric half-ULP tolerance.",
);
