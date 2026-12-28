// Languages the interpreter supports: codes, voices, fixed lines and "say again" phrases.
// The owner (protocol role "stylist") speaks one of OWNER_LANGS; the customer (role "shopper")
// speaks one of CUSTOMER_LANGS. Customer languages are the ones Sarvam both hears and speaks.
//
// The fixed lines below were written by Claude and need a native speaker's check before real calls.

export const LANGS = ["en", "te", "hi", "ta", "kn", "ml", "mr", "bn", "gu", "pa", "od"] as const;
export type Lang = (typeof LANGS)[number];

export const OWNER_LANGS = ["en", "te"] as const satisfies readonly Lang[];
export type OwnerLang = (typeof OWNER_LANGS)[number];

export const CUSTOMER_LANGS = ["hi", "ta", "kn", "ml", "mr", "bn", "gu", "pa", "od"] as const satisfies readonly Lang[];
export type CustomerLang = (typeof CUSTOMER_LANGS)[number];

export const LANG_NAME: Record<Lang, string> = {
  en: "English",
  te: "Telugu",
  hi: "Hindi",
  ta: "Tamil",
  kn: "Kannada",
  ml: "Malayalam",
  mr: "Marathi",
  bn: "Bengali",
  gu: "Gujarati",
  pa: "Punjabi",
  od: "Odia",
};

/** Each language's name in its own script, for the language picker. */
export const NATIVE_NAME: Record<Lang, string> = {
  en: "English",
  te: "తెలుగు",
  hi: "हिन्दी",
  ta: "தமிழ்",
  kn: "ಕನ್ನಡ",
  ml: "മലയാളം",
  mr: "मराठी",
  bn: "বাংলা",
  gu: "ગુજરાતી",
  pa: "ਪੰਜਾਬੀ",
  od: "ଓଡ଼ିଆ",
};

/** Language code for Sarvam translation and text-to-speech. */
export const SARVAM_CODE: Record<Lang, string> = {
  en: "en-IN",
  te: "te-IN",
  hi: "hi-IN",
  ta: "ta-IN",
  kn: "kn-IN",
  ml: "ml-IN",
  mr: "mr-IN",
  bn: "bn-IN",
  gu: "gu-IN",
  pa: "pa-IN",
  od: "od-IN",
};

/** Realtime speech-to-text uses the same codes except Odia, which is "or-IN" there. */
export function sttCode(lang: Lang): string {
  return lang === "od" ? "or-IN" : SARVAM_CODE[lang];
}

/** The language of a code the speech recogniser reports, when it is one we translate. */
export function langOfCode(code: string): Lang | undefined {
  return (Object.keys(SARVAM_CODE) as Lang[]).find((lang) => sttCode(lang) === code || SARVAM_CODE[lang] === code);
}

/** Polite way to address the listener, given to the translator. */
export const RESPECT_FORMS: Record<Lang, string> = {
  en: "polite, plain English",
  te: "మీరు/అండీ",
  hi: "आप/जी",
  ta: "நீங்கள்/-ங்க",
  kn: "ನೀವು/-ರಿ",
  ml: "നിങ്ങൾ",
  mr: "तुम्ही/आपण",
  bn: "আপনি",
  gu: "તમે",
  pa: "ਤੁਸੀਂ/ਜੀ",
  od: "ଆପଣ",
};

/** The polite "you" alone. Given "जी" or "అండీ" as well, a model adds them to lines that had nothing like it. */
export const POLITE_YOU = Object.fromEntries(
  Object.entries(RESPECT_FORMS).map(([lang, forms]) => [lang, forms.split("/")[0]]),
) as Record<Lang, string>;

export type VoicePair = { female: string; male: string };

/**
 * Bulbul v4 Flash speaker ids, each a voice of its own language. It rejects v2/v3 names such as "anushka"
 * with a 400. Listen to them before relying on them.
 */
