// Number lock (SPEC 7.4): find numbers in a line (digits in any script, plus Telugu, Hindi and English words),
// replace each with a placeholder like ⟦N1⟧ before translation, check the translator kept
// every placeholder exactly once, and put the numbers back as digits.
import type { Lang } from "./languages.ts";
import { nativeNumberWord, type NativeLang } from "./number-words.ts";

const PLACEHOLDER = /⟦\s*(N\d+)\s*⟧/g;

export type LockedNumber = {
  id: string; // "N1"
  source: string; // the text that was replaced, e.g. "पंद्रह हज़ार"
  value: number;
  currency: boolean; // source had ₹, Rs, or a spoken rupee word
  /** Optional Telugu fused case suffix stripped from the final word (e.g. "కి" in "పదిహేను వేలకి"). Not auto-appended by restoreNumbers so target-side suffixes are not duplicated. */
  suffix?: string;
  /** True when the source number carried a Telugu ordinal ending (e.g. "ో" in "పదో తారీఖు"). */
  ordinal?: boolean;
  /** Phone numbers, years and codes: spoken digit for digit, without commas. */
  plain?: string;
};

export type LockResult = {
  masked: string;
  numbers: LockedNumber[];
  /** The line has a number that may have been read wrongly: the owner should check it. */
  unsure?: boolean;
};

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
unit("सतरह|सत्तरह", 17);
unit("अट्ठारह|अठ्ठारह", 18);
unit("पंदरह", 15);
unit("चौदा", 14);
unit("तैतीस", 33);
unit("चवालिस", 44);
unit("नव्वे", 90);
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
scale("వంద|వందలు|వందల|నూరు|నూట", 100, true);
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

/** Numbers written as one word: పదివేలు, ఐదొందలు, లక్షన్నర, पाँचसौ, నూటయాభై. */
function lookupJoined(word: string): LexMatch[] | null {
  const k = normKey(word);
  const suffix = TELUGU_SUFFIXES.find((s) => k.endsWith(s));
  for (const w of suffix ? [k, k.slice(0, -suffix.length)] : [k]) {
    const meta = w === k ? {} : { suffix };
    const half = w.endsWith("న్నర") ? LEX.get(w.slice(0, -"న్నర".length)) : undefined;
    if (half?.kind === "scale") return [{ lex: { kind: "unit", value: 1.5 } }, { lex: half, ...meta }];
    const hundreds = /^(.+)ొంద(?:లు?)?$/u.exec(w);
    if (hundreds) {
      for (const end of ["ు", "ి"]) {
        const lex = LEX.get(hundreds[1] + end);
        if (lex?.kind === "unit") return [{ lex }, { lex: { kind: "scale", value: 100, multiplyCurrent: true }, ...meta }];
      }
    }
    for (let i = 2; i < w.length - 1; i++) {
      const a = LEX.get(w.slice(0, i)), b = LEX.get(w.slice(i));
      if ((a?.kind === "unit" && b?.kind === "scale") || (a?.kind === "scale" && b?.kind === "unit")) {
        return [{ lex: a }, { lex: b, ...meta }];
      }
    }
  }
  return null;
}

function lexPartsWithMeta(text: string): LexMatch[] | null {
  const one = lookupWithMeta(text);
  // Joined forms are for Telugu and Hindi only; English ones are written apart.
  return one ? [one] : /^[a-z-]+$/i.test(text) ? null : lookupJoined(text);
}

type Token = { start: number; end: number; text: string; digit: boolean };

// First digit of each supported script: Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam.
const SCRIPT_ZEROS = [0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66];
const toAsciiDigits = (s: string) =>
  s.replace(/\p{Nd}/gu, (c) => {
    const code = c.codePointAt(0)!;
    const zero = SCRIPT_ZEROS.find((z) => code >= z && code <= z + 9);
    return zero === undefined ? c : String(code - zero);
  });

