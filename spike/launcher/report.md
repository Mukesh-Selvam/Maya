# Launcher spike report

**Run date:** 2026-12-03  
**Windows tested:** Windows 11 Home Single Language, 26H2, x64, version
10.0.26300.9974, build 26300.9974 (`CurrentBuild=26300`, `UBR=9974`).  
**Compiler:** .NET Framework x64 `csc.exe`, version 14.8.10001.0. Visual
Studio C++ Build Tools and the Windows SDK were not installed, so this
standalone harness uses C# with direct Win32 P/Invoke instead of the proposed
C++ toolchain. The executable was built under `%TEMP%` and removed after the
run.

| Stage | Result | What was verified |
| --- | --- | --- |
| 1 — Job Object | **PASS** | Fake CLI created suspended, assigned to a job, then resumed. Job used `KILL_ON_JOB_CLOSE`, a 128 MiB per-process commit limit, and no breakaway flags. Closing the job killed the CLI, detached child, and detached grandchild; an explicit `CREATE_BREAKAWAY_FROM_JOB` attempt failed with `ERROR_ACCESS_DENIED` (5). With active-process limit 2, creating a third process was blocked with `ERROR_NOT_ENOUGH_QUOTA` (1816). Memory allocation stopped at 112 MiB with Win32 error 1455. |
| 2 — AppContainer | **PASS** | A profile with zero capabilities was used. The fake CLI could write in the ACL-granted workspace, could not read a planted user-profile canary, and could not connect to a loopback listener. The host process successfully connected to the same listener as a control; the AppContainer attempt timed out after 3 seconds. |
| 3 — Defender and SmartScreen | **PARTIAL** | Defender was enabled with real-time protection enabled (signature version `1.463.572.0`). Its custom scan completed with no detections reported, and the executable ran. The executable was unsigned (`NotSigned`) and had no Mark of the Web. Starting the local, unmarked probe through ShellExecute exited with code 0; no blocking prompt was observed. No SmartScreen values were set at the three queried registry locations. |

## What this does not prove

- The AppContainer test proves denial for this one user-profile file and one
  loopback connection, plus write access to the chosen workspace. It does not
  exhaustively test every filesystem object or prove that the workspace is
  the only path an AppContainer can read; Windows still exposes system/runtime
  files needed to start processes.
- The network probe was loopback-only. No external destination was contacted.
  The profile was created with no network capability, but this run does not
  test every network API, protocol, or Windows policy configuration.
- SmartScreen's internet-origin/reputation behavior was **not proven**: the
  locally compiled executable had no Mark of the Web, and the run did not
  simulate a downloaded file or bypass any warning. Missing values at the
  queried registry locations do not establish whether a managed policy or
  cloud reputation decision would warn on another machine.
- Defender results describe this machine, signature state, and one custom
  scan. They do not predict detections on other Defender versions or
  enterprise policies.
- This was one run on one Windows build. It does not prove behavior across
  Windows releases, under nested/managed jobs, or under enterprise
  application-control policy. It does not establish a production signing or
  update process.
- The harness is not a production launcher: it has no Orbit integration,
  protocol, environment allowlist, output streaming, or release packaging.
  The proposed native C++ build and signing evaluation remain outstanding.

## Scope and reproducibility

The source and runner are in this folder:
[README](README.md), [C# harness](LauncherSpike.cs), and
[PowerShell runner](run-spike.ps1). Run it with
`.\spike\launcher\run-spike.ps1` from the repository root. It creates a
temporary AppContainer profile, workspace, profile canary, listener, fake
processes, and build directory, then removes them. It does not call a cloud
service and is not wired into Orbit.
