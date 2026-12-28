// Number lock (SPEC 7.4): find numbers in a line (digits in any script, plus Telugu, Hindi and English words),
// replace each with a placeholder like ⟦N1⟧ before translation, check the translator kept
// every placeholder exactly once, and put the numbers back as digits.
import type { Lang } from "./languages.ts";
import { Amount, nativeNumberWord, type NativeLang, type Part } from "./number-words.ts";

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
  /** Unsure only because of a range ("three to four thousand"), which stays in words and is compared afterwards. */
  rangeOnly?: boolean;
  /** Amounts that can be read in two ways, like "eighteen five": which part of the line, and what it may mean. */
  doubts?: Doubt[];
};

/** `options` holds the likely values. Empty: only the speaker can say what was meant. */
export type Doubt = { start: number; end: number; options: number[] };

export type CheckResult = {
  ok: boolean;
  missing: string[];
  duplicated: string[];
  unknown: string[];
};

// Strip nukta, unify chandrabindu with anusvara, so ज़/ज and पाँच/पांच match.
export function normKey(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\u093C/g, "")
    .replace(/\u0901/g, "\u0902")
    .replace(/(?<=[\u0980-\u09FF])['’]/g, "") // Bengali দু'হাজার is দুহাজার
    .normalize("NFC")
    .toLowerCase();
}

const LEX = new Map<string, Part>();
const unit = (words: string, value: number, ambiguous = false) => {
  for (const w of words.split("|")) LEX.set(normKey(w), { kind: "unit", value, ambiguous });
};
const scale = (words: string, value: number, vague = false) => {
  for (const w of words.split("|")) LEX.set(normKey(w), { kind: "scale", value, vague });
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
// Speech transcripts often write these with a short इ.
unit("इक्किस", 21); unit("बाइस", 22); unit("तेइस", 23); unit("चौबिस", 24); unit("पच्चिस", 25);
unit("सत्ताइस", 27); unit("अट्ठाइस|अठ्ठाइस|अठ्ठाईस", 28);
unit("पंदरह", 15);
unit("चौदा", 14);
unit("तैतीस", 33);
unit("चवालिस", 44);
unit("नव्वे", 90);
unit("चौतीस", 34); unit("पैतीस", 35); unit("उनतालिस", 39); unit("चालिस", 40); unit("इकतालिस", 41); unit("बयालिस", 42);
unit("पैंतालिस|पैतालीस|पैतालिस", 45); unit("छियालिस", 46); unit("सैंतालिस", 47); unit("अड़तालिस", 48);
unit("पिचहत्तर|पिछत्तर|पचत्तर", 75);
unit("इक्यानबे", 91); unit("बानबे", 92); unit("तिरानबे", 93); unit("चौरानबे", 94); unit("पंचानबे|पंचानवे|पिचानवे|पिच्चानवे", 95);
unit("छियानबे", 96); unit("सत्तानबे", 97); unit("अट्ठानबे|अठानवे", 98); unit("निन्यानबे|निन्यानवें|निन्नानवे|निन्यान्वे", 99);
unit("आधा|आधी|आधे", 0.5);
scale("सौ", 100);
scale("हज़ार|हजार", 1000);
scale("लाख", 100000);
scale("करोड़|करोड", 10000000);
scale("सैकड़ों", 100, true);
scale("हज़ारों", 1000, true);
scale("लाखों", 100000, true);
scale("करोड़ों", 10000000, true);
LEX.set(normKey("साढ़े"), { kind: "before", value: 0.5 });
LEX.set(normKey("सवा"), { kind: "before", value: 0.25 });
LEX.set(normKey("पौने"), { kind: "before", value: -0.25 });
LEX.set(normKey("दशमलव"), { kind: "point", value: 0 });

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
scale("వంద|వందలు|వందల|నూరు|నూట", 100);
scale("వెయ్యి|వేయి|వేలు|వేల", 1000);
scale("లక్ష|లక్షలు|లక్షల", 100000);
scale("కోటి|కోట్లు|కోట్ల", 10000000);
scale("వందలాది", 100, true);
scale("వేలాది", 1000, true);
scale("లక్షలాది", 100000, true);
LEX.set(normKey("పాయింట్"), { kind: "point", value: 0 });

// English (code-mixed)
const EN = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
  "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
EN.forEach((w, i) => unit(w, i, i === 1));
["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].forEach((w, i) => unit(w, (i + 2) * 10));
unit("half", 0.5, true);
scale("hundred", 100);
scale("thousand", 1000);
scale("lakh|lakhs|lac", 100000);
scale("crore|crores", 10000000);
scale("million", 1000000);
scale("billion", 1000000000);
scale("hundreds", 100, true);
scale("thousands", 1000, true);
scale("millions", 1000000, true);
unit("couple", 2, true); // "a couple of thousand"
LEX.set("point", { kind: "point", value: 0 });
/** Dates. "First" to "tenth" alone are everyday words, and count only after a ten: "twenty fifth". */
const EN_ORDINALS = new Map([
  ..."first second third fourth fifth sixth seventh eighth ninth".split(" ").map((w, i) => [w, i + 1] as const),
  ..."eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth".split(" ").map((w, i) => [w, i + 11] as const),
  ["thirtieth", 30] as const,
]);

// The same English words as a speech recogniser may write them in Hindi or Telugu letters.
const EN_IN_SCRIPT: [string, number, boolean?][] = [
  ["वन|వన్", 1, true], ["टू|టూ", 2, true], ["थ्री|త్రీ", 3], ["फोर|फ़ोर|ఫోర్", 4], ["फाइव|फ़ाइव|ఫైవ్", 5], ["सिक्स|సిక్స్", 6],
  ["सेवन|సెవెన్", 7], ["एट|ఎయిట్", 8, true], ["नाइन|నైన్", 9], ["टेन|టెన్", 10, true], ["इलेवन|ఎలెవెన్|లెవెన్", 11], ["ट्वेल्व|ట్వెల్వ్", 12],
  ["थर्टीन|థర్టీన్", 13], ["फोर्टीन|फ़ोर्टीन|ఫోర్టీన్", 14], ["फिफ्टीन|फ़िफ़्टीन|ఫిఫ్టీన్", 15], ["सिक्सटीन|సిక్స్టీన్|సిక్స్‌టీన్", 16],
  ["सेवनटीन|సెవెన్టీన్|సెవెంటీన్", 17], ["एटीन|ఎయిటీన్", 18], ["नाइनटीन|नाइंटीन|నైన్టీన్|నైంటీన్", 19], ["ट्वेंटी|ట్వంటీ|ట్వెంటీ", 20],
  ["थर्टी|థర్టీ", 30], ["फोर्टी|फ़ोर्टी|ఫోర్టీ", 40], ["फिफ्टी|फ़िफ़्टी|ఫిఫ్టీ", 50], ["सिक्सटी|సిక్స్టీ|సిక్స్‌టీ", 60],
  ["सेवेंटी|सेवनटी|సెవెంటీ|సెవెన్టీ", 70], ["एटी|ఎయిటీ", 80, true], ["नाइंटी|नाइनटी|నైంటీ|నైన్టీ", 90],
];
for (const [w, v, a] of EN_IN_SCRIPT) unit(w, v, a ?? false);
const ENGLISH = new Set([...EN, ...EN_IN_SCRIPT.flatMap(([w]) => w.split("|"))].map(normKey));
scale("हंड्रेड|हण्ड्रेड|హండ్రెడ్", 100);
scale("थाउजेंड|थाउज़ेंड|थाउज़ंड|థౌజండ్|థౌజెండ్|థౌసండ్|థౌసెండ్|థౌజండ్స్", 1000);
scale("లక్షా", 100000); // "లక్షా ఇరవై వేలు" is 1,20,000

// Case and other endings that fuse onto Telugu number words: వేలకి, రోజుల్లో, వందలో.
const TELUGU_SUFFIXES = ["ల్లో", "లలో", "లకు", "లకి", "దాకా", "వరకు", "కైనా", "లో", "కి", "కు", "కే", "తో", "నే", "ని", "ను", "న"];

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
const RANGE_WORDS = new Set(("से to నుంచి నుండి - या or లేదా ते किंवा থেকে বা થી કે ਤੋਂ ਜਾਂ ରୁ କିମ୍ବା முதல் அல்லது ರಿಂದ ಅಥವಾ മുതൽ അല്ലെങ്കിൽ").split(" ").map(normKey));
const SIZE_WORDS = new Set(["साइज़", "साइज", "size", "సైజు", "సైజ్"].map(normKey));

type LexMatch = { lex: Part; suffix?: string; ordinal?: boolean };

function lookupWithMeta(word: string): LexMatch | null {
  const k = normKey(word);
  const direct = LEX.get(k);
  if (direct) return { lex: direct };
  const date = EN_ORDINALS.get(k) ?? 0;
  if (date > 10) return { lex: { kind: "unit", value: date }, ordinal: true };
  if (/व[ीे]ं|वां$/.test(k)) { // पच्चीसवीं: 25th
    const base = LEX.get(k.replace(/व(?:ीं|ें|ां)$/, ""));
    if (base?.kind === "unit" && base.value > 10) return { lex: { kind: "unit", value: base.value }, ordinal: true };
  }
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
        // "ఐదున" is "on the 5th", but వందన is a name.
        if (hit && !(suf === "న" && hit.kind !== "unit")) return { lex: hit, suffix: fullSuffix };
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
  for (const ending of ["ో", "వ"]) { // పదిహేనో, పదిహేనవ: 15th
    if (!stem.endsWith(ending)) continue;
    for (const end of ["ి", "ు", ""]) {
      const base = LEX.get(stem.slice(0, -1) + end);
      if (base && base.kind === "unit" && Number.isInteger(base.value) && (ending === "ో" || base.value > 10)) {
        return { lex: { kind: "unit", value: base.value }, suffix: ending, ordinal: true };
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
        if (lex?.kind === "unit") return [{ lex }, { lex: { kind: "scale", value: 100 }, ...meta }];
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
  const re = /(?:₹\s?|\bRs\.?\s?)?\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?|(?:[\p{L}\p{M}\u200C\u200D]|(?<=[\u0980-\u09FF])['’](?=[\u0980-\u09FF]))+|-/gu;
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
  /** The largest scale word in it, or 0. */
  largest: number;
  /** An amount whose value isn't clear. */
  unread: boolean;
  /** Not an amount: "thousands of", "a few hundred", "hundred percent", "a thousand times". */
  loose: boolean;
  /** Two English numbers said as a pair, "ten thirty": 1,030 or half past ten. */
  pair?: boolean;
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

/** Reads the number parts of one word, or null when it isn't a number. */
type Reader = (word: string) => LexMatch[] | null;

/** "Percent" as each language says it, the English word in its letters included. Read by normKey, so without a nukta. */
const PERCENT = "percent|per\\s*cent|प्रतिशत|फीसद|परसेंट|परसेन्ट|पर्सेंट|पर्सेन्ट|शतकरा|टक्क|టక్క|శాతం|శాతాన|పర్సెంట్|పర్సంట్|శాతానికి|" +
  "শতাংশ|শতকরা|পার্সেন্ট|পারসেন্ট|পার্সেণ্ট|ટકા|ટકાન|પર્સેન્ટ|પરસેન્ટ|ਪ੍ਰਤੀਸ਼ਤ|ਫੀਸਦ|ਪਰਸੈਂਟ|ਪਰਸੇਂਟ|ପ୍ରତିଶତ|ପରସେଣ୍ଟ|ପର୍ସେଣ୍ଟ|" +
  "சதவீத|சதவிகித|பர்சென்ட்|பெர்சென்ட்|பர்செண்ட்|ಪ್ರತಿಶತ|ಶೇಕಡ|ಪರ್ಸೆಂಟ್|ಪರ್ಸೆಂಟ|ശതമാന|പെർസെന്റ്|പെർസെന്റ|പേർസെന്റ്|പർസെന്റ്";
/** In these it may also come first: "শতকরা 20", "ಶೇಕಡಾ 20". */
const PERCENT_FIRST = /(?:शतकरा|শতকরা|ಶೇಕಡಾ?|ಶೇ\.?)\s*$/u;

const EVERYDAY_AFTER_HUNDRED = new RegExp("^(?:" +
  "per|times|बार|गुना|సార్లు|वेळा|বার|વાર|ਵਾਰ|ଥର|தடவை|முறை|வாட்டி|ಬಾರಿ|ಸಲ|തവണ|വട്ടം|" + PERCENT + ")", "u");
const FEW = /^(?:few|several|many|some|कुछ|कई|కొన్ని)$/;
/** "Five or six" in one Telugu word: "ఐదారు వేలు" is 5,000 to 6,000. */
const ABOUT = new Set("రెండుమూడు మూడునాలుగు నాలుగైదు ఐదారు ఆరేడు ఏడెనిమిది ఎనిమిదితొమ్మిది పదిపన్నెండు పదిపదిహేను".split(" ").map(normKey));

function readGroups(text: string, toks: Token[], read: Reader | null): Group[] {
  const groups: Group[] = [];
  const touching = (a: number) => /^\s*$/.test(text.slice(toks[a].end, toks[a + 1]?.start ?? toks[a].end)) && a + 1 < toks.length;
  const at = (k: number) => (toks[k] && !toks[k].digit ? normKey(toks[k].text) : "");
  const partsAt = (k: number) => (read && toks[k] && !toks[k].digit ? read(toks[k].text) : null);
  let i = 0;
  while (i < toks.length) {
    const first = toks[i];
    if (!first.digit && !partsAt(i)) { i++; continue; }
    let amount = new Amount();
    let decimals: number[] | null = null;
    let strong = false, ambiguous = false, currency = false, vague = false, units = 0, parts = 0, j = i;
    let lastSuffix: string | undefined;
    let lastOrdinal = false;
    let scaleWord: number | undefined, lead: number | undefined, pairSaid = false;
    // Where the number just read began, for when it turns out to belong to the next amount: "दो हज़ार | तीन हज़ार".
    let before = { amount, j, units, scaleWord, lead, lastSuffix };
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (j > i && !touching(j - 1)) break;
      const save = { amount: amount.clone(), j, units, scaleWord, lead, lastSuffix };
      if (t.digit) {
        const d = digitValue(t.text);
        if (decimals) { decimals.push(d.value); continue; } // "5 point 5"
        if (amount.last !== null) break;
        amount.add({ kind: "unit", value: d.value });
        before = save;
        amount.last = Infinity; // nothing joins digits but a scale word
        currency ||= d.currency; strong = true; units++;
        lastSuffix = undefined; lastOrdinal = false;
        continue;
      }
      const word = at(j);
      // An ending closes the amount: "ఐదు వందలకి రెండు చీరలు" is two sarees for 500, and not 502.
      if ((lastSuffix || lastOrdinal) && j > i && t.text !== "-") break;
      // "सौ सौ रुपये" is 100 each.
      if (scaleWord !== undefined && j === i + 1 && !lead && word === at(i)) continue;
      const date = EN_ORDINALS.get(word) ?? (word.endsWith("వ") ? LEX.get(word.slice(0, -1) + "ు")?.value : 0) ?? 0; // ఇరవై ఐదవ
      if (read && date && date < 10 && amount.last !== null && amount.last >= 20 && amount.canAdd(date)) {
        amount.add({ kind: "unit", value: date });
        lastOrdinal = strong = true;
        units++;
        j++;
        break;
      }
      if (t.text === "-") {
        // "twenty-five", "twenty-five-hundred", but not "चार-पाँच" (four or five)
        const after = j > i && toks[j + 1]?.start === t.end ? partsAt(j + 1)?.[0].lex : undefined;
        if (after?.kind === "scale" || (after?.kind === "unit" && amount.last !== null && amount.canAdd(after.value))) continue;
        break;
      }
      // English "and a half" after a number: "five and a half", "one and a half lakh"
      if (read && amount.last !== null && !decimals && word === "and") {
        const k = at(j + 1) === "a" ? j + 2 : j + 1;
        const part = { half: 0.5, quarter: 0.25 }[at(k)];
        if (part !== undefined) {
          amount.current! += part;
          strong = true;
          j = k;
          continue;
        }
      }
      // English "and" inside a number: "two thousand and five"
      if (word === "and" && units > 0 && partsAt(j + 1)) continue;
      if (word === "of" && at(j - 1) === "couple" && j > i && partsAt(j + 1)?.[0].lex.kind === "scale") continue;
      let matches = partsAt(j);
      // "two k", "15k"; and "पंद्रह सो", as "सौ" is often heard, but not "मुझे दो सो ..." (give me, so ...)
      if (read && amount.last !== null && !decimals) {
        if (word === "k") matches = [{ lex: { kind: "scale", value: 1000 } }];
        else if (word === "सो" && (!ambiguous || CURRENCY_WORDS.has(at(j + 1)) || partsAt(j + 1))) matches = [{ lex: { kind: "scale", value: 100 } }];
      }
      if (!matches) break;
      const next = matches[0].lex;
      if (next.kind === "unit" && !decimals) {
        // Hindi, Marathi, ... have one word for each number up to 99, but "ट्वेंटी टू" is English in their letters.
        if (!amount.canAdd(next.value, !/^[\u0900-\u0B7F]/.test(t.text) || ENGLISH.has(word))) {
          // English prices are often said in pairs: "twelve fifty" is 1,250, "one fifty" is 150.
          const { last, total, current } = amount;
          // The same after thousands: "two thousand two fifty" is 2,250.
          const pair = matches.length === 1 && last !== null && (total === 0 || (total % 1000 === 0 && last < 10)) && current === last &&
            last >= 1 && last < 100 && !isRange(last, next.value) && next.value >= 10 && next.value < 100 && (/^[a-z]+$/.test(word) || ENGLISH.has(word));
          if (!pair) break;
          amount.current = current * 100 + next.value;
          amount.last = next.value;
          strong = true;
          pairSaid = total === 0;
          units++;
          lastSuffix = matches[0].suffix; lastOrdinal = false;
          continue;
        }
      }
      let again = false;
      for (const { lex, suffix, ordinal } of matches) {
        lastSuffix = suffix;
        lastOrdinal = !!ordinal;
        if (lex.kind === "point") { decimals = []; strong = true; continue; }
        if (lex.kind === "unit" && decimals) { decimals.push(lex.value); continue; }
        if (lex.kind === "scale" && decimals?.length) { // "one point five lakh"
          amount.current = (amount.current ?? 0) + Number("0." + decimals.join(""));
          decimals = null;
        }
        if (lex.kind === "scale" && scaleWord === undefined) { scaleWord = lex.value; lead = amount.current ?? amount.ahead; }
        if (lex.kind === "unit" && (amount.last === null || !amount.canAdd(lex.value))) before = save;
        if (!amount.add(lex)) { again = true; break; }
        if (lex.kind === "unit") units++;
        else strong = true;
        parts++;
        if (lex.ambiguous) ambiguous = true;
        if (lex.vague) vague = true;
      }
      if (again) {
        ({ amount, j, units, scaleWord, lead, lastSuffix } = matches.length > 1 && before.j !== save.j ? save : before);
        break;
      }
    }
    if (j === i) { i++; continue; }
    // "five and six" is two numbers, so the "and" belongs to neither.
    if (normKey(toks[j - 1].text) === "and") j--;
    let value = amount.value;
    if (decimals && decimals.length) value += Number("0." + decimals.join(""));
    value = Math.round(value * 1000) / 1000; // 1.1 lakh is 1,10,000
    // a lone word "point" or "सवा" with nothing else is not a number
    if (units === 0 && !amount.largest) { i = j; continue; }
    const plain = first.digit && j === i + 1 ? plainDigits(text, toks, i) : undefined;
    // Spoken currency word immediately after the number group (whitespace only).
    if (touching(j - 1) && CURRENCY_WORDS.has(at(j))) {
      currency = true;
      strong = true;
      j++;
    }
    const bare = scaleWord !== undefined && value === scaleWord && lead! <= 1 && !first.digit;
    groups.push({
      from: i,
      to: j,
      value,
      currency,
      strong: strong || value >= 11,
      ambiguous: ambiguous && parts === 1,
      largest: amount.largest,
      unread: amount.unread,
      loose: vague || (bare && ABOUT.has(at(i - 1))) || (bare && ((touching(j - 1) && EVERYDAY_AFTER_HUNDRED.test(at(j))) || (!lead && i > 0 && touching(i - 1) && FEW.test(at(i - 1))))),
      ...(lastSuffix ? { suffix: lastSuffix } : {}),
      ...(lastOrdinal ? { ordinal: true } : {}),
      ...(plain && !currency ? { plain } : {}),
      ...(pairSaid && !currency ? { pair: true } : {}),
      ...(scaleWord !== undefined ? { scale: scaleWord, lead } : {}),
    });
    i = j;
  }
  for (const g of groups) {
    const time = g.pair && clockTime(g.value, at(g.from - 1), toks.slice(g.to, g.to + 2).map((t) => normKey(t.text)), toks);
    if (time) Object.assign(g, { value: g.value / 100 | 0, plain: time, strong: true });
    if (time) g.value += Number(time.split(":")[1]) / 60;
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

/** "Come at ten thirty" is 10:30, while "I'll give it at twelve fifty" is a price. Undefined when it isn't a time. */
function clockTime(value: number, before: string, after: string[], toks: Token[]): string | undefined {
  const hour = Math.floor(value / 100), minutes = value % 100;
  if (hour < 1 || hour > 12 || ![15, 30, 45].includes(minutes)) return undefined;
  const told = /^(?:am|pm|a|p|o|clock)$/.test(after[0] ?? "") || (after[0] === "in" && after[1] === "the");
  const money = toks.some((t) => /^(?:give|gave|take|sell|sold|buy|cost|costs|price|rate|rupees?|rs|saree|sari)$/i.test(t.text));
  if (!told && (money || !/^(?:at|by|till|until|around|before|after|from)$/.test(before))) return undefined;
  return `${hour}:${minutes}`;
}

/** "ten twenty" is ten to twenty; "ten fifty" is 1,050. */
const isRange = (a: number, b: number) => a >= 10 && b <= a * 2;

/** A half saree is a garment, not half of one. */
const GARMENT = /^(?:sarees?|saris?|साड़ी|साडी|చీర)/u;

function shouldLock(g: Group, toks: Token[], locked: Set<Group>, all: Group[]): boolean {
  if (g.loose) return false;
  if (g.strong) return true;
  const next = toks[g.to];
  const prev = toks[g.from - 1];
  if (g.value < 1 && g.ambiguous && next && GARMENT.test(normKey(next.text))) return false;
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

const readerFor = (lang: Lang): Reader =>
  WORD_LANGS.has(lang) ? lexPartsWithMeta : (word) => {
    const parts = nativeNumberWord(word, lang as NativeLang);
    if (parts) return parts.map((lex) => ({ lex }));
    return /^[a-z]+$/i.test(word) ? lexPartsWithMeta(word) : null;
  };

/** A number as it stands in a line, locked or not. */
export type Spoken = {
  start: number;
  end: number;
  value: number;
  currency: boolean;
  /** Has "hundred", "thousand" or "lakh" in it. */
  scaled: boolean;
  /** A year, phone number or date. */
  plain: boolean;
  /** Said in words. */
  word: boolean;
  /** Its size was named just before it: "size 38". */
  sized: boolean;
};

/**
 * Every number in a line, its words read in any supported language. The lock reads words in only a few, so this is
 * for seeing whether a pause cut a price in two, never for putting a number back.
 */
export function spokenNumbers(text: string, lang: Lang): Spoken[] {
  const toks = tokenize(text);
  return readGroups(text, toks, readerFor(lang)).filter((g) => !g.loose).map((g) => {
    const start = toks[g.from].start;
    return {
      start,
      end: toks[g.to - 1].end,
      value: g.value,
      currency: g.currency && !/^(?:₹|Rs)/i.test(toks[g.from].text),
      scaled: g.largest > 0,
      plain: Boolean((g.plain && !/^2000$/.test(g.plain)) || g.ordinal),
      word: !toks[g.from].digit,
      sized: toks.filter((t) => t.end <= start).slice(-3).some((t) => startsAny(t, SIZE_NAMES)),
    };
  });
}

/** Whether a counted thing, not money, follows this place in a line: "2 pieces". */
export function countsThings(rest: string): boolean {
  const next = tokenize(rest)[0];
  return isUnitNoun(next) && !MONEY.test(next.text) && /^\s*$/.test(rest.slice(0, next.start));
}

/** Lock numbers in a line. For languages without number words here, only digits are locked. */
export function lockNumbers(text: string, lang?: Lang): LockResult {
  const toks = tokenize(text);
  const groups = readGroups(text, toks, lang === undefined || WORD_LANGS.has(lang) ? lexPartsWithMeta : null);
  const locked = new Set<Group>();
  // Right to left so a range's second half is decided before its first.
  for (let k = groups.length - 1; k >= 0; k--) if (shouldLock(groups[k], toks, locked, groups)) locked.add(groups[k]);
  const numbers: LockedNumber[] = [];
  let masked = "", cursor = 0, n = 0, unsure = false, range = false;
  for (const g of groups) {
    if (g.range) range = true; // left in words: 500 to 600, or 5 and 600?
    if (g.loose && g.currency) unsure = true;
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
  const doubts = [...findDoubts(groups, toks, text), ...misheardPrices(groups, toks, text)];
  return { masked, numbers, ...(doubts.length ? { doubts } : {}), ...(unsure || range ? { unsure: true } : {}), ...(range && !unsure ? { rangeOnly: true } : {}) };
}

/** "Two three sarees", "ten fifteen thousand": about so many, and not one amount said in parts. */
const isAbout = (a: number, b: number) => b > a && (b - a <= 1 || (a >= 10 && b <= a * 2));

/** What numbers said one after the other may mean as one price: "eighteen five" is 18,500. */
function asOnePrice(v: number[]): number[] {
  if (v.length >= 3 && v.length <= 5 && v.every((x) => Number.isInteger(x) && x < 10)) return [Number(v.join(""))];
  if (v.length === 3 && v[0] < 10 && v[1] >= 20 && v[1] % 10 === 0 && v[2] < 10) return [v[0] * 100 + v[1] + v[2]]; // नाइन नाइंटी नाइन
  if (v.length !== 2) return [];
  const [a, b] = v;
  if (!Number.isInteger(a)) return [];
  if (a < 100 && b < 10 && Number.isInteger(b)) return [a * 1000 + b * 100];
  if (a < 100 && b >= 100 && b < 1000) return [a * 1000 + b];
  if (a >= 1000 && a % 1000 < 10 && a % 1000 > 0 && b < 100) return [a - (a % 1000) + (a % 1000) * 100 + b]; // two thousand nine | ninety nine
  if (a >= 1000 && a % 1000 === 0 && b < 1000) return [a + b];
  return [];
}

function findDoubts(groups: Group[], toks: Token[], text: string): Doubt[] {
  const doubts: Doubt[] = [];
  const near = (a: Group, b: Group) => /^\s*$/.test(text.slice(toks[a.to - 1].end, toks[b.from].start));
  for (let k = 0; k < groups.length; k++) {
    let end = k;
    const joins = (a: Group, b: Group | undefined) =>
      !!b && !a.plain && !b.plain && !a.currency && !a.suffix && !a.ordinal && !a.loose && !b.loose && !(a.ambiguous && a.value <= 1) && near(a, b);
    while (joins(groups[end], groups[end + 1])) end++;
    if (end === k) {
      // "<a word we don't know> hundred": the amount itself was not understood.
      if (isBareScaleAfterWord(groups[k], toks, text)) doubts.push({ start: toks[groups[k].from - 1].start, end: toks[groups[k].to - 1].end, options: [] });
      continue;
    }
    const run = groups.slice(k, end + 1);
    k = end;
    // For "ten fifteen thousand" compare 10 with 15 and not with 15,000.
    const values = run.map((g) => g.value);
    const last = run.at(-1)!;
    if (run.length === 2 && isAbout(values[0], last.scale ? last.lead! : values[1]) && !isSpokenPrice(run, toks, text)) continue;
    if (run.length >= 6 && values.every((v) => v < 10)) continue; // a phone number, said digit by digit
    const after = toks[last.to];
    if (isUnitNoun(after) && !MONEY.test(after.text) && near(last, { from: last.to } as Group)) continue; // "size 38 two pieces"
    doubts.push({ start: toks[run[0].from].start, end: toks[last.to - 1].end, options: asOnePrice(values) });
  }
  return doubts;
}

// Words that say a price is being talked about, and words that make a small number something else.
const PRICE_WORDS = "price rate cost final last budget बजट బడ్జెట్ रेट दाम कीमत क़ीमत भाव प्राइस फाइनल लास्ट आखिरी ధర రేట్ ప్రైస్ ఫైనల్ లాస్ట్ किंमत விலை ரேட் ಬೆಲೆ ರೇಟ್ വില റേറ്റ് দাম রেট ભાવ કિંમત ਕੀਮਤ ਰੇਟ ਭਾਅ ଦାମ ଦର".split(" ").map(normKey);
const SIZE_NAMES = "size number साइज़ साइज नंबर సైజు సైజ్ నంబర్ அளவு சைஸ் ಸೈಜ್ സൈസ് সাইজ સાઇઝ ਸਾਈਜ਼ ସାଇଜ୍".split(" ").map(normKey);
/** "68 में दे दीजिए": the number is what is to be paid. */
const ASKED_FOR = /^\s*(में|पर)\s+(\S+\s+)?(दे|दी|दो|दूँ|दूं)/;
const startsAny = (t: Token, words: string[]) => !t.digit && words.some((w) => normKey(t.text).startsWith(w));

/** Where in the line a price was probably written down wrongly, or cut in two by the speech service. */
function misheardPrices(groups: Group[], toks: Token[], text: string): Doubt[] {
  const doubts: Doubt[] = [];
  const sized = (at: number) => toks.filter((t) => t.end <= at).slice(-3).some((t) => startsAny(t, SIZE_NAMES));
  // "Four five" is written "4-5". With nothing counted after it, it is as likely 4,500.
  for (const m of text.matchAll(/(?<![\p{Nd}.,₹])([2-9])\s?[-–]\s?([2-9])(?![\p{Nd},%]|\.\p{Nd})/gu)) {
    const next = toks.find((t) => t.start >= m.index + m[0].length);
    if (isUnitNoun(next) || sized(m.index)) continue;
    doubts.push({ start: m.index, end: m.index + m[0].length, options: asOnePrice([Number(m[1]), Number(m[2])]) });
  }
  // "22-5" is "twenty two five" written down.
  for (const m of text.matchAll(/(?<![\p{Nd}.,₹])\p{Nd}{2}[-–:]0?[2-9](?![\p{Nd},%]|\.\p{Nd})/gu)) {
    const next = toks.find((t) => t.start >= m.index + m[0].length);
    if (!isUnitNoun(next) && !sized(m.index)) doubts.push({ start: m.index, end: m.index + m[0].length, options: [] });
  }
  // The speech service writes "six eight" as 68 and "one eighty five" or "eighteen five" as 185. Where a price is
  // meant, a small or uneven number with no "rupees" may be either, so it is said again.
  for (const g of groups) {
    const start = toks[g.from].start, end = toks[g.to - 1].end, next = toks[g.to], n = g.value;
    if (!toks[g.from].digit || g.to !== g.from + 1 || g.currency || !Number.isInteger(n) || !(n >= 10 && (n < 100 || (n < 1000 && n % 50 !== 0)))) continue;
    if (isUnitNoun(next) || /^\s*%/.test(text.slice(end)) || sized(start)) continue;
    if (toks.some((t) => startsAny(t, PRICE_WORDS)) || ASKED_FOR.test(text.slice(end))) doubts.push({ start, end, options: [] });
  }
  // "2000? ₹800": one price with a pause the speech service took for a question. It may also be two, so say neither.
  for (let k = 0; k + 1 < groups.length; k++) {
    const [a, b] = [groups[k], groups[k + 1]];
    if (a.value % 1000 !== 0 || a.value === 0 || b.value < 100 || b.value > 999) continue;
    if (!/^\s*[?？]\s*(?:₹|Rs\.?)?\s*$/.test(text.slice(toks[a.to - 1].end, toks[b.from].start))) continue;
    doubts.push({ start: toks[a.from].start, end: toks[b.to - 1].end, options: [a.value + b.value] });
  }
  return doubts;
}

const AFTER_PRICE = new Set("in for only में मे को का की के पर है हैं जी तक అండి అవుతుంది కి కు కే మాత్రమే".split(" ").map(normKey));

/** "Four five" said in English, with nothing counted after it: 4,500 more often than "four or five". */
function isSpokenPrice(run: Group[], toks: Token[], text: string): boolean {
  const last = run.at(-1)!;
  if (!run.every((g) => g.value >= 2 && g.value < 10 && g.to === g.from + 1 && ENGLISH.has(normKey(toks[g.from].text)))) return false;
  const next = toks[last.to];
  return !next || AFTER_PRICE.has(normKey(next.text)) || !/^\s*$/.test(text.slice(toks[last.to - 1].end, next.start));
}

/** The line with a doubtful amount replaced by the one that was meant, in digits. */
export function settle(text: string, doubt: Doubt, value: number): string {
  return `${text.slice(0, doubt.start)}₹${new Intl.NumberFormat("en-IN").format(value)}${text.slice(doubt.end)}`;
}

const BEFORE_BARE_SCALE = new Set([
  "a", "the", "per", "for", "only", "just", "about", "around", "is", "of", "to", "in", "at", "over", "under", "it's", "this", "that", "costs", "cost", "give", "take", "pay", "and", "or",
  "सिर्फ़", "सिर्फ", "केवल", "बस", "करीब", "लगभग", "पूरे", "की", "का", "के", "है", "में", "से", "कीमत", "दाम", "इसका", "इसकी", "इसके", "तो", "ये", "यह",
  "కేవలం", "దాదాపు", "ధర", "ఒక", "సుమారు", "దీని", "ఇది", "కి",
].map(normKey));

/** Two amounts side by side ("eighteen five hundred"), or a "hundred" after a word we don't know. */
function isDoubtful(g: Group, all: Group[], toks: Token[], text: string): boolean {
  const beside = (a: Group | undefined, b: Group | undefined) =>
    !!a && !!b && !a.suffix && !a.ordinal && toks[a.from].digit === toks[b.from].digit && !a.plain && !b.plain && Math.max(a.value, b.value) > 10 &&
    /^\s*$/.test(text.slice(toks[a.to - 1].end, toks[b.from].start));
  return beside(g, all[all.indexOf(g) + 1]) || isBareScaleAfterWord(g, toks, text);
}

/** Telugu says "one thousand" and "one lakh" in one word, and never with another number before it. */
const ONE_OF_IT = new Set(["వెయ్యి", "వేయి", "లక్షా", "నూట", "నూరు"].map(normKey));

function isBareScaleAfterWord(g: Group, toks: Token[], text: string): boolean {
  const prev = toks[g.from - 1];
  return !g.loose && !ONE_OF_IT.has(normKey(toks[g.from].text)) && g.lead === 0 && !!prev && !prev.digit && prev.text !== "-" && !BEFORE_BARE_SCALE.has(normKey(prev.text)) &&
    /^\s*$/.test(text.slice(prev.end, toks[g.from].start));
}

/** One number found in a line by reading, not by its placeholder. */
type Reading = Pick<Group, "loose" | "largest" | "unread"> & {
  at: number;
  /** null: an amount whose value isn't clear */
  value: number | null;
  /** Other values it may stand for: "five six hundred" is also 500. */
  others: number[];
  /** Ordinary words such as "one", "दो" (give) or "half" are numbers only next to money or a count. */
  sure: boolean;
  /** Next to a currency. */
  money: boolean;
  /** Right beside a placeholder, and "thousand" right after one: ⟦N1⟧ ஆயிரம். */
  beside: boolean;
  scalesPlaceholder: boolean;
};

const MONEY = /^(?:रुप|रूप|रु$|rs|rupee|రూపా|ரூபா|ரூவா|ರೂಪಾ|രൂപ|টাকা|રૂપિ|ਰੁਪ|ਰੁਪੱ|ଟଙ୍କା)/iu;

/**
 * Words that change the amount next to them, spelled with Devanagari letters whatever the script (see
 * `inDevanagari`). One of them beside a placeholder must also have been in the line that was said.
 */
const CHANGES: Record<string, RegExp> = {
  half: /^(?:half|आध[ाीे]?|अधा|अर्ध|अॱध|अडध|पाति|अरै$|सगं|अर$|पकुति)/u,
  double: /^(?:double|twice|thrice|triple|[डट][ॉा]?[बप][ुि]?[लळ]|(?:दु|दो|द्वि).{0,3}ग.?[नण]|दुप्पट|बमण|इरट्टि|रॆट्टिं|रॆंडिंत|ऎरडरष्ट)/u,
  minus: /^(?:minus|negative|म(?:ै|ा[इय])ना?स)/u,
  scale: /^(?:k|grand|millions?|billions?|मि(?:ल्)?लियन|बि(?:ल्)?लियन)$/u,
  foreign: /^(?:dollar|euro|pound|dirham|usd|aed|[डट][ॉाोॊऒ]?[लळ]ा?[रॼ]|यूरो|युरो|पा?[उौ].?ंड|दिर्?हम|[$€£])/u,
};
const inDevanagari = (s: string) =>
  normKey(s).replace(/[\u0980-\u0D7F]/g, (c) => String.fromCodePoint(0x900 + (c.codePointAt(0)! & 0x7f))).replace(/्(?=$)/, "");
const WORD = /[\p{L}\p{M}\u200C\u200D]+|[$€£]/gu;
const words = (text: string) => [...text.matchAll(WORD)].map((m) => inDevanagari(m[0]));

/** Whether a word that changes an amount was added beside a placeholder. */
function changesAmount(output: string, masked: string): boolean {
  const said = words(masked);
  const parts = output.split(PLACEHOLDER_ANY);
  const near = parts.flatMap((p, k) => [...(k > 0 ? words(p).slice(0, 2) : []), ...(k < parts.length - 1 ? words(p).slice(-2) : [])]);
  return Object.values(CHANGES).some((change) => near.some((w) => change.test(w)) && !said.some((w) => change.test(w))) ||
    (/(?:^|\s)[-−]⟦/.test(output) && !/[-−]\s*⟦/.test(masked));
}

/** Every number in a masked line that is not behind a placeholder. `masked` has "⟦⟧" for each placeholder. */
function readNumbers(text: string, lang: Lang): Reading[] {
  const toks = tokenize(text);
  const groups = readGroups(text, toks, readerFor(lang));
  return groups.map((g, k) => {
    const head = text.slice(0, toks[g.from].start), tail = text.slice(toks[g.to - 1].end);
    const next = /^\s*$/.test(text.slice(toks[g.to - 1].end, toks[g.to]?.start)) ? toks[g.to] : undefined;
    const after = /⟦⟧\s*$/.test(head);
    const scalesPlaceholder = g.lead === 0 && after;
    const money = g.currency || /[₹$€£]\s*$/.test(head) || /^\s*[₹$€£]/.test(tail) || (!!next && (MONEY.test(next.text) || CHANGES.foreign.test(inDevanagari(next.text))));
    // "<a word we don't know> thousand" may be 27,000 (a separate शंभर or நூறு is always 100).
    const guess = !WORD_LANGS.has(lang) && g.lead === 0 && !g.loose && !(g.scale === 100 && /^(?:mr|ta|kn|ml)$/.test(lang)) &&
      /[\p{L}\p{M}]\s*$/u.test(head);
    return {
      at: toks[g.from].start,
      value: g.unread || guess ? null : g.value,
      largest: g.largest,
      unread: g.unread,
      loose: g.loose,
      others: g.range && !g.scale ? [g.value * groups[k + 1].scale!] : [],
      sure: toks[g.from].digit || money || scalesPlaceholder ||
        (!(g.value <= 1 && !g.largest) && (!g.ambiguous || (!!next && isUnitNoun(next)))),
      money,
      beside: after || /^\s*⟦⟧/.test(tail),
      scalesPlaceholder,
    };
  });
}

/** Counts up to a dozen are everyday words ("a week" is सात दिन); a larger number may be heard as a price. */
const isBig = (r: Reading) => r.sure && (r.value === null || r.value > 12);
const isAmount = (r: Reading) => !r.scalesPlaceholder && (r.loose ? r.money : isBig(r) || (r.money && r.value! > 1));

// The placeholder's own digit must not count, and words on its two sides are not neighbours.
const PLACEHOLDER_ANY = /⟦\s*N\d+\s*⟧/g;
const blank = (masked: string) => masked.normalize("NFC").replace(PLACEHOLDER_ANY, "⟦⟧");

/** True when a masked line still has an amount in words that the number lock could not protect. */
export function hasUnlockedNumberWord(masked: string, lang: Lang): boolean {
  return readNumbers(blank(masked), lang).some(isAmount);
}

/** Times as they are written and said, so that साडे पाच is the same as 5:30 and "half past five". */
const clock = (text: string) =>
  text.replace(/(?<!\p{Nd})(\d{1,2}):([0-5]\d)(?!\p{Nd})/gu, (_, h, m) => String(Math.round((Number(h) + Number(m) / 60) * 100) / 100))
    .replace(/\bhalf past\b/gi, "साढ़े").replace(/\bquarter past\b/gi, "सवा").replace(/\bquarter to\b/gi, "पौने");

const idsIn = (text: string) => [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);

/** Every locked number is back as often as it was said, and no other marker. */
export function numbersBack(output: string, numbers: LockedNumber[]): boolean {
  const byId = new Map(numbers.map((x) => [x.id, x]));
  const back = idsIn(output);
  if (back.some((id) => !byId.has(id)) || /[⟦⟧]/.test(output.replace(PLACEHOLDER_ANY, ""))) return false;
  const spoken = (ids: string[]) => ids.map((id) => formatNumber(byId.get(id)!)).sort().join(" ");
  return spoken(back) === spoken([...byId.keys()]);
}

/**
 * Whether two translations of one line, by translators that don't know of each other, say the same numbers. Then a
 * number that reads differently in the line is more likely one that this file can't read.
 */
export function sameNumbersIn(a: string, b: string, numbers: LockedNumber[], lang: Lang): boolean {
  if (!numbersBack(a, numbers) || !numbersBack(b, numbers)) return false;
  const [x, y] = [a, b].map((text) => readNumbers(blank(clock(text)), lang).filter((r) => r.sure));
  const values = (found: Reading[]) => found.map((r) => r.value).sort().join(" ");
  return !x.some((r) => r.scalesPlaceholder) && values(x) === values(y);
}

/**
 * Whether a translation may be spoken. `masked` is the line as the translator got it.
 * 1. Every locked number is back as often as it was said, and nothing beside it changes it.
 * 2. Amounts said in words are there too, and no other number that could be taken for an amount.
 * 3. Amounts are in the order they were said: two swapped prices look right one by one. But "2,000 instead of 2,500"
 *    has them the other way round in every Indian language, so on its own this is only a doubt: see `pricesInOrder`.
 */
export function checkNumbers(output: string, numbers: LockedNumber[], masked: string, src: Lang, dst: Lang): boolean {
  return keepsNumbers(output, numbers, masked, src, dst) && pricesInOrder(output, numbers, masked, src, dst);
}

/** Points 1 and 2 of `checkNumbers`. */
export function keepsNumbers(output: string, numbers: LockedNumber[], masked: string, src: Lang, dst: Lang): boolean {
  if (!numbersBack(output, numbers)) return false;
  if (changesAmount(output, masked)) return false;
  if (numbers.length) {
    // A model can retain every marker yet turn a discount into rupees or move it to another amount.
    const percentages = (text: string) => [...text.matchAll(PLACEHOLDER)].flatMap((m) => {
      const suffix = text.slice(m.index + m[0].length);
      const prefix = text.slice(0, m.index);
      return PERCENT_NEXT.test(normKey(suffix)) || PERCENT_FIRST.test(prefix) ? [m[1]] : [];
    }).sort().join(" ");
    if (percentages(masked) !== percentages(output)) return false;
  }

  const line = blank(masked), result = blank(clock(output));
  const said = readNumbers(line, src), got = readNumbers(result, dst);
  // With all source numbers accounted for by markers, a new literal digit is unexplained.
  if (numbers.length && !said.length && /\p{Nd}/u.test(result)) return false;
  // A price we can't read can't be compared, so it is asked for again.
  if (said.some((s) => s.unread && !s.loose)) return false;
  const same = (s: Reading, g: Reading) =>
    s.scalesPlaceholder === g.scalesPlaceholder && g.value !== null &&
    // "Only thousand" or "<a number we don't know> thousand": at least that much must be said, within reason.
    (s.value === null ? g.value >= s.largest && g.value <= s.largest * 1000 : [s.value, ...s.others].some((v) => v === g.value || g.others.includes(v)));
  const risky = (g: Reading) => g.sure && (g.scalesPlaceholder || g.money || g.beside || (!g.loose && isBig(g)));
  if (got.some((g) => risky(g) && !said.some((s) => same(s, g)))) return false;
  return !said.some((s) => (s.scalesPlaceholder || isAmount(s)) && !got.some((g) => g.sure && same(s, g)));
}
const PERCENT_NEXT = new RegExp(`^\\s*(?:%|${PERCENT.normalize("NFC")})`, "iu");

/** Point 3 of `checkNumbers`. */
export function pricesInOrder(output: string, numbers: LockedNumber[], masked: string, src: Lang, dst: Lang): boolean {
  const byId = new Map(numbers.map((x) => [x.id, x]));
  const spoken = (ids: string[]) => ids.map((id) => formatNumber(byId.get(id)!));
  const back = idsIn(output);
  const line = blank(masked), result = blank(clock(output));
  const said = readNumbers(line, src), got = readNumbers(result, dst);
  // Counts and measures may move: "500 for 2 metres" is "2 मीटर 500 में".
  const places = [...line.matchAll(/⟦⟧/g)].map((m) => m.index);
  const prices = new Set(idsIn(masked).filter((id, k) => {
    const x = byId.get(id)!;
    return x.currency || (!x.plain && x.value >= 100 && !isUnitNoun(tokenize(line.slice(places[k] + 2))[0]));
  }));
  const priceOrder = (text: string) => spoken(idsIn(text).filter((id) => prices.has(id))).join(" ");
  if (priceOrder(output) !== priceOrder(masked)) return false;
  const inWords = (text: string, found: Reading[], ids: string[]) => {
    const holes = [...text.matchAll(/⟦⟧/g)].flatMap((m, k) => (prices.has(ids[k]) ? [{ at: m.index, value: byId.get(ids[k])!.value }] : []));
    return [...new Set([...holes, ...found.filter((r) => isAmount(r) && r.value !== null)].sort((a, b) => a.at - b.at).map((x) => x.value))];
  };
  const before = inWords(line, said, idsIn(masked)), after = inWords(result, got, back);
  return before.filter((v) => after.includes(v)).join(" ") === after.filter((v) => before.includes(v)).join(" ");
}

/** Compare each explicitly read number, including small counts and repeated amounts. */
export function sameReadNumbers(source: string, result: string, src: Lang, dst: Lang): boolean {
  const before = readNumbers(clock(source), src).filter((r) => r.sure && !r.loose && r.value !== null);
  const after = readNumbers(clock(result), dst).filter((r) => r.sure && !r.loose && r.value !== null);
  // Common paraphrases such as "a week" may introduce a small count.
  if (!before.length) return true;
  if (before.length !== after.length) return false;
  const remaining = [...after];
  for (const number of before) {
    const index = remaining.findIndex((candidate) =>
      [number.value, ...number.others].some((value) => value === candidate.value || candidate.others.includes(value!)));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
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

const AT_THE_HOUR = /^\s*(?:बजे|बजकर|वाज|గంటలక|மணி(?!\s*நேர)|ಗಂಟೆಗೆ|മണിക്ക|টায়|টার সময়|વાગ|ਵਜੇ|ଟାରେ|ଟା ବେଳ|o'?clock|[ap]\.?m\b)/iu;

/** "ఐదున్నరకి" is half past five: 5:30 and not 5.5. */
function isTime(x: LockedNumber, before: string, after: string): boolean {
  return !x.currency && x.value >= 1 && x.value < 13 && [0.25, 0.5, 0.75].includes(x.value % 1) &&
    (AT_THE_HOUR.test(after) || (/\b(?:at|by|until|till)\s*$/i.test(before) && /^\s*(?:$|[.,!?])/.test(after)));
}

export function restoreNumbers(output: string, numbers: LockedNumber[]): string {
  const byId = new Map(numbers.map((x) => [x.id, x]));
  // Two numbers side by side must not be heard as one: "5 600", "10,20".
  return output.replace(/⟧[\s,.]*(?=⟦)/g, "⟧, ").replace(PLACEHOLDER, (whole, id: string, at: number) => {
    const x = byId.get(id);
    if (!x) return whole;
    return isTime(x, output.slice(0, at), output.slice(at + whole.length)) ? `${Math.floor(x.value)}:${(x.value % 1) * 60}` : formatNumber(x);
  }).replace(/₹\s*₹/g, "₹");
}
