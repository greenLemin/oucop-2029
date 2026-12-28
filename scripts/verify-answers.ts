import assert from "node:assert/strict";
import { canonicalizeUnit, fieldCorrect } from "../lib/finals/answers";
import type { WrittenField } from "../lib/finals/types";

function numericField(unit: string, expected: string, decimals = 2, extra: Partial<WrittenField> = {}): WrittenField {
  return { id: "test", label: "Test", unit, expected, decimals, ...extra };
}

// 1. Canonical unit probes (all 20 variants + reciprocal / alias / multiplication forms)
const aucField = numericField("mg·h/L", "480", 0);
for (const variant of ["480 mg*hr/L", "480 mg·hr/L", "480 mg*h/L", "480 mg hr/L", "480 mg·h/L", "480 mg×hr/L", "480 mg h/L", "480mg*hr/L"]) {
  assert.ok(fieldCorrect(aucField, variant), `Expected AUC variant "${variant}" to pass for mg·h/L`);
}

const rateField = numericField("h⁻¹", "0.125", 3);
for (const variant of ["0.125 hr^-1", "0.125 h^-1", "0.125 /hr", "0.125 1/h", "0.125 h⁻¹", "0.125 /h", "0.125/hr", "0.125 1/hr", "0.125 hr⁻¹"]) {
  assert.ok(fieldCorrect(rateField, variant), `Expected rate variant "${variant}" to pass for h⁻¹`);
}

const rateAsciiField = numericField("hr^-1", "0.125", 3);
for (const variant of ["0.125 h⁻¹", "0.125 /hr", "0.125 1/h", "0.125 /h", "0.125 h^-1"]) {
  assert.ok(fieldCorrect(rateAsciiField, variant), `Expected rate variant "${variant}" to pass for hr^-1`);
}

const clearanceField = numericField("L/hr", "2.07", 2);
for (const variant of ["2.07 L/hr", "2.07 L/h", "2.07 L/hrs", "2.07 L/hours", "2.07 L·h⁻¹"]) {
  assert.ok(fieldCorrect(clearanceField, variant), `Expected clearance variant "${variant}" to pass for L/hr`);
}

const timeField = numericField("hr", "6.5", 1);
for (const variant of ["6.5 hr", "6.5 h", "6.5 hrs", "6.5 hours", "6.5 hour"]) {
  assert.ok(fieldCorrect(timeField, variant), `Expected time variant "${variant}" to pass for hr`);
}

const aumcField = numericField("mg·h²/L", "120", 0);
for (const variant of ["120 mg*hr^2/L", "120 mg·hr²/L", "120 mg·h²/L", "120 mg*h^2/L", "120 mg hr^2/L", "120 mg hr²/L"]) {
  assert.ok(fieldCorrect(aumcField, variant), `Expected AUMC variant "${variant}" to pass for mg·h²/L`);
}

const gramField = numericField("grams", "126", 0);
for (const variant of ["126 grams", "126 g", "126 gram", "126 gm"]) {
  assert.ok(fieldCorrect(gramField, variant), `Expected mass variant "${variant}" to pass for grams`);
}

const dayField = numericField("mg/day", "500", 0);
for (const variant of ["500 mg/day", "500 mg/days", "500 mg/d"]) {
  assert.ok(fieldCorrect(dayField, variant), `Expected daily dose variant "${variant}" to pass for mg/day`);
}

const minField = numericField("mL/min", "85", 0);
for (const variant of ["85 mL/min", "85 mL/minutes", "85 mL/minute"]) {
  assert.ok(fieldCorrect(minField, variant), `Expected minute rate variant "${variant}" to pass for mL/min`);
}

// 2. Clinical suffix units preserved via case-folded whitespace normalization
assert.equal(canonicalizeUnit("mg IV q12h"), "mg iv q12h");
assert.equal(canonicalizeUnit("mg PE"), "mg pe");
assert.equal(canonicalizeUnit("mg MME"), "mg mme");
assert.equal(canonicalizeUnit("%"), "%");
assert.equal(canonicalizeUnit("fraction"), "fraction");
assert.equal(canonicalizeUnit("unitless"), "unitless");

