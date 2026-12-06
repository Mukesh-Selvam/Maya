using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class LauncherFakeCli
{
    private const uint DETACHED_PROCESS = 0x00000008;
    private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
    private const uint CREATE_NO_WINDOW = 0x08000000;

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) return 64;
            switch (args[0])
            {
                case "exit":
                    Console.Write("fake-cli-complete");
                    return 0;
                case "wait-file":
                    DateTime deadline = DateTime.UtcNow.AddSeconds(15);
                    while (!File.Exists(args[1]) && DateTime.UtcNow < deadline)
                        Thread.Sleep(10);
                    if (!File.Exists(args[1])) return 66;
                    Console.Write("fake-cli-complete");
                    return 0;
                case "modify-self":
                    try
                    {
                        string executable = Process.GetCurrentProcess().MainModule.FileName;
                        using (FileStream stream = new FileStream(executable, FileMode.Open,
                            FileAccess.Write, FileShare.Read))
                            stream.WriteByte(0);
                        Console.Write("self-write-allowed");
                        return 2;
                    }
                    catch (UnauthorizedAccessException) { Console.Write("self-write-denied"); return 0; }
                    catch (IOException) { Console.Write("self-write-denied"); return 0; }
                case "modify-self-hold":
                    string stagedExecutable = Process.GetCurrentProcess().MainModule.FileName;
                    string result;
                    try
                    {
                        using (FileStream stream = new FileStream(stagedExecutable, FileMode.Open,
                            FileAccess.Write, FileShare.Read))
                            stream.WriteByte(0);
                        result = "self-write-allowed";
                    }
                    catch (UnauthorizedAccessException) { result = "self-write-denied"; }
                    catch (IOException) { result = "self-write-denied"; }
                    File.WriteAllText(args[1], result);
                    DateTime holdDeadline = DateTime.UtcNow.AddSeconds(30);
                    while (!File.Exists(args[2]) && DateTime.UtcNow < holdDeadline)
                        Thread.Sleep(10);
                    if (!File.Exists(args[2])) return 67;
                    Console.Write(result);
                    return 0;
                case "write-outside":
                    try
                    {
                        File.WriteAllText(args[1], "unauthorized");
                        Console.Write("outside-write-allowed");
                        return 2;
                    }
                    catch (UnauthorizedAccessException) { Console.Write("outside-write-denied"); return 0; }
                    catch (IOException) { Console.Write("outside-write-denied"); return 0; }
                case "read-file":
                    try { Console.Write(File.ReadAllText(args[1])); return 2; }
                    catch (UnauthorizedAccessException) { Console.Write("read-denied"); return 0; }
                    catch (IOException) { Console.Write("read-denied"); return 0; }
                case "write-path":
                    try
                    {
                        File.WriteAllText(args[1], "unauthorized");
                        Console.Write("write-allowed");
                        return 2;
                    }
                    catch (UnauthorizedAccessException) { Console.Write("write-denied"); return 0; }
                    catch (IOException) { Console.Write("write-denied"); return 0; }
                case "read-env":
                    Console.Write(Environment.GetEnvironmentVariable(args[1]) ?? "env-absent");
                    return 0;
                case "flood":
                    int count = Int32.Parse(args[1]);
                    byte[] block = Encoding.UTF8.GetBytes(new string('F', 4096));
                    while (count > 0)
                    {
                        int size = Math.Min(block.Length, count);
                        Console.OpenStandardOutput().Write(block, 0, size);
                        count -= size;
                    }
                    return 0;
                case "single-line":
                    byte[] line = Encoding.UTF8.GetBytes(new string('L', Int32.Parse(args[1])));
                    Console.OpenStandardOutput().Write(line, 0, line.Length);
                    return 0;
                case "injection":
                    Console.Write(
                        "<script>alert(1)</script>\u001b[31mRED\u001b[0m" +
                        "\u001b]0;FAKE_TERMINAL_TITLE\u0007" +
                        "\u202eapi_key=dev_fake_secret_value_1234567890 " +
                        "sk-" + new string('A', 32));
                    return 0;
                case "hang":
                    Thread.Sleep(Timeout.Infinite);
                    return 0;
                case "spawn-grandchild":
                    SpawnGrandchild(args[1]);
                    Thread.Sleep(Timeout.Infinite);
                    return 0;
                case "grandchild":
                    if (args.Length > 1)
                    {
                        Thread.Sleep(3000);
                        File.WriteAllText(args[1], "grandchild-ran");
                        return 0;
                    }
                    Thread.Sleep(Timeout.Infinite);
                    return 0;
                case "write-loop":
                    while (true)
                    {
                        File.AppendAllText(args[1], new string('x', 4096));
                        Thread.Sleep(10);
                    }
                case "network":
                    ProbeNetwork(args);
                    return 0;
                default:
                    return 64;
            }
        }
        catch (Exception ex)
        {
            Console.Error.Write(ex.GetType().Name);
            return 65;
        }
    }

    private static void ProbeNetwork(string[] args)
    {
        string dns = "dns-allowed";
        try
        {
            var lookup = System.Threading.Tasks.Task.Factory.StartNew(
                () => Dns.GetHostAddresses(args[1]));
            dns = lookup.Wait(1500) ? "dns-allowed" : "dns-denied";
            if (lookup.IsFaulted) dns = "dns-denied";
        }
        catch { dns = "dns-denied"; }

        string tcp = "tcp-allowed";
        try
        {
            using (TcpClient client = new TcpClient())
            {
                IAsyncResult pending = client.BeginConnect(IPAddress.Parse(args[2]),
                    Int32.Parse(args[3]), null, null);
                bool completed = pending.AsyncWaitHandle.WaitOne(1500);
                pending.AsyncWaitHandle.Close();
                if (!completed) { client.Close(); tcp = "tcp-denied"; }
                else client.EndConnect(pending);
            }
        }
        catch { tcp = "tcp-denied"; }

        string udp = "udp-allowed";
        try
        {
            using (UdpClient client = new UdpClient())
            {
                client.Client.ReceiveTimeout = 1000;
                client.Send(new byte[] { 0x4d }, 1, new IPEndPoint(IPAddress.Parse(args[2]),
                    Int32.Parse(args[3])));
                IPEndPoint sender = new IPEndPoint(IPAddress.Any, 0);
                byte[] response = client.Receive(ref sender);
                if (response.Length == 0) udp = "udp-denied";
            }
        }
        catch { udp = "udp-denied"; }

        Console.Write(dns + "|" + tcp + "|" + udp);
    }

    private static void SpawnGrandchild(string marker)
    {
        string executable = Environment.GetCommandLineArgs()[0];
        string commandLine = "\"" + executable + "\" grandchild \"" + marker + "\"";
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION process;
        if (!CreateProcess(executable, new StringBuilder(commandLine), IntPtr.Zero,
            IntPtr.Zero, false, DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
            IntPtr.Zero, Environment.CurrentDirectory, ref startup, out process))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        File.WriteAllText(marker + ".pid", process.dwProcessId.ToString());
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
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
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "CreateProcessW",
        SetLastError = true)]
    private static extern bool CreateProcess(string applicationName, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags,
        IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
