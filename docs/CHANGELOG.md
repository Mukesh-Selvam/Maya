# Changelog

This is a repository-derived development summary, not a release announcement.
Unfinished capabilities remain planned or partial; no behavior is implied by a
roadmap entry.

## Unreleased

- Established the ORBIT product identity and Windows Electron desktop shell,
  including tray/background lifecycle and single-instance handling.
- Added a typed preload bridge and validated main-process IPC boundaries.
- Added a five-tier policy, on-screen approvals bound to action hashes,
  cancellation controls, kill switch, audit history and undo support for
  selected actions.
- Added local Ollama and opt-in Gemini gateway paths, masked/encrypted key
  management, budgets, request metering and local embeddings.
- Added bounded local conversation persistence and search, archive/restore,
  secure-delete/clear paths, trusted-sender chat cancellation, streaming
  recovery states, and a configured-model catalog. The current Gateway screen
  is still a provider test surface; the full history-oriented chat shell is
  planned.
- Added Brain planning with manifest validation, untrusted-content quarantine,
  local memory search and user-controlled memory retention.
- Added permissioned Windows system/tools integrations and read-only control
  diagnostics.
- Added a Code Agent task UI and restricted native Windows launcher with
  bounded execution/output, AppContainer/Job Object controls, sanitization,
  redaction, cancellation and metadata-only task history by default.
- Added a development-only fake CLI and hostile-output tests.
- Added a voice-capture helper foundation with hash verification, validated
  audio frames, mute behavior and transcript trust boundaries.
- Added routing evaluation history and recorded held-out results; model
  routing remains deterministic-first because measured results are limited.
- Added the full 340-line continuation supplement and evidence-based maps for
  its feature sections, capability contract and milestone sequence.

## Planned, not released

- Code Agent Phase 10e exact-diff approval, controlled copy-out and revert.
- Full chat history shell, event-driven orbital status UI and global command
  palette.
- OpenAI-compatible provider and user-configurable provider/model catalog.
- STT, TTS, push-to-talk and wake word (wake-word choice awaits bakeoff review).
- Product-wide task ledger, centralized permissions/approval view, hardware
  profile diagnostics, backup/export and restore.
- Context with citations, broader memory/knowledge workflows, update recovery,
  meeting intelligence, visual automation, external plugins, MCP and sync.

Validation evidence for the current snapshot is summarized in
[`IMPLEMENTATION_STATUS.md`](./IMPLEMENTATION_STATUS.md) and
[`TESTING.md`](./TESTING.md).
