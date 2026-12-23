using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Principal;

// No profile, network, child processes, message data or credentials.
class Probe {
    internal static bool Identity(int n, string[] ids, string user, string[] groups) {
        if (user!="S-1-5-19" || ids==null || (ids.Length!=3 && ids.Length!=10) || n<0 || n>=ids.Length) return false;
        HashSet<string> unique=new HashSet<string>(ids, StringComparer.Ordinal);
        if (unique.Count!=ids.Length) return false;
        int count=0;
        foreach (string group in groups) {
            if (!group.StartsWith("S-1-5-87-", StringComparison.Ordinal)) continue;
            if (group!=ids[n]) return false;
            count++;
        }
        return count==1;
    }
    internal static bool Rights(int n, Action<int, FileAccess> open) {
        return Rights(n, 3, open);
    }
    internal static bool Rights(int n, int total, Action<int, FileAccess> open) {
        if (total!=3 && total!=10) return false;
        for(int j=0; j<total; j++) {
            foreach (FileAccess mode in new []{FileAccess.Read, FileAccess.Write}) {
                bool allowed=false;
                try { open(j, mode); allowed=true; }
                catch (UnauthorizedAccessException) {}
                if (allowed != (j==n && mode==FileAccess.Read)) return false;
            }
        }
        return true;
    }
    static int Main(string[] args) {
        try {
            if (args.Length!=2) return 40;
            int n=int.Parse(args[0]);
            string[] ids=args[1].Split(',');
            using (WindowsIdentity me=WindowsIdentity.GetCurrent()) {
                IdentityReferenceCollection groups=me.Groups;
                string[] sids=new string[groups.Count];
                for(int i=0;i<groups.Count;i++) sids[i]=groups[i].Value;
                if (!Identity(n,ids,me.User.Value,sids)) return 41;
            }
            return Rights(n, ids.Length, delegate(int j, FileAccess mode) {
                string file=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"reader-"+j+".marker");
                using (File.Open(file, FileMode.Open, mode, FileShare.ReadWrite)) {}
            }) ? 0 : 42;
        }
        catch (IOException) { return 44; }
        catch (Exception) { return 43; }
    }
}
