# Product specification conflicts and platform limits

This document records material differences between [PRODUCT-SPEC.md](./PRODUCT-SPEC.md) and the implementation, plus platform properties that cannot be promised. Feature-by-feature current status and test evidence are in [SPEC-MAPPING.md](./SPEC-MAPPING.md). Existing safety behavior wins any conflict with the aspirational spec.

## Spec versus implementation

| Area | Product-spec expectation | Current implementation / resolution |
| --- | --- | --- |
| Product palette (sections 1–3, 39) | Warm-light default palette. | The application identity is now ORBIT, but the current UI remains dark (`src/renderer/src/assets/main.css`). The palette redesign remains future UI work. |
| Permission model (section 27) | Four permission levels. | The implementation uses five tiers. This is intentional and wins: Tier 3 always needs explicit on-screen approval; Tier 4 is blocked. Never translate the spec's four levels into weaker runtime policy. |
| Backend and trust boundary (sections 33–34) | Python/FastAPI backend, Pydantic and a broader multi-package architecture are recommended. | The trusted core is TypeScript in Electron's main process. Python may be used only as a sandboxed worker over narrow validated channels. Do not move keys, policy or unrestricted tool access into the renderer or a worker. |
| Application experience (sections 3–5, 29) | Warm-light full application, orbital interface, complete conversational UI, history and universal command palette. | The current app has a small navigation shell and functional Brain, Memory, Gateway, Tools, Timeline, Settings and Code Agent screens. It does not yet have the specified chat-history experience, orbital UI or command palette. These are roadmap work, not simulated capabilities. |
| Providers and routing (section 6) | Multiple cloud providers, local AI and an intelligent router with broad model management. | Gemini and the user-configured OpenAI-compatible provider are the active inference routes. Ollama inference is removed; historical IDs and evaluation artifacts remain for recordkeeping only. Routing remains deterministic-first because historical local-model v3/v4 results were weak. See `docs/eval-results.md` and `docs/DECISIONS.md`. |
| Agents and integrations (sections 7–9) | A master orchestrator, specialized agents, collaboration and broad CLI support; a full Developer Studio. | Brain planning is constrained and manifest-validated; general multi-agent collaboration and Developer Studio are not implemented. Code Agent support is adapter-specific and offline-only. No UI or docs should imply unsupported CLI features. |
| Project, learning, career and research breadth (sections 10–12, 16–18) | Project intelligence, tutoring, career tools, web research, document intelligence and analytics. | These are not available as complete features and are deferred from Core. Existing local memory and approved file reads do not constitute document ingestion, research or dataset analysis. |
| Voice (section 13) | Natural speech input/output, VAD, optional wake word, multiple voices and interruption. | The current voice work establishes a restricted capture helper, mute and trust boundaries; speech-to-text, speech synthesis, push-to-talk and wake word remain unfinished. No live-microphone behavior is claimed by this documentation. |
| Memory and knowledge (sections 14, 25) | Broad document/project knowledge, RAG and an editable knowledge graph. | Memory search is keyword-only; semantic embeddings are disabled. Historical vectors and their model labels are retained without mixing. Document ingestion, citations and a knowledge graph are not implemented. Retrieved content remains untrusted data and cannot become instructions. |
| Windows tools (section 15) | Broad file, screen, clipboard and cross-application intelligence. | Only specific manifest-defined tools are implemented. The spec does not authorize broader permissions or unrestricted administrator access. Higher-risk actions continue through the existing policy and approval path. |
| Productivity and automation (sections 20–22) | Email, calendar, user-authored workflows, background recovery and broad scheduling. | Local reminders, a job queue and tray/background behavior exist; email, calendar and a general workflow builder do not. No email/calendar integration or autonomous workflow is implied. |
| Plugins and browser (sections 23–24) | Browser automation, MCP, installable plugins and a developer SDK. | The internal tool-manifest/runtime mechanism is not an external plugin ecosystem. Browser automation, MCP and plugin installation are deferred. |
| Security center and registry (sections 27–28) | Broad centralized security controls, per-agent permissions, local-network protection and dynamic capability discovery. | The five-tier policy, strict manifests, audit, approvals, kill switch, quarantine, key vault and restricted runner cover defined paths only. They are not a claim that every future capability is already registered or every network path is controlled. |
| Observability and backup (sections 30–31) | Full analytics, exports, user-selectable backup/restore and recovery. | Gateway usage/request data and a Timeline are partial observability. A user-facing backup/restore feature is not implemented. Database deletion behavior must not be described as guaranteed physical erasure. |
| Multi-device and release (sections 32, 37) | Optional sync and a complete v1.0 installable, recoverable product. | Multi-device sync is out of v1.0. The current development state has not met all release acceptance criteria; packaging, installer/signing and release readiness require separate verification. |

