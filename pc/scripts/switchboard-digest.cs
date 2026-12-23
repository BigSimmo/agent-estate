using System;
using System.Collections.Generic;
using System.IO;
using System.Security.AccessControl;
using System.Text;
using System.Text.RegularExpressions;

// Framework C# 5. One-shot scheduled export of the verifier for this reader.
internal static class Digest
{
    const string Root = @"C:\Program Files\SwitchboardTrial";
    const string Admin = "S-1-5-32-544", SystemSid = "S-1-5-18";
    const FileSystemRights TaskRights = FileSystemRights.ReadAndExecute |
        FileSystemRights.Write | FileSystemRights.Synchronize;

    internal static bool Acl(RawSecurityDescriptor descriptor, string taskSid)
    {
        const ControlFlags Required = ControlFlags.DiscretionaryAclProtected | ControlFlags.DiscretionaryAclPresent;
        var acl = descriptor.DiscretionaryAcl;
        if (descriptor.Owner == null || descriptor.Owner.Value != Admin ||
            (descriptor.ControlFlags & Required) != Required || acl == null || acl.Count != 3) return false;

        var expected = new HashSet<string> { Admin, SystemSid, taskSid };
        foreach (GenericAce entry in acl)
        {
            var ace = entry as CommonAce;
            if (ace == null || ace.AceType != AceType.AccessAllowed || ace.AceFlags != AceFlags.None ||
                !expected.Remove(ace.SecurityIdentifier.Value)) return false;
            var rights = ace.SecurityIdentifier.Value == taskSid ? TaskRights : FileSystemRights.FullControl;
            if (ace.AccessMask != (int)rights) return false;
        }
        return expected.Count == 0;
    }

    internal static void WriteDigest(Stream file, string key)
    {
        if (file.Length != 0 || key == null || !Regex.IsMatch(key, @"\A[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\z"))
            throw new InvalidOperationException();
        byte[] digest = Encoding.ASCII.GetBytes(Reader.Hash(key));
        file.Write(digest, 0, digest.Length);
    }

    public static int Main(string[] args)
    {
        int result = 60;
        try
        {
            if (args.Length != 2 || args[0].Length != 1 || args[0][0] < '0' || args[0][0] > '9') return result;
            int index = args[0][0] - '0';
            string[] ids = args[1].Split(',');
            if ((ids.Length != 3 && ids.Length != 10) || index >= ids.Length) return result;
            if (!ReaderProof.ContainChildren()) return 74;
            string key = Reader.Read(index, ids, code => result = code);

            result = 75;
            string path = Path.Combine(Root, "check-" + index + ".sha256");
            if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return result;
            // Reader validates the protected parent. Only the administrator can replace the leaf.
            using (var file = File.Open(path, FileMode.Open, FileAccess.Write, FileShare.None))
            {
                var descriptor = new RawSecurityDescriptor(file.GetAccessControl().GetSecurityDescriptorBinaryForm(), 0);
                if (!Acl(descriptor, ids[index])) return result;
                result = 76;
                WriteDigest(file, key);
                file.Flush(true);
            }
            return 0;
        }
        catch { return result; }
    }
}
