# ORBIT architecture

ORBIT is a Windows desktop application built with Electron, React and
TypeScript. The Electron main process is the trusted core. The renderer is
untrusted and has no direct Node.js access. This describes the current
repository, not the broader vision in the product and continuation specs.

## Process and trust boundaries

```text
React renderer
  | named methods/events; validated data
  v
Preload (contextBridge, typed API, Zod parsing)
  | IPC; main validates sender and payload
  v
Electron main process (trusted TypeScript core)
  +-- policy, approvals, kill switch, audit
  +-- Brain, quarantine, task/job coordination
  +-- gateway, providers, key vault
  +-- tools, Windows SystemAdapter, Code Agent
  +-- voice capture manager
  +-- SQLite local store
       |
       +-- explicitly configured free / not billed compatible provider
       +-- pinned native Windows helpers
```

`src/main/` contains the trusted services. `src/preload/index.ts` exposes named
operations through `contextBridge` and validates event/result payloads. Main
handlers validate trusted senders and parse schemas before invoking services.
The renderer receives no provider secrets or unrestricted filesystem/process
API. `src/renderer/index.html` applies a Content Security Policy with self-only
default/script sources and no remote images; inline styles remain permitted.

The current trust model keeps policy, credentials, subprocesses, system tools,
voice capture and persistence in the main process. Python is not a trusted
backend; if introduced, it is limited to sandboxed workers over narrow,
validated channels.

The continuation design calls for a shared typed, versioned event envelope
with event and correlation IDs. The current app has typed, channel-specific
IPC and progress events, but not that application-wide event bus; this remains
an architecture gap rather than an implied capability.

## Request and action flow

1. The user supplies text in a renderer screen or a validated voice transcript.
   Voice origin is separate metadata and cannot carry a tier or approval.
2. A main-process service applies request schema checks and routes the request
   through the Brain or Gateway path. Retrieved files, memory and tool content
   are untrusted data and pass through the applicable quarantine/validation
   boundary.
3. Brain proposals are resolved only against startup-registered tool
   manifests. Parameters and results are schema-checked; policy derives the
   tier from the manifest, not from model output.
4. Tier 2 and Tier 3 actions use the approval coordinator. Approval requests
   are expiring, single-use and bound to an action hash. Tier 3 requires a
   human on-screen approval. The kill switch and cancellation paths are
   enforced in the main process.
5. Actions are dispatched to the owning tool/system adapter, then the
   applicable outcome and audit information are persisted. Undo support is
   action-specific and not universal.

The router is deterministic-first. The model-routed held-out results and
limitations are recorded in [`eval-results.md`](./eval-results.md); no route
score is a safety guarantee.

## Gateway and inference

The gateway contract is in `src/main/gateway/provider.ts`. The active runtime
exposes Gemini and the user-configured OpenAI-compatible provider. Both require
an enabled, healthy key and an applicable budget; the compatible provider may
be priced or explicitly marked free / not billed. Ollama inference and its
embedding adapter have been removed. The Brain's provider-neutral
`StructuredTextModel` interface is implemented by the gateway, and structured
requests go through provider consent, source approval and kill-switch checks.
No inference model is run on-device.

Provider keys are encrypted with Electron `safeStorage` in the main process,
and the renderer receives masked metadata only. Compatible remote requests are
restricted to public HTTPS hosts. Provider consent is bound to origin and
model, expires after 30 days, and is revocable. Requests require on-screen
approval with exact outbound text and never fail over to another cloud
provider. Free-tier availability and provider terms are not verified by ORBIT;
see [`LOCAL_AI.md`](./LOCAL_AI.md).

Conversation IPC uses UUID request IDs and binds cancellation to the trusted
Electron sender. The chat service loads only the selected conversation's
bounded recent history and explicitly disables tools. The approval receives
the exact outbound conversation text; memories, files and other conversations
are not added to ChatView requests. Brain requests may include quarantined
external data and show the complete outbound text for approval. The backend
persists partial responses and marks them stopped on cancellation or
incomplete after a crash. Voice source is assigned by the trusted main-process
call path, and voice-originated Brain requests cannot use the online provider.

## Tools and Code Agent

Built-in tools use the internal registry in `src/main/policy/tool-manifest.ts`
and runtime in `src/main/tools/tool-runtime.ts`. The registry rejects
duplicates/invalid tiers and can be sealed after startup. This is not a
third-party plugin sandbox and does not yet implement all metadata requested
by continuation contract section 5.

The Code Agent copies eligible source into a bounded task workspace and starts
supported CLIs through a pinned native launcher. The launcher applies a
capability-free AppContainer and Job Object limits on the tested Windows
configuration. Output is bounded, sanitized, redacted before renderer delivery
and rendered as text; it is not sent to the Brain planner. Phase 10e exact-diff
approval, controlled copy-out and revert are not implemented.

## Voice

The main-process voice manager launches a hash-pinned capture helper from a
verified private copy. The helper is intended to capture audio only when
unmuted. Frames are bounded and strictly parsed; raw PCM is not persisted or
sent to the renderer. The transcript trust boundary is implemented, but wake
word, VAD, STT and TTS are not. See [`voice-capture.md`](./voice-capture.md).

## Persistence and lifecycle

`src/main/store/database.ts` owns the local SQLite schema and migrations for
settings, conversations/messages, jobs, memories, gateway records, audit
entries and Code Agent task metadata. Code Agent output is not persisted unless
the user opts in; stored output is redacted. This is local app storage, not an
encrypted database. The main-process `DatabaseBackupService` uses SQLite's
backup API, validates integrity and foreign keys, and removes encrypted
`gateway_keys.encrypted_secret` values before publishing a backup. Restored
key records are disabled, and API keys must be entered again on this machine.
The service provides protected backup storage, retention-candidate listing,
and staged restore with a pre-restore backup and rollback. Settings exposes
user-initiated create, list, restore and delete actions; restore and deletion
require native confirmation. Backup metadata is audited without database
contents, and a successful restore restarts the app.

`src/main/index.ts` initializes the store and services, registers IPC, tray and
hotkeys, and creates the window. Closing the window keeps the app resident in
the tray. The single-instance lock routes a second launch to the existing
window. Shutdown disposes native helpers before exit.

Conversation titles and messages are stored locally in SQLite without
encryption at rest. Voice transcript messages are stored only when the
“remember voice chat” setting is enabled. Deleting conversations and clearing
history use SQLite secure-delete, WAL checkpointing and `VACUUM`, but this is
not a guarantee of forensic erasure on SSDs, snapshots or backups. The current
Gateway screen remains a provider test surface; a complete history-oriented
chat shell is still planned.

## Current gaps

- No application-wide versioned event envelope/global event bus.
- No product-wide task ledger or centralized capability-management screen.
- No full hardware-profile diagnostics or update rollback. Backup UI is
  implemented but still requires manual verification on Windows.
- No full conversation-history shell, orbital status visualization or global
  command palette.
- No general document ingestion/citations, speech recognition/synthesis,
  meeting intelligence, external plugin isolation or synchronization.
