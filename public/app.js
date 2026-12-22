/*
 * Call translation page controller (vanilla ES module, no build step).
 * In code and on the wire, "stylist" is the owner using this page and "shopper" is the customer.
 * Protocol matches src/server.ts + src/session.ts per docs/SPEC.md v1.2.
 *
 * PRIVACY: NEVER persist transcripts, shopper names, or audio to localStorage/sessionStorage.
 * Only audio device labels & IDs (via audio.js) and the two chosen languages are persisted.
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
} from '/cards.js';

const STATE_LABELS = {
  ready: 'Ready. Press Greet',
  idle: 'Ready. Press Greet',
  greeting: 'Greeting is playing',
  listening: 'Listening',
  shopper_speaking: 'Customer is speaking',
  translating: 'Translating',
  speaking_to_shopper: 'Customer is listening',
  speaking_to_stylist: 'Playing their words to you',
  your_turn: 'Your turn',
  paused: 'Paused',
  ended: 'Call ended',
  reconnecting: 'Reconnecting',
};

const ACTIVE_STATES = new Set([
  'shopper_speaking',
  'translating',
  'speaking_to_shopper',
  'speaking_to_stylist',
  'greeting',
]);

const FLAG_LABELS = {
  check_number: { text: 'Check number', cls: 'pill-warn' },
  say_again: { text: 'Asked to repeat', cls: 'pill-info' },
  loop_dropped: { text: 'Echo ignored', cls: 'pill-danger' },
  failed: { text: 'Translation failed', cls: 'pill-danger' },
  voice_failed: { text: 'Voice failed', cls: 'pill-danger' },
  fallback: { text: 'Backup translator', cls: 'pill-neutral' },
};

const LANG_STORAGE_KEY = 'tc.languages.v1';
const METRICS_NOTE = 'Call stats hold only times and counts, never names or words.';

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
  ownerLang: 'en',
  customerLang: 'hi',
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
  window.scrollTo(0, 0);
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function formatDelay(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Live lines are read at a glance, so they shrink in steps instead of scrolling away. */
function setLiveLine(id, html, length) {
  const el = $(id);
  el.classList.remove('is-empty');
  el.dataset.length = length > 170 ? 'long' : length > 80 ? 'medium' : 'short';
  el.innerHTML = html;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/* Highlight every number / ₹ price / decimal / unit digit run inside translated text */
function highlightDigitsHtml(text) {
  // Matches ₹18,500, 18,500, 5.5, 4-5, etc. The capture group keeps the numbers in the split, at odd places.
  return String(text ?? '')
    .split(/((?:₹\s*)?\d+(?:[,–-]\d+)*(?:\.\d+)?)/)
    .map((part, i) => (i % 2 ? `<mark class="num-pill">${escapeHtml(part)}</mark>` : escapeHtml(part)))
    .join('');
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

/* ---------------- Languages ---------------- */

function ownerLanguage() {
  return appState.store.languages.owner.find((l) => l.code === appState.ownerLang);
}

function customerLanguage() {
  return appState.store.languages.customer.find((l) => l.code === appState.customerLang);
}

/** HTML lang tag. Odia is "od" on the wire but "or" in browsers. */
function langTag(code) {
  return code === 'od' ? 'or' : code;
}

function pickedValue(radioName) {
  return document.querySelector(`input[name="${radioName}"]:checked`).value;
}

/** Same rule as renderTemplate in src/config.ts: no name leaves no gap. */
function fillName(template, name) {
  return name ? template.replaceAll('{name}', name) : template.replace(/\s*\{name\}/g, '');
}

function setupLanguagePickers() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(LANG_STORAGE_KEY)) || {};
  } catch {
    // Start from the store defaults
  }
  const { languages, pair } = appState.store;
  const fill = (id, list, savedCode, defaultCode) => {
    const chosen = list.some((l) => l.code === savedCode) ? savedCode : defaultCode;
    $(id).innerHTML = list
      .map((l) => {
        const own = l.nativeName === l.name ? '' : `<span class="choice-sub">${escapeHtml(l.name)}</span>`;
        return `
          <label class="choice">
            <input type="radio" name="${id}" value="${escapeHtml(l.code)}" ${l.code === chosen ? 'checked' : ''} />
            <span class="choice-face"><span class="choice-main" lang="${langTag(l.code)}">${escapeHtml(l.nativeName)}</span>${own}</span>
          </label>
        `;
      })
      .join('');
  };
  fill('owner-lang', languages.owner, saved.owner, pair.stylist.language);
  fill('customer-lang', languages.customer, saved.customer, pair.shopper.language);
  readLanguagePickers();
}

