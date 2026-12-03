# ORBIT roadmap

The roadmap defines a practical v1.0 Core before expanding into the wider vision in [PRODUCT-SPEC.md](./PRODUCT-SPEC.md). It is a target, not a claim that these capabilities are already shipped. Preserve the existing five-tier policy, hash-bound single-use approvals, kill switch, audit log, content quarantine, AppContainer boundary and voice trust boundary; product breadth does not justify weakening them.

## v1.0 — Core

1. **Chat shell** — Conversation history and streaming in a desktop chat UI; safe text rendering, model selection limited to configured models, and stop-generation.
2. **Orbital status view** — Lightweight status visualization driven by actual backend events, with accessible text status, reduced-motion behavior and no simulated activity.
3. **Providers and gateway** — Ollama, Gemini and one OpenAI-compatible adapter behind the existing gateway; local Ollama is the fresh-install default. Cloud stays opt-in, with a visible per-request destination and content preview/approval where required.
4. **Brain and policy** — Deterministic-first routing, validated plans, the existing five-tier policy, single-use hash-bound approvals, quarantine, cancellation and kill-switch enforcement.
5. **Windows tools** — A small permissioned set of Windows tools, with explicit boundaries, validation, audit and undo where available.
6. **Code Agent (Phase 10e)** — Offline-only restricted execution; exact-diff approval bound to the diff hash; plain-text diff review; controlled copy-out excluding `.git`, hooks and config; explicit flags for package scripts, CI workflows, lockfiles and executables; and one-click revert. Validate with the fake CLI and preserve the non-exclusive-folder limitations documented in `docs/code-agent.md`.
7. **Voice** — Push-to-talk first. Show and confirm the transcript before Tier 1+ actions; keep voice-originated text untrusted and subject to the same router and policy. Wake word follows only after the bakeoff and user approval.
8. **Memory** — Approve, edit, inspect and delete memories; voice-memory consent remains off by default and voice-originated entries remain labelled.
9. **Permissions and activity** — Inspect permissions and approval requests; view a useful action/request timeline and cancellation state. Keep the kill switch visible and reachable.
10. **Backup and restore** — User-selectable backup contents, validated restore and recovery tests. Do not describe SQLite deletion or SSD file removal as guaranteed forensic erasure.
11. **Installer and release** — Reproducible Windows packaging, explicit resource exclusions for development/test fixtures and secrets, installation and upgrade checks, and honest signing/SmartScreen reporting.

## v1.1+

Deliver later features in the spec's own progression, without pulling them into v1.0 Core:

1. Developer Studio (spec section 9).
2. API Studio (section 19).
3. Multi-agent orchestration and collaboration (section 7).
4. Learning companion (section 11).
5. Career intelligence (section 12).
6. Research and web intelligence (section 16).
7. Data analytics (section 18).
8. Browser automation (section 23).
9. MCP integration (section 24).
10. External plugin ecosystem and developer SDK (section 24).
11. Personal knowledge graph (section 25).
12. Email integration (section 20).
13. Calendar integration (section 20).
14. Optional multi-device synchronization and shared workspaces (section 32).

Other product-spec capabilities not named in Core remain deferred until their dependencies, privacy boundaries, and release placement are reviewed. Deferred or unfinished UI must be labelled “Soon” or disabled; do not simulate integrations, model output or agent activity.

## Delivery gates

- Work one bounded phase at a time; inspect current behavior before changes.
- Preserve strict TypeScript and validate every IPC/tool boundary.
- Add focused tests for new behavior; run typecheck, relevant tests and build before claiming completion.
- No new dependency without reporting exact version, publish date, weekly downloads, maintainer and npm audit first.
- Do not commit unless explicitly authorized.
