# Translation inside WhatsApp Web: how the parts fit

The owner starts a call in WhatsApp Web. A small popup shows on the call with a voice animation, an on/off
toggle, a language list and subtitles. Everything else happens in the background. There is no separate website.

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

1. Every call starts with translation off; the owner switches it on for a customer. On: the customer hears only the translated voice, never the owner's own. Off: they hear the owner as in a normal call.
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
6. No text, names or audio are stored or logged. Only the two languages, the owner's voice, the chosen model and whether subtitles
   are shown are remembered (`chrome.storage.local`).
   While a call lasts, `chrome.storage.session` (memory only) holds its id, the server's id for it and on/off, in case Chrome restarts the worker.
7. Outside calls nothing is captured, and WhatsApp works as if the extension were not there.
8. Sarvam only: a line that ends unfinished (on a bare number, a comma or a word like "and") waits 0.9 s for the rest,
   longer while the speaker goes on (`src/line.ts`). Two numbers that a pause separated are never guessed into a price, and
   "2,000" then "800 for the blouse" stays two prices.
   The owner's speech is transcribed word for word, so that "eighteen five" does not arrive as 185. An offer to sell "for" a price
   is told to the translator as one (`src/candidates/sarvam.ts`). Lines that queue behind a slow one are merged. A translation
   that loses a "not" goes to the second translator (`src/meaning.ts`).
   **Lines are passed on, not held** (Hemanth, 28 Dec 2026): there is a person on both sides, and they ask when something isn't clear.
   A price that can be read in two ways is said as it was heard, and the owner is told to check it: they can type it in the chat.
   When both translators, asked separately, give the same numbers and only our own number check disagrees, the line is said and
   flagged (`check_number`). A line is left out when no answer keeps its yes or no, even if both translators agree: the listener
   could hear the opposite. It is also left out when a single translator answered and lost a number, or none answered.
   **Nothing is added** (the same day): both engines are told to say only what was said, with nothing for tone or politeness, and
   are not given the shop's words. The speech service gets no word hints either, as it writes a hinted word when the sound is unclear. A translation much longer than its line (`src/added.ts`) goes to the second translator, and the
   shorter one is said. Gemini's voice is kept back until its line is whole, for both sides. Words swapped for others of the same length are not noticed.
   **Every Gemini line is checked** for its numbers, its yes or no, and added words. One that fails is translated again by Sarvam
   from the words heard, and nobody has to repeat it. **The two people talk to each other**: "I didn't get that" is translated
   like any line, and the app answers nothing by itself. A customer's own English is heard too, unless it is what the owner
   said just before. A voice that fails before any sound is asked for once more. A line keeps the language it was heard in.
9. Sarvam only: when the owner spoke and no words came back, they are told ("Didn't catch that"). When the speech service
   can't be reached for 6 seconds, translation switches off and the owner's own voice comes back. When audio stops in the
   middle of speech, as on muting, the line is finished with what was heard.
10. Sarvam only: the customer is heard in the language picked in the popup. Their line is not spoken when it is the
   owner's own voice coming through the other phone: in whatever letters, it says what the owner just said, before the customer could
   have heard it from us. A longer line in English that shares half its words with what the owner just said counts too. A single
   word, such as "hello", can still slip through.

## Messages: page.js <-> relay.js (`window.postMessage` on the page's own origin)

From the page, `{ __tc: 'page', type, ... }`:

| type | fields | meaning |
|---|---|---|
| `call` | `state: 'none' \| 'ringing' \| 'connected'`, `id: string \| null`, `muted: boolean`, `raw: boolean` (WhatsApp has the real microphone, because our mix failed) | sent on every change and in answer to `hello` |
| `debug` | `stats`: counts and levels, and `muteRead`: `whatsapp`, `unreadable` or `guess` | every 2 s during a call, for `metrics/debug.jsonl`; `call.muted` in it says what was read |
| `audio` | `from: 'owner' \| 'customer'`, `pcm: base64` (16 kHz mono PCM16) | only while connected and translation is on; owner frames not while muted (also while a translation plays: the server drops echoes) |
| `level` | `value: 0..1` | loudest of all voices, about 15 a second while connected |
| `voice-end` | `to: 'owner' \| 'customer'`, `id` | the queued voice with this id has finished playing. Not sent for dropped voices. Late while the owner is muted or WhatsApp has no microphone open, because voices for the customer wait then |

To the page, `{ __tc: 'ext', type, ... }`:

