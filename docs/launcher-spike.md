# Native launcher spike proposal

**Status:** the production helper remains a proposal and is not wired into
ORBIT. A standalone experiment now lives in
[`spike/launcher`](../spike/launcher/README.md); its test results and limits
are recorded in [the spike report](../spike/launcher/report.md).

## Goal

Determine whether a small Windows-native helper can give ORBIT reliable process
tree containment and an AppContainer boundary for a future offline Code Agent
runner. The spike must not launch a real coding model or use a cloud account.
Use only a purpose-built fake executable and temporary test directories.

## Language and toolchain

Use a minimal C++ helper built with the Visual Studio 2022 C++ Build Tools and
the Windows 11 SDK for a production helper. C++ is proposed because the
required Job Object, `STARTUPINFOEX`, process creation, and AppContainer APIs
are first-class Win32 interfaces and have mature headers and diagnostics. Keep
the helper small and out-of-process; define a versioned, length-bounded
request/response protocol with explicit executable path, argv array, working
directory, environment, and timeouts. Do not accept shell command strings.

The standalone experiment used C# with direct Win32 P/Invoke and the installed
.NET Framework compiler because MSVC and the Windows SDK were absent on the
test machine. This proves selected API behavior on that machine only; it does
not replace the proposed C++ build or establish production readiness.

## What the spike must prove

1. Create a Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`;
   create the fake process suspended, assign it to the job before resuming it,
   and demonstrate that ORBIT can cancel the full descendant tree, including a
   child that attempts to detach.
2. Stream bounded stdout/stderr without deadlock; enforce wall-clock timeout
   and cancellation; demonstrate output caps and clean exit reporting.
3. Create and launch the fake process in an AppContainer with no network
   capability and only the explicitly granted temporary workspace access.
4. Prove the fake process cannot read a planted parent-process environment
   secret, write outside the workspace, access the network, or persist a child
   after cancellation.
5. Demonstrate predictable behavior under process creation failure, helper
   crash, ORBIT shutdown, and malformed or oversized protocol input.
6. Record Defender/SmartScreen behavior for unsigned local builds and the
   signing requirements for a distributable helper. Do not bypass security
   prompts or weaken Defender.

## Go/no-go criteria

**Go** only if all containment tests pass repeatedly on a clean Windows 11
machine, AppContainer denies network and out-of-workspace access, cancellation
kills all descendants, and the protocol remains argv-only with bounded input
and output. The signed release path, helper updates, integrity checks, and
failure behavior must also be understood.

**No-go** if assignment-to-job can race with child creation, a descendant
survives cancellation, network or filesystem denial cannot be demonstrated,
the helper needs a shell, secrets reach its environment, or Defender/signing
requirements make safe distribution impractical. In a no-go result, do not
advertise a sandbox; keep Code Agent execution disabled pending a different
isolation design.

## Defender and signing risk

An unsigned custom native helper can trigger Defender, SmartScreen, or
enterprise application-control warnings, especially when it creates restricted
processes or uses AppContainer capabilities. Signing may require a trusted
code-signing certificate and operational key protection; signing improves
publisher attribution but is not itself a security boundary. The spike records
the actual warnings and signing workflow on supported Windows versions. It
must not use exclusions, reputation workarounds, or test-signing as a proposed
production solution.
