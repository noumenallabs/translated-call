// What may be spoken: the wrong translations found in reviews must be blocked, and ordinary ones must pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCsv } from "../src/csv.ts";
import type { Lang } from "../src/languages.ts";
import { checkNumbers, hasUnlockedNumberWord, lockNumbers, restoreNumbers } from "../src/numbers.ts";
import { sameNumbers } from "../src/session.ts";

type Case = [said: string, src: Lang, translation: string, dst: Lang];
const passes = ([said, src, translation, dst]: Case) => {
  const { masked, numbers } = lockNumbers(said, src);
  return checkNumbers(translation, numbers, masked, src, dst);
};

const WRONG: Case[] = [
  // Amounts in words of the languages that aren't locked
  ["साडे पाच हजार रुपये", "mr", "5 rupees", "en"],
  ["साडे पाच हजार रुपये", "mr", "90,000 rupees", "en"],
  ["पावणेदोन हजार", "mr", "17", "en"],
  ["पावणेदोन हजार", "mr", "2,000", "en"],
  ["सव्वाशे रुपये", "mr", "100 rupees", "en"],
  ["দেড় হাজার টাকা", "bn", "1,000 rupees", "en"],
  ["দু'হাজার আটশো টাকা", "bn", "200 rupees", "en"],
  ["সাড়ে তিন হাজার", "bn", "12", "en"],
  ["સાડા ત્રણ હજાર", "gu", "3,000", "en"],
  ["ਢਾਈ ਹਜ਼ਾਰ", "pa", "2,000", "en"],
  ["ଦେଢ଼ ହଜାର", "od", "1,000", "en"],
  ["பதினஞ்சாயிரம்", "ta", "1500", "en"],
  ["ஆயிரத்து ஐநூற்று ஐம்பது", "ta", "1500", "en"],
  ["இரண்டாயிரம்", "ta", "200", "en"],
  ["இரண்டு லட்சத்து முப்பதாயிரம்", "ta", "30,000", "en"],
  ["ಸಾವಿರದ ಐನೂರ ಐವತ್ತು", "kn", "1,500", "en"],
  ["ಎರಡು ಸಾವಿರ", "kn", "200", "en"],
  ["ആയിരത്തി അഞ്ഞൂറ്റി അമ്പത്", "ml", "1,500", "en"],
  ["രണ്ട് ലക്ഷത്തി മുപ്പതിനായിരം", "ml", "30,000", "te"],
  // Only the scale is understood
  ["மூணாஞ்சாயிரம் ரூபாய்", "ta", "500 rupees", "en"],
  ["மூணாஞ்சாயிரம் ரூபாய்", "ta", "okay", "en"],
  ["மூணாஞ்சாயிரம் ரூபாய்", "ta", "5,000 rupees", "en"],
  ["எழுநூத்தி அம்பது ரூபாய்", "ta", "7500 rupees", "en"],
  ["പന്തീരായിരം രൂപ", "ml", "1,20,000 rupees", "en"],
  ["முந்நூத்தம்பது ரூபாய்", "ta", "okay", "en"],
  // Two prices swapped, locked and in words
  ["saree 500 rupees, blouse 900 rupees", "en", "साड़ी ⟦N2⟧, ब्लाउज़ ⟦N1⟧", "hi"],
  ["saree 500, blouse 900", "en", "साड़ी ⟦N2⟧, ब्लाउज़ ⟦N1⟧", "hi"],
  ["साडी पाचशे रुपये, ब्लाउज नऊशे रुपये", "mr", "saree 900 rupees, blouse 500 rupees", "en"],
  // Something added to the price
  ["500 rupees", "en", "⟦N1⟧ ஐயாயிரம்", "ta"],
  ["500 rupees", "en", "ஐயாயிரம் ⟦N1⟧", "ta"],
  ["500 rupees", "en", "⟦N1⟧ അയ്യായിരം", "ml"],
  ["500 rupees", "en", "⟦N1⟧ पाचहजार", "mr"],
  ["500 rupees", "en", "⟦N1⟧ પાંચહજાર", "gu"],
  ["500 rupees", "en", "⟦N1⟧ हजारों", "hi"],
  ["500 rupees", "en", "एक हज़ार, ⟦N1⟧", "hi"],
  ["500 rupees", "en", "⟦N1⟧ million", "hi"],
  ["500 rupees", "en", "⟦N1⟧ मिलियन", "hi"],
  ["500 rupees", "en", "⟦N1⟧ grand", "hi"],
  ["500 rupees", "en", "⟦N1⟧K", "hi"],
  ["500 rupees", "en", "⟦N1⟧ लाख", "hi"],
  ["500 rupees", "en", "⟦N1⟧ डॉलर", "hi"],
  ["500 rupees", "en", "⟦N1⟧ டாலர்", "ta"],
  ["500 rupees", "en", "$⟦N1⟧", "hi"],
  ["500 rupees", "en", "⟦N1⟧ और आधा", "hi"],
  ["500 rupees", "en", "कीमत ⟦N1⟧ से दोगुनी", "hi"],
  ["500 rupees", "en", "ಡಬಲ್ ⟦N1⟧", "kn"],
  ["500 rupees", "en", "minus ⟦N1⟧", "hi"],
  ["500 rupees", "en", "माइनस ⟦N1⟧", "hi"],
  ["500 rupees", "en", "कीमत -⟦N1⟧", "hi"],
  ["500 rupees", "en", "⟦N1⟧ पचास", "hi"],
  ["500 rupees", "en", "⟦N1⟧ तीन", "hi"],
  ["it is ready", "en", "पाँच रुपये में तैयार है", "hi"],
  ["it is ready", "en", "five dollars", "hi"],
  ["it is ready", "en", "पचास साड़ियाँ तैयार हैं", "hi"],
];

