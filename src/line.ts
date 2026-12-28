// Decides whether what was heard is a whole line. The speech service ends a line at every short pause, also in the
// middle of a price: "two thousand ... eight hundred". Such a piece waits for the words that belong to it.
import type { Lang } from "./languages.ts";
import { countsThings, lockNumbers, normKey, spokenNumbers, type Spoken } from "./numbers.ts";

/** Words that never end a sentence. */
const OPEN: Partial<Record<Lang, string>> = {
  en: "and but or so because if for to with the a an of from at in on is are was will can my your this that it's its i'll we'll per only about",
  hi: "और लेकिन पर मगर या क्योंकि अगर तो कि के का की को से में सिर्फ़ सिर्फ करीब लगभग इसकी इसका",
  te: "కానీ మరియు లేదా ఎందుకంటే అయితే ఇంకా అండ్ బట్ దాదాపు సుమారు కేవలం దీని",
  mr: "आणि पण किंवा कारण जर तर की",
  ta: "ஆனால் மற்றும் அல்லது ஏனென்றால்",
  kn: "ಆದರೆ ಮತ್ತು ಅಥವಾ ಯಾಕಂದರೆ",
  ml: "പക്ഷേ പിന്നെ അല്ലെങ്കിൽ കാരണം",
  bn: "কিন্তু আর এবং বা কারণ যদি",
  gu: "પણ અને અથવા કારણ જો",
  pa: "ਪਰ ਅਤੇ ਜਾਂ ਕਿਉਂਕਿ ਜੇ",
  od: "କିନ୍ତୁ ଏବଂ କିମ୍ବା କାରଣ ଯଦି",
};
const OPEN_WORDS = Object.fromEntries(
  Object.entries(OPEN).map(([lang, words]) => [lang, new Set(words.split(" ").map(normKey))]),
) as Partial<Record<Lang, Set<string>>>;

