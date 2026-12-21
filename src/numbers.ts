// Number lock (SPEC 7.4): find numbers in a Telugu, Hindi or code-mixed English line,
// replace each with a placeholder like ⟦N1⟧ before translation, check the translator kept
// every placeholder exactly once, and put the numbers back as digits.

export type LockedNumber = {
  id: string; // "N1"
  source: string; // the text that was replaced, e.g. "पंद्रह हज़ार"
  value: number;
  currency: boolean; // source had ₹, Rs, or a spoken rupee word
  /** Optional Telugu fused case suffix stripped from the final word (e.g. "కి" in "పదిహేను వేలకి"). Not auto-appended by restoreNumbers so target-side suffixes are not duplicated. */
  suffix?: string;
  /** True when the source number carried a Telugu ordinal ending (e.g. "ో" in "పదో తారీఖు"). */
  ordinal?: boolean;
};

export type LockResult = { masked: string; numbers: LockedNumber[] };

export type CheckResult = {
  ok: boolean;
  missing: string[];
  duplicated: string[];
  unknown: string[];
};

type Unit = { kind: "unit"; value: number; ambiguous?: boolean };
type Scale = { kind: "scale"; value: number; multiplyCurrent: boolean };
type Frac = { kind: "frac"; delta: number };
type Point = { kind: "point" };
type Lex = Unit | Scale | Frac | Point;

// Strip nukta, unify chandrabindu with anusvara, so ज़/ज and पाँच/पांच match.
export function normKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\u093C/g, "")
    .replace(/\u0901/g, "\u0902")
    .normalize("NFC")
    .toLowerCase();
}

const LEX = new Map<string, Lex>();
const unit = (words: string, value: number, ambiguous = false) => {
  for (const w of words.split("|")) LEX.set(normKey(w), { kind: "unit", value, ambiguous });
};
const scale = (words: string, value: number, multiplyCurrent: boolean) => {
  for (const w of words.split("|")) LEX.set(normKey(w), { kind: "scale", value, multiplyCurrent });
};

// Hindi 0-99
const HINDI = [
  "शून्य", "एक", "दो", "तीन", "चार", "पाँच|पांच", "छह|छः|छे|छै", "सात", "आठ", "नौ",
  "दस", "ग्यारह", "बारह", "तेरह", "चौदह", "पंद्रह|पन्द्रह", "सोलह", "सत्रह", "अठारह", "उन्नीस",
  "बीस", "इक्कीस", "बाईस", "तेईस", "चौबीस", "पच्चीस", "छब्बीस", "सत्ताईस", "अट्ठाईस", "उनतीस",
  "तीस", "इकतीस", "बत्तीस", "तैंतीस", "चौंतीस", "पैंतीस", "छत्तीस", "सैंतीस", "अड़तीस", "उनतालीस",
  "चालीस", "इकतालीस", "बयालीस", "तैंतालीस", "चौवालीस|चवालीस", "पैंतालीस", "छियालीस", "सैंतालीस", "अड़तालीस", "उनचास",
  "पचास", "इक्यावन", "बावन", "तिरपन", "चौवन", "पचपन", "छप्पन", "सत्तावन", "अट्ठावन", "उनसठ",
  "साठ", "इकसठ", "बासठ", "तिरसठ", "चौंसठ", "पैंसठ", "छियासठ", "सड़सठ", "अड़सठ", "उनहत्तर",
  "सत्तर", "इकहत्तर", "बहत्तर", "तिहत्तर", "चौहत्तर", "पचहत्तर", "छिहत्तर", "सतहत्तर", "अठहत्तर", "उन्यासी|उनासी",
  "अस्सी", "इक्यासी", "बयासी", "तिरासी", "चौरासी", "पचासी", "छियासी", "सत्तासी", "अट्ठासी", "नवासी",
  "नब्बे", "इक्यानवे", "बानवे", "तिरानवे", "चौरानवे", "पचानवे", "छियानवे", "सत्तानवे", "अट्ठानवे", "निन्यानवे",
];
HINDI.forEach((w, i) => unit(w, i, i === 1 || i === 2)); // एक = "a", दो = "give"
unit("डेढ़|डेढ", 1.5);
unit("ढाई", 2.5);
unit("आधा|आधी|आधे", 0.5);
scale("सौ", 100, true);
scale("हज़ार|हजार", 1000, false);
scale("लाख", 100000, false);
scale("करोड़|करोड", 10000000, false);
LEX.set(normKey("साढ़े"), { kind: "frac", delta: 0.5 });
LEX.set(normKey("सवा"), { kind: "frac", delta: 0.25 });
LEX.set(normKey("पौने"), { kind: "frac", delta: -0.25 });
LEX.set(normKey("दशमलव"), { kind: "point" });