const RIGHT: Case[] = [
  // The false alarms of the review
  ["a couple of days", "en", "दो दिन", "hi"],
  ["a dozen", "en", "बारह", "hi"],
  ["it will reach in a week", "en", "सात दिन में पहुँच जाएगी", "hi"],
  ["hundred percent pure silk", "en", "நூறு சதவீதம் சுத்தமான பட்டு", "ta"],
  ["a thousand times thanks", "en", "ஆயிரம் தடவை நன்றி", "ta"],
  ["a pair of earrings", "en", "ஒரு ஜோடி கம்மல்", "ta"],
  ["सव्वाशे रुपये", "mr", "125 rupees", "en"],
  ["500 for 2 metres", "en", "⟦N2⟧ मीटर ⟦N1⟧ में", "hi"],
  // The owner to a customer
  ["this saree is eighteen thousand five hundred rupees", "en", "यह साड़ी ⟦N1⟧ की है", "hi"],
  ["the silk is 500 rupees and the cotton is 300 rupees", "en", "பட்டு ⟦N1⟧, காட்டன் ⟦N2⟧", "ta"],
  ["both sarees are ready", "en", "दोनों साड़ियाँ तैयार हैं", "hi"],
  ["give me two minutes", "en", "मुझे ⟦N1⟧ मिनट दीजिए", "hi"],
  ["one moment please, I will show you another one", "en", "ஒரு நிமிடம், இன்னொன்று காட்டுகிறேன்", "ta"],
  ["we have thousands of designs", "en", "ನಮ್ಮಲ್ಲಿ ಸಾವಿರಾರು ಡಿಸೈನ್‌ಗಳಿವೆ", "kn"],
  ["we have thousands of designs", "en", "हमारे पास बहुत सारे डिज़ाइन हैं", "hi"],
  ["half now and half on delivery", "en", "आधा अभी और आधा डिलीवरी पर", "hi"],
  ["half of 2,000 rupees now", "en", "⟦N1⟧ का आधा अभी", "hi"],
  ["500 rupees discount on this saree", "en", "ಈ ಸೀರೆಗೆ ⟦N1⟧ ರಿಯಾಯಿತಿ", "kn"],
  ["ten percent off", "en", "⟦N1⟧ శాతం తగ్గింపు", "te"],
  ["పదిహేను వేలకు కుదరదు, పదిహేడు వేలు ఫైనల్", "te", "⟦N1⟧ में नहीं होगा, ⟦N2⟧ फ़ाइनल है", "hi"],
  ["రెండు రోజుల్లో పంపిస్తాను", "te", "⟦N1⟧ দিনের মধ্যে পাঠিয়ে দেব", "bn"],
  ["two k for this one", "en", "इसके लिए ⟦N1⟧", "hi"],
  ["five six hundred rupees", "en", "500 થી 600 રૂપિયા", "gu"],
  ["open from ten to eight", "en", "ਦੁਕਾਨ ⟦N1⟧ ਤੋਂ ⟦N2⟧ ਤੱਕ ਖੁੱਲ੍ਹੀ ਹੈ", "pa"],
  ["it is new, this colour looks good on you", "en", "આ નવું છે, આ રંગ તમને સારો લાગે છે", "gu"],
  ["feel the cotton, it is very soft", "en", "ಹತ್ತಿ ಮುಟ್ಟಿ ನೋಡಿ, ತುಂಬಾ ಮೃದುವಾಗಿದೆ", "kn"],
  ["it was good, it will be ready", "en", "നന്നായിരുന്നു, അത് തയ്യാറായിരിക്കും", "ml"],
  ["the shop is near the temple", "en", "ಅಂಗಡಿ ದೇವಸ್ಥಾನದ ಹತ್ತಿರ ಇದೆ", "kn"],
  ["this is for your daughter", "en", "हे तुमच्या मुलीसाठी आहे", "mr"],
  // A customer to the owner
  ["पंद्रह हज़ार में दे दीजिए", "hi", "please give it for ⟦N1⟧", "en"],
  ["दो साड़ियाँ दिखा दो", "hi", "show me ⟦N1⟧ sarees", "en"],
  ["साडे पाच हजार रुपये जास्त आहेत", "mr", "5,500 rupees is too much", "en"],
  ["साडे पाच वाजता येऊ का?", "mr", "shall I come at half past five?", "en"],
  ["साडे पाच वाजता येऊ का?", "mr", "shall I come at 5:30?", "en"],
  ["अडीच हजारात द्याल का?", "mr", "will you give it for two thousand five hundred?", "en"],
  ["शंभर टक्के सिल्क आहे का?", "mr", "is it pure silk?", "en"],
  ["दोन ते तीन हजार", "mr", "2,000 to 3,000", "en"],
  ["দেড় হাজার টাকায় দেবেন?", "bn", "1,500 రూపాయలకు ఇస్తారా?", "te"],
  ["সাড়ে তিনশো টাকা", "bn", "three hundred and fifty rupees", "en"],
  ["સાડા ત્રણ હજાર વધારે છે", "gu", "3,500 is too much", "en"],
  ["ਢਾਈ ਹਜ਼ਾਰ ਰੁਪਏ ਠੀਕ ਹੈ", "pa", "2,500 rupees is fine", "en"],
  ["ପାଞ୍ଚଶହ ଟଙ୍କା କମ କରନ୍ତୁ", "od", "please reduce it by 500 rupees", "en"],
  ["பதினஞ்சாயிரம் ரொம்ப அதிகம்", "ta", "fifteen thousand is too much", "en"],
  ["ஆயிரத்து ஐநூற்று ஐம்பது ரூபாய்", "ta", "1,550 rupees", "en"],
  ["எழுநூத்தி அம்பது ரூபாய்", "ta", "750 rupees", "en"],
  ["இருநூத்தம்பது ரூபாய்", "ta", "250 rupees", "en"],
  ["முந்நூத்தம்பது ரூபாய்", "ta", "350 rupees", "en"],
  ["நானூத்தம்பது ரூபாய்", "ta", "450 rupees", "en"],
  ["ஐநூத்தம்பது ரூபாய்", "ta", "550 rupees", "en"],
  ["அறுநூத்தம்பது ரூபாய்", "ta", "650 rupees", "en"],
  ["எழுநூத்தம்பது ரூபாய்", "ta", "750 rupees", "en"],
  ["எண்ணூத்தம்பது ரூபாய்", "ta", "850 rupees", "en"],
  ["தொள்ளாயிரத்தம்பது ரூபாய்", "ta", "950 rupees", "en"],
  ["நூத்தம்பது ரூபாய்", "ta", "150 rupees", "en"],
  ["முந்நூற்றைம்பது ரூபாய்", "ta", "350 rupees", "en"],
  ["பன்னீராயிரம் ரூபாய்", "ta", "12,000 rupees", "en"],
  ["പന്തീരായിരം രൂപ", "ml", "12,000 rupees", "en"],
  ["फक्त हजार रुपये", "mr", "only 1,000 rupees", "en"],
  ["ಸಾವಿರದ ಐನೂರು ರೂಪಾಯಿಗೆ ಕೊಡ್ತೀರಾ?", "kn", "₹1,500 కి ఇస్తారా?", "te"],
  ["ಐದಾರು ಸಾವಿರ ಆಗುತ್ತಾ?", "kn", "will it be five to six thousand?", "en"],
  ["പതിനയ്യായിരം രൂപ കൂടുതലാണ്", "ml", "15,000 rupees is too much", "en"],
  ["രണ്ട് സാരി വേണം", "ml", "I want two sarees", "en"],
  ["साडी पाचशे, ब्लाउज नऊशे?", "mr", "saree 500, blouse 900?", "en"],
];

