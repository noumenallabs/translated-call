# Translation inside WhatsApp Web: how the parts fit

The owner starts a call in WhatsApp Web. A small popup shows on the call with a voice animation, an on/off
toggle and a language list. Everything else happens in the background. There is no separate website.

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
2. Off means off: no audio leaves the browser, and the server session for the call is ended.
3. No spoken notice (Hemanth, 24 Dec 2026): once switched on, both sides are sent for translation straight away.
4. Muted in WhatsApp: the owner's voice is not sent for translation.
5. If translation breaks (server gone or crashing, extension reloaded, a microphone we can't switch), the owner's
   own voice comes back after about 4 to 6 seconds at most and the popup says so. Never a silent call. It comes back by itself
   when the translator works again; after a lasting failure the switch turns off and the owner can switch it on again.
6. No text, names or audio are stored or logged. The last four lines are held in memory for the popup and dropped when the call ends. Only the two languages, the owner's voice and whether the words show are remembered (`chrome.storage.local`).
   While a call lasts, `chrome.storage.session` (memory only) holds its id, the server's id for it and on/off, in case Chrome restarts the worker.
7. Outside calls nothing is captured, and WhatsApp works as if the extension were not there.
8. No line disappears silently. It is spoken, or the popup shows it as not said and tells the owner what to do.
9. A price that can be read in two ways, a number that changed, or a "no" that only one translator lost or added is never spoken.

## Messages: page.js <-> relay.js (`window.postMessage` on the page's own origin)

From the page, `{ __tc: 'page', type, ... }`:

| type | fields | meaning |
|---|---|---|
| `call` | `state: 'none' \| 'ringing' \| 'connected'`, `id: string \| null`, `muted: boolean`, `raw: boolean` (WhatsApp has the real microphone, because our mix failed) | sent on every change and in answer to `hello` |
| `audio` | `from: 'owner' \| 'customer'`, `pcm: base64` (16 kHz mono PCM16) | only while connected and translation is on; owner frames not while muted (also while a translation plays) |
| `level` | `value: 0..1` | loudest of all voices, about 15 a second while connected |
| `mic-echo` | `echo: boolean` | the microphone hears the loudspeaker (or no longer does). While it does, those frames are sent as silence |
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
and the popup's choices as `{ type: 'set', on?, customerLang?, ownerLang?, voice?, words? }`, and the answer to a price question as `{ type: 'price', id, value: number \| null }` (null: "I'll say it again"). The background sends the page's messages above plus:

| type | fields |
|---|---|
| `state` | `call: boolean`, `on: boolean`, `status: 'off' \| 'connecting' \| 'live'`, `problem: string \| null`, `customerLang`, `ownerLang`, `voice` (`female` or `male`, sent in `call.start` as `stylistGender`), `words: boolean` (show what was said), `lines: [{ id, who: 'me' \| 'them', heard, said, lost }]` (the last four), `ask: { id, heard, options: number[] } \| null`, `popout: boolean` (a pop-out window is open) |
| `level` | `value` |

`on` is what the owner chose. `status` and `problem` say what is really happening.

## popup.js

Sets `globalThis.TcPopup = { mount(doc, { onSet, onPrice }) }`. `mount` returns `{ update(state), level(value), remove(), place({ x, bottom } | null), isOpen(), host }`, where `state` is the
message above and `place` puts the middle of the pill's lower edge at that point, or hides it.
It draws in a shadow root in `doc`, so WhatsApp's styles and ours can't mix.

## One line, from the ear to the voice

1. **Heard.** Sarvam ends a line at every short pause. `src/line.ts` holds a line that isn't whole ("I can give it for two thousand") for 0.9 seconds,
   or longer while its speaker goes on, and puts the pieces together (₹2,800).
2. **Clear?** `src/numbers.ts` finds the prices. One that can be read in two ways is asked about with `price.ask`; the customer's is not spoken and the owner is told to ask again.
3. **Translated.** Sarvam's chat model, and Mayura beside it if there is no good answer after 1.2 seconds. 4 seconds in all, then the line is given up.
4. **Checked.** The same numbers (`src/numbers.ts`) and the same yes or no (`src/meaning.ts`). A translation that fails goes to the other translator.
5. **Spoken**, one line after the other per listener, tried twice. The customer's voice is waited for: a translation doesn't start while they talk.

"Your voice" in the popup is the voice the customer hears for the owner. It also sets the speaker's gender in the translation, so that verb forms match it.

## Messages: background.js <-> server

To the server: `call.start` (`pair`, `stylistGender`, `parentCallId`), `audio.chunk`, `price.answer` (`id`, `value`), `call.end`, `ping`.
From it: `session.ready`, `state` (`idle`, `listening`, `busy`, `ended`), `transcript.partial`, `turn.final`, `tts.audio`, `price.ask` (`id`, `heard`, `options`), `price.done`, `tick`, `notice`, `call.summary`.
A line that isn't spoken comes as the notice `translation_failed`, with `reason` `number`, `meaning` or `slow`. Held back for its number or meaning, it doesn't count as a broken service.

`background.js` connects to `ws://127.0.0.1:8080/ws`. The server listens on this computer only. It lets a connection in only
when it comes from the same computer, not through a proxy, and its `Origin` is
`chrome-extension://klhghhmbmphpcbkaajfojcckhaaciffi`. That id is fixed by `key` in the manifest, and a web page can't fake its
origin. Everything else is refused. Another program on the same computer can fake it, and could then use up Sarvam credit.
