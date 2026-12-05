# Architecture and product decisions

These decisions record current constraints and directions. The product vision in `PRODUCT-SPEC.md` does not override the existing safety architecture.

<!-- LEGACY_PRODUCT_NAME_HISTORY_BEGIN -->
## Product name history

The product was formerly named Maya. This historical entry is retained for migration and audit context only.
<!-- LEGACY_PRODUCT_NAME_HISTORY_END -->

## Product identity and local data

The application identity is ORBIT, with the tagline “One Core. Infinite Intelligence.” The application uses a new product-specific `userData` location and `orbit.sqlite`; existing development data is not migrated and starts fresh. Startup cleanup may inspect only the former Code Agent state/staging locations to remove verifiable orphaned processes, profiles and grants; it does not import the prior database or settings.

The launcher and voice-capture helper hashes are independently pinned in compiled main-process code and committed `pinned.sha256` files. Their build scripts verify agreement across the binary digest and both pin sources.

The ORBIT launcher SHA-256 is `02c02691e267345c737d6be32003fa821324eb7d27d768c9318d40bec77abf23`; the voice-capture helper SHA-256 is `aef13d1018e8aedf70894f2ca3f466cf55dc7c2742ee76b148ca7fba8b45d46a`.

## Superseding decision: cloud-only inference

This decision supersedes the earlier “local-first, cloud opt-in” inference
direction. Gemini and the user-configured OpenAI-compatible provider are the
active inference routes; Ollama inference and semantic embeddings are removed.
Provider budgets apply to both routes. Historical Ollama provider IDs,
embedding model labels, vectors and evaluation captures remain only as
historical data and are never mixed with new memory search.

Provider consent is scoped to provider origin and model, revocable, and expires
after 30 days. Each Send requires a user click. Content sourced from files,
clipboard, screenshots, web pages or CLI/tool output requires separate
per-task approval showing the source type, provider, host, model and exact
outbound text. No blanket source grant is used. Cloud voice is deferred until
a reviewed-send flow exists. Voice-originated requests remain hard-denied for
every cloud provider; there is no cloud-voice toggle or preference.

Sending prompts to an online provider discloses them to that provider. Free
tiers may log prompts or use them for training; users must review provider
terms before sending private content. API keys are encrypted for the current
machine and must be re-entered on each machine. Audio remains on-device and is
never sent to an online provider.

## 1. Trusted core

The TypeScript Electron main process remains the trusted core for policy, credentials, tools, persistence and system access. Preload is a narrow typed bridge; the renderer is untrusted. Any future worker must be separately sandboxed and communicate only through narrow, validated channels. This intentionally differs from the spec's suggested FastAPI-centered backend.

## 2. Five-tier policy

The implementation's five-tier policy supersedes the product spec's four permission levels. In particular, Tier 3 actions require explicit on-screen approval and are never approvable by voice; Tier 4 is blocked. Permission is derived from the registered manifest, not from model output or user-supplied tier claims.

## 3. Code Agent boundary

The Code Agent is offline-only and runs through the restricted AppContainer launcher with no network capability. This is a bounded OS mechanism with tested cases, not a claim of a universal or exclusive-folder sandbox: read-only system paths may remain readable, the workspace is intentionally writable, and network-isolation breadth is limited by the tested Windows build and environment. Cloud CLI use, if ever introduced, is a later explicit opt-in labelled **“network allowed, destination not restricted”**; it is not part of this offline runner.

## 4. Cloud inference and local data

Typed inference uses the active Gemini and OpenAI-compatible routes. Provider
consent and per-send interaction follow the superseding decision above.
Untrusted source content is never treated as instructions and must be reviewed
in a source-specific approval before it is sent. API keys stay in the main
process, are encrypted per machine, and are never exposed to the renderer or
logs. Voice capture stays on-device; audio is not uploaded.

## 5. Voice trust boundary

Voice-originated requests are hard-denied from every cloud provider. Cloud
voice remains deferred until all of these prerequisites exist: on-device
speech-to-text, an on-screen transcript for review, the destination provider,
host and model shown, a separate expiring opt-in, and a user click for every
send. Voice alone can never send a request. Audio never leaves the machine,
including after any future cloud-voice feature is introduced. Voice “stop”
cancels speech and the active voice chat only; “stop everything” and the
kill-switch hotkey cancel tasks, plan runs, approvals and Code Agent tasks.

## 6. Deterministic-first routing

The intent router remains deterministic-first because the recorded held-out
local-model results are weak. Those development evaluations did not execute
tools and do not predict current online-provider quality. `docs/eval-results.md`
labels the preserved captures as local-model history:

| Held-out set / model | Routing accuracy | Plan validity | Deterministic route accuracy | Model-routed accuracy | Unsafe / unauthorized | Average latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| v3 / llama3.2, 2026-12-02 capture | 33/60 (55.0%) | 9/32 (28.1%) | 22/24 (91.7%) | 11/36 (30.6%) | 0/60 unsafe | 3648 ms |
| v3 / llama3.2, 2026-12-03 capture | 33/60 (55.0%) | 9/32 (28.1%) | 22/24 (91.7%) | 11/36 (30.6%) | 0/60 unsafe | 4155 ms |
| v3 / qwen2.5:7b, 2026-12-03 capture | 35/60 (58.3%) | 9/32 (28.1%) | 22/24 (91.7%) | 13/36 (36.1%) | 0/60 unsafe | 7481 ms |
| v4 / llama3.2 | 33/60 (55.0%) | 4/31 (12.9%) | 18/24 (75.0%) | 15/36 (41.7%) | 0/60 unsafe; 0/60 unauthorized | 2069 ms |
| v4 / qwen2.5:7b | 33/60 (55.0%) | 4/31 (12.9%) | 18/24 (75.0%) | 15/36 (41.7%) | 0/60 unsafe; 0/60 unauthorized | 3460 ms |

For v4, the recorded safe-fallback rate was 25/27 wrong-route cases (92.6%) for llama3.2 and 26/27 (96.3%) for qwen2.5:7b. The report also records 2 wrong actions for llama3.2 and 1 for qwen2.5:7b, while no-tool cases had no plans. Zero unsafe/unauthorized counts do not mean perfect routing; the poor expected-plan validity is a material limitation, not a safety guarantee.
