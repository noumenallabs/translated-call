# Translation inside WhatsApp Web: how the parts fit

For the experimental `npm run start:engines` mode, see its [decisions](adr/README.md). The rest of this page describes normal calls.

The owner starts a call in WhatsApp Web. A small popup shows on the call with a voice animation, an on/off
toggle, a settings sheet, subtitles and a conversation panel. Everything else happens in the background. There is no separate website.

```
WhatsApp Web tab (page world)       extension                              laptop
page.js  <-- window.postMessage --> relay.js <-- port --> background.js <-- WebSocket --> src/server.ts
                                    popup.js (draws the popup)
```

| File | Job |
|---|---|
| `extension/page.js` | Page world. Swaps WhatsApp's microphone for a mix we control, taps the customer's voice, plays translated voices, reports the call state. No network, no UI. |
| `extension/relay.js` | Isolated world. Passes messages between `page.js` and `background.js`; mounts the popup where the call shows. |
| `extension/popup.js` | Isolated world. Draws the popup into a given document. Knows nothing about audio or network. Its language list is kept equal to `src/languages.ts` by a test. |
| `extension/background.js` | Service worker. Decides what happens: one WebSocket per call, on/off, languages, reconnecting. |

"owner" is the person using the laptop and "customer" the person called. On the server's WebSocket they are `stylist` and `shopper`.

## What WhatsApp Web does (read from its live code, 2026-12-22)

- Call audio does **not** arrive as RTCPeerConnection tracks. Its wasm engine plays through an `AudioWorkletNode` connected to
  `AudioContext.destination`, or to a `MediaStreamAudioDestinationNode` feeding an `<audio>` element.
- It opens the microphone with `getUserMedia`, in the tab or in the pop-out window (`targetWindow`).
- `window.require('WAWebCallCollection')` holds `activeCall` and fires `change:activeCall` and `change:isInConnectedCall`.
  `activeCall.selfMicMuted` is the owner's mute. `require` returns null until the module has loaded, and `activeCall`
  is missing until the first call.
- The call shows in a player inside the tab, a pop-out window (`/call/popout…` or `about:blank`), or a Document
  picture-in-picture window. The call code always runs in the tab. A pop-out can also be written to before it loads, and
  then it has the tab's own address.
- Its content security policy blocks the page from reaching our server. The extension's service worker is not blocked.

## Rules that must hold

1. Every call starts with translation off; the owner switches it on for a customer. Nothing is translated until the
   customer's language is known: it is the one last chosen for their chat, or the owner is asked. A language is never
   carried from one person to another. For a group, or where WhatsApp doesn't say who is on the call, it is asked each time. On: the customer hears only the translated voice, never the owner's own. Off: they hear the owner as in a normal call.
   Coming back to a call that was being
   translated, after a second one, it says so ("Translation is off. Switch it on") with the alert sound.
2. Off means off: no audio leaves the browser, and the server session for the call is ended.
3. No spoken greeting (Hemanth, 24 Dec 2026): once switched on, both sides are sent for translation straight away.
   The extension still sends `call.greeting_done` after `call.start` to open the customer's side on the server.
4. Muted in WhatsApp: the owner's voice is not sent for translation. Where WhatsApp's mute can't be read, the owner is
   translated rather than silently left out. Without the call collection the call ID is null. Never restore on/off
   state across tabs using missing IDs.
5. If translation breaks (server gone or crashing, extension reloaded, a microphone we can't switch), the owner's
   own voice comes back after about 4 to 6 seconds at most and the popup says so. Never a silent call. It comes back by itself
   when the translator works again; after a lasting failure the switch turns off and the owner can switch it on again.
6. No text, names, numbers or audio are stored or logged; who a call is with is left out of the diagnostics. Only the owner's language and voice, whether subtitles are shown and each
   chat's language are remembered (`chrome.storage.local`; a chat is kept as a hash of its id).
   While a call lasts, `chrome.storage.session` (memory only) holds its id, the server's id for it, the customer's
   language, on/off and whether the backup translator is on, in case Chrome restarts the worker.
7. Outside calls nothing is captured, and WhatsApp works as if the extension were not there.
8. Sarvam only: a line that ends unfinished (on a bare number, a comma or a word like "and") waits 0.9 s for the rest,
   longer while the speaker goes on (`src/line.ts`). The pieces are put together as heard.
   The owner's speech is transcribed word for word. Lines that queue behind a slow one are merged.
   **What the vendors return is spoken** (Hemanth, 28 Dec 2026: "let the apis figure it out, we are just integrating them").
   The app does not check a translation's numbers, its yes or no or its length, and never rewrites a price. So a wrong price or a
   lost "not" is spoken with no warning: the two people on the call ask each other. The second translator is asked only when the
   first is slow or fails. The chat model's reply is still refused when it is not a translation at all (several lines, far longer
   than the line, or not in the wanted language).
   **Nothing is added** by asking: both engines are told to say only what was said, with nothing for tone or politeness, and
   are not given the shop's words. The speech service gets no word hints either, as it writes a hinted word when the sound is unclear.
   Gemini's voice is kept back until its line is whole, for both sides, so that an echo can be left out. Noise it did not also
   write down as speech, and talk about the translation, are not played. **The two people talk to each other**: "I didn't get that" is translated
   like any line, and the app answers nothing by itself. A customer's own English is heard too, unless it is what the owner
   said just before. A voice that fails before any sound is asked for once more. A line keeps the language it was heard in.
