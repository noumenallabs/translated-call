// A translation that loses a "not" says the opposite, and sounds fine. This compares whether a line and its
// translation say no. It knows only the words below, so a difference is a reason to ask a second translator,
// never proof by itself. Written by Claude: native speakers should check the lists.
import type { Lang } from "./languages.ts";

/** A short word by itself, not letters inside another word. */
const alone = (words: string) => `(?<![\\p{L}\\p{M}])(?:${words})(?![\\p{L}\\p{M}])`;

const NO: Partial<Record<Lang, RegExp>> = {
  en: /\b(?:not|no|never|none|nothing|nobody|nowhere|neither|nor|without|cannot|can't|cant|\w+n't|dont|wont|isnt|unable|unavailable|out of stock)\b/i,
  hi: /(?:^|[^\p{L}\p{M}])(?:नहीं|नही|नहि|ना|न|मत|बिना|कभी नहीं|नॉट|नो)(?![\p{L}\p{M}])/u,
  // The verb itself says no in Telugu, and ends the sentence: చేయను, తీసుకోము, పోదు, but చేస్తాను says yes.
  te: /(?:లేద|లేవు|లేను|లేరు|లేము|లేం|లేని(?![\p{L}\p{M}])|లేకుండా|కాదు|కావు|రాదు|రావు|వద్దు|వద్దండి|కూడదు|కుండా|కపోతే|కపోయి|కండి|నాట్|(?<!(?:^|\s)(?:నే|మే|మీ|వా))(?:[క-హ]|ో|ె|ొ)(?:ను|ము|దు|రు)(?=\s*(?:అండి|అండీ|అమ్మా|మేడం|సార్)?\s*(?:[.,!?।]|$)))/u,
  mr: /(?:नाही|नको|नका|नाहीत|नसते|नसेल|नव्हत|नये|शिवाय|विना)/u,
  ta: /(?:இல்ல|வேண்டாம்|வேணாம்|மாட்ட|முடியாது|கூடாது|ாது|ாதீங்க|ாதீர்கள்|ாமல்)/u,
  kn: /(?:ಇಲ್ಲ|ಅಲ್ಲ|ಬೇಡ|ಬಾರದು|ಆಗಲ್ಲ|ಲ್ಲ(?![\p{L}])|ದೆ(?![\p{L}])|ಬೇಡಿ)/u,
  ml: /(?:ഇല്ല|അല്ല|വേണ്ട|പറ്റില്ല|രുത്|ില്ല|ാതെ)/u,
  bn: new RegExp(`নেই|নয়|নাই|ছাড়া|(?:না|নি)(?![\p{L}\p{M}])`, "u"),
  gu: new RegExp(`નથી|નહીં|નહિ|વગર|વિના|${alone("ના|ન")}`, "u"),
  pa: new RegExp(`ਨਹੀਂ|ਬਿਨਾਂ|${alone("ਨਾ|ਨਾਂਹ|ਮਤ")}`, "u"),
  od: new RegExp(`ନାହିଁ|ନାହି|ନୁହେଁ|ବିନା|${alone("ନା|ନ")}`, "u"),
};

/** "right?", "isn't it?" and "no problem" carry a "no" that a translation may drop. */
const EMPTY_NO: Partial<Record<Lang, RegExp>> = {
  en: /,?\s*(?:isn't it|aren't they|don't you|doesn't it|won't you|right|no)\s*\?|\bno (?:problem|worries|issue)\b|\bwhy not\b|\bnot only\b|\bdon't worry\b|\bnumber\b/gi,
  hi: /(?:है|हैं|हो)?\s*(?:ना|न)\s*(?=[?।.!]|$)|कोई बात नहीं|चिंता मत|क्यों नहीं|नहीं तो/gu,
  te: /(?:గల(?:ను|ము|రు)(?![\p{L}\p{M}])|తప్పకుండా|కదా|కాదా|లేదా|పర్వాలేదు|పరవాలేదు|లేకపోతే|కంగారు పడకండి)/gu,
};

const saysNo = (text: string, lang: Lang) => {
  const words = text.replace(/[\u2018\u2019]/g, "'").replace(EMPTY_NO[lang] ?? /(?!)/, " ");
  return NO[lang]!.test(words);
};

/** False when one says no and the other doesn't. True when they agree or the languages aren't known here. */
export function sameAnswer(line: string, translation: string, src: Lang, dst: Lang): boolean {
  if (!NO[src] || !NO[dst]) return true;
  // "Is there no stain?" and "Is there a stain?" ask the same thing, and either may be said for the other.
  if (/[?？]\s*$/.test(line) && /[?？]\s*$/.test(translation)) return true;
  return saysNo(line, src) === saysNo(translation, dst);
}