// Telugu
const TELUGU_UNITS: [string, number, boolean?][] = [
  ["సున్నా", 0], ["ఒకటి|ఒక|ఒక్క|ఒక్కటి", 1, true], ["రెండు", 2], ["మూడు", 3], ["నాలుగు", 4],
  ["ఐదు|అయిదు", 5], ["ఆరు", 6, true], ["ఏడు", 7, true], ["ఎనిమిది", 8], ["తొమ్మిది", 9],
  ["పది", 10], ["పదకొండు", 11], ["పన్నెండు", 12], ["పదమూడు", 13], ["పద్నాలుగు", 14],
  ["పదిహేను|పదహేను", 15], ["పదహారు", 16], ["పదిహేడు", 17], ["పద్దెనిమిది", 18], ["పంతొమ్మిది|పందొమ్మిది", 19],
];
const TELUGU_TENS: [string, number][] = [
  ["ఇరవై|ఇరవయ్యి|ఇరవయ్", 20], ["ముప్పై|ముప్ఫై|ముప్పయ్", 30], ["నలభై|నలబై", 40], ["యాభై|యాబై", 50],
  ["అరవై", 60], ["డెబ్బై", 70], ["ఎనభై|ఎనబై", 80], ["తొంభై|తొంబై", 90],
];
for (const [w, v, a] of TELUGU_UNITS) unit(w, v, a ?? false);
for (const [w, v] of TELUGU_TENS) unit(w, v);
unit("అర", 0.5, true);
unit("పావు", 0.25);
unit("ముప్పావు", 0.75);
scale("వంద|వందలు|వందల|నూరు", 100, true);
scale("వెయ్యి|వేయి|వేలు|వేల", 1000, false);
scale("లక్ష|లక్షలు|లక్షల", 100000, false);
scale("కోటి|కోట్లు|కోట్ల", 10000000, false);
LEX.set(normKey("పాయింట్"), { kind: "point" });

// English (code-mixed)
const EN = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
  "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