function tokenize(text: string): Token[] {
  const re = /(?:₹\s?|\bRs\.?\s?)?\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?|[\p{L}\p{M}\u200C\u200D]+|-/gu;
  const out: Token[] = [];
  for (const m of text.matchAll(re)) {
    const t = m[0];
    out.push({ start: m.index!, end: m.index! + t.length, text: t, digit: /\p{Nd}/u.test(t) });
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
  plain?: string;
  /** The first "hundred" or "thousand" in it and what it multiplies; lead 0 when only implied ("सौ रुपये"). */
  scale?: number;
  lead?: number;
  /** One half of "five six hundred", which is 500 to 600 and not 5 and 600. */
  range?: boolean;
};

/** Digits that are read one by one or as a year, and must not get commas. */
function plainDigits(text: string, toks: Token[], i: number): string | undefined {
  const raw = toAsciiDigits(toks[i].text);
  if (!/^\d{2,}$/.test(raw)) return undefined;
  const next = (a?: Token, b?: Token) => !!a?.digit && !!b?.digit && /^[\s-]*$/.test(text.slice(a.end, b.start));
  const year = raw.length === 4 && Number(raw) >= 1900 && Number(raw) < 2100;
  const split = raw.length >= 4 &&
    (next(toks[i - 1], toks[i]) || next(toks[i], toks[i + 1]) || (toks[i + 1]?.text === "-" && next(toks[i], toks[i + 2])));
  return raw.length >= 7 || raw[0] === "0" || year || split ? raw : undefined;
}

/**
 * Whether a number can follow the one before it in the same amount: "twenty five" can,
 * "eighteen five hundred" or "2 3" can't and must not be added together.
 */
function canJoin(prev: number | null, next: number): boolean {
  return prev === null || (prev >= 20 && prev <= 90 && prev % 10 === 0 && next >= 1 && next <= 9);
}

function readGroups(text: string, toks: Token[], words: boolean): Group[] {
  const groups: Group[] = [];
  let i = 0;
  while (i < toks.length) {
    const first = toks[i];
    if (!first.digit && !(words && lexPartsWithMeta(first.text))) { i++; continue; }
    let total = 0, current = 0, frac = 0, decimals: number[] | null = null;
    let strong = false, ambiguous = false, currency = false, units = 0, j = i;
    let lastSuffix: string | undefined;
    let lastOrdinal = false;
    let scaleWord: number | undefined, lead: number | undefined;
    const useScale = (value: number) => {
      if (scaleWord === undefined) { scaleWord = value; lead = current; }
    };
    let prevUnit: number | null = null; // the bare number just read, until a scale word closes it
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (j > i && !/^\s*$/.test(text.slice(toks[j - 1].end, t.start))) break;
      if (t.digit) {
        const d = digitValue(t.text);
        if (decimals) { decimals.push(d.value); continue; } // "5 point 5"
        if (prevUnit !== null) break;
        prevUnit = Infinity;
        current += d.value; currency ||= d.currency; strong = true; units++;
        lastSuffix = undefined; lastOrdinal = false;
        const k = toks[j + 1];
        if (k && k.start === t.end && /^k$/i.test(k.text)) { // "15k"
          useScale(1000);
          total += current * 1000; current = 0; prevUnit = null; j++;
        }
        continue;
      }
      if (t.text === "-") {
        // "twenty-five", "twenty-five-hundred", but not "चार-पाँच" (four or five)
        const after = toks[j + 1];
        const lex = words && j > i && after && !after.digit && after.start === t.end ? lexPartsWithMeta(after.text)?.[0].lex : undefined;
        if (lex?.kind === "scale" || (lex?.kind === "unit" && prevUnit !== null && canJoin(prevUnit, lex.value))) continue;
        break;
      }
      // English "and a half" after a number: "five and a half", "one and a half lakh"
      if (words && prevUnit !== null && !decimals && normKey(t.text) === "and") {
        const k = j + 1 < toks.length && normKey(toks[j + 1].text) === "a" ? j + 2 : j + 1;
        const part = k < toks.length ? { half: 0.5, quarter: 0.25 }[normKey(toks[k].text)] : undefined;
        if (part !== undefined) {
          current += part;
          strong = true;
          j = k;
          continue;
        }
      }
      // English "and" inside a number: "two thousand and five"
      if (normKey(t.text) === "and" && j + 1 < toks.length && lexPartsWithMeta(toks[j + 1].text) && units > 0) continue;
      const matches = words ? lexPartsWithMeta(t.text) : null;
      if (!matches) break;
      const next = matches[0].lex;
      if (next.kind === "unit" && !decimals) {
        if (!canJoin(prevUnit, next.value)) {
          // English prices are often said in pairs: "twelve fifty" is 1,250, "one fifty" is 150.
          const pair = matches.length === 1 && prevUnit !== null && total === 0 && current === prevUnit &&
            prevUnit >= 1 && prevUnit < 100 && !isRange(prevUnit, next.value) && next.value >= 10 && next.value < 100 && /^[a-z]+$/i.test(t.text);
          if (!pair) break;
          current = current * 100 + next.value;
          prevUnit = next.value;
          strong = true;
          units++;
          lastSuffix = undefined; lastOrdinal = false;
          continue;
        }
      }
      for (const match of matches) {
        const { lex } = match;
        lastSuffix = match.suffix;
        lastOrdinal = !!match.ordinal;
        if (lex.kind === "frac") { frac = lex.delta; strong = true; }
        else if (lex.kind === "point") { decimals = []; strong = true; }
        else if (lex.kind === "unit") {
          if (decimals) { decimals.push(lex.value); continue; }
          current += lex.value + frac; frac = 0; units++;
          prevUnit = lex.value;
          if (lex.ambiguous) ambiguous = true;
        } else {
          strong = true;
          prevUnit = null;
          if (frac && !current) { current = 1 + frac; frac = 0; } // सवा सौ = 125
          useScale(lex.value);
          if (lex.multiplyCurrent) current = (current || 1) * lex.value;
          else { total += (current || 1) * lex.value; current = 0; }
        }
      }
    }
    if (j === i) { i++; continue; }
    // "five and six" is two numbers, so the "and" belongs to neither.
    if (normKey(toks[j - 1].text) === "and") j--;
    let value = total + current;
    if (decimals && decimals.length) value += Number("0." + decimals.join(""));
    value = Math.round(value * 1000) / 1000; // 1.1 lakh is 1,10,000
    // a lone word "point" or "सवा" with nothing else is not a number
    if (units === 0 && scaleWord === undefined) { i = j; continue; }
    const plain = first.digit && j === i + 1 ? plainDigits(text, toks, i) : undefined;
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
      ...(plain && !currency ? { plain } : {}),
      ...(scaleWord !== undefined ? { scale: scaleWord, lead } : {}),
    });
    i = j;
  }
  for (let k = 1; k < groups.length; k++) {
    const a = groups[k - 1], b = groups[k];
    const between = toks.slice(a.to, b.from);
    const gap = text.slice(toks[a.to - 1].end, toks[b.from].start);
    const joined = between.length === 0 ? /^\s*$/.test(gap) && a.value !== 1 : between.length === 1 && RANGE_WORDS.has(normKey(between[0].text));
    if (joined && !a.scale && !a.currency && a.value < 100 && b.lead && a.value < b.lead) a.range = b.range = true;
  }
  return groups;
}