export const DEFAULT_VOICES: Record<Lang, VoicePair> = {
  en: { female: "ishita_en_customer", male: "shubh_enhi_companion" },
  te: { female: "kavitha_te_conversation", male: "tarun_te_narration" },
  hi: { female: "aparna_hi_customer", male: "shubh_hi_customer" },
  ta: { female: "nila_ta_customer", male: "vijay_ta_narration" },
  kn: { female: "chaitra_kn_conversation", male: "chetan_kn_conversation" },
  ml: { female: "nimisha_ml_companion", male: "sreejith_ml_customer" },
  mr: { female: "ishita_mr_conversational", male: "nilesh_mr_conversation" },
  bn: { female: "roopa_bn_conversational", male: "arnab_bn_conversation" },
  gu: { female: "pooja_gu_conversational", male: "bhavik_gu_conversation" },
  pa: { female: "harpreet_pa_narration", male: "anand_pa_conversation" },
  od: { female: "ipsita_or_customer", male: "manas_or_customer" },
};

export type CustomerLines = {
  /** Spoken when the customer answers: who is calling, that a computer voice translates, privacy, how to repeat. */
  greeting: string;
  /** Text to paste in the chat after the call. */
  thankYou: string;
};

// English: "Hello {name}. This call is from the shop. A computer voice will tell you what we say in
// <language>. Your words are used only for translation and are not saved. To hear something again,
// say '<say it again>'."  /  "Thank you for talking to us, {name}. Message us here if you need anything."
export const CUSTOMER_LINES: Record<CustomerLang, CustomerLines> = {
  hi: {
    greeting:
      "नमस्ते {name}। यह कॉल दुकान से है। हमारी बात एक कंप्यूटर की आवाज़ आपको हिंदी में सुनाएगी। आपकी बातें सिर्फ़ अनुवाद के लिए इस्तेमाल होंगी, कहीं सेव नहीं की जाएँगी। कुछ दोबारा सुनना हो तो कहिए, 'फिर से बोलिए'।",
    thankYou: "नमस्ते {name}। हमसे बात करने के लिए धन्यवाद। कुछ भी चाहिए तो यहीं मैसेज कीजिए।",
  },
  ta: {
    greeting:
      "வணக்கம் {name}. இது கடையிலிருந்து வரும் அழைப்பு. நாங்கள் சொல்வதை ஒரு கணினிக் குரல் உங்களுக்குத் தமிழில் சொல்லும். உங்கள் பேச்சு மொழிபெயர்ப்புக்கு மட்டுமே பயன்படும், எங்கும் சேமிக்கப்படாது. மீண்டும் கேட்க வேண்டுமென்றால் 'மறுபடியும் சொல்லுங்க' என்று சொல்லுங்கள்.",
    thankYou: "வணக்கம் {name}. எங்களுடன் பேசியதற்கு நன்றி. ஏதாவது தேவைப்பட்டால் இங்கே மெசேஜ் அனுப்புங்கள்.",
  },
  kn: {
    greeting:
      "ನಮಸ್ಕಾರ {name}. ಇದು ಅಂಗಡಿಯಿಂದ ಬಂದ ಕರೆ. ನಾವು ಹೇಳುವುದನ್ನು ಕಂಪ್ಯೂಟರ್ ಧ್ವನಿ ನಿಮಗೆ ಕನ್ನಡದಲ್ಲಿ ಹೇಳುತ್ತದೆ. ನಿಮ್ಮ ಮಾತುಗಳನ್ನು ಅನುವಾದಕ್ಕೆ ಮಾತ್ರ ಬಳಸುತ್ತೇವೆ, ಎಲ್ಲೂ ಉಳಿಸುವುದಿಲ್ಲ. ಮತ್ತೆ ಕೇಳಬೇಕಾದರೆ 'ಮತ್ತೆ ಹೇಳಿ' ಎನ್ನಿ.",
    thankYou: "ನಮಸ್ಕಾರ {name}. ನಮ್ಮೊಂದಿಗೆ ಮಾತನಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು. ಏನಾದರೂ ಬೇಕಾದರೆ ಇಲ್ಲೇ ಮೆಸೇಜ್ ಮಾಡಿ.",
  },
  ml: {
    greeting:
      "നമസ്കാരം {name}. ഇത് കടയിൽ നിന്നുള്ള കോളാണ്. ഞങ്ങൾ പറയുന്നത് ഒരു കമ്പ്യൂട്ടർ ശബ്ദം നിങ്ങളോട് മലയാളത്തിൽ പറയും. നിങ്ങളുടെ വാക്കുകൾ പരിഭാഷയ്ക്ക് മാത്രമേ ഉപയോഗിക്കൂ, എവിടെയും സൂക്ഷിക്കില്ല. വീണ്ടും കേൾക്കണമെങ്കിൽ 'വീണ്ടും പറയൂ' എന്ന് പറയുക.",
    thankYou: "നമസ്കാരം {name}. ഞങ്ങളോട് സംസാരിച്ചതിന് നന്ദി. എന്തെങ്കിലും വേണമെങ്കിൽ ഇവിടെ മെസേജ് അയയ്ക്കുക.",
  },
  mr: {
    greeting:
      "नमस्कार {name}. हा कॉल दुकानातून आहे. आमचे बोलणे एक संगणकीय आवाज तुम्हाला मराठीत सांगेल. तुमचे बोलणे फक्त भाषांतरासाठी वापरले जाईल, कुठेही साठवले जाणार नाही. पुन्हा ऐकायचे असल्यास 'पुन्हा सांगा' असे म्हणा.",
    thankYou: "नमस्कार {name}. आमच्याशी बोलल्याबद्दल धन्यवाद. काही हवे असल्यास इथेच मेसेज करा.",
  },
  bn: {
    greeting:
      "নমস্কার {name}। এই কলটি দোকান থেকে। আমাদের কথা একটি কম্পিউটারের গলা আপনাকে বাংলায় শোনাবে। আপনার কথা শুধু অনুবাদের জন্য ব্যবহার হবে, কোথাও রাখা হবে না। আবার শুনতে চাইলে বলুন, 'আবার বলুন'।",
    thankYou: "নমস্কার {name}। আমাদের সঙ্গে কথা বলার জন্য ধন্যবাদ। কিছু লাগলে এখানেই মেসেজ করুন।",
  },
  gu: {
    greeting:
      "નમસ્તે {name}. આ કૉલ દુકાનમાંથી છે. અમારી વાત એક કમ્પ્યુટરનો અવાજ તમને ગુજરાતીમાં કહેશે. તમારી વાતો ફક્ત અનુવાદ માટે વપરાશે, ક્યાંય સાચવવામાં નહીં આવે. ફરી સાંભળવું હોય તો 'ફરીથી કહો' એમ કહો.",
    thankYou: "નમસ્તે {name}. અમારી સાથે વાત કરવા બદલ આભાર. કંઈ પણ જોઈએ તો અહીં જ મેસેજ કરો.",
  },
  pa: {
    greeting:
      "ਸਤ ਸ੍ਰੀ ਅਕਾਲ {name}। ਇਹ ਕਾਲ ਦੁਕਾਨ ਤੋਂ ਹੈ। ਸਾਡੀ ਗੱਲ ਇੱਕ ਕੰਪਿਊਟਰ ਦੀ ਆਵਾਜ਼ ਤੁਹਾਨੂੰ ਪੰਜਾਬੀ ਵਿੱਚ ਦੱਸੇਗੀ। ਤੁਹਾਡੀਆਂ ਗੱਲਾਂ ਸਿਰਫ਼ ਅਨੁਵਾਦ ਲਈ ਵਰਤੀਆਂ ਜਾਣਗੀਆਂ, ਕਿਤੇ ਸੰਭਾਲੀਆਂ ਨਹੀਂ ਜਾਣਗੀਆਂ। ਦੁਬਾਰਾ ਸੁਣਨਾ ਹੋਵੇ ਤਾਂ ਕਹੋ, 'ਦੁਬਾਰਾ ਦੱਸੋ'।",
    thankYou: "ਸਤ ਸ੍ਰੀ ਅਕਾਲ {name}। ਸਾਡੇ ਨਾਲ ਗੱਲ ਕਰਨ ਲਈ ਧੰਨਵਾਦ। ਕੁਝ ਵੀ ਚਾਹੀਦਾ ਹੋਵੇ ਤਾਂ ਇੱਥੇ ਹੀ ਮੈਸੇਜ ਕਰੋ।",
  },
  od: {
    greeting:
      "ନମସ୍କାର {name}। ଏହି କଲ୍ ଦୋକାନରୁ ଆସିଛି। ଆମ କଥା ଏକ କମ୍ପ୍ୟୁଟର ସ୍ୱର ଆପଣଙ୍କୁ ଓଡ଼ିଆରେ କହିବ। ଆପଣଙ୍କ କଥା କେବଳ ଅନୁବାଦ ପାଇଁ ବ୍ୟବହାର ହେବ, କେଉଁଠି ସଞ୍ଚୟ ହେବ ନାହିଁ। ପୁଣି ଶୁଣିବାକୁ ଚାହିଁଲେ 'ପୁଣି କୁହନ୍ତୁ' କୁହନ୍ତୁ।",
    thankYou: "ନମସ୍କାର {name}। ଆମ ସହ କଥା ହୋଇଥିବାରୁ ଧନ୍ୟବାଦ। କିଛି ଦରକାର ହେଲେ ଏଠାରେ ମେସେଜ୍ କରନ୍ତୁ।",
  },
};

