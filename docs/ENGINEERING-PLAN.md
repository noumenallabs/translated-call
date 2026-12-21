# Translated shopping call: plan v2, designed for older women

Status: plan, Dec 21 2026, cross-checked the same day (section 10). Replaces v1 (the call-link plan, kept as ENGINEERING-PLAN-v1-call-link.md).
Facts were read from the sources at the end on Dec 20–21 2026. Anything marked "test" is unverified until tried on real phones.

## 1. The decision

The shopper learns nothing new. She only does three things she already does on WhatsApp: answers a video call, sends a voice note, forwards a message. All the technology sits on the store's side.

- **Live call:** the store calls her on a normal WhatsApp video call from its laptop. An interpreter on that laptop turns the stylist's Hindi into Telugu voice inside the call. She hears only Telugu.
- **Before and after the call:** her Telugu voice notes reach the stylist in Hindi, and the stylist's replies reach her as Telugu voice notes. Product cards with photo, price and length arrive in her chat as pictures she can forward to her daughter.
- **The call link from v1** becomes an option for younger buyers who want subtitles. It is no longer the main product.

## 2. Who she is (what the research says)

- HelpAge India's 2023 survey of 7,911 women aged 60+: about 22% own a smartphone and another 10% can use a family member's. 60% have never used a digital device. Video and voice calls are the most common things they do on a phone. In Telangana, 96% don't own a smartphone.
- A Microsoft Research study of low-literate Indian phone users: 23 of 30 relied on a family member to set up and keep using the phone; 20 of 30 used WhatsApp voice notes; 27 of 30 made video calls; account creation, passwords and payment apps were the hard parts. 22 of 30 shared a phone with family.
- Our shopper (45–70, buying silk sarees, likely urban and better off) is more connected than the survey average, but the shape is the same: calls and voice notes are comfortable; links, permissions, sign-ups and payments are where she stops or calls her daughter.
- Stores already sell this way: Pothys took a missed call and had the nearest branch call back on WhatsApp video; Sundari Silks booked video appointments.

## 3. Rules for the shopper side

