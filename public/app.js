/*
 * Padma Silks — Stylist Console client controller (vanilla ES module, no build step).
 * Protocol matches src/server.ts + src/session.ts per docs/SPEC.md v1.2.
 *
 * PRIVACY: NEVER persist transcripts, shopper names, or audio to localStorage/sessionStorage.
 * Only audio device labels & IDs are persisted (via audio.js).
 */

import {
  ConsoleAudioEngine,
  loadSavedDevices,
  resolveDeviceId,
  saveDeviceSelection,
} from '/audio.js';
import { WhatsAppBridge } from '/bridge.js';
import {
  copyCardImageToClipboard,
  downloadCardBlob,
  formatINR,
  renderProductCardBlob,
  renderProductCardCanvas,
  resolveSilkColor,
} from '/cards.js';

const STATE_LABELS = {
  ready: 'तैयार — नमस्ते दबाएँ',
  idle: 'तैयार — नमस्ते दबाएँ',
  greeting: 'नमस्ते चल रहा है',
  listening: 'सुन रहे हैं',
  shopper_speaking: 'वो बोल रही हैं',
  translating: 'अनुवाद हो रहा है',
  playing_to_shopper: 'वो सुन रही हैं',
  speaking_to_shopper: 'वो सुन रही हैं',
  speaking_to_stylist: 'ग्राहक की आवाज़ सुन रहे हैं',
  your_turn: 'आपकी बारी',
  paused: 'रुका हुआ',
  ended: 'कॉल समाप्त',
  reconnecting: 'दोबारा जुड़ रहे हैं',
};

const ACTIVE_STATES = new Set([
  'shopper_speaking',
  'translating',
  'playing_to_shopper',
  'speaking_to_shopper',
  'speaking_to_stylist',
  'greeting',
]);

const FLAG_LABELS = {
  check_number: { text: 'संख्या जाँचें', cls: 'pill-warn' },
  say_again: { text: 'दोबारा सुनने को कहा', cls: 'pill-info' },
  loop_dropped: { text: 'ऑडियो लूप', cls: 'pill-danger' },
  failed: { text: 'अनुवाद विफल', cls: 'pill-danger' },
  voice_failed: { text: 'आवाज़ विफल', cls: 'pill-danger' },
  fallback: { text: 'फॉलबैक', cls: 'pill-neutral' },
};

const DEFAULT_GREETING_TEMPLATE =
  "నమస్కారం {name} గారు. నేను {store} నుండి మాట్లాడుతున్నాను. మా స్టైలిస్ట్ హిందీలో మాట్లాడతారు, ఈ కంప్యూటర్ గొంతు మీకు తెలుగులో చెబుతుంది. మీ మాటలు అనువాదం కోసం మాత్రమే వాడతాం, ఎక్కడా దాచి ఉంచం. ఏదైనా మళ్ళీ వినాలంటే 'మళ్ళీ చెప్పండి' అనండి.";

const DEFAULT_THANK_YOU =
  'ధన్యవాదాలు అండీ! మీరు చూసిన చీరల వివరాలు ఇక్కడ పంపిస్తున్నాము. ఏదైనా సందేహం ఉంటే ఇదే చాట్‌లో తెలియజేయండి.';

const appState = {
  sessionToken: null,
  mockMode: false,
  store: null,
  devices: { inputs: [], outputs: [], setSinkIdSupported: true },
  selftestPassed: false,

  // Active call state (memory only — wiped on call.end / New call)
  ws: null,
  wsConnected: false,
  wsReconnecting: false,
  wsAttempt: 0,
  wsReconnectTimer: null,
  wsPingTimer: null,
  wsPlannedReconnectTimer: null,
  wsOpenedAtMs: 0,
  lastPongRttMs: null,
  pendingReconnectFlush: false,
  intentionalWsClose: false,

  callId: null,
  callActive: false,
  callStartedAtMs: 0,
  elapsedTimer: null,
  shopperName: '',
  shopperGender: 'female',
  stylistGender: 'female',
  greetingDone: false,
  greetingPlayEndMs: 0,
  greetingFallbackTimer: null,
  paused: false,
  duckOriginal: true,
  hearWhatSheHears: false,
  lastState: 'ready',

  turns: [],            // last 20 shown in transcript
  contextTurns: [],     // last 3 kept for planned 55-min reconnect
  selectedProductIds: new Set(),
  showAllCards: false,
  lowerThirdTimer: null,
  noticeTimer: null,
  lastSummary: null,
  toastTimer: null,
};

const $ = (id) => document.getElementById(id);

const AUTO_DEVICE = '';
const bridge = new WhatsAppBridge();

const audio = new ConsoleAudioEngine({
  bridge,
  onAudioChunk: (chunk) => {
    if (!appState.callActive || appState.paused) return;
    sendWs({
      type: 'audio.chunk',
      direction: chunk.direction,
      seq: chunk.seq,
      sampleRate: chunk.sampleRate,
      pcmBase64: chunk.pcmBase64,
    });
  },
  onLevels: ({ shopper, stylist }) => {
    const sBar = $('meter-shopper-live');
    const stBar = $('meter-stylist-live');
    if (sBar) sBar.style.width = `${Math.round(shopper * 100)}%`;
    if (stBar) stBar.style.width = `${Math.round(stylist * 100)}%`;
  },
  onSilentAlarm: (active) => {
    const banner = $('silent-alarm-banner');
    if (!banner) return;
    banner.classList.toggle('hidden', !active);
    if (active) {
      void audio.playTick('alarm');
    }
  },
  onMicGateChange: (gated) => {
    const pill = $('live-mic-gate-pill');
    if (pill) pill.classList.toggle('hidden', !gated);
  },
});

/* ---------------- Utilities ---------------- */

