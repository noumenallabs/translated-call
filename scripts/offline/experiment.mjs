import { trace } from './schedule.mjs';

// Common random numbers keep candidate comparisons paired.
function workload(seed, count, period, prepare) {
  let state = seed;
  function jitter(range) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(((2 * range + 1) * state) / 2 ** 32) - range;
  }
  const sides = [[], []];
  for (let i = 0; i < count; i++) {
    const slowdown = i % 100 < 10 ? 200 : 0;
    for (const side of sides)
      side.push({
        end: i * period + jitter(100) + 100,
        prepare: prepare + slowdown + jitter(50),
        duration: 2091 + jitter(300),
        ack: 160 + jitter(40),
      });
  }
  return sides;
}

// Independent service durations. A fault in either direction stops both.
// The model still explores the counterfactual suffix for diagnostics.
export function duplex(sides, overlap) {
  let steps = 0;
  const traces = sides.map((turns) => {
    let time;
    const run = trace(turns, overlap, (now) => {
      steps++;
      time = now;
    });
    return { ...run, stop: run.fault ? time : Infinity };
  });
  const stop = Math.min(...traces.map((r) => r.stop));
  const directions = sides.map((turns, i) => {
    let completed = 0;
    const delays = turns
      .map(({ end, duration, ack }, j) => {
        const start = traces[i].starts[j] ?? Infinity;
        if (start + duration + ack < stop) completed++;
        return start < stop ? start - end : Infinity;
      })
      .sort((a, b) => a - b);
    const percentile = (q) => delays[Math.ceil(q * turns.length) - 1];
    return {
      offered: turns.length,
      completed,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
    };
  });
  return { steps, directions, fault: traces.find((r) => r.fault && r.stop === stop)?.fault ?? null };
}

export function frontier(rows) {
  const valid = rows.filter((r) => r.eligible);
  return valid.filter(
    (a) => !valid.some((b) => b.p95 <= a.p95 && b.bytes <= a.bytes && (b.p95 < a.p95 || b.bytes < a.bytes)),
  );
}

export function experiment(period, prepare, overlap, seeds = 100, count = 1800) {
  const totals = [0, 0];
  const worst = [0, 1].map(() => ({ p50: 0, p95: 0, p99: 0 }));
  const faults = {};
  let steps = 0,
    p95 = 0,
    firstFailure;
  for (let seed = 1; seed <= seeds; seed++) {
    const run = duplex(workload(seed, count, period, prepare), overlap);
    if (run.fault) {
      firstFailure ??= { seed, ...run };
      faults[run.fault] = (faults[run.fault] ?? 0) + 1;
    }
    steps += run.steps;
    run.directions.forEach((side, i) => {
      totals[i] += side.completed;
      for (const key of Object.keys(worst[i])) worst[i][key] = Math.max(worst[i][key], side[key]);
      p95 = Math.max(p95, side.p95);
    });
  }
  const eligible = !firstFailure && p95 <= 2500;
  return {
    period,
    prepare,
    overlap,
    seeds,
    count,
    steps,
    totals,
    worst,
    faults,
    firstFailure,
    p95,
    bytes: 1152000 * (overlap ? 2 : 1),
    eligible,
  };
}