## Continuation-spec conflicts and gaps

The complete 340-line supplement is maintained in
[`CONTINUATION-SPEC.md`](./CONTINUATION-SPEC.md). The rows below compare its
requirements with the implementation, rather than treating roadmap items as
shipped features.

| Area | Continuation requirement | Current implementation / resolution |
| --- | --- | --- |
| Event-driven architecture (section 3) | Shared typed, versioned events with IDs, timestamps, source and correlation/trace IDs across services and UI. | The app has typed, channel-specific IPC/progress events, but no common versioned event envelope or app-wide event bus. |
| Task history/replay (4.1) | Durable lifecycle states, detailed task artifacts, searchable history, safe resume/replay and retention controls. | Code Agent history records limited task metadata and cancellation; no product-wide detailed ledger, task replay or artifact history. Non-idempotent replay safeguards are not implemented because replay is not implemented. |
| Model evaluation/routing (4.2) | Repeatable task-specific comparisons and routing by capability, privacy, availability, latency, budget and preference, with explanation/override. | Preserved routing evaluations are historical local-model development sets; they do not measure active online providers. There is no general model-evaluation workbench or route rationale UI. |
| Permission center (4.3 / section 5) | Fine-grained scopes, per-agent/project/session permissions, expiring grants, immediate revocation and exact action previews. | Five-tier actions and approvals cover defined tools, but scope dimensions and a centralized permission center are incomplete. Tier 3 continues to require explicit on-screen approval. |
| Diagnostics/recovery (4.4) | Monitor app/backend/database/workers/providers, detect failures, provide safe recovery and redact diagnostic exports. | Current diagnostics only probe audio, brightness, clipboard-history and app-control availability; no comprehensive health monitor, recovery flow or diagnostic bundle. |
| Decision provenance (4.5) | User-editable decision records, alternatives, assumptions and linked evidence with fact/decision/hypothesis/AI-suggestion distinctions. | `DECISIONS.md` is developer documentation; no runtime decision journal or provenance model exists. |
| Update/release manager (4.6) | Trusted release checks, integrity status, pre-update backup, staged update and recovery path. | The package dependency alone does not implement a trusted update workflow or rollback. |
| Multimodal/proactive intelligence (4.7–4.8) | Validated images, audio, video, PDF and office inputs; source links; explicit cloud disclosure; opt-in monitoring controls without hidden capture. | Screenshot/file operations and reminders are limited subsets. General ingestion, source artifacts, project-signal monitoring, quiet hours and per-source controls are absent. |
| Personal knowledge and memory (4.9, 4.14) | User-approved connected entities with provenance, correction/deletion, reviewable consolidation and lifecycle scopes. | Local keyword memories can be reviewed, promoted and deleted, but there is no connected personal knowledge model or full edit/export/retention/consolidation contract. Historical vectors are not used in search. |
| Developer sandbox/output verification (4.10–4.11) | Isolated branch/worktree, restricted commands, diffs/test results before application, and explicit verification reports. | Code Agent has copied workspaces, a restricted launcher and output safety; Git worktree integration, full test-review/apply workflow and general verifier are absent. Phase 10e remains planned. |
| Command center/evaluation lab (4.12–4.13) | Configurable global shortcut, explicit active-app context preview, and mock-tool/versioned agent evaluations. | Brain input, workspace selection, routing fixtures and a fake CLI exist; no global command center, context-capture preview or user-facing evaluation lab. |
| Resource and visual automation (4.15–4.16) | Device metrics/model sizing and concurrency limits; validated workflow builder with dry run, bounded loops, history and stop. | Gateway cost/budget data and limited process observations exist. There is no full hardware profile, model sizing, resource scheduler or visual workflow editor. |
| Meeting/domain workspaces (4.17–4.18) | Consent-based meeting transcription/review and education, career, creator and business workflows. | Capture helper is not transcription or meeting intelligence; the named domain workspaces are absent. |
| Free-first/local-first (sections 1, 7) | Useful no-paid-key operation, measured hardware before model recommendations, and visible cloud cost/consent. | Inference is cloud-only through Gemini and the OpenAI-compatible provider. Free tiers may change, log prompts or use prompts for training; ORBIT cannot guarantee free access or provider privacy practices. Provider consent is scoped to origin/model, expires after 30 days, and is revocable. |
| Core backup/export and diagnostics | User-controlled backup/export and a read-only hardware profile. | Portable settings export/import exists and excludes keys and machine-specific microphone selection. Full backup/restore and CPU/core/RAM/GPU/free-disk diagnostics remain planned. |
| Voice implementation | Optional capture with visible consent, meeting review and speech features. | Capture and transcript trust boundaries exist; STT/TTS, meeting intelligence and wake word remain unfinished. Wake-word selection awaits the user's bakeoff review. |