function showToast(msg, ms = 2400) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function showScreen(screenId) {
  for (const el of document.querySelectorAll('.screen')) {
    el.classList.toggle('hidden', el.id !== screenId);
  }
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/* Highlight every number / ₹ price / decimal / unit digit run inside Telugu text */
function highlightDigitsHtml(text) {
  const safe = escapeHtml(text);
  // Matches ₹18,500, 18,500, 5.5, 4-5, etc.
  return safe.replace(
    /(₹\s*[\d,]+(?:\.\d+)?|[\d]+(?:[,–-][\d]+)*(?:\.\d+)?)/g,
    '<mark class="num-pill">$1</mark>',
  );
}

function renderFlagPills(flags = []) {
  if (!Array.isArray(flags) || flags.length === 0) return '';
  return flags
    .map((f) => {
      const def = FLAG_LABELS[f] || { text: f, cls: 'pill-neutral' };
      return `<span class="pill ${def.cls}">${escapeHtml(def.text)}</span>`;
    })
    .join('');
}

function extractUrlToken() {
  const m = window.location.pathname.match(/^\/s\/([^/?#]+)/);
  if (m) return decodeURIComponent(m[1]);
  const params = new URLSearchParams(window.location.search);
  return params.get('token') || '';
}

function authHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (appState.sessionToken) {
    h.Authorization = `Bearer ${appState.sessionToken}`;
  }
  return h;
}

function updateStoreBrand() {
  const name = appState.store?.name || 'Padma Silks';
  for (const el of document.querySelectorAll('[data-store-name]')) {
    el.textContent = name;
  }
  updateGreetingPreview();
}

function updateGreetingPreview() {
  const name = ($('shopper-name')?.value || '').trim();
  const storeName = appState.store?.name || 'Padma Silks';
  const tpl = appState.store?.greetingTemplate || DEFAULT_GREETING_TEMPLATE;
  const rendered = tpl
    .replaceAll('{name}', name || '___')
    .replaceAll('{store}', storeName);
  const el = $('greeting-preview-text');
  if (el) el.textContent = rendered;
}

function showStageNotice(message, level = 'warn', durationMs = 5500) {
  const el = $('stage-notice');
  if (!el) return;
  el.textContent = message;
  el.classList.remove('hidden', 'is-error', 'is-info');
  if (level === 'error') el.classList.add('is-error');
  else if (level === 'info') el.classList.add('is-info');
  clearTimeout(appState.noticeTimer);
  appState.noticeTimer = setTimeout(() => el.classList.add('hidden'), durationMs);
}

function setStateLamp(stateKey, customLabel) {
  const key = STATE_LABELS[stateKey] ? stateKey : 'ready';
  appState.lastState = key;
  const lamp = $('state-lamp');
  const txt = $('state-lamp-text');
  if (lamp) {
    lamp.dataset.state = key;
    lamp.classList.toggle('is-active', ACTIVE_STATES.has(key));
  }
  if (txt) {
    txt.textContent = customLabel || STATE_LABELS[key];
  }
}

function updateDelayChip(ms) {
  const el = $('live-last-delay');
  if (!el) return;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
    el.textContent = '—';
    el.className = 'metric-chip-value';
    return;
  }
  el.textContent = `${Math.round(ms)} ms`;
  el.className = 'metric-chip-value ' + (ms <= 2000 ? 'is-good' : ms <= 3000 ? 'is-warn' : 'is-bad');
}

function updateConnectionUi(status, rttMs = null) {
  const dot = $('conn-dot');
  const label = $('conn-label');
  if (!dot || !label) return;
  dot.classList.remove('is-off', 'is-wait');
  if (status === 'connected') {
    label.textContent = rttMs != null ? `जुड़ा (${rttMs}ms)` : 'जुड़ा हुआ';
  } else if (status === 'reconnecting') {
    dot.classList.add('is-wait');
    label.textContent = 'जुड़ रहे हैं…';
  } else {
    dot.classList.add('is-off');
    label.textContent = 'बंद';
  }
}

/* ---------------- Auth & Store Loading ---------------- */

async function initAuthScreen() {
  const urlToken = extractUrlToken();
  if (urlToken) {
    $('auth-token').value = urlToken;
    $('auth-token-wrap').classList.add('hidden');
  }

  // Check if server already gave an active cookie session
  try {
    const res = await fetch('/api/store', { credentials: 'same-origin' });
    if (res.ok) {
      appState.store = await res.json();
      appState.mockMode = Boolean(appState.store.mockMode);
      updateStoreBrand();
      await enterSetupScreen();
      return;
    }
  } catch {
    // Wait for explicit PIN login
  }

  // Surface a subtle hint if server health reports mockMode
  try {
    const h = await fetch('/api/health');
    if (h.ok) {
      const data = await h.json();
      if (data.mockMode) {
        appState.mockMode = true;
        $('auth-hint').innerHTML =
          'डेमो मोड सक्रिय है। <span class="mono">/s/&lt;token&gt;</span> या कॉन्फ़िगर किए गए टोकन व 6-अंकों के PIN से खोलें।';
      }
    }
  } catch {
    // Ignore health fetch errors
  }

  showScreen('screen-auth');
  $('auth-form').addEventListener('submit', handleAuthSubmit);
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const token = $('auth-token').value.trim();
  const pin = $('auth-pin').value.trim();
  const errEl = $('auth-error');
  const btn = $('auth-submit');

  errEl.classList.add('hidden');
  btn.disabled = true;

  try {
    const res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ token, pin }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      errEl.textContent = data.error || 'टोकन या 6-अंकों का PIN गलत है। कृपया दोबारा जाँचें।';
      errEl.classList.remove('hidden');
      $('auth-pin').value = '';
      $('auth-pin').focus();
      return;
    }

    appState.sessionToken = data.sessionToken || null;
    appState.mockMode = Boolean(data.mockMode);

    const storeRes = await fetch('/api/store', {
      headers: authHeaders(),
      credentials: 'same-origin',
    });
    if (!storeRes.ok) {
      errEl.textContent = 'स्टोर जानकारी लोड नहीं हो सकी।';
      errEl.classList.remove('hidden');
      return;
    }
    appState.store = await storeRes.json();
    appState.mockMode = Boolean(appState.store.mockMode ?? appState.mockMode);
    updateStoreBrand();
    await enterSetupScreen();
  } catch {
    errEl.textContent = 'सर्वर से संपर्क नहीं हो सका। कृपया दोबारा प्रयास करें।';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- Screen 2: Setup Check ---------------- */

async function enterSetupScreen() {
  showScreen('screen-setup');
  $('setup-mode-pill').classList.toggle('hidden', !appState.mockMode);

  // Sync gender defaults from store config
  const sg = appState.store?.pair?.shopper?.gender || 'female';
  const stg = appState.store?.pair?.stylist?.gender || 'female';
  appState.shopperGender = sg;
  appState.stylistGender = stg;
  const sgRadio = document.querySelector(`input[name="shopperGender"][value="${sg}"]`);
  if (sgRadio) sgRadio.checked = true;
  const stgRadio = document.querySelector(`input[name="stylistGender"][value="${stg}"]`);
  if (stgRadio) stgRadio.checked = true;

  await populateDevices();
  renderProductShelf();
}

function fillSelect(selectEl, devices, selectedId, autoLabel = '') {
  selectEl.innerHTML = '';
  if (autoLabel) {
    const opt = document.createElement('option');
    opt.value = AUTO_DEVICE;
    opt.textContent = autoLabel;
    if (selectedId === AUTO_DEVICE) opt.selected = true;
    selectEl.appendChild(opt);
  }
  if (devices.length === 0 && !autoLabel) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'कोई डिवाइस नहीं मिला — माइक अनुमति दें';
    selectEl.appendChild(opt);
    return;
  }
  for (const d of devices) {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.dataset.label = d.label || '';
    opt.textContent = d.label || `${d.kind === 'audioinput' ? 'माइक्रोफ़ोन' : 'स्पीकर'} (${d.deviceId.slice(0, 6)})`;
    if (d.deviceId === selectedId) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

function persistSelectedDevices() {
  const getEntry = (selectId, list) => {
    const el = $(selectId);
    const id = el?.value || '';
    const match = list.find((d) => d.deviceId === id);
    return { deviceId: id, label: match?.label || '' };
  };
  const saved = {
    shopperIn: getEntry('dev-shopper-in', appState.devices.inputs),
    stylistIn: getEntry('dev-stylist-in', appState.devices.inputs),
    shopperOut: getEntry('dev-shopper-out', appState.devices.outputs),
    stylistOut: getEntry('dev-stylist-out', appState.devices.outputs),
  };
  saveDeviceSelection(saved);
  audio.setDevices({
    shopperIn: saved.shopperIn.deviceId,
    stylistIn: saved.stylistIn.deviceId,
    shopperOut: saved.shopperOut.deviceId,
    stylistOut: saved.stylistOut.deviceId,
  });
}

/* WhatsApp Web + bridge extension (no virtual cables) vs. WhatsApp for Windows + VB-CABLE. */
function applyAudioMode() {
  const useBridge = bridge.status().extensionReady;
  audio.setMode(useBridge ? 'whatsapp-web' : 'cables');
  for (const id of ['dev-shopper-in', 'dev-shopper-out']) {
    $(id)?.closest('.device-row')?.classList.toggle('hidden', useBridge);
  }
  $('win-cable-note')?.classList.toggle('hidden', useBridge);
  const setText = (sel, text) => {
    const el = document.querySelector(sel);
    if (el) el.textContent = text;
  };
  if (useBridge) {
    setText('#setup-intro', 'हर कॉल से पहले एक्सटेंशन, WhatsApp Web टैब, हेडसेट माइक और गेटवे कनेक्शन की पुष्टि करें। कोई वर्चुअल केबल नहीं चाहिए।');
    setText('label[for="dev-stylist-in"]', '1. स्टाइलिस्ट माइक (जो हेडसेट लगा है)');
    setText('label[for="dev-stylist-out"]', '2. स्टाइलिस्ट हेडसेट (स्पीकर)');
    setText('#check-cable-a .check-title', 'WhatsApp Web एक्सटेंशन');
    setText('#check-cable-a .check-sub', 'Chrome में "Translated Call bridge" एक्सटेंशन चालू है');
    setText('#fix-cable-a', 'Chrome में chrome://extensions खोलें → Developer mode चालू करें → "Load unpacked" से extension फ़ोल्डर चुनें, फिर यह पेज रीलोड करें।');
    setText('#check-cable-b .check-title', 'WhatsApp Web टैब');
    setText('#check-cable-b .check-sub', 'इसी Chrome में web.whatsapp.com खुला और लॉग-इन है');
    setText('#fix-cable-b', 'इसी Chrome विंडो में web.whatsapp.com खोलें (एक्सटेंशन लोड होने के बाद), लॉग-इन करें, फिर जाँच दोबारा चलाएँ। कॉल WhatsApp Web से ही करें।');
  }
}

bridge.onStatus(() => applyAudioMode());

async function populateDevices() {
  applyAudioMode();
  const list = await audio.listDevices();
  appState.devices = list;
  const saved = loadSavedDevices();

  const sinkPill = $('setup-sink-pill');
  if (list.setSinkIdSupported) {
    sinkPill.textContent = 'setSinkId समर्थित';
    sinkPill.className = 'pill pill-ok';
  } else {
    sinkPill.textContent = 'डिफ़ॉल्ट आउटपुट (Chrome 110+ अनुशंसित)';
    sinkPill.className = 'pill pill-warn';
  }

  const shopperInId = resolveDeviceId(list.inputs, saved.shopperIn, [/cable[\s-]*a/i, /vb-audio.*a/i]);
  const shopperOutId = resolveDeviceId(list.outputs, saved.shopperOut, [/cable[\s-]*b/i, /vb-audio.*b/i]);
  // Stylist mic/headset: "Auto" (whatever is plugged in, else the system default) unless a device was picked.
  const pickSaved = (devices, entry) => {
    if (!entry || !entry.deviceId) return AUTO_DEVICE;
    const byLabel = entry.label && devices.find((d) => d.label === entry.label);
    if (byLabel) return byLabel.deviceId;
    return devices.some((d) => d.deviceId === entry.deviceId) ? entry.deviceId : AUTO_DEVICE;
  };
  const stylistInId = pickSaved(list.inputs, saved.stylistIn);
  const stylistOutId = pickSaved(list.outputs, saved.stylistOut);

  fillSelect($('dev-shopper-in'), list.inputs, shopperInId);
  fillSelect($('dev-stylist-in'), list.inputs, stylistInId, 'अपने-आप — जो माइक लगा है, नहीं तो डिफ़ॉल्ट');
  fillSelect($('dev-shopper-out'), list.outputs, shopperOutId);
  fillSelect($('dev-stylist-out'), list.outputs, stylistOutId, 'अपने-आप — डिफ़ॉल्ट स्पीकर/हेडसेट');

  persistSelectedDevices();
}

function setCheckStep(id, status, detailText = '—', showFix = false) {
  const row = $(`check-${id}`);
  const detail = $(`detail-${id}`);
  const fix = $(`fix-${id}`);
  if (!row) return;
  row.classList.remove('is-pass', 'is-fail', 'is-running');
  const icon = row.querySelector('.check-icon');
  if (status === 'pass') {
    row.classList.add('is-pass');
    icon.textContent = '✓';
  } else if (status === 'fail') {
    row.classList.add('is-fail');
    icon.textContent = '!';
  } else if (status === 'running') {
    row.classList.add('is-running');
    icon.textContent = '…';
  }
  if (detail) detail.textContent = detailText;
  if (fix) fix.classList.toggle('hidden', !showFix);
}

async function runFullSelfTest() {
  const runBtn = $('btn-run-selftest');
  const overall = $('selftest-overall-pill');
  runBtn.disabled = true;
  overall.textContent = 'जाँच चल रही है…';
  overall.className = 'pill pill-warn';

  persistSelectedDevices();

  // Attempt mic permission cleanly if labels are still empty
  if (appState.devices.inputs.every((d) => !d.label)) {
    try {
      await audio.ensureMicPermission();
      await populateDevices();
    } catch {
      // Steps below will report clearly
    }
  }

  let cableAOk = false;
  let cableBOk = false;
  let micOk = false;
  let pingOk = false;

  if (audio.usesBridge) {
    // WhatsApp Web mode: no cables. Step 1 = extension present, step 2 = WhatsApp Web tab hooked.
    setCheckStep('cable-a', 'running', 'एक्सटेंशन…', false);
    cableAOk = await bridge.waitForExtension(2500);
    setCheckStep('cable-a', cableAOk ? 'pass' : 'fail', cableAOk ? 'जुड़ा है' : 'नहीं मिला', !cableAOk);

    setCheckStep('cable-b', 'running', 'WhatsApp Web…', false);
    bridge.send({ type: 'status?' });
    await new Promise((r) => setTimeout(r, 600));
    cableBOk = bridge.status().waConnected;
    setCheckStep('cable-b', cableBOk ? 'pass' : 'fail', cableBOk ? 'टैब खुला है' : 'टैब नहीं मिला', !cableBOk);
  } else {
    // Step 1: Cable A loopback (Cable A input -> Cable A output / shopperIn)
    setCheckStep('cable-a', 'running', 'टोन जाँच…', false);
    const shopperInId = $('dev-shopper-in').value;
    const shopperInLabel = appState.devices.inputs.find((d) => d.deviceId === shopperInId)?.label || '';
    const cableAOutCandidate = appState.devices.outputs.find((d) =>
      /cable[\s-]*a/i.test(d.label || '') || (shopperInLabel && /cable/i.test(shopperInLabel) && d.label === shopperInLabel.replace(/output/i, 'Input')),
    );
    if (!shopperInId || !cableAOutCandidate) {
      cableAOk = false;
      setCheckStep('cable-a', 'fail', 'Cable A जोड़ी नहीं मिली', true);
    } else {
      const resA = await audio.runLoopbackTest({
        inputDeviceId: shopperInId,
        outputDeviceId: cableAOutCandidate.deviceId,
        freq: 997,
        durationMs: 550,
      });
      cableAOk = resA.ok;
      setCheckStep(
        'cable-a',
        cableAOk ? 'pass' : 'fail',
        cableAOk ? `${resA.riseDb ?? 0} dB` : (resA.reason === 'device_missing' ? 'डिवाइस नहीं' : 'टोन नहीं मिली'),
        !cableAOk,
      );
    }

    // Step 2: Cable B loopback (Cable B input / shopperOut -> Cable B output)
    setCheckStep('cable-b', 'running', 'टोन जाँच…', false);
    const shopperOutId = $('dev-shopper-out').value;
    const shopperOutLabel = appState.devices.outputs.find((d) => d.deviceId === shopperOutId)?.label || '';
    const cableBInCandidate = appState.devices.inputs.find((d) =>
      /cable[\s-]*b/i.test(d.label || '') || (shopperOutLabel && /cable/i.test(shopperOutLabel) && d.label === shopperOutLabel.replace(/input/i, 'Output')),
    );
    if (!shopperOutId || !cableBInCandidate) {
      cableBOk = false;
      setCheckStep('cable-b', 'fail', 'Cable B जोड़ी नहीं मिली', true);
    } else {
      const resB = await audio.runLoopbackTest({
        inputDeviceId: cableBInCandidate.deviceId,
        outputDeviceId: shopperOutId,
        freq: 1480,
        durationMs: 550,
      });
      cableBOk = resB.ok;
      setCheckStep(
        'cable-b',
        cableBOk ? 'pass' : 'fail',
        cableBOk ? `${resB.riseDb ?? 0} dB` : (resB.reason === 'device_missing' ? 'डिवाइस नहीं' : 'टोन नहीं मिली'),
        !cableBOk,
      );
    }
  }

  // Step 3: 2-second Headset mic level meter
  setCheckStep('mic', 'running', '2s सुन रहे हैं…', false);
  const meterEl = $('setup-mic-meter');
  const resMic = await audio.runMicLevelTest({
    inputDeviceId: $('dev-stylist-in').value,
    durationMs: 2000,
    onLevel: (level) => {
      if (meterEl) meterEl.style.width = `${Math.round(level * 100)}%`;
    },
  });
  micOk = resMic.ok;
  setCheckStep(
    'mic',
    micOk ? 'pass' : 'fail',
    micOk ? `पीक ${Math.round(resMic.peak * 100)}%` : 'आवाज़ कम/नहीं मिली',
    !micOk,
  );

  // Step 4: Gateway & Sarvam ping
  setCheckStep('ping', 'running', 'पिंग…', false);
  try {
    const t0 = performance.now();
    const res = await fetch('/api/self-test/ping', {
      method: 'POST',
      headers: authHeaders(),
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    const rtt = Number.isFinite(data.rttMs) ? Math.round(data.rttMs) : Math.round(performance.now() - t0);
    pingOk = Boolean(res.ok && data.ok);
    setCheckStep('ping', pingOk ? 'pass' : 'fail', pingOk ? `${rtt} ms` : (data.error || 'विफल'), !pingOk);
  } catch {
    setCheckStep('ping', 'fail', 'ऑफ़लाइन', true);
  }

  const allPassed = cableAOk && cableBOk && micOk && pingOk;
  appState.selftestPassed = allPassed;
  $('btn-to-precall').disabled = !allPassed;

  if (allPassed) {
    overall.textContent = 'सभी जाँच सफल ✓';
    overall.className = 'pill pill-ok';
    showToast('ऑडियो सेटअप तैयार है');
  } else {
    overall.textContent = 'कुछ जाँच विफल';
    overall.className = 'pill pill-danger';
  }
  runBtn.disabled = false;
}

/* ---------------- WebSocket Client (§7.7, §12) ---------------- */

function buildWsUrl() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = new URL(`${proto}//${window.location.host}/ws`);
  if (appState.sessionToken) {
    url.searchParams.set('session', appState.sessionToken);
  }
  return url.toString();
}

function sendWs(payload) {
  if (!appState.ws || appState.ws.readyState !== WebSocket.OPEN) return false;
  appState.ws.send(JSON.stringify(payload));
  return true;
}

function clearWsTimers() {
  clearInterval(appState.wsPingTimer);
  clearTimeout(appState.wsReconnectTimer);
  clearTimeout(appState.wsPlannedReconnectTimer);
  appState.wsPingTimer = null;
  appState.wsReconnectTimer = null;
  appState.wsPlannedReconnectTimer = null;
}

function connectWebSocket({ isPlannedReconnect = false } = {}) {
  appState.intentionalWsClose = false;
  clearTimeout(appState.wsReconnectTimer);

  if (appState.ws && (appState.ws.readyState === WebSocket.OPEN || appState.ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  updateConnectionUi('reconnecting');
  const ws = new WebSocket(buildWsUrl());
  appState.ws = ws;

  ws.onopen = () => {
    appState.wsConnected = true;
    appState.wsReconnecting = false;
    appState.wsAttempt = 0;
    appState.wsOpenedAtMs = Date.now();
    updateConnectionUi('connected', appState.lastPongRttMs);

    // Heartbeat ping every 2 s (§12)
    clearInterval(appState.wsPingTimer);
    appState.wsPingTimer = setInterval(() => {
      sendWs({ type: 'ping', ts: Date.now() });
    }, 2000);

    // Planned reconnect at 55 minutes between turns (§7.7)
    clearTimeout(appState.wsPlannedReconnectTimer);
    appState.wsPlannedReconnectTimer = setTimeout(() => {
      if (!appState.callActive) return;
      if (appState.lastState === 'your_turn' || appState.lastState === 'ready' || appState.lastState === 'paused') {
        performPlannedReconnect();
      } else {
        appState.pendingReconnectFlush = true;
      }
    }, 55 * 60 * 1000);

    if (isPlannedReconnect || appState.callActive) {
      // Re-sync call context (last 3 turns only, held in memory)
      const startPayload = {
        type: 'call.start',
        shopperName: appState.shopperName,
        shopperGender: appState.shopperGender,
        stylistGender: appState.stylistGender,
        pair: {
          shopper: appState.store?.pair?.shopper?.language || 'te',
          stylist: appState.store?.pair?.stylist?.language || 'hi',
        },
        context: appState.contextTurns.slice(-3),
      };
      if (appState.callId) startPayload.parentCallId = appState.callId;
      sendWs(startPayload);
      if (appState.greetingDone) {
        sendWs({ type: 'call.greeting_done' });
      }
      if (appState.paused) {
        sendWs({ type: 'call.pause', paused: true });
      }
      sendWs({ type: 'call.duck_original', enabled: appState.duckOriginal });
    }
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  };

  ws.onclose = () => {
    appState.wsConnected = false;
    clearInterval(appState.wsPingTimer);
    appState.wsPingTimer = null;

    if (appState.intentionalWsClose) {
      updateConnectionUi('offline');
      return;
    }

    // Reconnect backoff: 0.5 / 1 / 2 s (§12)
    const delays = [500, 1000, 2000];
    const delay = delays[Math.min(appState.wsAttempt, delays.length - 1)];
    appState.wsAttempt += 1;
    appState.wsReconnecting = true;
    updateConnectionUi('reconnecting');
    setStateLamp('reconnecting');
    void audio.playTick('reconnect');

    appState.wsReconnectTimer = setTimeout(() => {
      connectWebSocket({ isPlannedReconnect: true });
    }, delay);
  };

  ws.onerror = () => {
    // onclose will handle backoff reconnect
  };
}

function performPlannedReconnect() {
  appState.pendingReconnectFlush = false;
  if (appState.ws) {
    appState.intentionalWsClose = true;
    appState.ws.close();
    appState.ws = null;
  }
  connectWebSocket({ isPlannedReconnect: true });
}

function disconnectWebSocket() {
  appState.intentionalWsClose = true;
  clearWsTimers();
  if (appState.ws) {
    appState.ws.close();
    appState.ws = null;
  }
  appState.wsConnected = false;
  updateConnectionUi('offline');
}

/* ---------------- WS Server Message Handler ---------------- */

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'pong': {
      if (typeof msg.ts === 'number') {
        appState.lastPongRttMs = Math.max(0, Date.now() - msg.ts);
        updateConnectionUi('connected', appState.lastPongRttMs);
      }
      break;
    }

    case 'session.ready': {
      appState.mockMode = Boolean(msg.mockMode);
      $('demo-strip').classList.toggle('hidden', !appState.mockMode);
      break;
    }

    case 'state': {
      if (typeof msg.callId === 'string' && msg.callId) {
        appState.callId = msg.callId;
      }
      if (typeof msg.paused === 'boolean') {
        appState.paused = msg.paused;
        const pauseBtn = $('btn-pause');
        const pauseLabel = $('btn-pause-label');
        pauseBtn.classList.toggle('is-paused', appState.paused);
        pauseLabel.textContent = appState.paused ? 'चालू करें' : 'रोकें';
      }
      if (typeof msg.greetingDone === 'boolean') {
        appState.greetingDone = msg.greetingDone;
        audio.markGreetingDone(msg.greetingDone);
        $('btn-greet').classList.toggle('is-primary-action', !msg.greetingDone);
        $('btn-greet').classList.toggle('is-greet-done', msg.greetingDone);
      }
      if (typeof msg.duckOriginal === 'boolean') {
        appState.duckOriginal = msg.duckOriginal;
        audio.setDuckOriginal(msg.duckOriginal);
        syncDuckToggleUi();
      }
      if (typeof msg.lastTurnMs === 'number') {
        updateDelayChip(msg.lastTurnMs);
      }
      if (msg.reconnecting) {
        setStateLamp('reconnecting');
      } else if (msg.paused) {
        setStateLamp('paused');
      } else if (msg.status) {
        setStateLamp(msg.status);
      }
      // Execute deferred 55-minute reconnect once turn finishes
      if (
        appState.pendingReconnectFlush &&
        (msg.status === 'your_turn' || msg.status === 'ready' || msg.status === 'paused')
      ) {
        performPlannedReconnect();
      }
      break;
    }

    case 'chime': {
      void audio.playChime();
      break;
    }

    case 'transcript.partial': {
      if (msg.direction === 'shopper') {
        const heroCard = $('hero-card');
        const heroHi = $('hero-hindi');
        const heroTe = $('hero-telugu');
        heroCard.classList.add('is-live-partial');
        if (heroHi.classList.contains('is-empty')) {
          heroHi.textContent = 'वो बोल रही हैं…';
        }
        heroTe.textContent = msg.text || '';
        setStateLamp('shopper_speaking');
      }
      break;
    }

    case 'turn.final': {
      handleFinalTurn(msg);
      break;
    }

    case 'tts.audio': {
      const lang = String(msg.languageCode || '').toLowerCase();
      // Route Telugu (or greeting) -> Cable B ("shopper"); Hindi -> Headset ("stylist")
      const target = msg.isGreeting || lang.startsWith('te') || msg.direction === 'stylist'
        ? 'shopper'
        : 'stylist';
      void audio.playTtsPcm({
        target,
        pcmBase64: msg.pcmBase64,
        sampleRate: msg.sampleRate || 24000,
      });

      if (msg.isGreeting && msg.text) {
        $('output-telugu').classList.remove('is-empty');
        $('output-telugu').innerHTML = highlightDigitsHtml(msg.text);
        $('output-source-hi').textContent = 'अभिवादन संदेश (गोपनीयता सूचना सहित)';
        $('output-badges').innerHTML = '<span class="pill pill-zari">नमस्ते</span>';
        $('output-numbers-strip').classList.add('hidden');
      }

      if (msg.isGreeting && msg.isFinal) {
        // Ensure call.greeting_done fires after queued greeting audio finishes
        clearTimeout(appState.greetingFallbackTimer);
        const waitMs = Math.max(600, audio.getRemainingShopperMs() + 120);
        appState.greetingFallbackTimer = setTimeout(() => {
          if (!appState.greetingDone && appState.callActive) {
            appState.greetingDone = true;
            audio.markGreetingDone(true);
            sendWs({ type: 'call.greeting_done' });
            setStateLamp('your_turn');
            showToast('अभिवादन पूरा — अब ग्राहक की आवाज़ खुली है');
          }
        }, waitMs);
      }
      break;
    }

    case 'tick': {
      const kind = msg.kind === 'check_number' ? 'check_number' : msg.kind === 'alert' ? 'warning' : 'your_turn';
      void audio.playTick(kind);
      break;
    }

    case 'notice': {
      const text = localizeNotice(msg);
      const level = msg.level === 'error' ? 'error' : msg.level === 'info' ? 'info' : 'warn';
      showStageNotice(text, level, 5500);
      if (msg.code === 'loop_dropped' || msg.code === 'say_again') {
        const badgeContainer = $('hero-badges');
        if (badgeContainer) {
          badgeContainer.innerHTML = renderFlagPills([msg.code]);
        }
      }
      break;
    }

    case 'call.summary': {
      handleCallSummary(msg);
      break;
    }

    default:
      break;
  }
}

function localizeNotice(msg) {
  switch (msg.code) {
    case 'loop_dropped':
      return 'ऑडियो लूप रोका गया (अपनी आवाज़ दोबारा नहीं भेजी गई)';
    case 'say_again':
      return 'ग्राहक ने दोबारा सुनने को कहा — पिछला तेलुगु दोहराया गया';
    case 'check_number':
      return 'संख्या जाँचें — कीमत/माप की पुष्टि करें';
    case 'voice_failed':
      return 'आवाज़ विफल — "दोबारा सुनाएँ" (F2) दबाएँ';
    case 'greeting_tts_failed':
      return 'अभिवादन आवाज़ विफल — कृपया "नमस्ते" दोबारा दबाएँ';
    case 'translation_failed':
      return 'अनुवाद विफल — कृपया वाक्य दोबारा कहें';
    case 'greeting_gate_blocked':
      return 'पहले "नमस्ते" पूरा होने दें — अभी ग्राहक की आवाज़ बंद है';
    case 'stt_reconnecting':
      return 'आवाज़ पहचान दोबारा जुड़ रही है…';
    case 'stt_error':
      return 'आवाज़ पहचान में त्रुटि आई — कृपया दोबारा बोलें';
    case 'nothing_to_repeat':
      return 'दोहराने के लिए अभी कोई पिछला तेलुगु वाक्य नहीं है';
    case 'metrics_write_failed':
      return 'मेट्रिक्स लिखने में त्रुटि आई';
    case 'call_not_active':
      return 'अभी कोई सक्रिय कॉल नहीं है';
    case 'demo_disabled':
      return 'डेमो मोड बंद है';
    default:
      return msg.message || 'सूचना';
  }
}

function handleFinalTurn(turn) {
  const flags = Array.isArray(turn.flags) ? turn.flags : [];
  if (typeof turn.durationMs === 'number') {
    updateDelayChip(turn.durationMs);
  }

  // Keep last 20 turns for UI transcript & last 3 for reconnect context (in memory only)
  appState.turns.unshift(turn);
  if (appState.turns.length > 20) appState.turns.length = 20;

  if (turn.direction === 'shopper' || turn.direction === 'stylist') {
    const lang = turn.srcLang === 'te' || turn.srcLang === 'hi'
      ? turn.srcLang
      : (turn.direction === 'shopper' ? 'te' : 'hi');
    appState.contextTurns.push({
      role: turn.direction,
      lang,
      text: String(turn.sourceText || '').slice(0, 1000),
    });
    if (appState.contextTurns.length > 3) {
      appState.contextTurns.splice(0, appState.contextTurns.length - 3);
    }
  }

  if (turn.direction === 'shopper') {
    // Shopper spoke Telugu -> Hero displays large Hindi translation + Telugu underneath
    const heroCard = $('hero-card');
    const heroHi = $('hero-hindi');
    const heroTe = $('hero-telugu');
    heroCard.classList.remove('is-live-partial');
    heroHi.classList.remove('is-empty');
    heroHi.textContent = turn.displayText || turn.translatedText || 'कृपया दोबारा कहवाएँ';
    heroTe.textContent = turn.sourceText || '';
    $('hero-badges').innerHTML = renderFlagPills(flags);
  } else if (turn.direction === 'stylist') {
    // Stylist spoke Hindi -> Output card displays Telugu with highlighted digits
    const outCard = $('output-card');
    const outTe = $('output-telugu');
    const outSrc = $('output-source-hi');
    const outNums = $('output-numbers-strip');
    const hasCheckNum = flags.includes('check_number');

    outCard.classList.toggle('has-number-warning', hasCheckNum);
    outTe.classList.remove('is-empty');
    outTe.innerHTML = highlightDigitsHtml(turn.displayText || turn.translatedText || '');
    outSrc.textContent = turn.sourceText ? `आपने कहा: ${turn.sourceText}` : '';
    $('output-badges').innerHTML = renderFlagPills(flags);

    if (Array.isArray(turn.numbers) && turn.numbers.length > 0) {
      const chips = turn.numbers
        .map((n) => {
          const val = typeof n.value === 'number'
            ? (n.currency ? formatINR(n.value) : String(n.value))
            : (n.source || '');
          return val ? `<span class="num-pill">${escapeHtml(val)}</span>` : '';
        })
        .filter(Boolean)
        .join('');
      if (chips) {
        outNums.innerHTML = `<span>संख्याएँ (ग्राहक ने सुना):</span> ${chips}`;
        outNums.classList.remove('hidden');
      } else {
        outNums.classList.add('hidden');
      }
    } else {
      outNums.classList.add('hidden');
    }
  }

  // Note: check_number double-tick audio is emitted by server via { type: "tick", kind: "check_number" }

  renderTranscript();
}

function renderTranscript() {
  const container = $('transcript-list');
  if (!container) return;
  if (appState.turns.length === 0) {
    container.innerHTML = '<div class="transcript-empty">बातचीत शुरू होने पर अनुवाद की सूची यहाँ दिखेगी।</div>';
    return;
  }

  container.innerHTML = appState.turns
    .map((t) => {
      const isShopper = t.direction === 'shopper';
      const dirCls = isShopper ? 'is-shopper' : 'is-stylist';
      const dirLabel = isShopper ? 'ग्राहक' : 'स्टाइलिस्ट';
      const mainText = isShopper
        ? escapeHtml(t.displayText || t.translatedText || '')
        : highlightDigitsHtml(t.displayText || t.translatedText || '');
      const subText = escapeHtml(t.sourceText || '');
      const delayStr = typeof t.durationMs === 'number' ? `${Math.round(t.durationMs)} ms` : '—';
      const flagsHtml = renderFlagPills(t.flags);

      return `
        <div class="turn-row">
          <div class="turn-dir ${dirCls}">${dirLabel}</div>
          <div>
            <div class="turn-text-main ${isShopper ? '' : 'telugu'}">${mainText}</div>
            <div class="turn-text-sub">${subText}</div>
          </div>
          <div class="turn-meta">
            <span class="turn-delay">${delayStr}</span>
            ${flagsHtml ? `<div style="display:flex; gap:4px; flex-wrap:wrap; justify-content:flex-end;">${flagsHtml}</div>` : ''}
          </div>
        </div>
      `;
    })
    .join('');
}

/* ---------------- Product Shelf & Lower Third (§7.8) ---------------- */

function renderProductShelf() {
  const shelf = $('product-shelf');
  if (!shelf) return;
  const products = appState.store?.products || [];
  if (products.length === 0) {
    shelf.innerHTML = '<div class="transcript-empty">स्टोर कॉन्फ़िग में कोई साड़ी सूचीबद्ध नहीं है।</div>';
    return;
  }

  shelf.innerHTML = products
    .map((p) => {
      const selected = appState.selectedProductIds.has(p.id);
      const hex = resolveSilkColor(p);
      return `
        <button type="button" class="product-item ${selected ? 'is-selected' : ''}" data-product-id="${escapeHtml(p.id)}">
          <span class="product-swatch" style="background: linear-gradient(145deg, ${hex}, #2c1015);"></span>
          <span class="product-info">
            <span class="product-name-hi" style="display:block;">${escapeHtml(p.nameHi || p.nameTe)}</span>
            <span class="product-name-te" style="display:block;">${escapeHtml(p.nameTe || '')}</span>
            <span class="product-price-row">
              <span class="product-price">${escapeHtml(formatINR(p.price))}</span>
              ${selected ? '<span class="product-check">✓ जुड़ा</span>' : ''}
            </span>
          </span>
        </button>
      `;
    })
    .join('');

  const countPill = $('selected-count-pill');
  if (countPill) {
    countPill.textContent = `${appState.selectedProductIds.size} दिखाई गईं`;
  }

  shelf.querySelectorAll('[data-product-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.productId;
      const product = products.find((p) => p.id === id);
      if (!product) return;
      if (appState.selectedProductIds.has(id)) {
        appState.selectedProductIds.delete(id);
      } else {
        appState.selectedProductIds.add(id);
        showLowerThirdPreview(product);
      }
      renderProductShelf();
    });
  });
}

function showLowerThirdPreview(product) {
  const lt = $('lower-third-preview');
  $('lt-name').textContent = product.nameTe || product.nameHi || '';
  $('lt-price').textContent = formatINR(product.price);
  lt.classList.remove('hidden');
  clearTimeout(appState.lowerThirdTimer);
  appState.lowerThirdTimer = setTimeout(() => lt.classList.add('hidden'), 15_000);
}

/* ---------------- Call Lifecycle ---------------- */

async function startLiveCall() {
  appState.shopperName = $('shopper-name').value.trim();
  appState.shopperGender = document.querySelector('input[name="shopperGender"]:checked')?.value || 'female';
  appState.stylistGender = document.querySelector('input[name="stylistGender"]:checked')?.value || 'female';
  appState.turns = [];
  appState.contextTurns = [];
  appState.selectedProductIds.clear();
  appState.greetingDone = false;
  appState.paused = false;
  appState.lastSummary = null;
  appState.callId = null;
  appState.callActive = true;
  appState.callStartedAtMs = Date.now();

  $('live-shopper-name').textContent = appState.shopperName || 'ग्राहक';
  $('hero-hindi').textContent = 'कॉल उठते ही "नमस्ते" दबाएँ';
  $('hero-hindi').classList.add('is-empty');
  $('hero-telugu').textContent = '';
  $('hero-badges').innerHTML = '';
  $('output-telugu').textContent = 'आपकी बात का तेलुगु अनुवाद यहाँ दिखेगा…';
  $('output-telugu').classList.add('is-empty');
  $('output-source-hi').textContent = '';
  $('output-badges').innerHTML = '';
  $('output-numbers-strip').classList.add('hidden');
  $('silent-alarm-banner').classList.add('hidden');
  $('demo-strip').classList.toggle('hidden', !appState.mockMode);
  $('btn-greet').classList.add('is-primary-action');
  $('btn-greet').classList.remove('is-greet-done');
  $('btn-pause').classList.remove('is-paused');
  $('btn-pause-label').textContent = 'रोकें';
  updateDelayChip(null);
  renderTranscript();
  renderProductShelf();
  setStateLamp('ready');
  showScreen('screen-live');

  // Elapsed timer
  clearInterval(appState.elapsedTimer);
  $('live-timer').textContent = '00:00';
  appState.elapsedTimer = setInterval(() => {
    $('live-timer').textContent = formatDuration(Date.now() - appState.callStartedAtMs);
  }, 1000);

  // Connect WebSocket
  connectWebSocket();

  // Start mic/cable capture (graceful in headless/mock environments without virtual cables)
  try {
    await audio.startCallAudio();
  } catch (err) {
    if (appState.mockMode) {
      showStageNotice('ऑडियो डिवाइस नहीं मिला — डेमो सिमुलेटर स्ट्रिप से टेस्ट करें', 'info', 6000);
    } else {
      showStageNotice(`ऑडियो चालू नहीं हुआ: ${err?.message || 'माइक जाँचें'}`, 'error', 7000);
    }
  }
}

function sendGreet() {
  setStateLamp('greeting');
  sendWs({ type: 'call.greet', shopperName: appState.shopperName });
  showToast('तेलुगु में अभिवादन चल रहा है…');
}

function sendRepeat() {
  if (!sendWs({ type: 'call.repeat' })) return;
  showToast('पिछला तेलुगु वाक्य दोबारा सुना रहे हैं');
}

function sendStopVoice() {
  audio.stopAllVoice();
  sendWs({ type: 'call.stop_voice' });
  showToast('आवाज़ रोकी गई');
}

function togglePause() {
  const next = !appState.paused;
  appState.paused = next;
  sendWs({ type: 'call.pause', paused: next });
  $('btn-pause').classList.toggle('is-paused', next);
  $('btn-pause-label').textContent = next ? 'चालू करें' : 'रोकें';
  setStateLamp(next ? 'paused' : 'your_turn');
}

function syncDuckToggleUi() {
  const btn = $('btn-duck-original');
  btn.classList.toggle('is-toggled', appState.duckOriginal);
  btn.setAttribute('aria-pressed', String(appState.duckOriginal));
}

function toggleDuckOriginal() {
  appState.duckOriginal = !appState.duckOriginal;
  audio.setDuckOriginal(appState.duckOriginal);
  syncDuckToggleUi();
  sendWs({ type: 'call.duck_original', enabled: appState.duckOriginal });
}

function toggleHearWhatSheHears() {
  appState.hearWhatSheHears = !appState.hearWhatSheHears;
  audio.setHearWhatSheHears(appState.hearWhatSheHears);
  const btn = $('btn-hear-telugu');
  btn.classList.toggle('is-toggled', appState.hearWhatSheHears);
  btn.setAttribute('aria-pressed', String(appState.hearWhatSheHears));
}

async function endLiveCall() {
  if (!appState.callActive) return;
  clearInterval(appState.elapsedTimer);
  clearTimeout(appState.greetingFallbackTimer);
  appState.elapsedTimer = null;

  await audio.stopCallAudio();

  const sent = sendWs({ type: 'call.end' });
  if (!sent) {
    handleCallSummary({
      thankYouText: appState.store?.thankYouTemplate || DEFAULT_THANK_YOU,
      metrics: buildFallbackMetrics(),
    });
  } else {
    // Safety fallback if socket closes before summary arrives
    setTimeout(() => {
      if (appState.callActive) {
        handleCallSummary({
          thankYouText: appState.store?.thankYouTemplate || DEFAULT_THANK_YOU,
          metrics: buildFallbackMetrics(),
        });
      }
    }, 1800);
  }
}

function buildFallbackMetrics() {
  const delays = appState.turns
    .map((t) => t.durationMs)
    .filter((d) => typeof d === 'number' && Number.isFinite(d))
    .sort((a, b) => a - b);
  const pct = (p) => {
    if (delays.length === 0) return 0;
    const idx = Math.min(delays.length - 1, Math.ceil((p / 100) * delays.length) - 1);
    return Math.round(delays[Math.max(0, idx)]);
  };
  return {
    type: 'call',
    callId: `local-${Date.now()}`,
    storeId: appState.store?.storeId || 'padma-silks',
    startMs: appState.callStartedAtMs,
    endMs: Date.now(),
    pair: 'te-hi',
    turns: appState.turns.length,
    p50DelayMs: pct(50),
    p95DelayMs: pct(95),
    numberFlags: appState.turns.filter((t) => t.flags?.includes('check_number')).length,
    failedTurns: appState.turns.filter((t) => t.flags?.includes('failed')).length,
    loopDrops: appState.turns.filter((t) => t.flags?.includes('loop_dropped')).length,
  };
}

/* ---------------- Screen 5: After Call & PNG Cards ---------------- */

async function handleCallSummary(msg) {
  appState.callActive = false;
  appState.callId = null;
  appState.lastSummary = msg;
  disconnectWebSocket();

  // Privacy: clear in-memory transcript & shopper name on call end (§11)
  appState.turns = [];
  appState.contextTurns = [];
  appState.shopperName = '';
  $('shopper-name').value = '';

  const m = msg.metrics || buildFallbackMetrics();
  const durMs = Math.max(0, (m.endMs || Date.now()) - (m.startMs || appState.callStartedAtMs));
  const turnsVal = m.turns ?? m.turnCount ?? 0;
  const p50Val = m.p50DelayMs ?? m.p50Ms ?? 0;
  const p95Val = m.p95DelayMs ?? m.p95Ms ?? 0;

  $('sum-duration').textContent = formatDuration(durMs);
  $('sum-turns').textContent = String(turnsVal);
  $('sum-p50').textContent = p50Val ? `${Math.round(p50Val)} ms` : '—';
  $('sum-p95').textContent = p95Val ? `${Math.round(p95Val)} ms` : '—';
  $('sum-num-flags').textContent = String(m.numberFlags ?? 0);
  $('sum-errors').textContent = `${m.failedTurns ?? 0} / ${m.loopDrops ?? 0}`;
  $('summary-call-id').textContent = m.callId || '—';

  $('thankyou-text').textContent = msg.thankYouText || appState.store?.thankYouTemplate || DEFAULT_THANK_YOU;
  if (msg.metricsSaved) {
    $('metrics-status-text').textContent = 'गुमनाम कॉल मेट्रिक्स कॉल समाप्त होते ही सहेजे जा चुके हैं।';
    $('btn-save-metrics').disabled = true;
    $('btn-save-metrics').textContent = 'सहेजा गया ✓';
  } else {
    $('metrics-status-text').textContent = 'मेट्रिक्स केवल गुमनाम समय और फ़्लैग संख्या (call id, p50/p95, flags) सहेजते हैं।';
    $('btn-save-metrics').disabled = false;
    $('btn-save-metrics').textContent = 'मेट्रिक्स सहेजें';
  }

  appState.showAllCards = appState.selectedProductIds.size === 0;
  showScreen('screen-after');
  await renderAfterCallCards();
}

async function renderAfterCallCards() {
  const grid = $('cards-grid');
  const allProducts = appState.store?.products || [];
  const chosen = appState.showAllCards
    ? allProducts
    : allProducts.filter((p) => appState.selectedProductIds.has(p.id));

  $('shown-cards-count').textContent = String(chosen.length);
  $('btn-toggle-all-cards').textContent = appState.showAllCards ? 'केवल दिखाई गई साड़ियाँ' : 'सभी साड़ियाँ दिखाएँ';
  grid.innerHTML = '';

  if (chosen.length === 0) {
    grid.innerHTML = '<div class="card" style="padding:20px; grid-column:1/-1;">कोई साड़ी चुनी नहीं गई थी। "सभी साड़ियाँ दिखाएँ" पर क्लिक करें।</div>';
    return;
  }

  const storeName = appState.store?.name || 'Padma Silks';

  for (const product of chosen) {
    const box = document.createElement('div');
    box.className = 'png-card-box';

    const canvas = await renderProductCardCanvas(product, storeName);
    box.appendChild(canvas);

    const actions = document.createElement('div');
    actions.className = 'png-card-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-secondary btn-sm';
    copyBtn.textContent = 'इमेज कॉपी करें';
    copyBtn.addEventListener('click', async () => {
      try {
        const blob = await renderProductCardBlob(product, storeName);
        await copyCardImageToClipboard(blob);
        showToast(`${product.nameHi || product.nameTe} का कार्ड कॉपी हो गया — WhatsApp में पेस्ट करें`);
      } catch {
        showToast('क्लिपबोर्ड इमेज समर्थित नहीं है — डाउनलोड PNG का उपयोग करें', 3200);
      }
    });

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn-primary btn-sm';
    dlBtn.textContent = 'डाउनलोड PNG';
    dlBtn.addEventListener('click', async () => {
      const blob = await renderProductCardBlob(product, storeName);
      downloadCardBlob(blob, product);
    });

    actions.appendChild(copyBtn);
    actions.appendChild(dlBtn);
    box.appendChild(actions);
    grid.appendChild(box);
  }
}

async function saveMetricsNow() {
  const m = appState.lastSummary?.metrics;
  if (!m) return;
  const btn = $('btn-save-metrics');
  btn.disabled = true;

  // Strictly whitelist non-PII numeric/id/flag fields (§10)
  const cleanPayload = {
    type: 'call',
    callId: m.callId,
    storeId: m.storeId,
    startMs: m.startMs,
    endMs: m.endMs,
    pair: m.pair,
    turns: m.turns ?? m.turnCount ?? 0,
    p50DelayMs: m.p50DelayMs ?? m.p50Ms ?? 0,
    p95DelayMs: m.p95DelayMs ?? m.p95Ms ?? 0,
    numberFlags: m.numberFlags ?? 0,
    failedTurns: m.failedTurns ?? 0,
    loopDrops: m.loopDrops ?? 0,
  };

  try {
    const res = await fetch('/api/metrics', {
      method: 'POST',
      headers: authHeaders(),
      credentials: 'same-origin',
      body: JSON.stringify(cleanPayload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      btn.textContent = 'सहेजा गया ✓';
      $('metrics-status-text').textContent = 'गुमनाम कॉल मेट्रिक्स सफलतापूर्वक सहेजे गए।';
      showToast('मेट्रिक्स सहेजे गए');
    } else {
      btn.disabled = false;
      showToast('मेट्रिक्स सहेजने में त्रुटि आई');
    }
  } catch {
    btn.disabled = false;
    showToast('गेटवे से संपर्क नहीं हो सका');
  }
}

/* ---------------- Keyboard Shortcuts (SPEC §8) ---------------- */
// Esc = Stop voice, F2 = Repeat to her, F4 = Pause.
// Active ONLY when no text input, textarea, or select has focus!
function handleGlobalKeydown(e) {
  if (!appState.callActive) return;
  const tag = document.activeElement?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) {
    return;
  }

  if (e.key === 'Escape') {
    e.preventDefault();
    sendStopVoice();
  } else if (e.key === 'F2') {
    e.preventDefault();
    sendRepeat();
  } else if (e.key === 'F4') {
    e.preventDefault();
    togglePause();
  }
}

/* ---------------- Event Binding & Boot ---------------- */

function bindEvents() {
  // Setup screen
  $('btn-grant-mic').addEventListener('click', async () => {
    try {
      await audio.ensureMicPermission();
      await populateDevices();
      showToast('माइक अनुमति मिल गई');
    } catch {
      showToast('ब्राउज़र ने माइक अनुमति रोक दी है');
    }
  });
  $('btn-refresh-devices').addEventListener('click', populateDevices);
  $('btn-run-selftest').addEventListener('click', runFullSelfTest);
  for (const id of ['dev-shopper-in', 'dev-stylist-in', 'dev-shopper-out', 'dev-stylist-out']) {
    $(id).addEventListener('change', persistSelectedDevices);
  }
  $('btn-start-anyway').addEventListener('click', () => showScreen('screen-precall'));
  $('btn-to-precall').addEventListener('click', () => showScreen('screen-precall'));

  // Before call screen
  $('btn-back-setup').addEventListener('click', () => showScreen('screen-setup'));
  $('shopper-name').addEventListener('input', updateGreetingPreview);
  $('precall-form').addEventListener('submit', (e) => {
    e.preventDefault();
    void startLiveCall();
  });

  // Live call controls
  $('btn-greet').addEventListener('click', sendGreet);
  $('btn-repeat').addEventListener('click', sendRepeat);
  $('btn-stop-voice').addEventListener('click', sendStopVoice);
  $('btn-pause').addEventListener('click', togglePause);
  $('btn-hear-telugu').addEventListener('click', toggleHearWhatSheHears);
  $('btn-duck-original').addEventListener('click', toggleDuckOriginal);
  $('btn-end-call').addEventListener('click', () => void endLiveCall());
  $('btn-dismiss-alarm').addEventListener('click', () => $('silent-alarm-banner').classList.add('hidden'));

  // Demo simulator strip (only active in mockMode)
  document.querySelectorAll('[data-demo-text]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendWs({
        type: 'demo.inject',
        direction: btn.dataset.demoDir,
        text: btn.dataset.demoText,
        final: true,
      });
    });
  });
  $('btn-demo-send').addEventListener('click', () => {
    const input = $('demo-text-input');
    const text = input.value.trim();
    if (!text) return;
    sendWs({
      type: 'demo.inject',
      direction: $('demo-dir-select').value,
      text,
      final: true,
    });
    input.value = '';
  });
  $('demo-text-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('btn-demo-send').click();
    }
  });

  // After call screen
  $('btn-copy-thankyou').addEventListener('click', async () => {
    const text = $('thankyou-text').textContent || '';
    try {
      await navigator.clipboard.writeText(text);
      showToast('धन्यवाद संदेश कॉपी हो गया');
    } catch {
      showToast('कॉपी नहीं हो सका — कृपया टेक्स्ट चुनकर कॉपी करें');
    }
  });
  $('btn-toggle-all-cards').addEventListener('click', () => {
    appState.showAllCards = !appState.showAllCards;
    void renderAfterCallCards();
  });
  $('btn-save-metrics').addEventListener('click', () => void saveMetricsNow());
  $('btn-new-call').addEventListener('click', () => {
    appState.selectedProductIds.clear();
    updateGreetingPreview();
    showScreen('screen-precall');
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', handleGlobalKeydown);

  // Hot-plug USB headset / virtual cable refresh
  if (navigator.mediaDevices?.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (!$('screen-setup').classList.contains('hidden')) {
        void populateDevices();
      }
    });
  }
}

bindEvents();
void initAuthScreen();
