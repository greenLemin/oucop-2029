import { normalizeFtsText } from "../fts-query";

export const pharmacyShortTerms = "d1 d2 d3 e1 e2 e3 fu gq gs h3 h4 k0 kd ki lh m0 m1 r0 ug v3 vc vm μl μg".split(" ");

export const protectedPharmacyTerms = new Set("css vss clss vdss cmaxss cminss cssmax cssmin mosm".split(" "));

const units = new Map<string, string>([
  ["mcg", "mcg"], ["μg", "mcg"], ["ug", "mcg"], ["microgram", "mcg"], ["micrograms", "mcg"],
  ["mg", "mg"], ["milligram", "mg"], ["milligrams", "mg"],
  ["ng", "ng"], ["nanogram", "ng"], ["nanograms", "ng"],
  ["kg", "kg"], ["kilogram", "kg"], ["kilograms", "kg"],
  ["ml", "ml"], ["milliliter", "ml"], ["milliliters", "ml"], ["millilitre", "ml"], ["millilitres", "ml"],
  ["μl", "μl"], ["microliter", "μl"], ["microliters", "μl"], ["microlitre", "μl"], ["microlitres", "μl"],
  ["dl", "dl"],
  ["μmol", "μmol"], ["umol", "μmol"], ["micromole", "μmol"], ["micromoles", "μmol"],
  ["mmol", "mmol"], ["millimole", "mmol"], ["millimoles", "mmol"],
  ["nmol", "nmol"], ["nanomole", "nmol"], ["nanomoles", "nmol"],
  ["meq", "meq"], ["milliequivalent", "meq"], ["milliequivalents", "meq"],
  ["iu", "iu"], ["mosm", "mosm"], ["kcal", "kcal"],
]);
const unitTerms = new Set(units.values());

export function isDoseTerm(term: string) {
  return unitTerms.has(term) || /^\d+(?:-\d+)?$/.test(term);
}

const greekLetters: Record<string, string> = {
  α: "alpha", β: "beta", γ: "gamma", δ: "delta", ε: "epsilon", κ: "kappa", λ: "lambda",
  σ: "sigma", ς: "sigma", τ: "tau", ω: "omega", θ: "theta",
};
const greekName = "alpha|beta|gamma|delta|epsilon|kappa|lambda|sigma|tau|omega|theta";
const greekNameSet = new Set(greekName.split("|"));
const greekChar = /[αβγδεκλσςτωθ]/u;
const greekPair = /[\u0370-\u03ff]{2}/u;
const latinGreek = new RegExp(`^(?:(\\d+)(${greekName})|(${greekName})(\\d+)|(kappa|lambda)([a-z])|(pgf2|tnf|ifn|tgf|il1|ppar)(${greekName}))$`);
const greekHeads = new Set("blocker agonist antagonist lactam lactamase adrenergic adrenoceptor receptor globulin carotene oxidation hydroxylase reductase interferon tocopherol lipoic".split(" "));

type Segment = { greek: boolean; value: string };

function greekSegments(word: string): Segment[] | undefined {
  const segments: Segment[] = [];
  let found = false;
  for (const part of word.split("-")) {
    if (!part) return undefined;
    if (greekChar.test(part)) {
      if (greekPair.test(part)) return undefined;
      for (const piece of part.match(/[αβγδεκλσςτωθ]|[^αβγδεκλσςτωθ]+/gu) ?? []) {
        const name = greekLetters[piece];
        if (name) {
          found = true;
          segments.push({ greek: true, value: name });
        } else if (/^[a-z0-9]+$/.test(piece)) {
          segments.push({ greek: false, value: piece });
        } else return undefined;
      }
    } else if (greekNameSet.has(part)) {
      found = true;
      segments.push({ greek: true, value: part });
    } else {
      const match = latinGreek.exec(part);
      if (!match) {
        segments.push({ greek: false, value: part });
        continue;
      }
      found = true;
      if (match[1]) segments.push({ greek: false, value: match[1] }, { greek: true, value: match[2] });
      else if (match[3]) segments.push({ greek: true, value: match[3] }, { greek: false, value: match[4] });
      else if (match[5]) segments.push({ greek: true, value: match[5] }, { greek: false, value: match[6] });
      else segments.push({ greek: false, value: match[7] }, { greek: true, value: match[8] });
    }
  }
  return found ? segments : undefined;
}

