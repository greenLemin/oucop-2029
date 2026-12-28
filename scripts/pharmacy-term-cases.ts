import assert from "node:assert/strict";
import { askTerms, excerpt, ftsTerms, tokens } from "../lib/finals/evidence";
import { ftsQuery } from "../lib/fts-query";

type Pair = { group: string; query: string; page: string };

const positives: Pair[] = [
  { group: "greek", query: "β-blocker", page: "beta-blocker" },
  { group: "greek", query: "beta-lactams", page: "β-lactam" },
  { group: "greek", query: "α1", page: "alpha-1" },
  { group: "greek", query: "beta-2", page: "β₂" },
  { group: "greek", query: "5-alpha-reductase", page: "5α-reductase" },
  { group: "greek", query: "11β-HSD2", page: "11-beta-HSD2" },
  { group: "greek", query: "TNF-alpha", page: "TNF-α" },
  { group: "greek", query: "NF-κB", page: "NF-kappaB" },
  { group: "greek", query: "λz", page: "lambda-z" },
  { group: "greek", query: "PGF₂α", page: "PGF2alpha" },
  { group: "greek", query: "τ", page: "tau" },
  { group: "greek", query: "beta blocker", page: "β-blockers" },
  { group: "subscript", query: "LTB4", page: "LTB₄" },
  { group: "subscript", query: "5-HT3", page: "5-HT₃" },
  { group: "subscript", query: "C_max", page: "Cmax" },
  { group: "subscript", query: "V_d", page: "Vd" },
  { group: "subscript", query: "k_el", page: "kel" },
  { group: "subscript", query: "t1/2β", page: "t½" },
  { group: "subscript", query: "t_1/2", page: "t1/2" },
  { group: "microgram", query: "mcg", page: "μg" },
  { group: "microgram", query: "µg", page: "mcg" },
  { group: "microgram", query: "micrograms", page: "mcg" },
  { group: "microgram", query: "ug", page: "μg" },
  { group: "microgram", query: "μL", page: "microliter" },
  { group: "microgram", query: "μmol", page: "umol" },
  { group: "pk", query: "Vm", page: "Vm" },
  { group: "pk", query: "fu", page: "fu" },
  { group: "pk", query: "Vc", page: "Vc" },
  { group: "pk", query: "V3", page: "V3" },
  { group: "pk", query: "Ki", page: "Ki" },
  { group: "pk", query: "k0", page: "k0" },
  { group: "pk", query: "Css", page: "C-ss" },
  { group: "pk", query: "Tmax", page: "T-max" },
  { group: "pk", query: "ClCr", page: "CrCl" },
  { group: "hyphen", query: "steady state", page: "steady-state" },
  { group: "hyphen", query: "half-life", page: "half life" },
  { group: "hyphen", query: "half‐life", page: "half-life" },
  { group: "hyphen", query: "drug–drug", page: "drug-drug" },
  { group: "hyphen", query: "COX-2", page: "COX2" },
  { group: "hyphen", query: "COX 2", page: "COX-2" },
  { group: "hyphen", query: "GLP1", page: "GLP-1" },
  { group: "hyphen", query: "5HT3", page: "5-HT3" },
  { group: "hyphen", query: "non-selective", page: "nonselective" },
  { group: "hyphen", query: "antiinflammatory", page: "anti-inflammatory" },
  { group: "hyphen", query: "first pass", page: "first-pass" },
  { group: "unit", query: "500 mg", page: "500mg" },
  { group: "unit", query: "250mg", page: "250 mg" },
  { group: "unit", query: "15 μg", page: "15μg" },
  { group: "unit", query: "milligrams", page: "mg" },
  { group: "unit", query: "ng/mL", page: "nanogram" },
  { group: "unit", query: "20-25 mg", page: "20-25mg" },
];

const negatives: Pair[] = [
  { group: "greek", query: "α1", page: "α2" },
  { group: "greek", query: "β-blocker", page: "α-blocker" },
  { group: "greek", query: "5α-reductase", page: "5β-reductase" },
  { group: "greek", query: "betamethasone", page: "beta" },
  { group: "greek", query: "alphabet", page: "α" },
  { group: "greek", query: "μ", page: "mu" },
  { group: "subscript", query: "5-HT3", page: "5-HT2" },
  { group: "subscript", query: "Ca2", page: "Ca" },
  { group: "microgram", query: "mcg", page: "mg" },
  { group: "microgram", query: "μg", page: "mg" },
  { group: "microgram", query: "μM", page: "mM" },
  { group: "microgram", query: "McGraw", page: "mcg" },
  { group: "pk", query: "Cmax", page: "Cmin" },
  { group: "pk", query: "V1", page: "V2" },
  { group: "pk", query: "ka", page: "ke" },
  { group: "pk", query: "ke", page: "kel" },
  { group: "hyphen", query: "COX-1", page: "COX2" },
  { group: "hyphen", query: "non-selective", page: "selective" },
  { group: "hyphen", query: "anti-inflammatory", page: "inflammatory" },
  { group: "hyphen", query: "hydralazine", page: "hydroxyzine" },
  { group: "hyphen", query: "prednisone", page: "prednisolone" },
  { group: "hyphen", query: "first-order", page: "zero-order" },
  { group: "hyphen", query: "in-patient", page: "outpatient" },
  { group: "unit", query: "5mg", page: "5mcg" },
  { group: "unit", query: "103rd", page: "103" },
  { group: "unit", query: "100x", page: "100" },
  { group: "unit", query: "0.125mg", page: "125" },
  { group: "unit", query: "ng", page: "Ng" },
];

