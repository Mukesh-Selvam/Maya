# ORBIT implementation status

This is a repository-evidence snapshot, not a release claim. Statuses distinguish
implementation from verification:

- **Implemented** — present in the application or code, but not confirmed by
  the required manual UI check.
- **Verified** — covered by recorded automated test evidence; if it touches the
  live UI, the user has also confirmed the manual check.
- **Partial** — a tested or implemented subset exists, with stated gaps.
- **Planned** — accepted roadmap work not yet implemented.
- **Blocked** — cannot proceed pending a named decision or external condition.
- **Deprecated** — replaced by a newer decision or deliberately no longer used.

No live-UI manual check was confirmed for this status snapshot. Therefore no UI
feature is marked **Verified**. Current Step 3B backend validation: `npm test`
(37 files, 249 passed, 1 skipped), `npm run build` (including both TypeScript
typechecks and Electron build), and targeted ESLint on changed TypeScript files
all passed. `npm run dev` and manual live-UI checks were not run. Earlier
recorded build and local-model evaluation results are historical; see
[`eval-results.md`](./eval-results.md).

## Current foundations

| Area | Status | Evidence | Gaps / verification boundary |
| --- | --- | --- | --- |
| Main-process trust boundary, typed preload and sender validation | Verified | `src/main/index.ts`, `src/preload/index.ts`, `src/shared/`; `tests/trusted-sender.test.ts` | Does not prove every possible Electron/browser exploit is prevented. UI manual validation not confirmed. |
| Five-tier policy, action-hash-bound approvals and cancellation rules | Verified | `src/main/policy/`; `tests/policy.test.ts`, `tests/action-hash.test.ts`, `tests/brain.test.ts`, `tests/gateway-service-cancellation.test.ts` | Tier 3 remains click-approved, never voice-approved; not a claim that future actions are already registered. |
| SQLite store, task metadata, audit chain and backup/restore | Implemented | `src/main/store/database.ts`, `src/main/store/database-backup-service.ts`, Settings backup section; `tests/store.test.ts`, `tests/store/database-backup-service.test.ts`, `tests/chat-history-settings.test.tsx` | Backup UI tests pass. Backups exclude encrypted API key blobs; Windows ACL behavior is covered by an integration test but not manually confirmed. This is not a guarantee of physical secure erase. |
| Gateway backend: Gemini and OpenAI-compatible routes, request controls, consent and cancellation | Implemented | `src/main/gateway/`; `tests/gateway-adapters.test.ts`, `tests/gateway.test.ts`, `tests/openai-compatible-service.test.ts`, `tests/gateway-service-cancellation.test.ts` | Live provider configuration has not been manually confirmed. Provider free tiers and privacy practices cannot be guaranteed. |
| Conversation persistence, chat IPC and sender-bound cancellation | Verified | `src/main/conversation/chat-service.ts`, `src/main/gateway/request-registry.ts`, `src/main/store/database.ts`, `src/main/index.ts`; `tests/conversation-chat-service.test.ts`, `tests/gateway-request-registry.test.ts`, `tests/store.test.ts` | Backend tests pass; the full history-oriented renderer shell and its manual UI check are still pending. |
| Provider-neutral Brain, quarantine and voice-source trust boundary | Verified | `src/main/brain/`; `tests/brain.test.ts`, `tests/brain-injection.test.ts`, `tests/voice/voice-capture.test.ts` | Voice-originated cloud requests remain blocked; historical local-model routing results do not measure active providers. |
| Restricted Code Agent runner and output safety | Verified | `src/main/tools/code-agent/`, `src/native/launcher/`; `tests/code-agent/process-runner.test.ts`, `tests/code-agent/output-safety.test.ts`, `tests/code-agent/task-service.test.ts` | Verified only within the tested Windows configuration and threat model; no exclusive-folder or universal network-isolation guarantee. |
| Voice capture-helper protocol | Verified | `src/main/voice/`, `src/native/voice/`; `tests/voice/audio-protocol.test.ts`, `tests/voice/voice-capture.test.ts`, `tests/voice/model-manifest.test.ts` | Fake-helper/protocol evidence only; no live-microphone, STT, TTS, wake-word or meeting verification. |
| Existing Gateway, Brain, Memory, Tools, Timeline, Settings and Code Agent screens | Implemented | Renderer components under `src/renderer/src/components/`; component evidence includes `tests/gateway-default.test.tsx`, `tests/memory-voice.test.tsx`, `tests/code-agent/task-card.test.tsx` | Automated component evidence is not a user-confirmed live-UI check. |
| Full conversation-history chat shell | Planned | Conversation storage and chat APIs are available in `src/shared/conversation.ts`, `src/preload/index.ts` and `src/main/conversation/chat-service.ts` | The current Gateway page remains a provider test surface; history controls and full chat rendering are not implemented or manually verified. |
| Current Settings diagnostics controls | Implemented | `src/renderer/src/components/Settings.tsx`, `src/main/system/windows-system-adapter.ts`; `tests/system.test.ts` | Current probes are not the requested CPU/core/RAM/GPU/free-disk hardware profile. |
| Router quality and held-out evaluation | Partial | `src/main/brain/intent-router.ts`; `tests/routing-eval.test.ts`; historical metrics in `docs/eval-results.md` | Historical v3/v4 local-model routing accuracy/plan validity are too low to treat routing as reliable. Deterministic-first remains in effect; no live cloud evaluation runs in tests. |
| Product-wide task ledger | Planned | Code Agent task service and metadata history are partial prerequisites | Core target: unified real status, history and cancellation across task types. |
| Permission and approval management view | Planned | Policy manifests, approval coordinator and approval cards are partial prerequisites | Core target: inspect capabilities and pending approvals in one view. |
| Full read-only hardware diagnostics profile | Planned | Existing read-only diagnostics are limited to control availability | Core target: CPU, logical cores, RAM, GPU and free disk. |
| User-facing backup/export/restore | Implemented | `src/renderer/src/components/Settings.tsx`, `src/main/index.ts`, `src/preload/index.ts`, `src/shared/database-backups.ts`; `tests/chat-history-settings.test.tsx`, `tests/database-backups.test.ts`, `tests/store/database-backup-service.test.ts` | Automated tests and build pass. Windows confirmation dialogs, synced-folder detection and restart flow still need manual verification. Portable settings exclude API keys and machine-bound values. |
| Phase 10e exact-diff review/copy-out/revert | Planned | Restricted runner and approval primitives are implemented | Requires diff-hash-bound approval, safe copy-out exclusions, risk flags and tested revert. |
| OpenAI-compatible provider | Implemented | `src/main/gateway/adapters/openai-compatible.ts`; `tests/openai-compatible-service.test.ts`, `tests/openai-compatible-adapter.test.ts` | User-configurable endpoint/model; provider availability and terms remain outside ORBIT's guarantee. |
| Document context with citations | Planned | Local memory and permissioned file tools are partial prerequisites | Scheduled for v1.1; not a dependency blocker for Core. |
| Speech-to-text and text-to-speech | Planned | Capture and transcript boundary only | No speech model or speech synthesis workflow exists. |
| Wake word | Blocked | Candidate/licensing bakeoff documentation exists | Awaiting the user's bakeoff review and product-name decision. |
| Four-level permission model from PRODUCT-SPEC | Deprecated | Replaced by the five-tier implementation and decision record | Tier 3 remains explicit on-screen approval; Tier 4 remains blocked. |
| Python/FastAPI as trusted backend | Deprecated | Current decision retains the TypeScript Electron main process as trusted core | Python is permitted only as a sandboxed worker over narrow validated channels. |