/**
 * The greeting's promise that nothing is kept, and what is said instead when the words go to Google. The promise is
 * spoken only when the server is told that no service keeps what is said (NOTHING_KEPT_CONFIRMED, see .env.example);
 * otherwise the sentence is left out.
 */
const NOT_SAVED: Record<CustomerLang, [string, string]> = {
  hi: [
    "आपकी बातें सिर्फ़ अनुवाद के लिए इस्तेमाल होंगी, कहीं सेव नहीं की जाएँगी।",
    "आपकी बातें अनुवाद के लिए गूगल को भेजी जाती हैं, और गूगल उन्हें सेव करके अपनी सेवाएँ बेहतर करने में इस्तेमाल कर सकता है।",
  ],
  ta: [
    "உங்கள் பேச்சு மொழிபெயர்ப்புக்கு மட்டுமே பயன்படும், எங்கும் சேமிக்கப்படாது.",
    "உங்கள் பேச்சு மொழிபெயர்ப்புக்காக கூகுளுக்கு அனுப்பப்படும். கூகுள் அதைச் சேமித்து, தன் சேவைகளை மேம்படுத்தப் பயன்படுத்தலாம்.",
  ],
  kn: [
    "ನಿಮ್ಮ ಮಾತುಗಳನ್ನು ಅನುವಾದಕ್ಕೆ ಮಾತ್ರ ಬಳಸುತ್ತೇವೆ, ಎಲ್ಲೂ ಉಳಿಸುವುದಿಲ್ಲ.",
    "ನಿಮ್ಮ ಮಾತುಗಳನ್ನು ಅನುವಾದಕ್ಕಾಗಿ ಗೂಗಲ್‌ಗೆ ಕಳುಹಿಸಲಾಗುತ್ತದೆ. ಗೂಗಲ್ ಅವುಗಳನ್ನು ಉಳಿಸಿಕೊಂಡು ತನ್ನ ಸೇವೆಗಳನ್ನು ಸುಧಾರಿಸಲು ಬಳಸಬಹುದು.",
  ],
  ml: [
    "നിങ്ങളുടെ വാക്കുകൾ പരിഭാഷയ്ക്ക് മാത്രമേ ഉപയോഗിക്കൂ, എവിടെയും സൂക്ഷിക്കില്ല.",
    "നിങ്ങളുടെ വാക്കുകൾ പരിഭാഷയ്ക്കായി ഗൂഗിളിന് അയയ്ക്കുന്നു. ഗൂഗിൾ അവ സൂക്ഷിക്കുകയും സേവനങ്ങൾ മെച്ചപ്പെടുത്താൻ ഉപയോഗിക്കുകയും ചെയ്തേക്കാം.",
  ],
  mr: [
    "तुमचे बोलणे फक्त भाषांतरासाठी वापरले जाईल, कुठेही साठवले जाणार नाही.",
    "तुमचे बोलणे भाषांतरासाठी गूगलकडे पाठवले जाते. गूगल ते साठवू शकते आणि आपल्या सेवा सुधारण्यासाठी वापरू शकते.",
  ],
  bn: [
    "আপনার কথা শুধু অনুবাদের জন্য ব্যবহার হবে, কোথাও রাখা হবে না।",
    "আপনার কথা অনুবাদের জন্য গুগলে পাঠানো হয়। গুগল তা রেখে দিতে পারে এবং নিজের পরিষেবা উন্নত করতে ব্যবহার করতে পারে।",
  ],
  gu: [
    "તમારી વાતો ફક્ત અનુવાદ માટે વપરાશે, ક્યાંય સાચવવામાં નહીં આવે.",
    "તમારી વાતો અનુવાદ માટે ગૂગલને મોકલવામાં આવે છે. ગૂગલ તેને સાચવી શકે છે અને પોતાની સેવાઓ સુધારવા વાપરી શકે છે.",
  ],
  pa: [
    "ਤੁਹਾਡੀਆਂ ਗੱਲਾਂ ਸਿਰਫ਼ ਅਨੁਵਾਦ ਲਈ ਵਰਤੀਆਂ ਜਾਣਗੀਆਂ, ਕਿਤੇ ਸੰਭਾਲੀਆਂ ਨਹੀਂ ਜਾਣਗੀਆਂ।",
    "ਤੁਹਾਡੀਆਂ ਗੱਲਾਂ ਅਨੁਵਾਦ ਲਈ ਗੂਗਲ ਨੂੰ ਭੇਜੀਆਂ ਜਾਂਦੀਆਂ ਹਨ। ਗੂਗਲ ਇਨ੍ਹਾਂ ਨੂੰ ਸੰਭਾਲ ਸਕਦਾ ਹੈ ਅਤੇ ਆਪਣੀਆਂ ਸੇਵਾਵਾਂ ਬਿਹਤਰ ਕਰਨ ਲਈ ਵਰਤ ਸਕਦਾ ਹੈ।",
  ],
  od: [
    "ଆପଣଙ୍କ କଥା କେବଳ ଅନୁବାଦ ପାଇଁ ବ୍ୟବହାର ହେବ, କେଉଁଠି ସଞ୍ଚୟ ହେବ ନାହିଁ।",
    "ଆପଣଙ୍କ କଥା ଅନୁବାଦ ପାଇଁ ଗୁଗଲକୁ ପଠାଯାଏ। ଗୁଗଲ ତାହାକୁ ରଖିପାରେ ଏବଂ ନିଜ ସେବା ଉନ୍ନତ କରିବା ପାଇଁ ବ୍ୟବହାର କରିପାରେ।",
  ],
};

