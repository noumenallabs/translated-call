# Pilot Pack — Week 0 Wiring & Week 4 Store Operations

> **Update, Dec 22 2026:** translation now runs inside WhatsApp Web, with a server on the owner's computer. Sections 1 and 2 are rewritten for that. The languages in section 4's tests are the first design's (Telugu shopper, Hindi stylist); see the README for the current ones.

Companion operational pack for `docs/SPEC.md` v1.2 (sections 6, 7.1, 8, 9.3, 11, 13, 14, 15, 16, 17, 19, 20).

Contents:
1. [Laptop and first-call checklist](#1-laptop-and-first-call-checklist)
2. [One-page training sheet](#2-one-page-training-sheet)
3. [One-Page DPDP Processing Note Template](#3-one-page-dpdp-processing-note-template)
4. [Week-0 & Pre-Pilot External Gates Checklist](#4-week-0--pre-pilot-external-gates-checklist)

---

## 1. Laptop and first-call checklist

- [ ] Set up as in [`extension/README.md`](../extension/README.md), on a spare number.
- [ ] Wired headset with a microphone. Bluetooth headsets drop to phone quality while the microphone is on, and add delay.
- [ ] On a call to a second phone: the phone hears the translated voice, clearly and loud enough, and never the owner's own voice.
- [ ] The owner hears the customer translated, and the customer's own voice gets quieter under it.
- [ ] Muted in WhatsApp: nothing the owner says is translated.
- [ ] Headset unplugged, then plugged in again, during a call: the translation goes on, or the popup says "Can't hear your microphone".
- [ ] A second WhatsApp call comes in: the first one goes on as before when you are back.
- [ ] Switched off: a normal call both ways.
- [ ] Program stopped during a call: the owner's own voice comes back within a few seconds and the popup says so.
- [ ] The same in WhatsApp's pop-out call window, on a video call and a voice call, and with a WhatsApp Business number.
- [ ] WhatsApp's own delay, with a clap: laptop to phone `______ ms`, phone to laptop `______ ms`.

---

## 2. One-page training sheet

1. Check that the "Call translation is running" window is open. Put the headset on.
2. Start the call in WhatsApp Web. Check the customer's language on the popup while it rings, and switch translation on.
3. When they answer, tell them yourself: "A computer translates this call. What you say is sent to a translation service." There is no recorded greeting.
   If they don't want that, switch it off.
4. Speak in short sentences, one thing at a time (colour, price, length), and pause after each.
5. If the popup says "Check the number", type the price or size in the chat.
6. If the line is bad, ask "Can you hear me?" and wait for the answer.
7. Calling someone who doesn't need translation? Switch it off.

Never say that the voice is a person. Never ask for an OTP, PIN, card number or CVV.

---

## 3. One-Page DPDP Processing Note Template

*(Replace bracketed placeholders and have legal counsel / store owner review before pilot launch.)*

**Document Title:** Data Processing & Privacy Notice — Live Call Interpretation Pilot  
**Effective Date:** `[DD Mon YYYY]`  
**Pilot Store:** `[Store Legal Name]` ("Store", **Data Fiduciary**)  
**Technology Partner:** Noumenal Labs (`[Legal Entity / Address]`, **Data Processor**)  
**Legal Framework:** India's Digital Personal Data Protection (DPDP) Act, 2023 and DPDP Rules (notified Nov 2025 with phased commencement — verify which obligations apply at pilot start date).

### 1. Purpose of Processing
Real-time spoken translation between the shopper's language and the owner's (English or Telugu) during an incoming/outgoing WhatsApp video shopping call initiated by the store at a scheduled time. Nothing is installed on the shopper's phone.

### 2. Roles & Responsibilities
- **Data Fiduciary:** `[Store Legal Name]` — determines the purpose of the shopping call, obtains the shopper's call schedule, switches translation on or off, tells the shopper about it before they talk, and responds to shopper queries/requests.
- **Data Processor:** Noumenal Labs — provides the translation software, which runs on the Store's computer, strictly under the Store's instructions and does not use call content for model training, advertising, or secondary purposes.

### 3. Data Processed & Retention
| Category | Kept after the call? | Handling |
|---|---|---|
| Live voice audio (shopper & stylist) | **No** | Streamed transiently for real-time speech recognition and synthesis only; never recorded. |
| Transcripts / translated text | **No** | Last 3 turns held in memory on the store's own computer only, for context; discarded when the call ends. Never logged (including error logs). |
| Shopper first name | **No** | Not asked for. |
| Phone numbers / payment / OTP / PIN | **Never requested or processed** | Explicit stylist rule and system design. |
| Operational metrics (`call_id`, `store_id`, start/end timestamps, pair, turn counts, p50/p95 latencies, number/fallback/loop flags) | Yes (non-PII) | Stored as JSON lines on the store's own computer (`metrics.jsonl`). |
| Technical log (sound levels, counts, connection state, whether a headset is in use; no sound, words, names or numbers) | Yes, the last 40 MB at most | `debug.jsonl` in the same folder. Can be deleted at any time. |
| Cost of the call | Yes (non-PII) | In `metrics.jsonl`. |

### 4. Sub-Processors & Written Retention Controls
| Sub-processor | Role | Region | Retention setting / status |
|---|---|---|---|
| Sarvam AI (the "Sarvam" model in the popup, and the stand-in for Gemini) | Streaming STT (Saaras v4), translation (Sarvam 105B, Mayura), TTS (Bulbul v4 Flash) | India | **Organisation owner MUST set "No retention (0 days)" before first test call** (dashboard default is indefinite). Verified on: `[Date / Screenshot ref]` |
| Google (only if a Gemini key is set and a Gemini model is picked in the popup) | Speech and translation (Gemini Live) | Outside India: `[transfer basis]` | **Never a free-tier key on a customer's call: Google may use that audio to improve its products.** Paid key and its retention terms confirmed on: `[Date / Ref]`. Leave `GEMINI_API_KEY` empty to rule Google out. |

### 5. Notice & Gate Before Processing
Nothing is sent to any speech service while translation is off, and every call starts with it off. From the moment the owner switches it on, **both people's audio is sent at once**: the software plays no greeting and gives the shopper no notice of its own.

So the notice is the store's to give: `[in the chat before the call / said by the owner at the start / both]`. Suggested words, in the shopper's language and checked by a native speaker: "A computer translates this call. What we say is sent to `[Sarvam / Google]` for that, and we keep no recording. Tell us if you would rather not."

> [!WARNING]
> Say "nothing is kept anywhere" **only** after the retention settings of every service in use are confirmed in part 4 above.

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
- [ ] **Native speaker review:** Have a native Telugu and Hindi speaker review `test-set/telugu-hindi-60.csv` reference translations, the notice in each language used, and the lists of words for "no" and for numbers (`src/meaning.ts`, `src/number-words.ts`).
- [ ] **Sarvam 0-day retention:** Organisation owner sets Model APIs data retention to "No retention (0 days)" in the Sarvam dashboard and saves confirmation.
- [ ] **Translator LLM written ZDR & region (Q9):** Written zero-data-retention terms and India region (or accepted transfer basis) confirmed for the bake-off winner.
- [ ] **Translator bake-off from Mumbai (`asia-south1`):** Run `npm run bakeoff` against real API keys from a VM in `asia-south1` and from the store's own connection; native speakers score `blind-sheet.csv` blind (`npm run score`).
  - Pass/fail: numbers **60/60**, meaning 2/2 on **≥54/60**, `p95 ≤ 1.2 s`.
- [ ] **Existing products check:** Test **Transync AI** and **JioTranslate** on 20 spoken Telugu ↔ Hindi lines from the test set. Decide build vs buy/wrap.
- [ ] **Gemini 4 Live Translate test (Q10, SPEC section 19):** Run 20 spoken lines (one session per direction, Te ↔ Hi). Verify Telugu support in official docs, region, ZDR, price/store-word accuracy, delay, and cost per minute vs the Sarvam 3-step pipeline (~₹20–25 + translator vs ~₹40 est.).
- [ ] **ElevenLabs voice & RT check (SPEC section 20):** Blind test Eleven v4 Telugu voice vs Sarvam Bulbul v4 on 20 stylist lines (3 native listeners). Send sales inquiry to ElevenLabs on Telugu ↔ Hindi Realtime Translation availability and pricing.
- [ ] *(Optional)* **AI4Bharat open models:** Benchmark self-hosted Indic STT / translation / Indic Parler-TTS (Apache 2.0) on the same 20 lines. *(Bhashini APIs are excluded: commercial use forbidden without written approval.)*
- [ ] **First-call checks:** Complete the Section 1 checklist.
- [ ] **WhatsApp terms check (Q8):** Get a legal view on using an unapproved extension that changes how WhatsApp Web handles sound. The risk is the store's number.

### Week 1–3 — Pre-pilot experiments & human trials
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
- [ ] Store config filled in; the store's notice to shoppers approved.
- [ ] Keys in `.env` on the store's computer only.
- [ ] One-page training sheet printed beside the laptop.
- [ ] One-page DPDP processing note signed by store and Noumenal Labs.
