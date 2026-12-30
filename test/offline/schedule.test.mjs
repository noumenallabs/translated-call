// Deterministic per-listener timing model for ADR 006, in milliseconds.
// Durations are assumptions. No browser, models, network or real timers.
import assert from 'node:assert/strict';
import test from 'node:test';

function trace(turns, overlap) {
  const starts = [];
  let busy = false;
  let playing = false;
  let ready = false;
  let offered = 0, begun = 0;
  let preparedAt = Infinity, drainedAt = Infinity, startsAt = Infinity;
  let timedOut = false;
  while (begun < turns.length || playing) {
    const endpoint = offered < turns.length ? turns[offered].end + 640 : Infinity;
    const expiry = begun < turns.length ? turns[begun].end + 3500 : Infinity;
    const now = Math.min(endpoint, expiry, preparedAt, drainedAt, startsAt);
    if (now === expiry) return { starts, fault: 'start expired' };
    if (now === drainedAt) {
      if (timedOut) return { starts, fault: 'drain timeout' };
      playing = false;
      drainedAt = Infinity;
    }
    if (now === startsAt) {
      assert.ok(!playing && ready);
      const { duration = 2091, ack = 160 } = turns[begun++];
      starts.push(now);
      playing = true;
      timedOut = ack > 320;
      drainedAt = now + duration + Math.min(ack, 320);
      startsAt = Infinity;
      busy = ready = false;
    }
    if (now === preparedAt) {
      preparedAt = Infinity;
      ready = true;
    }
    if (ready && !playing && startsAt === Infinity) startsAt = now + 160;
    // Consume an existing final before checking simultaneous endpoint overflow.
    if (now === endpoint) offered++;
    if (!busy && (!playing || overlap) && offered > begun) {
      busy = true;
      preparedAt = now + (turns[begun].prepare ?? 1700);
    }
    const waiting = offered - begun - Number(busy);
    if (waiting > 1) return { starts, fault: 'input full' };
  }
  return { starts };
}

const periodic = (period, count) => Array.from({ length: count }, (_, i) => ({ end: i * period }));

test('serial drain misses turn 11 even though preparation and playback each fit', () => {
  const turns = periodic(4000, 1800);
  const serial = trace(turns, false);
  assert.equal(serial.fault, 'start expired');
  assert.deepEqual(serial.starts, periodic(4111, 10).map(t => t.end + 2500));
  assert.deepEqual(trace(turns, true), { starts: turns.map(t => t.end + 2500) });
});

test('overlap cannot solve output saturation, stale work is never started', () => {
  const turns = periodic(2000, 100);
  assert.deepEqual(trace(turns, true), { starts: [2500, 4911, 7322], fault: 'start expired' });
});

test('deadline is exclusive and an unacknowledged turn blocks all successors', () => {
  assert.deepEqual(trace([{ end: 0, prepare: 2699 }], true), { starts: [3499] });
  assert.deepEqual(trace([{ end: 0, prepare: 2700 }], true), { starts: [], fault: 'start expired' });
  assert.deepEqual(trace([{ end: 0, ack: 321 }, { end: 4000 }], true),
    { starts: [2500], fault: 'drain timeout' });
});

test('one waiting final cannot absorb three fast turns before the first start', () => {
  assert.deepEqual(trace(periodic(800, 3), true), { starts: [], fault: 'input full' });
});

test('a correlated 200 ms slowdown on 10% of turns consumes the p95 margin', () => {
  const turns = periodic(4000, 1800);
  for (const [normal, expected] of [[1700, 2700], [1500, 2500]]) {
    // First ten consecutive turns of each hundred are slow. No random sampling.
    const result = trace(turns.map((turn, i) => ({
      ...turn, prepare: normal + (i % 100 < 10 ? 200 : 0),
    })), true);
    assert.equal(result.fault, undefined);
    assert.equal(result.starts.length, turns.length);
    const latency = result.starts.map((start, i) => start - turns[i].end).sort((a, b) => a - b);
    assert.equal(latency[Math.ceil(latency.length * 0.95) - 1], expected);
  }
});

test('timing equations match event order across 108 two-turn cases', () => {
  for (const duration of [40, 2091, 12000]) {
    for (const ack of [0, 160, 320]) {
      for (const prepare of [100, 1700, 2699]) {
        for (const end of [800, 2000, 4000, 16000]) {
          const turns = [{ end: 0, duration, ack }, { end, prepare }];
          for (const overlap of [false, true]) {
            const drain = 2500 + duration + ack;
            const begin = Math.max(end + 640, overlap ? 2500 : drain);
            const next = Math.max(begin + prepare, drain) + 160;
            assert.deepEqual(trace(turns, overlap), next >= end + 3500
              ? { starts: [2500], fault: 'start expired' }
              : { starts: [2500, next] });
          }
        }
      }
    }
  }
});