## Continuation coverage

| Requirement | Status | Repository evidence / missing work |
| --- | --- | --- |
| 4.1 Task execution history, replay and recovery | Partial | Code Agent task state/cancellation and metadata history: `src/main/tools/code-agent/task-service.ts`, `src/main/store/database.ts`; `tests/code-agent/task-service.test.ts`, `tests/store.test.ts`. Detailed searchable task records, artifact references and safe resume/replay are absent. |
| 4.2 Model evaluation and intelligent routing | Partial | Deterministic-first router and held-out evaluation: `src/main/brain/intent-router.ts`, `docs/eval-results.md`; `tests/routing-eval.test.ts`, `tests/routing-eval-instrumentation.test.ts`. No general task-specific comparison, quality ratings or route rationale UI. |
| 4.3 Permission and approval center | Partial | Five-tier policy and approval cards: `src/main/policy/`, `tests/policy.test.ts`, `tests/action-hash.test.ts`, `tests/code-agent/approval-card.test.tsx`. The full scoped-grant and unified-center contract is incomplete. |
| 4.4 Diagnostics and recovery | Partial | Read-only control probes and Settings: `src/main/system/`, `tests/system.test.ts`. Full service health monitoring, safe recovery and redacted diagnostic bundles are absent. |
| 4.5 Decision journal and provenance | Planned | `docs/DECISIONS.md` is static engineering documentation; no runtime decision journal or provenance store exists. |
| 4.6 Update and release manager | Planned | `electron-updater` dependency only; no trusted-source update, integrity display, staged update or rollback workflow. |
| 4.7 Multimodal intelligence | Partial | Screenshot/file tool subsets: `tests/system.test.ts`, `tests/tools.test.ts`. General image, audio, video, PDF and office ingestion with source artifacts is absent. |
| 4.8 Proactive intelligence | Partial | User-created reminders: `src/main/tools/reminder-service.ts`, `src/main/jobs/`; `tests/tools.test.ts`, `tests/store.test.ts`. No opt-in project-signal monitoring, quiet hours or source controls. |
| 4.9 Personal knowledge model / digital twin | Partial | Local memory and embeddings: `src/main/brain/memory-service.ts`; `tests/brain.test.ts`, `tests/store.test.ts`. No connected, source-dated user-approved entity model. |
| 4.10 Development sandbox | Partial | Code Agent workspace and restricted launcher; `tests/code-agent/workspace-manager.test.ts`, `tests/code-agent/process-runner.test.ts`. Git worktree/branch and review/apply workflow remain incomplete. |
| 4.11 AI output verification | Partial | Schema validation and output-safety controls: `tests/brain-injection.test.ts`, `tests/code-agent/output-safety.test.ts`. No integrated verification report for code, research or numerical results. |
| 4.12 Universal command center and workspace awareness | Partial | Brain input and Code Agent workspace selection; `tests/brain.test.ts`, `tests/code-agent/workspace-manager.test.ts`. No configurable global shortcut or explicit active-app/selected-text context preview. |
| 4.13 Agent simulation and evaluation lab | Partial | Routing evaluation and fake CLI test fixtures exist; no mock-tool/sample-repository evaluation lab or versioned agent-quality suite. |
| 4.14 Memory lifecycle and consolidation | Partial | Memory search, promotion, deletion and voice provenance; `tests/brain.test.ts`, `tests/store.test.ts`, `tests/memory-voice.test.tsx`. Reviewable consolidation, export and full scope/retention controls are incomplete. |
| 4.15 Resource and cost manager | Partial | Gateway budgets/metering and process observations; `tests/gateway.test.ts`, `tests/system.test.ts`. Full hardware/model sizing and concurrency controls are absent. |
| 4.16 Visual automation builder | Planned | No visual workflow graph, dry-run, bounded-loop validator or execution-history view. |
| 4.17 Meeting intelligence | Planned | Capture helper only; no transcription, meeting summaries or follow-up drafts. |
| 4.18 Education, career, creator and business workspaces | Planned | No domain-specific workspaces or tests exist. |
| Capability registry contract (section 5) | Partial | `src/main/policy/tool-manifest.ts`, `tests/policy.test.ts`: sealed registration, unique IDs, names, descriptions, tiers and Zod schemas. Version, categories/tags, execution mode, health/availability and full timeout/cancel/audit/risk metadata are missing. |
| Milestones A–L | Partial | Exact scopes, status and evidence are mapped in [`SPEC-MAPPING.md`](./SPEC-MAPPING.md). Milestone A's repository audit is documented; B–K have partial implementations; L is Planned. |
