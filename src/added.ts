// A translator that adds words of its own says things nobody said, and it sounds fine. This catches a translation
// that is much longer than the line. Words swapped for others of the same length are not caught.
import type { Lang } from "./languages.ts";
import { lockNumbers } from "./numbers.ts";

/** English spells with about two letters what the other languages write with one, its vowel sign included. */
const LETTERS_PER_UNIT: Partial<Record<Lang, number>> = { en: 2 };
/** The most a true translation grows, over the 340 pairs in the tests: a few short words, and half as much again. */
const GROWS = 1.5;
const SPARE = 5;

function size(text: string, lang: Lang): number {
  // "₹18,500" and the same amount in words are equally long.
  const words = lockNumbers(text, lang).masked.replace(/⟦\s*N\d+\s*⟧/g, "");
  return (words.match(/\p{L}/gu)?.length ?? 0) / (LETTERS_PER_UNIT[lang] ?? 1);
}

/** True when the translation says much more than the line did. */
export function addsWords(line: string, translation: string, src: Lang, dst: Lang): boolean {
  return size(translation, dst) > size(line, src) * GROWS + SPARE;
}