/** "ten twenty" is ten to twenty; "ten fifty" is 1,050. */
const isRange = (a: number, b: number) => a >= 10 && b <= a * 2;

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

// Languages whose number words LEX knows. Reading another language with it would lock half a price:
// Marathi "पंधरा हजार" (15,000) would become "पंधरा" + 1,000.
const WORD_LANGS = new Set<Lang>(["en", "te", "hi"]);

/** Lock numbers in a line. For languages without number words here, only digits are locked. */
export function lockNumbers(text: string, lang?: Lang): LockResult {
  const words = lang === undefined || WORD_LANGS.has(lang);
  const toks = tokenize(text);
  const groups = readGroups(text, toks, words);
  const locked = new Set<Group>();
  // Right to left so a range's second half is decided before its first.
  for (let k = groups.length - 1; k >= 0; k--) if (shouldLock(groups[k], toks, locked, groups)) locked.add(groups[k]);
  const numbers: LockedNumber[] = [];
  let masked = "", cursor = 0, n = 0, unsure = false;
  for (const g of groups) {
    if (g.range) unsure = true; // left in words: 500 to 600, or 5 and 600?
    if (!locked.has(g) || g.range) continue;
    unsure ||= isDoubtful(g, groups, toks, text);
    const start = toks[g.from].start, end = toks[g.to - 1].end;
    const id = `N${++n}`;
    numbers.push({
      id,
      source: text.slice(start, end),
      value: g.value,
      currency: g.currency,
      ...(g.suffix ? { suffix: g.suffix } : {}),
      ...(g.ordinal ? { ordinal: true } : {}),
      ...(g.plain ? { plain: g.plain } : {}),
    });
    masked += text.slice(cursor, start) + `⟦${id}⟧`;
    cursor = end;
  }
  masked += text.slice(cursor);
  return { masked, numbers, ...(unsure ? { unsure } : {}) };
}

