# translated-call

A shop owner makes a normal WhatsApp video call to a customer who speaks another language. An interpreter running on the owner's laptop translates both ways. Nothing is installed on the customer's phone.

| | Languages |
|---|---|
| Owner speaks | English, Telugu |
| Customer speaks | Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi, Odia |

The owner picks both languages on the call screen. The page itself is in plain English with no store name or branding. Languages, voices, greetings and "say again" phrases are all in `src/languages.ts`. In the code and the WebSocket protocol, `stylist` is the owner and `shopper` is the customer.

**Before real calls:** the greetings and thank-you messages were written by Claude and need a native speaker's check in each language. Bulbul v4 Flash has no female Tamil voice and no Malayalam or Odia voices, so those borrow a voice from another language; listen to them first, or override them with `voices` in the store config.

**Prices:** numbers said by the owner (English or Telugu) and by Hindi customers are locked before translation, in digits or words. In the other customer languages only digits are locked; a price said in words is translated normally, and is marked "Check number" when it includes hundred, thousand or lakh.

- **Design spec:** [`docs/SPEC.md`](docs/SPEC.md) (v1.2)
- **Earlier plan:** [`docs/ENGINEERING-PLAN.md`](docs/ENGINEERING-PLAN.md)
- **Cloud Run deployment guide (`asia-south1`):** [`docs/DEPLOY.md`](docs/DEPLOY.md)
- **Week 0 wiring & Week 4 pilot pack (Hindi sheet + DPDP note + gates):** [`docs/PILOT-PACK.md`](docs/PILOT-PACK.md)

## Repository layout

| Path | What it does |
|---|---|
| `config/store.example.json` | Sample config: starting languages, voice speeds, words to keep untranslated, optional `voices` overrides and `products` (each `id`, `name`, `price`, optional `color`, `length`, `photoUrl`; the product list is hidden when empty) |
| `src/server.ts` | Single Node 22 HTTP + WebSocket gateway (serves `public/`, auth, `/api/*`, `/ws`) |
| `src/session.ts` | Per-call session state machine (greeting gate, 3-turn memory context, say-again, loop guards, turn-taking, metrics) |
| `src/languages.ts` | Every supported language: codes, voices, greetings, thank-you messages, "say again" phrases, demo lines |
| `src/config.ts` | Zod-validated loader for `STORE_CONFIG` and runtime env vars |
| `src/numbers.ts` | Deterministic number lock (SPEC 7.4): digits, ₹/Rs, decimals, ranges, digits in every supported script, Hindi/Telugu/English number words & fractions |
| `src/say-again.ts` | Shopper "say again" fuzzy matcher (SPEC 7.3) |
| `src/loop-guard.ts` | Both-direction audio loop guard (SPEC 6.4) |
| `src/metrics.ts` | Privacy-safe non-PII `CallMetrics` / `TurnMetrics` JSONL writer (SPEC 10) |
| `src/prompt.ts` | Translator prompt builder (SPEC 9.1: gender, respect forms, store words, JSON output) |
| `src/vendors/` | Vendor interfaces, translator wrapper (2.0 s timeout + fallback + number check), Sarvam STT/TTS adapters, and offline mock vendors |
| `src/candidates/` | Week-0 bake-off candidates: Sarvam Translate, Sarvam Mayura, Sarvam chat, Gemini Flash (API or Vertex Mumbai), Claude Haiku, mock |
| `public/` | Zero-build English call page (PIN gate, audio check, language choice, live call view, AudioWorklet, device routing, optional PNG product cards). `fonts/` holds the Anek typeface for all ten scripts (SIL Open Font License) |
| `test-set/telugu-hindi-60.csv` | 30 Telugu shopper + 30 Hindi stylist lines with reference translations (written by Claude — requires native speaker review) |
| `scripts/` | Week-0 bake-off runner (`bakeoff.ts`), blind scorer (`score.ts`), and model lister (`models.ts`) |
| `test/` | Automated `node:test` suites covering number lock, CSV, say-again, loop guard, metrics, translator, mock vendors, session, and server |
| `Dockerfile`, `.dockerignore` | Node 22 slim non-root production container with `/api/health` healthcheck |

## Requirements

- **Node.js >= 22.18** (runs TypeScript directly, no build step)
- **Google Chrome 110+** on Windows for the live store setup (`AudioContext.setSinkId` output device routing)

```bash
npm install
```

## Run the v1 live interpreter locally (offline mock mode)

Zero API keys or network calls needed:

```bash
npm run dev:mock
```

This runs the gateway with `MOCK_MODE=1` on `http://localhost:8080` (override with `PORT=`). In mock mode:
- Default dev link: `http://localhost:8080/s/demo` with dev-only PIN `123456` (applied only when `MOCK_MODE=1` and `STORE_LINK_TOKEN` / `STORE_PIN` are unset; never used in production).
- STT, translator, and TTS use deterministic offline mocks (`src/vendors/mock.ts`).
- The console displays a compact demo simulator strip to send customer or owner lines in the chosen languages over `/ws`.
- Metrics are written to `./metrics` as non-PII JSONL.

