import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, tone, wait, loudness, VOICE } from '../../test/extension/page/stand-in.mjs';

test('suspended mixer hands the sender its real microphone and does not resume old speech', { timeout: 30000 }, async () => {
  const standIn = await start();
  let wa;
  try {
    wa = await standIn.open();
    await wa.run(() => {
      const create = AudioContext.prototype.createMediaStreamDestination;
      AudioContext.prototype.createMediaStreamDestination = function (...args) {
        window.testMixer ??= this;
        return create.apply(this, args);
      };
    });
    await wa.connected();
    await wa.run(() => {
      window.testPc = new RTCPeerConnection();
      window.testSender = testPc.addTrack(wa.stream.getAudioTracks()[0], wa.stream);
    });
    await wa.tell('translate', { on: true });
    await wait(100);
    await wa.voice('customer', 'old', tone(VOICE, 3));
    await wait(150);
    await wa.run(() => testMixer.suspend());
    await wa.page.waitForFunction(() => testSender.track === wa.real[0]);
    assert.ok((await wa.said('safety-stop')).length);
    await wa.run(() => { wa.stream.getAudioTracks()[0].enabled = false; });
    assert.equal(await wa.run(() => testSender.track.enabled), false, 'muting the old track mutes the handed-back track');
    await wa.run(() => { wa.mute(true); wa.stream.getAudioTracks()[0].enabled = true; });
    assert.equal(await wa.run(() => testSender.track.enabled), false, 'call mute prevents re-enabling the raw track');
    await wa.run(() => wa.mute(false));
    assert.equal(await wa.run(() => testSender.track.enabled), true);
    await wa.run(() => testMixer.resume());
    await wait(150);
    const samples = await wa.hear('customer', 300);
    assert.ok(loudness(samples, VOICE) < 0.01, 'queued translation must not resume');
  } finally {
    if (wa) await wa.context.close();
    await standIn.close();
  }
});

test('suspended speaker leaves the healthy mixer on the sender', { timeout: 30000 }, async () => {
  const standIn = await start();
  let wa;
  try {
    wa = await standIn.open();
    await wa.connected();
    await wa.run(() => { window.testPc = new RTCPeerConnection(); window.testSender = testPc.addTrack(wa.stream.getAudioTracks()[0], wa.stream); });
    await wa.tell('translate', { on: true });
    await wait(100);
    await wa.run(() => wa.playback.ctx.suspend());
    await wa.page.waitForFunction(() => wa.said.some(m => m.type === 'safety-stop'));
    assert.equal(await wa.run(() => testSender.track === wa.stream.getAudioTracks()[0]), true);
  } finally {
    if (wa) await wa.context.close();
    await standIn.close();
  }
});

test('already muted call remains muted on mixer handback', { timeout: 30000 }, async () => {
  const standIn = await start();
  let wa;
  try {
    wa = await standIn.open();
    await wa.run(() => {
      const create = AudioContext.prototype.createMediaStreamDestination;
      AudioContext.prototype.createMediaStreamDestination = function (...args) { window.testMixer ??= this; return create.apply(this, args); };
    });
    await wa.connected();
    await wa.run(() => { window.testPc = new RTCPeerConnection(); window.testSender = testPc.addTrack(wa.stream.getAudioTracks()[0], wa.stream); });
    await wa.tell('translate', { on: true });
    await wait(100);
    await wa.run(() => { wa.mute(true); return testMixer.suspend(); });
    await wa.page.waitForFunction(() => testSender.track === wa.real[0]);
    assert.equal(await wa.run(() => testSender.track.enabled), false);
  } finally {
    if (wa) await wa.context.close();
    await standIn.close();
  }
});

test('oversized playback backlog stops translation', { timeout: 30000 }, async () => {
  const standIn = await start();
  let wa;
  try {
    wa = await standIn.open();
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wait(100);
    await wa.voice('customer', 'large', tone(VOICE, 9));
    await wa.page.waitForFunction(() => wa.said.some(m => m.type === 'safety-stop'));
    const samples = await wa.hear('customer', 300);
    assert.ok(loudness(samples, VOICE) < 0.01);
  } finally {
    if (wa) await wa.context.close();
    await standIn.close();
  }
});
