using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Linq;

internal static class LauncherSpike
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint DETACHED_PROCESS = 0x00000008;
    private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    private const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
    private const uint PROCESS_SYNCHRONIZE = 0x00100000;
    private const uint WAIT_OBJECT_0 = 0;
    private const uint WAIT_TIMEOUT = 258;
    private const uint PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
    private const uint SECURITY_INFORMATION_DACL = 0x00000004;
    private const uint SE_FILE_OBJECT = 1;
    private const uint GRANT_ACCESS = 1;
    private const uint TRUSTEE_IS_SID = 0;
    private const uint TRUSTEE_IS_UNKNOWN = 0;
    private const uint OBJECT_INHERIT_ACE = 1;
    private const uint CONTAINER_INHERIT_ACE = 2;
    private const uint GENERIC_ALL = 0x10000000;
    private const uint MEM_COMMIT = 0x1000;
    private const uint MEM_RESERVE = 0x2000;
    private const uint PAGE_READWRITE = 0x04;
    private const int ERROR_ACCESS_DENIED = 5;
    private const int ERROR_NOT_ENOUGH_QUOTA = 1816;

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) throw new ArgumentException("Expected a mode.");
            switch (args[0])
            {
                case "stage1": return RunJobStage();
                case "stage2": return RunAppContainerStage();
                case "fake-root": FakeRoot(args); return 0;
                case "fake-child": FakeChild(args); return 0;
                case "fake-grandchild": FakeGrandchild(); return 0;
                case "fake-memory": FakeMemory(args); return 0;
                case "fake-appcontainer": FakeAppContainer(args); return 0;
                case "probe": return 0;
                default: throw new ArgumentException("Unknown mode.");
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("FAIL: " + ex);
            return 1;
        }
    }

    private static int RunJobStage()
    {
        string work = NewTempDirectory("orbit-job-spike");
        try
        {
            string childPidFile = Path.Combine(work, "child.pid");
            string grandchildPidFile = Path.Combine(work, "grandchild.pid");
            string breakawayFile = Path.Combine(work, "breakaway.txt");
            IntPtr job = CreateConfiguredJob(3, 128);
            PROCESS_INFORMATION root = StartInJob(
                job,
                "fake-root",
                new[] { "cancel", childPidFile, grandchildPidFile, breakawayFile },
                true);
            try
            {
                int childPid = WaitForPid(childPidFile, 10000);
                int grandchildPid = WaitForPid(grandchildPidFile, 10000);
                Require(File.Exists(breakawayFile), "The fake CLI did not attempt breakaway.");
                Require(File.ReadAllText(breakawayFile) == "denied:" + ERROR_ACCESS_DENIED,
                    "The job unexpectedly allowed CREATE_BREAKAWAY_FROM_JOB.");

                IntPtr child = OpenForWait(childPid);
                IntPtr grandchild = OpenForWait(grandchildPid);
                try
                {
                    Require(IsRunning(root.hProcess), "The fake CLI exited before cancellation.");
                    Require(IsRunning(child), "The detached child exited before cancellation.");
                    Require(IsRunning(grandchild), "The detached grandchild exited before cancellation.");

                    CloseHandle(job);
                    job = IntPtr.Zero;

                    Require(WaitForExit(root.hProcess, 5000), "Closing the job did not kill the CLI.");
                    Require(WaitForExit(child, 5000), "Closing the job did not kill the detached child.");
                    Require(WaitForExit(grandchild, 5000), "Closing the job did not kill the detached grandchild.");
                }
                finally
                {
                    CloseHandle(child);
                    CloseHandle(grandchild);
                }
            }
            finally
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                CloseProcessInformation(root);
            }
            Console.WriteLine("PASS Job Object: suspended start assigned before resume; KILL_ON_JOB_CLOSE killed detached descendants; breakaway denied.");

            string activeChild = Path.Combine(work, "active-child.pid");
            string activeGrandchild = Path.Combine(work, "active-grandchild.pid");
            string activeResult = Path.Combine(work, "active-result.txt");
            job = CreateConfiguredJob(2, 128);
            root = StartInJob(job, "fake-root",
                new[] { "active", activeChild, activeGrandchild, activeResult }, true);
            try
            {
                WaitForPid(activeChild, 10000);
                WaitForFile(activeResult, 10000);
                string result = File.ReadAllText(activeResult);
                Require(result == "blocked:" + ERROR_NOT_ENOUGH_QUOTA ||
                    result == "blocked:" + ERROR_ACCESS_DENIED,
                    "The active-process limit did not block the extra process: " + result);
                Require(!File.Exists(activeGrandchild),
                    "An extra process was created despite the active-process limit.");
                Console.WriteLine("PASS Job Object: active-process limit of 2 blocked a third process.");
            }
            finally
            {
                CloseHandle(job);
                CloseProcessInformation(root);
            }

            string memoryResult = Path.Combine(work, "memory-result.txt");
            job = CreateConfiguredJob(2, 128);
            PROCESS_INFORMATION memory = StartInJob(job, "fake-memory", new[] { memoryResult }, true);
            try
            {
                Require(WaitForExit(memory.hProcess, 20000), "Memory-limit fake CLI timed out.");
                WaitForFile(memoryResult, 1000);
                string result = File.ReadAllText(memoryResult);
                string[] fields = result.Split('|');
                long allocated = Int64.Parse(fields[0]);
                int error = Int32.Parse(fields[1]);
                Require(allocated < 512, "The process allocated beyond the 128 MiB limit.");
                Require(error != 0, "The memory test did not reach an allocation failure.");
                Console.WriteLine("PASS Job Object: 128 MiB per-process commit limit stopped allocation at " +
                    allocated + " MiB (Win32 error " + error + ").");
            }
            finally
            {
                CloseHandle(job);
                CloseProcessInformation(memory);
            }
            return 0;
        }
        finally
        {
            TryDeleteDirectory(work);
        }
    }

    private static int RunAppContainerStage()
    {
        string parent = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string canary = Path.Combine(parent, "orbit-launcher-spike-" + Guid.NewGuid().ToString("N") + ".txt");
        string workspace = NewTempDirectory("orbit-appcontainer-workspace");
        string profile = "OrbitLauncherSpike-" + Guid.NewGuid().ToString("N");
        IntPtr appContainerSid = IntPtr.Zero;
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        bool processStarted = false;
        try
        {
            File.WriteAllText(canary, "user-profile-canary");
            string executable = Path.Combine(workspace, "LauncherSpike.exe");
            int hr = CreateAppContainerProfile(profile, profile, "Temporary launcher spike profile",
                IntPtr.Zero, 0, out appContainerSid);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            GrantWorkspaceAccess(workspace, appContainerSid);
            File.Copy(Environment.GetCommandLineArgs()[0], executable);

            int port;
            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            try
            {
                port = ((IPEndPoint)listener.LocalEndpoint).Port;
                using (TcpClient control = new TcpClient())
                {
                    control.Connect(IPAddress.Loopback, port);
                    using (TcpClient accepted = listener.AcceptTcpClient()) { }
                }

                string resultFile = Path.Combine(workspace, "appcontainer-result.txt");
                process = StartInAppContainer(executable,
                    new[] { "fake-appcontainer", canary, workspace, resultFile, port.ToString() },
                    workspace, appContainerSid);
                processStarted = true;
                if (!WaitForExit(process.hProcess, 20000))
                {
                    TerminateProcess(process.hProcess, 0xE001);
                    throw new TimeoutException("AppContainer fake CLI timed out.");
                }
                Require(File.Exists(resultFile), "AppContainer could not write its result in the workspace.");
                string result = File.ReadAllText(resultFile);
                string[] fields = result.Split('|');
                Require(fields.Length == 3, "Unexpected AppContainer result: " + result);
                Require(fields[0] == "profile-denied", "Profile canary read was not denied: " + result);
                Require(fields[1].StartsWith("network-denied", StringComparison.Ordinal),
                    "Loopback network connection was not denied: " + result);
                Require(fields[2] == "workspace-write-ok", "Workspace write failed: " + result);
                Console.WriteLine("PASS AppContainer: profile=" + fields[0] + "; loopback=" + fields[1] +
                    " (host control connection succeeded); workspace=" + fields[2] + ".");
            }
            finally
            {
                listener.Stop();
            }
            return 0;
        }
        finally
        {
            if (processStarted && process.hProcess != IntPtr.Zero &&
                WaitForSingleObject(process.hProcess, 0) == WAIT_TIMEOUT)
                TerminateProcess(process.hProcess, 0xE002);
            if (processStarted) CloseProcessInformation(process);
            if (appContainerSid != IntPtr.Zero)
            {
                int deleteResult = DeleteAppContainerProfile(profile);
                if (deleteResult < 0) Marshal.ThrowExceptionForHR(deleteResult);
                FreeSid(appContainerSid);
            }
            if (File.Exists(canary)) File.Delete(canary);
            TryDeleteDirectory(workspace);
        }
    }

    private static IntPtr CreateConfiguredJob(uint activeLimit, uint processMemoryLimitMb)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw LastError("CreateJobObject");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
            JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
        limits.BasicLimitInformation.ActiveProcessLimit = activeLimit;
        limits.ProcessMemoryLimit = new UIntPtr((ulong)processMemoryLimitMb * 1024UL * 1024UL);
        if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            ref limits, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
        {
            CloseHandle(job);
            throw LastError("SetInformationJobObject");
        }
        return job;
    }

    private static PROCESS_INFORMATION StartInJob(IntPtr job, string mode, string[] arguments, bool suspended)
    {
        string executable = Environment.GetCommandLineArgs()[0];
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION process;
        if (!CreateProcessW(executable,
            BuildCommandLine(executable, new[] { mode }.Concat(arguments).ToArray()),
            IntPtr.Zero, IntPtr.Zero, false,
            (suspended ? CREATE_SUSPENDED : 0) | CREATE_NO_WINDOW,
            IntPtr.Zero, Environment.CurrentDirectory, ref startup, out process))
            throw LastError("CreateProcess(" + mode + ")");
        if (!AssignProcessToJobObject(job, process.hProcess))
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 0xE003);
            CloseProcessInformation(process);
            throw new Win32Exception(error, "AssignProcessToJobObject");
        }
        if (suspended && ResumeThread(process.hThread) == UInt32.MaxValue)
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 0xE004);
            CloseProcessInformation(process);
            throw new Win32Exception(error, "ResumeThread");
        }
        return process;
    }

    private static void FakeRoot(string[] args)
    {
        Require(args.Length == 5, "fake-root arguments malformed.");
        string mode = args[1];
        string childPidFile = args[2];
        string grandchildPidFile = args[3];
        string markerFile = args[4];
        TrySpawn("fake-child", new[] { mode, grandchildPidFile, markerFile },
            DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, childPidFile, true);
        Thread.Sleep(Timeout.Infinite);
    }

    private static void FakeChild(string[] args)
    {
        Require(args.Length == 4, "fake-child arguments malformed.");
        string mode = args[1];
        string grandchildPidFile = args[2];
        string markerFile = args[3];
        if (mode == "active")
        {
            PROCESS_INFORMATION ignored;
            bool created = TryCreateChild("fake-grandchild", new string[0],
                DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, out ignored);
            if (created)
            {
                WriteAtomic(markerFile, "unexpectedly-created");
                CloseProcessInformation(ignored);
            }
            else
            {
                int error = Marshal.GetLastWin32Error();
                WriteAtomic(markerFile,
                    (error == ERROR_ACCESS_DENIED || error == ERROR_NOT_ENOUGH_QUOTA
                        ? "blocked:" : "failed:") + error);
            }
            Thread.Sleep(Timeout.Infinite);
        }

        PROCESS_INFORMATION breakaway;
        if (TryCreateChild("fake-grandchild", new string[0],
            DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB, out breakaway))
        {
            WriteAtomic(markerFile, "allowed");
            TerminateProcess(breakaway.hProcess, 0xE005);
            CloseProcessInformation(breakaway);
        }
        else
        {
            int error = Marshal.GetLastWin32Error();
            WriteAtomic(markerFile,
                (error == ERROR_ACCESS_DENIED ? "denied:" : "failed:") + error);
        }

        TrySpawn("fake-grandchild", new string[0],
            DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, grandchildPidFile, true);
        Thread.Sleep(Timeout.Infinite);
    }

    private static void FakeGrandchild()
    {
        Thread.Sleep(Timeout.Infinite);
    }

    private static void FakeMemory(string[] args)
    {
        Require(args.Length == 2, "fake-memory arguments malformed.");
        List<IntPtr> allocations = new List<IntPtr>();
        long allocatedMb = 0;
        int error = 0;
        while (allocatedMb < 512)
        {
            IntPtr block = VirtualAlloc(IntPtr.Zero, new UIntPtr(8UL * 1024UL * 1024UL),
                MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
            if (block == IntPtr.Zero)
            {
                error = Marshal.GetLastWin32Error();
                break;
            }
            allocations.Add(block);
            allocatedMb += 8;
            Marshal.WriteByte(block, 0, 0x5A);
        }
        File.WriteAllText(args[1], allocatedMb + "|" + error);
    }

    private static void FakeAppContainer(string[] args)
    {
        Require(args.Length == 5, "fake-appcontainer arguments malformed.");
        string profileStatus;
        try
        {
            File.ReadAllText(args[1]);
            profileStatus = "profile-readable";
        }
        catch (UnauthorizedAccessException) { profileStatus = "profile-denied"; }
        catch (IOException) { profileStatus = "profile-denied"; }

        string networkStatus;
        try
        {
            using (TcpClient client = new TcpClient())
            {
                IAsyncResult pending = client.BeginConnect(IPAddress.Loopback, Int32.Parse(args[4]),
                    null, null);
                WaitHandle waitHandle = pending.AsyncWaitHandle;
                bool completed;
                try { completed = waitHandle.WaitOne(3000); }
                finally { waitHandle.Close(); }
                if (!completed)
                {
                    client.Close();
                    networkStatus = "network-denied-timeout";
                }
                else
                {
                    client.EndConnect(pending);
                    networkStatus = "network-connected";
                }
            }
        }
        catch (SocketException) { networkStatus = "network-denied"; }
        catch (UnauthorizedAccessException) { networkStatus = "network-denied"; }

        string workspaceStatus;
        try
        {
            File.WriteAllText(Path.Combine(args[2], "workspace-write-proof.txt"), "ok");
            workspaceStatus = "workspace-write-ok";
        }
        catch (Exception) { workspaceStatus = "workspace-write-failed"; }
        File.WriteAllText(args[3], profileStatus + "|" + networkStatus + "|" + workspaceStatus);
    }

    private static PROCESS_INFORMATION StartInAppContainer(string executable, string[] arguments,
        string workingDirectory, IntPtr appContainerSid)
    {
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        IntPtr attributeList = Marshal.AllocHGlobal(size);
        IntPtr securityCapabilitiesPointer = IntPtr.Zero;
        try
        {
            if (!InitializeProcThreadAttributeList(attributeList, 1, 0, ref size))
                throw LastError("InitializeProcThreadAttributeList");
            SECURITY_CAPABILITIES capabilities = new SECURITY_CAPABILITIES();
            capabilities.AppContainerSid = appContainerSid;
            securityCapabilitiesPointer = Marshal.AllocHGlobal(
                Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
            Marshal.StructureToPtr(capabilities, securityCapabilitiesPointer, false);
            if (!UpdateProcThreadAttribute(attributeList, 0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, securityCapabilitiesPointer,
                (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero))
                throw LastError("UpdateProcThreadAttribute");

            STARTUPINFOEX startup = new STARTUPINFOEX();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            startup.lpAttributeList = attributeList;
            StringBuilder commandLine = BuildCommandLine(executable, arguments);
            PROCESS_INFORMATION process;
            if (!CreateProcessEx(executable, commandLine, IntPtr.Zero, IntPtr.Zero, false,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, IntPtr.Zero, workingDirectory,
                ref startup, out process))
                throw LastError("CreateProcess(AppContainer)");
            return process;
        }
        finally
        {
            if (securityCapabilitiesPointer != IntPtr.Zero)
                Marshal.FreeHGlobal(securityCapabilitiesPointer);
            DeleteProcThreadAttributeList(attributeList);
            Marshal.FreeHGlobal(attributeList);
        }
    }

    private static void GrantWorkspaceAccess(string workspace, IntPtr sid)
    {
        IntPtr oldDacl;
        IntPtr securityDescriptor;
        uint result = GetNamedSecurityInfo(workspace, SE_FILE_OBJECT, SECURITY_INFORMATION_DACL,
            IntPtr.Zero, IntPtr.Zero, out oldDacl, IntPtr.Zero, out securityDescriptor);
        if (result != 0) throw new Win32Exception((int)result, "GetNamedSecurityInfo");
        IntPtr newDacl = IntPtr.Zero;
        try
        {
            EXPLICIT_ACCESS access = new EXPLICIT_ACCESS();
            access.grfAccessPermissions = GENERIC_ALL;
            access.grfAccessMode = GRANT_ACCESS;
            access.grfInheritance = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
            access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
            access.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
            access.Trustee.ptstrName = sid;
            result = SetEntriesInAcl(1, ref access, oldDacl, out newDacl);
            if (result != 0) throw new Win32Exception((int)result, "SetEntriesInAcl");
            result = SetNamedSecurityInfo(workspace, SE_FILE_OBJECT, SECURITY_INFORMATION_DACL,
                IntPtr.Zero, IntPtr.Zero, newDacl, IntPtr.Zero);
            if (result != 0) throw new Win32Exception((int)result, "SetNamedSecurityInfo");
        }
        finally
        {
            if (newDacl != IntPtr.Zero) LocalFree(newDacl);
            if (securityDescriptor != IntPtr.Zero) LocalFree(securityDescriptor);
        }
    }

    private static bool TryCreateChild(string mode, string[] arguments, uint flags,
        out PROCESS_INFORMATION process)
    {
        string executable = Environment.GetCommandLineArgs()[0];
        StringBuilder commandLine = BuildCommandLine(executable,
            new[] { mode }.Concat(arguments).ToArray());
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        return CreateProcessW(executable, commandLine, IntPtr.Zero, IntPtr.Zero, false,
            flags | CREATE_NO_WINDOW, IntPtr.Zero, Environment.CurrentDirectory,
            ref startup, out process);
    }

    private static void TrySpawn(string mode, string[] arguments, uint flags,
        string pidFile, bool mustSucceed)
    {
        PROCESS_INFORMATION process;
        if (!TryCreateChild(mode, arguments, flags, out process))
        {
            int error = Marshal.GetLastWin32Error();
            if (mustSucceed) throw new Win32Exception(error, "CreateProcess(" + mode + ")");
            return;
        }
        WriteAtomic(pidFile, process.dwProcessId.ToString());
        CloseProcessInformation(process);
    }

    private static StringBuilder BuildCommandLine(string executable, string[] arguments)
    {
        StringBuilder result = new StringBuilder(QuoteArgument(executable));
        foreach (string argument in arguments)
        {
            result.Append(' ');
            result.Append(QuoteArgument(argument));
        }
        return result;
    }

    private static string QuoteArgument(string value)
    {
        StringBuilder quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"')
            {
                quoted.Append('\\', slashes * 2 + 1);
                quoted.Append('"');
                slashes = 0;
                continue;
            }
            quoted.Append('\\', slashes);
            slashes = 0;
            quoted.Append(ch);
        }
        quoted.Append('\\', slashes * 2);
        quoted.Append('"');
        return quoted.ToString();
    }

    private static int WaitForPid(string path, int timeoutMs)
    {
        WaitForFile(path, timeoutMs);
        return Int32.Parse(File.ReadAllText(path));
    }

    private static void WaitForFile(string path, int timeoutMs)
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (File.Exists(path)) return;
            Thread.Sleep(25);
        }
        throw new TimeoutException("Timed out waiting for " + Path.GetFileName(path));
    }

    private static void WriteAtomic(string path, string value)
    {
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        File.WriteAllText(temporary, value);
        File.Move(temporary, path);
    }

    private static IntPtr OpenForWait(int pid)
    {
        IntPtr process = OpenProcess(PROCESS_SYNCHRONIZE, false, (uint)pid);
        if (process == IntPtr.Zero) throw LastError("OpenProcess(" + pid + ")");
        return process;
    }

    private static bool IsRunning(IntPtr process)
    {
        return WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
    }

    private static bool WaitForExit(IntPtr process, uint timeoutMs)
    {
        return WaitForSingleObject(process, timeoutMs) == WAIT_OBJECT_0;
    }

    private static bool WaitForExit(IntPtr process, int timeoutMs)
    {
        return WaitForSingleObject(process, (uint)timeoutMs) == WAIT_OBJECT_0;
    }

    private static void CloseProcessInformation(PROCESS_INFORMATION process)
    {
        if (process.hThread != IntPtr.Zero) CloseHandle(process.hThread);
        if (process.hProcess != IntPtr.Zero) CloseHandle(process.hProcess);
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static Exception LastError(string operation)
    {
        return new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }

    private static string NewTempDirectory(string prefix)
    {
        string path = Path.Combine(Path.GetTempPath(), prefix + "-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        return path;
    }

    private static void TryDeleteDirectory(string path)
    {
        if (Directory.Exists(path)) Directory.Delete(path, true);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars;
        public int dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_CAPABILITIES
    {
        public IntPtr AppContainerSid;
        public IntPtr Capabilities;
        public uint CapabilityCount;
        public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TRUSTEE
    {
        public IntPtr pMultipleTrustee;
        public uint MultipleTrusteeOperation;
        public uint TrusteeForm;
        public uint TrusteeType;
        public IntPtr ptstrName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct EXPLICIT_ACCESS
    {
        public uint grfAccessPermissions;
        public uint grfAccessMode;
        public uint grfInheritance;
        public TRUSTEE Trustee;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr jobAttributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, uint infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint infoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW",
        SetLastError = true)]
    private static extern bool CreateProcessW(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW",
        SetLastError = true)]
    private static extern bool CreateProcessEx(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string currentDirectory, ref STARTUPINFOEX startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr VirtualAlloc(IntPtr address, UIntPtr size, uint allocationType,
        uint protection);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string appContainerName,
        string displayName, string description, IntPtr capabilities, uint capabilityCount,
        out IntPtr appContainerSid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string appContainerName);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetNamedSecurityInfo(string objectName, uint objectType,
        uint securityInfo, IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl,
        out IntPtr securityDescriptor);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint SetEntriesInAcl(uint count, ref EXPLICIT_ACCESS access,
        IntPtr oldAcl, out IntPtr newAcl);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint SetNamedSecurityInfo(string objectName, uint objectType,
        uint securityInfo, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr attributeList,
        int attributeCount, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr attributeList, uint flags,
        uint attribute, IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributeList);
}
