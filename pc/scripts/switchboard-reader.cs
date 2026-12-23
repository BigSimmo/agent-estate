// Framework C# 5. Link with Probe and a fixed, administrator-installed role.
// The caller supplies its compiled-in role index and the three pinned task SIDs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class Reader
{
    const string Root = @"C:\Program Files\SwitchboardTrial";
    const string Op = Root + @"\op.exe";
    const string OpHash = "09626037af4aaa71703185447e111dc69761aa863e52eaafc3e0b6238f9fd1f0";
    const string Admin = "S-1-5-32-544", SystemSid = "S-1-5-18", Local = "S-1-5-19";
    internal static readonly string[] Roles = {
        "PC Host", "Hermes Local", "OpenClaw Cloud",
        "Antigravity", "Claude CLI", "Codex", "Dot", "Grok Bot", "Hermes Cloud", "OpenClaw Local"
    };
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    static void Require(bool ok)
    {
        if (!ok) throw new InvalidOperationException("Reader refused.");
    }

    static string Bin(int n) { return Path.Combine(Root, "reader-" + n + ".bin"); }

    // Only the configuration subtree inherits. All other descriptors are explicit.
    internal static bool Acl(RawSecurityDescriptor sd, string sid, bool config, bool directory, bool inherited)
    {
        const string OwnerRights = "S-1-3-4";
        if (sd.Owner == null || (!inherited && sd.Owner.Value != Admin) ||
            (inherited && (!config || (sd.Owner.Value != Local && sd.Owner.Value != Admin &&
                sd.Owner.Value != SystemSid && sd.Owner.Value != sid))) ||
            ((sd.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0) == inherited ||
            sd.DiscretionaryAcl == null || sd.DiscretionaryAcl.Count != (config ? 4 : 3)) return false;
        AceFlags flags = inherited ? AceFlags.Inherited : AceFlags.None;
        if (config && directory) flags |= AceFlags.ContainerInherit | AceFlags.ObjectInherit;
        var expected = new HashSet<string> { Admin, SystemSid, sid };
        // LocalService can own new children. An inheritable OWNER RIGHTS entry
        // replaces its implicit WRITE_DAC without granting it access to contents.
        if (config) expected.Add(OwnerRights);
        foreach (GenericAce entry in sd.DiscretionaryAcl)
        {
            var ace = entry as CommonAce;
            if (ace == null || ace.AceType != AceType.AccessAllowed || ace.AceFlags != flags ||
                !expected.Remove(ace.SecurityIdentifier.Value)) return false;
            var rights = ace.SecurityIdentifier.Value == OwnerRights
                ? FileSystemRights.ReadPermissions
                : ace.SecurityIdentifier.Value == sid
                ? (config ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute) | FileSystemRights.Synchronize
                : FileSystemRights.FullControl;
            if (ace.AccessMask != (int)rights) return false;
        }
        return expected.Count == 0;
    }

    static void Check(string path, string sid, bool directory, bool config = false, int depth = 0)
    {
        var attributes = File.GetAttributes(path);
        Require(depth <= 16 && (attributes & FileAttributes.ReparsePoint) == 0 &&
            ((attributes & FileAttributes.Directory) != 0) == directory);
        byte[] raw = directory ? Directory.GetAccessControl(path).GetSecurityDescriptorBinaryForm()
                               : File.GetAccessControl(path).GetSecurityDescriptorBinaryForm();
        Require(Acl(new RawSecurityDescriptor(raw, 0), sid, config, directory, depth != 0));
        if (directory && config)
            foreach (string child in Directory.EnumerateFileSystemEntries(path))
                Check(child, sid, (File.GetAttributes(child) & FileAttributes.Directory) != 0, true, depth + 1);
    }

    static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(); }

    internal static string Hash(string text)
    {
        byte[] bytes = Utf8.GetBytes(text);
        try { using (var sha = SHA256.Create()) return Hex(sha.ComputeHash(bytes)); }
        finally { Array.Clear(bytes, 0, bytes.Length); }
    }

    static string Field(Dictionary<string,object> data, string key, string pattern)
    {
        string value = data[key] as string;
        Require(value != null && Regex.IsMatch(value, @"\A" + pattern + @"\z"));
        return value;
    }

    internal static string Verify(int n, string record, Func<string,string,string> invoke)
    {
        Require(n >= 0 && n < Roles.Length);
        var json = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 12 };
        var data = json.DeserializeObject(record) as Dictionary<string,object>;
        Require(data != null && data.Count == 4);
        string token = Field(data, "token", @"ops_[!-~]+");
        string vault = Field(data, "vault", "[a-z0-9]{26}");
        string item = Field(data, "item", "[a-z0-9]{26}");
        string digest = Field(data, "sha256", "[0-9a-f]{64}");
        var rows = json.DeserializeObject(invoke(token, "vault list --format=json")) as object[];
        Require(rows != null && rows.Length == 1);
        var row = rows[0] as Dictionary<string,object>;
        Require(row != null && (row["id"] as string) == vault && (row["name"] as string) == "Switchboard - " + Roles[n]);
        string key = invoke(token, "read op://" + vault + "/" + item + "/password --no-newline");
        Require(key != null && Regex.IsMatch(key, @"\A[A-Za-z0-9_-]{43}\z") && Hash(key) == digest);
        return key;
    }

    // Return only a coarse status to the operator. Never include CLI output.
    internal static int FailureCode(string message)
    {
        if (Regex.IsMatch(message, "rate limit|too many requests|429", RegexOptions.IgnoreCase)) return 81;
        if (Regex.IsMatch(message, "expired|revoked|invalid token|unauthorized|sign.?in|authentication", RegexOptions.IgnoreCase)) return 82;
        if (Regex.IsMatch(message, "timeout|network|connection|lookup|TLS|certificate|dial tcp", RegexOptions.IgnoreCase)) return 83;
        if (Regex.IsMatch(message, "access is denied|permission denied|cannot open|config directory", RegexOptions.IgnoreCase)) return 84;
        return 85;
    }

    static string Run(string config, string token, string command, Action<int> stage)
    {
        var start = new ProcessStartInfo(Op, "--config \"" + config + "\" " + command) {
            WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Utf8, StandardErrorEncoding = Utf8
        };
        var env = start.EnvironmentVariables;
        env.Clear();
        env["SystemRoot"] = env["WINDIR"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        env["USERPROFILE"] = env["HOME"] = env["APPDATA"] = env["LOCALAPPDATA"] = config;
        env["TEMP"] = env["TMP"] = env["OP_CONFIG_DIR"] = config;
        env["OP_LOAD_DESKTOP_APP_SETTINGS"] = "false";
        env["OP_BIOMETRIC_UNLOCK_ENABLED"] = "false";
        env["OP_CACHE"] = "false";
        env["OP_SERVICE_ACCOUNT_TOKEN"] = token;
        using (var process = new Process { StartInfo = start })
        {
            try { Require(process.Start()); }
            finally { env.Clear(); }
            try
            {
                process.StandardInput.Close();
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(30000)) { stage(80); throw new TimeoutException(); }
                if (!Task.WaitAll(new Task[] { output, errors }, 3000)) { stage(86); throw new TimeoutException(); }
                if (process.ExitCode != 0) { stage(FailureCode(errors.Result)); throw new InvalidOperationException(); }
                return output.Result;
            }
            finally { if (!process.HasExited) process.Kill(); }
        }
    }

    internal static string Read(int n, string[] ids, Action<int> progress = null)
    {
        Action<int> stage = progress ?? delegate(int code) {};
        try
        {
            stage(61);
            Require(ids != null && (ids.Length == 3 || ids.Length == Roles.Length) && n >= 0 && n < ids.Length);
            string sid = ids[n], config = Path.Combine(Root, "op-" + n);
            using (var impersonation = WindowsIdentity.GetCurrent(true)) Require(impersonation == null);
            using (var current = WindowsIdentity.GetCurrent())
            {
                string[] groups = current.Groups.Select(g => g.Value).ToArray();
                Require(current.User.Value == Local && groups.Count(g => g.StartsWith("S-1-5-87-", StringComparison.Ordinal)) == 1 &&
                    groups.Contains(sid) && Probe.Identity(n, ids, current.User.Value, groups));
            }
            stage(62);
            foreach (string ancestor in new[] { @"C:\", @"C:\Program Files" })
                Require((File.GetAttributes(ancestor) & FileAttributes.ReparsePoint) == 0);
            Check(Root, Local, true);
            Check(Op, Local, false);
            Check(Bin(n), sid, false);
            stage(63);
            Check(config, sid, true, true);
            stage(64);
            Require(Probe.Rights(n, ids.Length, (i, access) => {
                using (File.Open(Bin(i), FileMode.Open, access, FileShare.Read)) { }
            }));
            // Keep the checked executable open without write/delete sharing for both calls.
            stage(65);
            using (var binary = File.Open(Op, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                using (var sha = SHA256.Create()) Require(Hex(sha.ComputeHash(binary)) == OpHash);
                stage(66);
                byte[] clear = ProtectedData.Unprotect(File.ReadAllBytes(Bin(n)), null, DataProtectionScope.LocalMachine);
                try
                {
                    stage(67);
                    return Verify(n, Utf8.GetString(clear), (token, command) => {
                        bool list = command == "vault list --format=json";
                        Check(config, sid, true, true);
                        stage(list ? 68 : 71);
                        string result = Run(config, token, command, stage);
                        stage(list ? 69 : 72);
                        Check(config, sid, true, true);
                        stage(list ? 70 : 73);
                        return result;
                    });
                }
                finally { Array.Clear(clear, 0, clear.Length); }
            }
        }
        catch { throw new InvalidOperationException("Switchboard reader unavailable."); }
    }
}
