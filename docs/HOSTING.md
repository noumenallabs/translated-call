# Hosted translator for several clients

The translator can run on a server instead of each owner's computer. `src/hosted/main.ts` is that server; `src/server.ts` still runs
on one computer as before. **Nothing is deployed yet.** Deploying, creating cloud accounts and publishing to the Chrome Web Store
need Hemanth's OK.

## How access works

- Each computer has its own access key. The first message on a connection carries it (`{type: 'auth', key, version}`), and nothing
  else is read before it passes. Refused: `{type: 'auth.refused', reason}` with `bad_key`, `access_ended`, `not_set_up`, `update` or `in_use`.
- One call per key. A newer connection replaces the older one.
- A revoked key or an ended client stops a running call within 10 seconds.
- Each client has their own shop words, records and, when `sarvamKeyEnv` is set, their own Sarvam key, so Sarvam bills them.
  If that variable is missing the call is refused; our key is never used in its place.
- Gemini runs on our key, so a client gets it only with `--gemini`.
- One connection can't send audio much faster than speech.

## Managing clients

```bash
npm run access -- add asha "Asha Sarees" --sarvam-env SARVAM_KEY_ASHA --ends 2027-03-31
npm run access -- key asha "shop laptop"      # shown once
npm run access -- revoke asha <key id>
npm run access -- end asha                    # all their computers
npm run access -- remove asha                 # deletes their record and usage lines
npm run access -- list
```

The file (`config/access.json`, not committed) holds names and hashes of keys, never a key.

## Running it

```bash
ACCESS_FILE=config/access.json npm run start:hosted   # plain HTTP: only behind a host that adds TLS
```

| Variable | |
|---|---|
| `ACCESS_FILE` | Required |
| `SARVAM_API_KEY`, `GEMINI_API_KEY` | Ours, for clients without their own Sarvam key, and for Gemini |
| `SARVAM_KEY_…` | One per client with their own key |
| `EXTENSION_ORIGINS` | Add the Chrome Web Store id once known |
| `MIN_EXTENSION_VERSION` | Older copies are told to update |

## The copy of the extension for clients

Add `"hosted_server": "wss://…/ws"` to `extension/manifest.json` in the copy you give out. That copy opens its setup screen when it is
installed (consent, then the access key) and never uses a translator on the client's computer. The toolbar button opens the screen
again, for a new key. The key is checked with the server and kept in `chrome.storage.local`, out of reach of WhatsApp's page.

## Cloud Run (proposed, not done)

`Dockerfile` builds the server. Region `asia-south1`, request timeout 3600 s, **exactly one instance at most** (one-call-per-key is
kept in memory), the access file mounted from Secret Manager, provider keys as secrets. A new client with their own Sarvam key needs
a new secret and a new revision.

The server reads the mounted copy, not the file on your computer. Mount the `latest` version, and after each `npm run access` change
publish the file (`gcloud secrets versions add <secret> --data-file=config/access.json`). A revoked key stops within 10 seconds of
that, not of the command.

## Usage, monitoring and data

- Call timings and per-request cost records (`requests.jsonl`) are written only by the server on the owner's computer. Hosted
  calls do not write them yet.
- The server writes one JSON line per event including `connection_closed` (connection duration in milliseconds), `usage` (client, key id, start, seconds), `call_problem`, `refused`, `call_too_fast`,
  `call_ended_by_server`. No words, audio, names of customers or keys.
- `npm run access -- usage` adds up `metrics/usage.jsonl`. On Cloud Run that file is lost on restart: add up the `usage` log lines instead.
- Alerts to create after deploying: an uptime check on `/`, and a log alert on `severity>=ERROR`.
- Deleting a client removes our records. Logs expire with the host's retention. Sarvam keeps what it is sent until the owner of that
  Sarvam workspace sets retention (Settings > Workspace > Data policy).

## Not done yet

The store listing, a limit on connections per address, an admin website, and a spoken notice to the
person called (removed on 24 December 2026; bringing it back is Hemanth's decision).


## Interpreting usage

New usage rows measure unpaused active call time in fractional seconds. Signing in, ringing before call.start, pauses and idle sockets do not accrue minutes. The CLI splits intervals at UTC month boundaries and rounds once per shop. Older records still reflect connection time. Neither measurement is a provider invoice.

The extension sends a random audioStreamId and increasing frame sequence across hosted reconnects. The gate remembers the latest stream per access key and discards repeated or stale sequences. Old clients without the ID keep their existing behaviour. Worker restarts start a new stream. Deduplication and provider cooldowns are process-local, so keep the single-instance deployment constraint.
