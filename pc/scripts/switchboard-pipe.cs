using System;
using System.Collections.Generic;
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
    private const string Desktop = @"C:\Program Files\SwitchboardTrial\SwitchboardDesktop.exe";
    private const int TimeoutMs = 5000;
    private const PipeAccessRights Rights = PipeAccessRights.ReadData | PipeAccessRights.WriteData |
        PipeAccessRights.ReadPermissions | PipeAccessRights.Synchronize;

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

    private static void ValidateTask(string sid)
    {
        if (String.IsNullOrEmpty(sid) || !sid.StartsWith("S-1-5-87-", StringComparison.Ordinal) ||
            sid.Split('-').Length != 9 || new SecurityIdentifier(sid).Value != sid)
            throw new ArgumentException("Expected canonical task SID");
    }

    internal static RawSecurityDescriptor Descriptor(string task, SecurityIdentifier owner)
    {
        ValidateTask(task);
        var acl = new RawAcl(GenericAcl.AclRevision, 1);
        acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
            (int)Rights, new SecurityIdentifier(task), false, null));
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
        return !String.IsNullOrEmpty(expected) && owner == expected &&
            String.Equals(Desktop, image, StringComparison.OrdinalIgnoreCase);
    }

    private static NamedPipeServerStream Listen(string task)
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
            handle = CreateNamedPipe(@"\\.\pipe\" + Name, 0x40080003, 0x08, 1, 8192, 8192, 0, ref sa);
        }
        finally { pin.Free(); }
        try
        {
            if (handle.IsInvalid) throw new IOException("Pipe unavailable");
            return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
        }
        catch { handle.Dispose(); throw; }
    }

    private static void Wait(IAsyncResult operation)
    {
        if (!operation.AsyncWaitHandle.WaitOne(TimeoutMs)) throw new TimeoutException("Pipe handshake timed out");
    }

    // A fixed, non-secret byte lets Windows identify the last writer. No application
    // bytes are accepted until both ends have completed their independent checks.
    private static void Hello(Stream pipe, bool send)
    {
        byte[] b = { 1 };
        if (send)
        {
            var op = pipe.BeginWrite(b, 0, 1, null, null);
            Wait(op);
            pipe.EndWrite(op);
        }
        else
        {
            var op = pipe.BeginRead(b, 0, 1, null, null);
            Wait(op);
            if (pipe.EndRead(op) != 1 || b[0] != 1) throw new IOException("Invalid handshake");
        }
    }

    internal static Stream Serve(string hostTaskSid)
    {
        var pipe = Listen(hostTaskSid);
        try
        {
            var op = pipe.BeginWaitForConnection(null, null);
            Wait(op);
            pipe.EndWaitForConnection(op);
            Hello(pipe, false);
            bool accepted = false;
            pipe.RunAsClient(delegate
            {
                using (var peer = WindowsIdentity.GetCurrent(true))
                {
                    if (peer == null || peer.ImpersonationLevel != TokenImpersonationLevel.Identification) return;
                    var groups = new List<string>();
                    foreach (IdentityReference group in peer.Groups) groups.Add(group.Value);
                    accepted = HostMatches(hostTaskSid, peer.User.Value, groups) &&
                        new WindowsPrincipal(peer).IsInRole(new SecurityIdentifier(hostTaskSid));
                }
            });
            if (!accepted) throw new UnauthorizedAccessException("Unexpected pipe client");
            Hello(pipe, true);
            return pipe;
        }
        catch { pipe.Dispose(); throw; }
    }

    private static void VerifyDesktop(NamedPipeClientStream pipe, string expected)
    {
        var owner = pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)).Value;
        uint pid;
        if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || pid == 0)
            throw new UnauthorizedAccessException("Missing desktop process");
        var process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) throw new UnauthorizedAccessException("Cannot inspect desktop process");
        try
        {
            var image = new StringBuilder(512);
            int length = image.Capacity;
            uint current;
            if (!QueryFullProcessImageName(process, 0, image, ref length) ||
                !GetNamedPipeServerProcessId(pipe.SafePipeHandle, out current) || current != pid ||
                !DesktopMatches(expected, owner, image.ToString()))
                throw new UnauthorizedAccessException("Unexpected desktop process");
        }
        finally { CloseHandle(process); }
    }

    internal static Stream Connect(string hostTaskSid, string expectedDesktopSid)
    {
        ValidateTask(hostTaskSid);
        using (var me = WindowsIdentity.GetCurrent())
        {
            var groups = new List<string>();
            foreach (IdentityReference group in me.Groups) groups.Add(group.Value);
            if (!HostMatches(hostTaskSid, me.User.Value, groups))
                throw new UnauthorizedAccessException("Unexpected reader identity");
        }
        var pipe = new NamedPipeClientStream(".", Name, Rights, PipeOptions.Asynchronous,
            TokenImpersonationLevel.Identification, HandleInheritability.None);
        try
        {
            pipe.Connect(TimeoutMs);
            VerifyDesktop(pipe, expectedDesktopSid);
            Hello(pipe, true);
            Hello(pipe, false);
            return pipe;
        }
        catch { pipe.Dispose(); throw; }
    }
}