function readLanguagePickers() {
  appState.ownerLang = pickedValue('owner-lang');
  appState.customerLang = pickedValue('customer-lang');
  updateGreetingPreview();
}

function handleLanguageChange() {
  readLanguagePickers();
  try {
    localStorage.setItem(LANG_STORAGE_KEY, JSON.stringify({ owner: appState.ownerLang, customer: appState.customerLang }));
  } catch {
    // Ignore storage quota errors
  }
}

function updateGreetingPreview() {
  const lang = customerLanguage();
  $('greeting-lang').textContent = lang.name;
  $('greeting-preview-text').textContent = fillName(lang.greeting, $('shopper-name').value.trim());
  $('greeting-preview-text').lang = langTag(lang.code);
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
  el.textContent = formatDelay(ms);
  el.className = 'metric-chip-value ' + (ms <= 2000 ? 'is-good' : ms <= 3000 ? 'is-warn' : 'is-bad');
}

function updateConnectionUi(status) {
  const dot = $('conn-dot');
  const label = $('conn-label');
  if (!dot || !label) return;
  dot.classList.remove('is-off', 'is-wait');
  if (status === 'connected') {
    label.textContent = 'Connected';
  } else if (status === 'reconnecting') {
    dot.classList.add('is-wait');
    label.textContent = 'Reconnecting…';
  } else {
    dot.classList.add('is-off');
    label.textContent = 'Offline';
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
        $('auth-hint').classList.remove('hidden');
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
      errEl.textContent = data.error || 'That link or PIN is not right. Please try again.';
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
      errEl.textContent = 'Could not load the settings. Please try again.';
      errEl.classList.remove('hidden');
      return;
    }
    appState.store = await storeRes.json();
    appState.mockMode = Boolean(appState.store.mockMode ?? appState.mockMode);
    await enterSetupScreen();
  } catch {
    errEl.textContent = 'Could not reach the server. Please try again.';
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

  setupLanguagePickers();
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
    opt.textContent = 'No device found. Allow the microphone first';
    selectEl.appendChild(opt);
    return;
  }
  for (const d of devices) {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.dataset.label = d.label || '';
    opt.textContent = d.label || `${d.kind === 'audioinput' ? 'Microphone' : 'Speaker'} (${d.deviceId.slice(0, 6)})`;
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
    setText('#setup-intro', 'Run these checks before each call. Your device choices are remembered in this browser.');
    setText('#check-cable-a .check-title', 'Chrome extension');
    setText('#check-cable-a .check-sub', 'The "Translated Call bridge" extension is on');
    setText('#fix-cable-a', 'Open chrome://extensions, turn on Developer mode, click "Load unpacked" and pick the extension folder. Then reload this page.');
    setText('#check-cable-b .check-title', 'WhatsApp Web');
    setText('#check-cable-b .check-sub', 'web.whatsapp.com is open and signed in, in this Chrome');
    setText('#fix-cable-b', 'Open web.whatsapp.com in this Chrome window (reload it if it was already open), sign in, then run the checks again. Make the call from WhatsApp Web.');
    setText('#silent-alarm-text', 'No sound from the call. Check that the call is running in WhatsApp Web in this Chrome.');
  }
}

