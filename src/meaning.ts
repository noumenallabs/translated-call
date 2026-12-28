// A translation that loses a "not" says the opposite, and sounds fine. This compares whether a line and its
// translation say no. It knows only the words below, so a difference is a reason to ask a second translator,
// never proof by itself. Written by Claude: native speakers should check the lists.
//
// A word wrongly taken for a "no" costs more than a missed one, as it doubts good lines. So anything that people also
// say without meaning no goes in MAYBE, where either answer is accepted.
import type { Lang } from "./languages.ts";

const END = "(?![\\p{L}\\p{M}])";
/** A short word by itself, not letters inside another word. */
const alone = (words: string) => `(?<![\\p{L}\\p{M}])(?:${words})${END}`;
const any = (...parts: string[]) => new RegExp(parts.join("|"), "iu");
const every = (...parts: string[]) => new RegExp(parts.join("|"), "giu");

const NO: Partial<Record<Lang, RegExp>> = {
  en: /\b(?:not|no|never|none|nothing|nobody|nowhere|neither|nor|without|cannot|can't|cant|\w+n't|dont|wont|isnt|unable|unavailable|out of stock)\b/i,
  hi: any(alone("नहीं|नही|नहि|ना|न|मत|बिना|बगैर|नॉट|नो")),
  // The verb itself says no in Telugu, and ends the sentence: చేయను, తీసుకోము, పోదు, but చేస్తాను says yes.
  te: any(
    `లేద|లేవు|లేను|లేరు|లేము|లేం|లేవండి|లేని${END}|లేకుండా|కాదు|కావు|రాదు|రావు|వద్దు|వద్దండి|కూడదు|కుండా|కపో|నాట్`,
    // "Don't": చేయకండి. But ఉతకండి is "wash", తాకండి "touch", వెతకండి "look for", నొక్కండి "press".
    `(?<!ఉత|తా|వెత|క్)కండి`,
    `(?:[క-హ]|ో|ె|కా|రా)దండి`,
    `(?:తెలియ|తెలీ|తగ్గ|పో|కుదర|అవ|ఉండ|దొరక|వినపడ|కనపడ)(?:దు|వు)`,
    `(?:ో|ఇవ్వ|తగ్గించ|చేయ|అమ్మ|పంప|పంపించ|చెప్ప)ం${END}`,
    `(?<!(?:^|\\s)(?:నే|మే|మీ|వా))(?:[క-హ]|ో|ె|ొ)(?:ను|ము|దు|రు)(?=\\s*(?:అండి|అండీ|అమ్మా|మేడం|సార్)?\\s*(?:[.,!?।]|$))`,
  ),
  mr: /(?:नाही|नको|नका|नसते|नसेल|नसल|नव्हत|नये|विना)/u,
  // Spoken: புடிக்கல, வரல, தெரியல, முடியல.
  ta: any(`இல்ல|ில்லை|வேண்டாம்|வேணாம்|மாட்ட|முடியாது|கூடாது|ாது|ாதீங்க|ாதீர்கள்|ாமல்`, `(?:க்க|வர|ரிய|டிய)லை?${END}`),
  // ಇಲ್ಲ, ಅಲ್ಲ, ಆಗಲ್ಲ, ಬರಲ್ಲ. But ಇಲ್ಲಿ is "here", -ಯಲ್ಲಿ "in" and ಎಲ್ಲ "all".
  kn: /[ಇಅಿಕ-ಹ]ಲ್ಲ(?![\u0CBF-\u0CCC])|ಬೇಡ|ಬಾರದು/u,
  // വേണ്ടി is "for", നല്ല is "good".
  ml: any(`ഇല്ല|അല്ല|ില്ല|വേണ്ട(?!ി|ത)|രുത്|ാതെ|ക്കണ്ട${END}`, `(?<!(?:^|\\s)ന)ല്ല${END}`),
  // না by itself, নয় that isn't nine, and the past "didn't": করিনি, আসেনি, হয়নি. But তিনি is "he", চিনি "sugar".
  bn: any(`নেই|নাই`, alone("না"), `(?<![\\p{L}\\p{M}])নয়(?=\\s*(?:[।.,!?]|$|কিন্তু|তবে))`,
    `(?<!(?:^|[^\\p{L}\\p{M}])(?:তি|চি|কি|যি|ই))(?<=ি|ে|য়|ন|ই)নি${END}`),
  gu: any(`નથી|નહીં|નહી|નહિ|વગર|વિના`, alone("ના|ન")),
  pa: any(`ਨਹੀਂ|ਨਹੀ|ਬਿਨਾਂ|ਬਿਨਾ`, alone("ਨਾ|ਨਾਂਹ|ਮਤ")),
  od: any(`ନାହିଁ|ନାହି|ନୁହେଁ|ନୁହଁ|ନାହୁଁ|ବିନା`, alone("ନା|ନ"), `(?<!(?:^|\\s)ଚି)(?<=ି|ୁ|ବ|ା)ନି${END}`),
};

