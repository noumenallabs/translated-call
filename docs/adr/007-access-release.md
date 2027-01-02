# ADR 007 · Fenced admission and independent releases

Accepted for the browser pilot. See the [operator contract](../../control/README.md) for exact requests and provisioning.

## Access and failure policy

Use Cloudflare Workers, Static Assets and D1 with separate staging and production databases. No VM or media proxy is required. The unlisted Store URL may be shared, so installation conveys no authorization. An operator uses Cloudflare Access with MFA and a verified application JWT, or the authenticated Wrangler recovery procedure. Allowlisted administrators can issue 24-hour random invitations and revoke a shop. D1 stores hashes of invitations and device credentials. Activation consumes an invitation in the same transaction that registers the device. A unique partial index allows one active device per shop. Device tokens are bearer credentials. Revocation, backups and account recovery remain operational responsibilities.

A lease carries a random ID, made once for each browser session and unrelated to anything of WhatsApp's. D1 admission is a conditional upsert on the shop row. A matching live retry returns the remaining TTL and generation, a different live owner is refused, and a new lease increments the generation. Renewal checks owner, generation, expiry and revocation. Release is idempotent and cannot clear a later generation. Retain the lease row across calls for fencing. If an activation response disappears, revoke the device and issue a new invite. If acquisition is uncertain, allow expiry. Never start provider work without confirmed admission.

The client renews every 30 seconds against a 90-second lease and measures expiry from when the request was sent, with a two-second margin. A renewal that fails for want of the network or the service is tried again every 5 seconds while the lease lasts. A refusal ends translation at once and says why. A lease that ran out, as after sleep, is taken again. Release is best effort. Revocation is visible at the next renewal. There is no instantaneous remote termination of an offline browser. Timers and clocks on a user-controlled client cannot provide a hard spending guarantee.

## Capacity and operations

For ten shops calling two hours daily the baseline is 2,400 renewal intervals per day plus starts, stops and onboarding. At ten shops continuously active it is 28,800 intervals per day. Short calls, retries, unrelated account use, indexed writes and abuse add traffic. The published [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) list 100,000 free Worker requests, 100,000 row writes and five million row reads per day, plus 5 GB D1 storage. These are account budgets. Check them again at rollout. No paid upgrade is automatic in this design. Exclude Store registration, domain and provider charges from infrastructure estimates.

Review aggregate Worker volume, errors, D1 rows and storage daily. Investigate at 50% of a daily allowance, pause expansion at 75%, and disable new work if exhaustion is imminent. Rate-limit public activation traffic at the edge when provisioning. Avoid request bodies and sensitive headers in logs. On deletion, revoke first, wait for expiry and remove shop records including historical invite hashes, device hashes and the lease. Never reuse deleted shop IDs.

## Release and rollback

Deploy staging on green main after provisioning. Production and Store preparation require separate protected GitHub environments and a green run for the exact commit. A human submits the reviewed ZIP through the Store dashboard. Keep at least three working Worker version identifiers with their configuration and matching extension hashes. Use additive migrations and maintain compatibility with the previous two client protocols when they exist. Only protocol 1 exists today. Raise the minimum only for a deliberate retirement or emergency.

On a privacy, spend or audio incident disable the Worker release flag and redeploy, check the release endpoint, confirm renewal refusal, and revoke affected devices. Rotate exposed Sarvam keys separately. Roll back the Worker to a recorded compatible version with the switch still disabled. D1 schema changes need a separate recovery plan. Chrome updates cannot downgrade a version number. Rebuild the previous reviewed source with a higher version and use the approval flow. Re-enable only after staging and a single-shop recovery test.