const filler = "Background notes describe routine coursework logistics and scheduling. ".repeat(14);

type ExcerptCase = { name: string; query: string; text: string; want: string[]; limit: number };
const excerptCases: ExcerptCase[] = [
  { name: "greek alias", query: "beta-lactamase", text: filler + "Clavulanate inhibits β-lactamase enzymes. " + filler, want: ["β-lactamase"], limit: 220 },
  { name: "microgram alias", query: "mcg levothyroxine", text: "levothyroxine overview. " + filler + "levothyroxine 50 μg daily. " + filler, want: ["levothyroxine", "μg"], limit: 160 },
  { name: "compound alias", query: "steady state", text: filler + "Accumulation reaches steady-state after five intervals. " + filler, want: ["steady-state"], limit: 200 },
  { name: "unicode hyphen", query: "half-life", text: filler + "The half‐life is six hours. " + filler, want: ["half‐life"], limit: 200 },
  { name: "later cluster", query: "warfarin bleeding", text: "warfarin intro. " + filler + "bleeding intro. " + filler + "warfarin bleeding risk. " + filler, want: ["warfarin bleeding"], limit: 200 },
  { name: "drug over units", query: "digoxin 250 mcg", text: "Aspirin 250 mcg placebo. " + filler + "digoxin toxicity. " + filler, want: ["digoxin"], limit: 200 },
  { name: "glued dose", query: "vancomycin 750 mg", text: "vancomycin intro. " + filler + "vancomycin 750mg infused. " + filler, want: ["750mg"], limit: 160 },
  { name: "short pk", query: "fu", text: filler + "Protein binding lowers fu. " + filler, want: ["fu"], limit: 160 },
];

function overlap(query: string, page: string) {
  const pageTerms = new Set(tokens(page));
  return askTerms(query).filter((term) => pageTerms.has(term));
}

export function measurePharmacyTerms() {
  const groups: Record<string, { matched: number; total: number; falseMatches: number; negatives: number }> = {};
  const bucket = (group: string) => (groups[group] ??= { matched: 0, total: 0, falseMatches: 0, negatives: 0 });
  const misses: string[] = [];
  const falseHits: string[] = [];
  for (const item of positives) {
    const g = bucket(item.group);
    g.total++;
    if (overlap(item.query, item.page).length) g.matched++;
    else misses.push(`${item.query} -> ${item.page}`);
  }
  for (const item of negatives) {
    const g = bucket(item.group);
    g.negatives++;
    const hits = overlap(item.query, item.page);
    if (hits.length) {
      g.falseMatches++;
      falseHits.push(`${item.query} -> ${item.page} (${hits.join(",")})`);
    }
  }
  const excerptMisses: string[] = [];
  for (const item of excerptCases) {
    const out = excerpt(item.text, askTerms(item.query), item.limit);
    if (out.length > item.limit || !item.want.every((w) => out.includes(w.normalize("NFKC")))) excerptMisses.push(item.name);
  }
  return {
    groups,
    matched: positives.length - misses.length,
    positives: positives.length,
    falseMatches: falseHits.length,
    negatives: negatives.length,
    excerpts: excerptCases.length - excerptMisses.length,
    excerptTotal: excerptCases.length,
    misses,
    falseHits,
    excerptMisses,
  };
}

export function verifyPharmacyTerms() {
  const result = measurePharmacyTerms();
  assert.deepEqual(result.misses, [], "pharmacy term variants should match");
  assert.deepEqual(result.falseHits, [], "distinct pharmacy terms should stay separate");
  assert.deepEqual(result.excerptMisses, [], "excerpts should select the pharmacy evidence");

  assert.deepEqual(tokens("Css Vss"), ["css", "vss"]);
  assert.deepEqual(tokens("beta-lactams"), ["beta-lactam"]);
  assert.deepEqual(ftsTerms("β-lactams 15µg"), ["β-lactams", "15μg"]);
  for (const item of [...positives, ...negatives]) {
    const query = ftsQuery(ftsTerms(item.query));
    if (query) assert.ok(query.split(" OR ").every((part) => /^"[^"\\]+"$/.test(part)), `unsafe tsquery for ${item.query}`);
  }
  // Offsets stay aligned after NFKC expansion and surrogate pairs.
  const offsetText = "𝐶0 ﬁ ".repeat(60) + "Target β₂-agonist response. " + "tail ".repeat(80);
  const offsetOut = excerpt(offsetText, askTerms("beta2-agonist"), 120);
  assert.ok(offsetOut.includes("β2-agonist") && offsetOut.length <= 120, offsetOut);

  console.log(`Pharmacy term checks passed (${result.matched}/${result.positives} variants, 0/${result.negatives} false matches, ${result.excerpts}/${result.excerptTotal} excerpts).`);
}
