import { cutPrice, isOpen, join } from "../src/line.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Lang } from "../src/languages.ts";
import { countsThings, spokenNumbers, checkNumbers, lockNumbers, checkPlaceholders, hasUnlockedNumberWord, restoreNumbers } from "../src/numbers.ts";

const values = (s: string) => lockNumbers(s).numbers.map((n) => n.value);

test("Hindi prices, scales and fractions", () => {
  assert.deepEqual(values("इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।"), [18500]);
  assert.deepEqual(values("पंद्रह हज़ार में तो नहीं हो पाएगा, सत्रह हज़ार आख़िरी है।"), [15000, 17000]);
  assert.deepEqual(values("साढ़े चार हज़ार"), [4500]);
  assert.deepEqual(values("सवा दो सौ"), [225]);
  assert.deepEqual(values("पौने दो लाख"), [175000]);
  assert.deepEqual(values("डेढ़ सौ"), [150]);
  assert.deepEqual(values("ढाई हजार"), [2500]);
  assert.deepEqual(values("पांच दशमलव पांच मीटर"), [5.5]);
});

test("Telugu with fused endings, halves and ordinals", () => {
  assert.deepEqual(values("పదిహేను వేలకి ఇస్తారా?"), [15000]);
  assert.deepEqual(values("పద్దెనిమిది వేల ఐదు వందల రూపాయలు"), [18500]);
  assert.deepEqual(values("ఐదున్నర మీటర్లు"), [5.5]);
  assert.deepEqual(values("పెళ్లి వచ్చే నెల పదో తారీఖు"), [10]);
  assert.deepEqual(values("ఇరవైఐదు వేలు"), [25000]);
  assert.deepEqual(values("నాలుగు నుంచి ఐదు రోజుల్లో"), [4, 5]);
});

test("English and digits in code-mixed speech", () => {
  assert.deepEqual(values("it is fifteen thousand only"), [15000]);
  assert.deepEqual(values("twenty-five hundred"), [2500]);
  assert.deepEqual(values("five point five meters"), [5.5]);
  assert.deepEqual(values("నా సైజు 38"), [38]);
  assert.deepEqual(values("₹18,500 ఇస్తాను"), [18500]);
  assert.deepEqual(values("Rs. 2,50,000"), [250000]);
  assert.deepEqual(values("५००० रुपये"), [5000]);
});

test("words that only look like numbers stay as words", () => {
  assert.deepEqual(values("थोड़ा और दिखा दो"), []); // दो = give
  assert.deepEqual(values("एक मिनट, मैं स्टॉक चेक करके बताती हूँ।"), []);
  assert.deepEqual(values("ఒక్క నిమిషం ఆగండి"), []);
  assert.deepEqual(values("సరే, ఈ రెండూ ఫైనల్ చేయండి."), []); // both
  assert.deepEqual(values("ఒకటే రంగు కాదు"), []); // the same colour
  assert.deepEqual(values("దాన్ని ఆరబెట్టండి"), []);
  assert.deepEqual(values("show this one"), []);
});

test("small numbers lock next to a unit, a range or alone when unambiguous", () => {
  assert.deepEqual(values("रानी पिंक में सिर्फ़ एक पीस बचा है।"), [1]);
  assert.deepEqual(values("हैदराबाद में चार से पाँच दिन में"), [4, 5]);
  assert.deepEqual(values("तीन लेंगी तो हर साड़ी पर पाँच प्रतिशत छूट"), [3, 5]);
  assert.deepEqual(values("మూడు తీసుకుంటే ఏమైనా డిస్కౌంట్ ఉందా?"), [3]);
});

test("placeholder check and restore", () => {
  const { masked, numbers } = lockNumbers("पंद्रह हज़ार में तो नहीं, सत्रह हज़ार आख़िरी है।");
  assert.equal(masked, "⟦N1⟧ में तो नहीं, ⟦N2⟧ आख़िरी है।");
  assert.equal(checkPlaceholders("⟦N1⟧కి కుదరదు, ⟦N2⟧ చివరి ధర.", numbers).ok, true);
  assert.deepEqual(checkPlaceholders("⟦N1⟧కి కుదరదు, ⟦N1⟧ చివరి.", numbers), { ok: false, missing: ["N2"], duplicated: ["N1"], unknown: [] });
  assert.deepEqual(checkPlaceholders("⟦ N1 ⟧ ⟦N2⟧ ⟦N3⟧", numbers).unknown, ["N3"]);
  assert.equal(restoreNumbers("⟦N1⟧కి కుదరదు, ⟦N2⟧ చివరి ధర.", numbers), "15,000కి కుదరదు, 17,000 చివరి ధర.");
  assert.equal(restoreNumbers("x ⟦N1⟧", lockNumbers("Rs 125000").numbers), "x ₹1,25,000");
});

