# ORBIT roadmap

This is a target sequence, not a claim that the listed features are complete.
Preserve the current TypeScript trusted core, five-tier policy, hash-bound
single-use approvals, kill switch, audit log, quarantine, AppContainer boundary
and voice trust boundary. Wider product scope never weakens these controls.

## v1.0 — Core

1. **Chat shell** — Desktop conversation-only chat with persisted history,
   streaming, safe plain-text rendering, configured-model selection and
   stop-generation. Chat cannot call tools; Brain remains reachable for plans
   and tasks. Inline plan, approval and task cards are later work.
2. **Orbital status view** — Lightweight status driven only by real backend
   events; accessible text status, reduced motion and no simulated activity.
3. **Providers and gateway** — Gemini and one configurable OpenAI-compatible
   provider behind the gateway. Both are active cloud routes with budgets,
   origin/model-scoped consent, and per-send interaction. Free-tier terms and
   availability are provider-controlled.
4. **Brain and policy** — Deterministic-first routing, validated plans, the
   existing five-tier policy, single-use hash-bound approvals, quarantine,
   cancellation and kill-switch enforcement.
5. **Windows tools** — A bounded permissioned set with validation, audit and
   undo where available.
6. **Task ledger** — A single view of real task status, metadata history and
   cancellation. Do not invent progress or report a task complete before the
   backend confirms it.
7. **Permissions and approvals** — Inspect granted capabilities and pending
   approval requests; show exact action details and preserve explicit Tier 3
   on-screen approval.
8. **Read-only diagnostics** — Show a hardware profile containing CPU,
   logical-core count, RAM, GPU and free disk, alongside control availability.
   Collection must not change system state or read clipboard contents.
9. **Code Agent (Phase 10e)** — Offline-only restricted execution; exact-diff
   approval bound to the diff hash; plain-text diff review; controlled
   copy-out excluding `.git`, hooks and config; flags for package scripts, CI
   workflows, lockfiles and executables; one-click revert. Validate with the
   fake CLI and retain the sandbox limitations documented in `docs/code-agent.md`.
10. **Voice** — Push-to-talk first. Show the heard transcript before Tier 1+
    actions and keep voice text untrusted under the same router and policy.
    Wake word follows only after bakeoff review and approval.
11. **Memory** — Approve, edit, inspect and delete memories; voice-memory
    consent remains off by default and voice entries stay labelled.
12. **Backup and export** — User-selectable backup/export, validation and
    recovery checks. Do not describe deletion or SSD writes as guaranteed
    forensic erasure.
13. **Installer and release** — Windows packaging, explicit exclusions for
    development fixtures and secrets, install/upgrade checks, and honest
    signing/SmartScreen reporting.

The requested Core diagnostics profile and backup/export are planned additions;
the existing Settings diagnostic checks are narrower. Task history currently
covers Code Agent tasks, not all app tasks. None of these target statements
implies that the UI has been manually verified.

## v1.1+ — Continuation features in dependency order

The sequence follows continuation milestones D–L. v1.0 provides the first task
ledger, permission/approval view, hardware-profile diagnostics and backup/export
scope named above; these later milestones complete or extend those foundations.

1. **D — Task/event system** — Extend task history with plan revisions, tool
   calls, approvals, artifacts, searchable filters and user retention controls
   (4.1). Add typed, versioned events, correlation IDs and safe resumability;
   never replay non-idempotent actions blindly.
2. **E — Permissions/registry** — Complete the registry contract (section 5),
   broader scopes, temporary grants/revocation and the user-facing decision
   journal/provenance model (4.3, 4.5). Maintain the five-tier policy.
3. **F — Model evaluation and retrieval** — Add repeatable task-specific
   evaluations for active online providers and transparent policy-aware
   routing (4.2), then document ingestion and context with citations (4.7).
   Source-specific approval remains required before external text is sent.
   Expand approved knowledge and memory lifecycle/provenance (4.9, 4.14).
4. **G — Agent orchestration** — Add bounded specialist collaboration,
   independent verification and a mock-tool evaluation lab with versioned
   suites (4.11, 4.13). Preserve budgets, policy checks, traceable actions and
   cancellation.
5. **H — Developer sandbox** — Extend the Code Agent with Git worktrees or
   equivalent isolated branches, restricted commands, test results and reviewed
   diffs (4.10). The planned Phase 10e exact-diff approval/copy-out/revert is a
   v1.0 Core deliverable; this milestone adds broader isolation and workflow
   integration.
6. **I — Voice/multimodal** — Add supported image, audio, video, PDF and office
   inputs, then consent-based meeting transcription and summaries (4.7, 4.17).
   Push-to-talk/STT/TTS, visible capture state and cancellation precede any
   wake-word rollout; wake word remains gated by bakeoff approval.
7. **J — Desktop automation** — Add configurable global command/context capture
   with a sharing preview (4.12), explicit-source opt-in proactive suggestions
   (4.8), and a dry-run visual workflow builder with bounded loops (4.16).
8. **K — Recovery/observability** — Expand the Core hardware profile into
   subsystem health and safe recovery, add resource/cost management (4.4,
   4.15), then trusted-source updates with backup/rollback (4.6). Core
   backup/export is not a substitute for verified restore.
9. **L — Ecosystem** — Add education, career, creator and business workspaces
   on shared capabilities (4.18); consider MCP, plugin SDK/marketplace and
   optional sync only after stable APIs, isolation and security review.

## Remaining Product-SPEC features

Keep the product specification's deferred feature order where it is not
superseded by the dependency sequence above: Developer Studio (section 9),
API Studio (19), multi-agent orchestration (7), learning (11), career (12),
research (16), analytics (18), browser automation (23), MCP/plugins (24),
knowledge graph (25), email/calendar (20), then optional sync (32). Map
overlapping features to the earlier v1.1+ dependency stages rather than
duplicating deliverables.

Unfinished UI must be labelled “Soon” or disabled. Do not simulate integrations,
model output or agent activity.

## Delivery gates

- Work one bounded phase at a time; inspect current behavior before changes.
- Preserve strict TypeScript and validate every IPC/tool boundary.
- Add focused tests for behavior introduced; run typecheck, relevant tests and
  build before claiming implementation completion.
- No new dependency without reporting exact version, publish date, weekly
  downloads, maintainer and npm audit first.
- Do not commit unless explicitly authorized.