export type GreetingPrivacy = { sharesWithGoogle: boolean; promiseNothingKept: boolean };

export function greetingFor(lang: CustomerLang, privacy: GreetingPrivacy): string {
  const greeting = CUSTOMER_LINES[lang].greeting;
  const [promise, truth] = NOT_SAVED[lang];
  if (!greeting.includes(promise)) throw new Error(`greeting for ${lang} changed: update NOT_SAVED`);
  if (privacy.sharesWithGoogle) return greeting.replace(promise, truth);
  if (privacy.promiseNothingKept) return greeting;
  return greeting.replace(promise, "").replace(/\s{2,}/g, " ").trim();
}

/** Short replay requests. Each customer language includes the phrase its greeting teaches. */
export const SAY_AGAIN: Partial<Record<Lang, readonly string[]>> = {
  en: ["once more", "repeat", "again", "say that again", "say it again"],
  te: ["మళ్ళీ చెప్పండి", "మళ్ళీ చెప్పు", "ఏమన్నారు", "అర్థం కాలేదు", "వినిపించలేదు"],
  hi: ["फिर से बोलिए", "फिर से कहिए", "दोबारा बोलिए", "समझ नहीं आया", "सुनाई नहीं दिया"],
  ta: ["மறுபடியும் சொல்லுங்க", "மறுபடியும் சொல்லுங்கள்", "திரும்ப சொல்லுங்க", "புரியவில்லை", "புரியல", "கேட்கவில்லை"],
  kn: ["ಮತ್ತೆ ಹೇಳಿ", "ಇನ್ನೊಮ್ಮೆ ಹೇಳಿ", "ಅರ್ಥ ಆಗಲಿಲ್ಲ", "ಕೇಳಿಸಲಿಲ್ಲ"],
  ml: ["വീണ്ടും പറയൂ", "ഒന്നുകൂടി പറയൂ", "മനസ്സിലായില്ല", "കേട്ടില്ല"],
  mr: ["पुन्हा सांगा", "परत सांगा", "समजलं नाही", "ऐकू आलं नाही"],
  bn: ["আবার বলুন", "বুঝতে পারিনি", "শুনতে পাইনি"],
  gu: ["ફરીથી કહો", "ફરી કહો", "સમજાયું નહીં", "સંભળાયું નહીં"],
  pa: ["ਦੁਬਾਰਾ ਦੱਸੋ", "ਫਿਰ ਤੋਂ ਦੱਸੋ", "ਸਮਝ ਨਹੀਂ ਆਇਆ", "ਸੁਣਾਈ ਨਹੀਂ ਦਿੱਤਾ"],
  od: ["ପୁଣି କୁହନ୍ତୁ", "ଆଉଥରେ କୁହନ୍ତୁ", "ବୁଝିପାରିଲି ନାହିଁ", "ଶୁଣାଗଲା ନାହିଁ"],
};

