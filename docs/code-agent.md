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
shell would turn user input into shell syntax. The eventual runner must invoke
the resolved native executable with an argument array and `shell: false`.
Adding a supported CLI means adding one adapter module implementing
`CodeCliAdapter` and registering it in `cli-detection.ts`; adapters construct
argument arrays from the user's own message, never from quarantined content.

Offline-only operation is the target for the first runner. A CLI marked
`network-required` or `configuration-dependent` is not eligible for automatic
execution. Cloud CLIs and user-profile authentication are a later explicit
opt-in. Until network enforcement is proven, their approval card must state
**“network allowed, destination not restricted”**. Maya will not copy vault
keys into a CLI environment. A CLI that needs login must ask the user to use
that CLI's own login flow; Maya must not supply credentials or forward an
interactive login prompt as an instruction to another model.

## Workspace preparation

Each task receives a UUID-named directory under Maya's controlled workspace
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
reparse point. Maya validates the opened handle and resolved path before
reading, and the junction-swap test must fail closed, but this is not an
OS-level no-follow guarantee. A native `FILE_FLAG_OPEN_REPARSE_POINT` helper
would be needed to make that guarantee; it is outside this phase.

Default limits are three concurrent tasks, 512 MiB and 10,000 files per
workspace, 16 MiB per copied file, and 14-day retention. Maya removes
well-formed orphan workspaces on startup and expires finished workspaces after
retention. The byte limit is checked while copying and can be rechecked by the
manager; it is **not** a hard disk quota and cannot stop a later process from
writing more data. Hard quotas, active process accounting, and robust orphan
termination depend on the not-yet-approved process-isolation phase.

## Change control and operations still to wire

When copy-out is implemented, it must use the existing policy engine's
hash-bound, single-use approval primitive. The approval is for the hash of the
exact diff; Maya must recompute and compare it immediately before copying.
Never copy `.git`, hooks, or config. Changes to package scripts, CI workflows,
lockfiles, executable files, and scripts must be conspicuously flagged. Diff
content is rendered as plain text, not HTML or Markdown.

The future task card must show the exact CLI, resolved executable, arguments,
and user-authored prompt verbatim. It must treat every output byte as untrusted,
redact key-shaped text, and send content through the existing quarantine path;
raw output must never reach the planner. Start, approval, denial, cancel, and
copy-out audit events must store only the diff hash, not secrets or raw output.
Alt+M must cancel all tasks and terminate their process trees. None of these
runtime behaviors is implemented by this foundation phase.

## Windows guarantees and limitations

- The application rejects common unsafe Windows path forms and checks existing
  components for reparse points, but filesystem checks have a time-of-check /
  time-of-use race. A later runner must minimize it and execute only within a
  separately isolated task workspace.
- Application-level file and byte checks are not a Windows disk quota.
- This phase does not enforce network denial, contain child processes, provide
  Job Objects/AppContainer isolation, or guarantee cleanup of a process that
  escapes its parent. Offline-only is therefore a policy target, not a proven
  OS-level network boundary.
- Native CLI versions are intentionally unknown because detection does not
  execute the program. Npm package versions come from static manifests.
- Credential-name and content scanning is defense in depth, not proof that all
  secrets have been found. The exclusion report is part of the task review.
