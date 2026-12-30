import assert from 'node:assert/strict';
import test from 'node:test';
import { verify } from '../../scripts/offline/control.mjs';
import { frontier, duplex, experiment } from '../../scripts/offline/experiment.mjs';

test('bounded exploration terminates and admits two complete streams', () => {
  const result = verify();
  assert.equal(result.fault, undefined);
  assert.ok(result.drains > 0);
  assert.ok(result.transitions > result.states);
});

for (const [mutation, fault] of Object.entries({
  dual: 'multiple owners',
  partial: 'incomplete commit',
  stale: 'stale render',
  duplicate: 'duplicate or gap',
  route: 'wrong listener',
  frozen: 'expiry stalled',
})) {
  test('checker catches ' + mutation, () => {
    const result = verify(mutation);
    assert.equal(result.fault, fault);
    if (mutation === 'stale') assert.equal(result.path.filter((e) => e.startsWith('arm')).length, 2);
    if (mutation === 'duplicate') assert.equal(result.path.filter((e) => e.startsWith('render')).length, 2);
  });
}

test('one timeout abandons both streams including the simultaneous start', () => {
  const turn = { end: 0, duration: 1000, ack: 160, prepare: 1700 };
  const result = duplex([[{ ...turn, prepare: 2700 }], [{ ...turn, end: 1000 }]], true);
  assert.equal(result.fault, 'start expired');
  for (const d of result.directions) {
    assert.equal(d.completed, 0);
    assert.equal(d.p95, Infinity);
  }
});

test('paired runs are reproducible and count incomplete work', () => {
  const run = experiment(4000, 1450, true, 3, 100);
  assert.deepEqual(run, experiment(4000, 1450, true, 3, 100));
  assert.deepEqual(run.totals, [300, 300]);
  assert.equal(experiment(2000, 1450, true, 3, 100).eligible, false);
});

test('frontier preserves tradeoffs and rejects unsafe or dominated candidates', () => {
  const compact = { bytes: 1, p95: 2, eligible: true };
  const fast = { bytes: 2, p95: 1, eligible: true };
  assert.deepEqual(frontier([compact, fast, { ...fast, p95: 2 }, { ...compact, p95: 0, eligible: false }]), [
    compact,
    fast,
  ]);
});
