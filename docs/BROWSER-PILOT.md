# Call translation · Browser pilot

Use the browser edition for invited shops on trusted, owner-only Chrome profiles. The [architecture](adr/006-browser-pilot.md), [access policy](adr/007-access-release.md) and [Cloudflare runbook](../control/README.md) describe its limits. This release has no production endpoint or credentials baked into source.

## Shop instructions

1. Obtain the unlisted Store link and a private one-time invitation from the operator. Install on Chrome 120 or newer, pin the extension and reload WhatsApp Web. Disable other translator extensions on this profile. Only one device can be active per shop.
2. Open the toolbar action. Activate within 24 hours, then save your own Sarvam subscription key. It stays in this profile until removed. Save does not spend money or validate provider access. Use the Sarvam dashboard to top up and review actual usage.
3. Connect a headset. Start an ordinary WhatsApp Web voice call and confirm both people can hear. Explain that both voices and text go to Sarvam. If everyone agrees, choose both languages in the toolbar action, confirm permission and click **Start translation**. Speak in short turns. No greeting plays. The badge shows **ON** during translation.
4. Open the action to see the session estimate or stop. Muting stops translation. Unmute and choose Start again after confirming consent. A new call always starts with translation off. An exclamation mark indicates an interruption. Check the action for details. Ordinary speech can resume on a failure.
5. If you cannot hear either side, stop, check devices, then end the call and reload if necessary. After a crash or busy lease wait up to 90 seconds. If an invite is lost or rejected, ask the operator for replacement access. Share only the displayed error and extension version.
6. Under **Shop and Sarvam key**, replace or forget the key. Deactivate before changing machines. For a lost machine ask the operator to revoke the shop immediately and rotate the key directly at Sarvam. Removing the extension alone does not perform either operation.

## Build and verify

Use Node 24, npm, Info-ZIP and Chromium. Run browser suites separately on an otherwise idle machine. These checks use no provider credentials.

```sh
npm ci
npx playwright install --with-deps chromium
npm run typecheck
npm test
npm run test:extension
SHOTS=dist/screenshots npm run check:pilot
npm audit
```

The pilot check builds the development extension, checks its JavaScript, runs local SQLite, mocked provider and Chromium integration tests, and simulates 25 engines for two hours. The lease test covers 25 shops for 24 simulated hours. The production build test uses a temporary directory and reserved example hostname. For a two-hour wall-clock resource check run `node pilot/engine/soak.mjs --realtime` on a local machine. This exercises fake traffic, including silence and reconnects, with no provider bill. A real call is a separate gate.

```sh
npm run package:pilot
CONTROL_ORIGIN=https://staging.example.org npm run package:pilot -- staging
CONTROL_ORIGIN=https://calls.example.org npm run package:pilot -- production
```

Replace the examples with the actual control origins. Load the corresponding unpacked directory under `dist/` only for development or authorized review. The default development origin is local Wrangler on port 8787. Every build, including development, connects to real Sarvam when activated outside the test harness. Distribute only the reviewed production ZIP produced by the protected workflow. It contains neither the desktop gateway nor a provider fallback.

## Store submission

- Choose **Unlisted**. An unlisted URL controls discovery only. The Worker enforces activation. Use a verified publisher account and confirm any registration fees before enrollment.
- Suggested listing title is **Call translation**. Short description is “Translate WhatsApp Web voice calls with your own Sarvam account. Shop invitation required.”
- Suggested listing copy is “Choose the languages for your call and turn on speech translation after everyone agrees. Audio and text go directly to Sarvam. Your shop supplies its own account and pays Sarvam for usage. Requires WhatsApp Web, a private browser profile and an invitation. Accuracy varies. Always confirm important details.”
- Use the 128 px icon in the package and inspect the 1280 × 800 activation and consent screenshots in the pilot CI artifacts. Use the production control origin's `/privacy` page for disclosures and help. Provide the publisher's monitored support contact, accurate data declarations and a controlled reviewer onboarding route before submission. Never publish a subscription key or live invite in the listing.
- Justify the WhatsApp script for call detection, microphone routing and playback, Sarvam host access for speech and translation, and control origin access for activation and leases. Declare authentication data, communications and audio processing. Review provider retention, WhatsApp terms, Chrome Web Store rules and local consent requirements before enabling shops.
- Increment the manifest version in the package generator for each upload. Compare the production and Store artifact hashes and commit, approve the environment, then use the Chrome Web Store dashboard for review and publication. No unattended Store publishing.

## Release gates

Follow the Cloudflare runbook. Set up independent environments, approval rules and Access MFA. Start disabled. Verify staging health, privacy route, release flags, revocation and rollback before enabling production. Do not connect a real provider without a separate approved budget. Verify the WebSocket subprotocol, HTTPS responses, selected voices, speech latency, estimated versus billed usage and real WhatsApp microphone handback. Require bilingual review for both directions of every offered pair, including noisy rooms, overlap, regional accents, code switching, proper names and critical details. Restrict the catalog before publication if any pair is unverified. Offline fixtures establish no accuracy guarantee.

Begin with one approved shop. Observe a full busy shift, compare costs with the provider dashboard and rehearse revocation. Advance to three and then ten shops only after a clean shift at each stage with no unexplained spend, access violation, stuck microphone, stale speech or material translation error. On an incident freeze invitations, disable translation, restore ordinary calls and follow ADR 007.
