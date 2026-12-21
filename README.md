# translated-call

A shopper answers a normal WhatsApp video call from a saree store. She speaks Telugu, the stylist speaks Hindi, and an interpreter running on the store's laptop translates both ways. Nothing is installed on the shopper's phone.

The full design is in `docs/SPEC.md` (v1.2); the earlier plan is `docs/ENGINEERING-PLAN.md`. This repo starts with **week 0**: the translator bake-off, which picks the translation model before any call code is written.

## What's here

| Path | What it does |
|---|---|
| `test-set/telugu-hindi-60.csv` | 30 Telugu shopper lines and 30 Hindi stylist lines from a real-style saree call, with reference translations. The references were written by Claude: have a native speaker check them first. |
| `src/numbers.ts` | Number lock (SPEC 7.4). Finds prices, sizes, dates and ranges in Telugu, Hindi and English (digits, number words, साढ़े/सवा/पौने/डेढ़/ढाई, ఐదున్నర, వేలకి, పదో), swaps them for `⟦N1⟧` before translation, checks each one comes back exactly once, and puts the digits back. |
| `src/prompt.ts` | The translator prompt from SPEC 9.1 (gender, respect forms, store words, JSON reply). |
| `src/candidates/` | One file per translator: Sarvam Translate, Sarvam Mayura, Sarvam chat model, Gemini Flash (Gemini API or Vertex in Mumbai), Claude Haiku 5.5. |
| `scripts/bakeoff.ts` | Runs the test set through each candidate and writes the results, a summary and a blind scoring sheet. |
| `scripts/score.ts` | Reveals and averages the scores once native speakers fill in the sheet. |
| `scripts/models.ts` | Lists the model ids your keys can use. |

## Run it

Needs Node 22.18 or newer (runs TypeScript directly, no build step).

```bash
npm install
npm test                 # number lock and CSV tests, no keys needed
npm run bakeoff:dry      # whole pipeline with a stand-in translator, no keys, no network
```

Then with keys:

```bash
cp .env.example .env     # fill in the keys you have; candidates without a key are skipped
npm run models           # check the Gemini and Sarvam model ids in .env exist
npm run bakeoff -- --limit 5          # a cheap first look
npm run bakeoff                       # all 60 lines, every candidate with a key
npm run bakeoff -- --only claude-haiku,sarvam-translate
npm run bakeoff -- --raw              # numbers left as words, compared after translation
```

For Claude you can run `ant auth login` instead of setting `ANTHROPIC_API_KEY`. For Gemini on Vertex, leave `GEMINI_API_KEY` empty, set `GOOGLE_CLOUD_PROJECT`, and be signed in with `gcloud`.

Each run writes `results/<time>/` (git-ignored):

- `summary.md`: per candidate, lines done, errors, numbers kept, p50 and p95 delay, lines over the 1.2 s budget.
- `results.jsonl`: every output, raw and with numbers restored.
- `blind-sheet.csv`: all outputs per line in shuffled order with codes only. Give this to native speakers to fill in "facts kept", "meaning 0-2" and "sounds natural 0-2".
- `key.json`: which code is which candidate. Don't open it before scoring.

```bash
npm run score -- results/<time>                       # after the sheet is filled in
npm run score -- results/<time> path/to/filled.csv    # if it was edited elsewhere
```

## Before the first real run

- **Sarvam:** set data retention to 0 days in the dashboard (the default keeps data indefinitely).
- **Gemini free tier:** Google may use the data. Only team members' lines go through it, never a real shopper's.
- **Delay:** numbers measured from a laptop include home Wi-Fi. SPEC asks for delay measured from Mumbai (asia-south1); run it once from a VM or Cloud Run job there for the final comparison.
- **Pass/fail (SPEC 7.4):** zero data retention in writing, India region or an accepted transfer basis, numbers 60/60, p95 ≤ 1.2 s. Score meaning and naturalness blind.

## Keys

Keys live only in `.env`, which git ignores. Never put a key in code, in the browser page, or in a commit.