test("spoken currency words set currency flag and avoid double currency", () => {
  const hi1 = lockNumbers("इसकी कीमत अठारह हज़ार पाँच सौ रुपये है।");
  assert.equal(hi1.masked, "इसकी कीमत ⟦N1⟧ है।");
  assert.equal(hi1.numbers[0].value, 18500);
  assert.equal(hi1.numbers[0].currency, true);
  assert.equal(restoreNumbers("దీని ధర ⟦N1⟧.", hi1.numbers), "దీని ధర ₹18,500.");

  const hi2 = lockNumbers("पांच सौ रुपए");
  assert.equal(hi2.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", hi2.numbers), "₹500");

  const hi3 = lockNumbers("पांच सौ रूपये");
  assert.equal(hi3.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", hi3.numbers), "₹500");

  const te = lockNumbers("పద్దెనిమిది వేల ఐదు వందల రూపాయలు");
  assert.equal(te.masked, "⟦N1⟧");
  assert.equal(te.numbers[0].value, 18500);
  assert.equal(te.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", te.numbers), "₹18,500");

  const en = lockNumbers("five hundred rupees only");
  assert.equal(en.masked, "⟦N1⟧ only");
  assert.equal(en.numbers[0].value, 500);
  assert.equal(en.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", en.numbers), "₹500");

  const devanagari = lockNumbers("५००० रुपये");
  assert.equal(devanagari.numbers[0].currency, true);
  assert.equal(restoreNumbers("⟦N1⟧", devanagari.numbers), "₹5,000");

  // Lone currency word without a number is untouched
  assert.deepEqual(lockNumbers("रुपये में बताइए").numbers, []);
});

test("Telugu fused suffix and ordinal metadata", () => {
  const bargain = lockNumbers("పదిహేను వేలకి ఇస్తారా?");
  assert.equal(bargain.numbers[0].value, 15000);
  assert.equal(bargain.numbers[0].suffix, "కి");
  assert.equal(bargain.numbers[0].ordinal, undefined);
  assert.equal(restoreNumbers("⟦N1⟧ में देंगी?", bargain.numbers), "15,000 में देंगी?");

  const date = lockNumbers("పెళ్లి వచ్చే నెల పదో తారీఖు");
  assert.equal(date.numbers[0].value, 10);
  assert.equal(date.numbers[0].ordinal, true);
  assert.equal(date.numbers[0].suffix, "ో");

  const plain = lockNumbers("ఇరవైఐదు వేలు");
  assert.equal(plain.numbers[0].suffix, undefined);
  assert.equal(plain.numbers[0].ordinal, undefined);

  // Telugu gram unit still locks small number after deduplicating గ్రాము
  assert.deepEqual(values("ఒక గ్రాము జరీ"), [1]);
});


test("numbers that don't form one amount are never added together", () => {
  assert.deepEqual(values("twelve fifty"), [1250]);
  assert.deepEqual(values("one fifty rupees"), [150]);
  assert.deepEqual(values("two twenty five"), [225]);
  assert.deepEqual(values("twenty five"), [25]);
  assert.deepEqual(values("eighteen thousand five hundred"), [18500]);
  assert.deepEqual(values("eighteen five hundred"), [18, 500]);
  assert.deepEqual(values("2 3 days"), [2, 3]);
  assert.deepEqual(values("चार पाँच दिन"), [4, 5]);
  assert.deepEqual(values("2 thousand 500"), [2500]);
  assert.deepEqual(values("5 point 5 meters"), [5.5]);
});

test("English 'and a half' is part of the number, and a plain 'and' is not", () => {
  assert.deepEqual(values("five and a half metres"), [5.5]);
  assert.deepEqual(values("5 and a half metres"), [5.5]);
  assert.deepEqual(values("one and a half lakh rupees"), [150000]);
  assert.deepEqual(values("two thousand and five"), [2005]);
  assert.equal(lockNumbers("five and six metres", "en").masked, "⟦N1⟧ and ⟦N2⟧ metres");
});

test("digits lock in every customer language's script", () => {
  for (const s of ["१८,५००", "১৮,৫০০", "੧੮,੫੦੦", "૧૮,૫૦૦", "୧୮,୫୦୦", "௧௮,௫௦௦", "౧౮,౫౦౦", "೧೮,೫೦೦", "൧൮,൫൦൦"]) {
    assert.deepEqual(values(`₹${s}`), [18500], s);
  }
});

test("languages without number words lock digits only, and flag amounts in words", () => {
  const locked = (s: string, lang: Lang) => {
    const { masked, numbers } = lockNumbers(s, lang);
    return { values: numbers.map((n) => n.value), flag: hasUnlockedNumberWord(masked, lang) };
  };
  // Must not become "पंधरा" + 1,000.
  assert.deepEqual(locked("पंधरा हजार रुपये", "mr"), { values: [], flag: true });
  assert.deepEqual(locked("₹15,000 ला द्याल का?", "mr"), { values: [15000], flag: false });
  assert.deepEqual(locked("15 ஆயிரம் சரியா?", "ta"), { values: [15], flag: false });
  assert.deepEqual(locked("பதினைந்தாயிரம் சரியா?", "ta"), { values: [], flag: true });
  assert.deepEqual(locked("ಹದಿನೈದು ಸಾವಿರ", "kn"), { values: [], flag: true });
  assert.deepEqual(locked("പതിനയ്യായിരം രൂപ", "ml"), { values: [], flag: true });
  assert.deepEqual(locked("നല്ലതായിരുന്നു", "ml"), { values: [], flag: false }); // "it was good"
  assert.deepEqual(locked("પંદર હજાર", "gu"), { values: [], flag: true });
  assert.deepEqual(locked("ਪੰਦਰਾਂ ਹਜ਼ਾਰ", "pa"), { values: [], flag: true });
  assert.deepEqual(locked("পনেরো হাজার", "bn"), { values: [], flag: true });
  assert.deepEqual(locked("ପନ୍ଦର ହଜାର", "od"), { values: [], flag: true });
  assert.deepEqual(locked("अठारह हज़ार पाँच सौ", "hi"), { values: [18500], flag: false });
});

test("ranges, phone numbers and years are not turned into one wrong amount", () => {
  const spoken = (s: string, lang: Lang) => {
    const { masked, numbers, unsure } = lockNumbers(s, lang);
    return [restoreNumbers(masked, numbers), !!unsure];
  };
  // 500 to 600, not 5 and 600: left in words for the translator, and flagged
  for (const [s, lang] of [["पाँच छह सौ रुपये", "hi"], ["पाँच से छह सौ", "hi"], ["दो तीन सौ", "hi"], ["5-6 हज़ार", "hi"], ["five six hundred", "en"], ["ఐదు ఆరు వందలు", "te"]] as const) {
    assert.deepEqual(spoken(s, lang), [s, true], s);
  }
  assert.deepEqual(spoken("ten twenty pieces", "en"), ["10, 20 pieces", true]);
  assert.deepEqual(spoken("चार-पाँच दिन", "hi"), ["4-5 दिन", false]);
  assert.deepEqual(spoken("ten fifty", "en"), ["1,050", false]);
  assert.deepEqual(spoken("call 9876543210", "en"), ["call 9876543210", false]);
  assert.deepEqual(spoken("call 09876 543210", "en"), ["call 09876, 543210", false]);
  assert.deepEqual(spoken("in 2025", "en"), ["in 2025", false]);
  assert.deepEqual(spoken("2025 rupees", "en"), ["₹2,025", false]);
  assert.deepEqual(spoken("सत्ताइसवां हज़ार", "hi")[1], true); // "<unknown word> thousand"
});

test("Telugu and Hindi amounts written as one word, and quarters", () => {
  const cases: Array<[string, number]> = [
    ["పదిహేనొందలు", 1500], ["ఐదొందలకి", 500], ["పదివేలు", 10000], ["రెండువందల", 200], ["నూట యాభై", 150], ["నూటయాభై", 150],
    ["లక్షన్నర", 150000], ["पांचसौ", 500], ["सवा सौ", 125], ["सवा लाख", 125000], ["पौने दो सौ", 175], ["चौदा हज़ार", 14000],
    ["15k", 15000], ["1.1 lakh", 110000],
  ];
  for (const [s, value] of cases) assert.deepEqual(values(s), [value], s);
  assert.deepEqual(values("that is a good point"), []);
});

test("common amounts in the other languages are flagged", () => {
  const amounts: Array<[Lang, string]> = [
    ["mr", "पंधराशे"], ["mr", "पाचशे"], ["mr", "पन्नास रुपये"], ["bn", "পাঁচশো"], ["bn", "পনেরোশো"], ["gu", "પાંચસો"], ["gu", "પંદરસો"],
    ["ml", "അഞ്ഞൂറ്"], ["ml", "അമ്പത്"], ["ta", "தொண்ணூறு"], ["ta", "ஐநூறு"], ["kn", "ಐವತ್ತು"], ["kn", "ಐನೂರು"], ["pa", "ਪੰਜ ਸੌ"], ["od", "ପାଞ୍ଚଶହ"],
  ];
  for (const [lang, s] of amounts) assert.equal(hasUnlockedNumberWord(lockNumbers(s, lang).masked, lang), true, s);
  const others: Array<[Lang, string]> = [["bn", "এটা ভালো নয়"], ["kn", "ಲಕ್ಷಣವಾಗಿದೆ"], ["ta", "ஒரு நிமிடம்"], ["mr", "एक मिनिट"], ["gu", "આ નવું છે"]];
  for (const [lang, s] of others) assert.equal(hasUnlockedNumberWord(s, lang), false, s);
});

test("a translation may be spoken only with the numbers that were said", () => {
  const cases: Array<[said: string, src: Lang, translation: string, dst: Lang, ok: boolean]> = [
    ["500 rupees", "en", "कीमत पाँच हज़ार", "hi", false],
    ["700 rupees", "en", "ठीक है", "hi", false],
    ["100 rupees", "en", "900 नहीं, ⟦N1⟧", "hi", false],
    ["show this one", "en", "यह एक दिखा दो", "hi", true],
    ["please show", "en", "दिखा दो जी", "hi", true],
    ["one minute", "en", "ஒரு நிமிடம்", "ta", true],
    ["the saree", "en", "ஒரு புடவை", "ta", true],
    ["the price is ₹500", "en", "விலை ஐந்நூறு ரூபாய்", "ta", false],
    ["okay", "en", "ஐம்பது ரூபாய்", "ta", false],
    ["okay", "en", "അമ്പത് രൂപ", "ml", false],
    ["okay", "en", "পাঁচশো টাকা", "bn", false],
    ["okay", "en", "এটা ভালো নয়", "bn", true],
    ["okay", "en", "૫૦૦", "gu", false],
    ["पाचशे रुपये", "mr", "500 rupees", "en", true],
    ["पाचशे रुपये", "mr", "five hundred rupees", "en", true],
    ["पाचशे रुपये", "mr", "5,000 rupees", "en", false],
    ["पाचशे रुपये", "mr", "ok rupees", "en", false],
    ["पंधरा हजार", "mr", "fifteen thousand", "en", true],
    ["पंधरा हजार पाचशे", "mr", "15,500", "en", true],
    ["दोन तीन हजार", "mr", "2,000 to 3,000", "en", true],
    ["दोन तीन हजार", "mr", "two to three thousand", "en", true],
    ["फक्त हजार रुपये", "mr", "only 1,000 rupees", "en", true],
    ["15 ஆயிரம்", "ta", "⟦N1⟧ thousand", "en", true],
    ["15 ஆயிரம்", "ta", "₹⟦N1⟧", "en", false],
    ["பதினைந்தாயிரம்", "ta", "15,000", "te", true],
    ["பதினைந்தாயிரம்", "ta", "fifteen thousand", "en", true],
    ["five six hundred rupees", "en", "पाँच सौ से छह सौ रुपये", "hi", true],
    ["five six hundred rupees", "en", "500-600", "hi", true],
    ["five six hundred rupees", "en", "ஐந்நூறு அறுநூறு", "ta", true],
    ["five six hundred rupees", "en", "5,600 रुपये", "hi", false],
    ["500 now 500 later", "en", "⟦N1⟧ अभी ⟦N1⟧ बाद", "hi", true],
    ["500 only", "en", "⟦N1⟧ सिर्फ ⟦N1⟧", "hi", false],
    ["मूक दोन साड्या", "mr", "two sarees", "en", true],
    ["రెండు చీరలు", "te", "two sarees", "en", false],
    ["ಈ ಸೀರೆ ಲಕ್ಷಣವಾಗಿದೆ", "kn", "This saree is beautiful", "en", true],
    ["దీనిలో సగం", "te", "half of it", "en", true],
    ["three pieces", "en", "⟦N1⟧ ਪੀਸ", "pa", true],
  ];
  for (const [said, src, translation, dst, ok] of cases) {
    const { masked, numbers } = lockNumbers(said, src);
    assert.equal(checkNumbers(translation, numbers, masked, src, dst), ok, `${said} -> ${translation}`);
  }
});

test("prices said in English words, in any letters, and the ones that stay unclear", () => {
  const cases: Array<[line: string, lang: "en" | "te" | "hi", values: number[], options?: number[]]> = [
    ["दूसरी दुकान पर ट्वेंटी टू थाउजेंड की है", "hi", [22000]],
    ["ट्वेल्व फिफ्टी में दीजिए", "hi", [1250]],
    ["ట్వంటీ టూ ఫైవ్ అవుతుంది", "te", [22, 5], [22500]],
    ["దీని చివరి ధర ఫోర్ ఫైవ్", "te", [4, 5], [4500]],
    ["four five days", "en", [4, 5]],
    ["నాలుగు ఐదు చూపించండి", "te", [4, 5]],
    ["మొత్తం వెయ్యి రెండు వందల యాభై", "te", [1250]],
    ["ఇరవై ఐదున పంపిస్తాను", "te", [25]],
    ["వందన గారు నమస్కారం", "te", []],
  ];
  for (const [line, lang, values, options] of cases) {
    const { numbers, doubts } = lockNumbers(line, lang);
    assert.deepEqual([numbers.map((n) => n.value), doubts?.[0]?.options], [values, options], line);
  }
});

test("a price the speech service wrote down wrongly is not spoken", () => {
  const held: Array<[string, Lang]> = [
    ["4-5 में पक्का कर दीजिए।", "hi"],
    ["Give it for 4-5.", "en"],
    ["దీని చివరి ధర 45.", "te"],
    ["The last price is 45.", "en"],
    ["क्या आप इसे 2000? ₹800 में देंगे?", "hi"],
    ["क्या आप इसे 185 में देंगे?", "hi"],
    ["मेरा budget 125 है।", "hi"],
    ["68 में दे दीजिए।", "hi"],
    ["दूसरी दुकान पर 22-5 की price है।", "hi"],
  ];
  for (const [line, lang] of held) assert.ok(lockNumbers(line, lang).doubts?.length, line);
  const spokenLines: Array<[string, Lang]> = [
    ["4-5 दिन लगेंगे।", "hi"],
    ["The price of these 25 pieces is fine.", "en"],
    ["Price is the same for size 38.", "en"],
    ["दाम पर 10% कम है।", "hi"],
    ["The price is ₹45.", "en"],
    ["The price is 450.", "en"],
    ["मेरा budget 650 तक है।", "hi"],
    ["मैं 950 से ज़्यादा नहीं दे सकती।", "hi"],
    ["मुझे 25 पीस चाहिए, दाम बताइए।", "hi"],
    ["क्या आप इसे ₹2,800 में देंगे?", "hi"],
    ["500-600 वाली दिखाइए, दाम बताइए।", "hi"],
  ];
  for (const [line, lang] of spokenLines) assert.equal(lockNumbers(line, lang).doubts, undefined, line);
});

test("a price the speech service wrote down wrongly is not spoken", () => {
  const held: Array<[string, Lang]> = [
    ["4-5 में पक्का कर दीजिए।", "hi"],
    ["Give it for 4-5.", "en"],
    ["దీని చివరి ధర 45.", "te"],
    ["The last price is 45.", "en"],
    ["क्या आप इसे 2000? ₹800 में देंगे?", "hi"],
    ["क्या आप इसे 185 में देंगे?", "hi"],
    ["मेरा budget 125 है।", "hi"],
    ["68 में दे दीजिए।", "hi"],
    ["दूसरी दुकान पर 22-5 की price है।", "hi"],
  ];
  for (const [line, lang] of held) assert.ok(lockNumbers(line, lang).doubts?.length, line);
  const spokenLines: Array<[string, Lang]> = [
    ["4-5 दिन लगेंगे।", "hi"],
    ["The price of these 25 pieces is fine.", "en"],
    ["Price is the same for size 38.", "en"],
    ["दाम पर 10% कम है।", "hi"],
    ["The price is ₹45.", "en"],
    ["The price is 450.", "en"],
    ["मेरा budget 650 तक है।", "hi"],
    ["मैं 950 से ज़्यादा नहीं दे सकती।", "hi"],
    ["मुझे 25 पीस चाहिए, दाम बताइए।", "hi"],
    ["क्या आप इसे ₹2,800 में देंगे?", "hi"],
    ["500-600 वाली दिखाइए, दाम बताइए।", "hi"],
  ];
  for (const [line, lang] of spokenLines) assert.equal(lockNumbers(line, lang).doubts, undefined, line);
});

test("a price cut by a pause that was taken for a question", () => {
  assert.equal(isOpen("क्या आप इसे 2000?", "hi"), true);
  assert.equal(join("It's 2000.", "800 rupees.", "en"), "It's ₹2,800.");
  assert.equal(isOpen("क्या आप इसे देंगे?", "hi"), false);
  assert.equal(isOpen("Is it 2500?", "en"), false);
  assert.equal(join("क्या आप इसे 2000?", "₹800 में देंगे?", "hi"), "क्या आप इसे ₹2,800 में देंगे?");
  assert.equal(join("Is it 2000?", "800 is too little.", "en"), "Is it 2000? 800 is too little.");
});

test("thousand as the speech service spells it in Telugu", () => {
  assert.deepEqual(values("సెవెన్ థౌసండ్ ఫైవ్ హండ్రెడ్"), [7500]);
});

test("a translated discount stays attached to the same locked amount", () => {
  const { numbers, masked } = lockNumbers("5% off 500 rupees", "en");
  assert.equal(checkNumbers("⟦N1⟧ पर ⟦N2⟧% छूट", numbers, masked, "en", "hi"), false);
  assert.equal(checkNumbers("⟦N2⟧ पर ⟦N1⟧% छूट", numbers, masked, "en", "hi"), true);
});

test("numbers as they stand, for telling a price that a pause cut in two", () => {
  assert.deepEqual(spokenNumbers("விலை பதினைந்து", "ta").map((n) => [n.value, n.word]), [[15, true]]);
  assert.deepEqual(spokenNumbers("size 38", "en").map((n) => n.sized), [true]);
  assert.equal(countsThings(" pieces, please"), true);
  assert.equal(countsThings(" rupees"), false);
  assert.equal(cutPrice("The price is eighteen.", "five hundred rupees", "en"), true);
});

test("prices said the way people say them", () => {
  assert.deepEqual(values("ఐదు వందలకి రెండు ఇస్తాను"), [500, 2], "two for 500, not 502");
  assert.deepEqual(values("two thousand two fifty"), [2250]);
  assert.deepEqual(values("one point five lakh"), [150000]);
  assert.deepEqual(values("twenty fifth December"), [25]);
  assert.deepEqual(lockNumbers("I will call at ten thirty", "en").numbers.map((n) => n.plain ?? n.value), ["10:30"], "not 1,030");
});

test("the price of something else isn't the rest of the price before it", () => {
  assert.deepEqual(lockNumbers(join("The saree is 2,000", "800 for the blouse.", "en"), "en").numbers.map((n) => n.value), [2000, 800]);
  assert.deepEqual(lockNumbers(join("It is two thousand", "800 rupees off today.", "en"), "en").numbers.map((n) => n.value), [2000, 800]);
  assert.deepEqual(lockNumbers(join("It is two thousand", "eight hundred rupees.", "en"), "en").numbers.map((n) => n.value), [2800]);
  assert.deepEqual(lockNumbers(join("మీకోసం మూడు వేల", "ఐదు వందల రూపాయలకి ఇస్తాను.", "te"), "te").numbers.map((n) => n.value), [3500]);
});
