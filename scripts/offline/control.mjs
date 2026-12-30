// Bounded executable specification. A lease tick is an independent expiry event,
// including while a renderer is asleep. The host has yet to prove this primitive.
const initial = {
  epoch: 0,
  owner: 0,
  gates: 0,
  live: false,
  lease: 0,
  asleep: false,
  pending: [null, null],
  rendered: [0, 0],
};

function revoke(s) {
  return { ...initial, epoch: s.epoch, asleep: s.asleep };
}

function* successors(s, mutant) {
  if (!s.owner || mutant === 'dual') {
    if (s.epoch < 2 && !s.asleep) {
      for (const owner of [1, 2]) {
        yield ['arm ' + owner, { ...s, owner: s.owner | owner, epoch: s.epoch + 1, lease: 2 }];
      }
    }
  }
  yield [s.asleep ? 'wake' : 'suspend', { ...s, asleep: !s.asleep }];
  if (!s.owner) return;
  yield ['revoke', revoke(s)];
  if (s.asleep && mutant === 'frozen') yield ['tick', s];
  else if (s.lease === 1) yield ['tick', revoke(s)];
  else yield ['tick', { ...s, lease: s.lease - 1 }];
  if (s.asleep) return;
  if (!s.live) {
    for (const bit of [1, 2]) {
      if (!(s.gates & bit)) yield ['commit gate ' + bit, { ...s, gates: s.gates | bit }];
    }
    if (s.gates === 3 || mutant === 'partial') yield ['confirm', { ...s, live: true }];
    return;
  }
  // A complete health round trip is abstracted into one event.
  yield ['renew', { ...s, lease: 2 }];
  for (const sink of [0, 1]) {
    const packet = s.pending[sink];
    if (packet) {
      const pending = s.pending.with(sink, null);
      const rendered = s.rendered.with(sink, s.rendered[sink] + 1);
      yield ['render ' + sink, { ...s, pending, rendered }, sink];
      continue;
    }
    // Transport can present any copy, including delayed old-generation chunks.
    for (const epoch of [1, 2])
      for (const destination of [0, 1])
        for (const seq of [0, 1]) {
          if (epoch > s.epoch) continue;
          const name = 'deliver ' + [epoch, destination, seq, sink].join('/');
          if (
            (epoch !== s.epoch && mutant !== 'stale') ||
            (destination !== sink && mutant !== 'route') ||
            (seq !== s.rendered[sink] && !(mutant === 'duplicate' && seq < s.rendered[sink]))
          ) {
            yield [name, s];
          } else {
            yield [name, { ...s, pending: s.pending.with(sink, { epoch, destination, seq }) }];
          }
        }
  }
}

function violation(s, next, sink) {
  if (next.owner === 3) return 'multiple owners';
  if (next.live && next.gates !== 3) return 'incomplete commit';
  if (!next.lease && (next.owner || next.gates || next.pending.some(Boolean))) return 'orphaned grant';
  if (sink === undefined) return;
  const packet = s.pending[sink];
  if (s.asleep || !s.live || !s.lease || packet.epoch !== s.epoch) return 'stale render';
  if (packet.destination !== sink) return 'wrong listener';
  if (packet.seq !== s.rendered[sink]) return 'duplicate or gap';
}

export function verify(mutant = '') {
  const queue = [[initial, []]];
  const seen = new Set([JSON.stringify(initial)]);
  let transitions = 0,
    drains = 0;
  for (const [s, path] of queue) {
    if (s.rendered.every((n) => n === 2)) drains++;
    for (const [event, next, sink] of successors(s, mutant)) {
      transitions++;
      const fault = violation(s, next, sink);
      if (fault) return { fault, path: [...path, event] };
      if (event === 'tick' && next.owner && next.lease >= s.lease) {
        return { fault: 'expiry stalled', path: [...path, event] };
      }
      const key = JSON.stringify(next);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push([next, [...path, event]]);
    }
  }
  return { states: seen.size, transitions, drains };
}
