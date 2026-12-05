# ORBIT testing and manual checks

Commands below run from the project root in PowerShell. Validation results
listed here are the latest recorded repository evidence; see the implementation
status and task report for the current run.

## Automated commands

```powershell
npm install
npm run typecheck
npm test
npm run build
npm run build:unpack
```

`npm run build` rebuilds the native launcher and voice helper, typechecks both
TypeScript targets and builds Electron. `npm run build:unpack` additionally
creates an unpacked Windows package.

For the provider-neutral routing harness (the mocked model runs by default and
does not make network requests):

```powershell
npm run test:routing-fixtures
```

To run a live evaluation, opt in explicitly by setting
`ORBIT_ROUTING_EVAL=1`, `ORBIT_ROUTING_EVAL_PROVIDER` (`gemini` or
`openai-compatible`), `ORBIT_ROUTING_EVAL_API_KEY`,
`ORBIT_ROUTING_EVAL_MODEL_ID`, and `ORBIT_ROUTING_EVAL_MAX_COST_NANO_USD`.
The compatible route additionally requires
`ORBIT_ROUTING_EVAL_ENDPOINT_URL`; private LAN endpoints require
`ORBIT_ROUTING_EVAL_PRIVATE_ADDRESS_CONFIRMATION`. Provide both
`ORBIT_ROUTING_EVAL_INPUT_PRICE_NANO_USD_PER_MILLION` and
`ORBIT_ROUTING_EVAL_OUTPUT_PRICE_NANO_USD_PER_MILLION`, or explicitly select
`ORBIT_ROUTING_EVAL_FREE_NOT_BILLED=1`. For Gemini, the model ID must match
the adapter's configured model.

Then run:

```powershell
npm run eval:routing
```

The test prints provider, host, model, fixture count and the local estimate cap
before making provider requests. It sends frozen fixture prompts, including
injection text, to that provider. Review the provider's terms first; free tiers
may log or train on prompts. The cap conservatively reserves input tokens using
the outbound UTF-8 byte length and the provider's maximum output-token limit,
then reconciles successful calls to provider-reported usage using the entered
prices.
It is a local estimate, not a guarantee of the provider's final bill. No test
or tool handlers execute system actions. The live result, per-case captures and
stage traces are written to ignored `eval-results/`; review before sharing,
because it includes fixture text and provider output. API keys are never
written to the result file.

Historical v1-v4 model results are labelled local-model history in
[`eval-results.md`](./eval-results.md); those records do not represent cloud
provider results.

For isolated coverage, use the relevant selectors:

```powershell
npx vitest run tests/policy.test.ts tests/action-hash.test.ts tests/trusted-sender.test.ts
npx vitest run tests/gateway.test.ts tests/gateway-adapters.test.ts tests/gateway-service-cancellation.test.ts
npx vitest run tests/brain.test.ts tests/brain-injection.test.ts tests/store.test.ts
npx vitest run tests/conversation-chat-service.test.ts tests/gateway-request-registry.test.ts tests/store.test.ts
npx vitest run tests/code-agent
npx vitest run tests/voice
npx vitest run tests/system.test.ts tests/tools.test.ts
```

The Step 3B backend change was validated with `npm test` (37 files, 249 passed,
1 skipped), `npm run build` (including both TypeScript typechecks and Electron
build), and targeted ESLint on changed TypeScript files. `npm run dev` and
manual live-UI checks were not run. The previously recorded baseline was
`npm run typecheck`, `npm test` (30 files, 198 passed, 1 skipped),
`npm run build`, `npm run build:unpack`, plus `npm run eval:routing`; these
historical results are not a substitute for validation of later code changes.
Earlier validation of the live evaluator was against the removed Ollama
adapter; current live runs use the provider-neutral structured-model interface
and require the explicit environment opt-in above. The default routing test
uses a mocked provider-neutral model.

## Manual checks

These are checks for a user/developer to perform with `npm run dev`. No live UI,
microphone or real CLI manual check is claimed as confirmed by this document.

1. **Tray and startup:** launch ORBIT, close the window and confirm it remains
   in the tray; choose Quit and confirm full shutdown; launch twice and confirm
   the second launch focuses the existing instance. Test Windows startup only
   after explicitly enabling the setting.
2. **Gateway:** configure Gemini or an OpenAI-compatible endpoint, enter a
   disposable key, grant consent for its origin/model, and inspect masked
   display and budgets. Send only non-private test text and review the exact
   provider/host/model/text approval. Free tiers may log or train on prompts.
3. **Brain and memory:** with an active provider configured, test a plain question,
   a safe permissioned action, cancellation, and memory review/promotion/delete.
   Verify memory search remains keyword-only and no provider is contacted for
   memory embedding.
4. **Windows tools and audit:** exercise only allowlisted apps and reversible
   controls; inspect Tier 2/3 approval cards, undo where supported, and verify
   the audit chain. Do not use unsaved-work or destructive real-world targets.
5. **Code Agent:** use the development-only fake CLI. Confirm Tier 3 approval
   details, sanitizer/plain-text rendering, truncation notice, cancel and Kill
   All behavior, and metadata-only history by default. Do not substitute a
   real CLI for hostile-output fixtures.
6. **Voice helper:** use the fake helper and recorded protocol tests in
   automation. Do not enable a real microphone unless intentionally performing
   a privacy review; verify the visible state and hard mute stop capture.
7. **Diagnostics:** run the existing read-only Settings checks and confirm
   they do not change settings, launch apps or return clipboard contents. The
   future hardware-profile items are not implemented yet.
8. **Packaging:** inspect the unpacked resources and verify only intended
   native helpers are shipped. Signing, SmartScreen reputation, installation
   upgrade and rollback behavior need separate release checks.
9. **Accessibility:** keyboard-navigate each implemented screen, verify focus
   visibility and accessible labels, check contrast, and test reduced-motion
   preferences. A user-confirmed result is required before a live-UI item can
   be marked Verified.

## Evidence boundaries

- CI uses tests and fake helpers; it does not open a real microphone.
- Fake CLI fixtures cover injection/control sequences and flood conditions;
  they do not certify every external CLI.
- AppContainer tests cover a finite set on Windows build `10.0.26300.9974`;
  see [`code-agent.md`](./code-agent.md).
- Automated component tests do not count as user-confirmed live UI checks.
- Tests cannot guarantee hardware mute, universal network isolation, acoustic
  attack resistance, or SSD forensic erasure.
- The continuation quality gates also call for integration/E2E coverage,
  backend-restart and interrupted-task recovery, backup restoration,
  performance measurements and accessibility checks. Do not mark those
  acceptance gates passed without recorded evidence.
