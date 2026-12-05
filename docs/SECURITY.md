# ORBIT security model

This document records the current security boundaries and their limits. ORBIT
uses a trusted TypeScript Electron main process, a narrow preload bridge, and
an untrusted renderer. Existing five-tier policy and approval rules take
precedence over product breadth.

Inference is cloud-only through Gemini and the user-configured
OpenAI-compatible route. Sending a prompt discloses it to the selected
provider. Free tiers may log prompts or use them for training; ORBIT cannot
verify provider retention or training practices. Users must review the
provider's current terms before sending private content.

## Assets and trust boundaries

**Assets:** provider credentials, local files and memories, voice input,
approval decisions, task workspaces, audit history and control over Windows.

**Trusted components:** main-process services and their validated policy/tool
manifests. **Untrusted inputs:** renderer requests, transcripts, model output,
web/file/tool content, CLI output and other external process output. The
renderer is not trusted with Node APIs or provider secrets.

## Threats and current mitigations

| Threat | Current defenses | Residual risk / limit |
| --- | --- | --- |
| Prompt or content injection | Retrieved content is represented as untrusted data; Brain validates routes/plans against registered tools and schemas; voice is tagged separately and cannot assert a tier; CLI output is sanitized and never routed into the planner. Evidence: `tests/brain-injection.test.ts`, `tests/code-agent/output-safety.test.ts`, `tests/voice/voice-capture.test.ts`. | Model behavior is probabilistic; quarantine is not a universal semantic detector. All tool execution still requires the main-process policy path. |
| Chat data overreach | Chat requests are schema-validated, tool use is explicitly disabled, and only the active conversation's bounded recent messages are composed into the request. Cloud approval shows the exact outbound text and provider. The renderer cannot choose a voice source; the trusted caller supplies it, and voice messages are persisted only with consent. Evidence: `tests/conversation-chat-service.test.ts`, `tests/store.test.ts`. | Chat history is local but unencrypted at rest. Cloud approval authorizes sending the shown conversation text to the provider; users must still review it. |
| Malicious plugin or tool | Built-in manifests are startup-registered, strict and sealable; duplicate IDs/invalid tiers are rejected; tools get validated parameters. Evidence: `tests/policy.test.ts`, `tests/tools.test.ts`. | There is no third-party plugin installation or per-plugin OS isolation. A malicious in-process built-in module is inside the trusted process and could compromise it. External plugins remain deferred. |
| Secret leakage | Gateway keys are stored via Electron `safeStorage`, decrypted in the main process at request time, masked in UI and excluded from logs; Code Agent environment is rebuilt from an allowlist and does not inherit host secrets; output key-shaped strings are redacted. Evidence: `tests/gateway.test.ts`, `tests/code-agent/process-runner.test.ts`, `tests/code-agent/output-safety.test.ts`. | Secrets may still be exposed by a compromised main process, OS account, provider, or other same-user process. Logging/redaction tests do not prove every secret pattern is detected. |
| Unsafe command execution | Tools use manifest-derived permissions and validated structured inputs; Code Agent uses fixed executable paths, argument arrays, `shell: false`, a pinned launcher, resource limits and explicit approval. Evidence: `tests/policy.test.ts`, `tests/code-agent/cli-detection.test.ts`, `tests/code-agent/process-runner.test.ts`. | The current runner supports only its registered adapters; it is not a general safe shell. The broader developer workflow and diff-application step are incomplete. |
| Runaway or hostile agent | Five-tier policy, expiring single-use action-hash approvals, cancellation checks, kill switch, task/time/output/memory/process limits, Job Object kill-on-close and AppContainer restriction. Evidence: `tests/policy.test.ts`, `tests/action-hash.test.ts`, `tests/code-agent/process-runner.test.ts`, `tests/code-agent/task-service.test.ts`. | Limits apply to implemented paths and tested Windows behavior. Workspace byte checks are not a disk quota; completed actions are not universally undoable. |
| Accidental data loss | Tier 2/3 approvals, undo for selected actions, task workspaces and output-retention controls reduce risk. Evidence: `tests/policy.test.ts`, `tests/system.test.ts`, `tests/code-agent/workspace-manager.test.ts`, `tests/store.test.ts`. | Not all actions are reversible. Full user-facing backup, restore and recovery testing remain planned; no destructive action should be treated as safe solely because an audit entry exists. |
| Unauthorized audio capture | Voice capture starts muted; explicit mute stops the helper and suppresses watchdog restart; helper is hash-pinned, has no network code, runs at low integrity, and frame data is bounded/validated. Evidence: `tests/voice/voice-capture.test.ts`, `tests/voice/audio-protocol.test.ts`. | No live microphone test is recorded. Software mute cannot guarantee electrical/hardware mute. Low integrity is not AppContainer/network isolation; ultrasonic/replay rejection is not guaranteed. |
| Unauthorized system action | Manifest-derived tiers, validated IPC sender/payload, on-screen approval for Tier 2/3, hash-bound single-use approval and Tier 4 block. Evidence: `tests/trusted-sender.test.ts`, `tests/policy.test.ts`, `tests/action-hash.test.ts`. | No policy can make unimplemented or future actions safe automatically; new tools require review and focused tests. |

