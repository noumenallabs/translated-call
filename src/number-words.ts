// Reading number words: how the parts of an amount add up, and the words of the customer languages that
// numbers.ts does not lock. Those are only used to notice an amount said in words and to compare it with
// the translation; nothing here is ever spoken.
// Written by Claude; an unknown spelling makes a line be flagged or refused, never spoken with a guess.
import type { Lang } from "./languages.ts";

export type NativeLang = Exclude<Lang, "en" | "te" | "hi">;

/**
 * "five", "thousand", "साडे" (a half more than what follows), "-அரை" (and a half), "point".
 * unread: surely an amount, but only its scale is clear.
 */
export type Part = {
  kind: "unit" | "scale" | "before" | "after" | "point" | "unread";
  value: number;
  ambiguous?: boolean;
  /** "Thousands": many, not an amount. */
  vague?: boolean;
};

/** Adds up the parts of one amount. `add` refuses a part that begins another one: "5 6", "500 600". */
export class Amount {
  total = 0;
  /** What the next "thousand" multiplies. */
  current: number | null = null;
  /** The bare number just read, until a scale word closes it. */
  last: number | null = null;
  ahead = 0;
  /** The last scale word, and the largest. */
  lastScale = 0;
  largest = 0;
  unread = false;

  clone(): Amount {
    return Object.assign(new Amount(), this);
  }

  /** `tens`: whether "twenty" + "five" may be two words, as in English but not in Hindi. */
  canAdd(v: number, tens = true): boolean {
    const last = this.last;
    return last === null || (tens && last >= 20 && last <= 90 && last % 10 === 0 && v >= 1 && v <= 9) ||
      (last >= 100 && last % 100 === 0 && v < 100);
  }

  add({ kind, value: v }: Part, tens = true): boolean {
    if (kind === "unread") {
      this.unread = true;
      this.largest = Math.max(this.largest, v);
    } else if (kind === "before") {
      if (this.last !== null) return false;
      this.ahead = v;
    } else if (kind === "after") {
      if (this.last === null || !Number.isInteger(this.last)) return false;
      this.current! += v;
      this.last += v;
    } else if (kind === "unit") {
      if (!this.canAdd(v, tens)) return false;
      this.current = (this.current ?? 0) + v + this.ahead * (v >= 100 ? 100 : 1); // पावणे दोनशे = 175
      this.ahead = 0;
      this.last = v;
    } else if (kind === "scale") {
      // "पाँच सौ छह सौ", "दो हज़ार तीन हज़ार" are two amounts.
      if (this.last !== null && (v === this.lastScale || (this.lastScale >= 1000 && v > this.lastScale))) return false;
      const times = this.current || 1 + this.ahead; // सवा सौ = 125
      if (v === 100) this.current = times * 100;
      else { this.total += times * v; this.current = null; }
      this.ahead = 0;
      this.last = null;
      this.lastScale = v;
      this.largest = Math.max(this.largest, v);
    }
    return true;
  }

  get value(): number {
    return this.total + (this.current ?? 0);
  }
}

type Table = {
  /** Words for 0, 1, 2, ... separated by spaces; spellings of the same number by "|". */
  count: string;
  more: Record<number, string>;
  scales: Record<number, string>;
  /** Everyday words that are also numbers. They count only next to money or another number. */
  ambiguous: string;
  /** Endings that join on to a number word without changing it. */
  endings: string;
  /** "Half more", "quarter more", "quarter less" before a number; "and a half", ... joined to its end. */
  before?: Record<number, string>;
  after?: Record<number, string>;
  /** Forms that are numbers only when joined to a scale word: mr -शे, ta ஐ-ஆயிரம். */
  joinedOnly?: Record<number, string>;
  /** "Hundreds of", "thousands of". */
  vague?: Record<number, string>;
};

