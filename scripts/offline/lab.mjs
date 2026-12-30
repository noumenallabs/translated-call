import { verify } from './control.mjs';
import { experiment, frontier } from './experiment.mjs';

const control = verify();
if (control.fault) throw Error(JSON.stringify(control));
const mutants = Object.fromEntries(
  ['dual', 'partial', 'duplicate', 'route', 'stale', 'frozen'].map((m) => [m, verify(m)]),
);
if (Object.values(mutants).some((x) => !x.fault)) throw Error('Mutation survived');
const simulations = [];
for (const period of [4000, 2000]) {
  for (const prepare of [1700, 1500, 1450]) {
    for (const overlap of [false, true]) simulations.push(experiment(period, prepare, overlap));
  }
}
const reference = simulations.filter((x) => x.period === 4000);
console.log(
  JSON.stringify(
    { control, mutants, simulations, simulatedFrontier: frontier(reference) },
    (_, value) => (value === Infinity ? 'missed' : value),
    2,
  ),
);