function canonicalGreek(word: string) {
  const segments = greekSegments(word);
  if (!segments) return "";
  const chunks: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment.greek) {
      chunks.push(segment.value);
      continue;
    }
    const previous = segments[i - 1];
    const next = segments[i + 1];
    if (previous && !previous.greek && /\d$/.test(previous.value)) {
      chunks[chunks.length - 1] += segment.value;
      continue;
    }
    let chunk = segment.value;
    if (next && !next.greek && (/^\d+$/.test(next.value) ||
      ((chunk === "kappa" || chunk === "lambda") && /^[a-z]$/.test(next.value)))) {
      chunk += next.value;
      i++;
    }
    chunks.push(chunk);
  }
  return chunks.join("-");
}

const pkSymbols = new Set("cmax cmin css cavg cav c0 tmax tmin tlag tinf tdur vd vss vc vmax vm v1 v2 v3 ke kel ka km ki kd k0 r0 fu fb clt clr clh clint clcr crcl ec50 ic50 ed50 ld50 td50 emax pka auc aumc mrt".split(" "));
const pkAliases = new Map([["clcr", "crcl"]]);

const idPrefixes = new Set("cox glp gip il sglt dpp cyp cd her jak pcsk hiv tlr parp vegf mhc hla ugt oatp oat mrp mdr cyslt blt pla pde sirt hdac bcl ctla gaba".split(" "));
const spacedIdPrefixes = new Set("cox glp gip sglt dpp cyp jak pcsk pde".split(" "));
const closedPrefixes = new Set("non anti pre post co hyper hypo intra inter sub semi multi poly".split(" "));
const closedWords = new Map([["in-patient", "inpatient"], ["out-patient", "outpatient"], ["ace-i", "acei"], ["health-care", "healthcare"]]);

const spacedCompounds = new Set([
  "half-life", "steady-state", "first-pass", "first-order", "zero-order", "second-order", "first-line", "second-line",
  "first-generation", "second-generation", "third-generation", "fourth-generation", "extended-release",
  "immediate-release", "delayed-release", "sustained-release", "controlled-release", "modified-release",
  "long-acting", "short-acting", "rapid-acting", "intermediate-acting", "low-dose", "high-dose", "off-label",
  "drug-drug", "drug-food", "blood-pressure", "proton-pump", "salt-factor", "side-chain", "gram-negative",
  "gram-positive", "michaelis-menten", "calcium-channel", "once-daily", "twice-daily", "loading-dose",
  "maintenance-dose", "concentration-time", "dose-dependent", "dose-independent", "time-dependent",
  "time-independent", "capacity-limited", "rate-limiting", "rate-limited", "protein-binding", "narrow-therapeutic",
  "broad-spectrum", "narrow-spectrum",
]);

function compoundAlias(word: string) {
  const closed = closedWords.get(word);
  if (closed) return closed;
  const serotonin = /^5-?(ht|lox|hpete|fu)(\d*[a-z]?)$/.exec(word);
  if (serotonin) return `5${serotonin[1]}${serotonin[2]}`;
  const id = /^([a-z]+)-(\d+[a-z]?)$/.exec(word);
  if (id && idPrefixes.has(id[1])) return id[1] + id[2];
  const parts = word.split("-");
  if (parts.length !== 2) return "";
  const [left, right] = parts;
  if (pkSymbols.has(left + right)) return left + right;
  if (closedPrefixes.has(left) && /^[a-z]{4,}$/.test(right)) return left + right;
  return "";
}

const maybeGreek = new RegExp(`[αβγδεκλσςτωθ]|${greekName}`, "u");

function canonicalWord(word: string) {
  const unit = units.get(word);
  if (unit) return unit;
  const pk = pkAliases.get(word);
  if (pk) return pk;
  if (maybeGreek.test(word)) {
    const greek = canonicalGreek(word);
    if (greek) return greek;
  }
  if (!word.includes("-")) return word;
  const compound = compoundAlias(word);
  return compound ? pkAliases.get(compound) ?? compound : word;
}

export type PharmacyAlias = { word: string; start: number; end: number };
export type Lexeme = { word: string; start: number; end: number };

const gluedDose = /^(\d+(?:-\d+)?)-?([a-zμ]+)$/u;
const unicodeCompound = /[\p{L}\p{N}]+(?:[-\u2010\u2011\u2013][\p{L}\p{N}]+)+/gu;
const underscoreSymbol = /(?<![\p{L}\p{N}_])([a-z]{1,3})_([a-z0-9]{1,4})(?![\p{L}\p{N}_])/giu;
const halfLifeVariant = /(?<![\p{L}\p{N}_])t(?:_|\s)?(?:½|(?:1|₁)[/⁄](?:2|₂))(?:-?(α|β|γ|alpha|beta|gamma))?(?![\p{L}\p{N}])/giu;

function fold(raw: string) {
  return normalizeFtsText(raw).toLowerCase().replace(/⁄/g, "/");
}

