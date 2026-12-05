# Code Agent foundations (Phase 10a–b)

This phase adds CLI metadata detection and isolated workspace preparation only. It
does not launch a CLI, run a test command, show a task card, copy changes back,
or create approvals. Those are later phases; workspace limits here are
application-side checks, not an operating-system sandbox.

## CLI detection and adapters

The detector checks Windows `PATH` entries and `%APPDATA%\npm` for known names.
It reads executable metadata and npm package manifests only; it does not run
`--version`, install packages, authenticate, or otherwise invoke a coding CLI.
For native `.exe` CLIs, it returns the exact resolved executable path and marks
the version unavailable without executing it. For npm-installed CLIs, it
resolves the `.cmd`/`.bat` shim to the package manifest's `bin` script, verifies
that script remains inside the package directory, reads the package version,
and returns `node.exe` plus the script path as separate arguments. The shim is
never spawned.

Node does not safely launch `.cmd`/`.bat` files with `shell: false`; enabling a
shell would turn user input into shell syntax. The runner invokes the resolved
native executable with an argument array and `shell: false`.
Adding a supported CLI means adding one adapter module implementing
`CodeCliAdapter` and registering it in `cli-detection.ts`; adapters construct
argument arrays from the user's own message, never from quarantined content.

Offline-only operation is the target for the first runner. A CLI marked
`network-required` or `configuration-dependent` is not eligible for automatic
execution. Cloud CLIs and user-profile authentication are a later explicit
opt-in. Until network enforcement is proven, their approval card must state
**“network allowed, destination not restricted”**. ORBIT will not copy vault
keys into a CLI environment. A CLI that needs login must ask the user to use
that CLI's own login flow; ORBIT must not supply credentials or forward an
interactive login prompt as an instruction to another model.

## Workspace preparation

Each task receives a UUID-named directory under ORBIT's controlled workspace
root. Workspace creation copies source files rather than exposing the source
repository directly. It applies nested `.gitignore` rules, a source-text
extension allowlist, file-size/count/byte limits, and filename/content checks
for secret-like material. `.git`, hooks, and config are never copied. Secret
patterns include `.env*`, `.npmrc`, common cloud/credential directories,
credential filenames, key/certificate formats, and key-shaped content. The
result includes an exclusion report with a reason for each rejected path.
Negated `.gitignore` patterns do not override the secret or filesystem safety
checks. The parser is `ignore` **5.3.2**, pinned exactly in `package.json`.

Registry metadata snapshot (2026-12-02): `ignore@5.3.2` was published
2024-08-12; npm listed maintainer `kael`; the `last-week` download endpoint
reported 422,897,174 downloads for 2026-11-25 through 2026-12-01. A full
project `npm audit` returned 7 findings (0 info, 0 low, 6 moderate, 1 high;
exit code 1). The affected packages were `@electron/universal`,
`app-builder-lib`, `dmg-builder`, `electron-builder`,
`electron-builder-squirrel-windows`, `minimatch`, and `tar`; no advisory
listed `ignore`. Those existing dependency findings are outside this
hardening scope.

Paths must be absolute local-drive paths and are rejected for traversal,
UNC/device paths, drive-relative paths, alternate data streams, ambiguous
components, common 8.3 short-name aliases, reserved Windows device names,
Unicode slash/dot/colon lookalikes, and paths longer than the app's
240-character workspace limit. Source and destination components are checked
for symlinks/junctions; hard-linked source files are skipped. After copying,
the complete destination tree is re-walked and any reparse point, external
real-path, hard link, or non-regular entry fails the task. Orphan and retention
cleanup perform the same containment scan and refuse to remove a workspace
containing a path that resolves outside its task root.

Source contents are read through an opened file handle, with identity and
real-path checks before reading; `O_NOFOLLOW` is used where the Node platform
provides it. Node 24 on Windows does not expose `O_NOFOLLOW`, so Windows still
has a filesystem race between path validation and `CreateFile` following a
reparse point. ORBIT validates the opened handle and resolved path before
reading, and the junction-swap test must fail closed, but this is not an
OS-level no-follow guarantee. A native `FILE_FLAG_OPEN_REPARSE_POINT` helper
would be needed to make that guarantee; it is outside this phase.

