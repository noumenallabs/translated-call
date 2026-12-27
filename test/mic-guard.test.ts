// The part of extension/page.js that tells the owner's voice from the speaker's sound, on made-up loudness.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";

const source = /  function createMicGuard\(\) \{[\s\S]*?\n  \}\n/.exec(readFileSync("extension/page.js", "utf8"))![0];
type Guard = { play(loudness: number, at: number): void; isSpeaker(loudness: number, at: number): boolean; hearsSpeaker(): boolean | null };
const newGuard = () => vm.runInNewContext(`${source}; createMicGuard()`) as Guard;

/** Loudness of someone talking, 25 times a second: words, gaps between them and pauses. The seed picks the talk. */
function talk(seconds: number, seed: number, peak = 0.12): number[] {
  let x = seed;
  const random = () => (x = (x * 16807) % 2147483647) / 2147483647;
  const out: number[] = [];
  while (out.length < seconds * 25) {
    const loud = peak * (0.4 + 0.6 * random());
    const word = 4 + Math.floor(random() * 8);
    for (let i = 0; i < word; i++) out.push(loud * Math.sin((Math.PI * (i + 0.7)) / (word + 0.4)));
    for (let gap = random() < 0.2 ? 12 : 2 + Math.floor(random() * 3); gap > 0; gap--) out.push(0.0015);
  }
  return out.slice(0, seconds * 25);
}

const clocks = new WeakMap<Guard, number>();
/** Runs both sides through a guard and gives the share of the microphone's loud frames that were silenced. */
function run(guard: Guard, speaker: number[], mic: number[], from = 0): number {
  let loud = 0, silenced = 0;
  const start = clocks.get(guard) ?? 0;
  clocks.set(guard, start + speaker.length * 40);
  speaker.forEach((s, i) => {
    guard.play(s, start + i * 40);
    const blocked = guard.isSpeaker(mic[i], start + i * 40 + 7);
    if (i >= from && mic[i] > 0.012) {
      loud++;
      if (blocked) silenced++;
    }
  });
  return loud ? silenced / loud : 0;
}
/** What a microphone gets of the speaker: a share of it, a little later, with a room's echo and noise. */
const leak = (speaker: number[], share: number, frames: number) =>
  speaker.map((_, i) => share * (speaker[i - frames] ?? 0) + 0.3 * share * (speaker[i - frames - 2] ?? 0) + 0.002);
const quiet = (n: number) => new Array<number>(n).fill(0.002);

describe("the microphone guard", () => {
  for (const [share, frames] of [[0.15, 1], [0.4, 3], [1.2, 5]]) {
    it(`silences a speaker heard at ${share * 100}% after ${frames * 40} ms, and says so`, () => {
      const guard = newGuard();
      const speaker = talk(20, 7);
      assert.ok(run(guard, speaker, leak(speaker, share, frames), 100) > 0.9);
      assert.equal(guard.hearsSpeaker(), true);
    });
  }

  it("lets the owner through with a headset, also while the other side talks", () => {
    for (const seed of [3, 11, 29, 57, 101]) {
      const guard = newGuard();
      assert.ok(run(guard, talk(30, seed), talk(30, seed + 1000)) < 0.02, `seed ${seed}`);
      assert.notEqual(guard.hearsSpeaker(), true);
    }
  });

  it("lets the owner through when nothing is played, and over a speaker", () => {
    const guard = newGuard();
    const speaker = talk(16, 5);
    run(guard, speaker, leak(speaker, 0.3, 2));
    assert.ok(run(guard, quiet(250), talk(10, 9)) < 0.05); // only the last sound still in the room
    const both = talk(16, 21), echo = leak(both, 0.3, 2), owner = talk(16, 77, 0.3);
    const passed = 1 - run(guard, both, echo.map((e, i) => Math.hypot(e, owner[i])).map((m, i) => (owner[i] > 0.1 ? m : 0)));
    assert.ok(passed > 0.9, String(passed));
  });

  it("notices a headset being put on", () => {
    const guard = newGuard();
    const speaker = talk(16, 5);
    run(guard, speaker, leak(speaker, 0.3, 2));
    run(guard, speaker, quiet(speaker.length));
    assert.equal(guard.hearsSpeaker(), false);
  });

  it("proves nothing from steady tones", () => {
    const guard = newGuard();
    assert.equal(run(guard, new Array(300).fill(0.2), new Array(300).fill(0.2)), 0);
    assert.equal(guard.hearsSpeaker(), null);
  });
});