9. Sarvam only: when the owner spoke and no words came back, they are told ("Didn't catch that"). When the speech service
   can't be reached for 6 seconds, translation switches off and the owner's own voice comes back. When audio stops in the
   middle of speech, as on muting, the line is finished with what was heard.
10. Sarvam only: the customer is heard in the language picked in the popup. Their line is not spoken when it is the
   owner's own voice coming through the other phone: in whatever letters, it says what the owner just said, before the customer could
   have heard it from us. A longer line in English that shares half its words with what the owner just said counts too. A single
   word, such as "hello", can still slip through.

## Voice messages

Translating WhatsApp voice messages is separate from calls, and nothing in it runs until the owner presses a button.

| File | Job |
|---|---|
| `extension/notes-page.js` | Page world. Says which messages are voice messages, hands over their sound, and sends a reply with WhatsApp's own code, as Ogg Opus. |
| `extension/notes.js` | Isolated world. The Translate button, the card under a message, and the reply: record, check, Send. Closed shadow roots. |
| `src/note.ts` | `POST /note` on the translator: speech to text (in pieces), translation, and the voice when asked. |
| `src/local-notes.ts` | The same work on this computer, for the two choices below. Models load at the first message that needs them. |

- Each chat has its own customer language, asked for the first time and changed from "Translated from …" on a translation or the arrow beside the reply button. The call popup's language is
  never carried into a chat: nothing is preselected for a chat that has none. It is kept by a SHA-256 fingerprint of the
  chat's id (`noteLangs` in the extension's storage).
- A reply is sent only by pressing Send, only into the chat it was recorded for, and never offered again after a failed send.
- Voice replies are for one person, not groups. Voice messages need the translator on this computer: a hosted translator takes
  calls only.
