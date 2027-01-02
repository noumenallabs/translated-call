import assert from 'node:assert/strict';
import { test } from 'node:test';

globalThis.__CONTROL_ORIGIN__ = 'http://127.0.0.1:8787';
const { createLease, refusal } = await import('../lease.js');
const { AccessError } = await import('../access.js');

/** A scripted access service, and a clock that moves only when told. */
function setup(t, answers = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent = [], told = [];
  const send = async (path, token, body) => {
    sent.push([path, token, body.callId]);
    const answer = answers[path]?.shift();
    if (answer instanceof Error) throw answer;
    return answer ?? { generation: 1, ttl: 90 };
  };
  const lease = createLease({ send, id: async () => 'mine' });
  const member = { refused: (reason) => told.push(reason), lost: () => told.push('lost') };
  /** Moves the clock a second at a time, letting each reply arrive. */
  const pass = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      t.mock.timers.tick(1000);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { lease, member, sent, told, pass, paths: () => sent.map(([path]) => path) };
}

test('one failed renewal is tried again, and the call goes on', async (t) => {
  const s = setup(t, { 'calls/renew': [new TypeError('offline'), new AccessError(500)] });
  await s.lease.join('token', s.member);
  await s.pass(120);
  assert.deepEqual(s.told, []);
  assert.ok(s.paths().filter((p) => p === 'calls/renew').length >= 4);
});

test('a service that stays unreachable stops translation before the lease runs out', async (t) => {
  const s = setup(t, { 'calls/renew': Array.from({ length: 30 }, () => new TypeError('offline')) });
  await s.lease.join('token', s.member);
  await s.pass(87);
  assert.deepEqual(s.told, []);
  await s.pass(2);
  assert.deepEqual(s.told, ['lost']);
});

test('a revoked device is told at the next renewal', async (t) => {
  const s = setup(t, { 'calls/renew': [new AccessError(401)] });
  await s.lease.join('token', s.member);
  await s.pass(30);
  assert.deepEqual(s.told, ['access_ended']);
});

test('a second connection uses the same lease, which is given back a little after the last leaves', async (t) => {
  const s = setup(t);
  const first = await s.lease.join('token', s.member);
  first();
  await s.pass(1);
  const second = await s.lease.join('token', { ...s.member });
  await s.pass(5);
  assert.deepEqual(s.paths(), ['calls/acquire']);
  second();
  await s.pass(4);
  assert.deepEqual(s.paths(), ['calls/acquire', 'calls/release']);
  assert.deepEqual(s.sent.map(([, , id]) => id), ['mine', 'mine']);
});

test('a lease taken again with little time left is renewed in time', async (t) => {
  const s = setup(t, { 'calls/acquire': [{ generation: 1, ttl: 12 }] });
  await s.lease.join('token', s.member);
  await s.pass(20);
  assert.deepEqual(s.told, []);
  assert.deepEqual(s.paths(), ['calls/acquire', 'calls/renew']);
});

test('a shop that may not call is told why; trouble at the service is for trying again', async (t) => {
  const s = setup(t, { 'calls/acquire': [new AccessError(409), new AccessError(500)] });
  assert.equal(await s.lease.join('token', s.member), 'in_use');
  await assert.rejects(s.lease.join('token', s.member));
  assert.deepEqual([400, 401, 403, 409, 426, 429, 500, 503].map(refusal),
    ['access_ended', 'access_ended', 'access_ended', 'in_use', 'update', null, null, 'access_ended']);
});

test('a lease that ran out while the computer slept is taken again rather than called in use', async (t) => {
  const s = setup(t, { 'calls/renew': [new AccessError(409)] });
  await s.lease.join('token', s.member);
  await s.pass(30);
  assert.deepEqual(s.told, ['lost']);
});

test('a new lease waits for the last one to be given back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent = [];
  let released;
  const send = (path) => {
    sent.push(path);
    return path === 'calls/release' ? new Promise((done) => { released = done; }) : Promise.resolve({ generation: 1, ttl: 90 });
  };
  const lease = createLease({ send, id: async () => 'mine' });
  (await lease.join('token', {}))();
  t.mock.timers.tick(3000);
  const again = lease.join('token', {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ['calls/acquire', 'calls/release']);
  released({});
  await again;
  assert.deepEqual(sent, ['calls/acquire', 'calls/release', 'calls/acquire']);
});