## Code Agent launcher integrity and binary normalization

The launcher is built with a pinned Windows inbox .NET Framework `csc.exe`
version. That compiler rejects `/deterministic` and `/pathmap` and emits
compiler-generated identifiers and a PE timestamp that vary between builds.
`src/native/launcher/build.ps1` therefore normalizes the COFF timestamp, module
version ID, and the sole `PrivateImplementationDetails` identifier using
SHA-256 over the pinned compiler version and exact source bytes. It reloads the
modified PE as an assembly and verifies the entry point, module ID and
implementation-details type before writing the output hash. The resulting hash
must match both `pinned.sha256` and the main-process constant. This process
exists to make the exact executable reproducible and integrity-pinned despite
the compiler's nondeterministic metadata; it is not a signature or proof that
the source/compiler is safe. Details are in
[`src/native/launcher/README.md`](../src/native/launcher/README.md).

At runtime, the main process verifies the helper, stages a private copy and
checks the staged digest before launch. The launcher independently validates
the request, creates a zero-capability AppContainer and applies Job Object
limits. The tested boundary is not an exclusive-folder sandbox or a universal
network-isolation guarantee. The executable is unsigned.

## Data handling

- Provider credentials never enter renderer state as plaintext and are not
  logged. Keys are encrypted with Electron `safeStorage` per machine and must
  be re-entered on each machine; settings export/import never contains keys.
- Provider consent is bound to the provider origin and model, can be revoked,
  and expires after 30 days. Each Send requires a user click. Files, clipboard,
  screenshots, web text and CLI/tool output require separate per-task
  approval that identifies the source type, provider, host, model and exact
  outbound text. There is no blanket content-source grant.
- Voice capture/audio remains on-device and is never sent to an online
  provider. Cloud voice is deferred; voice-originated requests remain
  hard-denied for every cloud provider, with no toggle or preference.
  Reconsider cloud voice only after on-device speech-to-text, an on-screen
  transcript, the provider/host/model destination shown, a separate expiring
  opt-in, and a user click for every send are implemented. Voice alone can
  never send a request.
- Conversation and memory data are stored locally in SQLite; conversation
  history is unencrypted at rest. The current composer and stored-message cap
  is 100,000 characters, conversation titles are capped at 120 characters,
  history is capped at 500 conversations and 500 messages per conversation,
  and only the latest 50 messages may enter a chat prompt.
- Conversation titles and model identifiers are bounded plain-text values;
  renderer output must remain text, never interpreted as HTML.
- Voice transcripts are not saved to chat history unless “remember voice chat”
  is enabled. The source is selected by the trusted main-process call path.
- Gemini and the OpenAI-compatible provider send only the selected
  conversation's prompt text after the provider consent and required
  per-send/source approval. Approval details include the destination and exact
  text sent. Other conversations, memories and files are not implicitly
  included.
- Conversation delete/clear uses SQLite `secure_delete`, WAL checkpointing and
  `VACUUM`. This removes ordinary database copies where SQLite can control
  them, but cannot guarantee forensic erasure from SSD wear-leveling,
  snapshots, backups or external copies.
- Code Agent history stores metadata only by default. If output retention is
  enabled, output is redacted; disabling retention clears saved content.
- Raw voice frames are not persisted by default. No raw-audio opt-in retention
  system is implemented.
- Audit entries are append-only and hash chained; they are integrity-evident
  within the local application, not remotely witnessed or protected from an
  administrator/same-user attacker who can replace the app or database.

## Windows non-guarantees

The bounded tests were run on Windows 11 Home Single Language x64,
`10.0.26300.9974`. They do not establish:

- hardware/electrical microphone mute;
- universal defense against ultrasonic, inaudible, replayed or nearby-media
  commands;
- exclusive-folder sandboxing or denial of every read-only system path;
- universal network isolation across every API, broker, service or OS build;
- forensic secure erase on SSDs, snapshots, journals or backups;
- SmartScreen reputation, code-signing trust or Defender certification.

See [`CONFLICTS.md`](./CONFLICTS.md) and
[`code-agent.md`](./code-agent.md) for the detailed test boundary.
