# Maya restricted launcher

The launcher is a standalone x64 Windows executable. It is not a general
command runner: Maya sends one JSON request on stdin, and the launcher
independently validates task paths, argument arrays, environment values, and
resource limits before creating an AppContainer and Job Object. It emits
newline-delimited JSON events and never accepts a shell command string.

## Reproducible build

Requirements:

- Windows x64
- The inbox .NET Framework x64 `csc.exe` at
  `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
- Compiler file version beginning with `14.8.10001.0`
- PowerShell 5.1 or later

From the Maya project root, run:

```powershell
npm run build:launcher
```

The script compiles `MayaLauncher.cs` to `build/native/MayaLauncher.exe`,
normalizes the PE timestamp and compiler-generated module identifier, then
checks the SHA-256 against `PINNED_LAUNCHER_SHA256` in
`src/main/tools/code-agent/process-runner.ts`. That constant is compiled into
the Electron main-process bundle; there is no loose hash file. A missing or
different compiler, unexpected PE layout, or hash mismatch stops the build.
Changing the pin requires changing main-process source and rebuilding Maya.

The currently reviewed digest is
`6861c1ea06ffcd01c9293a2d35acb56c78d15cdc6c71d0a9d692d90a5e0ff1c7`.
Reproducibility was verified twice with compiler `14.8.10001.0` on Windows
build `10.0.26300.9974`. The executable is unsigned; the normalization is not
a substitute for code signing or a protected installation path.

## Packaging

`npm run build` builds the launcher before the Electron app. Windows packaging
places it at `resources/native/launcher/MayaLauncher.exe`; the main process
copies it into a unique Maya-managed staging directory, checks the copy's
pinned SHA-256, applies a read/execute-only directory ACL, and launches that
copy. Development uses `build/native/MayaLauncher.exe`.

## Protocol and safety properties

For `run`, stdin begins with one JSON object containing an absolute executable
path, argument array, workspace and CLI paths, environment allowlist and
values, and bounded time/output/memory/process limits. The executable must be
inside the staged CLI root; both that root and the workspace must be under the
Maya-managed root and must not overlap. The child starts suspended, receives a
zero-capability AppContainer token, is assigned to a Job Object, and only then
resumes. The AppContainer SID receives modify access to the workspace and
read/execute access to the CLI bundle. Stdout/stderr are emitted as base64
chunks under independent byte limits.

For `sweep`, the launcher validates persisted cleanup markers, confines every
path to the managed root, matches PID and process creation time before killing
an orphan, restores saved directory ACLs, deletes the AppContainer profile,
and removes the marker only after successful cleanup. Any malformed or
unrecoverable marker makes the sweep fail closed.

The tested Windows build denied the fake CLI's planted profile-file read and
DNS, TCP, loopback, and UDP probes. This is not a proof that all read-only
system paths or all brokered/network APIs are inaccessible. AppContainer
does not provide an exclusive-workspace claim here. Crash-time ACL/profile
repair is performed by the next startup sweep, while Job Object
kill-on-close handles contained processes when the launcher exits.
