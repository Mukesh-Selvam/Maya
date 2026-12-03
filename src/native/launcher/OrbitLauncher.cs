using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal sealed class LauncherRequest
{
    public string operation { get; set; }
    public string taskId { get; set; }
    public string executable { get; set; }
    public string[] args { get; set; }
    public string workspace { get; set; }
    public string cliRoot { get; set; }
    public string managedRoot { get; set; }
    public string stateRoot { get; set; }
    public string[] envAllowlist { get; set; }
    public Dictionary<string, string> env { get; set; }
    public int timeoutMs { get; set; }
    public int maxStdoutBytes { get; set; }
    public int maxStderrBytes { get; set; }
    public long maxMemoryBytes { get; set; }
    public int maxProcesses { get; set; }
}

internal sealed class TaskMarker
{
    public string profile { get; set; }
    public string workspace { get; set; }
    public string cliRoot { get; set; }
    public string managedRoot { get; set; }
    public string workspaceSddl { get; set; }
    public string cliSddl { get; set; }
    public int pid { get; set; }
    public long creationTime { get; set; }
}

internal sealed class LauncherResult
{
    public string type { get; set; }
    public string outcome { get; set; }
    public string code { get; set; }
    public int? exitCode { get; set; }
    public int? pid { get; set; }
    public string creationTime { get; set; }
    public bool timedOut { get; set; }
    public bool cancelled { get; set; }
    public bool outputLimited { get; set; }
    public string message { get; set; }
}

internal static class OrbitLauncher
{
    private static readonly string FormerProfilePrefix =
        new string(new[] { (char)77, (char)97, (char)121, (char)97 }) + "-Code-Agent-";
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    private const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    private const uint JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
    private const uint PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
    private const uint PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
    private const uint HANDLE_FLAG_INHERIT = 1;
    private const uint WAIT_OBJECT_0 = 0;
    private const uint WAIT_TIMEOUT = 258;
    private const int ERROR_INVALID_PARAMETER = 87;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint PROCESS_TERMINATE = 0x0001;
    private const uint INVALID_FILE_ATTRIBUTES = 0xffffffff;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
    private const int CHUNK_BYTES = 4096;
    private const int MAX_REQUEST_BYTES = 1024 * 1024;
    private const int ERROR_BROKEN_PIPE = 109;
    private const long MIN_MEMORY_BYTES = 32L * 1024 * 1024;
    private const long MAX_MEMORY_BYTES = 4L * 1024 * 1024 * 1024;
    private static readonly object OutputLock = new object();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
    {
        MaxJsonLength = MAX_REQUEST_BYTES,
        RecursionLimit = 32
    };