const TABLES: Record<NativeLang, Table> = {
  mr: {
    count:
      "शून्य एक दोन तीन चार पाच सहा सात आठ नऊ दहा अकरा बारा तेरा चौदा पंधरा सोळा सतरा अठरा एकोणीस|एकोणवीस " +
      "वीस एकवीस बावीस तेवीस चोवीस पंचवीस सव्वीस सत्तावीस अठ्ठावीस|अट्ठावीस एकोणतीस " +
      "तीस एकतीस|एकत्तीस बत्तीस तेहतीस|तेहेतीस चौतीस पस्तीस छत्तीस सदतीस अडतीस एकोणचाळीस " +
      "चाळीस एक्केचाळीस बेचाळीस त्रेचाळीस चव्वेचाळीस पंचेचाळीस सेहेचाळीस|शेहेचाळीस सत्तेचाळीस अठ्ठेचाळीस|अट्ठेचाळीस एकोणपन्नास " +
      "पन्नास एक्कावन्न बावन्न त्रेपन्न चोपन्न पंचावन्न छप्पन्न सत्तावन्न अठ्ठावन्न|अट्ठावन्न एकोणसाठ " +
      "साठ एकसष्ट बासष्ट त्रेसष्ट चौसष्ट पासष्ट सहासष्ट सदुसष्ट अडुसष्ट एकोणसत्तर " +
      "सत्तर एकाहत्तर बाहत्तर त्र्याहत्तर चौऱ्याहत्तर पंच्याहत्तर शहात्तर सत्त्याहत्तर अठ्ठ्याहत्तर एकोणऐंशी " +
      "ऐंशी एक्याऐंशी ब्याऐंशी त्र्याऐंशी चौऱ्याऐंशी पंच्याऐंशी शहाऐंशी सत्त्याऐंशी अठ्ठ्याऐंशी एकोणनव्वद " +
      "नव्वद एक्याण्णव ब्याण्णव त्र्याण्णव चौऱ्याण्णव पंच्याण्णव शहाण्णव सत्त्याण्णव अठ्ठ्याण्णव नव्व्याण्णव",
    more: { 1.5: "दीड", 2.5: "अडीच", 0.75: "पाऊण" },
    scales: { 100: "शंभर", 1000: "हजार|हजारा", 100000: "लाख|लाखा", 10000000: "कोटी" },
    ambiguous: "", endings: "ला त ना च चा ची चे वा वी व्या मध्ये पर्यंत पासून जण", before: { 0.5: "साडे", 0.25: "सव्वा|सवा", [-0.25]: "पावणे|पाऊणे" }, joinedOnly: { 100: "शे|शें" },
  },
  bn: {
    count:
      "শূন্য এক|একটা|একটি|একজন দুই|দু|দুটো|দুটি তিন চার পাঁচ|পাচ ছয়|ছ সাত আট নয়|ন দশ এগারো|এগার বারো|বার তেরো|তের চৌদ্দ|চোদ্দ|চোদ্দো পনেরো|পনের ষোলো|ষোল সতেরো|সতের আঠারো|আঠার উনিশ|ঊনিশ " +
      "বিশ|কুড়ি একুশ বাইশ তেইশ চব্বিশ পঁচিশ|পচিশ ছাব্বিশ সাতাশ আঠাশ|আটাশ উনত্রিশ|ঊনত্রিশ " +
      "ত্রিশ|তিরিশ একত্রিশ বত্রিশ তেত্রিশ চৌত্রিশ পঁয়ত্রিশ ছত্রিশ সাঁইত্রিশ আটত্রিশ উনচল্লিশ|ঊনচল্লিশ " +
      "চল্লিশ একচল্লিশ বিয়াল্লিশ তেতাল্লিশ চুয়াল্লিশ পঁয়তাল্লিশ ছেচল্লিশ সাতচল্লিশ আটচল্লিশ উনপঞ্চাশ|ঊনপঞ্চাশ " +
      "পঞ্চাশ একান্ন বাহান্ন তিপ্পান্ন চুয়ান্ন পঞ্চান্ন ছাপ্পান্ন সাতান্ন আটান্ন উনষাট|ঊনষাট " +
      "ষাট একষট্টি বাষট্টি তেষট্টি চৌষট্টি পঁয়ষট্টি ছেষট্টি সাতষট্টি আটষট্টি উনসত্তর|ঊনসত্তর " +
      "সত্তর একাত্তর বাহাত্তর তিয়াত্তর চুয়াত্তর পঁচাত্তর ছিয়াত্তর সাতাত্তর আটাত্তর উনআশি|ঊনআশি " +
      "আশি একাশি বিরাশি তিরাশি চুরাশি পঁচাশি ছিয়াশি সাতাশি অষ্টাশি ঊননব্বই|উননব্বই " +
      "নব্বই একানব্বই বিরানব্বই তিরানব্বই চুরানব্বই পঁচানব্বই ছিয়ানব্বই সাতানব্বই আটানব্বই নিরানব্বই",
    more: { 0.75: "পৌন", 1.5: "দেড়", 2.5: "আড়াই" },
    scales: { 100: "শো|শ|শত", 1000: "হাজার", 100000: "লাখ|লক্ষ", 10000000: "কোটি" },
    ambiguous: "নয় ন ছ বার তের দু শ শো বিশ আশি", endings: "টা টি টে টার টাতে জন খানা তে র ে ের", before: { 0.5: "সাড়ে", 0.25: "সওয়া|সোয়া", [-0.25]: "পৌনে" },
  },
  gu: {
    count:
      "શૂન્ય એક બે ત્રણ ચાર પાંચ|પાચ છ સાત આઠ નવ દસ|દશ અગિયાર બાર તેર ચૌદ પંદર સોળ સત્તર અઢાર ઓગણીસ " +
      "વીસ એકવીસ બાવીસ ત્રેવીસ ચોવીસ પચ્ચીસ|પચીસ છવ્વીસ સત્તાવીસ અઠ્ઠાવીસ ઓગણત્રીસ " +
      "ત્રીસ એકત્રીસ બત્રીસ તેત્રીસ ચોત્રીસ પાંત્રીસ છત્રીસ સાડત્રીસ આડત્રીસ ઓગણચાલીસ " +
      "ચાલીસ|ચાળીસ એકતાલીસ બેતાલીસ તેતાલીસ ચુમ્માલીસ પિસ્તાલીસ છેતાલીસ સુડતાલીસ અડતાલીસ ઓગણપચાસ " +
      "પચાસ એકાવન બાવન ત્રેપન ચોપન પંચાવન છપ્પન સત્તાવન અઠ્ઠાવન ઓગણસાઠ " +
      "સાઠ|સાઈઠ એકસઠ બાસઠ ત્રેસઠ ચોસઠ પાંસઠ છાસઠ સડસઠ અડસઠ ઓગણસિત્તેર " +
      "સિત્તેર ઇકોતેર બોતેર તોતેર ચુમોતેર પંચોતેર છોતેર સિત્યોતેર ઇઠ્યોતેર ઓગણએંસી " +
      "એંસી|એંશી એક્યાસી બ્યાસી ત્યાસી ચોર્યાસી પંચાસી છ્યાસી સત્યાસી અઠ્યાસી નેવ્યાસી " +
      "નેવું એકાણું બાણું ત્રાણું ચોરાણું પંચાણું છન્નું સત્તાણું અઠ્ઠાણું નવ્વાણું",
    more: { 1.5: "દોઢ", 2.5: "અઢી", 0.75: "પોણો|પોણી", 200: "બસો" },
    scales: { 100: "સો", 1000: "હજાર", 100000: "લાખ", 10000000: "કરોડ" },
    ambiguous: "બાર નવ સો", endings: "માં નું ના ને ની નો થી મી મો", before: { 0.5: "સાડા", 0.25: "સવા", [-0.25]: "પોણા" },
  },
  pa: {
    count:
      "ਸਿਫ਼ਰ|ਜ਼ੀਰੋ ਇੱਕ|ਇਕ ਦੋ ਤਿੰਨ ਚਾਰ ਪੰਜ ਛੇ ਸੱਤ ਅੱਠ ਨੌਂ|ਨੌ ਦਸ|ਦੱਸ ਗਿਆਰਾਂ ਬਾਰਾਂ ਤੇਰਾਂ ਚੌਦਾਂ ਪੰਦਰਾਂ|ਪੰਦਰਾ ਸੋਲਾਂ ਸਤਾਰਾਂ ਅਠਾਰਾਂ ਉੱਨੀ|ਉਨੀ " +
      "ਵੀਹ ਇੱਕੀ|ਇਕੀ ਬਾਈ ਤੇਈ ਚੌਵੀ ਪੱਚੀ|ਪੰਝੀ ਛੱਬੀ ਸਤਾਈ ਅਠਾਈ ਉਨੱਤੀ " +
      "ਤੀਹ ਇਕੱਤੀ ਬੱਤੀ ਤੇਤੀ ਚੌਂਤੀ ਪੈਂਤੀ ਛੱਤੀ ਸੈਂਤੀ ਅਠੱਤੀ ਉਨਤਾਲੀ " +
      "ਚਾਲੀ ਇਕਤਾਲੀ ਬਿਆਲੀ ਤਰਤਾਲੀ ਚੁਤਾਲੀ|ਚੌਤਾਲੀ ਪੰਤਾਲੀ|ਪੈਂਤਾਲੀ ਛਿਆਲੀ ਸੰਤਾਲੀ ਅਠਤਾਲੀ ਉਨੰਜਾ " +
      "ਪੰਜਾਹ ਇਕਵੰਜਾ ਬਵੰਜਾ ਤਰਵੰਜਾ ਚੁਰੰਜਾ ਪਚਵੰਜਾ ਛਪੰਜਾ ਸਤਵੰਜਾ ਅਠਵੰਜਾ ਉਨਾਹਠ " +
      "ਸੱਠ ਇਕਾਹਠ ਬਾਹਠ ਤਰੇਹਠ ਚੌਂਹਠ ਪੈਂਹਠ ਛਿਆਹਠ ਸਤਾਹਠ ਅਠਾਹਠ ਉਨੱਤਰ " +
      "ਸੱਤਰ ਇਕਹੱਤਰ ਬਹੱਤਰ ਤਹੱਤਰ ਚੁਹੱਤਰ ਪਚੱਤਰ|ਪਝੱਤਰ ਛਿਹੱਤਰ ਸਤੱਤਰ ਅਠੱਤਰ ਉਨਾਸੀ " +
      "ਅੱਸੀ ਇਕਆਸੀ ਬਿਆਸੀ ਤਰਿਆਸੀ ਚੁਰਾਸੀ ਪਚਾਸੀ ਛਿਆਸੀ ਸਤਾਸੀ ਅਠਾਸੀ ਉਨੱਨਵੇਂ " +
      "ਨੱਬੇ ਇਕਾਨਵੇਂ ਬਾਨਵੇਂ ਤਰਾਨਵੇਂ ਚੁਰਾਨਵੇਂ ਪਚਾਨਵੇਂ ਛਿਆਨਵੇਂ ਸਤਾਨਵੇਂ ਅਠਾਨਵੇਂ ਨੜਿੰਨਵੇਂ",
    more: { 1.5: "ਡੇਢ|ਡੇੜ੍ਹ", 2.5: "ਢਾਈ", 0.75: "ਪੌਣਾ|ਪੌਣੀ" },
    scales: { 100: "ਸੌ", 1000: "ਹਜ਼ਾਰ|ਹਜਾਰ", 100000: "ਲੱਖ", 10000000: "ਕਰੋੜ" },
    ambiguous: "ਦਸ ਦੱਸ ਬਾਈ ਸੌ", endings: "", before: { 0.5: "ਸਾਢੇ|ਸਾਡੇ", 0.25: "ਸਵਾ", [-0.25]: "ਪੌਣੇ" },
  },
  od: {
    count:
      "ଶୂନ ଏକ|ଗୋଟିଏ|ଗୋଟେ ଦୁଇ|ଦୁଇଟି ତିନି ଚାରି|ଚାର ପାଞ୍ଚ ଛଅ|ଛଅଟି ସାତ ଆଠ ନଅ ଦଶ ଏଗାର ବାର ତେର ଚଉଦ ପନ୍ଦର ଷୋହଳ ସତର ଅଠର ଊଣେଇଶ|ଉଣେଇଶ " +
      "କୋଡ଼ିଏ|କୋଡିଏ ଏକୋଇଶ ବାଇଶ ତେଇଶ ଚବିଶ ପଚିଶ ଛବିଶ ସତେଇଶ ଅଠେଇଶ ଅଣତିରିଶ ତିରିଶ",
    more: { 1.5: "ଦେଢ଼|ଦେଢ", 2.5: "ଅଢ଼େଇ|ଅଢେଇ", 35: "ପଞ୍ଚତିରିଶ", 40: "ଚାଳିଶ", 45: "ପଞ୍ଚଚାଳିଶ", 50: "ପଚାଶ", 60: "ଷାଠିଏ|ଷାଠେ", 70: "ସତୁରି", 75: "ପଞ୍ଚସ୍ତରି", 80: "ଅଶୀ", 90: "ନବେ" },
    scales: { 100: "ଶହ|ଶହେ|ଶ", 1000: "ହଜାର|ହଜାରେ", 100000: "ଲକ୍ଷ|ଲକ୍ଷେ|ଲାଖ", 10000000: "କୋଟି" },
    ambiguous: "ବାର ଶ", endings: "ଟି ଟା ରେ ରୁ ଜଣ", before: { 0.5: "ସାଢ଼େ", 0.25: "ସବା|ସୱା", [-0.25]: "ପଉଣେ|ପୌଣେ" },
  },
  ta: {
    count:
      "பூஜ்யம்|பூஜ்ஜியம் ஒன்று|ஒரு|ஒண்ணு|ஒன்னு இரண்டு|ரெண்டு|இரு மூன்று|மூணு நான்கு|நாலு ஐந்து|அஞ்சு ஆறு ஏழு எட்டு ஒன்பது|ஒம்பது " +
      "பத்து பதினொன்று|பதினொண்ணு பன்னிரண்டு|பன்னெண்டு|பனிரெண்டு பதிமூன்று|பதிமூணு பதினான்கு|பதினாலு பதினைந்து|பதினஞ்சு|பதினைஞ்சு பதினாறு பதினேழு பதினெட்டு பத்தொன்பது|பத்தொம்பது இருபது",
    more: {
      30: "முப்பது", 40: "நாற்பது|நாப்பது", 50: "ஐம்பது|அம்பது", 60: "அறுபது", 70: "எழுபது", 80: "எண்பது|எம்பது",
      90: "தொண்ணூறு|தொன்னூறு", 200: "இருநூறு|எரநூறு|இருநூத்து|இருநூற்று|எரநூத்து", 300: "முந்நூறு|முன்னூறு|முந்நூத்து|முந்நூற்று|முன்னூத்து|முன்னூற்று", 400: "நானூறு|நாநூறு|நானூத்து|நானூற்று",
      500: "ஐநூறு|ஐந்நூறு|அஞ்சுநூறு|ஐனூறு|ஐநூத்து|ஐநூற்று|ஐந்நூத்து|ஐந்நூற்று|அஞ்ஞூறு|அஞ்ஞூத்து", 600: "அறுநூறு|ஆறுநூறு|அறுநூத்து|அறுநூற்று",
      700: "எழுநூறு|ஏழுநூறு|எழுநூத்து|எழுநூற்று", 800: "எண்ணூறு|எட்டுநூறு|எண்ணூத்து|எண்ணூற்று", 900: "தொள்ளாயிரம்|தொளாயிரம்",
    },
    scales: { 100: "நூறு|நூத்து|நூற்று", 1000: "ஆயிரம்", 100000: "லட்சம்|இலட்சம்", 10000000: "கோடி" },
    ambiguous: "ஆறு ஏழு இரு", endings: "க்கு க்கும் ல் லே இல் ஆ தான் ஆம் ஆவது", after: { 0.25: "கால்", 0.5: "அரை", 0.75: "முக்கால்" }, joinedOnly: { 3: "மூ", 5: "ஐ", 12: "பன்னீர" },
  },
  kn: {
    count:
      "ಸೊನ್ನೆ ಒಂದು|ಒಬ್ಬ ಎರಡು ಮೂರು ನಾಲ್ಕು|ನಾಕು ಐದು ಆರು ಏಳು ಎಂಟು ಒಂಬತ್ತು|ಒಂಭತ್ತು ಹತ್ತು ಹನ್ನೊಂದು ಹನ್ನೆರಡು ಹದಿಮೂರು ಹದಿನಾಲ್ಕು|ಹದಿನಾಕು ಹದಿನೈದು ಹದಿನಾರು ಹದಿನೇಳು ಹದಿನೆಂಟು ಹತ್ತೊಂಬತ್ತು|ಹತ್ತೊಂಭತ್ತು ಇಪ್ಪತ್ತು",
    more: {
      30: "ಮೂವತ್ತು", 40: "ನಲವತ್ತು|ನಲ್ವತ್ತು", 50: "ಐವತ್ತು", 60: "ಅರವತ್ತು|ಅರುವತ್ತು", 70: "ಎಪ್ಪತ್ತು", 80: "ಎಂಬತ್ತು|ಎಂಭತ್ತು", 90: "ತೊಂಬತ್ತು|ತೊಂಭತ್ತು",
      200: "ಇನ್ನೂರು|ಎರಡುನೂರು", 300: "ಮುನ್ನೂರು|ಮೂರುನೂರು", 400: "ನಾನೂರು|ನಾಲ್ಕುನೂರು", 500: "ಐನೂರು|ಐದುನೂರು|ಐನ್ನೂರು", 600: "ಆರುನೂರು|ಆರ್ನೂರು", 700: "ಏಳುನೂರು|ಏಳ್ನೂರು", 800: "ಎಂಟುನೂರು|ಎಂಟ್ನೂರು", 900: "ಒಂಬೈನೂರು|ಒಂಭೈನೂರು|ಒಂಬತ್ತುನೂರು",
    },
    scales: { 100: "ನೂರು|ನೂರ", 1000: "ಸಾವಿರ|ಸಾವಿರದ", 100000: "ಲಕ್ಷ|ಲಕ್ಷದ", 10000000: "ಕೋಟಿ" },
    ambiguous: "ಆರು ಏಳು ಹತ್ತು", endings: "ಕ್ಕೆ ಗೆ ಕ್ಕೂ ಆ ನೇ ನೆ", after: { 0.25: "ಕಾಲು", 0.5: "ಅರೆ", 0.75: "ಮುಕ್ಕಾಲು" }, vague: { 100: "ನೂರಾರು", 1000: "ಸಾವಿರಾರು" },
  },
  ml: {
    count:
      "പൂജ്യം ഒന്ന്|ഒരു|ഒരെണ്ണം രണ്ട് മൂന്ന് നാല് അഞ്ച് ആറ് ഏഴ് എട്ട് ഒമ്പത്|ഒൻപത് " +
      "പത്ത് പതിനൊന്ന് പന്ത്രണ്ട് പതിമൂന്ന് പതിനാല് പതിനഞ്ച് പതിനാറ് പതിനേഴ് പതിനെട്ട് പത്തൊമ്പത്|പത്തൊൻപത് ഇരുപത്",
    more: {
      30: "മുപ്പത്", 40: "നാല്പത്|നാൽപ്പത്|നാൽപത്", 50: "അമ്പത്|അൻപത്", 60: "അറുപത്", 70: "എഴുപത്", 80: "എൺപത്|എണ്പത്",
      90: "തൊണ്ണൂറ്", 200: "ഇരുനൂറ്|ഇരുന്നൂറ്", 300: "മുന്നൂറ്", 400: "നാനൂറ്|നാന്നൂറ്", 500: "അഞ്ഞൂറ്|അഞ്ചൂറ്", 600: "അറുനൂറ്|അറുന്നൂറ്",
      700: "എഴുനൂറ്|എഴുന്നൂറ്", 800: "എണ്ണൂറ്", 900: "തൊള്ളായിരം",
    },
    scales: { 100: "നൂറ്", 1000: "ആയിരം", 100000: "ലക്ഷം", 10000000: "കോടി" },
    ambiguous: "ആറ് ആറു ഏഴ് ഏഴു", endings: "ന് ക്ക് ആ ആം", after: { 0.25: "കാൽ", 0.5: "അര", 0.75: "മുക്കാൽ" }, joinedOnly: { 2: "ഇരു", 3: "മൂ", 5: "അയ്", 10: "പതിന്", 12: "പന്തീര", 15: "പതിനയ്" },
  },
};

