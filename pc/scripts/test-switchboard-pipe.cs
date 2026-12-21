using System;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;

// Compile alongside switchboard-pipe.cs with /main:TestPipe. No pipe is opened.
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
            PipeAccessRights.ReadPermissions | PipeAccessRights.Synchronize));
        Require((ace.AccessMask & (int)PipeAccessRights.CreateNewInstance) == 0);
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
        Console.WriteLine("PASS synthetic pipe ACL and peer validators");
    }
}