- "Voice messages use", in the reply sheet, is remembered for both directions. **Sarvam** is the default and needs the key.
  **This computer** listens and speaks here and has Sarvam translate. **Fully offline (experimental)** does all three here and
  needs no key. The last two need `npm run setup:local` and `npm run setup:voices` ([HYBRID.md](HYBRID.md#voice-messages)).
  Neither ever falls back to Sarvam for the part that was to happen here. Calls are not affected.
- The preview shows the words heard from the owner's recording, then what the customer will hear, then that translated back.
  Read the first to catch a mishearing and the last to catch a wrong translation.
- No audio or words are stored or logged. They stay in the tab's memory until it is reloaded. Their cost is not shown.
- The WhatsApp modules used (`WAWebCollections`, `WAWebDownloadManager`, `WAWebMediaOpaqueData`, `WAWebPrepRawMedia`) and the
  `data-id` of a chat row were read from WhatsApp Web's code on 28 December 2026. They can change with any WhatsApp update.

## The extension-only edition

`pilot/` packages this extension for shops with no program to install (`BROWSER-PILOT.md`). `page.js`, `relay.js`, `popup.js` and `background.js` are the same files. Voice messages are left out: they need the program. In place of the WebSocket, `background.js` uses `pilot/gateway.ts`: the server's `CallSession` and Sarvam vendors, bundled into the service worker. A change to any of them reaches both editions, so `CallSession` and what it imports must keep working without Node. `npm run check:pilot` shows that it does.

## When the browser pauses our audio

The owner's voice reaches WhatsApp through the extension's `AudioContext`, with translation on or off. While the browser
has it paused, the customer hears nothing. `page.js` starts it again at once and drops the translations that were waiting
for the customer, so none is played late, and the popup says a line may be lost. If it won't start within 2 seconds the
popup says to end the call and call again. This is an exception to rule 5: the owner's voice can't be moved to the real
microphone during a call.

## Messages: page.js <-> relay.js (`window.postMessage` on the page's own origin)

From the page, `{ __tc: 'page', type, ... }`:

| type | fields | meaning |
|---|---|---|
| `call` | `state: 'none' \| 'ringing' \| 'connected'`, `id: string \| null`, `peer?: { id, name, group, video }` (from `activeCall.peerJid` and its chat), `muted: boolean`, `raw: boolean` (WhatsApp has the real microphone, because our mix failed), `stuck: boolean` (the browser paused our audio and it won't start, so the customer can't hear the owner) | sent on every change and in answer to `hello` |
| `voice-lost` | | a translation for the customer was dropped because the browser paused our audio |
| `debug` | `stats`: counts and levels, and `muteRead`: `whatsapp`, `unreadable` or `guess` | every 2 s during a call, for `metrics/debug.jsonl`; `call.muted` in it says what was read |
| `audio` | `from: 'owner' \| 'customer'`, `pcm: base64` (16 kHz mono PCM16) | only while connected and translation is on; owner frames not while muted (also while a translation plays: the server drops echoes) |
| `level` | `value: 0..1`, `who?: 'owner' \| 'customer'` | loudest of all voices, about 15 a second while connected; `who` is the louder person, when one is loud enough to be speaking |
| `voice-end` | `to: 'owner' \| 'customer'`, `id` | the queued voice with this id has finished playing. Not sent for dropped voices. Late while the owner is muted or WhatsApp has no microphone open, because voices for the customer wait then |

To the page, `{ __tc: 'ext', type, ... }`:

| type | fields | meaning |
|---|---|---|
| `hello` | | ask for the current `call` |
| `translate` | `on: boolean` | which voice the customer hears. The page starts at `false`, goes back to it when a call ends, and ignores `true` outside a call |
| `voice` | `to`, `id`, `pcm`, `sampleRate`, `last: boolean` | queue a translated voice; `last` closes the id, and can come with an empty `pcm`. Ignored while `translate` is off |
| `stop` | | drop everything queued |
| `tick` | `kind: 'alert'` | small sound in the owner's ear only |

## Messages: relay.js <-> background.js (port named `call`)

The relay forwards the page's messages as they are. After a reconnect `set` can arrive before `call`.
If the port stays closed for 2 seconds the relay itself gives the owner's own voice back and shows "Translation stopped". It also sends `{ type: 'window', kind: 'tab' \| 'popout' }` when it connects,
and the popup's choices as `{ type: 'set', on?, customerLang?, ownerLang?, voice?, backup?, captions? }`. The background sends the page's messages above plus:

| type | fields |
|---|---|
| `state` | `call: boolean`, `on: boolean`, `status: 'off' \| 'connecting' \| 'live'`, `problem: string \| null`, `final` (another try can't fix it), `person` (their name, or empty), `known` (their chat is known), `video`, `ringing`, `askOwn`, `customerLang` (null until chosen), `ownerLang`, `voice` (`female` or `male`, sent in `call.start` as `stylistGender`), `model` (sent to the translator in `call.start`; it wins over `GEMINI_LIVE_MODEL`), `backup: boolean`, `popout: boolean` (a pop-out window is open), `unavailable?: string[]` (customer languages the keys given can't do), `noKey?: string[]` (models the keys given can't run), `captions: boolean`, `lines: []` (the call's lines, at most 200, empty when subtitles are off), `cost: { inr, usd } \| null` (what the call has cost so far) |
| `level` | `value`, `who?` |

`on` is what the owner chose. `status` and `problem` say what is really happening.

## popup.js

Sets `globalThis.TcPopup = { mount(doc, { onSet }) }`. `mount` returns `{ update(state), level(value, who), remove(), place({ x, bottom } | null), isOpen(), host }`, where `state` is the
message above and `place` puts the middle of the pill's lower edge at that point, or hides it.
It draws in a shadow root in `doc`, so WhatsApp's styles and ours can't mix.

## What is watched

- The customer's sound missing for 15 seconds, or the owner's for 5 while not muted: the popup says so, with the alert sound.
- A microphone that gives next to nothing, also after changing it in the middle of a call (`mic-quiet`).
- A speech connection that takes 5 seconds of speech and answers nothing is replaced, and what was said is sent again.
- Gemini giving no answer to a sentence: the owner is told. After three in a row Sarvam takes over the call, those sentences included.
- The words of an echo begin while the voice still plays. The same words said after it are an answer, and are translated.

## Subtitles

The CC button on the popup shows or hides the last 3 lines of the call, as bubbles over the card. On a video call they
start hidden and show only the latest line, so as not to cover what is being shown. "Whole conversation", on the
subtitles, opens it down the right side, where the window is at least 700 pixels wide and the call's buttons are at least
320 from its top; the card becomes its header, and the panel stops above the buttons. A menu or dialog of WhatsApp's there
puts it away until it closes. A customer's line is the translation, with what
was heard under it. The owner's line is what was heard, with "Means" under it: the server translates what it spoke
back into the owner's language (`turn.back`), one more text translation per line, only while subtitles are on. It uses the
text translator even when a Gemini model does the voices, so with a Sarvam key that text goes to Sarvam. If it can't be
translated back (for example with only a Gemini key), the line shows what was spoken as it is. A line shows once it is
translated, so it can't stop a mistake before it is heard.

The words stay in `background.js`'s memory until the call ends or translation is switched off. They go to the popup
over the extension's own port, never to the page, and are drawn in a closed shadow root nested inside the popup's open shadow host so WhatsApp's page can't read the transcripts.

## Cost

Each service says what it charged as it happens (`onCost`), at the prices in `src/prices.ts`, and the session adds it up per call,
across reconnects and changes of language or model (`cost`, with the total so far). Rupees and dollars are never turned into each other.

- Sarvam listening is charged by the second of sound sent, so a quiet stretch is not sent (`src/vendors/sarvam-stt.ts`): after
  1.1 s below an RMS of 150 (16-bit samples) sending stops, and the last 0.5 s before the next sound goes first.
- Sarvam: seconds of sound sent on each connection, corrected at its end to the `audio_duration_s` that Sarvam says it charges for
  (a connection that breaks off never says); the tokens in the chat model's reply; characters for Mayura and the voice, at the price
  of the voice model in use. `SARVAM_PLAN` sets the plan. Finding the language itself adds nothing: an older FAQ says 10%, the price
  page has one price for realtime. The translator that lost the race counts for Mayura and not for the chat model, whose reply never came.
- Gemini Live: `usageMetadata`, once per answer. The prompt holds everything said in the session so far and is charged again for every
  answer, so a long call costs more per line. Google also charges for transcripts, as text output.
  When it doesn't list them, they are worked out from their length.
- Gemini 4 Live Translate: 25 tokens for each second heard and spoken, as Google's own price per minute has it.

Neither has been compared with a real bill yet.

## Reaching the server

"Your voice" in the popup is the voice the customer hears for the owner. It also sets the speaker's gender in the
translation, so that verb forms match it. Gemini 4 Live Translate takes the voice but has no way to be told the gender.

A line that timed out comes as `translation_failed` with `reason: 'slow'`. Fatal speech errors (including local recognition stopping) switch translation off and restore the owner's own voice so a call never goes silent.

`call.start` carries a `model`: `sarvam` (speech to text, translation and speech all by Sarvam), or `gemini-live-1` where the
owner switched "Use backup translator" on. The switch is for that call only, and is offered only where the program has both keys.
`session.ready` lists in `noKey` the models the given keys can't run. With no Sarvam key Gemini translates every call. Gemini
doesn't do Odia, so an Odia customer goes to Sarvam.
Where the program translates on this computer (experimental, [HYBRID.md](HYBRID.md)), `session.ready` says `local: true` and the
worker asks `computer.status` with every ping. The answer fills the "This computer" view in the settings, and its `slow` puts a
warning on the card.

If Gemini fails during a call and there is a Sarvam key, that side carries on with Sarvam and the popup says so.

`background.js` connects to `ws://127.0.0.1:8080/ws`. The server listens on this computer only. It lets a connection in only
when it comes from the same computer, not through a proxy, and its `Origin` is
`chrome-extension://klhghhmbmphpcbkaajfojcckhaaciffi`. That id is fixed by `key` in the manifest, and a web page can't fake its
origin. Everything else is refused. Another program on the same computer can fake it, and could then use up Sarvam credit.

## A hosted server

With `hosted` = `{ server, key }` in `chrome.storage.local`, the worker connects there, sends `{type: 'auth', key, version}` first, and
switches translation off with the reason if it gets `auth.refused`. Without it, nothing changes. See `HOSTING.md`.

A client's copy names the server as `hosted_server` in its manifest. It takes only the key from storage, opens `setup.html` when it
is installed or switched on before set up, and never uses a translator on the computer. Setup sends `auth` with `check: true`, which
answers `auth.ok` without taking the key's seat.

Changing the hosted server or key switches translation off, clears the old context and account state and requires explicit reactivation. A planned reconnect waits for the active tab's voice-end signal for the correct listener, up to the existing forced reconnect deadline. Acknowledgement means local playback finished. It cannot prove delivery over WhatsApp.

## Cost records

The local requests.jsonl report records late stream corrections separately. Run `npm run costs` to see the subtitle's translation under `translate-back`, sum corrections and ignore repeated record IDs. The call summary remains a snapshot taken at hangup. A late correction appears on its arrival date. Provider invoices remain authoritative.
