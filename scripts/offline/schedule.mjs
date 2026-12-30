import assert from 'node:assert/strict';
// ADR 006, sorted finite synthetic turns in milliseconds.
export function trace(turns, overlap, observe = () => {}) {
  for (const [i, turn] of turns.entries()) {
    const { end, prepare = 1700, duration = 2091, ack = 160 } = turn;
    assert.ok([end, prepare, duration, ack].every(Number.isSafeInteger));
    assert.ok(end >= 0 && prepare > 0 && duration > 0 && ack >= 0);
    assert.ok(!i || end > turns[i - 1].end);
  }
  const starts = [];
  let busy = false;
  let playing = false;
  let ready = false;
  let offered = 0,
    begun = 0;
  let preparedAt = Infinity,
    drainedAt = Infinity,
    startsAt = Infinity;
  let timedOut = false;
  while (begun < turns.length || playing) {
    const endpoint = offered < turns.length ? turns[offered].end + 640 : Infinity;
    const expiry = begun < turns.length ? turns[begun].end + 3500 : Infinity;
    const now = Math.min(endpoint, expiry, preparedAt, drainedAt, startsAt);
    observe(now);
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
