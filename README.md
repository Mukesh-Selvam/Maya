# ORBIT

**One Core. Infinite Intelligence.**

ORBIT is a Windows AI desktop application built with Electron, React and TypeScript. Typed inference uses configured online providers; voice capture remains on-device.

## Recommended IDE Setup

- [VSCode](https://code.visualstudio.com/) + [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) + [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode)

## Project Setup

### Install

```bash
$ npm install
```

## Safety policy

Tool tiers are defined only by main-process manifests registered during startup. Tier 2 approval is currently per action; confirming once per task may be offered as a later setting if repeated prompts become inconvenient. Tier 3 actions always require an explicit on-screen approval, while Tier 4 actions remain blocked.

## Gateway

Inference uses the active Gemini and OpenAI-compatible routes. The compatible endpoint, model, key and pricing are user-configured; Gemini and compatible requests require an enabled, healthy key and an applicable budget. The application cannot verify provider pricing, privacy practices or terms, and free tiers may log or train on prompts. Compatible endpoints must use a public HTTPS host; local and private-network inference is disabled. Keys are encrypted with Electron `safeStorage` on this device, decrypted only in the main process, and shown as masked metadata in the renderer.

Provider consent is scoped to the origin and model, expires after 30 days, and can be revoked. Each Send is a user click. Approval is separate for content from files, clipboard, screenshots, web pages and CLI/tool output; it shows the source type, provider, host, model and exact outbound text. There is no automatic cloud failover. Read provider terms before sending private content.

## Tools

The Tools screen lets you grant and remove folder access, review or cancel tool jobs, and manage reminders. Built-in tools are registered by main-process startup code; the model cannot add tools or change their permissions. File search, read, and summary actions are limited to granted folders, and their arguments are strictly validated. Brain may send quarantined summaries of tool output to the configured provider only after approval. Process information is read-only. Scheduled reminders are local and can be cancelled.

### Tools smoke test

1. In **Tools**, approve a temporary folder containing a text file.
2. Ask the assistant to find or read that file; verify a tool job appears and the answer reflects its contents.
3. Ask it to read a file outside the approved folder; verify the request is denied and the file is not returned.
4. Remove the folder grant and verify access is no longer available.
5. Ask ORBIT to set a reminder, confirm it appears in the Tools screen, then cancel it.
6. Ask for running-process information and verify ORBIT returns a read-only list.

## System controls and Timeline

System actions are registered in the main process and use strict inputs. App launch IDs are restricted to the `SYSTEM_APP_REGISTRY` allowlist (Notepad, Calculator, and Paint); unknown IDs are denied before launching PowerShell. The runner invokes `powershell.exe -NoLogo -NoProfile -NonInteractive -Command <fixed script>` with a 15-second timeout. Variable values are passed through validated environment variables, not interpolated into scripts.

| Action                           | Tier | Undo                                                                               |
| -------------------------------- | ---: | ---------------------------------------------------------------------------------- |
| Open an allowlisted app          |    1 | Gracefully closes only if PID, executable path, and process start time still match |
| Focus an allowlisted app         |    1 | Restores prior window focus                                                        |
| Close one allowlisted app        |    2 | None; graceful close may lose unsaved work                                         |
| Close all eligible apps          |    3 | None                                                                               |
| Set volume                       |    1 | Restores previous level                                                            |
| Set supported display brightness |    1 | Restores previous level                                                            |
| Set Windows dark mode            |    1 | Restores both previous personalization registry values                             |
| Read clipboard history           |    2 | None; content and action are not written to the audit log                          |
| Capture screenshot               |    2 | None; image stays local                                                            |

Tier 2 approvals are per action. Close operations use graceful `CloseMainWindow()` requests only; they never force-terminate processes. App undo verifies the launch process identity and reports why it skipped a close when identity no longer matches. Close-all skips ORBIT's process IDs, protected Windows process names, and processes not owned by the signed-in user. Undo callbacks are held in memory for the current session; the append-only audit history persists across restarts.

Screenshot captures are kept in memory for the current session and can be viewed in Timeline; image data is not sent to the model. Clipboard history uses the Windows API when permitted by Windows; clipboard content is not sent automatically. If Brain uses external or tool output as context, it is quarantined and the complete outbound request requires on-screen approval. No clipboard action audit entries are written. Unsupported or restricted access is shown as unavailable. Windows APIs can vary by device, so brightness may not be supported on external displays.

### System smoke test

1. Run `npm run dev`, ask ORBIT to open Notepad, and verify it opens without an approval card.
2. Undo the launch from **Timeline** and confirm ORBIT only gracefully closes the process when its PID, executable path, and start time still match; a mismatch must report a skip.
3. Ask ORBIT to close one app; verify a Tier 2 approval warns it may lose unsaved work, then separately verify close-all requires Tier 3 approval.
4. Approve the request in a test session with no unsaved work; confirm ORBIT does not force-terminate apps or close itself.
5. Ask ORBIT to change volume, supported brightness, or dark mode; verify dark mode restores both previous theme values from Timeline.
6. Request a screenshot and clipboard history; verify each requires Tier 2 approval, screenshots stay local, and clipboard actions/content do not appear in audit entries.
7. Use **Verify log** in Timeline and confirm the audit chain is valid, including undo entries.
8. In **Settings**, run **System diagnostics** and confirm audio, brightness, clipboard-history, and app-control availability is reported without changing settings, opening apps, or returning clipboard contents.

### Gateway smoke test

1. Run `npm run dev`, open **Gateway**, and configure an endpoint and model you have verified are free / not billed under your account.
2. Read the provider's terms, enter a key, and confirm only a mask appears.
3. Send a chat prompt and verify the provider, host, model ID and exact text appear on the approval card before approving.
4. Stop a streaming request and verify it stops and remains marked as stopped in conversation history.
5. Confirm the empty chat state says “Add a model provider to start” and opens Gateway. Offline means there is no network or no reachable configured provider.

## Brain and memory

The Brain screen uses configured Gemini or OpenAI-compatible routes for typed intent routing and plan generation. Both routes enforce budgets. Voice-originated requests are hard-denied for every cloud provider. Cloud voice is deferred until a reviewed-send flow exists; audio capture stays on the device and is never sent. Existing memory records remain in SQLite; semantic memory is disabled and new searches use local keyword matching only.

ORBIT treats model output as untrusted: plan steps are resolved against startup-registered manifests, their parameters are validated against the manifest schemas, and execution always goes through the policy engine. A plan preview must be explicitly run; Tier 2 and Tier 3 actions still require individual on-screen approval. Cancelling stops future steps and cancels the active job or plan approval, but does not roll back steps already completed.

Short-term conversation context is bounded to the current app session. Completed plans are saved as episodic memories; in Memory, you can review entries, promote a conversation or result to long-term memory, or delete it. Memory search does not call an embedding model. When Brain uses external content or tool output, it is treated as data and any approved provider request displays its exact outbound text.

### Brain and memory smoke test

1. Configure an active provider and its scoped consent, run `npm run dev`, and open **Brain**. Ask a typed general question and verify the provider and exact outbound text are shown before sending.
2. Ask ORBIT to perform a safe tool action. Verify the plan preview shows the action, its tier, purpose, and parameters, and that no action runs until you click **Run plan**.
3. Ask for a three-step goal using available tools. Verify progress appears for each step, completed results are saved to **Memory** as episodic entries, and a Tier 2/3 step still shows an approval card.
4. While a plan is running or waiting for approval, click **Cancel**. Verify later steps do not run; already completed steps are not undone.
5. In **Memory**, filter by short-term, episodic, and long-term; promote an entry with **Keep long-term**, then delete an entry and refresh to confirm it stays deleted.
6. Disable or remove configured providers and verify the app reports offline when none are reachable; Memory search should continue with local keyword matching and no inference request.

### Development

```bash
$ npm run dev
```

### Build

```bash
# For windows
$ npm run build:win

# For macOS
$ npm run build:mac

# For Linux
$ npm run build:linux
```
