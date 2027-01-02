// The rules page.js must keep, checked by listening. Run: node --test test/extension/page/page.test.mjs
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CUSTOMER, MIC, VOICE, loudness, pcmOf, rmsDb, start, steady, tone, wait } from './stand-in.mjs';

let standIn;
before(async () => { standIn = await start(); });
after(() => standIn.close());

// Each case measures real-time audio. Concurrent contexts can starve one another.
describe('page.js', { concurrency: 1 }, () => {
  const near = (value, wanted, what) => assert.ok(Math.abs(value - wanted) < wanted * 0.2, `${what}: ${value.toFixed(4)}, wanted ${wanted}`);
  const silent = (value, what) => assert.ok(value < 0.0003, `${what}: ${value.toFixed(5)}, wanted silence`);

  function check(name, options, body) {
    test(name, { timeout: 30_000 }, async () => {
      const wa = await standIn.open(options);
      try {
        await body(wa);
        assert.deepEqual(wa.errors, []);
      } finally {
        await wa.context.close();
      }
    });
  }

  check('the customer hears the owner, then only the translation, then the owner again', {}, async (wa) => {
    await wa.connected();
    near(steady(await wa.hear('customer'), MIC), 0.3, 'owner while off');

    await wa.run(() => { wa.customer.length = 0; });
    await wa.tell('translate', { on: true });
    await wait(400);
    const change = await wa.run(() => wa.customer.flat());
    // Once the owner's voice starts to go it is gone within 20 ms.
    const blocks = Array.from({ length: Math.floor(change.length / 160) }, (_, i) => Math.max(...change.slice(i * 160, i * 160 + 160)));
    const falling = blocks.findIndex((peak) => peak < 0.25);
    assert.ok(falling > 0 && blocks.slice(falling + 2).every((peak) => peak < 0.003), `leaked: ${blocks.map((b) => b.toFixed(3))}`);

    silent(loudness(await wa.hear('customer'), MIC), 'owner while on');
    await wa.voice('customer', 't1', tone(VOICE, 1));
    await wait(300);
    const translated = await wa.hear('customer');
    near(steady(translated, VOICE), 0.4, 'translation');
    silent(loudness(translated, MIC), 'owner under a translation');
    silent(loudness(await wa.run(() => wa.owner.flat().slice(-4000)), VOICE), "the owner's own translation in their ears");

    await wa.tell('translate', { on: false });
    await wait(200);
    const back = await wa.hear('customer');
    near(steady(back, MIC), 0.3, 'owner after off');
    silent(loudness(back, VOICE), 'translation after off');
    assert.equal(await wa.run(() => wa.opened), 1);
  });

  check("silence between translations doesn't look like a broken microphone", {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wait(200);
    const heard = await wa.hear('customer', 1000);
    for (let i = 0; i + 1600 <= heard.length; i += 1600) {
      const db = rmsDb(heard.slice(i, i + 1600));
      assert.ok(db > -72 && db < -64, `${db} dBFS`);
    }
  });

  check('the track passes for the real microphone, and gives it back', {}, async (wa) => {
    const track = await wa.run(async () => {
      const t = (await wa.capture()).getAudioTracks()[0];
      const real = wa.real[0];
      return { ours: t !== real, label: t.label === real.label && t.label, settings: t.getSettings(), realSettings: real.getSettings(), muted: t.muted };
    });
    assert.ok(track.ours && track.label);
    assert.deepEqual(track.settings, track.realSettings);
    assert.equal(track.muted, false);
    const stopped = await wa.run(() => {
      wa.stream.getTracks().forEach((t) => t.stop());
      return [wa.stream.getAudioTracks()[0].readyState, wa.real[0].readyState];
    });
    assert.deepEqual(stopped, ['ended', 'ended']);
  });

  check('an unplugged microphone ends the track, and a new one works', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    const ended = await wa.run(async () => {
      const track = wa.stream.getAudioTracks()[0];
      const event = new Promise((resolve) => track.addEventListener('ended', () => resolve(track.readyState)));
      wa.real[0].stop();
      wa.real[0].dispatchEvent(new Event('ended'));
      return event;
    });
    assert.equal(ended, 'ended');
    // Off a device that says nothing, as when the call window closes
    await wa.run(() => wa.capture());
    const quietly = await wa.run(async () => {
      const track = wa.stream.getAudioTracks()[0];
      const event = new Promise((resolve) => track.addEventListener('ended', () => resolve(true)));
      wa.real[1].stop();
      return event;
    });
    assert.equal(quietly, true);
    await wa.run(() => wa.capture());
    silent(loudness(await wa.hear('customer'), MIC), 'owner on the new microphone');
    await wa.voice('customer', 't', tone(VOICE, 1));
    await wait(200);
    near(steady(await wa.hear('customer'), VOICE), 0.4, 'translation on the new microphone');
  });

  check('switching devices opens the new microphone before the old one stops', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wa.voice('customer', 't', tone(VOICE, 2));
    await wa.run(async () => {
      const old = wa.stream;
      await wa.capture();
      old.getTracks().forEach((t) => t.stop());
    });
    await wait(150);
    await wa.forget();
    const heard = await wa.hear('customer', 400);
    near(steady(heard, VOICE), 0.4, 'translation');
    silent(loudness(heard, MIC), 'owner');
    assert.deepEqual(await wa.run(() => wa.real.map((t) => t.readyState)), ['ended', 'live']);
    const frames = (await wa.said('audio')).filter((m) => m.from === 'owner');
    assert.ok(frames.length >= 8 && frames.length <= 13, `${frames.length} owner frames in 400 ms`);
  });

  check('voice notes, cameras and refusals are left alone', {}, async (wa) => {
    const result = await wa.run(async () => {
      const note = await navigator.mediaDevices.getUserMedia({ audio: true });
      const camera = await navigator.mediaDevices.getUserMedia({ video: true });
      const refused = await navigator.mediaDevices.getUserMedia({ audio: { sampleRate: 16000, deviceId: { exact: 'gone' } } }).catch((e) => e);
      const both = await navigator.mediaDevices.getUserMedia({ audio: { sampleRate: 16000 }, video: true });
      return {
        note: note.getAudioTracks()[0] === wa.real[0],
        camera: camera.getTracks().length,
        refused: refused.name,
        both: both.getTracks().map((t) => t.kind),
      };
    });
    assert.deepEqual(result, { note: true, camera: 1, refused: 'OverconstrainedError', both: ['audio', 'video'] });
    assert.deepEqual(await wa.said('call'), []);
    assert.deepEqual(await wa.said('level'), []);
  });

  check('a microphone allowed during the call is ours too', {}, async (wa) => {
    const ours = await wa.run(async () => {
      wa.setCall('call-1', 6);
      return (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0] !== wa.real[0];
    });
    assert.equal(ours, true);
  });

  check('sends both voices at 16 kHz only while on, connected and not muted', {}, async (wa) => {
    await wa.run(async () => { wa.setCall('call-1', 1); await wa.capture(); await wa.play(); });
    await wa.tell('translate', { on: true });
    await wait(300);
    assert.deepEqual(await wa.said('audio'), [], 'while ringing');
    await wa.run(() => wa.setState(6));
    await wait(200);
    await wa.forget();
    await wait(500);
    const audio = await wa.said('audio');
    for (const [from, hertz, level] of [['owner', MIC, 0.3], ['customer', CUSTOMER, 0.3]]) {
      const frames = audio.filter((m) => m.from === from);
      assert.ok(frames.length >= 10 && frames.length <= 15, `${frames.length} ${from} frames`);
      assert.ok(frames.every((m) => pcmOf([m]).length === 640));
      near(steady(pcmOf(frames), hertz), level, from);
    }
    const levels = await wa.said('level');
    assert.ok(levels.length >= 6 && levels.length <= 10, `${levels.length} levels`);
    assert.ok(levels.every((m) => m.value > 0.8 && m.value <= 1));
    assert.ok(levels.every((m) => m.who === 'owner' || m.who === 'customer'), 'the popup is told who is speaking');

    await wa.run(() => wa.mute(true));
    await wait(100);
    await wa.forget();
    await wait(300);
    assert.deepEqual([...new Set((await wa.said('audio')).map((m) => m.from))], ['customer'], 'muted');

    await wa.run(() => wa.mute(undefined));
    await wait(100);
    await wa.forget();
    await wait(300);
    assert.ok((await wa.said('audio')).some((m) => m.from === 'owner'), 'a mute that cannot be read does not silence the owner');
    await wait(2100);
    assert.equal((await wa.said('debug')).at(-1).stats.muteRead, 'unreadable');

    await wa.tell('translate', { on: false });
    await wait(100);
    await wa.forget();
    await wait(300);
    assert.deepEqual(await wa.said('audio'), [], 'off');
  });

  check('a translation for the owner: only in their ears, over a quieter customer, with their microphone still heard', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wait(200);
    near(steady(await wa.hear('owner'), CUSTOMER), 0.3, 'customer');
    await wa.forget();
    const speech = tone(VOICE, 1.2);
    await wa.voice('owner', 'o1', speech.slice(0, 14400), 24000, false);
    await wa.voice('owner', 'o1', speech.slice(14400), 24000, false);
    await wa.voice('owner', 'o1', new Int16Array(0), 24000, true);
    await wait(250);
    const [owner, customer] = await Promise.all([wa.hear('owner', 500), wa.hear('customer', 500)]);
    near(steady(owner, VOICE), 0.4, 'translation');
    near(steady(owner, CUSTOMER), 0.09, 'customer under it');
    silent(loudness(customer, VOICE), 'translation in the customer direction');
    assert.deepEqual(await wa.said('voice-end'), []);
    await wait(300);
    // The owner may talk over it: the translator drops an echo of the translation itself.
    const held = (await wa.said('audio')).filter((m) => m.from === 'owner');
    assert.ok(held.length > 5, `${held.length} owner frames during it`);
    await wait(900);
    const [end, ...more] = await wa.said('voice-end');
    assert.deepEqual([end.to, end.id, more], ['owner', 'o1', []]);
    near(steady(await wa.hear('owner'), CUSTOMER), 0.3, 'customer afterwards');
    assert.ok((await wa.said('audio')).filter((m) => m.from === 'owner').length > held.length);
  });

  check('voices play one after another without a gap, and stop drops them', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wait(200);
    await wa.run(() => { wa.customer.length = 0; });
    const speech = tone(VOICE, 0.6);
    for (let i = 0; i < 6; i++) await wa.voice('customer', i < 3 ? 'a' : 'b', speech.slice(i * 2400, i * 2400 + 2400), 24000, i % 3 === 2);
    await wait(1100);
    const heard = await wa.run(() => wa.customer.flat());
    const first = heard.findIndex((s) => Math.abs(s) > 0.1);
    for (let i = 0; i < 28; i++) {
      const at = first + i * 320;
      assert.ok(Math.max(...heard.slice(at, at + 320)) > 0.35, `gap ${i * 20} ms into it`);
    }
    const ends = await wa.said('voice-end');
    assert.deepEqual(ends.map((m) => m.id), ['a', 'b']);
    assert.ok(Math.abs(ends[1].at - ends[0].at - 300) < 60);

    await wa.forget();
    await wa.voice('customer', 'c', tone(VOICE, 3));
    await wait(300);
    await wa.tell('stop');
    await wait(100);
    silent(loudness(await wa.hear('customer'), VOICE), 'after stop');
    await wa.voice('customer', 'd', tone(VOICE, 0.2));
    await wait(500);
    assert.deepEqual((await wa.said('voice-end')).map((m) => m.id), ['d']);
  });

  check('a voice for the customer waits while they could not hear it', {}, async (wa) => {
    await wa.run(async () => { wa.setCall('call-1', 6); await wa.play(); });
    await wa.tell('translate', { on: true });
    await wa.voice('customer', 'greeting', tone(VOICE, 0.6));
    await wait(900);
    assert.deepEqual(await wa.said('voice-end'), [], 'no microphone yet');
    await wa.run(() => wa.capture());
    await wait(250);
    await wa.run(() => wa.mute(true));
    await wait(800);
    assert.deepEqual(await wa.said('voice-end'), [], 'muted in the middle');
    silent(loudness(await wa.hear('customer'), VOICE), 'muted');
    await wa.run(() => { wa.customer.length = 0; wa.mute(false); });
    await wait(800);
    assert.deepEqual((await wa.said('voice-end')).map((m) => m.id), ['greeting']);
    const rest = (await wa.run(() => wa.customer.flat())).filter((s) => Math.abs(s) > 0.02).length / 16000;
    assert.ok(rest > 0.2 && rest < 0.55, `${rest} s played after unmuting`);
  });

  check('follows WhatsApp from the speaker to an audio element and to a new context, in the middle of a voice', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wa.voice('owner', 'long', tone(VOICE, 3));
    await wait(300);
    near(steady(await wa.hear('owner', 300), VOICE), 0.4, 'direct');
    await wa.run(() => { wa.playback.node.disconnect(); return wa.route('element'); });
    await wait(300);
    const element = await wa.hear('owner', 300);
    near(steady(element, VOICE), 0.4, 'translation in the element');
    near(steady(element, CUSTOMER), 0.09, 'customer in the element');
    await wa.run(async () => { await wa.stopPlayback(); await wa.play(); });
    await wait(300);
    const recreated = await wa.hear('owner', 300);
    near(steady(recreated, VOICE), 0.4, 'translation in the new context');
    near(steady(recreated, CUSTOMER), 0.09, 'customer in the new context');
    await wa.forget();
    await wait(300);
    near(steady(pcmOf((await wa.said('audio')).filter((m) => m.from === 'customer')), CUSTOMER), 0.3, 'customer sent');
    await wait(1500);
    assert.deepEqual((await wa.said('voice-end')).map((m) => m.id), ['long']);
  });

  check("WhatsApp's ScriptProcessor playback works too, and its other sounds are not touched", {}, async (wa) => {
    await wa.run(async () => { wa.setCall('call-1', 6); await wa.capture(); await wa.play({ route: 'script' }); });
    await wa.tell('translate', { on: true });
    await wait(200);
    await wa.forget();
    await wait(400);
    near(steady(pcmOf((await wa.said('audio')).filter((m) => m.from === 'customer')), CUSTOMER), 0.3, 'customer');
    await wa.run(() => wa.stopPlayback());
    await wa.forget();
    await wa.run(async () => {
      const ctx = new AudioContext();
      await ctx.audioWorklet.addModule(wa.moduleUrl);
      new AudioWorkletNode(ctx, 'something-else').connect(ctx.destination);
      ctx.createScriptProcessor(4096, 1, 1).connect(ctx.destination);
      new OscillatorNode(ctx).connect(ctx.createMediaStreamDestination());
    });
    await wait(300);
    assert.deepEqual((await wa.said('audio')).filter((m) => m.from === 'customer'), []);
  });

  check('changing the sample rate adds no false tones', {}, async (wa) => {
    await wa.run(async () => { wa.setCall('call-1', 6); await wa.capture(); await wa.play({ sampleRate: 48000, hertz: [900, 10000] }); });
    await wa.tell('translate', { on: true });
    await wait(200);
    await wa.forget();
    await wait(400);
    const customer = pcmOf((await wa.said('audio')).filter((m) => m.from === 'customer'));
    near(steady(customer, 900), 0.3, '900 Hz');
    silent(loudness(customer, 6000), '10 kHz folded to 6 kHz');

    await wa.run(async () => { await wa.stopPlayback(); await wa.play({ hertz: [100] }); });
    await wa.voice('owner', 'v', tone([1000, 10000], 1));
    await wait(300);
    const owner = await wa.hear('owner');
    near(steady(owner, 1000), 0.4, '1 kHz of a 24 kHz voice');
    silent(loudness(owner, 6000), 'its 10 kHz folded to 6 kHz');
  });

  check('says when a call rings, connects, is muted, is replaced and ends', {}, async (wa) => {
    await wa.tell('hello');
    await wa.run(async () => { wa.setCall('A', 3); await wa.capture(); await wa.play(); wa.setState(6); });
    await wa.tell('translate', { on: true });
    await wait(100);
    await wa.run(() => { wa.mute(true); wa.calls.activeCall.id = 'A2'; wa.mute(false); });
    await wa.run(() => { wa.setCall('B', 1); });
    await wait(100);
    near(steady(await wa.hear('customer'), MIC), 0.3, 'owner in the next call');
    await wa.tell('translate', { on: true });
    await wa.run(() => wa.setState(6));
    await wait(100);
    silent(loudness(await wa.hear('customer'), MIC), 'owner once it is translated');
    await wa.run(() => { wa.endCall(); });
    await wa.tell('translate', { on: true }); // too late
    await wait(200);
    assert.deepEqual((await wa.said('call')).map((m) => [m.state, m.id, m.muted]), [
      ['none', null, false],
      ['ringing', 'A', false], ['connected', 'A', false], ['connected', 'A', true], ['connected', 'A', false],
      ['none', null, false],
      ['ringing', 'B', false], ['connected', 'B', false],
      ['none', null, false],
    ]);
    near(steady(await wa.hear('customer'), MIC), 0.3, 'owner in a microphone kept for the next call');
    await wa.forget();
    await wait(200);
    assert.deepEqual(await wa.run(() => wa.said), []);
  });

  check('says who the call is with, as far as WhatsApp does', {}, async (wa) => {
    await wa.run(() => {
      wa.chats['91@c.us'] = { id: { _serialized: '12@lid' }, formattedTitle: 'Asha' };
      wa.setCall('A', 6, false, { peerJid: '91@c.us', isGroup: false, isVideo: true });
    });
    await wait(100);
    await wa.run(() => wa.setCall('B', 6, false, { peerJid: '92@c.us' }));
    await wait(100);
    await wa.run(() => wa.setCall('C', 6));
    await wait(100);
    const peers = (await wa.said('call')).filter((m) => m.state === 'connected').map((m) => [m.id, m.peer]);
    assert.deepEqual(Object.fromEntries(peers), {
      A: { id: '12@lid', name: 'Asha', group: false, video: true }, // the chat's own id, which voice messages use
      B: { id: '92@c.us', name: '', group: false, video: false },
      C: undefined,
    });
  });

  check('keeps who the call is with out of the diagnostics', {}, async (wa) => {
    await wa.run(() => {
      wa.chats['919800000001@c.us'] = { id: { _serialized: '919800000001@c.us' }, formattedTitle: 'Asha' };
      wa.setCall('A', 6, false, { peerJid: '919800000001@c.us' });
    });
    for (let i = 0; i < 60 && !(await wa.said('debug')).length; i++) await wait(100);
    assert.equal((await wa.said('call')).at(-1).peer.name, 'Asha', 'the call is known');
    const sent = JSON.stringify(await wa.said('debug'));
    assert.match(sent, /"state":"connected"/);
    assert.doesNotMatch(sent, /919800000001|Asha|"peer"/);
  });

  check("without WhatsApp's call list, an open microphone and playback mean a call", { module: false }, async (wa) => {
    await wa.run(async () => { await wa.capture(); await wa.play(); });
    await wa.tell('translate', { on: true });
    await wait(200);
    silent(loudness(await wa.hear('customer'), MIC), 'owner');
    await wa.run(async () => { wa.stream.getTracks().forEach((t) => t.stop()); await wa.stopPlayback(); });
    await wait(100);
    const [connected, over] = await wa.said('call');
    assert.deepEqual([connected.state, over.state, over.id], ['connected', 'none', null]);
    assert.equal(connected.id, null);
    assert.equal(connected.muted, false);
    assert.ok((await wa.said('audio')).some((m) => m.from === 'owner'));
  });

  check('says so when WhatsApp ends up with the real microphone', {}, async (wa) => {
    await wa.run(async () => {
      wa.setCall('A', 6);
      const { createMediaStreamSource } = AudioContext.prototype;
      AudioContext.prototype.createMediaStreamSource = () => { throw new Error('broken'); };
      wa.stream = await navigator.mediaDevices.getUserMedia(wa.constraints);
      AudioContext.prototype.createMediaStreamSource = createMediaStreamSource;
    });
    await wait(50);
    assert.equal((await wa.said('call')).at(-1).raw, true);
    assert.equal(await wa.run(() => wa.stream.getAudioTracks()[0] === wa.real.at(-1)), true);
    await wa.run(async () => { const old = wa.stream; await wa.capture(); old.getTracks().forEach((t) => t.stop()); });
    await wait(1100);
    assert.equal((await wa.said('call')).at(-1).raw, false);
  });

  // The owner's voice goes to WhatsApp through our own context. This keeps a hold of it, to pause it.
  const holdMixer = (wa) => wa.run(() => {
    const create = AudioContext.prototype.createMediaStreamDestination;
    AudioContext.prototype.createMediaStreamDestination = function () {
      wa.mixer ??= this;
      return create.call(this);
    };
  });

  check('paused audio starts again, and what was waiting to be said is dropped', {}, async (wa) => {
    await holdMixer(wa);
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wa.voice('customer', 'old', tone(VOICE, 3), 24000, false);
    await wait(300);
    near(steady(await wa.hear('customer'), VOICE), 0.4, 'translation');
    await wa.run(() => wa.mixer.suspend());
    await wait(300);
    assert.equal(await wa.run(() => wa.mixer.state), 'running');
    silent(loudness(await wa.hear('customer'), VOICE), 'old speech after the pause');
    await wa.voice('customer', 'old', tone(VOICE, 0.5));
    await wait(200);
    silent(loudness(await wa.hear('customer'), VOICE), 'the rest of the old line');
    await wa.voice('customer', 'new', tone(VOICE, 1));
    await wait(200);
    near(steady(await wa.hear('customer'), VOICE), 0.4, 'the next line');
    assert.ok((await wa.said('voice-lost')).length, 'says a line was lost');
    assert.ok((await wa.said('call')).every((m) => !m.stuck));
  });

  check('audio that will not start is reported, and Off brings the voice back once it does', {}, async (wa) => {
    await holdMixer(wa);
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wa.run(async () => {
      wa.mixer.resume = () => Promise.reject(new Error('not allowed'));
      await wa.mixer.suspend();
    });
    await wa.voice('customer', 'during', tone(VOICE, 1));
    await wa.tell('translate', { on: false });
    await wait(2300);
    assert.equal((await wa.said('call')).at(-1).stuck, true);
    await wa.run(() => { delete wa.mixer.resume; });
    await wait(800);
    assert.equal((await wa.said('call')).at(-1).stuck, false);
    const back = await wa.hear('customer');
    near(steady(back, MIC), 0.3, 'owner');
    silent(loudness(back, VOICE), 'speech from during the pause');
  });

  check('a voice note recorded while it rings keeps the voice, a call microphone does not', {}, async (wa) => {
    await wa.run(() => wa.setCall('A', 3));
    await wa.tell('translate', { on: true });
    // Plain audio uses Chrome's automatic gain control. Compare with the actual microphone
    // in the same time window, since its gain can differ from the test file's amplitude.
    await wa.run(async () => {
      await wa.capture(navigator.mediaDevices, { audio: true });
      wa.reference = [];
      wa.referenceNode = new AudioWorkletNode(wa.captureContext, 'recorder', { numberOfOutputs: 0 });
      wa.referenceNode.port.onmessage = (e) => wa.reference.push(e.data);
      wa.referenceSource = wa.captureContext.createMediaStreamSource(new MediaStream([wa.real[0]]));
      wa.referenceSource.connect(wa.referenceNode);
    });
    await wait(200);
    await wa.run(() => { wa.reference.length = wa.customer.length = 0; });
    await wait(400);
    const [raw, note] = await wa.run(() => {
      wa.referenceSource.disconnect();
      return [wa.reference.flat(), wa.customer.flat()];
    });
    const input = steady(raw, MIC);
    assert.ok(input > 0.1, 'the test microphone must be audible');
    near(steady(note, MIC), input, 'owner in a voice note');
    await wa.run(() => wa.capture());
    await wait(200);
    silent(loudness(await wa.hear('customer'), MIC), 'owner in the call');
  });

  check('ticks are for the owner', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    await wait(100);
    for (const [kind, hertz] of [['check_number', 740], ['alert', 392]]) {
      const heard = Promise.all([wa.hear('owner', 350), wa.hear('customer', 350)]);
      await wa.tell('tick', { kind });
      const [owner, customer] = await heard;
      assert.ok(owner.some((_, i) => i % 400 === 0 && loudness(owner.slice(i, i + 800), hertz) > 0.03), kind);
      silent(loudness(customer, hertz), `${kind} in the customer direction`);
    }
  });

  check('the call windows use the same microphone mix', {}, async (wa) => {
    await wa.connected();
    await wa.tell('translate', { on: true });
    for (const address of ['', '/call/popout?x=1']) {
      const [popup] = await Promise.all([wa.context.waitForEvent('page'), wa.run((a) => { wa.popup = window.open(a, '', 'popup'); }, address)]);
      await popup.waitForLoadState();
      await wa.run(() => wa.capture(wa.popup.navigator.mediaDevices));
      await wait(200);
      silent(loudness(await wa.hear('customer'), MIC), `owner through ${address || 'about:blank'}`);
      await wa.voice('customer', 'p', tone(VOICE, 0.6));
      await wait(200);
      near(steady(await wa.hear('customer'), VOICE), 0.4, 'translation');
      await popup.close();
      await wait(1200);
      assert.equal(await wa.run(() => wa.stream.getAudioTracks()[0].readyState), 'ended', 'when the window closes');
    }
    await wa.run(() => { document.onclick = async () => { wa.pip = await documentPictureInPicture.requestWindow(); }; });
    await wa.page.mouse.click(5, 5);
    await wa.page.waitForFunction(() => wa.pip);
    await wa.run(() => wa.capture(wa.pip.navigator.mediaDevices));
    await wait(200);
    silent(loudness(await wa.hear('customer'), MIC), 'owner through picture-in-picture');
  });
});
