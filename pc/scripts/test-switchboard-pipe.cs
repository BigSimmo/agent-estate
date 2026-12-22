using System;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;

// Compile with switchboard-pipe.cs and switchboard-desktop.cs, /main:TestPipe.
internal static class TestPipe
{
    private static void Require(bool value)
    {
        if (!value) throw new Exception("Pipe policy check failed");
    }

    public static void Main()
    {
        const string task = "S-1-5-87-1-2-3-4-5";
        const string other = "S-1-5-87-5-4-3-2-1";
        const string user = "S-1-5-21-1-2-3-1001";
        const string exe = @"C:\Program Files\SwitchboardTrial\SwitchboardDesktop.exe";
        var descriptor = TrialPipe.Descriptor(task, new SecurityIdentifier(user));
        Require(descriptor.Owner.Value == user);
        Require((descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0);
        var acl = descriptor.DiscretionaryAcl;
        Require(acl.Count == 1);
        var ace = (CommonAce)acl[0];
        Require(ace.AceQualifier == AceQualifier.AccessAllowed && ace.SecurityIdentifier.Value == task);
        Require(ace.AccessMask == (int)(PipeAccessRights.ReadData | PipeAccessRights.WriteData |
            PipeAccessRights.ReadAttributes | PipeAccessRights.ReadPermissions | PipeAccessRights.Synchronize));
        Require((ace.AccessMask & (int)PipeAccessRights.CreateNewInstance) == 0);

        var processAcl = new RawAcl(GenericAcl.AclRevision, 2);
        var explicitRule = new CommonAce(AceFlags.None, AceQualifier.AccessDenied, 0x20,
            new SecurityIdentifier(other), false, null);
        var inheritedRule = new CommonAce(AceFlags.Inherited, AceQualifier.AccessAllowed, 0x20000,
            new SecurityIdentifier(user), false, null);
        processAcl.InsertAce(0, explicitRule);
        processAcl.InsertAce(1, inheritedRule);
        var processDescriptor = new RawSecurityDescriptor(descriptor.ControlFlags, descriptor.Owner,
            null, null, processAcl);
        TrialPipe.AddProcessQueryRule(processDescriptor, task);
        Require(processDescriptor.Owner.Value == user && processDescriptor.ControlFlags == descriptor.ControlFlags);
        Require(processAcl.Count == 3 && processAcl[0].Equals(explicitRule) && processAcl[2].Equals(inheritedRule));
        var query = (CommonAce)processAcl[1];
        Require(query.AceQualifier == AceQualifier.AccessAllowed && query.SecurityIdentifier.Value == task &&
            query.AceFlags == AceFlags.None && query.AccessMask == 0x1000);

        bool refused = false;
        try { TrialPipe.Descriptor("S-1-5-19", new SecurityIdentifier(user)); }
        catch (ArgumentException) { refused = true; }
        Require(refused);
        Require(TrialPipe.HostMatches(task, "S-1-5-19", new[] { task, "S-1-5-11" }));
        Require(!TrialPipe.HostMatches(task, user, new[] { task }));
        Require(!TrialPipe.HostMatches(task, "S-1-5-19", new[] { other }));
        Require(!TrialPipe.HostMatches(task, "S-1-5-19", new[] { task, other }));
        Require(TrialPipe.DesktopMatches(user, user, exe));
        Require(!TrialPipe.DesktopMatches(user, "S-1-5-19", exe));
        Require(!TrialPipe.DesktopMatches(user, user, exe + ".bak"));
        Require(!TrialPipe.DesktopMatches(user, user, null));

        var desktop = new byte[] { 0x41, 0, 0x43 };
        using (var pipe = new MemoryStream(desktop)) Require(Desktop.Exchange(pipe, true) == 0);
        Require(desktop[1] == 0x42);
        var host = new byte[] { 0, 0x42, 0 };
        using (var pipe = new MemoryStream(host)) Require(Desktop.Exchange(pipe, false) == 0);
        Require(host[0] == 0x41 && host[2] == 0x43);
        using (var pipe = new MemoryStream(new byte[] { 0x41, 0, 0 }))
            Require(Desktop.Exchange(pipe, true) == 1);
        using (var pipe = new MemoryStream()) Require(Desktop.Exchange(pipe, true) == 1);
        Console.WriteLine("PASS synthetic pipe ACL, peer validators and round trip");
    }
}