EN.forEach((w, i) => unit(w, i, i === 1));
["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].forEach((w, i) => unit(w, (i + 2) * 10));
unit("half", 0.5, true);
scale("hundred", 100, true);
scale("thousand", 1000, false);
scale("lakh|lakhs|lac", 100000, false);
scale("crore|crores", 10000000, false);
LEX.set("point", { kind: "point" });

// Case and other endings that fuse onto Telugu number words: వేలకి, రోజుల్లో, వందలో.
const TELUGU_SUFFIXES = ["ల్లో", "లలో", "లకు", "లకి", "దాకా", "వరకు", "కైనా", "లో", "కి", "కు", "కే", "తో", "నే", "ని", "ను"];

// Nouns that make a small or ambiguous number a real quantity worth locking.
const UNIT_NOUNS = [
  // Hindi
  "मीटर", "गज", "इंच", "सेंटीमीटर", "सेमी", "ग्राम", "किलो", "रुपय", "रुपए", "रुपये", "रूपये", "प्रतिशत", "फ़ीसदी", "दिन", "हफ़्त", "महीन", "पीस", "साड़ी", "साड़ियाँ", "तारीख", "बजे", "घंट",
  // Telugu
  "మీటర్", "మీటరు", "గజ", "అంగుళ", "సెంటీమీటర్", "గ్రాము", "కిలో", "రూపాయ", "శాతం", "రోజు", "రోజుల", "వారా", "నెల", "పీస్", "పీసు", "పీసే", "చీర", "తారీఖు", "గంట",
  // English
  "meter", "metre", "yard", "inch", "cm", "gram", "kilo", "kg", "rupee", "rs", "percent", "day", "week", "month", "piece", "saree", "sari", "pm", "am", "hour",
].map(normKey);
// Exact spoken currency words consumed with a preceding number so ₹ is not duplicated next to the word.
const CURRENCY_WORDS = new Set([
  "रुपये", "रुपए", "रूपये", "रुपया", "रुपयों",
  "రూపాయలు", "రూపాయ", "రూపాయి", "రూపాయల",
  "rupees", "rupee",
].map(normKey));
const RANGE_WORDS = new Set(["से", "to", "నుంచి", "నుండి", "-", "या", "or", "లేదా"].map(normKey));
const SIZE_WORDS = new Set(["साइज़", "साइज", "size", "సైజు", "సైజ్"].map(normKey));

type LexMatch = { lex: Lex; suffix?: string; ordinal?: boolean };

function lookupWithMeta(word: string): LexMatch | null {
  const k = normKey(word);
  const direct = LEX.get(k);
  if (direct) return { lex: direct };
  // Telugu: strip up to two endings (వేలకి, రోజుల్లో), then try "and a half" (ఐదున్నర) and ordinals (పదో).
  const stems: Array<{ stem: string; suffix: string }> = [{ stem: k, suffix: "" }];
  const seen = new Set<string>([k]);
  for (let pass = 0; pass < 2; pass++) {
    for (const cur of [...stems]) {
      for (const suf of TELUGU_SUFFIXES) {
        if (!cur.stem.endsWith(suf) || cur.stem.length <= suf.length + 1) continue;
        const st = cur.stem.slice(0, -suf.length);
        const fullSuffix = suf + cur.suffix;
        const hit = LEX.get(st);
        if (hit) return { lex: hit, suffix: fullSuffix };
        if (!seen.has(st)) {
          seen.add(st);
          stems.push({ stem: st, suffix: fullSuffix });
        }
      }
    }
  }
  for (const cur of stems) {
    const special = lookupTeluguFormsWithMeta(cur.stem);
    if (special) {
      const fullSuffix = (special.suffix ?? "") + cur.suffix;
      return {
        lex: special.lex,
        ...(fullSuffix ? { suffix: fullSuffix } : {}),
        ...(special.ordinal ? { ordinal: true } : {}),
      };
    }
  }
  return null;
}

function lookupTeluguFormsWithMeta(stem: string): LexMatch | null {
  if (stem.endsWith("న్నర")) {
    const base = LEX.get(stem.slice(0, -"న్నర".length));
    if (base && base.kind === "unit") return { lex: { kind: "unit", value: base.value + 0.5 } };
  }
  if (stem.endsWith("ో")) {
    for (const end of ["ి", "ు"]) {
      const base = LEX.get(stem.slice(0, -1) + end);
      if (base && base.kind === "unit" && Number.isInteger(base.value)) {
        return { lex: { kind: "unit", value: base.value }, suffix: "ో", ordinal: true };
      }
    }
  }
  // Fused Telugu tens + unit: ఇరవైఐదు
  for (const [words, tens] of TELUGU_TENS) {
    for (const t of words.split("|")) {
      if (stem.startsWith(t) && stem.length > t.length) {
        const rest = LEX.get(stem.slice(t.length));
        if (rest && rest.kind === "unit" && rest.value > 0 && rest.value < 10) {
          return { lex: { kind: "unit", value: tens + rest.value } };
        }
      }
    }
  }
  return null;
}

function lexPartsWithMeta(text: string): LexMatch[] | null {
  const parts = text.split("-").filter(Boolean).map(lookupWithMeta);
  return parts.length && parts.every((l) => l) ? (parts as LexMatch[]) : null;
}

type Token = { start: number; end: number; text: string; digit: boolean };

const DIGIT_MAP: Record<string, string> = {};
"०१२३४५६७८९".split("").forEach((c, i) => (DIGIT_MAP[c] = String(i)));
"౦౧౨౩౪౫౬౭౮౯".split("").forEach((c, i) => (DIGIT_MAP[c] = String(i)));
const toAsciiDigits = (s: string) => s.replace(/[०-९౦-౯]/g, (c) => DIGIT_MAP[c] ?? c);

function tokenize(text: string): Token[] {
  const re = /(?:₹\s?|\bRs\.?\s?)?[0-9०-९౦-౯][0-9०-९౦-౯,]*(?:\.[0-9०-९౦-౯]+)?|[\p{L}\p{M}\u200C\u200D]+(?:-[\p{L}\p{M}\u200C\u200D]+)*|-/gu;
  const out: Token[] = [];
  for (const m of text.matchAll(re)) {
    const t = m[0];
    out.push({ start: m.index!, end: m.index! + t.length, text: t, digit: /[0-9०-९౦-౯]/.test(t) });
  }
  return out;
}

function digitValue(t: string): { value: number; currency: boolean } {
  const currency = /^(₹|Rs)/i.test(t);
  const n = toAsciiDigits(t).replace(/^(₹|Rs\.?)\s?/i, "").replace(/,/g, "");
  return { value: Number(n), currency };
}

const isUnitNoun = (t: Token | undefined) => !!t && !t.digit && UNIT_NOUNS.some((u) => normKey(t.text).startsWith(u));

type Group = {
  from: number;
  to: number;
  value: number;
  currency: boolean;
  strong: boolean;
  ambiguous: boolean;
  suffix?: string;
  ordinal?: boolean;
};

function readGroups(text: string, toks: Token[]): Group[] {
  const groups: Group[] = [];
  let i = 0;
  while (i < toks.length) {
    const first = toks[i];
    if (!first.digit && !lexPartsWithMeta(first.text)) { i++; continue; }
    let total = 0, current = 0, frac = 0, decimals: number[] | null = null;
    let strong = false, ambiguous = false, currency = false, units = 0, j = i;
    let lastSuffix: string | undefined;
    let lastOrdinal = false;
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (j > i && !/^\s*$/.test(text.slice(toks[j - 1].end, t.start))) break;
      if (t.digit) {
        const d = digitValue(t.text);
        current += d.value; currency ||= d.currency; strong = true; units++;
        lastSuffix = undefined; lastOrdinal = false;
        continue;
      }
      // English "and" inside a number: "two thousand and five"
      if (normKey(t.text) === "and" && j + 1 < toks.length && lexPartsWithMeta(toks[j + 1].text) && units > 0) continue;
      const matches = lexPartsWithMeta(t.text);
      if (!matches) break;
      for (const match of matches) {
        const { lex } = match;
        lastSuffix = match.suffix;
        lastOrdinal = !!match.ordinal;
        if (lex.kind === "frac") { frac = lex.delta; strong = true; }
        else if (lex.kind === "point") { decimals = []; strong = true; }
        else if (lex.kind === "unit") {
          if (decimals) { decimals.push(lex.value); continue; }
          current += lex.value + frac; frac = 0; units++;
          if (lex.ambiguous) ambiguous = true;
        } else {
          strong = true;
          if (lex.multiplyCurrent) current = (current || 1) * lex.value;
          else { total += (current || 1) * lex.value; current = 0; }
        }
      }
    }
    if (j === i) { i++; continue; }
    let value = total + current;
    if (decimals && decimals.length) value += Number("0." + decimals.join(""));
    // a lone word "point" or "half" with nothing else is not a number
    if (units === 0 && !strong) { i = j; continue; }
    // Spoken currency word immediately after the number group (whitespace only).
    if (j < toks.length && !toks[j].digit && /^\s*$/.test(text.slice(toks[j - 1].end, toks[j].start))) {
      if (CURRENCY_WORDS.has(normKey(toks[j].text))) {
        currency = true;
        strong = true;
        j++;
      }
    }
    if (units > 1 && !strong) ambiguous = false; // "twenty five" is clearly a number
    groups.push({
      from: i,
      to: j,
      value,
      currency,
      strong: strong || value >= 11,
      ambiguous: ambiguous && units === 1,
      ...(lastSuffix ? { suffix: lastSuffix } : {}),
      ...(lastOrdinal ? { ordinal: true } : {}),
    });
    i = j;
  }
  return groups;
}