const lastWord = (text: string) => normKey(/([\p{L}\p{M}'\u200C\u200D]+)[^\p{L}\p{M}\p{N}]*$/u.exec(text)?.[1] ?? "");

/** True when more words probably belong to this line. */
export function isOpen(text: string, lang: Lang): boolean {
  // A question is whole, unless it ends on round thousands: "2000?" may be the first half of "2,800".
  if (/[?？]\s*$/.test(text)) return (endingAmount(text, lang)?.value ?? 1) % 1000 === 0;
  if (/,\s*$/.test(text)) return true;
  // It ends on a number, and no "rupees", "metres" or anything else came after it.
  const number = endingNumber(text, lang);
  if (endingAmount(text, lang) || (number && !smallWord(number))) return true;
  return OPEN_WORDS[lang]?.has(lastWord(text)) ?? false;
}

// "2000" is read as a year, but in a shop it is a price, and often the first half of one.
const ROUND_YEAR = /^2000$/;

type Ending = { start: number; end: number; value: number };

function amounts(text: string, lang: Lang): Array<Ending & { currency: boolean; ambiguous: boolean }> {
  const { masked, numbers } = lockNumbers(text, lang);
  const byId = new Map(numbers.map((n) => [n.id, n]));
  const found = [];
  let shift = 0;
  for (const m of masked.matchAll(/⟦(N\d+)⟧/g)) {
    const n = byId.get(m[1])!;
    const start = m.index + shift;
    shift += n.source.length - m[0].length;
    found.push({ start, end: start + n.source.length, value: n.value, currency: n.currency && !/^(?:₹|Rs)/i.test(n.source), ambiguous: Boolean((n.plain && !ROUND_YEAR.test(n.plain)) || n.ordinal) });
  }
  return found;
}

function endingAmount(text: string, lang: Lang): Ending | undefined {
  const last = amounts(text, lang).at(-1);
  return last && !last.currency && !last.ambiguous && !/[\p{L}\p{N}]/u.test(text.slice(last.end)) ? last : undefined;
}

/** "one" and "two" alone are everyday words: "ले लो दो" is "take it, give". */
const smallWord = (n: Spoken) => n.word && !n.scaled && (n.value === 1 || n.value === 2);

/** A number that ends the line with nothing after it to say what it is, in words or digits of any language. */
function endingNumber(text: string, lang: Lang) {
  const last = spokenNumbers(text, lang).at(-1);
  const open = last && !last.currency && !last.plain;
  return open && !/[\p{L}\p{N}]/u.test(text.slice(last.end)) ? last : undefined;
}

// What may follow the rest of a price: "only", "at", "is". Any other word gives the second number a meaning of its own:
// "2,000." "800 for the blouse." is two prices, and 2,800 is neither of them.
const SAME_PRICE = new Set(("only is final each total rupees में मे का की के है पर तक मात्र सिर्फ फाइनल रुपये " +
  "కి కు అండి అవుతుంది మాత్రమే ఉంటుంది ఫైనల్ आहे ला फक्त मध्ये தான் க்கு ಗೆ ಮಾತ್ರ ಆಗುತ್ತೆ ആണ് മാത്രം টাকা মাত্র છે માં ਹੈ ਵਿੱਚ ਦੀ ଟଙ୍କା").split(" ").map(normKey));
/** Even with "rupees" in between: "800 rupees off" is not the rest of 2,800. */
const OTHER_PRICE = /^\s*(?:off|less|discount|extra|more|advance|balance|delivery|shipping|courier|कम|छूट|डिस्काउंट|एक्स्ट्रा|और|ज़्यादा|एडवांस|डिलीवरी|తగ్గి|తక్కువ|డిస్కౌంట్|ఎక్కువ|ఎక్స్‌?ట్రా|అడ్వాన్స్|డెలివరీ)/iu;

/** With an ending: "రూపాయలకి", for rupees. */
const RUPEES = /^(?:rupee|रुप|रूप|రూపాయ|ரூபா|ರೂಪಾ|രൂപ|রুপ|টাকা|રૂપિ|ਰੁਪ|ଟଙ୍କା)/iu;

function restOfPrice(after: string, rupees: boolean): boolean {
  if (OTHER_PRICE.test(after)) return false;
  const word = /^[^\p{L}\p{N}]*([\p{L}\p{M}]+)/u.exec(after)?.[1];
  return rupees || !word || RUPEES.test(word) || SAME_PRICE.has(normKey(word));
}

/** The one price that two pieces make, when the second is plainly the rest of the first: "2,000" and "800 rupees". */
function wholePrice(first: string, next: string, lang: Lang): string | undefined {
  const a = endingAmount(first, lang);
  const b = amounts(next, lang)[0];
  if (!a || !b || /[\p{L}\p{N}]/u.test(next.slice(0, b.start))) return undefined;
  // After a "?", only a second piece that is also a question finishes the price. Anything else is left as heard,
  // and the number check holds it.
  if (/[?？]\s*$/.test(first) && !/[?？]\s*$/.test(next)) return undefined;
  const scale = [100_000, 1000].find((s) => a.value % s === 0);
  if (!scale || b.value < 100 || b.value >= scale || b.ambiguous) return undefined;
  if (!restOfPrice(next.slice(b.end), b.currency)) return undefined;
  const sum = new Intl.NumberFormat("en-IN").format(a.value + b.value);
  const rupees = b.currency || /^(?:₹|Rs)/i.test(first.slice(a.start)) || /^(?:₹|Rs)/i.test(next.slice(b.start));
  return `${first.slice(0, a.start)}${rupees ? "₹" : ""}${sum}${next.slice(b.end)}`;
}

/**
 * True when a pause fell between two numbers that may be one price, and it isn't clear which: "eighteen" and
 * "five hundred" may be 18,500, or two numbers. Such a line is not spoken; the price has to be said again.
 */
export function cutPrice(first: string, next: string, lang: Lang): boolean {
  // A question is answered or asked again, not finished: "Is it 2000?" "800 is too little."
  if (/[?？]\s*$/.test(first) || wholePrice(first, next, lang) !== undefined) return false;
  const a = endingNumber(first, lang);
  const b = spokenNumbers(next, lang)[0];
  if (!a || a.sized || !b || /[\p{L}\p{N}]/u.test(next.slice(0, b.start).replace(/Rs\.?/i, ""))) return false;
  // "two" then "thousand" is one price, but "500" then "दो ना" is not.
  if (!b.scaled && (smallWord(a) || smallWord(b))) return false;
  return !countsThings(next.slice(b.end));
}

/**
 * Puts a piece and what followed it together. "2,000" and "800 rupees" is one price; "it's two thousand" and
 * "five are left" is not.
 */
export function join(first: string, next: string, lang: Lang): string {
  const whole = wholePrice(first, next, lang);
  if (whole !== undefined) return whole;
  const opened = first.replace(/[\s.,।…]+$/u, "");
  const b = amounts(next, lang)[0];
  if (!endingAmount(first, lang) || !b || /[\p{L}\p{N}]/u.test(next.slice(0, b.start))) return `${opened} ${lowerFirst(next)}`;
  if (/[?？]\s*$/.test(first) && !/[?？]\s*$/.test(next)) return `${first} ${next}`;
  return `${opened}. ${next}`;
}

const lowerFirst = (text: string) => (/^[A-Z][a-z]/.test(text) && !/^I\b/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);
