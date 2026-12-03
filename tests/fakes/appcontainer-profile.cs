using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

internal static class AppContainerProfileHelper
{
    private static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "acl")
        {
            DirectorySecurity security = new DirectoryInfo(args[1]).GetAccessControl(
                AccessControlSections.Owner | AccessControlSections.Group | AccessControlSections.Access);
            Console.Write(security.GetSecurityDescriptorSddlForm(
                AccessControlSections.Owner | AccessControlSections.Group | AccessControlSections.Access));
            return 0;
        }
        if (args.Length == 2 && args[0] == "running")
        {
            IntPtr process = OpenProcess(0x00100000, false, UInt32.Parse(args[1]));
            if (process == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? 0 : 2;
            try { return WaitForSingleObject(process, 0) == 258 ? 1 : 0; }
            finally { CloseHandle(process); }
        }
        if (args.Length == 2 && args[0] == "sid")
        {
            IntPtr sid;
            int result = DeriveAppContainerSidFromAppContainerName(args[1], out sid);
            if (result < 0 || sid == IntPtr.Zero) return 2;
            try { Console.Write(new SecurityIdentifier(sid).Value); return 0; }
            finally { FreeSid(sid); }
        }
        if (args.Length == 2 && args[0] == "assert-absent")
        {
            IntPtr sid;
            int result = CreateAppContainerProfile(args[1], args[1], "Profile absence assertion",
                IntPtr.Zero, 0, out sid);
            if (result == 0)
            {
                if (sid != IntPtr.Zero) FreeSid(sid);
                return DeleteAppContainerProfile(args[1]) < 0 ? 2 : 0;
            }
            return result == unchecked((int)0x800700B7) ? 1 : 2;
        }
        if (args.Length == 3 && args[0] == "permissions")
        {
            DirectorySecurity security = new DirectoryInfo(args[1]).GetAccessControl(
                AccessControlSections.Access);
            AuthorizationRuleCollection rules = security.GetAccessRules(true, true,
                typeof(SecurityIdentifier));
            foreach (FileSystemAccessRule rule in rules)
            {
                if (rule.IdentityReference.Value == args[2])
                    Console.WriteLine(rule.AccessControlType + ":" + rule.FileSystemRights);
            }
            return 0;
        }
        if (args.Length == 3 && args[0] == "has-ace")
        {
            DirectorySecurity security = new DirectoryInfo(args[1]).GetAccessControl(
                AccessControlSections.Access);
            AuthorizationRuleCollection rules = security.GetAccessRules(true, true,
                typeof(SecurityIdentifier));
            foreach (FileSystemAccessRule rule in rules)
            {
                if (rule.IdentityReference.Value == args[2])
                {
                    Console.Write("true");
                    return 0;
                }
            }
            Console.Write("false");
            return 0;
        }
        if (args.Length == 3 && args[0] == "grant")
        {
            DirectorySecurity security = new DirectoryInfo(args[1]).GetAccessControl(
                AccessControlSections.Access);
            SecurityIdentifier sid = new SecurityIdentifier(args[2]);
            security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.Modify,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
            new DirectoryInfo(args[1]).SetAccessControl(security);
            return 0;
        }
        if (args.Length != 2 || (args[0] != "create" && args[0] != "delete")) return 64;
        if (args[0] == "create")
        {
            IntPtr sid;
            int result = CreateAppContainerProfile(args[1], args[1], "Test profile",
                IntPtr.Zero, 0, out sid);
            if (result < 0) return result;
            if (sid != IntPtr.Zero) FreeSid(sid);
            return 0;
        }
        return DeleteAppContainerProfile(args[1]) < 0 ? 1 : 0;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string name, string displayName,
        string description, IntPtr capabilities, uint capabilityCount, out IntPtr sid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeleteAppContainerProfile(string name);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);

    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
