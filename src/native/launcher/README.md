# ORBIT restricted launcher

The launcher is a standalone x64 Windows executable. It is not a general
command runner: ORBIT sends one JSON request on stdin, and the launcher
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

From the ORBIT project root, run:

```powershell
npm run build:launcher
```

The script compiles `OrbitLauncher.cs` to `build/native/OrbitLauncher.exe`.
This inbox compiler rejects `/deterministic` and `/pathmap`; the script instead
normalizes the emitted PE timestamp, module ID, and compiler-generated
`PrivateImplementationDetails` ID. It zeros the four-byte COFF timestamp, then
sets the module ID from the first 16 bytes of SHA-256 over the compiler version,
a newline, and the exact source bytes. It replaces the sole
`<PrivateImplementationDetails>{GUID}` string with a GUID derived from the
first 16 bytes of SHA-256 over the compiler version, a domain-separation line,
and those same source bytes. The GUID version/variant bits are set before
writing. The script reloads the resulting assembly, checks its entry point,
module ID, and implementation-details type, and only then hashes the exact
output executable. That hash is checked against both
`src/native/launcher/pinned.sha256` and
`PINNED_LAUNCHER_SHA256` in `src/main/tools/code-agent/process-runner.ts`. The
constant is compiled into the Electron main-process bundle. A missing or
different compiler, unexpected PE layout, invalid patched assembly, or hash
mismatch stops the build. Windows packaging copies this same
`build/native/OrbitLauncher.exe` file to `resources/native/launcher/OrbitLauncher.exe`;
no separate launcher binary is generated for packaging. Changing the pin
requires updating both locations and rebuilding ORBIT.

The currently reviewed digest is
`02c02691e267345c737d6be32003fa821324eb7d27d768c9318d40bec77abf23`.
Reproducibility was verified twice with compiler `14.8.10001.0` on Windows
build `10.0.26300.9974`. The executable is unsigned; the normalization is not
a substitute for code signing or a protected installation path.

## Packaging

`npm run build` builds the launcher before the Electron app. Windows packaging
places it at `resources/native/launcher/OrbitLauncher.exe`; the main process
copies it into a unique ORBIT-managed staging directory, checks the copy's
pinned SHA-256, applies a read/execute-only directory ACL, and launches that
copy. Development uses `build/native/OrbitLauncher.exe`.

## Protocol and safety properties

For `run`, stdin begins with one JSON object containing an absolute executable
path, argument array, workspace and CLI paths, environment allowlist and
values, and bounded time/output/memory/process limits. The executable must be
inside the staged CLI root; both that root and the workspace must be under the
ORBIT-managed root and must not overlap. The child starts suspended, receives a
zero-capability AppContainer token, is assigned to a Job Object, and only then
resumes. The AppContainer SID receives modify access to the workspace and
read/execute access to the CLI bundle. Stdout/stderr are emitted as base64
chunks under independent byte limits.

For `sweep`, the launcher validates persisted cleanup markers, confines every
path to the managed root, matches PID and process creation time before killing
an orphan, restores saved directory ACLs, deletes the AppContainer profile,
and removes the marker only after successful cleanup. Any malformed or
unrecoverable marker makes the sweep fail closed.
It recognizes both the current profile prefix and the exact former prefix for
cleanup records created before the product rename.

The tested Windows build denied the fake CLI's planted profile-file read and
DNS, TCP, loopback, and UDP probes. This is not a proof that all read-only
system paths or all brokered/network APIs are inaccessible. AppContainer
does not provide an exclusive-workspace claim here. Crash-time ACL/profile
repair is performed by the next startup sweep, while Job Object
kill-on-close handles contained processes when the launcher exits.