bridge.onStatus(() => applyAudioMode());

async function populateDevices() {
  applyAudioMode();
  const list = await audio.listDevices();
  appState.devices = list;
  const saved = loadSavedDevices();

  const sinkPill = $('setup-sink-pill');
  sinkPill.classList.toggle('hidden', list.setSinkIdSupported);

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
  fillSelect($('dev-stylist-in'), list.inputs, stylistInId, 'Automatic: the mic you plug in, else the default');
  fillSelect($('dev-shopper-out'), list.outputs, shopperOutId);
  fillSelect($('dev-stylist-out'), list.outputs, stylistOutId, 'Automatic: the default speaker or headset');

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
    icon.textContent = '';
  }
  if (detail) detail.textContent = detailText;
  if (fix) fix.classList.toggle('hidden', !showFix);
}

async function runFullSelfTest() {
  const runBtn = $('btn-run-selftest');
  const overall = $('selftest-overall-pill');
  runBtn.disabled = true;
  overall.textContent = 'Checking…';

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
    setCheckStep('cable-a', 'running', 'Checking…', false);
    cableAOk = await bridge.waitForExtension(2500);
    setCheckStep('cable-a', cableAOk ? 'pass' : 'fail', cableAOk ? 'On' : 'Not found', !cableAOk);

    setCheckStep('cable-b', 'running', 'Checking…', false);
    bridge.send({ type: 'status?' });
    await new Promise((r) => setTimeout(r, 600));
    cableBOk = bridge.status().waConnected;
    setCheckStep('cable-b', cableBOk ? 'pass' : 'fail', cableBOk ? 'Open' : 'Not found', !cableBOk);
  } else {
    // Step 1: Cable A loopback (Cable A input -> Cable A output / shopperIn)
    setCheckStep('cable-a', 'running', 'Listening…', false);
    const shopperInId = $('dev-shopper-in').value;
    const shopperInLabel = appState.devices.inputs.find((d) => d.deviceId === shopperInId)?.label || '';
    const cableAOutCandidate = appState.devices.outputs.find((d) =>
      /cable[\s-]*a/i.test(d.label || '') || (shopperInLabel && /cable/i.test(shopperInLabel) && d.label === shopperInLabel.replace(/output/i, 'Input')),
    );
    if (!shopperInId || !cableAOutCandidate) {
      cableAOk = false;
      setCheckStep('cable-a', 'fail', 'Cable A not found', true);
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
        cableAOk ? `${resA.riseDb ?? 0} dB` : (resA.reason === 'device_missing' ? 'No device' : 'Tone not heard'),
        !cableAOk,
      );
    }

    // Step 2: Cable B loopback (Cable B input / shopperOut -> Cable B output)
    setCheckStep('cable-b', 'running', 'Listening…', false);
    const shopperOutId = $('dev-shopper-out').value;
    const shopperOutLabel = appState.devices.outputs.find((d) => d.deviceId === shopperOutId)?.label || '';
    const cableBInCandidate = appState.devices.inputs.find((d) =>
      /cable[\s-]*b/i.test(d.label || '') || (shopperOutLabel && /cable/i.test(shopperOutLabel) && d.label === shopperOutLabel.replace(/input/i, 'Output')),
    );
    if (!shopperOutId || !cableBInCandidate) {
      cableBOk = false;
      setCheckStep('cable-b', 'fail', 'Cable B not found', true);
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
        cableBOk ? `${resB.riseDb ?? 0} dB` : (resB.reason === 'device_missing' ? 'No device' : 'Tone not heard'),
        !cableBOk,
      );
    }
  }

  // Step 3: 2-second Headset mic level meter
  setCheckStep('mic', 'running', 'Listening…', false);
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
    micOk ? `Peak ${Math.round(resMic.peak * 100)}%` : 'Too quiet',
    !micOk,
  );

  // Step 4: Gateway & Sarvam ping
  setCheckStep('ping', 'running', 'Checking…', false);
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
    setCheckStep('ping', pingOk ? 'pass' : 'fail', pingOk ? `${rtt} ms` : (data.error || 'Failed'), !pingOk);
  } catch {
    setCheckStep('ping', 'fail', 'Offline', true);
  }

  const allPassed = cableAOk && cableBOk && micOk && pingOk;
  appState.selftestPassed = allPassed;
  $('btn-to-precall').disabled = !allPassed;
  $('setup-side').classList.toggle('is-ready', allPassed);

  if (allPassed) {
    overall.textContent = 'All checks passed';
    showToast('Audio is ready');
  } else {
    overall.textContent = 'Some checks failed';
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
    updateConnectionUi('connected');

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
          shopper: appState.customerLang,
          stylist: appState.ownerLang,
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
        updateConnectionUi('connected');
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
        pauseLabel.textContent = appState.paused ? 'Resume' : 'Pause';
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
        const heroMain = $('hero-translation');
        const heroOriginal = $('hero-original');
        heroCard.classList.add('is-live-partial');
        if (heroMain.classList.contains('is-empty')) {
          heroMain.textContent = 'Customer is speaking…';
        }
        heroOriginal.textContent = msg.text || '';
        setStateLamp('shopper_speaking');
      }
      break;
    }

    case 'turn.final': {
      handleFinalTurn(msg);
      break;
    }

    case 'tts.audio': {
      // The server says who should hear each line. Only lines for the customer may enter the call.
      const target = msg.direction === 'shopper' ? 'shopper' : 'stylist';
      void audio.playTtsPcm({
        target,
        pcmBase64: msg.pcmBase64,
        sampleRate: msg.sampleRate || 24000,
      });

      if (msg.isGreeting && msg.text) {
        setLiveLine('output-translation', highlightDigitsHtml(msg.text), msg.text.length);
        $('output-source').textContent = '';
        $('output-badges').innerHTML = '<span class="pill pill-info">Greeting</span>';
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
            showToast('Greeting finished. You can both speak now');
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
      const text = noticeText(msg);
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

function noticeText(msg) {
  switch (msg.code) {
    case 'loop_dropped':
      return 'Heard our own voice back and ignored it';
    case 'say_again':
      return 'Customer asked to hear it again. Repeating the last line';
    case 'check_number':
      return 'Check the number. Confirm the price or size';
    case 'voice_failed':
      return 'Voice failed. Press Say it again (F2)';
    case 'greeting_tts_failed':
      return 'Greeting failed. Press Greet again';
    case 'translation_failed':
      return msg.direction === 'shopper'
        ? 'Translation failed. Ask the customer to say it again'
        : 'Translation failed. Please say it again';
    case 'greeting_gate_blocked':
      return 'The customer can be heard after the greeting finishes';
    case 'stt_reconnecting':
      return 'Reconnecting to speech recognition…';
    case 'stt_error':
      return 'Speech recognition error. Please say it again';
    case 'nothing_to_repeat':
      return 'There is no line to repeat yet';
    case 'metrics_write_failed':
      return 'Could not save the call stats';
    case 'call_not_active':
      return 'No call is running';
    case 'demo_disabled':
      return 'Demo mode is off';
    default:
      return msg.message || 'Notice';
  }
}

/** What the customer's line means to the owner. A repeat request has no translation of its own. */
function customerLineText(turn) {
  if (turn.flags?.includes('say_again')) return 'Please say that again';
  return turn.displayText || turn.translatedText || '';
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
    appState.contextTurns.push({
      role: turn.direction,
      lang: turn.srcLang,
      text: String(turn.sourceText || '').slice(0, 1000),
    });
    if (appState.contextTurns.length > 3) {
      appState.contextTurns.splice(0, appState.contextTurns.length - 3);
    }
  }

  if (turn.direction === 'shopper') {
    // Customer spoke: large translation, their own words underneath
    const heroCard = $('hero-card');
    const heroOriginal = $('hero-original');
    const line = customerLineText(turn) || 'Not understood. Ask them to say it again';
    heroCard.classList.remove('is-live-partial');
    setLiveLine('hero-translation', highlightDigitsHtml(line), line.length);
    heroOriginal.textContent = turn.sourceText || '';
    $('hero-badges').innerHTML = renderFlagPills(flags);
  } else if (turn.direction === 'stylist') {
    // Owner spoke: what the customer hears, with numbers highlighted
    const outCard = $('output-card');
    const outSrc = $('output-source');
    const outNums = $('output-numbers-strip');
    const hasCheckNum = flags.includes('check_number');

    outCard.classList.toggle('has-number-warning', hasCheckNum);
    const line = turn.displayText || turn.translatedText || '';
    setLiveLine('output-translation', highlightDigitsHtml(line), line.length);
    outSrc.textContent = turn.sourceText ? `You said: ${turn.sourceText}` : '';
    $('output-badges').innerHTML = renderFlagPills(flags);

    if (Array.isArray(turn.numbers) && turn.numbers.length > 0) {
      const chips = turn.numbers
        .map((n) => {
          const val = typeof n.value === 'number'
            ? (n.currency ? formatINR(n.value) : String(n.value))
            : (n.source || '');
          // Already highlighted in the line above
          if (line.includes(val.replace('₹', ''))) return '';
          return val ? `<span class="num-pill">${escapeHtml(val)}</span>` : '';
        })
        .filter(Boolean)
        .join('');
      if (chips) {
        outNums.innerHTML = `<span>Number heard:</span> ${chips}`;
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
  // The newest line from each side is already on screen in large type.
  const newest = new Set(['shopper', 'stylist'].map((d) => appState.turns.find((t) => t.direction === d)));
  const earlier = appState.turns.filter((t) => !newest.has(t));
  if (earlier.length === 0) {
    container.innerHTML = '<p class="transcript-empty">Older lines move down here as you talk.</p>';
    return;
  }

  container.innerHTML = earlier
    .map((t) => {
      const isShopper = t.direction === 'shopper';
      const translated = highlightDigitsHtml(isShopper ? customerLineText(t) : t.displayText || t.translatedText || '');
      const spoken = escapeHtml(t.sourceText || '');
      // The owner's own language comes first on every line.
      const [main, sub] = isShopper ? [translated, spoken] : [spoken, translated];
      return `
        <div class="turn-row ${isShopper ? 'is-shopper' : 'is-stylist'}">
          <span class="turn-dir">${isShopper ? 'Customer' : 'You'}</span>
          <div class="turn-text">
            <div class="turn-text-main">${main}</div>
            <div class="turn-text-sub">${sub}</div>
          </div>
          <div class="turn-meta">${renderFlagPills(t.flags)}</div>
        </div>
      `;
    })
    .join('');
}

function renderProductShelf() {
  const products = appState.store.products;
  const hasProducts = products.length > 0;
  $('shelf-panel').classList.toggle('hidden', !hasProducts);
  $('live-main').classList.toggle('has-shelf', hasProducts);
  if (!hasProducts) return;

  const shelf = $('product-shelf');
  shelf.innerHTML = products
    .map((p) => {
      const selected = appState.selectedProductIds.has(p.id);
      return `
        <button type="button" class="product-item ${selected ? 'is-selected' : ''}" data-product-id="${escapeHtml(p.id)}">
          <span class="product-name">${escapeHtml(p.name)}</span>
          <span class="product-price-row">
            <span class="product-price">${escapeHtml(formatINR(p.price))}</span>
            ${selected ? '<span class="product-check">Shown</span>' : ''}
          </span>
        </button>
      `;
    })
    .join('');

  $('selected-count-pill').textContent = `${appState.selectedProductIds.size} shown`;

  shelf.querySelectorAll('[data-product-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.productId;
      if (!appState.selectedProductIds.delete(id)) appState.selectedProductIds.add(id);
      renderProductShelf();
    });
  });
}

/* ---------------- Demo mode ---------------- */

function demoLine(direction, key) {
  const lang = direction === 'shopper' ? customerLanguage() : ownerLanguage();
  // The greeting quotes the phrase that asks for a repeat.
  if (key === 'sayAgain') return lang.greeting.match(/'([^']+)'/)[1];
  return lang.demo[key];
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

  $('live-shopper-name').textContent = appState.shopperName || 'Customer';
  $('live-pair').textContent = `${customerLanguage().name} and ${ownerLanguage().name}`;
  $('hero-label').textContent = `They said, translated to ${ownerLanguage().name}`;
  $('output-label').textContent = `They hear, in ${customerLanguage().name}`;
  $('hero-original').lang = langTag(appState.customerLang);
  $('output-translation').lang = langTag(appState.customerLang);
  $('hero-translation').dataset.length = 'short';
  $('output-translation').dataset.length = 'short';
  $('hero-translation').textContent = 'Press Greet when the customer answers';
  $('hero-translation').classList.add('is-empty');
  $('hero-original').textContent = '';
  $('hero-badges').innerHTML = '';
  $('output-translation').textContent = `Your words in ${customerLanguage().name} will show here`;
  $('output-translation').classList.add('is-empty');
  $('output-source').textContent = '';
  $('output-badges').innerHTML = '';
  $('output-numbers-strip').classList.add('hidden');
  $('silent-alarm-banner').classList.add('hidden');
  $('demo-strip').classList.toggle('hidden', !appState.mockMode);
  $('btn-greet').classList.add('is-primary-action');
  $('btn-greet').classList.remove('is-greet-done');
  $('btn-pause').classList.remove('is-paused');
  $('btn-pause-label').textContent = 'Pause';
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
      showStageNotice('No audio device found. Use the demo buttons below', 'info', 6000);
    } else {
      showStageNotice(`Audio did not start: ${err?.message || 'check your microphone'}`, 'error', 7000);
    }
  }
}