Default limits are three concurrent tasks, 512 MiB and 10,000 files per
workspace, 16 MiB per copied file, and 14-day retention. ORBIT removes
well-formed orphan workspaces on startup and expires finished workspaces after
retention. The byte limit is checked while copying and can be rechecked by the
manager; it is **not** a hard disk quota and cannot stop a later process from
writing more data. Phase 10c contains child processes with Job Objects, but
hard disk quotas are still unsupported.

## Change control and operations still to wire

Copy-out uses the existing policy engine's hash-bound, single-use Tier 3
approval. Approval binds the canonical diff hash, snapshot hash, transaction
identifier, and a hash of the changed paths' preimage hashes and modes. ORBIT
recomputes the diff after approval and checks each target's preimage again at
the write boundary. Never copy `.git`, hooks, or config. Changes to package
scripts, CI workflows, lockfiles, executable files, and scripts are
conspicuously flagged. Diff content is rendered as plain text, not HTML or
Markdown.

The future task card must show the exact CLI, resolved executable, arguments,
and user-authored prompt verbatim. It must treat every output byte as untrusted,
redact key-shaped text, and send content through the existing quarantine path;
raw output must never reach the planner. Start, approval, denial, cancel, and
copy-out audit events store only transaction, diff, and preimage-set hashes,
not secrets, paths, or raw output.
Alt+M must cancel all tasks and terminate their process trees. None of these
runtime behaviors is implemented by this foundation phase.

## 10a–b workspace foundation limits

- The application rejects common unsafe Windows path forms and checks existing
  components for reparse points, but filesystem checks have a time-of-check /
  time-of-use race. A later runner must minimize it and execute only within a
  separately isolated task workspace.
- Application-level file and byte checks are not a Windows disk quota.
- The workspace foundation by itself does not enforce network denial or
  contain child processes. See the Phase 10c boundary below for the separate
  process runner; its offline-only policy is not proof that all OS network
  paths are blocked.
- Native CLI versions are intentionally unknown because detection does not
  execute the program. Npm package versions come from static manifests.
- Credential-name and content scanning is defense in depth, not proof that all
  secrets have been found. The exclusion report is part of the task review.

## Phase 10c: restricted process runner

The Windows-only runner now copies an eligible CLI and its runtime files into a
per-task ORBIT-managed directory, then invokes a pinned native launcher with a
JSON request over stdin. The launcher independently validates paths, arrays,
environment values, and resource limits. It creates a zero-capability
AppContainer, grants that SID modify access to only the task workspace and
read/execute access to the staged CLI bundle, starts the CLI suspended, assigns
it to a Job Object, and resumes it. The Job Object has kill-on-close, no
breakaway, process-memory, job-memory, and active-process limits. Stdout and
stderr are streamed as bytes with independent launcher-side and runner-side
caps. ORBIT never passes its gateway keys or the host's environment into the
child; the CLI environment is rebuilt from the launcher's fixed values and the
request's empty key allowlist.

The runner rejects adapters that are not marked `offline-capable`; this is an
eligibility policy, not proof that every possible network route is blocked.
The tested capability-free AppContainer denied the DNS, TCP, loopback, and UDP
probes described below. Do not treat that finite test set as a formal guarantee
against all Windows networking APIs, brokered services, or future OS changes.
Cloud CLIs remain unsupported. If a later explicitly approved mode permits
network access before destination enforcement is proven, its approval card
must say **“network allowed, destination not restricted”**.

The SHA-256 is pinned in both `src/main/tools/code-agent/process-runner.ts`
(compiled into the Electron main-process bundle) and
`src/native/launcher/pinned.sha256`. The launcher build refuses a digest that
does not match either pin. In a packaged install, whoever can replace ORBIT's
main-process bundle can also change the compiled pin; it is not a hardware- or
OS-protected trust root. Depending on the install location, that may be the
current user, an installer, or an administrator.

Before each run or sweep, ORBIT copies the launcher to a unique directory under
its managed `launcher-staging` root, hashes that copy, and sets the directory
ACL to read/execute for the current Windows user SID only. It launches that
private copy, not the original path. The source-swap test replaces the original
after staging and verifies the private copy still runs; a rename attempt
against the staged copy is denied by its directory ACL. The staged file is
read-only as well. This is not a Windows share-mode lock: the directory owner
can change its ACL, and a hostile process with the same user token or elevated
rights can still tamper with ORBIT's files. The protection prevents the
AppContainer and ordinary path replacement during the tested interval; it is
not a defense against a compromised same-user account.

### Verified Windows boundary

