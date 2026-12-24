# Spec: Store-side interpreter for WhatsApp video shopping calls

> **Update, Dec 22 2026:** this document describes the first design, with a separate interpreter page, virtual audio cables and Cloud Run. All three are gone: translation now runs inside WhatsApp Web, with a server on the owner's computer. See `EXTENSION.md`. The page, routing, access and deployment parts (sections 4, 5, 6.1 to 6.3, 7.8, 8 and 9.2) no longer apply, and the languages have changed (see the README). The pipeline, timing, privacy and testing sections still do.

Version 1.2 · Dec 21 2026 · Status: reviewed, ready to build after week 0 (v1.2 adds a web check for newer options, section 19)
v1.0 was reviewed by an independent reviewer with no context from the planning chat. Every change is listed in section 18, with the findings not taken and why.
Owner: Hemanth (Noumenal Labs). Context: a friend's idea for stores that sell to shoppers who speak another Indian language.
Companion files: ENGINEERING-PLAN.md (why this direction), journey.html (shopper journey design), test-set/telugu-hindi-60.csv.

---

## 1. Problem

A silk-saree store's stylist speaks Hindi. Its customer, often a woman over 50 who is not comfortable with phones, speaks Telugu. Stores already sell over WhatsApp video calls, but the language gap stops the sale or forces the store to find a bilingual staff member.

## 2. Goal for version 1

During a normal WhatsApp video call between a store and a shopper, the shopper hears everything the stylist says in Telugu, and the stylist hears and reads everything the shopper says in Hindi. The shopper installs nothing, taps nothing new and learns nothing new.

### 2.1 Success criteria (all must hold)
1. **Understanding:** at least 7 of 8 test shoppers (section 13.6) pick the saree the stylist described when asked afterwards, and can say its colour and price.
2. **Text translation:** on the 60-line test set, every price, quantity, size, length and date survives (60 of 60); meaning kept (2 of 2) on at least 54 of 60 lines, judged blind by a native speaker.
3. **Spoken numbers:** on the 200-item spoken-number set (section 13.3), at least 98% of numbers are right end to end (speech to text, translation and back), and every miss is caught by the number check and flagged to the stylist.
4. **Delay:** measured at the laptop from end of speech on the input to the first translated sample on the output (section 14): p50 ≤ 2.0 s, p95 ≤ 3.0 s. WhatsApp's own delay is measured separately and reported, not counted against this target.
5. **No leaks or loops:** in all test calls, the shopper never hears the stylist's untranslated Hindi at full volume, and neither direction ever translates the interpreter's own output.

### 2.2 Non-goals for version 1
- Text overlays inside WhatsApp's own interface (WhatsApp offers no way to add them). Prices burned into the store's outgoing video are a week-1 experiment, section 7.8.
- More than one call at a time per laptop; group calls with a third person (they will happen; see Q6).
- Language pairs other than Telugu (shopper) and Hindi (stylist). The design must not hard-code the pair, but only this pair is tested.
- Automatic voice-note translation and the WhatsApp business API (phase 2).
- Recording calls or keeping transcripts.
- Payments of any kind.
- Multi-store accounts, logins and dashboards (pilot has one store, one laptop).

## 3. Users

| User | Who | Device | What they can do | What they must never have to do |
|---|---|---|---|---|
| Shopper | Woman 45–70, Telugu first, mixes English words, often on speakerphone at home, may call her daughter in | Her own Android or iPhone with WhatsApp | Answer a video call, speak, look at the screen | Install, sign in, tap a link, choose a language, grant a permission, leave the video screen during the call |
| Stylist | Store staff, Hindi first, comfortable with a laptop, hands busy draping sarees | Store laptop, wired closed-back USB headset with boom mic, a camera on the products | Run the interpreter page, call the shopper on WhatsApp, show sarees | Configure audio during a call, watch the screen while draping |
| Setup person (us, in v1) | Sets up the laptop once | Same laptop | Install drivers and licences, set devices, enter products and store words | — |

Bluetooth headsets are not supported: they drop to hands-free quality when the mic is on and add delay.

## 4. How a call works, end to end

1. Before the call, the store and the shopper agree a time on WhatsApp as they do today.
2. The stylist opens the interpreter page in Chrome on the laptop. It runs the self-test (section 6.4) and shows "Ready".
3. The stylist enters the shopper's first name and confirms the pair (shopper Telugu, stylist Hindi; defaults from the last call).
4. The stylist presses "Start interpreter", then starts a WhatsApp video call to the shopper from WhatsApp for Windows.
5. When the shopper answers, the stylist presses "Greet". The interpreter speaks, in Telugu, a short introduction (section 9.3). **The shopper's direction stays closed until the greeting finishes**, so nothing she says is sent anywhere before she has been told what is happening.
6. Conversation: each turn goes through the pipeline in section 7.
7. Prices are shown on the stylist's video as a lower third if the section 7.8 experiment passes; otherwise the stylist says them and the cards follow after the call.
8. The stylist ends the WhatsApp call, presses "End", and then sends the product cards of what was shown into the shopper's chat (paste or drag), with a Telugu thank-you line the page prepares.
9. The page shows the call's delay summary and saves metrics only (section 10).

