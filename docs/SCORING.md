# Is it good enough to sell?

A version is measured on 300 lines: 150 a Telugu shop owner says, 150 a Hindi customer says (`scoring/lines.ts`). They hold prices, prices
with a pause in the middle, prices that can be heard in two ways, lines with a "no" in them, sizes and dates, and ordinary talk.

## The pass mark

| What | Has to be |
|---|---|
| Wrong prices or numbers spoken | 0 |
| Meaning reversed | 0 |
| Meaning kept | 95 in 100 |
| Clear lines held back or asked about | under 5 in 100 |
| Lines lost with nobody told | 0 |
| Delay from the end of the speech, without WhatsApp's own | half within 2.5 s, 95 in 100 within 4 s |

No client pays for a version that fails one of these on recordings of people.

## 1. A first look, with made-up voices

```bash
npm run measure                              # all 300, about 10 minutes and ₹105
npm run measure -- --limit 40                # some of every kind
npm run measure -- --only price,pause,no
```

Sarvam's own voices say the lines. They speak more clearly than people on a call, so this finds what is broken and proves nothing more.
It writes `results/measure/report.md`. The same run can be started on GitHub, under Actions, once the repository has the secret
`SARVAM_API_KEY`. GitHub's computers are far from India, so its delays come out longer than a shop's.

## 2. Recordings of people

1. A native speaker of each language reads the lines first and corrects what nobody would say. Claude wrote them.
2. `npm run measure -- --sheet` writes a reading sheet for each language.
3. Six people for each language, men and women, some over 50, in ordinary rooms and one with a television on. Not customers.
4. Each signs that the recordings are used to test this translator, are sent to Sarvam for that, and are deleted on request.
5. One recording for each line, named by its number and the person: `te001-asha.wav`. A phone's `.m4a` becomes one with
   `ffmpeg -i te001.m4a -ar 16000 -ac 1 te001-asha.wav`.
6. `npm run measure -- --recordings <folder>`

**The recordings stay on the computer that measures. This repository is public: never put them in it, in an issue or on GitHub Actions.**

## 3. The meaning, by two judges

`judge.csv` has every line and what the other side heard. Two people who speak both languages fill it in, each on their own copy, without
talking about it: does it mean the same, and does it say the opposite?

```bash
npm run measure -- --judged asha.csv --judged ravi.csv
```

A line counts as kept only when both say so, and as reversed when one does.