Implementation and integration tests were run on Windows 11 Home Single
Language 26H2 x64, build `10.0.26300.9974`. The launcher was built with the
inbox x64 .NET Framework `csc.exe` version `14.8.10001.0`; that exact version
is required by the build script. The launcher is **unsigned**. No MSVC/Windows
SDK toolchain was available. Reproducible output was verified twice on this
machine; the pinned launcher SHA-256 is
`02c02691e267345c737d6be32003fa821324eb7d27d768c9318d40bec77abf23`.
The earlier spike's Defender scan reported no detections, but that is not a
security certification. Defender was not re-certified for this new binary, and
SmartScreen behavior for a downloaded binary carrying Mark of the Web was not
verified.

The boundary is not an exclusive-folder sandbox. The task workspace is
writable, and the staged CLI is read/execute-only to the AppContainer SID.
Read-only Windows system paths and other paths permitted by the user's normal
Windows token may remain readable; no claim is made that the process can read
only its workspace and CLI. The profile-canary test confirmed denial for one
planted file under the user's profile on the tested build. It does not prove
every profile file or every ACL configuration is inaccessible.

The CLI staging manager snapshots hashes for every staged file and verifies
the complete file set and hashes immediately before launch. A changed staged
executable or runtime file is refused before a process starts. The CLI folder
receives an inheritable AppContainer-SID `ReadAndExecute` allow ACE; the task
workspace receives `Modify`. The tests inspect those ACEs and verify that the
fake CLI cannot open its own staged executable for writing.

ACL grants and the AppContainer profile are restored/deleted during normal
launcher cleanup, including cancellation, timeout, and setup failures. The
Job Object kills contained descendants when the launcher closes. If the
launcher itself crashes, Windows closes its Job Object handle, while the
durable marker and any remaining ACL/profile state are repaired by the
fail-closed orphan sweep on ORBIT startup; crash cleanup is therefore deferred
until that sweep. Cleanup refuses markers whose paths escape the managed root,
and matches PID plus process creation time before terminating an orphan to
avoid killing a different process after PID reuse.

Alt+M is connected to the shared kill switch; the runner subscribes to it,
cancels active jobs, and rejects new starts while the switch is engaged. The
runner is initialized and swept on application startup. Phase 10d adds the
renderer task card, launch flow, and approval UI, but not diff review or
copy-out. CLI output remains untrusted and is delivered to the renderer only
after main-process sanitization and redaction. No planner or chat-context path
is wired to task output; an explicitly requested summary is the sole model
path and goes through `ContentQuarantine`.

### Isolation setup failure handling

The launcher treats setup failures as refusal, never as a less-restricted
fallback. Before it creates a profile or changes an ACL, path validation,
marker writing, and saved-ACL reads must succeed. Once isolation setup begins,
the task marker is already durable and every failure enters the cleanup path.
That path terminates/closes the Job Object, waits for the process, closes
handles, restores any directory whose ACL grant was attempted, frees the SID,
deletes the AppContainer profile, and removes the marker only when all
cleanup steps succeed. Failed cleanup emits `cleanup.ok: false`, retains the
marker for the startup sweep, and is rejected by the TypeScript runner.

