import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCsv, toCsv } from "../src/csv.ts";

test("round trip with quotes, commas and newlines", () => {
  const rows = [{ a: 'say "hi", ok', b: "line\nbreak" }];
  assert.deepEqual(parseCsv(toCsv(["a", "b"], rows)), rows);
});

test("the 60-line test set reads as 30 shopper and 30 stylist lines", () => {
  const rows = parseCsv(readFileSync("test-set/telugu-hindi-60.csv", "utf8"));
  assert.equal(rows.length, 60);
  assert.equal(rows.filter((r) => r["speaker"] === "shopper" && r["language"] === "te").length, 30);
  assert.equal(rows.filter((r) => r["speaker"] === "stylist" && r["language"] === "hi").length, 30);
});
