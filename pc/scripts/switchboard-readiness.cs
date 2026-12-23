using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Principal;

// Runs the installed sender's preflight under its own task SID. No key lookup,
// traffic, receipt creation or agent start. Only the process exit code escapes.
internal static class SenderReadiness
{
    private const string Release = @"C:\Program Files\SwitchboardTrial\release1";
    internal static readonly string[] ReaderAgents = {
        null, "hermes-local", "openclaw-cloud",
        "antigravity", "claude-cli", "codex", "dot", "grok-bot", "hermes-cloud", "openclaw-local"
    };
    internal const string Check =
        "import {senderStop} from './vm/switchboard/pc-send.mjs';" +
        "import {estopStatus} from './guards/protect-ward-flow.mjs';" +
        "import {checkAgentPause} from './guards/hardstops.mjs';" +
        "const blocked=senderStop(process.env,estopStatus,checkAgentPause);" +
        "process.exitCode=['openclaw-cloud','hermes-local'].every(id=>blocked(id)===false)?0:77;";

    // For legacy senders 1..2 both pair peers are checked; for 3..9 the sender's own stop state is
    // checked here while pc-line.mjs enforces the recipient's stop state before wake.
    internal static string CheckFor(int sender)
    {
        if (sender < 1 || sender >= ReaderAgents.Length) throw new ArgumentOutOfRangeException("sender");
        if (sender == 1 || sender == 2) return Check;
        string agent = ReaderAgents[sender];
        return "import {senderStop} from './vm/switchboard/pc-send.mjs';" +
            "import {estopStatus} from './guards/protect-ward-flow.mjs';" +
            "import {checkAgentPause} from './guards/hardstops.mjs';" +
            "const blocked=senderStop(process.env,estopStatus,checkAgentPause);" +
            "process.exitCode=blocked('" + agent + "')===false?0:77;";
    }

    public static int Main(string[] args)
    {
        try {
            if (args.Length != 2 || args[0].Length != 1 || args[0][0] < '1' || args[0][0] > '9') return 60;
            int n = args[0][0] - '0';
            string[] ids = args[1].Split(',');
            if (n >= ids.Length) return 60;
            using (var user = WindowsIdentity.GetCurrent()) {
                if (!Probe.Identity(n, ids, user.User.Value,
                    user.Groups.Select(g => g.Value).ToArray())) return 61;
            }
            if (!ReaderProof.ContainChildren()) return 74;
            var start = ScheduledSend.ChildStart(n, 1, Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                ScheduledSend.ReadPaths(), Environment.GetEnvironmentVariable);
            start.Arguments = "--no-addons --input-type=module -e \"" + CheckFor(n) + "\"";
            using (var child = Process.Start(start)) {
                child.StandardInput.Close();
                var output = child.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
                var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
                if (!child.WaitForExit(25000)) return 80;
                if (!System.Threading.Tasks.Task.WaitAll(new[] {output, errors}, 2000)) return 86;
                return child.ExitCode == 0 ? 0 : child.ExitCode == 77 ? 77 : 76;
            }
        } catch { return 75; }
    }
}