| Windows/API operation                                                                 | Failure handling                                                                                                                                                                              |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GetFileAttributesW` path-component checks                                            | Reject request before profile creation or ACL changes.                                                                                                                                        |
| `whoami.exe` SID lookup for private launcher staging                                  | Abort before launch if the current user SID cannot be resolved.                                                                                                                               |
| `icacls.exe` restriction/reset for private launcher staging                           | Abort launch if read/execute restrictions cannot be installed; cleanup errors are surfaced and never ignored.                                                                                 |
| `CreateAppContainerProfile`                                                           | Reject start before grants; no plain-process fallback.                                                                                                                                        |
| `DirectorySecurity.GetAccessControl` / `SetAccessControl`                             | Reject start; attempted grants are marked for baseline restoration in `finally`.                                                                                                              |
| `CreatePipe` / `SetHandleInformation`                                                 | Reject start; close every pipe handle created so far and clean up profile/ACL state.                                                                                                          |
| `InitializeProcThreadAttributeList` / `UpdateProcThreadAttribute`                     | Reject start; destroy any allocated attribute list and clean up.                                                                                                                              |
| `CreateJobObject` / `SetInformationJobObject`                                         | Reject start; close the job if created, clean up other resources.                                                                                                                             |
| `CreateProcessW`                                                                      | Reject start; free the environment block and clean up.                                                                                                                                        |
| `AssignProcessToJobObject`                                                            | The process is still suspended; attempt job termination, then directly terminate/wait on the process handle if it was not assigned. Report cleanup failure if termination cannot be verified. |
| `GetProcessTimes`                                                                     | Reject start; the assigned job is terminated/closed during cleanup.                                                                                                                           |
| `ResumeThread`                                                                        | Reject start; the still-suspended process is terminated through the job and verified stopped.                                                                                                 |
| `WaitForSingleObject` / `GetExitCodeProcess`                                          | Treat unexpected wait/result failures as errors; terminate/close the job, wait for the process, and retain the marker if cleanup cannot be verified.                                          |
| `TerminateJobObject`                                                                  | Treat failure as isolation cleanup failure; retry in the error path, close the kill-on-close job, and verify process exit.                                                                    |
| `ReadFile` output pipes                                                               | Broken pipe is normal EOF. Any other read failure terminates the job and fails the task.                                                                                                      |
| `CloseHandle`                                                                         | Check each close. A failed job-handle close is followed by another termination attempt; report cleanup failure and retain the marker.                                                         |
| `FreeSid` / `DeleteAppContainerProfile`                                               | Check return values; report cleanup failure and retain the marker for startup recovery.                                                                                                       |
| `OpenProcess` / process-time, terminate, wait, and handle-close calls in orphan sweep | Do not kill on an identity mismatch. If access, identity, termination, wait, or handle close fails, fail the sweep and keep the marker for retry.                                             |

`DeleteProcThreadAttributeList` is a Windows API with no return value, so the
launcher cannot detect a failure from that call. `CloseHandle` of the Job
Object uses `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` as the final containment
fallback. If Windows reports a cleanup failure, the launcher does not emit a
success-shaped cleanup event; the TypeScript runner rejects the task.

### Phase 10c fake-CLI verification report

All integration cases use the locally compiled fake CLI; no real coding CLI,
model request, or paid API was used. All 17 Windows process-runner tests passed:

| Test                                                                          | Result |
| ----------------------------------------------------------------------------- | ------ |
| Outside-workspace write, profile canary read, and CLI bundle write denial     | Pass   |
| Environment secret absent and stdout cap enforced                             | Pass   |
| Timeout terminates a hanging fake CLI                                         | Pass   |
| Normal completion removes profile, SID ACEs, and process                      | Pass   |
| Cancellation terminates a detached grandchild                                 | Pass   |
| Cancellation during write stops further writes; duplicate start rejected      | Pass   |
| Kill switch cancels an active task and blocks a new task                      | Pass   |
| Fake CLI cannot modify its staged executable; staged ACL is read/execute only | Pass   |
| Staged CLI modification is rejected by the pre-launch hash check              | Pass   |
| Source launcher swap does not affect the protected, verified private copy     | Pass   |
| Malformed, oversized, and unknown-field requests are rejected                 | Pass   |
| Launcher hash mismatch fails before task start                                | Pass   |
| AppContainer creation failure fails closed                                    | Pass   |
| DNS, TCP, loopback, and UDP probes                                            | Pass   |
| Reused PID does not match a different process creation time                   | Pass   |
| Native orphan sweep preserves a process with a reused PID                     | Pass   |
| Simulated crash cleanup removes profile and SID ACEs and kills processes      | Pass   |

`npm run typecheck`, `npm run build`, and `npm test` passed in the Phase 10c
validation. The then-current full suite reported 17 files and 143 tests
passed, with one intentional skip for the then-optional live routing
evaluation. That evaluator was retired during the cloud-only cutover; its
captured results remain historical, and current tests use mocked models only.
The Windows-only process-runner suite did not skip any cases on the tested
host.

After the product rename, existing development databases and settings are not
migrated into the new `userData` directory. Startup performs cleanup-only
sweeps of known previous Code Agent state and staging paths: it validates
markers, restores recorded ACLs, terminates only PID/creation-time matches,
removes the previous AppContainer profiles, and deletes verified launcher and
CLI staging directories. It does not import task history or database contents.

At the time of this historical Phase 10c report, `npm run lint` also reported
an unused router parameter and Prettier warnings. The router has since been
updated under the approved provider-neutral interface change; this report does
not describe current lint status.

## Phase 10d: Code Agent task card and output

The Code Agent screen detects CLIs but enables starts only for an
`offline-capable` adapter. In this phase the registered CLIs are
network-required or configuration-dependent, so the real start button stays
disabled until an offline adapter is available. Tests use a fake adapter and
runner; no real CLI, model request, or paid API is used.

Starting a task takes the project folder and task text from the user's own
form. The Tier 3 approval card shows the CLI name, verified executable path,
exact argument list, source folder, task workspace, limits, and current network
status. Workspace copying and CLI execution occur only after approval. The
task card reports queued, running, cancelling, finished, failed, or killed,
elapsed time, timeout, output cap, memory cap, AppContainer status, workspace,
and network status. Cancel acts on one task. Kill All calls the same main
process kill-switch path as Alt+M.

Each output stream is decoded and sanitized in the main process before it can
cross IPC. ANSI/CSI and OSC terminal sequences, terminal-title sequences,
control characters, bidi overrides, and zero-width characters are removed;
key-shaped strings and private-key blocks are redacted. Lines exceeding
16,384 characters are omitted. The main process batches output at no more than
16 KiB every 50 ms and retains at most 512 KiB per task. The renderer applies
defensive sanitization/redaction again, then keeps at most 1,000 lines and
512 KiB and virtualizes the visible list. React renders the output as text
nodes only; it does not interpret Markdown or HTML or create clickable links.
The card labels all output untrusted and reports launcher-cap truncation.

The normal task-history table stores metadata only. Output persistence is off
by default; when the user explicitly opts in, only redacted output is stored.
An explicit summary request sanitizes and redacts the retained output again,
then sends it to `ContentQuarantine`; the displayed result is labelled
**“AI summary of untrusted output”**. Raw output is never sent to the router,
planner, or conversation history.

Policy rechecks kill-switch state immediately after an approval resolves and
again after the `started` audit entry, immediately before executing the action.
The task cancellation predicate is checked at both points as well; the final
kill-switch check takes precedence. If the task is cancelled before the
approval card is created, the policy audit records `outcome:
approval-denied`, `denialReason: cancelled` (and may include the preceding
`approval-requested` entry if cancellation races card creation). These entries
contain action/task metadata and the action hash, never parameters. If a
cancellation predicate throws, execution is denied with `policy_error`.

Focused tests cover ANSI/OSC and title stripping, bidi/zero-width/control
characters, key redaction, 10 MiB output and overlong lines, HTML/script text,
bounded virtualized rendering, component status and cancellation behavior,
Tier 3 approval before workspace creation, cancellation before approval,
redacted IPC output, metadata-only persistence, explicit quarantined summary,
and the task-service boundary from router/planner/chat APIs.

Not implemented in this phase: source copy-out, one-click revert, and a
production offline CLI adapter. Task output is
in-memory unless the user opts in to redacted persistence. A real offline CLI
start has therefore not been verified by this UI phase; the restricted
launcher is separately covered by the Phase 10c fake-CLI report above.

### Phase 10d validation

On the same Windows 11 build described above, `npm run typecheck`, `npm run
build`, and `npm test` passed. `npm run dev` built the main and preload
processes, started the renderer server, and returned HTTP 200; the temporary
dev process was stopped afterward. The UI was not manually exercised. The
final full suite reported 21 test files and
160 tests passed, with one intentional skip for the then-optional live
routing evaluation. That evaluator was retired during the cloud-only cutover;
its captured results remain historical and are not an active test dependency.
The new Code Agent tests have no skips. Targeted ESLint over the changed Code
Agent and policy files passed.

## Development fake CLI and saved-output deletion

`npm run dev` compiles the local fake CLI and sets `ORBIT_DEV_FAKE_CLI=1`.
The development-only button is exposed only when the app is unpackaged and that
explicit flag is present; packaged builds reject the IPC request as well. Its
fixed modes cover injection-like output, 10 MiB output, one long line, hangs,
detached children, and writes during cancellation. Every mode goes through the
normal Tier 3 approval, restricted runner, sanitization, output buffer, and
cleanup path. It makes no model or paid API calls and accepts no renderer-built
CLI arguments.

The Code Agent screen can delete saved output for a finished task or clear all
task history. Both operations use trusted-sender IPC; clearing history is
refused while any task is active. Turning output persistence off writes
`NULL`, not the previous value. Before a successful deletion returns, the
store enables SQLite `secure_delete`, truncates the WAL checkpoint, runs
`VACUUM`, and checkpoints again. Tests reopen and scan the database and any
sidecar files to confirm deleted output bytes are absent.

### Latest validation

On this Windows 11 machine, `npm run build:fake-cli`, `npm run build`,
`npm test`, changed-file ESLint, and changed-file Prettier checks passed.
The full suite reported 22 test files, 164 passed, and one existing intentional
skip for the then-optional live routing evaluation. That evaluator was retired
during the cloud-only cutover; the renderer was not manually exercised.

## Phase 10e commit 1: diff review

The current review path compares the task workspace to the snapshot captured
while copying it. It never invokes Git or sends diff content to an AI provider.
The diff is serialized as
`orbit-code-agent-diff-v1`: paths are sorted deterministically, text hashes and
sizes normalize CRLF/CR to LF, mode bits and rename pairs are explicit, and
binary entries are represented by raw SHA-256 hashes and sizes. The canonical
hash is independent of page order. Commit 1 initially recorded review
acknowledgment only; commit 2 now binds that exact hash into a separate
single-use Tier 3 copy-out approval.

Review rejects more than 500 changed paths, more than 2 MiB of rendered text,
or any changed file above 5 MiB. Oversized reviews are rejected, never
truncated or paginated as if complete. `.git` metadata, including
`.git/hooks`, is excluded. Symlinks/junctions, hard links, non-regular files,
case-only collisions, stale source snapshots, and ambiguous Windows paths
fail closed. Filename characters that are non-ASCII, control, or bidi are
shown as visible escapes; diff text escapes controls/ANSI and bidi characters
and redacts key-shaped strings. Risk flags cover package lifecycle scripts,
lockfiles, CI workflows, `.husky`, VS Code task/launch files, `.npmrc`,
`.gitattributes`, `.gitmodules`, Dockerfiles, Makefiles, scripts, executables,
mode changes, and key-shaped additions. Every review approval is Tier 3 and
must be made through the on-screen approval card; voice approval is not
available.

The renderer shows plain-text pages in sequence and keeps the review-approval
button disabled until each page has been rendered and acknowledged by the
main process. This acknowledgment supports the intended UI flow but is not
proof that a human read the page; a compromised renderer can request page
acknowledgments. The ordinary Tier 3 approval remains a separate explicit
on-screen action. Review snapshots and pages are in memory for the current
app session; historical tasks from a previous launch cannot be reviewed.
There is no AI diff summary in this commit. Any future AI summary must pass
through `ContentQuarantine` and carry an untrusted-content label.

### Phase 10e commit 2: transactional copy-out and recovery

`CodeAgentCopyOutTransactions` stores a journal and preimage backups under
`userData/code-agent-transactions`. On Windows it resolves the current user SID
and uses `icacls` to remove inherited ACLs and grant that account full access;
failure to create the ACL fails closed. Each transaction folder receives the
same restriction. Backups are made only after the Tier 3 approval succeeds and
are hash-verified before the journal can enter `prepared`.

The approval includes the canonical diff hash, snapshot hash, transaction UUID,
and `preimageSetHash` (the sorted changed paths, preimage SHA-256 values, and
preimage modes). ORBIT recomputes the plan after approval, then rechecks each
target's content hash and mode immediately before applying it. A mismatch
rejects the transaction before writing. New or modified files are written to a
same-directory temporary file, flushed, hash-verified, and atomically renamed.
Approved deletions move the verified source file to the Windows Recycle Bin
through the injected recycle operation. The preimage backup remains in the
transaction journal for 30 days. A recycle failure aborts copy-out and rolls
back from that backup; there is no permanent-delete fallback. If the process
crashes after recycling but before the journal records the file as applied,
the `applying` journal causes startup recovery to restore the preimage. Emptying
the Recycle Bin does not remove or invalidate the journal backup. Renames are
represented as the corresponding deleted and added paths in the transaction
plan.

Apply and revert approval details are plain-text, one line per affected file.
Paths longer than 1,024 characters (including their safely escaped display
form) are rejected before approval. The details size cap is derived from 500
maximum-length lines; the card paginates these lines and requires every page to
be visited before approval.

The persisted copy-out states are `prepared`, `applying`, `applied`, and
`rolled_back`.
The journal and all preimages are durable before the first source change. An
ordinary partial failure or kill-switch cancellation stops subsequent writes
and restores verified preimages; a simulated/process crash leaves `applying`
for startup recovery. Startup recovery runs before the Code Agent accepts tasks.
It restores only files still matching either the approved postimage or the
preimage, and fails closed if it finds an unrelated external edit. Completed backups are retained for 30 days; the later revert phase expires
backup bytes but preserves transaction metadata so the UI can report
`expired` or `reverted`.

Hash-chained audit actions record only `transactionHash`, `diffHash`, and
`preimageSetHash`; they contain no filenames, file contents, or backup bytes.

Focused fake-CLI coverage is in
`tests/code-agent/copy-out-transaction.test.ts`:

- `recovers the preimage after a simulated crash during apply on startup`
- `moves an applied deletion to Recycle Bin and restores it from backup after the bin is emptied`
- `rolls back a deletion if Recycle Bin handling fails`
- `recovers a deleted preimage after a crash between recycling and journal recording`
- `rolls back all preimages when file 7 of 12 fails`
- `rolls back on cancellation between file writes`
- `rejects a stale source edited after approval before writing any file`
- `revalidates the destination after a junction is swapped in following validation`
- `retains transaction metadata after expiring its preimage backups`
- `applies the current-user ACL to the transaction root and each transaction folder`

Tier 3 approval races, duplicate approval, and cancellation before a delayed
approval response are tested in `tests/code-agent/task-service.test.ts`.

Windows does not provide a complete guarantee against a hostile process racing
the final path check and filesystem operation through a reparse-point swap.
The implementation revalidates at each write boundary and the junction-swap
test covers the post-validation/pre-write window, but Node's path-based file
APIs do not provide directory-handle-relative atomic operations here. File and
journal flushes also cannot guarantee survival of every storage-controller or
power-loss failure.

### Phase 10e commit 3: conflict-safe user-facing revert

The Code Agent screen lists applied transactions with per-file `available`,
`conflict`, `expired`, or `reverted` states. Revert first hashes every current
file and mode. Any mismatch returns the complete conflict list and no source
file is changed. The single-use Tier 3 approval binds the transaction UUID to
the hash of the complete current file set; the source is rechecked before
staging and immediately before every replacement or Recycle Bin operation.

The approval card lists every affected path and explicitly lists newly added
files that will be moved to the Windows Recycle Bin. ORBIT uses Electron's
`shell.trashItem`; if recycling fails, it does not fall back to permanent
deletion. Instead it restores the applied post-copy state and reports the
failure.
Approval details are one compact plain-text line per file, with paths limited
to 1,024 characters. The list is paginated and every page must be visited
before approval.

Before reverting any source file, ORBIT snapshots and verifies every
post-copy file under the same ACL-restricted transaction directory. The
journal records `reverting` before source changes. Cancellation, ordinary
partial failure, or startup recovery rolls forward to the applied post-copy
state using those snapshots; if recovery finds unrelated content, it stops
and fails closed rather than overwriting it. Successful completion records
`reverted`. `reverted` history metadata remains visible after backup expiry;
applied transactions become `expired` when their 30-day preimage backups are
removed.
Existing version-1 copy-out journals remain readable and are upgraded to the
version-2 journal shape when next written.

Revert audit events continue to contain only `transactionHash`, `diffHash`,
and `preimageSetHash`. The display paths are escaped text, not Markdown or
HTML. The Tier 3 approval is on-screen only; no voice route can approve it.
The app's path checks reduce junction/reparse-point races, but Node's
path-based operations cannot guarantee safety against a hostile same-user
process racing a final filesystem check. A Recycle Bin failure is fail-closed;
no permanent-delete fallback is provided.

Focused fake-CLI tests in `tests/code-agent/copy-out-transaction.test.ts`
cover:

- `reverts a clean transaction and moves newly added files to the Recycle Bin`
- `reports all source conflicts and changes nothing before revert`
- `rejects a stale hash-bound revert before changing any source file`
- `refuses revert after the preimage backup retention period expires`
- `rejects a second revert after the transaction was reverted`
- `rolls forward to the applied state when Alt+M cancels during revert`
- `rolls forward an interrupted revert during startup recovery`

The task-service test verifies that the approval is Tier 3, hash-bound, and
lists new files for recycling; it also checks that a pending revert cannot be
duplicated and that the kill switch cancels an outstanding approval. The
renderer component test checks all four states and plain-text filename
rendering.