| type | fields | meaning |
|---|---|---|
| `hello` | | ask for the current `call` |
| `translate` | `on: boolean` | which voice the customer hears. The page starts at `false`, goes back to it when a call ends, and ignores `true` outside a call |
| `voice` | `to`, `id`, `pcm`, `sampleRate`, `last: boolean` | queue a translated voice; `last` closes the id, and can come with an empty `pcm`. Ignored while `translate` is off |
| `stop` | | drop everything queued |
| `tick` | `kind: 'check_number' \| 'alert'` | small sound in the owner's ear only |

## Messages: relay.js <-> background.js (port named `call`)

The relay forwards the page's messages as they are. After a reconnect `set` can arrive before `call`.
If the port stays closed for 2 seconds the relay itself gives the owner's own voice back and shows "Translation stopped". It also sends `{ type: 'window', kind: 'tab' \| 'popout' }` when it connects,
and the popup's choices as `{ type: 'set', on?, customerLang?, ownerLang?, voice?, model?, captions? }`. The background sends the page's messages above plus:

| type | fields |
|---|---|
| `state` | `call: boolean`, `on: boolean`, `status: 'off' \| 'connecting' \| 'live'`, `problem: string \| null`, `customerLang`, `ownerLang`, `voice` (`female` or `male`, sent in `call.start` as `stylistGender`), `model` (the model chosen in the popup, sent to the translator in `call.start`; it wins over `GEMINI_LIVE_MODEL`), `popout: boolean` (a pop-out window is open), `unavailable?: string[]` (customer languages the keys given can't do), `noKey?: string[]` (models the keys given can't run), `captions: boolean`, `lines: []` (the last 3 lines for the subtitles, empty when they are off), `cost: { inr, usd } \| null` (what the call has cost so far) |
| `level` | `value` |

`on` is what the owner chose. `status` and `problem` say what is really happening.

## popup.js

Sets `globalThis.TcPopup = { mount(doc, { onSet }) }`. `mount` returns `{ update(state), level(value), remove(), place({ x, bottom } | null), isOpen(), host }`, where `state` is the
message above and `place` puts the middle of the pill's lower edge at that point, or hides it.
It draws in a shadow root in `doc`, so WhatsApp's styles and ours can't mix.

## What is watched

- The customer's sound missing for 15 seconds, or the owner's for 5 while not muted: the popup says so, with the alert sound.
- A microphone that gives next to nothing, also after changing it in the middle of a call (`mic-quiet`).
- A speech connection that takes 5 seconds of speech and answers nothing is replaced, and what was said is sent again.
- Gemini giving no answer to a sentence: the owner is told. After three in a row Sarvam takes over the call, those sentences included.
- The words of an echo begin while the voice still plays. The same words said after it are an answer, and are translated.

## Subtitles

The CC button on the popup shows or hides the last 3 lines of the call. A customer's line is the translation, with what
was heard under it. The owner's line is what was heard, with "Customer hears" under it: the server translates what it spoke
back into the owner's language (`turn.back`), one more text translation per line, only while subtitles are on. It uses the
text translator even when a Gemini model does the voices, so with a Sarvam key that text goes to Sarvam. If it can't be
translated back (for example with only a Gemini key), the line shows what was spoken as it is. A line shows once it is
translated, so it can't stop a mistake before it is heard.

The words stay in `background.js`'s memory until the call ends or translation is switched off. They go to the popup
over the extension's own port, never to the page, and are drawn in a closed shadow root that WhatsApp's page can't read.

## Cost

Each service says what it charged as it happens (`onCost`), at the prices in `src/prices.ts`, and the session adds it up per call,
across reconnects and changes of language or model (`cost`, with the total so far). Rupees and dollars are never turned into each other.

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

A line it holds back because a number doesn't match comes as the notice
`translation_failed` with `reason: 'number'`; the owner is asked to say it again, and it doesn't count as a broken service.

The popup's "Translation model" is sent with `call.start` as `model`: a Gemini Live model, or `sarvam` for speech to text,
translation and speech all by Sarvam. `session.ready` lists in `noKey` the models the given keys can't run; the popup shows
them as "Not set up". The background sends `sarvam` instead of a Gemini choice when Gemini has no key or the customer speaks
Odia, and the popup ticks it; the stored choice stays. It never moves a choice of Sarvam to Gemini.
Sarvam is the model until the owner picks another; with no Sarvam key and none picked, Gemini Live 1 is used.
If Gemini fails during a call and there is a Sarvam key, that side carries on with Sarvam and the popup says so.

`background.js` connects to `ws://127.0.0.1:8080/ws`. The server listens on this computer only. It lets a connection in only
when it comes from the same computer, not through a proxy, and its `Origin` is
`chrome-extension://klhghhmbmphpcbkaajfojcckhaaciffi`. That id is fixed by `key` in the manifest, and a web page can't fake its
origin. Everything else is refused. Another program on the same computer can fake it, and could then use up Sarvam credit.
