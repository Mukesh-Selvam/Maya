# Windows launcher spike

This folder is standalone and is not imported, built, or invoked by Orbit.
`LauncherSpike.cs` contains only the fake processes and Win32 tests;
`run-spike.ps1` compiles it into a unique temporary directory, runs the three
stages, prints Defender/SmartScreen observations, then removes that directory.

Run from PowerShell:

```powershell
.\spike\launcher\run-spike.ps1
```

The runner requires Windows PowerShell/.NET Framework x64 `csc.exe`, Windows
Defender cmdlets for the Defender scan, and the Windows userenv/ACL APIs for
AppContainer setup. It makes no cloud requests. The AppContainer network test
uses only a loopback listener controlled by the parent process.

The original proposal selected C++ with Visual Studio Build Tools and the
Windows SDK. Those tools were absent on the test machine, so this spike uses
C# with direct Win32 P/Invoke and the installed .NET Framework compiler. It
tests the operating-system APIs but is not a production launcher or a
replacement for a native C++ packaging/signing evaluation.