test("a wrong or added amount is never spoken", () => {
  for (const c of WRONG) assert.equal(passes(c), false, `${c[0]} -> ${c[2]}`);
});

test("ordinary, correct translations pass", () => {
  const blocked = RIGHT.filter((c) => !passes(c)).map((c) => `${c[0]} -> ${c[2]}`);
  assert.deepEqual(blocked, []);
});

test("the 60 reference pairs pass", () => {
  const rows = parseCsv(readFileSync(new URL("../test-set/telugu-hindi-60.csv", import.meta.url), "utf8"));
  assert.equal(rows.length, 60);
  const blocked: string[] = [];
  for (const row of rows) {
    const [, , , lang, line, reference] = Object.values(row);
    const src = lang as Lang, dst: Lang = src === "te" ? "hi" : "te";
    const ids = lockNumbers(line, src).numbers.map((x) => `⟦${x.id}⟧`);
    // The reference with its numbers as placeholders, as the translator returns them.
    const target = lockNumbers(reference, dst).masked.replace(/⟦N\d+⟧/g, () => ids.shift() ?? "⟦N0⟧");
    if (!passes([line, src, target, dst])) blocked.push(`${line} -> ${target}`);
  }
  assert.deepEqual(blocked, []);
});

test("amounts next to each other, 'k' and 'सो' are read as said", () => {
  const values = (s: string, lang: Lang) => lockNumbers(s, lang).numbers.map((x) => x.value);
  const cases: Array<[string, Lang, number[]]> = [
    ["two k", "en", [2000]],
    ["15k", "en", [15000]],
    ["पंद्रह सो रुपए", "hi", [1500]],
    ["दो सो रुपये", "hi", [200]],
    ["मुझे दो सो मैं जाऊँ", "hi", []],
    ["पाँच सौ छह सौ रुपये", "hi", [500, 600]],
    ["पंद्रह हज़ार सोलह हज़ार", "hi", [15000, 16000]],
    ["a couple of thousand rupees", "en", [2000]],
    ["a few thousand rupees", "en", []],
    ["one million rupees", "en", [1000000]],
    ["two hundred fifty thousand", "en", [250000]],
  ];
  for (const [s, lang, expected] of cases) assert.deepEqual(values(s, lang), expected, s);
  assert.equal(lockNumbers("a few thousand rupees", "en").unsure, true);
  assert.equal(hasUnlockedNumberWord("मूणा हजार रुपये", "mr"), true);
});