const BEFORE_BARE_SCALE = new Set([
  "a", "the", "per", "for", "only", "just", "about", "around", "is", "of", "to", "in", "at", "over", "under",
  "सिर्फ़", "सिर्फ", "केवल", "बस", "करीब", "लगभग", "पूरे", "की", "का", "के", "है", "में", "से", "कीमत", "दाम",
  "కేవలం", "దాదాపు", "ధర", "ఒక", "సుమారు",
].map(normKey));

/** Two amounts side by side ("eighteen five hundred"), or a "hundred" after a word we don't know. */
function isDoubtful(g: Group, all: Group[], toks: Token[], text: string): boolean {
  const beside = (a: Group | undefined, b: Group | undefined) =>
    !!a && !!b && toks[a.from].digit === toks[b.from].digit && !a.plain && !b.plain && Math.max(a.value, b.value) > 10 &&
    /^\s*$/.test(text.slice(toks[a.to - 1].end, toks[b.from].start));
  if (beside(g, all[all.indexOf(g) + 1])) return true;
  const prev = toks[g.from - 1];
  return g.lead === 0 && !!prev && !prev.digit && prev.text !== "-" && !BEFORE_BARE_SCALE.has(normKey(prev.text)) &&
    /^\s*$/.test(text.slice(prev.end, toks[g.from].start));
}

// "Hundred", "thousand" and "lakh" (including joined forms) in languages where words are not locked.
// Tamil and Malayalam "was/will be" (ஆயிருந்த, ആയിരുന്നു, ആയിരിക്കും) look like "thousand" and are excluded.
const SCALE_WORDS: Partial<Record<Lang, string>> = {
  ta: "[ஆா]யிர(?![ுி])|நூறு|நூற்|லட்ச(?![ணி])",
  kn: "ಸಾವಿರ|ನೂರ|ಲಕ್ಷ(?![್ಣ])",
  ml: "[ആാ]യിര(?![ുി])|നൂറ|ലക്ഷ(?![്ണ])",
  mr: "हजार|शंभर|लाख",
  bn: "হাজার|একশ|লাখ|লক্ষ(?![্ণ])",
  gu: "હજાર|લાખ|(?<![\\p{L}\\p{M}])સો(?![\\p{L}\\p{M}])",
  pa: "ਹਜ਼ਾਰ|ਲੱਖ|(?<![\\p{L}\\p{M}])ਸੌ(?![\\p{L}\\p{M}])",
  od: "ହଜାର|ଶହ|ଲକ୍ଷ(?![୍ଣ])",
};
const SCALE_PATTERNS = new Map(
  Object.entries(SCALE_WORDS).map(([lang, alt]) => [
    lang as Lang,
    // "⟦N1⟧ ஆயிரம்" is fine: the digits are locked and only the scale word is translated.
    new RegExp(`(?<!⟧\\s*)(?:${alt.normalize("NFC")}|\\b(?:hundred|thousand|lakh)s?\\b)`, "iu"),
  ]),
);

