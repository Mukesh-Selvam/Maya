# ORBIT: Project Continuation & Feature Expansion Specification

One Core. Infinite Intelligence. Date: 3 December 2026.

This document supplements docs/PRODUCT-SPEC.md. It does not replace it. The existing repository is the source of truth for what is actually implemented.

## 1. Purpose

Cost strategy: free-first and local-first; paid cloud services are optional. Platform: Windows 11 desktop; inspect actual hardware before recommending local models. The orbital visualization must represent real system activity, not simulated activity.

This supplement adds: task execution history, replay and recovery; model evaluation and routing intelligence; a central permission and approval center; self-diagnostics and safe recovery; a decision journal and provenance model; safe update and release management; multimodal intelligence and opt-in proactive assistance; a development sandbox, code verification and agent evaluation lab; a universal command center, workspace awareness and visual automation; memory lifecycle controls, resource and cost management, and optional cross-device handoff.

## 2. Mandatory rules

1. Inspect before editing.
2. Preserve existing work; do not rebuild, delete, overwrite, rename or regenerate working modules to match a proposed architecture.
3. Do not assume progress. A screen, placeholder, mock response or TODO is not a completed feature.
4. Do not change the stack casually.
5. Protect data: never reset databases, delete user files, rewrite Git history, change branches or rotate credentials without explicit approval.
6. Work in small milestones; wait for approval before significant implementation.
7. Test changes and report actual results and failures.
8. Keep documentation current.
9. No fake functionality: do not simulate agent activity, provider availability, costs, tool results or task completion.
10. Ask approval for destructive, privileged, external, privacy-sensitive or potentially costly actions.

Status vocabulary:

Label | Meaning

Implemented | Code and basic behavior exist

Verified | Acceptance criteria passed and evidence recorded

Partial | Some behavior exists, contract incomplete

Planned | Not implemented

Blocked | A dependency or decision prevents progress

Deprecated | Intentionally replaced, migration path documented

## 3. Architecture principles

Prefer a modular monolith first; split processes only when isolation, reliability or performance requires it.

- Desktop & UI: chat, voice controls, settings, task views, developer workspace, status and approvals.
- Operating Core: lifecycle, event bus, task queue, scheduler, notifications, cancellation and health.
- Intelligence Core: provider adapters, model routing, context assembly, RAG, memory and evaluation.
- Agent Core: orchestrator, planner, specialist agents, collaboration and verification.
- Capability Core: tools, integrations, plugins, CLI runtimes and browser actions.
- Knowledge Core: documents, project knowledge, approved memory, metadata and retrieval.
- Trust & Infrastructure: secrets, permissions, logs, backups, migrations, recovery and updates.

Event-driven communication: use typed, versioned events to connect agents, tools, services and the UI. Event types cover task lifecycle, agent lifecycle, provider health, approval requests, tool execution, memory operations, system health and update lifecycle. Each event has an event ID, event type, schema version, timestamp, source and correlation/trace ID. Keep sensitive data out of event payloads; store private content in controlled storage and pass references.

## 4. Additional feature requirements

### 4.1 Task execution history, replay and recovery

- Durable task states: queued, planning, awaiting approval, running, completed, failed, cancelled and interrupted.
- Record task inputs, plan revisions, agent assignments, tool calls, approvals, outputs, errors, timestamps and artifact references.
- Searchable timeline by project, agent, date, status and tool.
- Resume only tasks explicitly designed to be resumable. Never blindly replay non-idempotent actions.
- Allow export and deletion according to user-controlled retention settings.

### 4.2 Model evaluation and intelligent routing

- Compare models on repeatable, task-specific evaluation sets.
- Track latency, success rate, human quality ratings, token usage and estimated cost only when reliable data is available.
- Route by capability, privacy policy, local availability, latency, budget and user preference.
- Support local-only, free-tier-only, low-latency and quality-first policies.
- Show why a model was selected and allow manual override.

### 4.3 Permission and approval center

- Define read, write, execute, network, browser, clipboard, microphone, camera, notification and directory scopes.
- Apply permissions per agent, capability, project and session where practical.
- Require confirmation for deletion, overwrites, external submissions, purchases, credential changes and privileged commands.
- Support temporary grants with scope and expiry; revocation takes effect immediately.
- Preview the action, target, reason, impact, reversibility and exact command or change before approval.

### 4.4 Diagnostics and recovery

- Monitor desktop, backend, database, workers, providers and configured integrations.
- Detect crashes, failed health checks, unavailable models, storage pressure and repeated failures.
- Offer diagnosis and safe recovery; automatic restart only for approved recoverable services.
- Never run elevated or destructive repair commands automatically.
- Redact diagnostic bundles by default.

### 4.5 Decision journal and provenance

- Store important decisions, alternatives, rationale, assumptions, date and linked evidence.
- Retrieve relevant decisions before agents suggest architecture changes.
- Allow users to edit, supersede or mark decisions obsolete.
- Distinguish verified facts, user decisions, hypotheses and AI suggestions.

### 4.6 Update and release manager