test("a half saree is a garment, and half past five is a time", () => {
  assert.deepEqual(lockNumbers("half saree set for the wedding", "en").numbers, []);
  assert.deepEqual(lockNumbers("half metre", "en").numbers.map((x) => x.value), [0.5]);
  const said = (line: string, src: Lang, translation: string) => restoreNumbers(translation, lockNumbers(line, src).numbers);
  assert.equal(said("ఐదున్నరకి రండి", "te", "⟦N1⟧ बजे आइए"), "5:30 बजे आइए");
  assert.equal(said("साढ़े पाँच बजे आइए", "hi", "come at ⟦N1⟧."), "come at 5:30.");
  assert.equal(said("साढ़े पाँच मीटर", "hi", "⟦N1⟧ metres"), "5.5 metres");
  assert.equal(said("साढ़े पाँच घंटे", "hi", "⟦N1⟧ hours"), "5.5 hours");
});

// Said the short way, with an apostrophe, as Gemini writes it: the line was held back (27 Dec 2026).
test("Bengali দু'হাজার is two thousand", () => {
  const heard = "The price is Rs 2,800, but for you I can do 2,500.";
  assert.ok(sameNumbers(heard, "দাম দু'হাজার আটশো টাকা, আপনার জন্য দু’হাজার পাঁচশো", "en", "bn"));
  assert.ok(!sameNumbers(heard, "দাম দু'হাজার আটশো টাকা, আপনার জন্য দু’হাজার ছয়শো", "en", "bn"));
});

test("a preserved marker cannot gain a new quantity or lose its percent unit", () => {
  const { numbers, masked } = lockNumbers("5% discount", "en");
  const accepts = (output: string) => checkNumbers(output, numbers, masked, "en", "hi");
  assert.ok(accepts("⟦N1⟧ प्रतिशत छूट"));
  assert.ok(accepts("⟦N1⟧% छूट"));
  assert.equal(accepts("⟦N1⟧ रुपये की छूट"), false);
  assert.equal(accepts("⟦N1⟧% छूट ३ दिन"), false);
});