type Atom = { stem: string; part: Part; joinedOnly?: boolean };
type Ready = { atoms: Atom[]; endings: string[]; link: RegExp; big: RegExp };
const READY = new Map<NativeLang, Ready>();

/**
 * Spells a word sound by sound, in its own script: "பதினைந்து" -> ப அ த இ ன ஐ ந த உ. Number words that
 * melt together (பதினைந்து + ஆயிரம் = பதினைந்தாயிரம்) are then simply next to each other. The Indian
 * scripts have the same letters at the same places of their Unicode blocks.
 */
export function sounds(word: string): string {
  const letters = [...word.normalize("NFC").replace(/[\u200C\u200D'’]/g, "")]
    .map((c) => ({ c, code: c.codePointAt(0)!, at: c.codePointAt(0)! & 0x7f }))
    // Marks that are often left out: nasal dot, nukta, Punjabi addak.
    .filter((x) => !isIndic(x.code) || !(x.at === 0x01 || x.at === 0x3c || (x.at === 0x71 && x.code < 0xa80)));
  let out = "";
  letters.forEach(({ c, code, at }, i) => {
    const letter = (n: number) => String.fromCodePoint(code - at + n);
    if (!isIndic(code)) out += c;
    else if (at >= 0x15 && at <= 0x39) {
      const next = letters[i + 1];
      const hasVowel = next && isIndic(next.code) && next.at >= 0x3e && next.at <= 0x4d;
      out += hasVowel ? c : c + letter(A);
    } else if (at >= 0x3e && at <= 0x4c) out += letter(at - 0x38);
    else if (at === 0x4d) return;
    else out += code >= 0xd7a && code <= 0xd7e ? letter([0x23, 0x28, 0x30, 0x32, 0x33][at - 0x7a]) : c;
  });
  return out;
}
const isIndic = (code: number) => code >= 0x900 && code <= 0xd7f;
const A = 0x05, U = 0x09;

const DRAVIDIAN: Partial<Record<NativeLang, number>> = { ta: 0xb80, kn: 0xc80, ml: 0xd00 };
const split = (s: string) => s.split(/[ |]/).filter(Boolean);

function ready(lang: NativeLang): Ready {
  let r = READY.get(lang);
  if (r) return r;
  const t = TABLES[lang];
  const base = DRAVIDIAN[lang];
  const at = (...codes: number[]) => codes.map((n) => String.fromCodePoint((base ?? sounds(t.count).codePointAt(0)! & ~0x7f) + n)).join("");
  const everyday = new Set(split(t.ambiguous));
  const atoms: Atom[] = [];
  const put = (kind: Part["kind"], value: number, words: string, extra: Partial<Atom> = {}, vague = false) => {
    for (const w of split(words)) {
      const part: Part = { kind, value, ...(everyday.has(w) && { ambiguous: true }), ...(vague && { vague }) };
      const s = sounds(w);
      const stem = s.length > 2 && [at(A), ...(base ? [at(U)] : [])].some((v) => s.endsWith(v)) ? s.slice(0, -1) : s;
      atoms.push({ stem, part, ...extra });
      // ஆயிரம் becomes ஆயிரத்த- before another number
      if (base && /[\u0BAE\u0D02]$/.test(stem)) atoms.push({ stem: stem.slice(0, -1) + at(0x24, 0x24), part, ...extra });
    }
  };
  const each = (words: Record<number, string> | undefined, f: (value: number, w: string) => void) =>
    Object.entries(words ?? {}).forEach(([v, w]) => f(Number(v), w));
  t.count.split(" ").forEach((w, value) => put("unit", value, w));
  each(t.more, (v, w) => put("unit", v, w));
  each(t.scales, (v, w) => put("scale", v, w));
  each(t.vague, (v, w) => put("scale", v, w, {}, true));
  each(t.before, (v, w) => put("before", v, w));
  each(t.after, (v, w) => put("after", v, w, { joinedOnly: true }));
  each(t.joinedOnly, (v, w) => put(v === 100 ? "scale" : "unit", v, w, { joinedOnly: true }));
  atoms.sort((x, y) => y.stem.length - x.stem.length);
  // What may stand between two joined numbers: a doubled consonant, a vowel, "in", and y or v.
  const vowels = `[${[A, 6, 7, U, 0x0a, 0x0e, 0x0f].map((n) => at(n)).join("")}]`;
  const link = base ? new RegExp(`^[${at(0x15)}-${at(0x39)}]?(?:${at(7, 0x28)}|${vowels})?[${at(0x2f, 0x35)}]?$`, "u") : new RegExp(`^${at(A)}?$`, "u");
  // Words like these with an unknown rest are still amounts. Not লক্ষ্মী (a name) or ಲಕ್ಷಣ (feature).
  const smallest = base || lang === "od" ? 100 : 1000;
  const big = new RegExp(`(?:${atoms.filter((x) => x.part.kind === "scale" && x.part.value >= smallest && x.part.value < 1e7 && !x.joinedOnly && x.stem.length > 2)
    .map((x) => x.stem).join("|")})(?!${at(A)}?[${at(0x23, 0x2e, 0x2f)}])`, "u");
  r = { atoms, endings: split(t.endings).map(sounds), link, big };
  READY.set(lang, r);
  return r;
}

/** Reads one word of a customer language as the number parts it is joined from, or null when it isn't a number. */
export function nativeNumberWord(word: string, lang: NativeLang): Part[] | null {
  const { atoms, endings, link, big } = ready(lang);
  const whole = sounds(word);
  const isLink = (s: string, last: string, value: number) =>
    link.test(s) && (s === "" || /^\p{Lo}$/u.test(s) && isVowel(s) || (s[0] === last && value >= 20));

  const ends = (rest: string, last: string, parts: Part[], value: number) => {
    if (rest === "" || (rest.length === 1 && [A, ...(DRAVIDIAN[lang] ? [U] : [])].includes(rest.codePointAt(0)! & 0x7f))) return true;
    if (value >= 20 && isLink(rest, last, value)) return true;
    // "एकच", "দুটি": an everyday word with an ending is only a number when it is a clear one.
    if (parts.length === 1 && parts[0].ambiguous) return false;
    return endings.some((e) => rest.endsWith(e) && isLink(rest.slice(0, -e.length), last, value));
  };

  const read = (rest: string, last: string, parts: Part[], amount: Amount): Part[] | null => {
    if (parts.length && ends(rest, last, parts, amount.value)) return parts;
    for (let k = 0; k <= (parts.length ? Math.min(4, rest.length) : 0); k++) {
      if (k && !link.test(rest.slice(0, k))) continue;
      const next = rest.slice(k);
      for (const { stem, part, joinedOnly } of atoms) {
        if (!next.startsWith(stem)) continue;
        if (joinedOnly && (part.kind === "unit" ? next.length === stem.length : amount.last === null && !amount.ahead)) continue;
        const sum = amount.clone();
        const found = sum.add(part) && read(next.slice(stem.length), stem.at(-1)!, [...parts, part], sum);
        if (found) return found;
      }
    }
    return null;
  };
  const found = read(whole, "", [], new Amount());
  if (found) return found;
  const scale = big.exec(whole);
  return scale && [{ kind: "unread", value: atoms.find((x) => x.part.kind === "scale" && x.stem === scale[0])!.part.value }];
}
const isVowel = (c: string) => (c.codePointAt(0)! & 0x7f) <= 0x14;
