using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

// Windows .NET Framework 4.8. The pipe carries application frames only.
internal static class TrialPipe
{
    private const string Name = "SwitchboardTrial.Host.v1";
#if SESSION
    private const string DesktopImage = @"C:\Program Files\SwitchboardTrial\SwitchboardSession.exe";
#else
    private const string DesktopImage = @"C:\Program Files\SwitchboardTrial\SwitchboardDesktop.exe";
#endif
    private const string GuardImage = @"C:\Program Files\SwitchboardTrial\SwitchboardGuard.exe";
    private const int TimeoutMs = 5000;
    private const int StartupTimeoutMs = 100000;
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint DaclSecurityInformation = 4;
    private const PipeAccessRights Rights = PipeAccessRights.ReadData | PipeAccessRights.WriteData |
        PipeAccessRights.ReadAttributes | PipeAccessRights.ReadPermissions | PipeAccessRights.Synchronize;
    private static readonly object ProcessAclLock = new object();

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal int Size;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafePipeHandle CreateNamedPipe(string path, uint openMode, uint pipeMode,
        uint instances, uint outSize, uint inSize, uint timeout, ref SecurityAttributes security);

    [DllImport("kernel32.dll")]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int length);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetKernelObjectSecurity(IntPtr handle, uint information,
        [Out] byte[] descriptor, int length, out int needed);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetKernelObjectSecurity(IntPtr handle, uint information, byte[] descriptor);

    internal static SecurityIdentifier ValidateTask(string sid)
    {
        if (String.IsNullOrEmpty(sid) || !sid.StartsWith("S-1-5-87-", StringComparison.Ordinal) ||
            sid.Split('-').Length != 9)
            throw new ArgumentException("Expected canonical task SID");
        var identity = new SecurityIdentifier(sid);
        if (identity.Value != sid) throw new ArgumentException("Expected canonical task SID");
        return identity;
    }

    internal static RawSecurityDescriptor Descriptor(string task, SecurityIdentifier owner)
    {
        var acl = new RawAcl(GenericAcl.AclRevision, 1);
        acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
            (int)Rights, ValidateTask(task), false, null));
        return new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent |
            ControlFlags.DiscretionaryAclProtected | ControlFlags.SelfRelative, owner, null, null, acl);
    }

    internal static bool HostMatches(string task, string user, IEnumerable<string> groups)
    {
        if (user != "S-1-5-19") return false;
        int count = 0;
        foreach (string group in groups)
        {
            if (!group.StartsWith("S-1-5-87-", StringComparison.Ordinal)) continue;
            if (group != task) return false;
            count++;
        }
        return count == 1;
    }

    internal static bool DesktopMatches(string expected, string owner, string image)
    {
        return DesktopMatches(expected, owner, image, DesktopImage);
    }

    internal static bool GuardMatches(string expected, string owner, string image)
    {
        return DesktopMatches(expected, owner, image, GuardImage);
    }

    private static bool DesktopMatches(string expected, string owner, string image, string expectedImage)
    {
        return !String.IsNullOrEmpty(expected) && owner == expected &&
            String.Equals(expectedImage, image, StringComparison.OrdinalIgnoreCase);
    }

    internal static string SenderPipeName(int sender)
    {
        if (sender == 1) return "SwitchboardTrial.Guard.1.v1";
        if (sender == 2) return "SwitchboardTrial.Guard.2.v1";
        throw new ArgumentOutOfRangeException("sender");
    }

    internal static void AddProcessQueryRule(RawSecurityDescriptor descriptor, string task)
    {
        var sid = ValidateTask(task);
        var acl = descriptor.DiscretionaryAcl;
        if (acl == null) throw new UnauthorizedAccessException("Missing process DACL");
        var grant = new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
            (int)ProcessQueryLimitedInformation, sid, false, null);
        foreach (GenericAce entry in acl)
            if (entry.Equals(grant)) return;
        int index = 0;
        while (index < acl.Count && (acl[index].AceFlags & AceFlags.Inherited) == 0) index++;
        acl.InsertAce(index, grant);
    }

    private static void GrantProcessQuery(string task)
    {
        var process = GetCurrentProcess();
        int length;
        GetKernelObjectSecurity(process, DaclSecurityInformation, null, 0, out length);
        if (length <= 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        var data = new byte[length];
        if (!GetKernelObjectSecurity(process, DaclSecurityInformation, data, data.Length, out length))
            throw new Win32Exception(Marshal.GetLastWin32Error());

        var descriptor = new RawSecurityDescriptor(data, 0);
        AddProcessQueryRule(descriptor, task);
        data = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(data, 0);
        // This grant exists only on the one-shot desktop process object.
        if (!SetKernelObjectSecurity(process, DaclSecurityInformation, data))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static NamedPipeServerStream Listen(string task, string name)
    {
        RawSecurityDescriptor descriptor;
        using (var user = WindowsIdentity.GetCurrent()) descriptor = Descriptor(task, user.User);
        var data = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(data, 0);
        var pin = GCHandle.Alloc(data, GCHandleType.Pinned);
        SafePipeHandle handle;
        try
        {
            var sa = new SecurityAttributes { Size = Marshal.SizeOf(typeof(SecurityAttributes)),
                Descriptor = pin.AddrOfPinnedObject(), Inherit = 0 };
            // DUPLEX | FIRST_PIPE_INSTANCE | OVERLAPPED, byte mode | REJECT_REMOTE_CLIENTS.
            handle = CreateNamedPipe(@"\\.\pipe\" + name, 0x40080003, 0x08, 1, 8192, 8192, 0, ref sa);
        }
        finally { pin.Free(); }
        try
        {
            if (handle.IsInvalid) throw new PipeUnavailableException();
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        }
        catch { handle.Dispose(); throw; }
    }

    private static void Wait(IAsyncResult operation, int timeoutMs)
    {
        if (!operation.AsyncWaitHandle.WaitOne(timeoutMs)) throw new TimeoutException("Pipe operation timed out");
    }

    internal static void WriteByte(Stream pipe, byte value)
    {
        var op = pipe.BeginWrite(new[] { value }, 0, 1, null, null);
        Wait(op, TimeoutMs);
        pipe.EndWrite(op);
    }

    internal static void ExpectByte(Stream pipe, byte value)
    {
        var data = new byte[1];
        var op = pipe.BeginRead(data, 0, 1, null, null);
        Wait(op, TimeoutMs);
        if (pipe.EndRead(op) != 1 || data[0] != value) throw new IOException("Invalid pipe protocol byte");
    }

    internal static Stream Serve(string hostTaskSid)
    {
        return Serve(hostTaskSid, Name);
    }

    internal static Stream Serve(string taskSid, int sender)
    {
        return Serve(taskSid, SenderPipeName(sender));
    }

    private static Stream Serve(string taskSid, string name)
    {
        lock (ProcessAclLock) GrantProcessQuery(taskSid);
        var pipe = Listen(taskSid, name);
        try
        {
            var op = pipe.BeginWaitForConnection(null, null);
            try { Wait(op, StartupTimeoutMs); }
            catch (TimeoutException) { throw new AcceptTimeoutException(); }
            pipe.EndWaitForConnection(op);
            // Reading the client's hello gives Windows the last writer's identity.
            ExpectByte(pipe, 1);
            WindowsIdentity peer = null;
            try
            {
                pipe.RunAsClient(delegate { peer = WindowsIdentity.GetCurrent(TokenAccessLevels.Query); });
                if (peer.ImpersonationLevel != TokenImpersonationLevel.Identification || !HostMatches(taskSid, peer))
                    throw new UnauthorizedAccessException("Unexpected pipe client");
            }
            finally { if (peer != null) peer.Dispose(); }
            WriteByte(pipe, 1);
            return pipe;
        }
        catch { pipe.Dispose(); throw; }
    }

    internal sealed class AcceptTimeoutException : TimeoutException { }

    // The pipe itself could not be created. Every other IOException belongs to one exchange.
    internal sealed class PipeUnavailableException : IOException
    {
        internal PipeUnavailableException() : base("Pipe unavailable") { }
    }

    private static bool HostMatches(string task, WindowsIdentity peer)
    {
        var groups = new List<string>();
        foreach (IdentityReference group in peer.Groups) groups.Add(group.Value);
        return HostMatches(task, peer.User.Value, groups);
    }

    private static void VerifyDesktop(NamedPipeClientStream pipe, string expected, string expectedImage)
    {
        var owner = pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)).Value;
        uint pid;
        if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || pid == 0)
            throw new UnauthorizedAccessException("Missing desktop process");
        var process = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (process == IntPtr.Zero) throw new UnauthorizedAccessException("Cannot inspect desktop process");
        try
        {
            var image = new StringBuilder(512);
            int length = image.Capacity;
            uint current;
            if (!QueryFullProcessImageName(process, 0, image, ref length) ||
                !GetNamedPipeServerProcessId(pipe.SafePipeHandle, out current) || current != pid ||
                !DesktopMatches(expected, owner, image.ToString(), expectedImage))
                throw new UnauthorizedAccessException("Unexpected desktop process");
        }
        finally { CloseHandle(process); }
    }

    internal static Stream Connect(string hostTaskSid, string expectedDesktopSid)
    {
        return Connect(hostTaskSid, expectedDesktopSid, Name, DesktopImage);
    }

    internal static Stream Connect(string taskSid, string expectedDesktopSid, int sender)
    {
        return Connect(taskSid, expectedDesktopSid, SenderPipeName(sender), GuardImage);
    }

    private static Stream Connect(string taskSid, string expectedDesktopSid, string name, string expectedImage)
    {
        ValidateTask(taskSid);
        using (var me = WindowsIdentity.GetCurrent(TokenAccessLevels.Query))
        {
            if (!HostMatches(taskSid, me))
                throw new UnauthorizedAccessException("Unexpected reader identity");
        }
        var pipe = new NamedPipeClientStream(".", name, Rights, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification, HandleInheritability.None);
        try
        {
            pipe.Connect(TimeoutMs);
            VerifyDesktop(pipe, expectedDesktopSid, expectedImage);
            WriteByte(pipe, 1);
            ExpectByte(pipe, 1);
            return pipe;
        }
        catch { pipe.Dispose(); throw; }
    }
}
