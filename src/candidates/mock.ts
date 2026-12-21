// Offline stand-in for a dry run: returns the reference translation with its numbers swapped for the
// source's placeholders, so the whole pipeline (lock, check, restore, sheets) runs without any key.
import { lockNumbers } from "../numbers.ts";
import type { Candidate } from "./types.ts";

export function mockFrom(references: Map<string, string>): Candidate {
  return {
    name: "mock-reference",
    kind: "llm",
    unavailable: () => null,
    async translate(x) {
      const ref = references.get(x.text);
      if (ref === undefined) throw new Error("no reference for line");
      if (!x.placeholders.length) return ref;
      const target = lockNumbers(ref);
      let i = 0;
      return target.masked.replace(/⟦N\d+⟧/g, () => `⟦${x.placeholders[i++] ?? "N?"}⟧`);
    },
  };
}
