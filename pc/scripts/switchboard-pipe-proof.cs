using System;
using System.IO;
using System.Linq;
using System.Security.Principal;
using System.Security.AccessControl;

// Fixed synthetic bytes only. This executable has no credential or agent code.
internal static class PipeProof {
    const string Image = @"C:\Program Files\SwitchboardTrial\SwitchboardDesktop.exe";
    static int Main(string[] args) {
        int stage = 80;
        try {
            if (!String.Equals(typeof(PipeProof).Assembly.Location, Image, StringComparison.OrdinalIgnoreCase)) return stage;
            var rules = File.GetAccessControl(Image).GetAccessRules(true,false,typeof(SecurityIdentifier))
                .Cast<FileSystemAccessRule>().Select(r => r.IdentityReference.Value).ToArray();
            string desktop = rules.Single(id => id.StartsWith("S-1-5-21-", StringComparison.Ordinal));
            string task = rules.Single(id => id.StartsWith("S-1-5-87-", StringComparison.Ordinal));
            using (var me = WindowsIdentity.GetCurrent()) {
                if (args.Length == 1 && args[0] == "desktop" && me.User.Value == desktop &&
                    !new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator)) {
                    stage = 81;
                    using (var pipe = TrialPipe.Serve(task))
                        return Desktop.Exchange(pipe,true) == 0 ? 0 : 82;
                }
                if (args.Length != 2 || args[0] != "0" || args[1].Split(',')[0] != task || me.User.Value != "S-1-5-19")
                    return 83;
                stage = 84;
                using (var pipe = TrialPipe.Connect(task,desktop))
                    return Desktop.Exchange(pipe,false) == 0 ? 0 : 85;
            }
        } catch (TimeoutException) {return 86;}
          catch (UnauthorizedAccessException) {return 87;}
          catch (IOException) {return 88;}
          catch {return stage;}
    }
}