1. **Nothing new to learn.** Answer a call, send a voice note, forward a message. No link, app, login, language picker or permission prompt.
2. **The store calls her.** At a time agreed in a voice note. She never dials or taps a link.
3. **Voice first, writing as backup.** Every fact that matters also arrives as a picture card in her chat, big Telugu text, price in digits.
4. **Slower and clearer.** The Telugu voice speaks a little below normal pace (Bulbul's pace runs 0.5 to 2.0; start at 0.9), in a calm female voice, in short sentences. She hears no Hindi underneath.
5. **She sets the pace.** A soft tone plays just before each translated line, so she knows a reply is coming and doesn't repeat herself. Saying "మళ్ళీ చెప్పండి" (say again) in her own words replays the last line without involving the stylist.
6. **Numbers in writing.** Prices, lengths and sizes go on cards as digits. The voice says them the way she would say them.
7. **Family in the loop.** She forwards cards to her daughter, or the store adds the daughter to the same WhatsApp call.
8. **Safe by design.** Only the store's own number contacts her. The store never asks for an OTP, card number or UPI PIN on a call. Payment is cash on delivery or a link that the daughter can open.
9. **Train the stylist, not the shopper.** Short sentences, pause after each, show the saree close up and then send its photo.

## 4. The call path

1. She sends a Telugu voice note to the store's number: "పెళ్లికి పట్టు చీరలు చూపిస్తారా?"
2. The store's system hears Telugu, shows the stylist Hindi, and sends back the stylist's reply as a Telugu voice note: "Ritu will video call you today at 4 PM."
3. At 4 PM the stylist calls her from WhatsApp on the store laptop. She answers like any call.
4. The stylist wears headphones. WhatsApp's speaker output goes into the interpreter instead of the room; the stylist's mic goes into the interpreter; the interpreter's Telugu voice goes into WhatsApp as its microphone. So she hears only Telugu, and the stylist hears her voice plus the Hindi translation and sees subtitles.
5. When the stylist taps a product, the interpreter makes a card image in Telugu and puts it in the stylist's clipboard to paste into her chat (phase 1), or sends it itself (phase 2).
6. After the call: a short Telugu voice-note summary and the cards, which she forwards to her daughter.

## 5. Engineering decisions

### 5.1 Store laptop: the live interpreter
- A web page in Chrome on the store laptop, not an install. Chrome can open a chosen input device and play to a chosen output device, so the page can sit between WhatsApp and the stylist.
- One free virtual audio cable on the laptop (VB-CABLE on Windows, BlackHole on Mac), set up once by us.
- WhatsApp for Windows lets you pick its microphone in Settings > Voice & video (checked Dec 21). Its speaker is set per app in Windows' Volume mixer, which sets an output and input device for each app. WhatsApp for Mac lets you pick the mic in its settings too.
- Chrome plays to a chosen output only after the stylist picks it once in Chrome's device prompt; the page remembers it.
- Voice-changer apps already use this exact route (a virtual mic fed into WhatsApp desktop calls), so the audio path itself is proven; our use is the same path with a translator in it.
- Echo goes away on both sides: she hears ordinary WhatsApp audio, so her phone's echo cancelling works as usual; the stylist uses headphones and WhatsApp's sound never reaches the room.

### 5.2 Speech and translation (unchanged from v1, still to be confirmed by a test)
- Speech to text: Sarvam Saaras v4 streaming, code-mix mode, language fixed per call (Telugu for her, Hindi for the stylist).
- Translation: an AI translator with the last 3 turns and the store's word list, in spoken shop-floor style. Sarvam Translate as fallback. Chosen by a test on 60 real shopping lines.
- Voice: Sarvam Bulbul v4 Flash, pace 0.9 for her. It speaks 11 languages; Assamese, Urdu and others are not voiced.
- "Say again" detection: a short list of phrases per language ("మళ్ళీ చెప్పండి", "ఏమన్నారు?", "फिर से बोलिए") replays the last line.
- Number lock as in v1: prices and sizes are pulled out before translation and put back unchanged.

### 5.3 Server
- A small WebSocket service on Cloud Run in Mumbai sits between the laptop page and Sarvam, so the Sarvam key never reaches the laptop. Vercel functions can't hold long WebSockets, so this part isn't on Vercel.
- Supabase (Mumbai) for the store's word list, product cards and, only with consent, transcripts.

### 5.4 Voice notes and cards: WhatsApp Cloud API (phase 2)
- The Cloud API receives her voice notes and can send real voice notes back (OGG/Opus, `voice: true`).
- Checked Dec 21: Meta's "coexistence" lets one number run on both the WhatsApp Business app and the Cloud API, and India has been supported since May 2025. Voice and video calls in the app are listed as "no change". But WhatsApp for Windows is not supported as a linked device under coexistence. So in phase 2 the laptop runs WhatsApp for Mac or WhatsApp Web (calling still rolling out), or the store keeps a second number for calls.

## 6. Cost
Same speech cost as v1: about ₹30 for a 10-minute call at Sarvam's pay-as-you-go rates, before GST. A 20-second voice note each way costs well under ₹1. The laptop page and Cloud Run cost close to nothing at pilot scale.

## 7. How we'll know it works
- Test with three real people over 55 who are not comfortable with phones (relatives or friends), on their own phones, at home. Success: each finishes a 10-minute call and can say which saree, colour and price she was shown, without help.
- The 60-line translation test from v1, with numbers 100% correct.
- Measure the gap from the stylist stopping to her hearing Telugu: target under 2.5 s at p95.

## 8. Phases
| Phase | What ships | Done when |
|---|---|---|
| 1 | Store laptop interpreter page, Cloud Run speech service, Telugu–Hindi, tone, "say again", slower voice, product cards copied to clipboard | Three non-tech-savvy women finish a call unaided |
| 2 | Voice-note translation and automatic cards through the Cloud API, post-call summary | One store runs it for two weeks |
| 3 | More language pairs, a second stylist, a family member in another language, optional call link for younger buyers | A second store pays |

## 9. Risks
1. **Translation quality between Indian languages** — same as v1.
2. **The stylist's laptop setup** (virtual cable, device settings). Mitigation: we set it up once; the page checks its own audio path before each call with a test tone.
3. **WhatsApp changing the desktop app or blocking audio routing.** Mitigation: WhatsApp Web as fallback; the call link from v1 as a last resort.
4. **Cloud API and laptop calling on the same number.** Confirmed problem: WhatsApp for Windows stops working under coexistence. Mitigation: a Mac at the store, WhatsApp Web once calling reaches the account, or a second number.
5. **Lag in a slow, polite conversation** may feel fine to older shoppers, or may confuse them. Only the real-person test answers this.

## Sources
- HelpAge India, Women and Ageing, 2023: https://www.helpageindia.org/wp-content/uploads/2023/06/Women-Ageing-Invisible-or-Empowered-a-HelpAge-India-2023-report.pdf
- Microsoft Research, low-literate users and smartphones: https://www.microsoft.com/en-us/research/wp-content/uploads/2022/05/compass22-34-taps.pdf
- GSMA Mobile Gender Gap Report 2025: https://www.gsma.com/newsroom/press-release/progress-closing-the-mobile-internet-gender-gap-stalls-in-lmics-gsma-mobile-gender-gap-report-2025
- Chennai stores on video shopping: https://www.thenewsminute.com/tamil-nadu/aadi-unlike-any-other-how-chennai-retailers-have-adapted-season-129508
- WhatsApp Cloud API calling (voice only): https://developers.facebook.com/documentation/business-messaging/whatsapp/calling
- WhatsApp Cloud API voice messages: https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/audio-messages.md
- WhatsApp for Windows audio device setting: https://wabetainfo.com/whatsapp-beta-for-windows-gets-a-feature-to-control-input-and-output-devices/
- WhatsApp Web calling: https://www.techrepublic.com/article/news-whatsapp-web-browser-voice-video-calling/
- Sarvam Bulbul pace: https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/how-to/adjust-the-speed.md
- Sarvam pricing: https://docs.sarvam.ai/api/pricing.md

## 10. Cross-check, Dec 21 2026
| Claim | Status | Source |
|---|---|---|
| WhatsApp desktop and phone do video calls | Confirmed | WhatsApp Windows help guides; TechRepublic |
| WhatsApp Web does video calls | Confirmed, still rolling out to accounts | TechRepublic, Jul 2026 |
| WhatsApp for Windows lets you pick the mic | Confirmed: Settings > Voice & video | Guiding Tech |
| WhatsApp for Windows lets you pick the speaker | Not in its settings; done per app in Windows' Volume mixer | Guiding Tech (Windows 11) |
| A virtual mic can feed a WhatsApp desktop call | Confirmed; voice-changer apps do it on Windows and Mac | VoxBooster, May 2026; Voice.ai |
| Chrome can use a chosen mic and speaker | Confirmed; speaker needs a one-time pick by the user | MDN setSinkId |
| A phone can be the laptop's webcam | Confirmed: Windows 11 with Android 10+ via Phone Link; Mac with iPhone | Microsoft support |
| Business API calling is voice only | Confirmed; video listed as planned | Meta developer docs |
| App and API on one number (coexistence) | Confirmed, India since May 2025; but WhatsApp for Windows unsupported | Meta developer docs; Cleomitra |
| API can send real voice notes | Confirmed: OGG/Opus with voice: true | Meta developer docs |
| Sarvam hears Telugu and Hindi, code-mixed | Confirmed, 22 languages, median under 250 ms claimed | Sarvam |
| Sarvam speaks Telugu and Hindi | Confirmed; 11 languages only | Sarvam docs |
| Sarvam translates Telugu to Hindi directly | Confirmed, formal style only | Sarvam docs |
| About 2–3 s per sentence for live dubbing | Sarvam authors' own measurement, not ours | Sarvam dubbing guide |
| Sarvam live streaming on pay-as-you-go | Unclear: pricing page lists it at the same rate; LiveKit says it needs realtime access on the plan | Sarvam pricing; LiveKit docs |
| Casual Telugu–Hindi translation is good enough | Unknown until the 60-line test | — |
| Older women are fine with a 2 s pause | Unknown until a real call | — |

## 11. What already exists (checked Dec 21 2026)
| Product | What it does | Telugu–Hindi? | Fit for us |
|---|---|---|---|
| Samsung Galaxy AI Live Translate | Two-way voice translation inside WhatsApp and other app calls on Galaxy phones | Hindi yes, Telugu not listed | Only for Galaxy owners; no Telugu; video not stated |
| Google Pixel Voice Translate | Call translation in the Pixel Phone app | English with Hindi only | No |
| Apple Live Translation | Phone, FaceTime, Messages | Not for WhatsApp | No |
| JioTranslate (Jio, free) | Says it offers real-time voice call translation; lists Telugu and Hindi; a reviewer used it with a Telugu vendor | Yes, claimed | Phone calls, not WhatsApp video; unclear if both sides need the app. Test it. |
| Transync AI | Desktop app; puts your translated voice into Zoom, Teams, Meet or any app that lets you pick a mic | Not stated | Same store-side trick as ours. Test with Telugu–Hindi. |
| Utell AI | Virtual-mic voice translation on Windows and Mac | Mainly English pairs | Unlikely |
| JotMe | Captions and translation of WhatsApp desktop calls for the JotMe user only | Telugu in some lists | The other side hears nothing translated |
| AI Phone, Bridgecall, iTourTranslator | Translated call rooms opened from a link sent on WhatsApp | Not stated | The v1 call-link idea, already sold |
| Gemini 4 Live Translate (Google, Dec 2026) | Real-time speech-to-speech translation model through Google's Live API, one session per direction | Telugu and Hindi listed by a third-party guide; not yet confirmed in Google's own docs | A possible engine for our store-side interpreter; added to the week-0 test in SPEC.md |
| Indian video-commerce tools (Degpeg, Bigbox, Plushvie) | Live and video shopping for stores | No translation found | Possible partners or channels |

Conclusion: every piece exists, but nothing found combines WhatsApp video, Telugu with other Indian languages, and shopping-specific care (store words, prices on cards, slower voice, "say again", voice notes). Test JioTranslate and Transync AI with Telugu–Hindi first; if one is good enough, the pilot can start on it and our build covers only what's missing.

Sources: Samsung India support (Live Translate); Android Authority (Samsung supported apps); Google Pixel help 16477051; jio.com/apps/jiotranslate and its App Store page; transyncai.com/docs/virtual-microphone; aiphone.ai WhatsApp call translation roundup; jotme.io/whatsapp/translation and 107-available-languages; dev.to "WhatsApp doesn't translate calls" (Nov 2026).