- Check releases from a configured trusted source such as the official ORBIT repository.
- Display current and available versions, release notes, download size and integrity verification status.
- Back up relevant settings and data before updates.
- Use staged updates and a recovery path; never overwrite files in use without a safe updater design.
- Never execute arbitrary update scripts from untrusted sources.

### 4.7 Multimodal intelligence

- Support text, images, screenshots, audio, video clips, PDFs and supported office documents.
- Use local processing when suitable; clearly disclose when content is sent to a cloud provider.
- Link extracted text and summaries to the original source artifact.
- Validate file types and sizes; treat imported content as untrusted.

### 4.8 Proactive intelligence

- Opt-in reminders and suggestions based on selected tasks, schedules and project signals.
- Make monitoring sources and schedules visible.
- Provide pause, quiet hours and per-source controls.
- No hidden continuous screen, microphone or file surveillance.

### 4.9 Personal knowledge model / digital twin

- Represent user-approved goals, skills, projects, repositories, documents, tasks and decisions as connected entities.
- Show source and date for important facts.
- Allow corrections and deletion.
- Do not infer sensitive personal attributes or silently convert temporary content into permanent memory.

### 4.10 Development sandbox

- Use an isolated copy, branch or Git worktree for agent coding tasks.
- Run tests and commands inside a restricted workspace.
- Show diffs, changed files, test results and dependency changes before applying changes to the main working tree.
- Keep the original working tree untouched until user approval.
- Clean abandoned workspaces only after confirming they contain no user work.

### 4.11 AI output verification

- Verify code with tests, type checks, linters and static analysis.
- Verify research against cited source material.
- Recalculate important numerical results independently where feasible.
- Report checked, passed, failed and unverified items.
- An LLM confidence score is not proof of correctness.

### 4.12 Universal command center and workspace awareness

- Configurable global shortcut for search, commands, app launching and task initiation.
- Explicit context capture from the active app, selected text or current project.
- Show what context will be shared with an agent or provider.
- Allow users to disable capture sources and configure shortcuts.

### 4.13 Agent simulation and evaluation lab

- Test agents with mock tools, sample repositories and synthetic tasks before real permissions are granted.
- Evaluate task success, policy compliance, tool correctness, latency and resource usage.
- Maintain versioned test suites to detect regressions after model, prompt or tool changes.
- Keep evaluation data separate from real user data unless the user opts in.

### 4.14 Memory lifecycle and consolidation

- Propose deduplication and summaries as reviewable changes, not silent edits.
- Keep provenance, scope, creation date and last-used date where appropriate.
- Support session, project, approved long-term and imported-knowledge scopes.
- Provide inspect, edit, export, disable, retention and deletion controls.

### 4.15 Resource and cost manager

- Monitor CPU, RAM, GPU and disk using supported platform APIs.
- Show model download size and approximate resource needs before download.
- Limit concurrent model and agent workloads based on measured device capacity.
- Track cloud usage and costs only where providers expose reliable data.
- Support budgets, alerts and local fallback.

### 4.16 Visual automation builder

- Build workflows from triggers, conditions, actions, loops and approval steps.
- Include dry-run mode and execution history.
- Validate workflow schemas and prevent unbounded loops.
- Require permissions for each action and provide a global stop control.

### 4.17 Meeting intelligence

- Optional transcription, summary, action items and follow-up drafts.
- Require clear consent and visible recording status before capturing meetings.
- Do not bypass meeting-platform privacy controls.
- Require review before sending messages or sharing transcripts.

### 4.18 Education, career, creator and business workspaces

- Education: tutor, quiz generation, flashcards, study plans and coding practice analytics.
- Career: resume review, interview simulation, job tracking and skill-gap planning.
- Creator: document, presentation and content drafting with reviewable outputs.
- Business: market research, project tracking and analysis of user-provided expense data.
- Build these on shared core capabilities instead of duplicating separate AI stacks.

## 5. Capability registry contract

Every agent and tool must declare what it can do before the orchestrator can discover and invoke it. The registry is a policy boundary, not a permission bypass.

Field | Purpose

id / version | Stable identifier and semantic version

name / description | Human-readable name and clear capability description

category / tags | Discovery metadata

input_schema / output_schema | Validated structured contracts

permissions | Required filesystem, network, process or device scopes

execution_mode | In-process, isolated worker, CLI subprocess, browser or remote provider

availability | Installed, enabled, healthy, authenticated and supported state

timeout / cancellation | Maximum runtime and cancellation behavior

audit_policy | Required events and sensitive-data redaction

risk_level | Low, medium, high or critical with approval policy

## 6. Security and privacy requirements

- Store API keys in Windows Credential Manager or another OS-backed secret store. Never commit secrets or write them to plaintext logs.
- Use Electron context isolation, disabled renderer Node integration, a restrictive Content Security Policy and a narrow validated preload API.
- Validate IPC and backend request schemas. Treat renderer input, model output, tool output, web pages and imported files as untrusted.
- Use allowlisted executable paths and structured arguments; avoid shell-string concatenation.
- Run risky tools in restricted workspaces or subprocesses with timeouts and resource limits.
- Use directory allowlists and path traversal protection.
- Require approval for destructive, privileged, external, privacy-sensitive or potentially costly actions.
- Redact secrets and personal data from logs; make diagnostic exports reviewable.
- Use dependency scanning, reviewed updates, backups and tested restoration.
- Provide an emergency stop that blocks new actions and cancels cancellable running work.