## Online provider and local-audio boundary

Prompt text sent to Gemini or a configured compatible provider leaves the
device. Free tiers may log or train on prompts; review the provider's terms
before sending private information. API keys are encrypted per machine and
must be re-entered on each machine. Voice capture/audio remains on-device and
is never sent to providers. Cloud voice is deferred until a reviewed-send
flow exists; voice-originated requests stay hard-denied.

## Windows guarantees and non-guarantees

The status is considered offline when there is no network or no configured
provider is known reachable. Provider-specific health remains available in
Gateway details; no cloud health probe runs automatically at startup.

The restricted launcher and Code Agent integration evidence is documented in `docs/code-agent.md`. That evidence was collected on **Windows 11 Home Single Language 26H2 x64, build `10.0.26300.9974`**. Do not generalize a test on that build into a guarantee for every Windows build, device or policy configuration.

| Topic | What is established | What cannot be guaranteed |
| --- | --- | --- |
| Hardware mute | ORBIT has a software hard-mute path that stops its capture helper and suppresses restarts while muted. | Software cannot prove that the microphone is electrically disconnected or muted at the device/firmware level. |
| Ultrasonic or inaudible input | Voice transcripts are treated as untrusted text and cannot approve or escalate actions. | No claim is made that every microphone, driver, codec or acoustic setup rejects ultrasonic/inaudible signals. |
| Folder sandbox | The AppContainer receives explicit workspace and staged-CLI ACL grants; tested profile canary access and staged-binary writes are denied. | This is **not an exclusive-folder sandbox**. The workspace is writable, and permitted read-only system paths or other paths allowed by the token may remain readable. One canary does not prove all profile data inaccessible. |
| Network isolation | The capability-free AppContainer rejected the tested DNS, TCP, loopback and UDP attempts on the tested build. | The tests do not prove isolation against every Windows networking API, service, driver, vulnerability, future OS change or host configuration. Do not claim universal network isolation. |
| Deleted data / SSD | The application can clear saved output from its SQLite state and request database cleanup. | SSD wear-leveling, snapshots, backups, filesystem journals and storage-controller behavior prevent a promise of forensic or physical secure erase. |
| Defender, SmartScreen and signing | The current launcher is unsigned; the earlier spike's Defender scan is explicitly not certification. | Defender was not re-certified for the current launcher, SmartScreen behavior for a downloaded Mark-of-the-Web binary was not verified, and code signing/reputation is not established. |
| Helper and launcher integrity | The main process pins native-helper hashes and fails closed on a mismatch; a verified private launcher copy is used for launch. | A pinned hash and a successful test do not establish that the build is signed, immune to compromise of the protected application path, or safe on every Windows configuration. |

Any stronger claim requires new evidence on the named Windows build and a precise threat model; do not silently upgrade these bounded test results into platform guarantees.