## Audio setup without virtual cables (WhatsApp Web)

Run the call in WhatsApp Web in Chrome and load the bridge extension in `extension/`. WhatsApp's mic then carries only the translated voice, and the customer's voice goes straight to the interpreter. No VB-CABLE, drivers or licences are needed, and the stylist's mic and headset are whatever is plugged in, with the system default as the fallback. Setup and first-call checks: [`extension/README.md`](extension/README.md). The VB-CABLE setup still works when the extension isn't loaded.

## Run in production

```bash
cp .env.example .env     # fill in SARVAM_API_KEY, STORE_LINK_TOKEN, STORE_PIN, etc.
npm start                # runs: node --env-file-if-exists=.env src/server.ts
```

For Cloud Run `asia-south1` (Mumbai) deployment (`--timeout=3600`, `--min-instances=1`, Secret Manager, Cloud Storage metrics), see [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Run with Docker

```bash
docker build -t translated-call .
docker run --rm -p 8080:8080 \
  -e MOCK_MODE=1 \
  -e PORT=8080 \
  translated-call
```

For real API keys, pass them via `--env-file .env` (never bake `.env` into the image) and mount a persistent directory or bucket for `/app/metrics`. Check container health via `GET /api/health`.

## Tests & checks

```bash
npm run typecheck        # tsc --noEmit
npm test                 # node --test test/*.test.ts
npm run bakeoff:dry      # full Week-0 bake-off pipeline with mock translator
```

## Week 0: Translator bake-off

```bash
npm run bakeoff:dry                           # offline dry run, no keys needed

cp .env.example .env                          # fill in the keys you have; unset keys are skipped
npm run models                                # check Sarvam and Gemini model ids
npm run bakeoff -- --limit 5                  # quick smoke run
npm run bakeoff                               # all 60 lines across configured candidates
npm run bakeoff -- --only claude-haiku,sarvam-translate
npm run bakeoff -- --raw                      # leave numbers as words, compare post-translation
```

For Claude you can run `ant auth login` instead of setting `ANTHROPIC_API_KEY`. For Gemini on Vertex AI, leave `GEMINI_API_KEY` empty, set `GOOGLE_CLOUD_PROJECT`, and sign in with `gcloud`.

Each run writes `results/<time>/` (git-ignored): `summary.md`, `results.jsonl`, `blind-sheet.csv` (shuffled, coded outputs for native speakers), and `key.json` (do not open before scoring).

```bash
npm run score -- results/<time>
npm run score -- results/<time> path/to/filled.csv
```

## What is verified in code vs. pending external gates

| Area | Automated / verified in code | Still requires real keys, hardware, or human testing |
|---|---|---|
| Number lock, placeholder check, say-again, loop guard, metrics privacy | Unit tests (`npm test`) | 200-item **spoken-number** end-to-end test with native speakers (SPEC 13.3) |
| Gateway auth, greeting gate, WS protocol, session state machine, mock pipeline | Integration tests & `MOCK_MODE=1` smoke test | Real Sarvam Saaras v4 / Bulbul v4 Flash streaming behaviour, reconnect under cellular jitter, 55-minute reconnect in live call |
| Call page (English, PIN gate, self-test UI, 1080×1350 PNG cards) | JS syntax checks & local browser test | Windows Chrome `setSinkId` persistence across reboots, real headset + draping usability test (3 calls, SPEC 13.5) |
| Translator bake-off pipeline | `npm run bakeoff:dry` | Real API run from **`asia-south1` (Mumbai)**, native speaker review of CSV & greeting, blind scoring, written ZDR confirmation |
| Audio routing & WhatsApp desktop | Wiring checklist documented (`docs/PILOT-PACK.md`) | Windows laptop + VB-CABLE A+B paid licences (~€10), WhatsApp / WhatsApp Business WebView2 mic picker check, clap latency test, phone loudness check |
| Privacy & compliance | No transcripts/names/audio logged or saved in code | Sarvam dashboard retention set to **0 days**, written translator ZDR, WhatsApp Business terms review (Q8), signed DPDP processing note |
| Alternative options & human trial | Documented in `docs/SPEC.md` & `docs/PILOT-PACK.md` | Transync AI / JioTranslate check, Gemini 4 Live Translate test (Q10), ElevenLabs Eleven v4 voice blind test, **8-shopper trial** (SPEC 13.6) |

## Keys & privacy

Keys live only in `.env` (local, git-ignored) or Secret Manager (Cloud Run). Never put API keys or PINs in code, store JSON configs, the browser page, or commits.