Threats and mitigations:

Threat | Mitigation

Prompt injection in files or web pages | Treat retrieved content as data, not instructions; enforce permissions outside the model

Malicious plugin | Narrow scopes, isolation, manifest validation, review, user approval

Secret leakage | OS secret store, redaction, restricted access

Unsafe terminal command | Structured allowlists, sandbox, preview, approval, timeout

Accidental data loss | Backups, diffs, confirmations, recovery, no destructive defaults

Runaway agent | Step budgets, token and cost limits, timeouts, concurrency limits, cancellation

Unauthorized capture | Opt-in capture, visible indicators, per-source controls

## 7. Free-first strategy and laptop constraints

ORBIT should remain useful without a paid API key. Free hosted tiers can change, impose limits or be discontinued; the app must handle that without breaking core functionality. Do not assume the user's RAM, GPU or storage. Collect CPU, logical cores, RAM, GPU name and VRAM where available, free disk, OS version and local runtime availability before recommending local models.

Cost rules:

- Prefer local execution when suitable.
- Cloud providers are optional and individually configured.
- Never promise that a hosted provider's free tier is permanent.
- Show usage and estimated cost only where reliable provider data exists.
- Do not download large models or start high-resource jobs without user visibility and consent.

Approximate device profiles:

Profile | Practical expectation

8 GB RAM, integrated graphics | Basic development; cloud free tiers or very small quantized local models; avoid concurrent local agents

16 GB RAM, integrated graphics | Good baseline; selected small local models may work with low concurrency

32 GB RAM or more | More room for local inference and multiple services; benchmark real workloads

Dedicated GPU | Check actual VRAM, drivers and model compatibility

## 8. Suggested implementation sequence (milestones A to L)

This is a dependency-based sequence, not a rigid schedule. Map the actual repository against it and skip work already verified.

Milestone | Scope | Exit condition

A. Repository audit | Inspect stack, Git state, docs, tests, current phase and gaps | Evidence-based audit; no unnecessary edits

B. Foundation hardening | Secure IPC/API, config, logging, migrations, health and errors | App starts; persistence and health checks pass

C. Conversation/provider | Persistent chat, streaming, provider contract, failure states | One real provider works; errors are clear

D. Task/event system | Task ledger, queue, correlation IDs, cancellation and history | A task can be observed, cancelled and inspected

E. Permissions/registry | Capability manifests, policy checks, approval UI and audit | Low-risk tool and high-risk approval tested

F. Local AI/retrieval | Local runtime adapter, document ingestion, embeddings and citations | Local-only sample workflow works

G. Agent orchestration | Planner, specialist agents, budgets, bounded loops and verification | Multi-step task has traceable actions and cancellation

H. Developer sandbox | Git worktree, isolated commands, diffs and test review | Agent changes isolated until approval

I. Voice/multimodal | Push-to-talk, STT/TTS and supported file inputs | Capture indicator, privacy controls and cancellation work

J. Desktop automation | Permission-gated file, app, system, browser and workflow tools | Safe action works; risky action waits for approval

K. Recovery/observability | Diagnostics, resource monitor, backups, restore and updater | Recovery and restore procedure verified

L. Ecosystem | MCP, plugin SDK, agent marketplace and optional sync | Only after stable APIs and security review

## 9. First release recommendation

Do not ship the entire long-term vision in the first release. Establish a small, complete vertical slice:

- Stable Windows desktop shell with a warm-light UI.
- Secure desktop-to-backend communication.
- Persistent conversations and one real model provider adapter.
- Optional local model connection if hardware supports it.
- Task ledger with real status, history and cancellation.
- Basic capability registry and permission checks.
- Local project/document context with source references.
- Provider, privacy, local runtime and diagnostics settings.
- Tests, setup documentation, backup/export and honest error handling.

## 10. Quality gates and documentation

Test area | Minimum checks

Unit | Routing rules, schema validation, permission policy, task state transitions, redaction

Integration | Desktop/backend handshake, persistence, provider adapter, queue, event delivery

Security | IPC allowlist, path traversal, command injection resistance, secret redaction, permission bypass attempts

End-to-end | Launch app, create chat, run task, approve/deny action, cancel task, inspect history

Recovery | Backend restart, provider timeout, interrupted task, backup restore, migration safety

Performance | Startup, UI responsiveness, memory use, document ingestion, concurrency limits

Accessibility | Keyboard navigation, focus, contrast, labels, reduced motion

Documents to maintain: README.md, docs/ARCHITECTURE.md, docs/IMPLEMENTATION_STATUS.md, docs/ROADMAP.md, docs/DECISIONS.md, docs/SECURITY.md, docs/LOCAL_AI.md, docs/TESTING.md, docs/CHANGELOG.md.

## Final instruction

ORBIT should become powerful through reliable, secure and verifiable capabilities, not through a large number of disconnected features. Preserve the current project, deliver one working milestone at a time, and keep the user in control.