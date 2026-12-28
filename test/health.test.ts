import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHealth, retryAfterMs } from "../src/vendors/health.ts";

describe("service health", () => {
  const clock = () => {
    let at = 1_000_000;
    return { now: () => at, pass: (ms: number) => { at += ms; } };
  };

  it("pauses after three failures close together, then lets one request try", () => {
    const t = clock();
    const health = createHealth(t.now);
    health.fail("http_500");
    health.fail("timeout");
    assert.ok(health.ready());
    health.fail("network");
    assert.ok(!health.ready());
    t.pass(30_000);
    assert.deepEqual([health.ready(), health.ready()], [true, false], "one at a time");
    health.fail("http_502");
    assert.ok(!health.ready(), "paused again at once");
    t.pass(30_000);
    assert.ok(health.ready());
    health.ok();
    assert.deepEqual([health.ready(), health.ready()], [true, true]);
  });

  it("does not count failures far apart, a refused key or an odd line", () => {
    const t = clock();
    const health = createHealth(t.now);
    for (let i = 0; i < 5; i++) {
      health.fail("http_500");
      t.pass(20_000);
    }
    for (const code of ["http_401", "http_402", "http_403", "http_400", "translation_error"]) health.fail(code);
    assert.ok(health.ready());
  });

  it("waits as long as a rate limit asks, and lets a given-up try be made again", () => {
    const t = clock();
    const health = createHealth(t.now);
    health.fail("http_429", 10_000);
    t.pass(9_999);
    assert.ok(!health.ready());
    t.pass(1);
    assert.ok(health.ready());
    health.release();
    assert.ok(health.ready());
    assert.deepEqual([retryAfterMs("2"), retryAfterMs(null), retryAfterMs("soon")], [2000, undefined, undefined]);
  });
});
