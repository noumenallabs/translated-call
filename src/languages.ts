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

/** Short replay requests. */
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
