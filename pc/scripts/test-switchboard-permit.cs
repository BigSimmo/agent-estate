using System;
using System.IO;
using System.Collections.Generic;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

// Compile the Permit sources with /main:TestPermit. No processes or IPC are opened.
internal static class TestPermit
{
    private const string Desktop = "S-1-5-21-1-2-3-1001";
    private const string Host = "S-1-5-87-1-2-3-4-5";
    private const string First = "S-1-5-87-1-2-3-4-6";
    private const string Second = "S-1-5-87-1-2-3-4-7";

    private static void Require(bool ok)
    {
        if (!ok) throw new Exception("Synthetic permit check failed");
    }

    private static RawSecurityDescriptor Descriptor(FileSystemRights senderRights, bool protect)
    {
        var admin = new SecurityIdentifier("S-1-5-32-544");
        var acl = new RawAcl(GenericAcl.AclRevision, 5);
        foreach (string sid in new[] { admin.Value, "S-1-5-18", Desktop, First, Second })
        {
            var rights = sid == First || sid == Second ? senderRights : sid == Desktop
                ? FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize : FileSystemRights.FullControl;
            acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed,
                (int)rights, new SecurityIdentifier(sid), false, null));
        }
        var flags = ControlFlags.DiscretionaryAclPresent;
        if (protect) flags |= ControlFlags.DiscretionaryAclProtected;
        return new RawSecurityDescriptor(flags, admin, null, null, acl);
    }

    public static void Main()
    {
        const FileSystemRights rx = FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize;
        string desktop;
        HashSet<string> tasks;
        Require(!Permit.ReadAcl(Descriptor(FileSystemRights.FullControl, true), out desktop, out tasks));
        Require(!Permit.ReadAcl(Descriptor(rx, false), out desktop, out tasks));
        Require(Permit.ReadAcl(Descriptor(rx, true), out desktop, out tasks) && desktop == Desktop);
        var ids = Permit.TrialIds(Host + "," + First + "," + Second);
        Require(Permit.HasSenderSids(tasks, ids));
        Require(!Permit.HasSenderSids(tasks, new[] { First, Host, Second }));
        Require(Permit.QueryTask(tasks, "S-1-5-19", new[] { First, "S-1-5-11" }) == First);
        Require(Permit.QueryTask(tasks, "S-1-5-19", new[] { Second }) == Second);
        Require(Permit.QueryTask(tasks, "S-1-5-19", new[] { Host }) == null);
        Require(Permit.QueryTask(tasks, "S-1-5-19", new[] { First, Second }) == null);
        Require(Permit.QueryTask(tasks, Desktop, new[] { First }) == null);

        Require(Permit.TimedCheck(clock => 0, 1000) == 0);
        Require(Permit.TimedCheck(clock => 77, 1000) == 77);
        Require(Permit.TimedCheck(clock => { throw new IOException(); }, 1000) == 1);
        Require(Permit.TimedCheck(clock => { Thread.Sleep(100); return 0; }, 10) == 1);
        Console.WriteLine("PASS synthetic permit ACL, identities and decision deadline");
    }
}
