# Pilot Pack — Week 0 Wiring & Week 4 Store Operations

> **Update, Dec 22 2026:** the languages in this document are out of date. The owner now speaks English or Telugu, the customer speaks one of nine languages (Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia), and the page is in plain English with no branding. See the README. The audio setup, timing and privacy sections still apply.

Companion operational pack for `docs/SPEC.md` v1.2 (sections 6, 7.1, 8, 9.3, 11, 13, 14, 15, 16, 17, 19, 20).

Contents:
1. [Windows Laptop & Virtual Audio Cable Wiring Checklist](#1-windows-laptop--virtual-audio-cable-wiring-checklist)
2. [One-Page Stylist Training Sheet (Hindi)](#2-one-page-stylist-training-sheet-hindi)
3. [One-Page DPDP Processing Note Template](#3-one-page-dpdp-processing-note-template)
4. [Week-0 & Pre-Pilot External Gates Checklist](#4-week-0--pre-pilot-external-gates-checklist)

---

## 1. Windows Laptop & Virtual Audio Cable Wiring Checklist

### Hardware & licences (set up once)
- [ ] Windows laptop with **Google Chrome 110+** (required for `AudioContext.setSinkId` speaker routing).
- [ ] **Wired closed-back USB headset with boom mic.** Bluetooth headsets are **not supported** (they drop to hands-free quality when the mic is active and add delay — SPEC section 3).
- [ ] Product camera positioned on the draping area.
- [ ] **VB-CABLE + VB-CABLE A+B** (or Hi-Fi Cable) installed for two separate paths:
  - **Cable A:** WhatsApp speaker output → Interpreter page input (shopper's voice).
  - **Cable B:** Interpreter page output → WhatsApp microphone input (Telugu voice + chime).
- [ ] **Commercial licences purchased:** VB-Audio requires paid licences for business use (~€5 per unit per VB-Audio's licensing page; **~€10 total** for two virtual cables — SPEC sections 6.1 and 15).
  - Licence invoice / receipt stored at: `______________________`

### Audio routing settings — exact SPEC Table 6.2
Set once and re-verify after any Windows or WhatsApp update:

| App | Setting | Required Value | Done |
|---|---|---|---|
| Windows Sound | Default playback device | Stylist's headset | [ ] |
| Windows Sound | Default recording device **and** default communications recording device | **Cable B output** (so any app or update that falls back to "default mic" carries Telugu, never raw Hindi) | [ ] |
| Windows Sound > Communications | When Windows detects communications activity | **Do nothing** (no automatic ducking) | [ ] |
| WhatsApp for Windows | Microphone (Settings > Voice & video, if present) | **Cable B output** | [ ] |
| Windows Volume mixer | WhatsApp > Output device | **Cable A input** | [ ] |
| Windows Volume mixer | WhatsApp > Input device | **Cable B output** | [ ] |
| Interpreter page | Shopper input / Stylist mic / To shopper / To stylist | Cable A output / Headset mic / Cable B input / Headset | [ ] |

Browser audio capture rules (handled automatically by the interpreter page — SPEC section 7.1):
- **Cable A (shopper input):** all browser processing OFF (clean digital audio).
- **Stylist headset mic:** noise suppression ON, echo cancellation OFF (avoids ducking stylist voice while playing audio), auto gain control OFF.
- No client-side noise gate in v1 (continuous streaming so STT end-of-turn detection sees silence and never clips the first syllable).

### Week-0 WhatsApp WebView2 checks (critical — SPEC 6.2, 13.1, Q3)
Since July 2025, WhatsApp for Windows is a WebView2-based app. Run these checks on **both** WhatsApp for Windows and **WhatsApp Business for Windows** (used by most stores):

- [ ] Does Settings > Voice & video still display a **microphone picker**?
  - Result: `Yes / No — notes: ________________________________`
- [ ] Does **Windows Volume mixer** per-app routing (`Output -> Cable A input`, `Input -> Cable B output`) attach to the active call process?
- [ ] **Reboot / update persistence:** Restart Windows and WhatsApp, place a test call — does Volume mixer routing stick?
- [ ] **Cable B → phone check:** Play a Telugu test clip into Cable B input during a call to a second phone. Confirm:
  - Phone hears clear Telugu (never raw Hindi).
  - Loudness level after WhatsApp AGC/noise suppression is comfortable and not pumped or swallowed (SPEC section 7.5: target −16 LUFS before Cable B).
- [ ] **Phone → Cable A check:** Speak on the second phone and confirm clean signal on Cable A output (and interpreter page level meter).
- [ ] **Product card paste check:** Paste a `1080 × 1350` PNG product card directly into the WhatsApp chat window.
- [ ] **Clap latency test (measure WhatsApp's own delay):**
  - Place laptop and second phone side by side during a call.
  - Record both with a third phone/camera.
  - Clap once next to the sending mic; measure time until the clap plays from the receiving speaker.
  - Record **WhatsApp one-way delay (ms):** laptop→phone `______ ms`, phone→laptop `______ ms`. (Reported alongside, NOT counted against the interpreter's p50 ≤ 2.0 s / p95 ≤ 3.0 s target — SPEC section 14.)

### Pre-call self-test (before every call — SPEC section 6.4)
The interpreter page runs automatically on load:
1. Tone into Cable A input → confirmed on Cable A output.
2. Tone into Cable B input → confirmed on Cable B output.
3. 2 s headset mic check with level meter.
4. Gateway & Sarvam TTS one-word ping with round-trip time.
- Start only when all 4 show ticks (or explicitly choose "Start anyway" only after checking Table 6.2).

---

## 2. One-Page Stylist Training Sheet (Hindi)

*(इस पृष्ठ को प्रिंट करके लैपटॉप के पास रखें — दुकान के स्टाफ के लिए सरल मार्गदर्शिका)*

### ज़रूरी नियम (कॉल शुरू करने से पहले)
- **सिर्फ तार वाला USB हेडसेट** इस्तेमाल करें। ब्लूटूथ हेडसेट बिल्कुल न लगाएँ।
- **कभी यह न कहें कि आवाज़ किसी इंसान की है।** शुरुआती स्वागत (Greeting) में ग्राहक को पहले ही बता दिया जाता है कि यह **कंप्यूटर की आवाज़** अनुवाद कर रही है।
- **सुरक्षा नियम:** कॉल पर या चैट कार्ड में कभी भी **OTP, PIN, कार्ड नंबर, CVV, या UPI PIN** न माँगें।

### कॉल कैसे करें (कदम-दर-कदम)
1. **पेज खोलें:** Chrome में स्टोर लिंक खोलें, 6-अंकों का PIN डालें और चारों सेल्फ-टेस्ट ✅ होने दें।
2. **कॉल शुरू करें:** ग्राहक का **पहला नाम** लिखें → भाषा जोड़ी जाँचें (ग्राहक: तेलुगु, आप: हिंदी) → **"Start interpreter"** दबाएँ → फिर WhatsApp से वीडियो कॉल लगाएँ।
3. **ग्राहक कॉल उठाते ही "Greet" दबाएँ।**
   - जब तक तेलुगु स्वागत खत्म न हो, इंतज़ार करें। स्वागत पूरा होने से पहले ग्राहक की आवाज़ कहीं नहीं भेजी जाती।
4. **धीरे और साफ़ बोलें:**
   - **छोटे वाक्य बोलें** (1 वाक्य = 1 बात, जैसे रंग, दाम, लंबाई)।
   - **हर वाक्य के बाद थोड़ा रुकें** ताकि हिंदी वाक्य पूरा समझकर तेलुगु में अनुवाद हो सके।
   - जब हेडसेट में हल्की **"टिक"** आवाज़ आए या स्क्रीन पर **"आपकी बारी"** दिखे, तब आगे बोलें।
5. **कीबोर्ड शॉर्टकट** *(जब कोई टेक्स्ट बॉक्स सिलेक्ट न हो)*:
   - **`Esc`** — आवाज़ तुरंत रोकें (**Stop voice**)
   - **`F2`** — आखिरी बात ग्राहक को दोबारा सुनाएँ (**Repeat to her**)
   - **`F4`** — अनुवादक रोकें / फिर चालू करें (**Pause**)
6. **कॉल खत्म होने पर:**
   - WhatsApp कॉल काटें → पेज पर **"End"** दबाएँ।
   - दिखाए गए साड़ियों के **तेलुगु कार्ड** और धन्यवाद संदेश ग्राहक की चैट में पेस्ट करें।
   - **"Save metrics"** दबाएँ (सिर्फ समय और गिनती सेव होती है, बातचीत नहीं)।

### स्क्रीन पर चेतावनी दिखे तो क्या करें?
| चेतावनी | क्या करना है |
|---|---|
| **"Check number" / "संख्या जाँचें"** (दोहरी टिक) | स्क्रीन पर हाइलाइट किए गए **अंक** (दाम, साइज, लंबाई, तारीख) तुरंत जाँचें और सही संख्या साफ़ हिंदी में दोबारा बोलें। |
| **"Can't hear the call"** (लाल बैनर, 20 सेकंड सन्नाटा) | WhatsApp कॉल की आवाज़ नहीं आ रही। Windows Volume mixer में जाँचें: **WhatsApp > Output device = Cable A input**। |
| **"She asked to hear it again"** | आपको दोबारा बोलने की ज़रूरत नहीं। सिस्टम खुद आखिरी तेलुगु आवाज़ दोहरा देगा। |
| **"Audio loop" / "ऑडियो लूप"** | आवाज़ वापस माइक में आई है — तुरंत जाँचें कि स्पीकर पर आवाज़ न चल रही हो और हेडसेट सही लगा हो। |
| **"Reconnecting" / "दोबारा जुड़ रहे हैं"** | कुछ सेकंड रुकें; सिस्टम अपने-आप जुड़ने की कोशिश करेगा। |
| ग्राहक का नेटवर्क टूटे | अनुवादक के ज़रिए पूछें: **"क्या आपको मेरी आवाज़ आ रही है?"** |

### साड़ी दिखाते समय छोटे वाक्य के उदाहरण
- ✅ *"यह कांजीवरम सिल्क है।"* → *(रुकें)* → *"रंग रानी पिंक है।"* → *(रुकें)* → *"इसकी कीमत अठारह हजार पांच सौ रुपये है।"*
- ❌ एक ही साँस में 20 सेकंड तक दाम, ब्लाउज, फॉल-पिको और डिलीवरी तारीख एक साथ न बोलें।

---

## 3. One-Page DPDP Processing Note Template

*(Replace bracketed placeholders and have legal counsel / store owner review before pilot launch.)*

**Document Title:** Data Processing & Privacy Notice — Live Call Interpretation Pilot  
**Effective Date:** `[DD Mon YYYY]`  
**Pilot Store:** `[Store Legal Name]` ("Store", **Data Fiduciary**)  
**Technology Partner:** Noumenal Labs (`[Legal Entity / Address]`, **Data Processor**)  
**Legal Framework:** India's Digital Personal Data Protection (DPDP) Act, 2023 and DPDP Rules (notified Nov 2025 with phased commencement — verify which obligations apply at pilot start date).

### 1. Purpose of Processing
Real-time spoken translation between Telugu (shopper) and Hindi (stylist) during an incoming/outgoing WhatsApp video shopping call initiated by the store at a scheduled time. Nothing is installed on the shopper's phone.

### 2. Roles & Responsibilities
- **Data Fiduciary:** `[Store Legal Name]` — determines the purpose of the shopping call, obtains the shopper's call schedule, triggers the Telugu greeting notice, and responds to shopper queries/requests.
- **Data Processor:** Noumenal Labs — operates the real-time translation gateway strictly under the Store's instructions and does not use call content for model training, advertising, or secondary purposes.

### 3. Data Processed & Retention
| Category | Kept after the call? | Handling |
|---|---|---|
| Live voice audio (shopper & stylist) | **No** | Streamed transiently for real-time speech recognition and synthesis only; never recorded. |
| Transcripts / translated text | **No** | Last 3 turns held in gateway RAM only for conversational context; discarded immediately on `End`. Never logged (including error logs). |
| Shopper first name | **No** | Typed into the console UI solely to speak the Telugu greeting; not persisted. |
| Phone numbers / payment / OTP / PIN | **Never requested or processed** | Explicit stylist rule and system design. |
| Operational metrics (`call_id`, `store_id`, start/end timestamps, pair, turn counts, p50/p95 latencies, number/fallback/loop flags) | Yes (non-PII) | Stored as JSON lines in Cloud Storage, **`asia-south1` (Mumbai)**. |

### 4. Sub-Processors & Written Retention Controls
| Sub-processor | Role | Region | Retention setting / status |
|---|---|---|---|
| Google Cloud (Cloud Run, Cloud Storage) | Gateway hosting & non-PII metrics JSONL | `asia-south1` (Mumbai, India) | No content logged; metrics contain numeric/id/flag fields only |
| Sarvam AI | Streaming STT (Saaras v4), TTS (Bulbul v4 Flash), optional fallback/translation | India | **Organisation owner MUST set "No retention (0 days)" before first test call** (dashboard default is indefinite). Verified on: `[Date / Screenshot ref]` |
| `[Chosen Translator LLM — TBD after Week-0 bake-off]` | Translation | `[India region / transfer basis]` | Written Zero Data Retention (ZDR) confirmed on: `[Date / Ref]` |

### 5. Notice & Gate Before Processing
Shopper audio is **NOT** forwarded to any speech service until the spoken Telugu greeting finishes.

**Greeting text (SPEC section 9.3, pace 0.85 — confirm with a native Telugu speaker before pilot):**
> "నమస్కారం `{name}` గారు. నేను `{store}` నుండి మాట్లాడుతున్నాను. మా స్టైలిస్ట్ హిందీలో మాట్లాడతారు, ఈ కంప్యూటర్ గొంతు మీకు తెలుగులో చెబుతుంది. మీ మాటలు అనువాదం కోసం మాత్రమే వాడతాం, ఎక్కడా దాచి ఉంచం. ఏదైనా మళ్ళీ వినాలంటే 'మళ్ళీ చెప్పండి' అనండి."

*(Meaning: "Hello `{name}`. I am speaking from `{store}`. Our stylist speaks Hindi, and this computer voice will speak to you in Telugu. Your words are used only for translation and are not kept anywhere. If you want to hear anything again, say 'malli cheppandi'.")*

> [!WARNING]
> The statement "not kept anywhere" is accurate **only** after Sarvam 0-day retention and translator LLM written ZDR are confirmed in Section 4 above.

### 6. Shopper Rights, Opt-Out & Contact
- If a shopper declines translation at any time, the stylist stops the call / switches to a bilingual staff member.
- Grievance / Privacy contact at Store: `[Name, Email, Phone]`
- Processor incident contact (Noumenal Labs): `[Name, Email, Phone]`

**Signed for Store (Data Fiduciary):** `______________________`  Name / Date: `_______________`  
**Signed for Noumenal Labs (Processor):** `______________________`  Name / Date: `_______________`

---

## 4. Week-0 & Pre-Pilot External Gates Checklist

Automated unit tests and mock-mode demos validate software logic only. Complete every applicable external gate below before a live store pilot.

### Week 0 — Go / No-Go before full live pilot
- [ ] **Native speaker review:** Have a native Telugu and Hindi speaker review `test-set/telugu-hindi-60.csv` reference translations and the SPEC section 9.3 Telugu greeting.
- [ ] **Sarvam 0-day retention:** Organisation owner sets Model APIs data retention to "No retention (0 days)" in the Sarvam dashboard and saves confirmation.
- [ ] **Translator LLM written ZDR & region (Q9):** Written zero-data-retention terms and India region (or accepted transfer basis) confirmed for the bake-off winner.
- [ ] **Translator bake-off from Mumbai (`asia-south1`):** Run `npm run bakeoff` against real API keys from a Cloud Run job or VM in `asia-south1` (not home Wi-Fi); native speakers score `blind-sheet.csv` blind (`npm run score`).
  - Pass/fail: numbers **60/60**, meaning 2/2 on **≥54/60**, `p95 ≤ 1.2 s`.
- [ ] **Existing products check:** Test **Transync AI** and **JioTranslate** on 20 spoken Telugu ↔ Hindi lines from the test set. Decide build vs buy/wrap.
- [ ] **Gemini 4 Live Translate test (Q10, SPEC section 19):** Run 20 spoken lines (one session per direction, Te ↔ Hi). Verify Telugu support in official docs, region, ZDR, price/store-word accuracy, delay, and cost per minute vs the Sarvam 3-step pipeline (~₹20–25 + translator vs ~₹40 est.).
- [ ] **ElevenLabs voice & RT check (SPEC section 20):** Blind test Eleven v4 Telugu voice vs Sarvam Bulbul v4 on 20 stylist lines (3 native listeners). Send sales inquiry to ElevenLabs on Telugu ↔ Hindi Realtime Translation availability and pricing.
- [ ] *(Optional)* **AI4Bharat open models:** Benchmark self-hosted Indic STT / translation / Indic Parler-TTS (Apache 2.0) on the same 20 lines. *(Bhashini APIs are excluded: commercial use forbidden without written approval.)*
- [ ] **Windows wiring & WhatsApp WebView2 test (Q3):** Complete Section 1 checklist on both WhatsApp for Windows and WhatsApp Business for Windows, including clap latency test and Cable B phone loudness check.
- [ ] **VB-CABLE commercial licences:** Paid licences bought (~€10 total).
- [ ] **WhatsApp Business terms check (Q8):** Confirm nothing in WhatsApp Business app terms prohibits routing call audio through virtual audio devices.

### Week 1–3 — Pre-pilot experiments & human trials
- [ ] **Week 1 video-overlay experiment (SPEC 7.8):** Test OBS Studio virtual camera lower-third price overlay with WhatsApp for Windows; keep only if reliable and operable without help.
- [ ] **Week 2 spoken-number set (SPEC 13.3):** 200 natural spoken items (prices, lengths, sizes, dates, ranges, fractions, code-mixed English numbers) in both languages. Target: **≥98% end-to-end**, every miss caught and flagged to stylist.
- [ ] **Week 2 spoken 60-line WER & delay:** Quiet room and with TV background noise; measure real end-of-speech time (Q4) and total laptop-to-laptop delay (target **p50 ≤ 2.0 s, p95 ≤ 3.0 s**; WhatsApp delay reported separately).
- [ ] **Week 2 stylist usability test (SPEC 13.5):** Real stylist runs 3 practice calls with team members; log help needed, speaking before "Your turn", and 1–5 ease rating.
- [ ] **Week 3 8-shopper trial (SPEC 2.1, 13.6):** 8 women over 55 who are **not relatives**, on their own phones at home:
  - ≥3 on speakerphone
  - ≥2 with TV or background noise
  - ≥1 with a family member joining (check Q6)
  - A/B test: 4 hear ducked original stylist voice (15%) under Telugu, 4 hear Telugu only (check Q5, Q7)
  - Optional: 2 control calls with a bilingual Telugu–Hindi human interpreter
  - Pass bar: **≥7 of 8** pick the saree described and state its colour and price.

### Week 4 — Go-live
- [ ] Store config populated with real products, store words, and approved greeting.
- [ ] Secrets stored in Secret Manager; Cloud Run deployed in `asia-south1` outside store hours (`docs/DEPLOY.md`).
- [ ] One-page Hindi training sheet printed beside the laptop.
- [ ] One-page DPDP processing note signed by store and Noumenal Labs.
