using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;

internal static class TestNineAgents
{
    static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException("FAIL: " + message);
    }

    static void ExpectThrow(Action action, string message)
    {
        bool threw = false;
        try { action(); } catch (Exception) { threw = true; }
        if (!threw) throw new InvalidOperationException("FAIL (expected throw): " + message);
    }

    static string[] MakeSids(int count)
    {
        var ids = new string[count];
        for (int i = 0; i < count; i++) ids[i] = "S-1-5-87-1-2-3-4-" + (i + 1);
        return ids;
    }

    static RawSecurityDescriptor MakePermitAcl(string desktop, string[] senders, bool protectedAcl = true, string owner = "S-1-5-32-544")
    {
        var acl = new RawAcl(GenericAcl.AclRevision, 3 + senders.Length);
        int idx = 0;
        acl.InsertAce(idx++, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, (int)FileSystemRights.FullControl, new SecurityIdentifier("S-1-5-32-544"), false, null));
        acl.InsertAce(idx++, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, (int)FileSystemRights.FullControl, new SecurityIdentifier("S-1-5-18"), false, null));
        int rx = (int)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
        acl.InsertAce(idx++, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, rx, new SecurityIdentifier(desktop), false, null));
        foreach (string s in senders)
            acl.InsertAce(idx++, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, rx, new SecurityIdentifier(s), false, null));
        ControlFlags flags = ControlFlags.DiscretionaryAclPresent | ControlFlags.SelfRelative;
        if (protectedAcl) flags |= ControlFlags.DiscretionaryAclProtected;
        return new RawSecurityDescriptor(flags, new SecurityIdentifier(owner), null, null, acl);
    }

    static int Main()
    {
        string[] sids3 = MakeSids(3);
        string[] sids10 = MakeSids(10);
        string desktop = "S-1-5-21-100-200-300-1000";

        // 1. Probe identity & rights for 3 and 10 roles
        for (int i = 0; i < 3; i++)
            Check(Probe.Identity(i, sids3, "S-1-5-19", new[] { sids3[i] }), "Probe.Identity 3 #" + i);
        for (int i = 0; i < 10; i++)
            Check(Probe.Identity(i, sids10, "S-1-5-19", new[] { sids10[i] }), "Probe.Identity 10 #" + i);
        Check(!Probe.Identity(0, MakeSids(4), "S-1-5-19", new[] { sids3[0] }), "Probe.Identity rejects len 4");
        Check(!Probe.Identity(0, MakeSids(9), "S-1-5-19", new[] { sids3[0] }), "Probe.Identity rejects len 9");
        Check(!Probe.Identity(10, sids10, "S-1-5-19", new[] { sids10[0] }), "Probe.Identity rejects oob index");
        string[] dup10 = (string[])sids10.Clone();
        dup10[9] = dup10[0];
        Check(!Probe.Identity(0, dup10, "S-1-5-19", new[] { dup10[0] }), "Probe.Identity rejects duplicate SID");
        Check(Probe.Rights(9, 10, (j, access) => {
            if (!(j == 9 && access == FileAccess.Read)) throw new UnauthorizedAccessException();
        }), "Probe.Rights 10 #9");

        // 2. Reader display names (10 roles)
        Check(Reader.Roles.Length == 10, "Reader.Roles length 10");
        Check(Reader.Roles[0] == "PC Host" && Reader.Roles[1] == "Hermes Local" && Reader.Roles[2] == "OpenClaw Cloud", "Reader.Roles 0..2 preserved");
        Check(Reader.Roles[3] == "Antigravity" && Reader.Roles[9] == "OpenClaw Local", "Reader.Roles 3 & 9");

        // 3. Permit TrialIds / ReadAcl / HasSenderSids for 3 and 10
        Check(Permit.TrialIds(String.Join(",", sids3)).Length == 3, "Permit.TrialIds 3");
        Check(Permit.TrialIds(String.Join(",", sids10)).Length == 10, "Permit.TrialIds 10");
        ExpectThrow(() => Permit.TrialIds(String.Join(",", MakeSids(5))), "Permit.TrialIds rejects 5");

        string parsedDesktop;
        HashSet<string> tasks;
        Check(Permit.ReadAcl(MakePermitAcl(desktop, sids3.Skip(1).ToArray()), out parsedDesktop, out tasks) && tasks.Count == 2 && Permit.HasSenderSids(tasks, sids3), "Permit.ReadAcl 2 senders");
        Check(Permit.ReadAcl(MakePermitAcl(desktop, sids10.Skip(1).ToArray()), out parsedDesktop, out tasks) && tasks.Count == 9 && Permit.HasSenderSids(tasks, sids10), "Permit.ReadAcl 9 senders");
        Check(!Permit.ReadAcl(MakePermitAcl(desktop, MakeSids(5)), out parsedDesktop, out tasks), "Permit.ReadAcl rejects 5 senders");

        // 4. RuntimeHost.ReadImageAcl (B2)
        string imgDesktop, imgTask;
        Check(RuntimeHost.ReadImageAcl(MakePermitAcl(desktop, new[] { sids10[0] }), out imgDesktop, out imgTask) && imgDesktop == desktop && imgTask == sids10[0], "ReadImageAcl valid");
        Check(!RuntimeHost.ReadImageAcl(MakePermitAcl(desktop, new[] { sids10[0] }, false), out imgDesktop, out imgTask), "ReadImageAcl rejects unprotected");
        Check(!RuntimeHost.ReadImageAcl(MakePermitAcl(desktop, new[] { sids10[0] }, true, "S-1-5-18"), out imgDesktop, out imgTask), "ReadImageAcl rejects non-admin owner");
        Check(!RuntimeHost.ReadImageAcl(MakePermitAcl(desktop, new[] { sids10[0], sids10[1] }), out imgDesktop, out imgTask), "ReadImageAcl rejects extra ACE");

        // 5. Pipe names & SenderReadiness for 1..9
        for (int s = 1; s <= 9; s++)
        {
            Check(TrialPipe.SenderPipeName(s) == "SwitchboardTrial.Guard." + s + ".v1", "SenderPipeName #" + s);
            string code = SenderReadiness.CheckFor(s);
            if (s >= 3) Check(code.Contains("'" + ScheduledSend.ReaderRoles[s] + "'"), "CheckFor #" + s);
        }
        ExpectThrow(() => TrialPipe.SenderPipeName(0), "SenderPipeName rejects 0");
        ExpectThrow(() => TrialPipe.SenderPipeName(10), "SenderPipeName rejects 10");
        ExpectThrow(() => SenderReadiness.CheckFor(0), "CheckFor rejects 0");
        ExpectThrow(() => SenderReadiness.CheckFor(10), "CheckFor rejects 10");

        // 6. ScheduledSend direction & receipt validation for all 9 agents
        int pairs = 0;
        foreach (string from in ScheduledSend.AgentIds)
        {
            Check(!ScheduledSend.IsValidDirection(from + "->" + from), "Reject self direction " + from);
            foreach (string to in ScheduledSend.AgentIds)
            {
                if (from == to) continue;
                Check(ScheduledSend.IsValidDirection(from + "->" + to), "Valid direction " + from + "->" + to);
                pairs++;
            }
        }
        Check(pairs == 72, "72 valid ordered pairs");
        Check(!ScheduledSend.IsValidDirection("pc->codex") && !ScheduledSend.IsValidDirection("codex->unknown"), "Reject invalid directions");

        long start = 1800000000000L;
        byte[] rec3 = System.Text.Encoding.ASCII.GetBytes("{\"id\":\"trial-1800000000000-0\",\"index\":0,\"direction\":\"antigravity->codex\",\"status\":\"answered\",\"elapsedMs\":10,\"spawned_ms\":2,\"answered_ms\":8}\n");
        Check(ScheduledSend.Receipt(rec3, 3, start, 0), "Receipt accepts reader 3 antigravity->codex");
        Check(!ScheduledSend.Receipt(rec3, 4, start, 0), "Receipt rejects mismatched reader 4");
        Check(!ScheduledSend.Receipt(rec3, 2, start, 0), "Receipt keeps reader 2 strict");
        ExpectThrow(() => ScheduledSend.Record(3, start, 0, "unresolved:unconfirmed", 10), "Record rejects out-of-range reader 3");
        ExpectThrow(() => ScheduledSend.Record(0, start, 0, "unresolved:unconfirmed", 10), "Record rejects reader 0");

        Console.WriteLine("PASS 9-agent C# checks");
        return 0;
    }
}