/** After a request, "na" only makes it softer: "कम कर दो ना भैया" is "do reduce it". At the end it is "right?". */
const softer = (na: string, request: string) => `(?<=(?:${request})\\s+)(?:${na})${END}|(?<=\\S\\s+)(?:${na})(?=\\s*(?:[?।.!,]|$))`;

/** Words that a good translation may say with a "no" or without one. */
const MAYBE: Partial<Record<Lang, RegExp>> = {
  en: /,?\s*(?:isn't it|aren't they|don't you|doesn't it|won't you|right|no)\s*\?|\bno (?:problem|worries|issue|need)\b|\bnot a problem\b|\bwhy (?:not|don't)\b|\bnot (?:only|just|more than|less than)\b|\bno (?:more|less) than\b|\bdon't worry\b|\bnever ?mind\b|\bwithout fail\b|\bnothing but\b|\bif not\b|\bor not\b|\bno\. ?\d|\b(?:unless|until|otherwise|impossible|sold out|refused?|only|instead|besides|hard)\b/gi,
  hi: every(softer("ना|न", "\\S*(?:ो|ओ|ए|ये|एँ|ें|ूँ|ूं)|है|हैं"), "कोई (?:बात|दिक्कत|परेशानी|समस्या|प्रॉब्लम) नहीं",
    "(?:चिंता|फ़िक्र|फिक्र|टेंशन) (?:मत|न|ना|नहीं)", "(?:घबराइए|डरिए) (?:मत|नहीं|ना)", "क्यों न(?:हीं)?", "नहीं तो", "ही नहीं", "या नहीं",
    "जब तक", "के अलावा", "मना", "वरना"),
  te: every("కదా|కాదా|లేదా|పర్వాలేదు|పరవాలేదు|లేకపోతే|కాకపోతే|కాకుండా|చింతించకండి", "(?:కంగారు|భయ|దిగులు)\\s*పడకండి"),
  mr: every("काळजी करू नका", "(?:हरकत|अडचण|प्रॉब्लेम) नाही", "नाहीतर|शिवाय|फक्त"),
  ta: every("கவலைப்படாதீ[\\p{L}\\p{M}]*", "கவலை வேண்டாம்", "பரவாயில்ல[\\p{L}\\p{M}]*", "பிரச்சன[\\p{L}\\p{M}]* இல்ல[\\p{L}\\p{M}]*", "மட்டும் இல்ல[\\p{L}\\p{M}]*", "இல்லன்னா|இல்லையென்றால்|இல்லையா|தவிர"),
  kn: every("ಪರವಾಗಿಲ್ಲ|ಮಾತ್ರವಲ್ಲ|ಅಲ್ಲವೇ|ಇಲ್ಲವೇ|ಅಲ್ವಾ|ಇಲ್ಲದಿದ್ದರೆ", "ಚಿಂತೆ ಮಾಡಬೇಡಿ", "(?:ತೊಂದರೆ|ಸಮಸ್ಯೆ) ಇಲ್ಲ"),
  ml: every("അല്ലെങ്കിൽ|ഇല്ലെങ്കിൽ|കുഴപ്പമില്ല|പ്രശ്നമില്ല|സാരമില്ല|മാത്രമല്ല", "[\\p{L}\\p{M}]*ല്ലേ", "വിഷമിക്ക[\\p{L}\\p{M}]*"),
  bn: every(softer("না", "\\S*(?:ুন|ান|িন|াও|ো)"), "চিন্তা করবেন না", "(?:সমস্যা|অসুবিধা|চিন্তা) (?:নেই|নাই)", "নয়তো|না হলে|নাহলে|ছাড়া|শুধু"),
  gu: every(softer("ના|ન", "\\S*(?:ો|ઓ)"), "ચિંતા (?:ન|ના|નહીં)", "વાંધો (?:નહીં|નહિ|નથી)", "નહીં તો", "સિવાય"),
  pa: every(softer("ਨਾ", "\\S*(?:ੋ|ਓ|ਏ)"), "ਚਿੰਤਾ (?:ਨਾ|ਨਹੀਂ|ਮਤ)", "ਕੋਈ ਗੱਲ ਨਹੀਂ", "ਨਹੀਂ ਤਾਂ"),
  od: every(softer("ନା", "\\S*(?:ନ୍ତୁ|ଅ|ୁ)"), "ଚିନ୍ତା କରନ୍ତୁ ନାହିଁ", "(?:ଅସୁବିଧା|ସମସ୍ୟା) ନାହିଁ", "ନହେଲେ"),
};

