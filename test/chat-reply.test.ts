import assert from "node:assert/strict";
import { test } from "node:test";
import { chatReply } from "../src/candidates/sarvam.ts";
import { CUSTOMER_LANGS, DEMO_LINES, LANGS } from "../src/languages.ts";

test("an English reply for a listener of another language is not a translation", () => {
  for (const dst of CUSTOMER_LANGS) {
    assert.throws(() => chatReply("This saree is pure silk.", "This saree is pure silk.", dst), /not translated/, dst);
    assert.throws(() => chatReply('{"text": "Sorry, I can\'t help with that."}', "Do you have this in blue?", dst), /not translated/, dst);
  }
});

test("a reply in the listener's script, with English words in it, or with only a number, is taken", () => {
  for (const dst of LANGS) assert.equal(chatReply(DEMO_LINES[dst].price, "The price is ₹18,500.", dst), DEMO_LINES[dst].price);
  assert.equal(chatReply("Pure silk है", "It is pure silk", "hi"), "Pure silk है");
  assert.equal(chatReply("⟦N1⟧", "⟦N1⟧", "ta"), "⟦N1⟧");
});