/** Matching lines in every language, for the offline demo mode. */
export const DEMO_LINES: Record<Lang, { askPrice: string; price: string }> = {
  en: { askPrice: "What is the price of this?", price: "The price is ₹18,500." },
  te: { askPrice: "దీని ధర ఎంత?", price: "దీని ధర ₹18,500." },
  hi: { askPrice: "इसकी कीमत कितनी है?", price: "इसकी कीमत ₹18,500 है।" },
  ta: { askPrice: "இதன் விலை என்ன?", price: "இதன் விலை ₹18,500." },
  kn: { askPrice: "ಇದರ ಬೆಲೆ ಎಷ್ಟು?", price: "ಇದರ ಬೆಲೆ ₹18,500." },
  ml: { askPrice: "ഇതിന്റെ വില എത്രയാണ്?", price: "ഇതിന്റെ വില ₹18,500 ആണ്." },
  mr: { askPrice: "याची किंमत किती आहे?", price: "याची किंमत ₹18,500 आहे." },
  bn: { askPrice: "এটার দাম কত?", price: "এটার দাম ₹18,500।" },
  gu: { askPrice: "આની કિંમત કેટલી છે?", price: "આની કિંમત ₹18,500 છે." },
  pa: { askPrice: "ਇਸ ਦੀ ਕੀਮਤ ਕੀ ਹੈ?", price: "ਇਸ ਦੀ ਕੀਮਤ ₹18,500 ਹੈ।" },
  od: { askPrice: "ଏହାର ଦାମ କେତେ?", price: "ଏହାର ଦାମ ₹18,500।" },
};