/** One number found in a line by reading, not by its placeholder. */
type Reading = {
  /** null: a number whose value isn't clear */
  value: number | null;
  /** Other values it may stand for: "five six hundred" is also 500. */
  others: number[];
  /** Ordinary words such as "one", "दो" (give) or "half" are numbers only next to money or a count. */
  sure: boolean;
  /** "Thousand" right after a placeholder: ⟦N1⟧ ஆயிரம். */
  scalesPlaceholder: boolean;
};

const MONEY = /^(?:रुप|रूप|₹|rs|rupee|రూపా|ரூபா|ரூவா|ರೂಪಾ|രൂപ|টাকা|રૂપિ|ਰੁਪ|ਰੁਪੱ|ଟଙ୍କା)/iu;

/** Every number in a masked line that is not behind a placeholder. */
function readNumbers(masked: string, lang: Lang): Reading[] {
  // The placeholder's own digit must not count, and words on its two sides are not neighbours.
  const text = masked.normalize("NFC").replace(PLACEHOLDER, "⟦⟧");
  const toks = tokenize(text);
  const touching = (a: number, b: number) => !!toks[a] && !!toks[b] && /^\s*$/.test(text.slice(toks[a].end, toks[b].start));
  const afterPlaceholder = (from: number) => /⟦⟧\s*$/.test(text.slice(0, toks[from].start));
  const groups = WORD_LANGS.has(lang) ? readGroups(text, toks, true) : readNativeGroups(toks, lang as NativeLang, touching);

  const out: Reading[] = [];
  for (const [k, g] of groups.entries()) {
    const scalesPlaceholder = g.lead === 0 && afterPlaceholder(g.from);
    const next = touching(g.to - 1, g.to) ? toks[g.to] : undefined;
    const money = g.currency || (!!next && MONEY.test(next.text)) || (g.from > 0 && /₹\s*$/.test(text.slice(0, toks[g.from].start)));
    const ordinary = g.value !== null && g.value <= 1 && !g.scale;
    out.push({
      value: g.value,
      others: g.range && !g.scale ? [g.value! * groups[k + 1].scale!] : [],
      sure: toks[g.from].digit || money || scalesPlaceholder ||
        (!ordinary && (!g.ambiguous || (!!next && isUnitNoun(next)))),
      scalesPlaceholder,
    });
  }
  return out;
}

type ReadGroup = Omit<Group, "value"> & { value: number | null };

/** Like readGroups, for the languages in number-words.ts, whose numbers are compared but never spoken. */
function readNativeGroups(toks: Token[], lang: NativeLang, touching: (a: number, b: number) => boolean): ReadGroup[] {
  const read = (t: Token) => {
    if (t.digit) return { kind: "unit" as const, value: digitValue(t.text).value, ambiguous: false };
    const native = nativeNumberWord(t.text, lang);
    if (native || !/^[a-z]+$/i.test(t.text)) return native;
    const en = LEX.get(t.text.toLowerCase());
    return en?.kind === "unit" ? en : en?.kind === "scale" ? { ...en, ambiguous: false } : null;
  };
  const groups: ReadGroup[] = [];
  for (let i = 0; i < toks.length; ) {
    let total = 0, current: number | null = null, last = 0, unknown = false, ambiguous = false, words = 0;
    let scale: number | undefined, lead: number | undefined;
    let j = i;
    for (; j < toks.length && (j === i || touching(j - 1, j)); j++) {
      const w = read(toks[j]);
      if (!w) break;
      if (w.value === null) unknown = true;
      else if (w.kind === "unit") {
        // "twenty five" and "five hundred ten" are one number; "five six" is two.
        const adds = current === null || canJoin(last, w.value) || (last >= 100 && last % 100 === 0 && w.value < 100);
        if (!adds) break;
        current = (current ?? 0) + w.value;
        last = w.value;
      } else {
        if (scale === undefined) { scale = w.value; lead = current ?? 0; }
        if (w.value === 100) { current = (current ?? 1) * 100; last = 100; }
        else { total += (current ?? 1) * w.value; current = null; last = 0; }
      }
      words++;
      if (w.ambiguous) ambiguous = true;
    }
    if (words === 0) { i++; continue; }
    // "<a word we don't know> thousand" may be 27,000. After a placeholder it is clear.
    if (lead === 0 && i > 0 && !toks[i - 1].digit && touching(i - 1, i)) unknown = true;
    groups.push({
      from: i, to: j, value: unknown ? null : total + (current ?? 0), currency: toks[i].digit && digitValue(toks[i].text).currency,
      strong: true, ambiguous: ambiguous && words === 1, scale, lead,
    });
    i = j;
  }
  for (let k = 1; k < groups.length; k++) {
    const a = groups[k - 1], b = groups[k];
    const between = toks.slice(a.to, b.from);
    const joined = between.length === 0 ? touching(a.to - 1, b.from) : between.length === 1 && between[0].text === "-";
    if (joined && a.value !== null && !a.scale && a.value < 100 && b.value !== null && b.lead && a.value < b.lead) a.range = b.range = true;
  }
  return groups;
}