/** Words that end like a verb that says no: "can", "surely", "colour", "number", "two people". */
const NOT_NO: Partial<Record<Lang, RegExp>> = {
  te: every(`(?:గల(?:ను|ము|రు)|తప్పకుండా|కలరు|నంబరు|నెంబరు|బోర్డరు|ఆఫరు|ఆర్డరు|కవరు|పేపరు|ఇద్దరు|అందరు|కొందరు|ఎవరు)${END}`),
};

/** One way of writing each letter: ड़ and ড় may be one character or two. */
const plain = (text: string) => text.normalize("NFD").replace(/[\u2018\u2019]/g, "'");
const inPlain = (lists: Partial<Record<Lang, RegExp>>) =>
  Object.fromEntries(Object.entries(lists).map(([lang, list]) => [lang, new RegExp(list.source.normalize("NFD"), list.flags)])) as Partial<Record<Lang, RegExp>>;
const NO_PLAIN = inPlain(NO), MAYBE_PLAIN = inPlain(MAYBE), NOT_NO_PLAIN = inPlain(NOT_NO);

/** Whether a line says no: true, false, or undefined when it may be taken either way. */
function saysNo(text: string, lang: Lang): boolean | undefined {
  const line = plain(text).replace(NOT_NO_PLAIN[lang] ?? /(?!)/g, " ");
  const rest = line.replace(MAYBE_PLAIN[lang] ?? /(?!)/g, " ");
  if (NO_PLAIN[lang]!.test(rest)) return true;
  return rest === line ? false : undefined;
}

/** False when one says no and the other doesn't. True when they may agree or the languages aren't known here. */
export function sameAnswer(line: string, translation: string, src: Lang, dst: Lang): boolean {
  if (!NO[src] || !NO[dst]) return true;
  // "Is there no stain?" and "Is there a stain?" ask the same thing, and either may be said for the other.
  if (/[?？]\s*$/.test(line) && /[?？]\s*$/.test(translation)) return true;
  const said = saysNo(line, src), got = saysNo(translation, dst);
  return said === undefined || got === undefined || said === got;
}