## 5. System overview

```
 Shopper's phone ── WhatsApp video call ── WhatsApp for Windows (store laptop)
                                              │ speaker → Cable A        ▲ mic ← Cable B
                                              ▼                          │
                                   Interpreter page (Chrome, store laptop)
                                    ├─ reads Cable A (shopper's voice)
                                    ├─ reads stylist's headset mic
                                    ├─ plays to headset (shopper ducked + Hindi + "your turn" tone)
                                    └─ plays to Cable B (Telugu voice + chime) ──┘
                                              │ WebSocket (Opus up; text + PCM down)
                                              ▼
                                   Speech gateway (Cloud Run, Mumbai)
                                    ├─ Sarvam speech to text (streaming), one stream per direction
                                    ├─ Translator (LLM; Sarvam Translate fallback)
                                    ├─ Sarvam text to speech (Bulbul v4 Flash)
                                    └─ serves the interpreter page and the store's config
```

- **One service:** a Node.js 22 + TypeScript service on Cloud Run, asia-south1 (Mumbai), serves both the page and the WebSocket. No Vercel, no Supabase in v1.
- **Store config:** one JSON file per store (products, store words, voices, pair), edited by the setup person, read at start.
- **Metrics:** written as JSON lines to Cloud Storage in Mumbai (section 10).
- **Access:** the page is protected by a long random per-store link plus a 6-digit PIN typed once per browser; the gateway rejects WebSocket connections without a valid session.
- Cloud Run settings: request timeout 3,600 s (the maximum; WebSockets are cut at the request timeout), minimum one instance, and deploys only outside store hours, since a deploy drops open connections.

## 6. Audio routing on the store laptop

### 6.1 Devices
Two virtual cables, because audio flows both ways and must never mix:
- **Cable A:** WhatsApp's speaker output → interpreter page input (the shopper's voice).
- **Cable B:** interpreter page output → WhatsApp's microphone input (the Telugu voice).