function shouldLock(g: Group, toks: Token[], locked: Set<Group>, all: Group[]): boolean {
  if (g.strong) return true;
  const next = toks[g.to];
  const prev = toks[g.from - 1];
  if (isUnitNoun(next)) return true;
  if (prev && SIZE_WORDS.has(normKey(prev.text))) return true;
  // Range: "चार से पाँच दिन" locks चार because पाँच दिन is locked.
  if (next && RANGE_WORDS.has(normKey(next.text))) {
    const after = all.find((o) => o.from === g.to + 1);
    if (after && (locked.has(after) || isUnitNoun(toks[after.to]) || after.strong)) return true;
  }
  return !g.ambiguous && g.value >= 2 ? true : false;
}

export function lockNumbers(text: string): LockResult {
  const toks = tokenize(text);
  const groups = readGroups(text, toks);
  const locked = new Set<Group>();
  // Right to left so a range's second half is decided before its first.
  for (let k = groups.length - 1; k >= 0; k--) if (shouldLock(groups[k], toks, locked, groups)) locked.add(groups[k]);
  const numbers: LockedNumber[] = [];
  let masked = "", cursor = 0, n = 0;
  for (const g of groups) {
    if (!locked.has(g)) continue;
    const start = toks[g.from].start, end = toks[g.to - 1].end;
    const id = `N${++n}`;
    numbers.push({
      id,
      source: text.slice(start, end),
      value: g.value,
      currency: g.currency,
      ...(g.suffix ? { suffix: g.suffix } : {}),
      ...(g.ordinal ? { ordinal: true } : {}),
    });
    masked += text.slice(cursor, start) + `⟦${id}⟧`;
    cursor = end;
  }
  masked += text.slice(cursor);
  return { masked, numbers };
}