assert.ok(fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q12h"));
assert.ok(fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg   iv  q12h"));
assert.ok(!fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q24h"));
assert.ok(!fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg*IV*q12h"));
assert.ok(fieldCorrect(numericField("mg PE", "200", 0), "200 mg pe"));
assert.ok(fieldCorrect(numericField("mg MME", "128", 0), "128 mg mme"));
assert.ok(!fieldCorrect(numericField("mg MME", "128", 0), "128 mg"));
assert.ok(fieldCorrect(numericField("%", "58.1", 1), "58.1%"));
assert.ok(fieldCorrect(numericField("%", "58.1", 1), "58.1 %"));
assert.ok(fieldCorrect(numericField("fraction", "0.75", 2), "0.75 fraction"));
assert.ok(fieldCorrect(numericField("unitless", "1.2", 1), "1.2 unitless"));

// 2b. Parse-failure fallback and algebraic dosing/time singular aliases
assert.equal(canonicalizeUnit("MME/day"), "mme/d");
assert.equal(canonicalizeUnit("applications/day"), "application/d");
assert.equal(canonicalizeUnit("mg/day PO"), "mg/d po");
assert.equal(canonicalizeUnit("units/kg/day"), "unit/d/kg");
assert.equal(canonicalizeUnit("mg IV q12 hr"), "mg iv q12h");
assert.equal(canonicalizeUnit("mg / day PO"), "mg/d po");
assert.equal(canonicalizeUnit("units / kg / day"), "unit/d/kg");
assert.equal(canonicalizeUnit("applications / days"), "application/d");
assert.ok(fieldCorrect(numericField("MME/day", "1000", 0), "1000 MME/day"));
assert.ok(fieldCorrect(numericField("applications/day", "3", 0), "3 applications/day"));
assert.ok(fieldCorrect(numericField("mg/day PO", "100", 0), "100 mg/day PO"));
assert.ok(fieldCorrect(numericField("mg/day PO", "100", 0), "100 mg/d po"));
assert.ok(fieldCorrect(numericField("units/kg/day", "0.1", 1), "0.1 units/kg/day"));
assert.ok(fieldCorrect(numericField("mg IV q12 hr", "500", 0), "500 mg IV q12 hr"));
assert.ok(fieldCorrect(numericField("mg IV q12 hr", "500", 0), "500 mg iv q12 h"));
assert.ok(!fieldCorrect(numericField("mg IV q12 hr", "500", 0), "500 mg iv q12 min"));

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
assert.ok(fieldCorrect({ ...clearanceField, expected: "yes", accepted: ["True"], decimals: undefined }, " TRUE "));
assert.ok(fieldCorrect(numericField("mg", "500", 0, { accepted: ["500 mg/day"] }), "500mg/day"));
assert.ok(!fieldCorrect(clearanceField, "not a number"));
assert.ok(!fieldCorrect(clearanceField, ""));

// 6b. Non-numeric written text: compound terms, Unicode dashes, dotted acronyms, and numeric-sign/decimal edge cases
function textField(expected: string, accepted?: string[]): WrittenField {
  return { id: "text", label: "Text", unit: "", expected, accepted, decimals: undefined };
}

const firstPassField = textField("first-pass CYP3A4 extraction", [
  "reduced first-pass CYP3A4 extraction",
  "first-pass metabolism",
  "reduced first-pass metabolism",
]);
for (const variant of [
  "first pass CYP3A4 extraction",
  "first-pass CYP3A4 extraction",
  "first–pass CYP3A4 extraction",
  "first—pass CYP3A4 extraction",
  "first−pass CYP3A4 extraction",
  "first pass metabolism",
  "reduced first pass metabolism",
  "reduced first–pass metabolism",
]) {
  assert.ok(fieldCorrect(firstPassField, variant), `Expected first-pass variant "${variant}" to pass`);
}

const comboDrugField = textField("Nirmatrelvir/ritonavir");
for (const variant of [
  "Nirmatrelvir-ritonavir",
  "Nirmatrelvir ritonavir",
  "Nirmatrelvir–ritonavir",
  "nirmatrelvir/ritonavir",
  "Nirmatrelvir + ritonavir",
  "nirmatrelvir + ritonavir",
  "Nirmatrelvir  +  ritonavir",
]) {
  assert.ok(fieldCorrect(comboDrugField, variant), `Expected combo drug variant "${variant}" to pass`);
}
assert.ok(
  fieldCorrect(textField("Tenofovir/emtricitabine/dolutegravir"), "Tenofovir + emtricitabine + dolutegravir"),
  'Expected 3-drug "+" combo to match slash-delimited canonical form',
);

const receptorField = textField("beta-2");
for (const variant of ["beta 2", "beta2", "beta–2", "beta—2", "β-2", "β2", "β 2", "Β-2"]) {
  assert.ok(fieldCorrect(receptorField, variant), `Expected receptor variant "${variant}" to pass`);
}

// Greek receptor letter folding (α, β, γ, δ, κ, μ / µ)
assert.ok(fieldCorrect(textField("alpha-1 blocker"), "α-1 blocker"));
assert.ok(fieldCorrect(textField("alpha-1 blocker"), "Α-1 blocker"));
assert.ok(fieldCorrect(textField("α-1 blocker"), "alpha-1 blocker"));
assert.ok(fieldCorrect(textField("alpha-1 blocker"), "α1 blocker"));
assert.ok(fieldCorrect(textField("gamma-aminobutyric acid"), "γ-aminobutyric acid"));
assert.ok(fieldCorrect(textField("delta-opioid"), "δ-opioid"));
assert.ok(fieldCorrect(textField("kappa-opioid"), "κ-opioid"));
assert.ok(fieldCorrect(textField("mu-opioid"), "μ-opioid"));
assert.ok(fieldCorrect(textField("mu-opioid"), "µ-opioid"));
assert.ok(fieldCorrect(textField("mu-opioid"), "Μ-opioid"));

// Attached ion charges and numeric signs remain distinct while spaced ion-pair '+' separators fold
assert.ok(!fieldCorrect(textField("Na+"), "Na"), 'Expected "Na" not to match "Na+"');
assert.ok(!fieldCorrect(textField("Ca2+"), "Ca2"), 'Expected "Ca2" not to match "Ca2+"');
assert.ok(!fieldCorrect(textField("K+"), "K"), 'Expected "K" not to match "K+"');
assert.ok(!fieldCorrect(textField("CD4+"), "CD4"), 'Expected "CD4" not to match "CD4+"');
assert.ok(fieldCorrect(textField("Na+-K+"), "Na+ + K+"));
assert.ok(fieldCorrect(textField("Na+-K+"), "Na⁺ + K⁺"));
assert.ok(fieldCorrect(textField("Ca2+/Mg2+"), "Ca2+ + Mg2+"));
assert.ok(!fieldCorrect(textField("+5"), "5"), 'Expected "5" not to match "+5"');
assert.ok(!fieldCorrect(textField("change + 5%"), "change 5%"), 'Expected "change 5%" not to match "change + 5%"');

const acronymField = textField("IBW", ["ideal body weight"]);
for (const variant of ["I.B.W.", "I.B.W", "i.b.w.", "I. B. W.", "IBW"]) {
  assert.ok(fieldCorrect(acronymField, variant), `Expected dotted acronym "${variant}" to pass for IBW`);
}

const negTextField = textField("-5");
assert.ok(fieldCorrect(negTextField, "-5"));
assert.ok(fieldCorrect(negTextField, "−5"));
assert.ok(!fieldCorrect(negTextField, "5"), 'Expected "5" not to match "-5"');

const negDecimalTextField = textField("-0.5");
assert.ok(fieldCorrect(negDecimalTextField, "-0.5"));
assert.ok(fieldCorrect(negDecimalTextField, "−0.5"));
assert.ok(!fieldCorrect(negDecimalTextField, "0.5"), 'Expected "0.5" not to match "-0.5"');
assert.ok(!fieldCorrect(negDecimalTextField, "-05"), 'Expected "-05" not to match "-0.5"');

const leadingDecimalNegField = textField("-.5");
assert.ok(fieldCorrect(leadingDecimalNegField, "-.5"));
assert.ok(!fieldCorrect(leadingDecimalNegField, ".5"), 'Expected ".5" not to match "-.5"');
assert.ok(!fieldCorrect(leadingDecimalNegField, "-5"), 'Expected "-5" not to match "-.5"');

const decimalTextField = textField("1.5");
assert.ok(fieldCorrect(decimalTextField, "1.5"));
assert.ok(!fieldCorrect(decimalTextField, "15"), 'Expected "15" not to match "1.5"');

const leadingDecimalField = textField(".5");
assert.ok(fieldCorrect(leadingDecimalField, ".5"));
assert.ok(!fieldCorrect(leadingDecimalField, "5"), 'Expected "5" not to match ".5"');

const signedPhraseField = textField("change -5%");
assert.ok(fieldCorrect(signedPhraseField, "change -5%"));
assert.ok(!fieldCorrect(signedPhraseField, "change 5%"), 'Expected "change 5%" not to match "change -5%"');

const phField = textField("pH 7.4");
assert.ok(fieldCorrect(phField, "pH7.4"));
assert.ok(!fieldCorrect(phField, "pH 74"), 'Expected "pH 74" not to match "pH 7.4"');

// Additional PR #328 intent: ion exchangers, chemical names, digit-prefixed & cytokine names
for (const variant of ["Na⁺-K⁺", "Na+ K+", "Na+–K+", "na+k+"]) {
  assert.ok(fieldCorrect(textField("Na+-K+"), variant), `Expected ion pair variant "${variant}" to pass`);
}
for (const variant of ["N acetyl L cysteine", "N-acetyl L-cysteine", "N–acetyl–L–cysteine", "nacetylLcysteine"]) {
  assert.ok(fieldCorrect(textField("N-acetyl-L-cysteine"), variant), `Expected NAC variant "${variant}" to pass`);
}
for (const variant of ["5 HT3", "5HT3", "5–HT3", "5-HT₃"]) {
  assert.ok(fieldCorrect(textField("5-HT3"), variant), `Expected 5-HT3 variant "${variant}" to pass`);
}
for (const variant of ["IL 6", "IL6", "IL–6", "il—6"]) {
  assert.ok(fieldCorrect(textField("IL-6"), variant), `Expected IL-6 variant "${variant}" to pass`);
}
assert.ok(fieldCorrect(textField("IBW (kg)"), "I.B.W. (kg)"));

// Scientific notation: preserve negative exponent signs
assert.ok(fieldCorrect(textField("1e-5"), "1e-5"));
assert.ok(fieldCorrect(textField("1e-5"), "1e- 5"));
assert.ok(fieldCorrect(textField("1e-5"), "1e-⁵"));
assert.ok(!fieldCorrect(textField("1e-5"), "1e5"), 'Expected "1e5" not to match "1e-5"');
assert.ok(!fieldCorrect(textField("10e-5"), "10e5"), 'Expected "10e5" not to match "10e-5"');
assert.ok(fieldCorrect(textField("10e-5"), "10e-5"));
assert.ok(fieldCorrect(textField("foo1e-5"), "foo1e5"), 'Expected identifier-prefixed "foo1e-5" not to be treated as sci notation');
assert.ok(fieldCorrect(textField("1.5e-3"), "1.5e-3"));
assert.ok(!fieldCorrect(textField("1.5e-3"), "1.5e3"), 'Expected "1.5e3" not to match "1.5e-3"');
assert.ok(fieldCorrect(textField("2.5E-04"), "2.5e-04"));
assert.ok(!fieldCorrect(textField("2.5E-04"), "2.5e04"), 'Expected "2.5e04" not to match "2.5E-04"');
assert.ok(fieldCorrect(textField("1.2e-4 mg/L"), "1.2e-4mg/L"));
assert.ok(!fieldCorrect(textField("1.2e-4 mg/L"), "1.2e4 mg/L"), 'Expected "1.2e4 mg/L" not to match "1.2e-4 mg/L"');
assert.ok(!fieldCorrect(textField(".5e-3"), ".5e3"), 'Expected ".5e3" not to match ".5e-3"');
assert.ok(fieldCorrect(textField("change-5e-2"), "change 5e-2"));
assert.ok(!fieldCorrect(textField("change-5e-2"), "change-5e2"), 'Expected "change-5e2" not to match "change-5e-2"');

// Numeric ranges and dosages: preserve hyphens between numbers
assert.ok(fieldCorrect(textField("5-10 mg"), "5 - 10 mg"));
assert.ok(fieldCorrect(textField("5-10 mg"), "5–10 mg"));
assert.ok(fieldCorrect(textField("5-10 mg"), "5-¹⁰ mg"));
assert.ok(!fieldCorrect(textField("5-10 mg"), "510 mg"), 'Expected "510 mg" not to match "5-10 mg"');
assert.ok(!fieldCorrect(textField("1-2 tablets"), "12 tablets"), 'Expected "12 tablets" not to match "1-2 tablets"');
assert.ok(fieldCorrect(textField("0.5 - 1"), "0.5-1"));
assert.ok(!fieldCorrect(textField("0.5 - 1"), "0.51"), 'Expected "0.51" not to match "0.5 - 1"');
assert.ok(fieldCorrect(textField("pH 7.35-7.45"), "pH 7.35–7.45"));
assert.ok(fieldCorrect(textField("pH 7.35- 7.45"), "pH 7.35-7.45"));
assert.ok(!fieldCorrect(textField("pH 7.35- 7.45"), "pH 7.357.45"), 'Expected "pH 7.357.45" not to match "pH 7.35- 7.45"');
assert.ok(!fieldCorrect(textField("pH 7.35-7.45"), "pH 7.357.45"), 'Expected "pH 7.357.45" not to match "pH 7.35-7.45"');

// Exponents: caret/Unicode forms ("L^-1", "L⁻¹", "L⁻1", "x-²", "x^-²", "10^-³", "10-³") preserve
// "-" via pre-NFKC "^-" insertion without collapsing to unsigned digits. Plain ASCII "L-1" still
// normalizes to "l1" so hyphenated labels like "H-1", "D-2", and "IL-6" match unhyphenated forms.
assert.ok(fieldCorrect(textField("10^-3"), "10⁻³"));
assert.ok(fieldCorrect(textField("10^-3"), "10^-³"));
assert.ok(fieldCorrect(textField("10^-3"), "10-³"));
assert.ok(fieldCorrect(textField("10^-3"), "10-3"));
assert.ok(!fieldCorrect(textField("10^-3"), "103"), 'Expected "103" not to match "10^-3"');
assert.ok(!fieldCorrect(textField("10-3"), "103"), 'Expected "103" not to match "10-3"');
assert.ok(!fieldCorrect(textField("10-³"), "103"), 'Expected "103" not to match "10-³"');
assert.ok(!fieldCorrect(textField("10⁻³"), "103"), 'Expected "103" not to match "10⁻³"');
assert.ok(fieldCorrect(textField("L^-1"), "L⁻¹"));
assert.ok(fieldCorrect(textField("L^-1"), "L^-¹"));
assert.ok(fieldCorrect(textField("L^-1"), "L⁻1"));
assert.ok(fieldCorrect(textField("L⁻¹"), "L⁻1"));
assert.ok(!fieldCorrect(textField("L^-1"), "L1"), 'Expected "L1" not to match "L^-1"');
assert.ok(!fieldCorrect(textField("L⁻¹"), "L1"), 'Expected "L1" not to match "L⁻¹"');
assert.ok(!fieldCorrect(textField("L⁻1"), "L1"), 'Expected "L1" not to match "L⁻1"');
assert.ok(fieldCorrect(textField("L-1"), "L1"));
assert.ok(fieldCorrect(textField("H-1"), "H1"));
assert.ok(fieldCorrect(textField("D-2"), "D2"));
assert.ok(fieldCorrect(textField("x-²"), "x^-²"));
assert.ok(fieldCorrect(textField("x-²"), "x⁻²"));
assert.ok(fieldCorrect(textField("x- ²"), "x^-2"));
assert.ok(fieldCorrect(textField("x- ²"), "x-²"));
assert.ok(fieldCorrect(textField("x⁻ ²"), "x^-2"));
assert.ok(fieldCorrect(textField("x⁻ ²"), "x⁻²"));
assert.ok(!fieldCorrect(textField("x- ²"), "x2"), 'Expected "x2" not to match "x- ²"');
assert.ok(!fieldCorrect(textField("x⁻ ²"), "x2"), 'Expected "x2" not to match "x⁻ ²"');
assert.ok(fieldCorrect(textField("10^-3"), "10⁻ ³"));
assert.ok(!fieldCorrect(textField("10⁻ ³"), "103"), 'Expected "103" not to match "10⁻ ³"');
assert.ok(!fieldCorrect(textField("x-²"), "x2"), 'Expected "x2" not to match "x-²"');
assert.ok(!fieldCorrect(textField("x^-²"), "x2"), 'Expected "x2" not to match "x^-²"');
assert.ok(fieldCorrect(textField("5-²"), "5-2"));
assert.ok(!fieldCorrect(textField("5-²"), "52"), 'Expected "52" not to match "5-²"');

// Trailing word hyphens strip cleanly; trailing anion signs ("Cl⁻", "SO₄²⁻") share NFKC "-" folding.
assert.ok(fieldCorrect(textField("first-pass-"), "first-pass"));
assert.ok(fieldCorrect(textField("Cl⁻"), "Cl-"));
assert.ok(fieldCorrect(textField("Cl⁻"), "Cl"));
assert.ok(fieldCorrect(textField("SO₄²⁻"), "SO42"));

// Signed percentages, superscript unary minus, spaced unary minus, and double negatives
assert.ok(fieldCorrect(textField("change-5%"), "change -5%"));
assert.ok(fieldCorrect(textField("change-5%"), "change - 5%"));
assert.ok(fieldCorrect(textField("change-5%"), "change -⁵%"));
assert.ok(!fieldCorrect(textField("change-5%"), "change5%"), 'Expected "change5%" not to match "change-5%"');
assert.ok(!fieldCorrect(textField("change-5%"), "change 5%"), 'Expected "change 5%" not to match "change-5%"');
assert.ok(!fieldCorrect(textField("change-5.2%"), "change5.2%"), 'Expected "change5.2%" not to match "change-5.2%"');
assert.ok(!fieldCorrect(textField("change-.5%"), "change.5%"), 'Expected "change.5%" not to match "change-.5%"');
assert.ok(fieldCorrect(textField("change-1e-5%"), "change -1e-5%"));
assert.ok(fieldCorrect(textField("change-1e- 5%"), "change-1e-5%"));
assert.ok(!fieldCorrect(textField("change-1e- 5%"), "change1e-5%"), 'Expected "change1e-5%" not to match "change-1e- 5%"');
assert.ok(fieldCorrect(textField("change-1e- 5 %"), "change-1e-5%"));
assert.ok(!fieldCorrect(textField("change-1e- 5 %"), "change1e-5%"), 'Expected "change1e-5%" not to match "change-1e- 5 %"');
assert.ok(!fieldCorrect(textField("change-1e-5%"), "change 1e-5%"), 'Expected "change 1e-5%" not to match "change-1e-5%"');
assert.ok(!fieldCorrect(textField("change-1e-5%"), "change-1e5%"), 'Expected "change-1e5%" not to match "change-1e-5%"');
assert.ok(!fieldCorrect(textField("change-1e-5%"), "change1e-5%"), 'Expected "change1e-5%" not to match "change-1e-5%"');

assert.ok(fieldCorrect(textField("-⁵"), "-5"));
assert.ok(!fieldCorrect(textField("-⁵"), "5"), 'Expected "5" not to match "-⁵"');
assert.ok(fieldCorrect(textField("--⁵"), "--5"));
assert.ok(!fieldCorrect(textField("--⁵"), "-5"), 'Expected "-5" not to match "--⁵"');
assert.ok(fieldCorrect(textField("-⁻⁵"), "--5"));
assert.ok(!fieldCorrect(textField("-⁻⁵"), "-5"), 'Expected "-5" not to match "-⁻⁵"');

assert.ok(fieldCorrect(textField("- 5"), "-5"));
assert.ok(!fieldCorrect(textField("- 5"), "5"), 'Expected "5" not to match "- 5"');
assert.ok(fieldCorrect(textField("- - 5"), "--5"));
assert.ok(!fieldCorrect(textField("- - 5"), "-5"), 'Expected "-5" not to match "- - 5"');
assert.ok(fieldCorrect(textField("- .5"), "-.5"));
assert.ok(!fieldCorrect(textField("- .5"), ".5"), 'Expected ".5" not to match "- .5"');
assert.ok(!fieldCorrect(textField("- .5"), "-5"), 'Expected "-5" not to match "- .5"');
assert.ok(fieldCorrect(textField("-- .5"), "--.5"));
assert.ok(!fieldCorrect(textField("-- .5"), "-.5"), 'Expected "-.5" not to match "-- .5"');
assert.ok(fieldCorrect(textField("change - 5"), "change -5"));
assert.ok(!fieldCorrect(textField("change - 5"), "change 5"), 'Expected "change 5" not to match "change - 5"');
assert.ok(fieldCorrect(textField("x = - 5"), "x = -5"));
assert.ok(!fieldCorrect(textField("x = - 5"), "x = 5"), 'Expected "x = 5" not to match "x = - 5"');
assert.ok(fieldCorrect(textField("(- 5)"), "(-5)"));
assert.ok(!fieldCorrect(textField("(- 5)"), "(5)"), 'Expected "(5)" not to match "(- 5)"');
assert.ok(fieldCorrect(textField("temp: - 5 C"), "temp: -5 C"));
assert.ok(!fieldCorrect(textField("temp: - 5 C"), "temp: 5 C"), 'Expected "temp: 5 C" not to match "temp: - 5 C"');
assert.ok(fieldCorrect(textField("--5"), "- -5"));
assert.ok(!fieldCorrect(textField("--5"), "-5"), 'Expected "-5" not to match "--5"');
assert.ok(!fieldCorrect(textField("- -5"), "-5"), 'Expected "-5" not to match "- -5"');
assert.ok(fieldCorrect(textField("x - - 5"), "x--5"));
assert.ok(!fieldCorrect(textField("x - - 5"), "x - 5"), 'Expected "x - 5" not to match "x - - 5"');
assert.ok(!fieldCorrect(textField("x - -5"), "x-5"), 'Expected "x-5" not to match "x - -5"');
assert.ok(fieldCorrect(textField("x--5"), "x- -5"));
assert.ok(!fieldCorrect(textField("x--5"), "x-5"), 'Expected "x-5" not to match "x--5"');
assert.ok(!fieldCorrect(textField("x- -5"), "x5"), 'Expected "x5" not to match "x- -5"');
assert.ok(fieldCorrect(textField("change--5"), "change- -5"));
assert.ok(!fieldCorrect(textField("change--5"), "change-5"), 'Expected "change-5" not to match "change--5"');
assert.ok(!fieldCorrect(textField("change--5"), "change5"), 'Expected "change5" not to match "change--5"');
assert.ok(!fieldCorrect(textField("1--2"), "1-2"), 'Expected "1-2" not to match "1--2"');

// Dotted abbreviations & period preservation edge cases
assert.ok(fieldCorrect(textField("e.g."), "eg"));
assert.ok(fieldCorrect(textField("e.g."), "e. g."));
assert.ok(fieldCorrect(textField("U.S.P."), "USP"));
assert.ok(fieldCorrect(textField("U.S.P."), "u. s. p."));
assert.ok(fieldCorrect(textField("m.p."), "mp"));
assert.ok(fieldCorrect(textField("m.p."), "m. p."));
assert.ok(!fieldCorrect(textField("v.5"), "v5"), 'Expected "v5" not to match "v.5"');
assert.ok(!fieldCorrect(textField("p.05"), "p05"), 'Expected "p05" not to match "p.05"');
assert.ok(!fieldCorrect(textField("1..5"), "1.5"), 'Expected "1.5" not to match "1..5"');
const longDots = "a" + ".".repeat(50000) + "b";
const dotStart = performance.now();
assert.ok(fieldCorrect(textField(longDots), longDots));
assert.ok(performance.now() - dotStart < 200, "Expected trailing punctuation strip to run in O(n) (< 200ms)");

// 7. Microgram and second aliases
const mcgField = numericField("mcg", "50", 0);
for (const variant of ["50 mcg", "50 ug", "50 µg", "50 μg", "50ug", "50µg", "50μg"]) {
  assert.ok(fieldCorrect(mcgField, variant), `Expected microgram variant "${variant}" to pass for mcg`);
}
assert.equal(canonicalizeUnit("ug"), "mcg");
assert.equal(canonicalizeUnit("µg"), "mcg");
assert.equal(canonicalizeUnit("μg"), "mcg");
assert.ok(!fieldCorrect(mcgField, "50 mg"));
assert.ok(!fieldCorrect(mcgField, "0.05 mg"));

const secField = numericField("s", "30", 0);
for (const variant of ["30 s", "30 sec", "30 secs", "30 second", "30 seconds", "30sec"]) {
  assert.ok(fieldCorrect(secField, variant), `Expected second variant "${variant}" to pass for s`);
}
assert.equal(canonicalizeUnit("sec"), "s");
assert.equal(canonicalizeUnit("secs"), "s");
assert.equal(canonicalizeUnit("second"), "s");
assert.equal(canonicalizeUnit("seconds"), "s");
assert.ok(!fieldCorrect(secField, "0.5 min"));

// 8. Hyphen products, factor reordering, and negative exponents for AUC & AUMC
for (const aucUnit of ["mg·hr/L", "mg*hr/L", "mg·h/L"]) {
  const field = numericField(aucUnit, "480", 0);
  for (const variant of [
    "480 mg-hr/L",
    "480 mg-h/L",
    "480 mg/L*hr",
    "480 mg*L^-1*hr",
    "480 mg*L**-1*hr",
    "480 mg·L⁻¹·hr",
    "480 hr*mg/L",
    "480 hr-mg/L",
    "480 (mg*hr)/L",
    "480 (mg/L)*hr",
    "480 mg-hr per L",
  ]) {
    assert.ok(fieldCorrect(field, variant), `Expected AUC variant "${variant}" to pass for ${aucUnit}`);
  }
  assert.ok(!fieldCorrect(field, "480 mg/(L*hr)"), `Expected wrong AUC denominator to fail for ${aucUnit}`);
  assert.ok(!fieldCorrect(field, "480 mg-1/L"), `Expected malformed hyphen-digit to fail for ${aucUnit}`);
}

for (const aumcUnit of ["mg·hr²/L", "mg*hr^2/L", "mg·h²/L"]) {
  const field = numericField(aumcUnit, "120", 0);
  for (const variant of [
    "120 mg-hr^2/L",
    "120 mg-hr²/L",
    "120 mg-h^2/L",
    "120 mg*L^-1*hr^2",
    "120 mg*L**-1*hr**2",
    "120 hr^2*mg/L",
    "120 mg/L*hr^2",
    "120 (mg*hr^2)/L",
  ]) {
    assert.ok(fieldCorrect(field, variant), `Expected AUMC variant "${variant}" to pass for ${aumcUnit}`);
  }
  assert.ok(!fieldCorrect(field, "120 mg-hr/L"), `Expected AUC unit to fail for AUMC ${aumcUnit}`);
  assert.ok(!fieldCorrect(field, "120 mg/(L*hr^2)"), `Expected inverted hr^2 to fail for AUMC ${aumcUnit}`);
}

// 9. Parenthesized denominators, nested groupings, and factor reordering for weight/time dosing
const weightDayField = numericField("mg/kg/day", "15", 0);
for (const variant of [
  "15 mg/(kg·day)",
  "15 mg/(kg*day)",
  "15 mg/(kg day)",
  "15 mg/(kg-day)",
  "15 mg/((kg*day))",
  "15 mg/(kg*(day))",
  "15 mg/day/kg",
  "15 mg/d/kg",
  "15 mg*kg^-1*day^-1",
  "15 mg*(kg*day)^-1",
  "15 mg*(kg·day)⁻¹",
  "15 mg per kg per day",
  "15 mg per (kg·day)",
]) {
  assert.ok(fieldCorrect(weightDayField, variant), `Expected dosing variant "${variant}" to pass for mg/kg/day`);
}
assert.ok(!fieldCorrect(weightDayField, "15 mg/kg*day"), "Expected mg/kg*day (day in numerator) to fail for mg/kg/day");
assert.ok(!fieldCorrect(weightDayField, "15 mg/(kg/day)"), "Expected mg/(kg/day) (day in numerator) to fail for mg/kg/day");
assert.ok(fieldCorrect(numericField("mg*hr/kg", "15", 0), "15 mg/(kg/hr)"), "Expected division across nested division to distribute");

for (const compoundUnit of ["mg/L/day", "kcal/kg/day", "mEq/kg/day", "mmol/kg/day", "mL/min/kg"]) {
  const parts = compoundUnit.split("/");
  const field = numericField(compoundUnit, "10", 0);
  assert.ok(fieldCorrect(field, `10 ${parts[0]}/(${parts[1]}·${parts[2]})`), `Expected parenthesized denominator for ${compoundUnit}`);
  assert.ok(fieldCorrect(field, `10 ${parts[0]}/${parts[2]}/${parts[1]}`), `Expected reordered denominator for ${compoundUnit}`);
  assert.ok(fieldCorrect(field, `10 ${parts[0]}*${parts[1]}^-1*${parts[2]}^-1`), `Expected negative exponents for ${compoundUnit}`);
}

// 10. Spoken "per" rate prefixes and connectors
for (const elimUnit of ["hr^-1", "h⁻¹"]) {
  const field = numericField(elimUnit, "0.125", 3);
  for (const variant of ["0.125 per hr", "0.125 per h", "0.125 per hour", "0.125 per hrs", "0.125 per hours", "0.125 1 per hr", "0.125 (per hr)"]) {
    assert.ok(fieldCorrect(field, variant), `Expected per-rate variant "${variant}" to pass for ${elimUnit}`);
  }
  assert.ok(!fieldCorrect(field, "0.125 per"), `Expected bare "per" to fail for ${elimUnit}`);
  assert.ok(!fieldCorrect(field, "0.125 per / hr"), `Expected malformed "per / hr" to fail for ${elimUnit}`);
}

// 11. Malformed expressions and unbalanced parentheses fall back safely without throwing
for (const malformed of [
  "mg/(kg*day",
  "mg/kg)",
  "()",
  "mg/()",
  "mg^",
  "mg^1.5",
  "hr^()",
  "hr^( )",
  "hr^(-1",
  "hr^(1.5)",
  "hr^(101)",
  "hr^(-101)",
  "hr^(- 1)",
  "hr^(-1))",
  "mg--hr/L",
  "-mg/L",
  "mg-",
  "mg/-hr",
  "mg-1",
  "per",
  "per / hr",
  "MME per",
  "MME per / day",
  "mg / / L",
  "(".repeat(64) + "mg" + ")".repeat(64),
]) {
  assert.doesNotThrow(() => canonicalizeUnit(malformed), `Expected malformed unit "${malformed}" not to throw`);
  assert.ok(!fieldCorrect(weightDayField, `15 ${malformed}`), `Expected malformed unit "${malformed}" to be rejected`);
}

// 12. Parenthesized integer exponents in algebraic and fallback units
assert.equal(canonicalizeUnit("hr^(-1)"), "1/h");
assert.equal(canonicalizeUnit("hr^( -1 )"), "1/h");
assert.equal(canonicalizeUnit("L*hr^(-1)"), "l/h");
assert.equal(canonicalizeUnit("mg*hr*L^(-1)"), "h*mg/l");
assert.equal(canonicalizeUnit("mg*hr^(2)/L"), "h^2*mg/l");
assert.equal(canonicalizeUnit("mg*hr^(+2)/L"), "h^2*mg/l");
assert.equal(canonicalizeUnit("MME*day^(-1)"), "mme/d");
assert.equal(canonicalizeUnit("MME*day^( -1 )"), "mme/d");
assert.equal(canonicalizeUnit("MME^(-1)"), "1/mme");

for (const variant of ["0.125 hr^(-1)", "0.125 hr^( -1 )", "0.125 h**(-1)"]) {
  assert.ok(fieldCorrect(rateField, variant), `Expected parenthesized exponent "${variant}" to pass for h⁻¹`);
  assert.ok(fieldCorrect(rateAsciiField, variant), `Expected parenthesized exponent "${variant}" to pass for hr^-1`);
}
assert.ok(fieldCorrect(clearanceField, "2.07 L*hr^(-1)"));
assert.ok(fieldCorrect(clearanceField, "2.07 L*hr^( -1 )"));
assert.ok(fieldCorrect(aucField, "480 mg*hr*L^(-1)"));
assert.ok(fieldCorrect(aumcField, "120 mg*hr^(2)/L"));
assert.ok(fieldCorrect(weightDayField, "15 mg*(kg*day)^(-1)"));
assert.ok(fieldCorrect(numericField("MME/day", "90", 0), "90 MME*day^(-1)"));
assert.ok(fieldCorrect(numericField("MME/day", "90", 0), "90 MME*day^( -1 )"));

for (const badExp of ["0.125 hr^()", "0.125 hr^(-1", "0.125 hr^(1.5)", "0.125 hr^(101)", "0.125 hr^(- 1)"]) {
  assert.ok(!fieldCorrect(rateField, badExp), `Expected malformed parenthesized exponent "${badExp}" to fail`);
}

// 13. Unicode micro aliases and "per" phrasing in algebraic and fallback units
assert.equal(canonicalizeUnit("µg/dose"), "mcg/dose");
assert.equal(canonicalizeUnit("μg/dose"), "mcg/dose");
assert.equal(canonicalizeUnit("µg/day PO"), "mcg/d po");
assert.equal(canonicalizeUnit("µg/mme"), "mcg/mme");
assert.equal(canonicalizeUnit("µL/patch"), "ul/patch");
assert.equal(canonicalizeUnit("MME per day"), "mme/d");
assert.equal(canonicalizeUnit("mL per dose"), "ml/dose");
assert.equal(canonicalizeUnit("mg per dose"), "mg/dose");
assert.equal(canonicalizeUnit("g per application"), "g/application");
assert.equal(canonicalizeUnit("mg per week"), "mg/week");
assert.equal(canonicalizeUnit("mg per day PO"), "mg/d po");

assert.ok(fieldCorrect(numericField("mcg/dose", "50", 0), "50 µg/dose"));
assert.ok(fieldCorrect(numericField("mcg/dose", "50", 0), "50 μg/dose"));
assert.ok(fieldCorrect(numericField("mcg/day PO", "50", 0), "50 µg/day PO"));
assert.ok(fieldCorrect(numericField("MME/day", "90", 0), "90 MME per day"));
assert.ok(fieldCorrect(numericField("mL/dose", "10", 0), "10 mL per dose"));
assert.ok(fieldCorrect(numericField("mg/dose", "25", 0), "25 mg per dose"));
assert.ok(fieldCorrect(numericField("mg/week", "35", 0), "35 mg per week"));
assert.ok(fieldCorrect(numericField("mg/week", "35", 0), "35 mg/wk"));
assert.ok(fieldCorrect(numericField("mg/week", "35", 0), "35 mg/wks"));
assert.ok(fieldCorrect(numericField("mg/week", "35", 0), "35 mg/weeks"));
assert.ok(fieldCorrect(numericField("g/application", "2.5", 1), "2.5 g per application"));
assert.ok(fieldCorrect(numericField("g/application", "2.5", 1), "2.5 g/applications"));
assert.ok(fieldCorrect(numericField("FTU/application", "2", 0), "2 FTU per application"));
assert.ok(fieldCorrect(numericField("applications/day", "3", 0), "3 application/day"));
assert.ok(fieldCorrect(numericField("applications/day", "3", 0), "3 applications per day"));
assert.ok(!fieldCorrect(numericField("MME/day", "90", 0), "90 MME per"));
assert.ok(!fieldCorrect(numericField("MME/day", "90", 0), "90 MME per / day"));
assert.ok(!fieldCorrect(numericField("MME/day", "90", 0), "90 per"));

// 14. Algebraic dosing compounds (units/kg/day) and distinction between units and u
const unitsWeightDayField = numericField("units/kg/day", "0.5", 1);
for (const variant of [
  "0.5 units/(kg·day)",
  "0.5 units/day/kg",
  "0.5 units*day^-1*kg^-1",
  "0.5 units*day^(-1)*kg^(-1)",
  "0.5 units per kg per day",
  "0.5 unit/kg/day",
  "0.5 units/(kg*day)",
]) {
  assert.ok(fieldCorrect(unitsWeightDayField, variant), `Expected units/kg/day variant "${variant}" to pass`);
}
assert.ok(!fieldCorrect(unitsWeightDayField, "0.5 u/kg/day"), "Expected u/kg/day to remain distinct from units/kg/day");
assert.ok(!fieldCorrect(unitsWeightDayField, "0.5 units/kg*day"), "Expected inverted day factor to fail for units/kg/day");

// 15. BigInt decimal comparison regressions: half-ULP boundaries across decimals, exactPrecision equivalents,
// scientific notation, leading/trailing decimals, negative zero, non-finite/non-integer decimals, and DoS exponents.
const dec1Field = numericField("mg", "12.3", 1);
assert.ok(fieldCorrect(dec1Field, "12.25"));
assert.ok(fieldCorrect(dec1Field, "12.35"));
assert.ok(!fieldCorrect(dec1Field, "12.2499"));
assert.ok(!fieldCorrect(dec1Field, "12.3501"));

const dec3Field = numericField("h⁻¹", "0.125", 3);
assert.ok(fieldCorrect(dec3Field, "0.1245"));
assert.ok(fieldCorrect(dec3Field, "0.1255"));
assert.ok(!fieldCorrect(dec3Field, "0.12449"));
assert.ok(!fieldCorrect(dec3Field, "0.12551"));

const negDec1Field = numericField("mg", "100", -1);
assert.ok(fieldCorrect(negDec1Field, "95"));
assert.ok(fieldCorrect(negDec1Field, "105"));
assert.ok(!fieldCorrect(negDec1Field, "94.99"));
assert.ok(!fieldCorrect(negDec1Field, "105.01"));

const negDec2Field = numericField("mg", "1000", -2);
assert.ok(fieldCorrect(negDec2Field, "950"));
assert.ok(fieldCorrect(negDec2Field, "1050"));
assert.ok(!fieldCorrect(negDec2Field, "949.99"));
assert.ok(!fieldCorrect(negDec2Field, "1050.01"));

// exactPrecision equivalent representations
for (const variant of ["126", "126.0", "1.26e2", "1.26E+2", "+126.00", "00126.000", "126.", "12600e-2"]) {
  assert.ok(fieldCorrect(exactField, variant), `Expected exactPrecision variant "${variant}" to match 126`);
}
const zeroExactField = numericField("", "0", 0, { exactPrecision: true });
for (const variant of ["0", "-0", "+0", "0.0", "-0.00", ".0", "0.", "0e5", "-0e-3"]) {
  assert.ok(fieldCorrect(zeroExactField, variant), `Expected exactPrecision zero variant "${variant}" to match 0`);
}
const halfExactField = numericField("", "0.5", 1, { exactPrecision: true });
for (const variant of [".5", "+.5", "0.50", "5e-1", "50e-2"]) {
  assert.ok(fieldCorrect(halfExactField, variant), `Expected exactPrecision variant "${variant}" to match 0.5`);
}
const negHalfExactField = numericField("", "-0.5", 1, { exactPrecision: true });
assert.ok(fieldCorrect(negHalfExactField, "-.5"));
assert.ok(fieldCorrect(negHalfExactField, "-5e-1"));
assert.ok(!fieldCorrect(negHalfExactField, ".5"));

// Scientific notation equivalence and leading/trailing decimals
for (const variant of ["2.07e0", "207e-2", "0.0207e2", "207E-2", "0.0207E+2", "+2.07", "2.065e0", "2.075e0"]) {
  assert.ok(fieldCorrect(clearanceField, variant), `Expected scientific variant "${variant}" to pass for 2.07`);
}
assert.ok(fieldCorrect(numericField("", "0.0015", 4), "1.5E-3"));
assert.ok(fieldCorrect(numericField("", "100", 0), "1e+2"));
assert.ok(fieldCorrect(numericField("", "0.5", 1), ".5"));
assert.ok(fieldCorrect(numericField("", "5", 0), "5."));

// Non-integer and non-finite decimals rejected safely
for (const badDecimals of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, -0.5]) {
  assert.ok(!fieldCorrect(numericField("mg", "10", badDecimals), "10"), `Expected decimals=${badDecimals} to return false`);
}

// Adversarial / extreme exponent DoS inputs return false quickly without throwing
const dosStart = performance.now();
for (const extreme of ["1e100000000", "1e-100000000", "1e999999999", "1e-999999999", "1e999999999999999999999", "0e100000000"]) {
  assert.doesNotThrow(() => {
    assert.ok(!fieldCorrect(clearanceField, extreme), `Expected extreme exponent "${extreme}" to return false`);
    assert.ok(!fieldCorrect(exactField, extreme), `Expected extreme exponent "${extreme}" to return false for exactPrecision`);
    assert.ok(!fieldCorrect(zeroExactField, extreme), `Expected extreme exponent "${extreme}" to return false for zero exactPrecision`);
  });
}
assert.ok(performance.now() - dosStart < 100, "Expected extreme exponent rejection to run in O(n) (< 100ms)");

// 16. Trailing periods on units
assert.equal(canonicalizeUnit("mg."), "mg");
assert.equal(canonicalizeUnit("mg/L."), "mg/l");
assert.equal(canonicalizeUnit("mg IV q12h."), "mg iv q12h");
assert.equal(canonicalizeUnit("%."), "%");
assert.equal(canonicalizeUnit("hr^-1."), "1/h");
assert.equal(canonicalizeUnit("."), "");
assert.ok(fieldCorrect(numericField("mg", "100", 0), "100 mg."));
assert.ok(fieldCorrect(numericField("mg/L", "15", 0), "15 mg/L."));
assert.ok(fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q12h."));
assert.ok(fieldCorrect(numericField("%", "58.1", 1), "58.1%."));
assert.ok(fieldCorrect(numericField("hr^-1", "0.125", 3), "0.125 hr^-1."));
assert.ok(!fieldCorrect(numericField("mg", "100", 0), "100 ."));
assert.ok(!fieldCorrect(numericField("mg", "100", 0), "100 mg^1.5"));

// 17. Clinical unit synonyms: mOsmol, percent/pct, mg MME/day
assert.equal(canonicalizeUnit("mOsmol/L"), "mosm/l");
assert.equal(canonicalizeUnit("mOsmols/L"), "mosm/l");
assert.equal(canonicalizeUnit("Osmol/L"), "osm/l");
assert.equal(canonicalizeUnit("percent"), "%");
assert.equal(canonicalizeUnit("pct"), "%");
assert.equal(canonicalizeUnit("pct."), "%");
assert.equal(canonicalizeUnit("mg MME/day"), "mme/d");
assert.equal(canonicalizeUnit("mg MME/d"), "mme/d");
assert.equal(canonicalizeUnit("mg MME per day"), "mme/d");
assert.equal(canonicalizeUnit("mg MME*day^-1"), "mme/d");
assert.equal(canonicalizeUnit("mg MME"), "mg mme");

const mosmField = numericField("mOsm/L", "290", 0);
for (const variant of ["290 mOsm/L", "290 mOsmol/L", "290 mOsmols/L", "290 mOsmol per L", "290 mOsmol/L."]) {
  assert.ok(fieldCorrect(mosmField, variant), `Expected osmolarity variant "${variant}" to pass for mOsm/L`);
}
assert.ok(!fieldCorrect(mosmField, "290 Osmol/L"));

const pctField = numericField("%", "58.1", 1);
for (const variant of ["58.1%", "58.1 %", "58.1 percent", "58.1 pct", "58.1 pct.", "58.1percent"]) {
  assert.ok(fieldCorrect(pctField, variant), `Expected percent variant "${variant}" to pass for %`);
}
assert.ok(!fieldCorrect(pctField, "58.1 mg"));

const mmeDayField = numericField("MME/day", "90", 0);
for (const variant of ["90 MME/day", "90 mg MME/day", "90 mg MME/d", "90 mg MME per day", "90 mg MME/day."]) {
  assert.ok(fieldCorrect(mmeDayField, variant), `Expected MME/day variant "${variant}" to pass for MME/day`);
}
assert.ok(!fieldCorrect(mmeDayField, "90 mg/day"));
assert.ok(!fieldCorrect(mmeDayField, "90 mg MME"));
assert.ok(!fieldCorrect(numericField("mg MME", "128", 0), "128 mg"));

// 18. Exact 1:1 PK concentration equivalence (mcg/mL <-> mg/L) without cross-scale conversion
for (const unit of ["mcg/mL", "ug/mL", "µg/mL", "μg/mL", "mcg per mL", "mcg*mL^-1", "mcg·mL⁻¹", "mcg/mL."]) {
  assert.equal(canonicalizeUnit(unit), "mg/l", `Expected "${unit}" to canonicalize to mg/l`);
}
const concField = numericField("mg/L", "15", 0);
for (const variant of ["15 mg/L", "15 mcg/mL", "15 ug/mL", "15 µg/mL", "15 μg/mL", "15 mcg/mL."]) {
  assert.ok(fieldCorrect(concField, variant), `Expected concentration variant "${variant}" to pass for mg/L`);
}
assert.ok(!fieldCorrect(concField, "15 mcg/L"), "Expected mcg/L (1000x scale error) to fail for mg/L");
assert.ok(!fieldCorrect(concField, "15 mg/mL"), "Expected mg/mL (1000x scale error) to fail for mg/L");
assert.ok(!fieldCorrect(concField, "15 ng/mL"), "Expected ng/mL (1000x scale error) to fail for mg/L");
assert.ok(!fieldCorrect(numericField("g", "1", 0), "1000 mg"));
assert.ok(!fieldCorrect(numericField("h", "1", 0), "60 min"));
assert.ok(!fieldCorrect(numericField("mcg", "50", 0), "0.05 mg"));

// 19. Dosing interval normalization (q<N>h)
for (const variant of ["mg IV q12h", "mg IV q12hr", "mg IV q12hrs", "mg IV q12 h", "mg IV q12 hr", "mg IV q12 hours", "mg IV q12hr."]) {
  assert.equal(canonicalizeUnit(variant), "mg iv q12h", `Expected "${variant}" to canonicalize to mg iv q12h`);
  assert.ok(fieldCorrect(numericField("mg IV q12h", "1000", 0), `1000 ${variant}`), `Expected "${variant}" to pass for mg IV q12h`);
}
assert.ok(fieldCorrect(numericField("mg IV q24h", "1000", 0), "1000 mg IV q24hr"));
assert.ok(fieldCorrect(numericField("mg IV q24h", "1000", 0), "1000 mg IV q24 h"));
assert.ok(!fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q24h"));
assert.ok(!fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q24hr"));
assert.ok(!fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg IV q12 min"));
assert.ok(!fieldCorrect(numericField("mg IV q12h", "1000", 0), "1000 mg*IV*q12h"));

// 20. Fold and ratio suffixes
const foldField = numericField("fold", "3.2", 1);
for (const variant of ["3.2", "3.2 fold", "3.2fold", "3.2-fold", "3.2 -fold", "3.2–fold", "3.2x", "3.2 x", "3.2×", "3.2x.", "3.2-fold."]) {
  assert.ok(fieldCorrect(foldField, variant), `Expected fold variant "${variant}" to pass for fold`);
}
assert.ok(!fieldCorrect(foldField, "3.2 mg"));
assert.ok(!fieldCorrect(numericField("mg", "3.2", 1), "3.2x"));

const ratioField = numericField("ratio", "566.7", 1);
for (const variant of ["566.7", "566.7 ratio", "566.7:1", "566.7 : 1", "566.7:1.", "566.7 ratio."]) {
  assert.ok(fieldCorrect(ratioField, variant), `Expected ratio variant "${variant}" to pass for ratio`);
}
assert.ok(!fieldCorrect(ratioField, "566.7:2"));
assert.ok(!fieldCorrect(numericField("mg/L", "566.7", 1), "566.7:1"));

// 21. Comma-formatted numbers with trailing decimal points and scientific notation
const commaExactField = numericField("mcg", "2400", 0, {
  exactPrecision: true,
  accepted: ["2400", "2,400", "2400 mcg", "2,400 mcg", "2400mcg", "2,400mcg"],
});
for (const variant of ["2,400", "2,400.", "2,400e0", "2,400. mcg", "2,400e0 mcg", "2,400.0e0 ug."]) {
  assert.ok(fieldCorrect(commaExactField, variant), `Expected comma-formatted variant "${variant}" to pass`);
}
assert.ok(!fieldCorrect(commaExactField, "2,40"));
assert.ok(!fieldCorrect(commaExactField, "2,400e"));
assert.ok(!fieldCorrect(commaExactField, "2,400,00"));

// 22. Numeric alias matching: trailing punctuation on text aliases and tolerance/unit canonicalization on numeric+unit aliases
const intervalAliasField = numericField("hr", "24", 0, {
  accepted: ["q24h", "q24", "daily", "once daily"],
});
for (const variant of ["24", "24 hr", "24 hr.", "daily", "daily.", "q24h", "q24h.", "q24hr", "q24 h", "once daily.", "q24."]) {
  assert.ok(fieldCorrect(intervalAliasField, variant), `Expected interval alias variant "${variant}" to pass`);
}
assert.ok(!fieldCorrect(intervalAliasField, "q12h"));
assert.ok(!fieldCorrect(intervalAliasField, "twice daily."));

const mmeExactAliasField = numericField("mg MME", "128", 0, {
  exactPrecision: true,
  accepted: ["128", "128 mg", "128 mg MME", "128 MME"],
});
for (const variant of ["128", "128.0", "128 mg", "128.0 mg", "128.0 mg.", "128 MME", "128.0 MME", "128.0 MME.", "128.0 mg MME"]) {
  assert.ok(fieldCorrect(mmeExactAliasField, variant), `Expected exact MME alias variant "${variant}" to pass`);
}
assert.ok(!fieldCorrect(mmeExactAliasField, "128.4 mg"), "Expected exactPrecision to reject 128.4 mg");
assert.ok(!fieldCorrect(mmeExactAliasField, "128 g"), "Expected wrong unit g to be rejected");

const roundedAliasField = numericField("mg MME", "128", 0, {
  accepted: ["128 mg", "128 MME"],
});
assert.ok(fieldCorrect(roundedAliasField, "128.4 mg"), "Expected roundEqual tolerance to accept 128.4 mg for decimals=0");
assert.ok(!fieldCorrect(roundedAliasField, "128.6 mg"), "Expected roundEqual tolerance to reject 128.6 mg for decimals=0");

// 23. Compound 1:1 mcg/mL factoring, cc volume aliases, mixed superscripts, suffixed -1 exponents, and cross-scale alias bounds
assert.equal(canonicalizeUnit("mcg·h/mL"), canonicalizeUnit("mg·h/L"));
assert.equal(canonicalizeUnit("mcg·h²/mL"), canonicalizeUnit("mg·h²/L"));
assert.equal(canonicalizeUnit("mcg/mL/day"), canonicalizeUnit("mg/L/day"));
assert.equal(canonicalizeUnit("mL/mcg"), canonicalizeUnit("L/mg"));
assert.equal(canonicalizeUnit("mcg²/mL²"), canonicalizeUnit("mg²/L²"));
assert.notEqual(canonicalizeUnit("mcg/L"), canonicalizeUnit("mg/L"));
assert.notEqual(canonicalizeUnit("mg/mL"), canonicalizeUnit("mg/L"));
assert.notEqual(canonicalizeUnit("mcg·mL"), canonicalizeUnit("mg·L"));
assert.notEqual(canonicalizeUnit("mcg²/mL"), canonicalizeUnit("mg²/L"));

for (const variant of ["480 mcg·h/mL", "480 ug*hr/mL", "480 µg·hr/mL", "480 mcg·h/cc"]) {
  assert.ok(fieldCorrect(aucField, variant), `Expected compound AUC variant "${variant}" to pass for mg·h/L`);
}
for (const variant of ["120 mcg·h²/mL", "120 ug*hr^2/mL", "120 µg·h²/cc"]) {
  assert.ok(fieldCorrect(aumcField, variant), `Expected compound AUMC variant "${variant}" to pass for mg·h²/L`);
}
const dailyConcField = numericField("mg/L/day", "15", 0);
for (const variant of ["15 mg/L/day", "15 mcg/mL/day", "15 ug/mL/d", "15 mcg/cc/day"]) {
  assert.ok(fieldCorrect(dailyConcField, variant), `Expected daily concentration variant "${variant}" to pass for mg/L/day`);
}
assert.ok(!fieldCorrect(dailyConcField, "15 mcg/L/day"), "Expected unpaired mcg/L/day to fail for mg/L/day");
assert.ok(!fieldCorrect(dailyConcField, "15 mg/mL/day"), "Expected unpaired mg/mL/day to fail for mg/L/day");

// cc volume alias (standalone and compound)
assert.equal(canonicalizeUnit("cc"), "ml");
assert.equal(canonicalizeUnit("cc/hr"), "ml/h");
assert.equal(canonicalizeUnit("mcg/cc"), "mg/l");
assert.equal(canonicalizeUnit("cc IV"), "ml iv");
assert.ok(fieldCorrect(numericField("mL", "10", 0), "10 cc"));
assert.ok(fieldCorrect(numericField("mL/hr", "125", 0), "125 cc/hr"));
assert.ok(fieldCorrect(numericField("mg/L", "15", 0), "15 mcg/cc"));
assert.ok(!fieldCorrect(numericField("L", "10", 0), "10 cc"));

// Mixed superscript-sign + ASCII-digit exponents while preserving plain ASCII hyphens
assert.equal(canonicalizeUnit("h⁻1"), "1/h");
assert.equal(canonicalizeUnit("hr⁻1"), "1/h");
assert.equal(canonicalizeUnit("mg·h⁺2/L"), canonicalizeUnit("mg·h²/L"));
assert.equal(canonicalizeUnit("H-1"), "h-1");
assert.equal(canonicalizeUnit("L-1"), "l-1");
assert.ok(fieldCorrect(rateField, "0.125 h⁻1"), "Expected mixed superscript h⁻1 to pass for h⁻¹");
assert.ok(fieldCorrect(rateField, "0.125 hr⁻1"), "Expected mixed superscript hr⁻1 to pass for h⁻¹");
assert.ok(!fieldCorrect(rateField, "0.125 h-1"), "Expected plain ASCII hyphen h-1 to remain rejected for h⁻¹");

// Negative-one exponents before whitespace and clinical suffixes
assert.equal(canonicalizeUnit("mg*hr^-1 IV"), "mg/h iv");
assert.equal(canonicalizeUnit("mg*hr^(-1) IV"), "mg/h iv");
assert.equal(canonicalizeUnit("mg·hr⁻¹ IV"), "mg/h iv");
assert.equal(canonicalizeUnit("mg*hr^-1 PO"), "mg/h po");
assert.equal(canonicalizeUnit("mg*hr^-1 IV q12h"), "mg/h iv q12h");
assert.equal(canonicalizeUnit("hr^-1 IV"), "1/h iv");
assert.equal(canonicalizeUnit("mg*hr^-10 IV"), "mg*h^-10 iv");
const ivRateField = numericField("mg/hr IV", "15", 0);
for (const variant of ["15 mg*hr^-1 IV", "15 mg*hr^(-1) IV", "15 mg·hr⁻¹ IV", "15 mg*hr^-1 iv"]) {
  assert.ok(fieldCorrect(ivRateField, variant), `Expected suffixed negative-exponent variant "${variant}" to pass for mg/hr IV`);
}
assert.ok(!fieldCorrect(ivRateField, "15 mg*hr^-1 PO"), "Expected wrong clinical suffix PO to fail for mg/hr IV");

// Cross-scale numeric aliases bounded to exact decimal equality (never reusing primary field decimals)
const crossScaleAliasField = numericField("mg", "500", 0, {
  accepted: ["0.5 g"],
});
assert.ok(fieldCorrect(crossScaleAliasField, "500"), "Expected primary value 500 to pass");
assert.ok(fieldCorrect(crossScaleAliasField, "500 mg"), "Expected primary value 500 mg to pass");
assert.ok(fieldCorrect(crossScaleAliasField, "0.5 g"), "Expected exact cross-scale alias 0.5 g to pass");
assert.ok(fieldCorrect(crossScaleAliasField, "0.50 g"), "Expected equivalent exact decimal 0.50 g to pass");
assert.ok(!fieldCorrect(crossScaleAliasField, "0 g"), "Expected clinically wrong 0 g to fail for 500 mg / 0.5 g");
assert.ok(!fieldCorrect(crossScaleAliasField, "1 g"), "Expected clinically wrong 1 g to fail for 500 mg / 0.5 g");
assert.ok(!fieldCorrect(crossScaleAliasField, "0.54 g"), "Expected imprecise cross-scale 0.54 g to fail for 500 mg / 0.5 g");

const crossScaleIntAliasField = numericField("mg", "1000", 0, {
  accepted: ["1 g"],
});
assert.ok(fieldCorrect(crossScaleIntAliasField, "1 g"), "Expected exact 1 g to pass for 1000 mg / 1 g");
assert.ok(fieldCorrect(crossScaleIntAliasField, "1.0 g"), "Expected exact 1.0 g to pass for 1000 mg / 1 g");
assert.ok(!fieldCorrect(crossScaleIntAliasField, "0.5 g"), "Expected clinically wrong 0.5 g to fail for 1000 mg / 1 g");
assert.ok(!fieldCorrect(crossScaleIntAliasField, "1.5 g"), "Expected clinically wrong 1.5 g to fail for 1000 mg / 1 g");

console.log("Verified canonical pharmacy unit normalization, algebraic exponent parsing, clinical suffixes, incompatible unit rejection, and symmetric half-ULP tolerance.");