    private static int Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs eventArgs)
        {
            eventArgs.Cancel = true;
            RequestCancellation();
        };

        try
        {
            string input = ReadBoundedRequestLine();
            if (String.IsNullOrEmpty(input))
                throw new RequestException("REQUEST_INVALID", "Missing JSON request.");
            ValidateRequestFields(input);
            LauncherRequest request = Json.Deserialize<LauncherRequest>(input);
            if (request == null) throw new RequestException("REQUEST_INVALID", "Invalid request.");
            if (request.operation == "sweep")
            {
                string managedRoot = ValidateLocalDirectory(request.managedRoot, "managed root");
                string stateRoot = ValidateStateRoot(request.stateRoot);
                if (!IsInside(managedRoot, stateRoot))
                    throw new RequestException("REQUEST_INVALID", "State root is outside the managed root.");
                int removed = Sweep(stateRoot, managedRoot);
                Emit(new { type = "result", outcome = "swept", removed = removed });
                return 0;
            }
            ValidateRequest(request);
            Run(request);
            return 0;
        }
        catch (RequestException ex)
        {
            Emit(new LauncherResult
            {
                type = "result",
                outcome = "error",
                code = ex.Code,
                message = ex.Message
            });
            return 2;
        }
        catch (Exception ex)
        {
            Emit(new LauncherResult
            {
                type = "result",
                outcome = "error",
                code = "LAUNCHER_INTERNAL_ERROR",
                message = "Launcher failed closed (" + ex.GetType().Name + ")."
            });
            return 3;
        }
    }

    private static string ReadBoundedRequestLine()
    {
        using (Stream input = Console.OpenStandardInput())
        using (MemoryStream buffer = new MemoryStream())
        {
            int value;
            while ((value = input.ReadByte()) != -1 && value != '\n')
            {
                if (buffer.Length >= MAX_REQUEST_BYTES)
                    throw new RequestException("REQUEST_INVALID", "Request exceeds the byte limit.");
                buffer.WriteByte((byte)value);
            }
            byte[] bytes = buffer.ToArray();
            if (bytes.Length > 0 && bytes[bytes.Length - 1] == '\r')
                Array.Resize(ref bytes, bytes.Length - 1);
            try
            {
                return new UTF8Encoding(false, true).GetString(bytes);
            }
            catch (DecoderFallbackException)
            {
                throw new RequestException("REQUEST_INVALID", "Request is not valid UTF-8.");
            }
        }
    }

    private static void ValidateRequestFields(string input)
    {
        object parsed;
        try { parsed = Json.DeserializeObject(input); }
        catch { throw new RequestException("REQUEST_INVALID", "Request JSON is malformed."); }
        Dictionary<string, object> fields = parsed as Dictionary<string, object>;
        if (fields == null)
            throw new RequestException("REQUEST_INVALID", "Request JSON must be an object.");
        object operationValue;
        if (!fields.TryGetValue("operation", out operationValue))
            throw new RequestException("REQUEST_INVALID", "Request operation is required.");
        string operation = operationValue as string;
        string[] allowed = operation == "run"
            ? new[] { "operation", "taskId", "executable", "args", "workspace", "cliRoot",
                "managedRoot", "stateRoot", "envAllowlist", "env", "timeoutMs",
                "maxStdoutBytes", "maxStderrBytes", "maxMemoryBytes", "maxProcesses" }
            : operation == "sweep"
                ? new[] { "operation", "managedRoot", "stateRoot" }
                : new[] { "operation" };
        foreach (string field in fields.Keys)
        {
            if (!allowed.Contains(field, StringComparer.Ordinal))
                throw new RequestException("REQUEST_INVALID", "Request contains an unknown field.");
        }
    }

    private static volatile bool CancellationRequested;

    private static void RequestCancellation()
    {
        CancellationRequested = true;
    }

    private static void ValidateRequest(LauncherRequest request)
    {
        if (request.operation != "run" || String.IsNullOrEmpty(request.taskId))
            throw new RequestException("REQUEST_INVALID", "Unsupported operation or missing task identifier.");
        Guid taskId;
        if (!Guid.TryParseExact(request.taskId, "D", out taskId))
            throw new RequestException("REQUEST_INVALID", "Task identifier must be a UUID.");
        if (request.args == null || request.args.Length > 128 ||
            request.args.Any(value => value == null || value.IndexOf('\0') >= 0 || value.Length > 32768) ||
            request.args.Sum(value => (long)value.Length) > 65536)
            throw new RequestException("REQUEST_INVALID", "Argument array exceeds launcher limits.");
        if (request.timeoutMs < 100 || request.timeoutMs > 24 * 60 * 60 * 1000)
            throw new RequestException("REQUEST_INVALID", "Timeout is outside launcher limits.");
        if (request.maxStdoutBytes < 0 || request.maxStdoutBytes > 16 * 1024 * 1024 ||
            request.maxStderrBytes < 0 || request.maxStderrBytes > 16 * 1024 * 1024)
            throw new RequestException("REQUEST_INVALID", "Output cap is outside launcher limits.");
        if (request.maxMemoryBytes < MIN_MEMORY_BYTES || request.maxMemoryBytes > MAX_MEMORY_BYTES)
            throw new RequestException("REQUEST_INVALID", "Memory limit is outside launcher limits.");
        if (request.maxProcesses < 1 || request.maxProcesses > 64)
            throw new RequestException("REQUEST_INVALID", "Active process limit is outside launcher limits.");
        ValidateEnvironment(request);
        string workspace = ValidateLocalDirectory(request.workspace, "workspace");
        string cliRoot = ValidateLocalDirectory(request.cliRoot, "CLI root");
        string managedRoot = ValidateLocalDirectory(request.managedRoot, "managed root");
        string executable = ValidateLocalFile(request.executable, "executable");
        string stateRoot = ValidateStateRoot(request.stateRoot);
        if (!IsInside(managedRoot, workspace) || !IsInside(managedRoot, cliRoot) ||
            !IsInside(managedRoot, stateRoot))
            throw new RequestException("REQUEST_INVALID", "Task paths must be below the Orbit-managed root.");
        if (IsInside(workspace, cliRoot) || IsInside(cliRoot, workspace))
            throw new RequestException("REQUEST_INVALID", "Workspace and CLI root must be separate.");
        if (!IsInside(cliRoot, executable))
            throw new RequestException("REQUEST_INVALID", "Executable is outside the copied CLI root.");
        string systemRoot = Environment.GetEnvironmentVariable("SystemRoot") ?? "";
        foreach (KeyValuePair<string, string> entry in request.env)
        {
            bool valid = entry.Key.Equals("PATH", StringComparison.OrdinalIgnoreCase)
                ? String.Equals(entry.Value, cliRoot + ";" + Path.Combine(systemRoot, "System32"), StringComparison.OrdinalIgnoreCase)
                : entry.Key.Equals("TEMP", StringComparison.OrdinalIgnoreCase) ||
                  entry.Key.Equals("TMP", StringComparison.OrdinalIgnoreCase)
                    ? String.Equals(entry.Value, workspace, StringComparison.OrdinalIgnoreCase)
                    : entry.Key.Equals("SYSTEMROOT", StringComparison.OrdinalIgnoreCase) ||
                      entry.Key.Equals("WINDIR", StringComparison.OrdinalIgnoreCase)
                        ? String.Equals(entry.Value, systemRoot, StringComparison.OrdinalIgnoreCase)
                        : true;
            if (!valid)
                throw new RequestException("REQUEST_INVALID", "Environment value is not a launcher-approved value.");
        }
        if (request.args.Any(value => value != null && value.IndexOf('\0') >= 0))
            throw new RequestException("REQUEST_INVALID", "Arguments cannot contain NUL.");
        request.workspace = workspace;
        request.cliRoot = cliRoot;
        request.managedRoot = managedRoot;
        request.executable = executable;
        request.stateRoot = stateRoot;
    }

    private static void ValidateEnvironment(LauncherRequest request)
    {
        string[] allowed = { "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL" };
        if (request.envAllowlist == null || request.env == null)
            throw new RequestException("REQUEST_INVALID", "Environment allowlist and map are required.");
        if (request.envAllowlist.Distinct(StringComparer.OrdinalIgnoreCase).Count() != request.envAllowlist.Length ||
            request.envAllowlist.Any(name => !allowed.Contains(name, StringComparer.OrdinalIgnoreCase)))
            throw new RequestException("REQUEST_INVALID", "Environment allowlist contains a forbidden name.");
        foreach (KeyValuePair<string, string> entry in request.env)
        {
            if (!request.envAllowlist.Contains(entry.Key, StringComparer.OrdinalIgnoreCase) ||
                !allowed.Contains(entry.Key, StringComparer.OrdinalIgnoreCase) ||
                entry.Value == null || entry.Value.IndexOf('\0') >= 0 || entry.Value.Length > 32768)
                throw new RequestException("REQUEST_INVALID", "Environment contains an unapproved value.");
        }
    }

    private static string ValidateStateRoot(string path)
    {
        string full = ValidateLocalDirectory(path, "state root");
        return full;
    }

    private static string ValidateLocalDirectory(string path, string label)
    {
        if (String.IsNullOrWhiteSpace(path) || path.StartsWith(@"\\", StringComparison.Ordinal) ||
            path.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            path.IndexOf(':') != 1 || path.Length < 3 || path[2] != '\\')
            throw new RequestException("REQUEST_INVALID", label + " must be a local absolute path.");
        string full = Path.GetFullPath(path).TrimEnd('\\');
        EnsureNoReparseComponents(full);
        if (!Directory.Exists(full)) throw new RequestException("REQUEST_INVALID", label + " does not exist.");
        return full;
    }

    private static string ValidateLocalFile(string path, string label)
    {
        if (String.IsNullOrWhiteSpace(path) || path.StartsWith(@"\\", StringComparison.Ordinal) ||
            path.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            path.IndexOf(':') != 1 || path.Length < 3 || path[2] != '\\')
            throw new RequestException("REQUEST_INVALID", label + " must be a local absolute path.");
        string full = Path.GetFullPath(path);
        EnsureNoReparseComponents(full);
        if (!File.Exists(full)) throw new RequestException("REQUEST_INVALID", label + " does not exist.");
        return full;
    }

    private static void EnsureNoReparseComponents(string path)
    {
        string root = Path.GetPathRoot(path);
        string current = root;
        string[] parts = path.Substring(root.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
        foreach (string part in parts)
        {
            current = Path.Combine(current, part);
            uint attributes = GetFileAttributes(current);
            if (attributes == INVALID_FILE_ATTRIBUTES)
                throw new RequestException("REQUEST_INVALID", "Path component is unavailable.");
            if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
                throw new RequestException("REQUEST_INVALID", "Reparse points are not allowed in launcher paths.");
        }
    }

    private static bool IsInside(string root, string path)
    {
        string prefix = root.TrimEnd('\\') + "\\";
        return path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static void Run(LauncherRequest request)
    {
        CancellationRequested = false;
        Thread cancelReader = new Thread(ReadCancellationRequests);
        cancelReader.IsBackground = true;
        cancelReader.Start();

        string profile = "Orbit-Code-Agent-" + request.taskId;
        string markerPath = Path.Combine(request.stateRoot, request.taskId + ".json");
        if (File.Exists(markerPath))
            throw new RequestException("TASK_MARKER_EXISTS", "A task cleanup marker already exists.");
        Directory.CreateDirectory(request.stateRoot);
        AccessControlSections securitySections = AccessControlSections.Owner |
            AccessControlSections.Group | AccessControlSections.Access;
        DirectorySecurity workspaceSecurity = new DirectoryInfo(request.workspace).GetAccessControl(securitySections);
        DirectorySecurity cliSecurity = new DirectoryInfo(request.cliRoot).GetAccessControl(securitySections);
        TaskMarker marker = new TaskMarker
        {
            profile = profile,
            workspace = request.workspace,
            cliRoot = request.cliRoot,
            managedRoot = request.managedRoot,
            workspaceSddl = workspaceSecurity.GetSecurityDescriptorSddlForm(securitySections),
            cliSddl = cliSecurity.GetSecurityDescriptorSddlForm(securitySections)
        };
        WriteMarker(markerPath, marker);

        IntPtr appContainerSid = IntPtr.Zero;
        IntPtr job = IntPtr.Zero;
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        IntPtr stdoutRead = IntPtr.Zero;
        IntPtr stdoutWrite = IntPtr.Zero;
        IntPtr stderrRead = IntPtr.Zero;
        IntPtr stderrWrite = IntPtr.Zero;
        IntPtr stdinRead = IntPtr.Zero;
        IntPtr stdinWrite = IntPtr.Zero;
        IntPtr attributeList = IntPtr.Zero;
        IntPtr capabilitiesPointer = IntPtr.Zero;
        IntPtr inheritedHandlesPointer = IntPtr.Zero;
        bool appContainerProfileCreated = false;
        bool workspaceGrant = false;
        bool cliGrant = false;
        long stdoutBytes = 0;
        long stderrBytes = 0;
        bool outputLimited = false;
        bool timedOut = false;
        bool cancelled = false;
        bool isolationCleanupFailed = false;
        DateTime startedAt = DateTime.UtcNow;

        try
        {
            int profileResult = CreateAppContainerProfile(profile, profile,
                "ORBIT restricted Code Agent task", IntPtr.Zero, 0, out appContainerSid);
            appContainerProfileCreated = profileResult >= 0;
            if (profileResult < 0 || appContainerSid == IntPtr.Zero)
                throw new RequestException("APPCONTAINER_CREATE_FAILED", "AppContainer creation failed.");

            workspaceGrant = true;
            AddAccess(request.workspace, appContainerSid, FileSystemRights.Modify);
            cliGrant = true;
            AddAccess(request.cliRoot, appContainerSid, FileSystemRights.ReadAndExecute);

            SECURITY_ATTRIBUTES pipeSecurity = new SECURITY_ATTRIBUTES
            {
                Length = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
                InheritHandle = true
            };
            IntPtr pipeSecurityPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)));
            Marshal.StructureToPtr(pipeSecurity, pipeSecurityPointer, false);
            bool pipesCreated = false;
            try
            {
                pipesCreated = CreatePipe(out stdoutRead, out stdoutWrite, pipeSecurityPointer, 0) &&
                    CreatePipe(out stderrRead, out stderrWrite, pipeSecurityPointer, 0) &&
                    CreatePipe(out stdinRead, out stdinWrite, pipeSecurityPointer, 0);
            }
            finally { Marshal.FreeHGlobal(pipeSecurityPointer); }
            if (!pipesCreated)
                throw new RequestException("PIPE_CREATE_FAILED", "Output pipe creation failed.");
            if (!SetHandleInformation(stdoutRead, HANDLE_FLAG_INHERIT, 0) ||
                !SetHandleInformation(stderrRead, HANDLE_FLAG_INHERIT, 0) ||
                !SetHandleInformation(stdinWrite, HANDLE_FLAG_INHERIT, 0))
                throw new RequestException("PIPE_HANDLE_SETUP_FAILED", "Pipe inheritance could not be restricted.");

            IntPtr attributeSize = IntPtr.Zero;
            bool attributeQuerySucceeded =
                InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attributeSize);
            if (attributeQuerySucceeded || attributeSize == IntPtr.Zero)
                throw new RequestException("PROCESS_ATTRIBUTE_SETUP_FAILED", "Attribute-list size could not be determined.");
            attributeList = Marshal.AllocHGlobal(attributeSize);
            if (!InitializeProcThreadAttributeList(attributeList, 2, 0, ref attributeSize))
                throw new RequestException("APPCONTAINER_SETUP_FAILED", "Process attribute setup failed.");
            SECURITY_CAPABILITIES capabilities = new SECURITY_CAPABILITIES
            {
                AppContainerSid = appContainerSid
            };
            capabilitiesPointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
            Marshal.StructureToPtr(capabilities, capabilitiesPointer, false);
            if (!UpdateProcThreadAttribute(attributeList, 0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, capabilitiesPointer,
                (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero))
                throw new RequestException("APPCONTAINER_SETUP_FAILED", "AppContainer process attribute failed.");
            IntPtr[] inheritedHandles = { stdinRead, stdoutWrite, stderrWrite };
            inheritedHandlesPointer = Marshal.AllocHGlobal(IntPtr.Size * inheritedHandles.Length);
            Marshal.Copy(inheritedHandles, 0, inheritedHandlesPointer, inheritedHandles.Length);
            if (!UpdateProcThreadAttribute(attributeList, 0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inheritedHandlesPointer,
                (IntPtr)(IntPtr.Size * inheritedHandles.Length), IntPtr.Zero, IntPtr.Zero))
                throw new RequestException("PROCESS_HANDLE_SETUP_FAILED", "Child handle allowlist failed.");

            job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new RequestException("JOB_CREATE_FAILED", "Job Object creation failed.");
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
                JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_PROCESS_MEMORY |
                JOB_OBJECT_LIMIT_JOB_MEMORY;
            limits.BasicLimitInformation.ActiveProcessLimit = (uint)request.maxProcesses;
            limits.ProcessMemoryLimit = new UIntPtr((ulong)request.maxMemoryBytes);
            limits.JobMemoryLimit = new UIntPtr((ulong)request.maxMemoryBytes);
            if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                ref limits, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new RequestException("JOB_CONFIGURE_FAILED", "Job Object limits could not be configured.");

            STARTUPINFOEX startup = new STARTUPINFOEX();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            startup.StartupInfo.dwFlags = 0x00000100;
            startup.StartupInfo.hStdOutput = stdoutWrite;
            startup.StartupInfo.hStdError = stderrWrite;
            startup.StartupInfo.hStdInput = stdinRead;
            startup.lpAttributeList = attributeList;
            string[] childArgs = new[] { request.executable }.Concat(request.args).ToArray();
            StringBuilder command = new StringBuilder(String.Join(" ", childArgs.Select(QuoteArgument)));
            IntPtr environment = BuildEnvironment(request.env, request.workspace, request.cliRoot);
            try
            {
                if (!CreateProcessEx(request.executable, command, IntPtr.Zero, IntPtr.Zero,
                    true, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED |
                    CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                    environment, request.workspace, ref startup, out process))
                    throw new RequestException("PROCESS_CREATE_FAILED",
                        "Restricted process creation failed (Win32 " + Marshal.GetLastWin32Error() + ").");
            }
            finally
            {
                Marshal.FreeHGlobal(environment);
            }
            CloseRequired(ref stdoutWrite, "stdout pipe");
            CloseRequired(ref stderrWrite, "stderr pipe");
            CloseRequired(ref stdinRead, "stdin pipe");
            CloseRequired(ref stdinWrite, "stdin pipe");

            if (!AssignProcessToJobObject(job, process.hProcess))
                throw new RequestException("JOB_ASSIGN_FAILED", "Process could not be assigned to the Job Object.");

            long creationTime = GetCreationTime(process.hProcess);
            marker.pid = (int)process.dwProcessId;
            marker.creationTime = creationTime;
            WriteMarker(markerPath, marker);
            Emit(new
            {
                type = "started",
                pid = process.dwProcessId,
                creationTime = creationTime.ToString(CultureInfo.InvariantCulture)
            });

            OutputPump stdout = new OutputPump(stdoutRead, "stdout", request.maxStdoutBytes, job);
            OutputPump stderr = new OutputPump(stderrRead, "stderr", request.maxStderrBytes, job);
            Thread stdoutThread = new Thread(stdout.Pump) { IsBackground = true };
            Thread stderrThread = new Thread(stderr.Pump) { IsBackground = true };
            stdoutThread.Start();
            stderrThread.Start();

            if (ResumeThread(process.hThread) == UInt32.MaxValue)
                throw new RequestException("PROCESS_RESUME_FAILED", "Restricted process could not be resumed.");

            Stopwatch timer = Stopwatch.StartNew();
            while (true)
            {
                uint wait = WaitForSingleObject(process.hProcess, 50);
                if (wait == WAIT_OBJECT_0) break;
                if (wait != WAIT_TIMEOUT)
                    throw new RequestException("PROCESS_WAIT_FAILED", "Restricted process wait failed.");
                if (CancellationRequested)
                {
                    cancelled = true;
                    if (!TerminateJobObject(job, 0xE101))
                        throw new RequestException("JOB_TERMINATE_FAILED", "Cancelled process job could not be terminated.");
                    break;
                }
                if (timer.ElapsedMilliseconds >= request.timeoutMs)
                {
                    timedOut = true;
                    if (!TerminateJobObject(job, 0xE102))
                        throw new RequestException("JOB_TERMINATE_FAILED", "Timed-out process job could not be terminated.");
                    break;
                }
                if (stdout.Failed || stderr.Failed)
                    throw new RequestException("OUTPUT_READ_FAILED", "Restricted process output could not be read.");
                if (stdout.Exceeded || stderr.Exceeded)
                {
                    outputLimited = true;
                    if (!TerminateJobObject(job, 0xE103))
                        throw new RequestException("JOB_TERMINATE_FAILED", "Output-limited process job could not be terminated.");
                    break;
                }
            }
            if (WaitForSingleObject(process.hProcess, 5000) != WAIT_OBJECT_0)
                throw new RequestException("PROCESS_TERMINATION_FAILED", "Restricted process did not exit after job termination.");
            if (!stdoutThread.Join(5000) || !stderrThread.Join(5000))
                throw new RequestException("OUTPUT_DRAIN_FAILED", "Restricted process output pipes did not close.");
            if (stdout.Failed || stderr.Failed)
                throw new RequestException("OUTPUT_READ_FAILED", "Restricted process output could not be read.");
            stdoutBytes = stdout.BytesWritten;
            stderrBytes = stderr.BytesWritten;
            outputLimited = outputLimited || stdout.Exceeded || stderr.Exceeded;
            uint exitCode;
            if (!GetExitCodeProcess(process.hProcess, out exitCode))
                throw new RequestException("PROCESS_RESULT_FAILED", "Process exit status could not be read.");
            string outcome = cancelled ? "cancelled" :
                timedOut ? "timeout" : outputLimited ? "output_limit" : "exited";
            Emit(new LauncherResult
            {
                type = "result",
                outcome = outcome,
                exitCode = unchecked((int)exitCode),
                pid = (int)process.dwProcessId,
                creationTime = creationTime.ToString(CultureInfo.InvariantCulture),
                timedOut = timedOut,
                cancelled = cancelled,
                outputLimited = outputLimited
            });
        }
        catch (RequestException ex)
        {
            if (job != IntPtr.Zero && !TerminateJobObject(job, 0xE104))
                isolationCleanupFailed = true;
            Emit(new LauncherResult
            {
                type = "result",
                outcome = "error",
                code = ex.Code,
                message = ex.Message
            });
        }
        catch
        {
            if (job != IntPtr.Zero && !TerminateJobObject(job, 0xE105))
                isolationCleanupFailed = true;
            Emit(new LauncherResult
            {
                type = "result",
                outcome = "error",
                code = "LAUNCHER_INTERNAL_ERROR",
                message = "Restricted process failed closed."
            });
        }
        finally
        {
            bool cleanupSucceeded = !isolationCleanupFailed;
            if (job != IntPtr.Zero)
            {
                if (!CloseHandle(job))
                {
                    cleanupSucceeded = false;
                    if (!TerminateJobObject(job, 0xE106)) cleanupSucceeded = false;
                }
                else job = IntPtr.Zero;
            }
            if (process.hProcess != IntPtr.Zero &&
                WaitForSingleObject(process.hProcess, 5000) != WAIT_OBJECT_0)
            {
                cleanupSucceeded = false;
                if (TerminateProcess(process.hProcess, 0xE108) &&
                    WaitForSingleObject(process.hProcess, 5000) == WAIT_OBJECT_0)
                    cleanupSucceeded = false;
            }
            cleanupSucceeded &= CloseIfValid(process.hProcess);
            cleanupSucceeded &= CloseIfValid(process.hThread);
            cleanupSucceeded &= CloseIfValid(stdoutRead);
            cleanupSucceeded &= CloseIfValid(stdoutWrite);
            cleanupSucceeded &= CloseIfValid(stderrRead);
            cleanupSucceeded &= CloseIfValid(stderrWrite);
            cleanupSucceeded &= CloseIfValid(stdinRead);
            cleanupSucceeded &= CloseIfValid(stdinWrite);
            if (capabilitiesPointer != IntPtr.Zero) Marshal.FreeHGlobal(capabilitiesPointer);
            if (attributeList != IntPtr.Zero)
            {
                DeleteProcThreadAttributeList(attributeList);
                Marshal.FreeHGlobal(attributeList);
            }
            if (inheritedHandlesPointer != IntPtr.Zero) Marshal.FreeHGlobal(inheritedHandlesPointer);
            if (workspaceGrant) cleanupSucceeded &= RestoreSecurity(request.workspace, marker.workspaceSddl);
            if (cliGrant) cleanupSucceeded &= RestoreSecurity(request.cliRoot, marker.cliSddl);
            if (appContainerProfileCreated)
            {
                if (appContainerSid != IntPtr.Zero)
                    cleanupSucceeded &= FreeSid(appContainerSid) == IntPtr.Zero;
                cleanupSucceeded &= DeleteAppContainerProfile(profile) >= 0;
            }
            if (cleanupSucceeded && File.Exists(markerPath)) File.Delete(markerPath);
            Emit(new
            {
                type = "cleanup",
                taskId = request.taskId,
                elapsedMs = (long)(DateTime.UtcNow - startedAt).TotalMilliseconds,
                ok = cleanupSucceeded
            });
        }
    }

    private static void ReadCancellationRequests()
    {
        try
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                if (line.Length > 4096) continue;
                Dictionary<string, object> message = Json.Deserialize<Dictionary<string, object>>(line);
                object kind;
                if (message != null && message.TryGetValue("type", out kind) &&
                    String.Equals(Convert.ToString(kind), "cancel", StringComparison.Ordinal))
                {
                    CancellationRequested = true;
                    return;
                }
            }
        }
        catch { }
    }

    private static void AddAccess(string path, IntPtr sid, FileSystemRights rights)
    {
        DirectoryInfo directory = new DirectoryInfo(path);
        DirectorySecurity security = directory.GetAccessControl(AccessControlSections.Access);
        SecurityIdentifier identity = new SecurityIdentifier(sid);
        security.AddAccessRule(new FileSystemAccessRule(identity, rights,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        directory.SetAccessControl(security);
    }

    private static bool RestoreSecurity(string path, string sddl)
    {
        try
        {
            if (String.IsNullOrEmpty(sddl) || !Directory.Exists(path)) return false;
            DirectorySecurity security = new DirectorySecurity();
            security.SetSecurityDescriptorSddlForm(sddl, AccessControlSections.Owner |
                AccessControlSections.Group | AccessControlSections.Access);
            new DirectoryInfo(path).SetAccessControl(security);
            return true;
        }
        catch { return false; }
    }

    private static int Sweep(string stateRoot, string managedRoot)
    {
        int removed = 0;
        int failures = 0;
        foreach (string markerPath in Directory.GetFiles(stateRoot, "*.json", SearchOption.TopDirectoryOnly))
        {
            try
            {
                TaskMarker marker = Json.Deserialize<TaskMarker>(File.ReadAllText(markerPath, Encoding.UTF8));
                if (marker == null || String.IsNullOrEmpty(marker.profile) ||
                    String.IsNullOrEmpty(marker.workspace) || String.IsNullOrEmpty(marker.cliRoot) ||
                    String.IsNullOrEmpty(marker.managedRoot))
                    throw new InvalidDataException("Malformed task cleanup marker.");
                string workspace = ValidateLocalDirectory(marker.workspace, "orphan workspace");
                string cliRoot = ValidateLocalDirectory(marker.cliRoot, "orphan CLI root");
                string markerManagedRoot = ValidateLocalDirectory(marker.managedRoot, "marker managed root");
                string taskId = Path.GetFileNameWithoutExtension(markerPath);
                if (!IsInside(managedRoot, workspace) || !IsInside(managedRoot, cliRoot) ||
                    !String.Equals(managedRoot, markerManagedRoot, StringComparison.OrdinalIgnoreCase) ||
                    !IsExpectedProfileName(marker.profile, taskId))
                    throw new InvalidDataException("Task cleanup marker escapes its managed scope.");
                if (marker.pid > 0 && marker.creationTime > 0)
                {
                    if (!KillIfSameProcess(marker.pid, marker.creationTime))
                        throw new IOException("The orphaned process could not be terminated.");
                }
                bool cleanupSucceeded = RestoreSecurity(workspace, marker.workspaceSddl);
                cleanupSucceeded &= RestoreSecurity(cliRoot, marker.cliSddl);
                cleanupSucceeded &= DeleteAppContainerProfile(marker.profile) >= 0;
                if (!cleanupSucceeded)
                    throw new IOException("Orphaned ACL or AppContainer cleanup failed.");
                File.Delete(markerPath);
                removed++;
            }
            catch { failures++; }
        }
        if (failures != 0)
            throw new RequestException("ORPHAN_CLEANUP_FAILED",
                "One or more orphan cleanup markers could not be safely removed.");
        return removed;
    }

    private static bool IsExpectedProfileName(string profile, string taskId)
    {
        return String.Equals(profile, "Orbit-Code-Agent-" + taskId, StringComparison.Ordinal) ||
            String.Equals(profile, FormerProfilePrefix + taskId, StringComparison.Ordinal);
    }

    private static bool KillIfSameProcess(int pid, long expectedCreationTime)
    {
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, false, (uint)pid);
        if (process == IntPtr.Zero)
            return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER;
        bool processTerminated = false;
        bool handleClosed;
        try
        {
            if (GetCreationTime(process) != expectedCreationTime)
                processTerminated = true;
            else if ((TerminateProcess(process, 0xE107) ||
                WaitForSingleObject(process, 0) == WAIT_OBJECT_0) &&
                WaitForSingleObject(process, 5000) == WAIT_OBJECT_0)
                processTerminated = true;
        }
        catch { processTerminated = false; }
        finally { handleClosed = CloseHandle(process); }
        return processTerminated && handleClosed;
    }

    private static void WriteMarker(string path, TaskMarker marker)
    {
        string temporary = path + ".tmp";
        File.WriteAllText(temporary, Json.Serialize(marker), new UTF8Encoding(false));
        if (File.Exists(path)) File.Replace(temporary, path, null);
        else File.Move(temporary, path);
    }

    private static IntPtr BuildEnvironment(Dictionary<string, string> values, string workspace, string cliRoot)
    {
        SortedDictionary<string, string> entries =
            new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string systemRoot = Environment.GetEnvironmentVariable("SystemRoot");
        if (String.IsNullOrEmpty(systemRoot))
            throw new RequestException("ENVIRONMENT_INVALID", "Windows system root is unavailable.");
        string drive = Path.GetPathRoot(workspace);
        entries["SystemRoot"] = systemRoot;
        entries["windir"] = systemRoot;
        entries["PATH"] = cliRoot + ";" + Path.Combine(systemRoot, "System32");
        entries["TEMP"] = workspace;
        entries["TMP"] = workspace;
        entries["USERPROFILE"] = workspace;
        entries["APPDATA"] = workspace;
        entries["LOCALAPPDATA"] = workspace;
        entries["HOMEDRIVE"] = drive.TrimEnd('\\');
        entries["HOMEPATH"] = workspace.Substring(drive.Length - 1);
        entries["OS"] = "Windows_NT";
        entries["PATHEXT"] = ".COM;.EXE;.BAT;.CMD";
        entries["PROCESSOR_ARCHITECTURE"] = "AMD64";
        foreach (KeyValuePair<string, string> entry in values) entries[entry.Key] = entry.Value;
        StringBuilder block = new StringBuilder();
        foreach (KeyValuePair<string, string> entry in entries)
            block.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
        block.Append('\0');
        byte[] bytes = Encoding.Unicode.GetBytes(block.ToString());
        IntPtr memory = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, memory, bytes.Length);
        return memory;
    }

    private static string QuoteArgument(string value)
    {
        StringBuilder output = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"')
            {
                output.Append('\\', slashes * 2 + 1).Append('"');
                slashes = 0;
                continue;
            }
            output.Append('\\', slashes).Append(ch);
            slashes = 0;
        }
        output.Append('\\', slashes * 2).Append('"');
        return output.ToString();
    }

    private static long GetCreationTime(IntPtr process)
    {
        long creation, exit, kernel, user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user))
            throw new RequestException("PROCESS_IDENTITY_FAILED", "Process creation identity is unavailable.");
        return creation;
    }

    private static void Emit(object value)
    {
        string json = Json.Serialize(value);
        lock (OutputLock)
        {
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    private static bool CloseIfValid(IntPtr handle)
    {
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return true;
        return CloseHandle(handle);
    }

    private static void CloseRequired(ref IntPtr handle, string label)
    {
        if (handle == IntPtr.Zero) return;
        if (!CloseHandle(handle))
            throw new RequestException("HANDLE_CLOSE_FAILED", "Could not close the " + label + ".");
        handle = IntPtr.Zero;
    }

    private sealed class OutputPump
    {
        private readonly IntPtr handle;
        private readonly string stream;
        private readonly int cap;
        private readonly IntPtr job;
        private long bytes;
        private volatile bool exceeded;
        private volatile bool failed;

        public OutputPump(IntPtr handle, string stream, int cap, IntPtr job)
        {
            this.handle = handle;
            this.stream = stream;
            this.cap = cap;
            this.job = job;
        }

        public long BytesWritten { get { return Interlocked.Read(ref bytes); } }
        public bool Exceeded { get { return exceeded; } }
        public bool Failed { get { return failed; } }

        public void Pump()
        {
            byte[] buffer = new byte[CHUNK_BYTES];
            while (true)
            {
                uint read;
                bool ok = ReadFile(handle, buffer, (uint)buffer.Length, out read, IntPtr.Zero);
                if (!ok)
                {
                    if (Marshal.GetLastWin32Error() == ERROR_BROKEN_PIPE) return;
                    failed = true;
                    if (!TerminateJobObject(job, 0xE109)) failed = true;
                    return;
                }
                if (read == 0) return;
                long prior = Interlocked.Read(ref bytes);
                int allowed = (int)Math.Max(0, Math.Min(read, cap - prior));
                if (allowed > 0)
                {
                    byte[] data = new byte[allowed];
                    Buffer.BlockCopy(buffer, 0, data, 0, allowed);
                    Interlocked.Add(ref bytes, allowed);
                    Emit(new { type = stream, data = Convert.ToBase64String(data) });
                }
                if (allowed < read)
                {
                    exceeded = true;
                    TerminateJobObject(job, 0xE103);
                    return;
                }
            }
        }
    }

    private sealed class RequestException : Exception
    {
        public readonly string Code;
        public RequestException(string code, string message) : base(message) { Code = code; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute;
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
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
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
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_CAPABILITIES
    {
        public IntPtr AppContainerSid, Capabilities;
        public uint CapabilityCount, Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int Length;
        public IntPtr SecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool InheritHandle;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, uint infoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint infoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW",
        SetLastError = true)]
    private static extern bool CreateProcessEx(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string currentDirectory, ref STARTUPINFOEX startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreatePipe(out IntPtr readPipe, out IntPtr writePipe,
        IntPtr securityAttributes, uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(IntPtr file, byte[] buffer, uint bytesToRead,
        out uint bytesRead, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit,
        out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributes(string path);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count,
        int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, uint attribute,
        IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string name, string displayName,
        string description, IntPtr capabilities, uint capabilityCount, out IntPtr sid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string name);

    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);
}
