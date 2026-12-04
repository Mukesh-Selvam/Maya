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

For the local routing evaluation:

```powershell
ollama pull llama3.2
npm run eval:routing
```

This evaluation uses the explicitly enabled `ORBIT_ROUTING_EVAL` path and local
Ollama. It is not a CI test against a live provider. Results and known weak
held-out metrics are recorded in [`eval-results.md`](./eval-results.md).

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

## Manual checks

These are checks for a user/developer to perform with `npm run dev`. No live UI,
microphone or real CLI manual check is claimed as confirmed by this document.

1. **Tray and startup:** launch ORBIT, close the window and confirm it remains
   in the tray; choose Quit and confirm full shutdown; launch twice and confirm
   the second launch focuses the existing instance. Test Windows startup only
   after explicitly enabling the setting.
2. **Gateway:** confirm Ollama is the default provider on a fresh profile;
   stream a local request and inspect the request log. If testing Gemini, use a
   disposable key, check masked display, request approval/destination, then
   revoke it and separately invalidate it at the provider.
   The current Gateway page is still a provider test surface; a complete
   conversation-history shell has not been manually verified.
3. **Brain and memory:** with Ollama models available, test a plain question,
   a safe permissioned action, cancellation, and memory review/promotion/delete.
   Remove a required local model and check for an explicit failure, not a
   success-shaped fallback.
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
