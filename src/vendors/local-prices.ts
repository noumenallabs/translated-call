import { DEMO_LINES, type Lang } from "../languages.ts";
import { spokenNumbers } from "../numbers.ts";

// Indian shop prices only. Match a complete statement, never a fragment of a
// question, counteroffer, discount, negation, product description or range.
const statements: Record<Lang, RegExp> = {
  en: /^(?:the )?price is (?:₹#|# rupees?)$/iu,
  te: /^(?:దీని )?ధర (?:₹#|# రూపాయలు)$/u,
  hi: /^(?:इसकी )?(?:कीमत|दाम) (?:₹#|# रुपये)(?: है)?$/u,
  ta: /^(?:இதன் )?விலை (?:₹#|# ரூபாய்)$/u,
  kn: /^(?:ಇದರ )?ಬೆಲೆ (?:₹#|# ರೂ|# ರೂಪಾಯಿ)$/u,
  ml: /^(?:(?:ഇതിന്റെ )?വില (?:₹#|# രൂപ)(?: ആണ്)?|# രൂപയാണ് വില)$/u,
  mr: /^(?:याची |त्याची )?किंमत (?:₹#|# रुपये) आहे$/u,
  bn: /^(?:এটার )?দাম (?:₹#|# টাকা)$/u,
  gu: /^(?:આની |તેની )?કિંમત (?:₹#|# રૂપિયા) છે$/u,
  pa: /^(?:ਇਸ ਦੀ )?ਕੀਮਤ (?:₹#|# ਰੁਪਏ) ਹੈ$/u,
  od: /^(?:ଏହାର )?(?:ଦାମ|ମୂଲ୍ଯ଼|ମୂଲ୍ୟ) (?:₹#|# ଟଙ୍କା)$/u,
};

export function localPrice(text: string, src: Lang, dst: Lang): string | undefined {
  if (text.includes("#")) return;
  const statement = text.normalize("NFC").replace(/[.।]['’]?$/u, "").trim();
  const skeleton = statement.replace(/\p{Nd}+(?:,\p{Nd}{2,3})*(?: (?:হাজার|ହଜାର|हजार|हज़ार))?/gu, "#");
  if (!statements[src].test(skeleton)) return;
  const amounts = spokenNumbers(statement, src);
  const value = amounts[0]?.value;
  if (amounts.length !== 1 || !Number.isSafeInteger(value) || value <= 0 ||
      /\p{Nd},\p{Nd}{2}(?!\p{Nd}|,)/u.test(statement)) throw Error("Ambiguous price");
  return DEMO_LINES[dst].price.replace("₹18,500", "₹" + value);
}