Windows: VB-CABLE plus VB-CABLE A+B (or Hi-Fi Cable). **Business use needs paid licences** (about €5 per unit per VB-Audio's licensing page); buy them for the pilot laptop. Mac (phase 2 only): BlackHole, free.

### 6.2 Settings, set once
| App | Setting | Value |
|---|---|---|
| Windows Sound | Default playback device | Stylist's headset |
| Windows Sound | Default recording device **and** default communications recording device | Cable B output, so any app or update that falls back to "default mic" carries Telugu, never raw Hindi |
| Windows Sound > Communications | When Windows detects communications activity | Do nothing (no automatic ducking) |
| WhatsApp for Windows | Microphone (Settings > Voice & video, if present) | Cable B output |
| Windows Volume mixer | WhatsApp > Output device | Cable A input |
| Windows Volume mixer | WhatsApp > Input device | Cable B output |
| Interpreter page | Shopper input / Stylist mic / To shopper / To stylist | Cable A output / Headset mic / Cable B input / Headset |

The page saves each device by label as well as by ID, because IDs can change after a reboot, and builds its own device picker from the browser's device list after mic permission. (Chrome has no built-in speaker picker; output goes through `AudioContext.setSinkId`, Chrome 110+.)

WhatsApp for Windows is now a WebView2-based app (since July 2025). Whether its microphone picker still exists and whether per-app routing attaches to the right process are the first two checks of the week-0 wiring test.

### 6.3 Who hears what
| Sound | Shopper hears | Stylist hears |
|---|---|---|
| Shopper's own voice | — | Yes, ducked to 30% under the Hindi |
| Stylist's own voice | No (A/B variant: ducked to 15% under the Telugu, section 13.6) | No sidetone |
| Hindi translation of the shopper | No | Yes |
| Telugu translation of the stylist | Yes | Off by default; toggle "Hear what she hears" |
| Chime (translation on its way) | Yes | No |
| "Your turn" tone | No | Yes, a soft tick when the Telugu finishes playing |
| Greeting | Yes | No |

### 6.4 Self-test and live guards
Before every call:
1. Tone into Cable A input → confirmed on Cable A output (automatic).
2. Tone into Cable B input → confirmed on Cable B output (automatic). Whether WhatsApp itself uses Cable B is confirmed only by the week-0 test and the live guard below.
3. 2 s from the headset mic with a level meter.
4. Gateway and Sarvam ping (a one-word TTS request) with round-trip time.
5. If a step fails, show the exact setting from table 6.2. "Start interpreter" needs every step to pass, or an explicit "Start anyway".

During the call:
- **Silent-input alarm:** if Cable A has been silent for 20 s after "Greet", show a red "Can't hear the call: check WhatsApp's speaker" banner and tick.
- **Loop guards, both directions:** every shopper transcript is compared with Telugu lines played in the last 10 s, and every stylist transcript with Hindi lines played to the headset in the last 10 s. Similarity ≥ 0.8 → dropped and flagged; transcripts captured while that direction's voice is playing (plus 1 s) use a lower threshold of 0.6.
- **Mic gate:** the stylist mic is muted while Hindi is playing in the headset (no barge-in on the stylist side either; "Stop voice" ends it).

## 7. The pipeline, per turn

Two directions run at once, each with its own speech-to-text stream.

This section describes the three-step pipeline (speech to text, translation, text to speech). Week 0 also tests a one-step alternative, Gemini 4 Live Translate (section 19); the pipeline that wins the bake-off is the one built, behind the same gateway interface.

### 7.1 Capture and transport
- AudioWorklet reads each input, downmixes to mono and resamples to 16 kHz.
- Audio is encoded to Opus (WebCodecs, 24 kbps, 20 ms frames) and sent over the WebSocket, tagged with direction and sequence number; the gateway decodes to 16-bit PCM for Sarvam, which accepts only PCM or WAV. Raw PCM would be 256 kbps per direction, competing with WhatsApp's video upload on a shop connection.
- **No client-side noise gate in v1.** Audio streams continuously, so Sarvam's voice detection sees the silence it needs to end a turn and no first syllable is clipped. Cost is about ₹10 per 20 minutes of a two-way call.
- Browser processing: all off on Cable A (clean digital audio). On the headset mic: noise suppression on, echo cancellation off (headset, and it can duck the stylist's voice while the page plays audio), auto gain off.

### 7.2 Speech to text
- Sarvam streaming speech to text (Saaras v4), one stream per direction, language fixed: `te-IN` for the shopper, `hi-IN` for the stylist; mode `codemix`; voice-activity signals on.
- End of turn: the end-of-speech signal, or after 6 s of continuous speech at the next pause of at least 250 ms (sent as a `flush`), with a hard cap at 12 s. Hindi and Telugu put the verb last, so cutting mid-sentence produces fragments without a verb.
- Partial transcripts go to the console (shopper's side) so the stylist sees she is talking.
- If a stream drops, the gateway opens a new one within 1 s, buffers up to 3 s of audio and replays it, and the console shows "Reconnecting". Realtime streaming is available on pay-as-you-go; limits are on how fast connections are opened.

### 7.3 "Say again" (shopper direction only)
- Before translation, a final transcript of 4 words or fewer is matched (normalised, fuzzy ≥ 0.85) against: "మళ్ళీ చెప్పండి", "మళ్ళీ చెప్పు", "ఏమన్నారు", "అర్థం కాలేదు", "వినిపించలేదు", "once more", "repeat", "again".
- On a match: replay the last Telugu audio (with its chime), show "She asked to hear it again", don't translate. Longer sentences containing the phrase are translated normally.

### 7.4 Translation
- Input: final transcript, direction, **speaker and listener gender** (from store config and the stylist's entry; Hindi verbs change with gender, e.g. पहन पाती / पाता), last 3 turns, store words.
- **Number lock:** a deterministic parser extracts numbers from the source and replaces each with a placeholder ⟦N1⟧, ⟦N2⟧, put back after translation. It covers:
  - digits, ₹ and "Rs" amounts, decimals, ranges ("4 to 5");
  - Hindi number words 0–99, सौ/हज़ार/लाख, and fractions साढ़े, सवा, पौने, डेढ़, ढाई;
  - Telugu number words with fused suffixes (ఐదున్నర, పదిహేను వేలకి, మూడు వందల), అర (half), పావు (quarter);
  - English number words in code-mixed speech ("fifteen thousand", "twenty-five hundred", "five point five").
- The translator returns JSON `{ "text": "...", "placeholders": [...] }`. A missing or duplicated placeholder flags the turn: the stylist sees "Check number" and hears a double tick.
- Speech recognition can mishear numbers (सत्तर/सत्रह, 70/17). Every number the shopper hears is also shown on the stylist's screen in digits next to what the stylist said, so the stylist can correct it at once; this is covered by criterion 2.1.3.
- Translator: chosen by the week-0 bake-off (section 13.2). Candidates: Sarvam's chat model, Gemini Flash on Vertex in Mumbai, Claude Haiku. Pass/fail conditions: zero data retention available in writing, India region or an accepted transfer basis, numbers 60/60, p95 ≤ 1.2 s. Timeout 2.0 s, then one retry with Sarvam Translate (formal style). If both fail: "Please say that again" to the stylist; the shopper hears nothing for that turn.
- Output is in spoken form for the voice (Telugu: "పద్దెనిమిది వేల ఐదు వందలు") and shown as digits on the stylist's screen.

### 7.5 Text to speech
- Sarvam Bulbul v4 Flash over WebSocket, linear PCM 24 kHz, loudness normalised to −16 LUFS before Cable B, so WhatsApp's own auto gain and noise suppression don't pump or swallow it. Check the level that actually arrives on the phone during the week-0 test.
- To shopper (Telugu): one fixed calm voice whose gender matches the stylist's (store config), pace 0.9.
- To stylist (Hindi): one fixed voice, pace 1.0.
- **Chime timing:** a 250 ms soft two-note chime plays as soon as the stylist's turn ends and translation starts, not after it is ready. It tells her a reply is coming and fills dead air instead of adding to the delay.
- Lines play on the first audio chunk. If a second line arrives while one is waiting in the same direction, the waiting lines are merged into one, not dropped.

### 7.6 Turn-taking
- No barge-in on the shopper side: a Telugu line that has started plays to the end. The stylist has "Stop voice".
- Telugu lines wait while the shopper is speaking, but at most 1.5 s when her speech-to-text has produced no text in that time (a TV or background talk keeps voice detection "on" without real speech).
- The stylist gets the state as a lamp on screen ("She's speaking" · "Translating" · "She's hearing it" · "Your turn") and as sound: a soft tick in the headset on "Your turn", because the stylist won't be watching the screen while draping.

### 7.7 Long calls
Cloud Run closes a WebSocket at 60 minutes. The page opens a fresh connection at 55 minutes between turns, and on any drop reconnects within 2 s with backoff; context (last 3 turns) is re-sent by the page.

### 7.8 Experiment: prices on the store's video (week 1)
OBS Studio with its virtual camera sits between the product camera and WhatsApp. When the stylist clicks a product, the page sends its name and price (Telugu, large digits) to OBS as a lower third for 15 s. The shopper sees the price on the saree itself without leaving the video. Kept for v1 only if the week-1 test shows it works reliably on WhatsApp for Windows and the stylist can run it without help.

## 8. Stylist console (UI)

Single page, desktop only, 1280×720 upward, Hindi interface.

1. **Setup check:** self-test steps with ticks; device pickers; "Start anyway".
2. **Before the call:** shopper's first name; shopper's gender (default female); pair; "Start interpreter".
3. **Live call:**
   - Top: state lamp, elapsed time, last turn's delay.
   - Centre: shopper's last line in Hindi, large; her Telugu words under it, small.
   - Below: what she is hearing now, in Telugu, with every number in digits highlighted.
   - Transcript: last 20 turns with delay and flags.
   - Product shelf: photo, name, price; click = lower third (if 7.8 passes) and adds the product to the after-call list.
   - Buttons: Greet · Repeat to her · Stop voice · Pause interpreter · Hear what she hears · End.
4. **After the call:** list of products shown, with their Telugu cards ready to paste or drag into her chat, and a ready Telugu thank-you line; duration, turns, delay p50/p95, flags; "Save metrics".

Keyboard shortcuts (active only when no text field has focus): Esc = Stop voice, F2 = Repeat to her, F4 = Pause.

## 9. Content

### 9.1 Translator prompt (shape)
System: "You are the live interpreter on a video call in India between a saree shopper and a store stylist. The speaker is a {speaker_gender} {speaker_role}; the listener is a {listener_gender} {listener_role}. Translate the line from {src} into {dst}, as a person would say it aloud: short, warm, polite; address an older woman respectfully (Telugu: మీరు/అండీ; Hindi: आप/जी). Use verb forms that match the speaker's and listener's gender. Keep these store words as they are, only spelled in the target script: {store_words}. Keep every placeholder like ⟦N1⟧ exactly once. Never answer, explain or add anything. Reply only with JSON {text, placeholders}."
User: last 3 turns, then the line.

### 9.2 Product card image (after the call)
1080 × 1350 PNG made in the browser from a template, or prepared in advance for the pilot's product list: photo on top; product name in Telugu (Anek Telugu, 56 px); price in digits with ₹ (96 px, bold); colour and length line (40 px); store name (32 px). No links, QR codes or phone numbers.

### 9.3 Greeting (Telugu, pace 0.85; check with a native speaker before use)
"నమస్కారం {name} గారు. నేను {store} నుండి మాట్లాడుతున్నాను. మా స్టైలిస్ట్ హిందీలో మాట్లాడతారు, ఈ కంప్యూటర్ గొంతు మీకు తెలుగులో చెబుతుంది. మీ మాటలు అనువాదం కోసం మాత్రమే వాడతాం, ఎక్కడా దాచి ఉంచం. ఏదైనా మళ్ళీ వినాలంటే 'మళ్ళీ చెప్పండి' అనండి."
("Your words are used only for translation and not kept anywhere" replaces v1.0's "not recorded"; it is true only once section 11's retention settings are in place.)

## 10. Data kept
| Record | Fields | Where |
|---|---|---|
| Call metrics | call id, store id, start, end, pair, turns, p50/p95 delay, number flags, failed turns, loop drops | JSON lines, Cloud Storage, Mumbai |
| Turn metrics | call id, sequence, direction, stage timings, flagged, fallback used | Same |

No names, phone numbers, text or audio are kept.

## 11. Privacy, disclosure and safety
- **Sarvam:** the organisation owner sets data retention to "No retention (0 days)" for Model APIs before the first test call. Sarvam keeps workspace data indefinitely until a retention period is set.
- **Translator LLM:** zero data retention is a pass/fail condition in the bake-off; confirm in the vendor's written terms.
- **Gateway:** holds the last 3 turns of text in memory only, dropped at "End". No logging of text or audio, including error logs (log turn ids only).
- **Before she is told, nothing is sent:** the shopper's direction opens only after the greeting finishes.
- **Disclosure:** the greeting says a computer voice is translating. The stylist's training sheet says never to present the voice as a person.
- **DPDP Act:** the store is the data fiduciary, Noumenal Labs the processor. The pilot pack includes a one-page processing note and the greeting as the notice. (DPDP Rules were notified in Nov 2025 with a phased start; check which obligations apply at pilot time.)
- **WhatsApp terms:** the store uses its own account and a normal call; the interpreter only changes the audio devices. Confirm nothing in WhatsApp's terms for the Business app prohibits this before the pilot (open question Q8).
- The greeting, the voice and the cards never ask for payment details, OTPs or PINs.

## 12. Failure handling

| Failure | Detected by | What happens |
|---|---|---|
| Gateway WebSocket drops | Heartbeat every 2 s | Reconnect with backoff 0.5/1/2 s; lamp "Reconnecting"; tick in headset |
| Speech-to-text stream drops | Gateway | New stream within 1 s, up to 3 s of audio replayed |
| Translation slow or failed | 2.0 s timeout | Sarvam Translate fallback; then "Please say that again" |
| Number missing after translation | Placeholder check | "Check number" badge and double tick |
| Text-to-speech fails | Gateway | Telugu text shown with "Voice failed"; "Repeat to her" retries |
| WhatsApp's speaker not reaching Cable A | Silent-input alarm (20 s) | Red banner and tick |
| WhatsApp falls back to the default mic | Default and communications recording devices are Cable B | Shopper still hears Telugu, never raw Hindi |
| Audio loop, either direction | Loop guards (6.4) | Transcript dropped, "Audio loop" warning |
| TV or background speech at her end | 1.5 s cap on waiting (7.6) | Telugu plays anyway |
| Shopper's network breaks up | Not detectable from audio | Stylist trained to ask "Can you hear me?" through the interpreter |

## 13. Testing

### 13.1 Week 0: before any code
1. **Wiring test** on a Windows laptop with WhatsApp for Windows (and WhatsApp Business for Windows, which stores usually use): does the WebView2 app still offer a mic choice; does Volume-mixer routing stick to it across a restart; does a clip played into Cable B reach a second phone clearly; does the phone's voice arrive on Cable A; can a PNG be pasted into the chat. Also measure WhatsApp's own delay with a clap test (laptop and phone side by side, recorded on a third device).
2. **Existing products:** Transync AI and JioTranslate on 20 spoken lines from the test set, Telugu ↔ Hindi. If either matches our targets for meaning and numbers, decide whether to build on top of it instead.
3. **Translator bake-off** (text only): the 60-line set through each candidate and Sarvam Translate, both directions, scored blind; latency from Cloud Run Mumbai; retention terms checked.
4. **One-step speech translation:** the same 20 spoken lines through Gemini 4 Live Translate (Telugu ↔ Hindi, one session per direction), scored the same way, with delay and cost per minute. Compared against the Sarvam three-step pipeline on numbers, meaning, delay and cost.
5. **Optional, cheapest route:** AI4Bharat's open models (speech to text, translation, and Indic Parler-TTS, Apache 2.0) self-hosted on an Apple Silicon Mac or a rented GPU, on the same 20 lines. Near-zero cost per call if quality and delay hold. Bhashini's APIs are not an option: their terms forbid commercial use without written approval.

Testing can cost nothing: Sarvam's ₹100 sign-up credit plus Gemini's free tier (if confirmed). Free-tier data is used by Google, so only team members' voices go through it, never a real shopper's.

### 13.2 Week 1: pipeline
Full pipeline both directions on the wiring setup; the 7.8 video-overlay experiment.

### 13.3 Week 2: spoken numbers and speech
- **200-item spoken-number set:** prices, lengths, sizes, dates, ranges and fractions, said naturally by native speakers in both languages, including code-mixed English numbers. Scored end to end.
- The 60 lines read aloud, in a quiet room and with a TV on; word error rate per language and delay.

### 13.4 Automated tests
Number parser (all forms in 7.4), placeholder check, say-again matcher, loop guard similarity, recorded-audio fixtures through the gateway with mocked vendors, latency assertions.

### 13.5 Stylist test (week 2)
A real stylist runs three practice calls with team members playing shoppers. Measure: did they need help, how often they spoke before "Your turn", and how hard they found it (a 1–5 rating and a short talk).

### 13.6 Shopper test (week 3)
- **8 women over 55 who are not relatives**, on their own phones at home: at least 3 on speakerphone, at least 2 with a TV or other noise, and 1 with a family member joining.
- Half hear the stylist's voice ducked underneath the Telugu, half hear only the Telugu (A/B, section 6.3).
- **Control:** if a bilingual Telugu–Hindi speaker is available, 2 extra calls with that person interpreting live, to compare understanding and delay.
- After each call, in Telugu: which saree did she pick and why, its colour and price, was the voice clear, was the pause too long, did she ever think the call had dropped.

## 14. Delay: how it is measured and budgeted

Measured at the laptop: from the end-of-speech signal on the input stream to the first translated sample written to the output device. WhatsApp's one-way delay (from the week-0 clap test) is reported alongside but not counted.

| Stage | p50 | p95 |
|---|---|---|
| End-of-speech detection | 400 ms | 700 ms |
| Final transcript | 200 ms | 400 ms |
| Translation | 500 ms | 1,200 ms |
| Text-to-speech first audio | 300 ms | 600 ms |
| Gateway round trip and playback start | 150 ms | 300 ms |
| **Total** | **≈1.55 s** | stages rarely peak together; target p95 ≤ 3.0 s, measured |

The chime now overlaps translation instead of adding 400 ms. The 400 ms end-of-speech figure is unverified; it is the first number to measure.

## 15. Cost per 10-minute call (Sarvam pay-as-you-go, Dec 2026, before GST)
- Speech to text, both directions streamed continuously: 20 audio-minutes × ₹0.49 ≈ ₹10 (whether Sarvam bills audio sent or connection time is unconfirmed; both are the same here since audio streams continuously).
- Text to speech, Bulbul v4 Flash at ₹2 per 1,000 characters, 4,000–6,000 characters ≈ ₹8–12.
- Translation: depends on the bake-off winner; the Sarvam Translate fallback is ₹2 per 1,000 characters.
- Cloud Run and Cloud Storage: within free tiers at pilot volume.
- **Total ≈ ₹20–25 plus the translator, plus 18% GST.** (Supersedes the "about ₹30" in ENGINEERING-PLAN.md, which assumed a different split.)
- One-off: two virtual-cable licences for the pilot laptop, about €10.

## 16. Milestones
| Week | Deliverable |
|---|---|
| 0 | Wiring test, Transync and JioTranslate check, translator bake-off, Sarvam retention set to 0 days, cable licences bought. Go/no-go on building. |
| 1 | Gateway with Sarvam speech to text and text to speech; page with self-test and both directions; video-overlay experiment |
| 2 | Number lock, say-again, loop guards, failure handling, after-call cards; spoken-number and speech tests; stylist test |
| 3 | Shopper test with 8 women; fixes |
| 4 | Pilot pack: setup guide, one-page stylist training sheet in Hindi, processing note |

## 17. Open questions
- **Q3.** Does the WebView2 WhatsApp for Windows keep a mic picker, and does per-app routing stick across updates and restarts? (Week-0 test.)
- **Q4.** Real end-of-speech time and p95 total delay.
- **Q5.** Will older shoppers accept a computer voice; does the chime help; ducked original or Telugu only?
- **Q6.** What happens when her daughter joins as a third person on a group video call?
- **Q7.** Voice gender matching the stylist: is that right, or should the voice always be female?
- **Q8.** WhatsApp Business app terms: anything against routing call audio through software? *Checked Dec 21, 2026 (terms effective Sep 23, 2026): nothing bans it directly. Store must use the Business app (regular app: personal use only). Grey area: §5(g) "develop or use any applications that interact with our Business App Services without our prior written consent"; the interpreter only supplies Windows audio devices and never touches the app. Lawyer's view before paid pilots.*
- **Q9.** Translator vendor terms on retention and region.
- **Q10.** Does Gemini 4 Live Translate list Telugu in Google's own documentation, run in or near Mumbai, offer zero data retention, and keep prices and store words intact without a text step to lock them?
- Answered by the review: Q1 (cable licensing: buy licences), Q2 (Sarvam realtime works on pay-as-you-go).

## 18. Changes after the independent review (v1.0 → v1.1)

Taken:
| # | Review finding | Change |
|---|---|---|
| 1 | "Not recorded" was false: Sarvam keeps data indefinitely unless set; stream opened before the greeting | Retention to 0 days, ZDR as a bake-off gate, shopper direction closed until the greeting ends, greeting wording changed (9.3, 11) |
| 2 | Client noise gate breaks end-of-turn detection and clips first syllables | Gate removed; continuous streaming, about ₹10 per call (7.1, 15) |
| 3 | Stylist-side loop unguarded | Loop guard on both directions, mic gated while Hindi plays, wired USB headset required (3, 6.4) |
| 4 | Worst leak undetectable if WhatsApp falls back to the default mic | Default and communications recording devices set to Cable B; Windows ducking off; silent-input alarm (6.2, 6.4) |
| 5 | Delay target unmeasurable and inconsistent with the budget | Measured at the laptop, WhatsApp delay reported separately, chime moved to overlap translation, budget and targets reconciled (2.1, 14) |
| 6 | Number lock missed साढ़े/सवा/पौने, Telugu suffixes, English numbers, STT mishearings | Parser scope widened; 200-item spoken-number set and an end-to-end criterion; numbers shown to the stylist (7.4, 2.1.3, 13.3) |
| 7 | No gender in the prompt | Speaker and listener gender added (7.4, 9.1) |
| 8 | TV keeps her "speaking" and blocks the Telugu | 1.5 s cap; lower loop threshold while voice plays (7.6, 6.4) |
| 9 | 8 s forced flush cuts verb-final sentences; queue drops lines | Flush at a pause after 6 s, cap 12 s; queued lines merged (7.2, 7.5) |
| 10 | Cards in chat pull her off the video screen; subtitles aren't impossible | Cards moved to after the call; price lower third via virtual camera as a week-1 experiment (4, 7.8) |
| 11 | Raw PCM uplink too heavy | Opus up, PCM decoded at the gateway (7.1) |
| 12 | Transync check came after the build; JioTranslate dropped | Both in week 0 with go/no-go (13.1, 16) |
| 13 | Three relatives prove little | 8 non-relatives, noisy and speakerphone cases, A/B, control call, stylist test (13.5, 13.6) |
| 14 | Dead air while the stylist talks | Chime at turn end; A/B with the original voice ducked (6.3, 7.5) |
| 15 | "Chrome's speaker picker" doesn't exist | Own picker, `AudioContext.setSinkId`, devices saved by label (6.2) |
| 16 | Echo cancellation on the headset mic can duck the stylist | Off; noise suppression only (7.1) |
| 17 | WhatsApp's own processing may change TTS levels | Loudness normalisation; level checked on the phone (7.5) |
| 18 | Cloud Run cuts WebSockets at 60 min and on deploy | Timeout 3,600 s, min one instance, planned reconnect at 55 min, no deploys in store hours (5, 7.7) |
| 19 | Space as a shortcut clashes with typing; stylist won't watch the screen | Esc/F2/F4 when no field has focus; headset tick on "Your turn" (8, 7.6) |
| 20 | Costs disagree; GST left out | Recomputed with GST and the licence cost (15) |
| 21 | WhatsApp for Windows is WebView2; stores use WhatsApp Business | Both are week-0 checks (6.2, 13.1) |
| 22 | Over-engineered for a pilot | Supabase, auth, RLS, multi-store and Vercel cut; one Cloud Run service, a JSON config, metrics to Cloud Storage (5, 10) |

Not taken, or only partly:
- **"Use local JSON for everything":** taken for config and metrics, but the page keeps a per-store link and PIN, because a public page that spends Sarvam credit and carries call audio needs some access control.
- **"Bilingual human interpreter control call":** kept as optional, because finding one for every test may not be possible; the A/B and the 8 participants are the main evidence.
- **Ducked original voice:** not adopted as the default. It conflicts with "never hears raw Hindi" and may confuse a listener who doesn't speak Hindi; it is tested as an A/B instead.

## 19. Web check for newer options (Dec 21 2026, v1.1 → v1.2)

Searched for anything since the plan was made that changes it.

| Topic | Finding | Effect on the spec |
|---|---|---|
| WhatsApp call translation | WhatsApp still doesn't translate calls itself (vendor guides from Oct–Dec 2026) | None |
| WhatsApp business calling API | Still voice only; Oct–Dec changes were about call permissions, quality ratings and voicemail, not video | None |
| WhatsApp desktop | No Windows-app changes Oct–Dec; Web calling (July) unchanged | None |
| WhatsApp guest calling (Oct 14 2026) | People without WhatsApp can join a call from a browser | Not useful for our shopper, who already has WhatsApp |
| **Gemini 4 Live Translate (Dec 2026)** | Google's real-time speech-to-speech translation model, 70+ languages, first translated audio "under two seconds" per Google. A third-party guide lists Telugu (te) and Hindi (hi) and estimates about $0.005 per minute of input audio and $0.03 per minute of output audio. One session per direction. | **Added as a candidate in week 0** (13.1 item 4, Q10). It could replace three vendor steps with one, but gives less control over numbers, store words and gender, and its retention and region are unchecked. |
| OpenAI realtime translation | WebRTC, one session per target language; its guide still doesn't list Indian languages | None; stays out of the bake-off until Hindi and Telugu are listed |
| Sarvam | Samvaad (voice agents) opened to all developers in Aug 2026; Sarvam Dub (video dubbing) in Feb 2026; neither is live call translation | None; the three-step pipeline still uses Sarvam's speech to text and text to speech |
| Samsung, Google Pixel, JioTranslate | No newer announcements found adding Telugu–Hindi in WhatsApp calls | None |

Rough cost of the Gemini option for a 10-minute call (both directions, all audio in, about 12 minutes of translated audio out), using the third-party estimate: about $0.10 + $0.38 ≈ $0.48, about ₹40 before GST. That is more than the Sarvam pipeline's ₹20–25 plus translator, so it has to win on delay or quality to be chosen.

Sources: chatmaxima.com WhatsApp Business updates (Oct–Dec 2026); docs.cloud.google.com/gemini/platform/models/gemini/4-live-translate; trtc.io Gemini 4 Live Translate guide (Dec 2026); developers.openai.com realtime translation guide; alphasignal.ai on Sarvam Samvaad; deatomize.com on Sarvam Dub; bridgecall.app and 1aicall.com WhatsApp call translation guides.

## 20. Accuracy evidence and ranking (Dec 21, 2026)

Speech to text, Voice of India benchmark (Josh Talks with AI4Bharat / IIT Madras, phone-call speech, arXiv 2604.19151 v4). Word error rate, lower is better, Hindi / Telugu:

| Rank (Telugu) | System | Hindi | Telugu |
|---|---|---|---|
| 1 | Sarvam Audio | 5.0 | 18.2 |
| 2 | Sarvam Saarika 2.5 | 6.2 | 18.9 |
| 3 | Amazon Transcribe | 6.8 | 19.7 |
| 4 | Gemini 3 Pro | 6.0 | 21.9 |
| 5 | ElevenLabs Scribe v2 | 7.7 | 23.0 |
| 6 | AI4Bharat IndicConformer (free) | 8.2 | 23.7 |
| 7 | Gemini 3 Flash | 8.3 | 27.9 |
| - | Deepgram Nova 3 | 13.0 | 43.1 |
| - | GPT-4o Transcribe | 33.9 | 69.3 |

Caveats: run by Josh Talks, no conflict-of-interest statement; Saaras v4 (our planned model) not in it. Even the best gets about 1 Telugu word in 5 wrong, so number lock, the price card and "say again" stay mandatory.

Voices, Caller Digital internal test (a vendor that resells all four; no WER, sample sizes not stated). MOS 1-5, Telugu / Hindi: Sarvam Bulbul 4.3 / 4.5; AI4Bharat 3.8 / 3.7; ElevenLabs 3.7 / 4.2; Google 3.5 / 3.9. Name pronunciation Telugu: Bulbul 86%, AI4Bharat 72%, ElevenLabs 58%, Google 52%. Unclear which ElevenLabs model; likely predates Eleven v4, which now lists Telugu.

Translation: no public Telugu<->Hindi benchmark found. The 2026 Indic-to-Indic shared task (arXiv 2612.13565) skipped this pair; it found fine-tuned models beat prompting by about 10+ chrF++. Our 60-line test decides.

ElevenLabs: Scribe v2 ranks 5th for Telugu. Eleven v4 / v3 voices support Telugu and Hindi. Realtime Translation is contact-sales, aimed at phone lines and contact centres, Telugu not confirmed, no WhatsApp video path. Week-0 bake-off adds: Eleven v4 Telugu voice vs Bulbul v4 on 20 stylist lines (blind, 3 native listeners), and one sales question to ElevenLabs on Telugu<->Hindi Realtime Translation and price.
