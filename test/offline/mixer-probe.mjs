// Diagnostic for ADR 006. Only the local stand-in, a fake mic and generated tones.
import assert from 'node:assert/strict';
import { MIC, VOICE, start, steady, tone, wait } from '../extension/page/stand-in.mjs';

const server = await start();
try {
  const call = await server.open();
  await call.run(() => {
    // Observe the first outgoing destination, without changing the routing.
    const create = AudioContext.prototype.createMediaStreamDestination;
    AudioContext.prototype.createMediaStreamDestination = function () {
      const out = create.call(this);
      wa.mixer ??= this;
      return out;
    };
  });
  await call.connected();
  const sample = async () => {
    const pcm = await call.hear('customer', 400);
    assert.ok(pcm.length >= 3200, 'stand-in receiver stopped collecting samples');
    return { mic: steady(pcm, MIC), voice: steady(pcm, VOICE) };
  };
  const ordinary = await sample();
  assert.ok(ordinary.mic > 0.2);
  await call.tell('translate', { on: true });
  await call.voice('customer', 'probe', tone(VOICE, 3));
  const active = await sample();
  assert.ok(active.voice > 0.2 && active.mic < 0.01);
  const suspend = () => call.run(async () => {
    await wa.mixer.suspend();
    return wa.mixer.currentTime;
  });
  const before = await suspend();
  await wait(1800); // longer than the proposed 1.5 s lease
  const advance = await call.run(() => wa.mixer.currentTime) - before;
  await call.run(() => wa.mixer.resume());
  const resumed = await sample();

  await suspend();
  await call.tell('translate', { on: false });
  await wait(200);
  const stoppedWhileSuspended = await sample();
  await call.run(() => wa.mixer.resume());
  const recovered = await sample();
  assert.deepEqual(call.errors, []);
  console.log(JSON.stringify({
    browser: call.page.context().browser().version(), ordinary, active,
    suspendedClockAdvanceSeconds: advance, resumed, stoppedWhileSuspended, recovered,
    staleVoiceAfterPause: resumed.voice > 0.01,
    missingMicAfterStop: stoppedWhileSuspended.mic < ordinary.mic / 2,
  }, null, 2));
} finally {
  await server.close();
}
