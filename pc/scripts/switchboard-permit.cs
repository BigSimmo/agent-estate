using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;

internal static class Permit
{
    private const string Image = @"C:\Program Files\SwitchboardTrial\SwitchboardGuard.exe";
    private const string Admin = "S-1-5-32-544";
    private const string SystemSid = "S-1-5-18";
    private const int Blocked = 77;
    private const int Failed = 1;
    private const int CheckMs = 4000;
    // A departing sender can briefly hold the only pipe instance open.
    private const int PipeRetryMs = 15000;
    private const int LifetimeMs = (48 * 60 + 10) * 60 * 1000;

    internal static bool ReadAcl(RawSecurityDescriptor descriptor, out string desktop, out HashSet<string> tasks)
    {
        desktop = null;
        tasks = new HashSet<string>(StringComparer.Ordinal);
        var acl = descriptor.DiscretionaryAcl;
        if (descriptor.Owner == null || descriptor.Owner.Value != Admin ||
            (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 ||
            acl == null || (acl.Count != 5 && acl.Count != 12)) return false;

        var managers = new HashSet<string> { Admin, SystemSid };
        const int readExecute = (int)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
        foreach (GenericAce entry in acl)
        {
            var ace = entry as CommonAce;
            if (ace == null || ace.AceType != AceType.AccessAllowed || ace.AceFlags != AceFlags.None) return false;
            string sid = ace.SecurityIdentifier.Value;
            if (sid == Admin || sid == SystemSid)
            {
                if (!managers.Remove(sid) || ace.AccessMask != (int)FileSystemRights.FullControl) return false;
            }
            else if (ace.AccessMask != readExecute) return false;
            else if (sid.StartsWith("S-1-5-21-", StringComparison.Ordinal) && sid.Split('-').Length == 8)
            {
                if (desktop != null) return false;
                desktop = sid;
            }
            else
            {
                try { TrialPipe.ValidateTask(sid); }
                catch (ArgumentException) { return false; }
                if (!tasks.Add(sid)) return false;
            }
        }
        return managers.Count == 0 && desktop != null && (tasks.Count == 2 || tasks.Count == 9);
    }

    internal static string[] TrialIds(string csv)
    {
        string[] ids = csv.Split(',');
        if ((ids.Length != 3 && ids.Length != 10) || ids.Distinct(StringComparer.Ordinal).Count() != ids.Length)
            throw new ArgumentException("Expected three or ten distinct task SIDs");
        foreach (string id in ids) TrialPipe.ValidateTask(id);
        return ids;
    }

    internal static bool HasSenderSids(HashSet<string> tasks, string[] ids)
    {
        return tasks.SetEquals(ids.Skip(1));
    }

    internal static string QueryTask(HashSet<string> tasks, string user, string[] groups)
    {
        return tasks.SingleOrDefault(task => TrialPipe.HostMatches(task, user, groups));
    }

    private static int Remaining(Stopwatch clock, int limit)
    {
        return (int)Math.Max(0, limit - clock.ElapsedMilliseconds);
    }

    internal static int TimedCheck(Func<Stopwatch, int> check, int limit)
    {
        var clock = Stopwatch.StartNew();
        var work = Task.Run(delegate
        {
            try { return Remaining(clock, limit) == 0 ? Failed : check(clock); }
            catch (Exception) { return Failed; }
        });
        if (!work.Wait(Remaining(clock, limit)) || Remaining(clock, limit) == 0) return Failed;
        int result = work.Result;
        return result == 0 || result == Blocked ? result : Failed;
    }

    private static int CheckSender(int sender, Stopwatch clock)
    {
        var start = ScheduledSend.ChildStart(sender, 1, Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            ScheduledSend.ReadPaths(), Environment.GetEnvironmentVariable);
        start.Arguments = "--no-addons --input-type=module -e \"" + SenderReadiness.CheckFor(sender) + "\"";
        if (Remaining(clock, CheckMs) == 0) return Failed;
        using (var child = Process.Start(start))
        {
            try
            {
                child.StandardInput.Close();
                var output = child.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
                var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
                if (!child.WaitForExit(Remaining(clock, CheckMs)) ||
                    !Task.WaitAll(new[] { output, errors }, Remaining(clock, CheckMs))) return Failed;
                return child.ExitCode;
            }
            finally { if (!child.HasExited) child.Kill(); }
        }
    }

    private static void ServeSender(string task, int sender, Stopwatch lifetime)
    {
        ServeLoop(check => StopPipe.ServeOnce(task, sender, check), clock => CheckSender(sender, clock), lifetime, LifetimeMs);
    }

    // A slow or failed check answers Stop, and a broken exchange answers nothing. Both block that send only.
    // The loop ends with the lifetime, or when the pipe cannot be created.
    internal static void ServeLoop(Action<Func<bool>> serve, Func<Stopwatch, int> check, Stopwatch lifetime, int lifetimeMs)
    {
        Stopwatch unavailable = null;
        while (Remaining(lifetime, lifetimeMs) != 0)
        {
            try
            {
                serve(delegate
                {
                    int budget = Math.Min(CheckMs, Remaining(lifetime, lifetimeMs));
                    return TimedCheck(check, budget) == 0 && Remaining(lifetime, lifetimeMs) != 0;
                });
                unavailable = null;
            }
            catch (TrialPipe.AcceptTimeoutException) { unavailable = null; }
            catch (TrialPipe.PipeUnavailableException)
            {
                if (unavailable == null) unavailable = Stopwatch.StartNew();
                if (Remaining(unavailable, PipeRetryMs) == 0) throw;
                Thread.Sleep(100);
            }
            catch (Win32Exception) { throw; }
            catch (Exception)
            {
                unavailable = null;
                Thread.Sleep(100);
            }
        }
    }

    public static int Main(string[] args)
    {
        try
        {
            if (args.Length != 2 || !String.Equals(typeof(Permit).Assembly.Location, Image, StringComparison.OrdinalIgnoreCase) ||
                (File.GetAttributes(Image) & FileAttributes.ReparsePoint) != 0) return Blocked;
            var descriptor = new RawSecurityDescriptor(File.GetAccessControl(Image).GetSecurityDescriptorBinaryForm(), 0);
            string desktop;
            HashSet<string> tasks;
            if (!ReadAcl(descriptor, out desktop, out tasks)) return Blocked;
            using (var me = WindowsIdentity.GetCurrent())
            {
                if (args[0] == "desktop")
                {
                    string[] ids = TrialIds(args[1]);
                    if (me.User.Value != desktop || new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator) ||
                        !HasSenderSids(tasks, ids) || !ReaderProof.ContainChildren()) return Blocked;
                    var lifetime = Stopwatch.StartNew();
                    var servers = new Task[ids.Length - 1];
                    for (int i = 0; i < servers.Length; i++)
                    {
                        int senderIndex = i + 1;
                        string sid = ids[senderIndex];
                        servers[i] = Task.Run(() => ServeSender(sid, senderIndex, lifetime));
                    }
                    Task.WaitAny(servers, Remaining(lifetime, LifetimeMs));
                    return Blocked;
                }

                bool query = args[0] == "query";
                string role = query ? args[1] : args[0];
                if (role.Length != 1 || role[0] < '1' || role[0] > '9') return Blocked;
                int sender = role[0] - '0';
                string[] groups = me.Groups.Select(group => group.Value).ToArray();
                string task = QueryTask(tasks, me.User.Value, groups);
                if (task == null) return Blocked;
                if (!query)
                {
                    string[] ids = TrialIds(args[1]);
                    if (sender >= ids.Length || !HasSenderSids(tasks, ids) || task != ids[sender]) return Blocked;
                }
                return StopPipe.Clear(task, desktop, sender) ? 0 : Blocked;
            }
        }
        catch (Exception) { return Blocked; }
    }
}