const isBig = (r: Reading) => r.sure && !r.scalesPlaceholder && (r.value === null || r.value > 10);

/** The amounts a masked line still has in words. */
function unlockedNumbers(masked: string, lang: Lang): Reading[] {
  const found = readNumbers(masked, lang);
  if (!found.some((r) => isBig(r) || r.scalesPlaceholder) && SCALE_PATTERNS.get(lang)?.test(masked.normalize("NFC"))) {
    found.push({ value: null, others: [], sure: true, scalesPlaceholder: false });
  }
  return found;
}

/** True when a masked line still has an amount in words that the number lock could not protect. */
export function hasUnlockedNumberWord(masked: string, lang: Lang): boolean {
  return unlockedNumbers(masked, lang).some(isBig);
}

/**
 * Whether a translation may be spoken: every locked number is back as often as it was said, and any
 * other number in it was also in the line. `masked` is the line as the translator got it.
 */
export function checkNumbers(output: string, numbers: LockedNumber[], masked: string, src: Lang, dst: Lang): boolean {
  const left = new Map<string, number>();
  const count = (x: LockedNumber, by: number) => left.set(formatNumber(x), (left.get(formatNumber(x)) ?? 0) + by);
  const byId = new Map(numbers.map((x) => [x.id, x]));
  for (const x of numbers) count(x, 1);
  for (const m of output.matchAll(PLACEHOLDER)) {
    const x = byId.get(m[1]);
    if (!x) return false;
    count(x, -1);
  }
  if ([...left.values()].some((n) => n !== 0)) return false;
  if (/[⟦⟧]/.test(output.replace(PLACEHOLDER, ""))) return false;

  const said = unlockedNumbers(masked, src);
  const got = readNumbers(output, dst).filter((r) => r.sure);
  const same = (a: Reading, b: Reading) => a.value !== null && b.value !== null && [a.value, ...a.others].some((v) => v === b.value || b.others.includes(v));
  const unclear = said.some((r) => r.sure && r.value === null);
  if (!got.every((g) => unclear || said.some((s) => same(s, g)))) return false;
  // An amount that was only said in words may not get lost or change.
  return said.every((s) =>
    s.scalesPlaceholder ? got.some((g) => same(s, g)) : !isBig(s) || (s.value === null ? got.length > 0 : got.some((g) => same(s, g))));
}

/** Values of the numbers a line contains (used to check translations made without placeholders). */
export function numberValues(text: string): number[] {
  return lockNumbers(text).numbers.map((x) => x.value).sort((a, b) => a - b);
}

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
  if (x.plain) return x.plain;
  const s = Number.isInteger(x.value)
    ? new Intl.NumberFormat("en-IN").format(x.value)
    : String(Math.round(x.value * 100) / 100);
  return x.currency ? `₹${s}` : s;
}

export function restoreNumbers(output: string, numbers: LockedNumber[]): string {
  const byId = new Map(numbers.map((x) => [x.id, x]));
  // Two numbers side by side must not be heard as one: "5 600", "10,20".
  return output.replace(/⟧[\s,.]*(?=⟦)/g, "⟧, ").replace(PLACEHOLDER, (whole, id: string) => {
    const x = byId.get(id);
    return x ? formatNumber(x) : whole;
  }).replace(/₹\s*₹/g, "₹");
}