function sendGreet() {
  setStateLamp('greeting');
  const heroMain = $('hero-translation');
  if (heroMain.classList.contains('is-empty')) heroMain.textContent = 'Their first words will show here after the greeting';
  sendWs({ type: 'call.greet', shopperName: appState.shopperName });
  showToast(`Playing the greeting in ${customerLanguage().name}`);
}

function sendRepeat() {
  if (!sendWs({ type: 'call.repeat' })) return;
  showToast('Repeating the last line to the customer');
}

function sendStopVoice() {
  audio.stopAllVoice();
  sendWs({ type: 'call.stop_voice' });
  showToast('Voice stopped');
}

function togglePause() {
  const next = !appState.paused;
  appState.paused = next;
  sendWs({ type: 'call.pause', paused: next });
  $('btn-pause').classList.toggle('is-paused', next);
  $('btn-pause-label').textContent = next ? 'Resume' : 'Pause';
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
  const btn = $('btn-hear-customer');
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
      thankYouText: fillName(customerLanguage().thankYou, appState.shopperName),
      metrics: buildFallbackMetrics(),
    });
  } else {
    // Safety fallback if socket closes before summary arrives
    setTimeout(() => {
      if (appState.callActive) {
        handleCallSummary({
          thankYouText: fillName(customerLanguage().thankYou, appState.shopperName),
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
    storeId: appState.store.storeId,
    startMs: appState.callStartedAtMs,
    endMs: Date.now(),
    pair: `${appState.customerLang}-${appState.ownerLang}`,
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
  $('sum-p50').textContent = p50Val ? formatDelay(p50Val) : '—';
  $('sum-p95').textContent = p95Val ? formatDelay(p95Val) : '—';
  $('sum-num-flags').textContent = String(m.numberFlags ?? 0);
  $('sum-errors').textContent = `${m.failedTurns ?? 0} / ${m.loopDrops ?? 0}`;
  $('summary-call-id').textContent = m.callId || '—';

  $('thankyou-lang').textContent = customerLanguage().name;
  $('thankyou-text').textContent = msg.thankYouText;
  $('thankyou-text').lang = langTag(appState.customerLang);
  if (msg.metricsSaved) {
    $('metrics-status-text').textContent = `Call stats saved. ${METRICS_NOTE}`;
    $('btn-save-metrics').disabled = true;
    $('btn-save-metrics').textContent = 'Saved';
  } else {
    $('metrics-status-text').textContent = METRICS_NOTE;
    $('btn-save-metrics').disabled = false;
    $('btn-save-metrics').textContent = 'Save call stats';
  }

  appState.showAllCards = appState.selectedProductIds.size === 0;
  showScreen('screen-after');
  await renderAfterCallCards();
}

async function renderAfterCallCards() {
  const grid = $('cards-grid');
  const allProducts = appState.store.products;
  $('cards-section').classList.toggle('hidden', allProducts.length === 0);
  if (allProducts.length === 0) return;
  const chosen = appState.showAllCards
    ? allProducts
    : allProducts.filter((p) => appState.selectedProductIds.has(p.id));

  $('shown-cards-count').textContent = String(chosen.length);
  $('btn-toggle-all-cards').textContent = appState.showAllCards ? 'Only products I showed' : 'Show all products';
  grid.innerHTML = '';

  if (chosen.length === 0) {
    grid.innerHTML = '<p class="cards-empty">No products were shown on this call.</p>';
    return;
  }

  for (const product of chosen) {
    const box = document.createElement('div');
    box.className = 'png-card-box';

    const canvas = await renderProductCardCanvas(product);
    box.appendChild(canvas);

    const actions = document.createElement('div');
    actions.className = 'png-card-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-secondary btn-sm';
    copyBtn.textContent = 'Copy image';
    copyBtn.addEventListener('click', async () => {
      try {
        const blob = await renderProductCardBlob(product);
        await copyCardImageToClipboard(blob);
        showToast('Card copied. Paste it in the chat');
      } catch {
        showToast('This browser cannot copy images. Download it instead', 3200);
      }
    });

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn-secondary btn-sm';
    dlBtn.textContent = 'Download';
    dlBtn.addEventListener('click', async () => {
      const blob = await renderProductCardBlob(product);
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
      btn.textContent = 'Saved';
      $('metrics-status-text').textContent = `Call stats saved. ${METRICS_NOTE}`;
      showToast('Call stats saved');
    } else {
      btn.disabled = false;
      showToast('Could not save the call stats');
    }
  } catch {
    btn.disabled = false;
    showToast('Could not reach the server');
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
      showToast('Microphone allowed');
    } catch {
      showToast('The browser blocked the microphone');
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
  $('owner-lang').addEventListener('change', handleLanguageChange);
  $('customer-lang').addEventListener('change', handleLanguageChange);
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
  $('btn-hear-customer').addEventListener('click', toggleHearWhatSheHears);
  $('btn-duck-original').addEventListener('click', toggleDuckOriginal);
  $('btn-end-call').addEventListener('click', () => void endLiveCall());
  $('btn-dismiss-alarm').addEventListener('click', () => $('silent-alarm-banner').classList.add('hidden'));

  // Demo simulator strip (only active in mockMode)
  document.querySelectorAll('[data-demo-line]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sendWs({
        type: 'demo.inject',
        direction: btn.dataset.demoDir,
        text: demoLine(btn.dataset.demoDir, btn.dataset.demoLine),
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
      showToast('Message copied');
    } catch {
      showToast('Could not copy. Select the text and copy it');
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