function lexemeAliases(text: string, lexeme: Lexeme, out: PharmacyAlias[]) {
  const { word, start, end } = lexeme;
  if (word === "ng") {
    if (text[end] === "/" || text[start - 1] === "/") out.push({ word: "ng", start, end });
    return;
  }
  const canonical = canonicalWord(word);
  if (canonical !== word) out.push({ word: canonical, start, end });
  if (word.charCodeAt(0) >= 48 && word.charCodeAt(0) <= 57) {
    const dose = gluedDose.exec(word);
    const unit = dose && units.get(dose[2]);
    if (dose && unit) {
      const decimal = text[start - 1] === "." && /\d/.test(text[start - 2] ?? "");
      if (!decimal) out.push({ word: dose[1], start, end });
      out.push({ word: unit, start, end });
    }
  }
}

function greekMarker(word: string) {
  return greekLetters[word] ?? (greekNameSet.has(word) ? word : "");
}

function pairAlias(left: string, right: string) {
  const marker = greekMarker(left);
  if (marker) {
    if (/^\d$/.test(right)) return marker + right;
    const head = right.replace(/s$/, "");
    if (greekHeads.has(right) || greekHeads.has(head)) return `${marker}-${right}`;
  }
  const trailing = greekMarker(right);
  if (trailing && (left === "pgf2" || left === "tnf" || left === "ifn" || left === "tgf" || left === "ppar")) {
    return canonicalGreek(`${left}-${trailing}`);
  }
  if (spacedIdPrefixes.has(left) && (left === "cyp" ? /^(?:450|\d[a-z]\d{0,2})$/ : /^\d$/).test(right)) return left + right;
  const joined = `${left}-${right}`;
  if (spacedCompounds.has(joined) || spacedCompounds.has(joined.replace(/s$/, ""))) return joined;
  return "";
}

export function pharmacyAliases(text: string, lexemes: readonly Lexeme[]) {
  const out: PharmacyAlias[] = [];
  for (let i = 0; i < lexemes.length; i++) {
    const lexeme = lexemes[i];
    lexemeAliases(text, lexeme, out);
    const next = lexemes[i + 1];
    if (!next) continue;
    const gap = text.slice(lexeme.end, next.start);
    if (gap !== " " && gap !== "- ") continue;
    const alias = pairAlias(lexeme.word, next.word);
    if (alias) out.push({ word: alias, start: lexeme.start, end: next.end });
  }
  if (/[\u2010\u2011\u2013]/u.test(text)) {
    for (const match of text.matchAll(unicodeCompound)) {
      if (!/[\u2010\u2011\u2013]/u.test(match[0])) continue;
      const folded = fold(match[0]);
      if (folded.includes("\u2013") && !folded.split("\u2013").every((part) => /^[a-z]+(?:-[a-z0-9]+)*$/.test(part)) &&
        !/^\d+(?:\u2013\d+)+$/.test(folded)) continue;
      const word = folded.replace(/[\u2010\u2011\u2013]/gu, "-");
      const start = match.index;
      const end = start + match[0].length;
      out.push({ word, start, end });
      lexemeAliases(text, { word, start, end }, out);
    }
  }
  if (text.includes("_")) {
    for (const match of text.matchAll(underscoreSymbol)) {
      const word = (match[1] + match[2]).toLowerCase();
      if (pkSymbols.has(word)) out.push({ word: pkAliases.get(word) ?? word, start: match.index, end: match.index + match[0].length });
    }
  }
  if (/t[_ ]?(?:½|1|₁)/iu.test(text)) {
    for (const match of text.matchAll(halfLifeVariant)) {
      const raw = match[0];
      const phase = match[1]?.toLowerCase();
      if (!phase && !/^t[_ ]/i.test(raw)) continue;
      const start = match.index;
      const end = start + raw.length;
      out.push({ word: "t1/2", start, end });
      if (phase) out.push({ word: "t1/2" + (greekLetters[phase] ?? phase), start, end });
    }
  }
  return out;
}

const greekSymbols = Object.fromEntries(Object.entries(greekLetters).filter(([c]) => c !== "ς").map(([c, n]) => [n, c]));

/** Spellings a slide may use for a canonical term. */
export function pharmacyVariants(word: string): string[] {
  if (word === "crcl") return ["clcr"];
  if (word === "clcr") return ["crcl"];
  const greek = new RegExp(`^(${greekName})(\\d*)$`).exec(word);
  if (greek) return [greekSymbols[greek[1]] + greek[2]];
  const id = /^([a-z]+)(\d+[a-z]?)$/.exec(word);
  if (id && idPrefixes.has(id[1])) return [`${id[1]}-${id[2]}`];
  return [];
}

export function canonicalPharmacyWord(word: string) {
  return canonicalWord(word);
}