/** Values of the numbers a line contains (used to check translations made without placeholders). */
export function numberValues(text: string): number[] {
  return lockNumbers(text).numbers.map((x) => x.value).sort((a, b) => a - b);
}

const PLACEHOLDER = /⟦\s*(N\d+)\s*⟧/g;

export function checkPlaceholders(output: string, numbers: LockedNumber[]): CheckResult {
  const counts = new Map<string, number>();
  for (const m of output.matchAll(PLACEHOLDER)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  const ids = new Set(numbers.map((x) => x.id));
  const missing = numbers.filter((x) => !counts.has(x.id)).map((x) => x.id);
  const duplicated = [...counts].filter(([id, c]) => ids.has(id) && c > 1).map(([id]) => id);
  const unknown = [...counts.keys()].filter((id) => !ids.has(id));
  return { ok: !missing.length && !duplicated.length && !unknown.length, missing, duplicated, unknown };
}

export function formatNumber(x: LockedNumber): string {
  const s = Number.isInteger(x.value)
    ? new Intl.NumberFormat("en-IN").format(x.value)
    : String(Math.round(x.value * 100) / 100);
  return x.currency ? `₹${s}` : s;
}

export function restoreNumbers(output: string, numbers: LockedNumber[]): string {
  const byId = new Map(numbers.map((x) => [x.id, x]));
  return output.replace(PLACEHOLDER, (whole, id: string) => {
    const x = byId.get(id);
    return x ? formatNumber(x) : whole;
  });
}
