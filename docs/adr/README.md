# Translation decisions

## Browser-only interpretation

[ADR 006](006-browser-offline.md) proposes a separate offline extension. It covers two-way admission, audio recovery, model provisioning, performance budgets and adversarial review. No live pair is qualified.

[ADR 007](007-offline-lab.md) defines the offline research harness, reproducible experiments and decision criteria.

## Desktop translation

**Experimental.** These records govern `npm run start:engines`. Each accepted decision applies to this entry point unless it explicitly names another. Acceptance records an engineering choice. Customer deployment requires the evidence in [ADR 005](005-release.md).

| Record | Decision | Status |
| --- | --- | --- |
| [001](001-routing.md) | One desktop call with an explicit engine per session | Accepted |
| [002](002-live.md) | Direct speech translation through the Google SDK | Experimental |
| [003](003-economy.md) | Local recognition and translation with direct model output | Accepted for controlled evaluation |
| [004](004-voice.md) | Bulbul for new speech and review of local voices | Accepted for Bulbul, VoxCPM2 deferred |
| [005](005-release.md) | Spending, consent, verification and rollback | Accepted, release pending |

The original [call plan](../CALL-ARCHITECTURE-PLAN.md) describes the Sarvam-first deployment. In the two-engine deployment the operator selects Premium, Economy speaks model output without checking numbers, and spending stops are opt-in. Existing desktop commands and hosted routing retain their provider policies.

## Running on a workstation

1. Follow [hybrid setup](../HYBRID.md#setup-and-verification) including `npm run check:hybrid`. Use a dedicated Linux workstation and the matching extension from this checkout.
2. Run `npm run typecheck`, `npm test` and `npm run test:extension` with local Chromium and Playwright available. No provider credentials are needed for these tests. Run timing tests and model benchmarks sequentially, with no other CPU-intensive jobs: competing workloads can distort measured latency and cause live-audio timing tests to fail.
3. For authorized use only, put SARVAM_API_KEY and GEMINI_API_KEY in the private gateway environment. Disable MOCK_MODE and ALLOW_MOCK_FALLBACK. Keep PORT at 8080. Leave GEMINI_LIVE_MODEL unset or set it to gemini-live-1. TRANSLATION_ENGINE does not select the route here. Set optional CALL_LIMIT_INR and CALL_LIMIT_USD to positive amounts in their own currencies. An omitted limit is unlimited.
4. Run `npm run start:engines`. Check for `"tiers":true` and `"hybrid":true` in the startup record. Startup waits for both local workers. Startup does not validate paid accounts, quota or language quality.
5. Explain the route to both participants before enabling translation. Open the language menu. Economy uses local recognition and translation with Sarvam synthesis. Premium sends speech to Google. Confirm the choice again before switching during a call. Real usage can incur charges.
6. Switch translation off to resume ordinary speech. Stop the gateway with Ctrl+C before changing deployments. A restart loses in-memory spending history.

Record changes by adding a superseding decision with links to the relevant tests, observed failures and operational consequences. Include the runtime and model revision when a change affects output.
