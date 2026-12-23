using System;
using System.IO;
using System.Security.AccessControl;
using System.Text;

// Compile with /main:TestDigest. Uses synthetic descriptors and memory only.
internal static class TestDigest
{
    const string Task = "S-1-5-87-100-101-102-103-104";

    static void Check(bool valid)
    {
        if (!valid) throw new Exception("Synthetic digest check failed.");
    }

    static void Reject(MemoryStream file, string key)
    {
        long length = file.Length;
        try { Digest.WriteDigest(file, key); }
        catch (InvalidOperationException) { Check(file.Length == length); return; }
        throw new Exception("Synthetic digest rejection failed.");
    }

    static int Main()
    {
        string sddl = "O:BAG:SYD:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;0x1201bf;;;" + Task + ")";
        Check(Digest.Acl(new RawSecurityDescriptor(sddl), Task));
        foreach (string wrong in new[] { sddl.Replace("O:BA", "O:LS"), sddl.Replace("D:P", "D:"),
            sddl.Replace("1201bf", "1301bf"), sddl.Replace("1201bf", "1200a9"),
            sddl.Replace(Task, "LS"), sddl.Replace("FA;;;SY", "FR;;;SY"), sddl.Replace("A;;0x", "A;ID;0x"),
            sddl + "(A;;FR;;;BU)", sddl.Replace("A;;FA;;;SY", "A;;FA;;;BA") })
            Check(!Digest.Acl(new RawSecurityDescriptor(wrong), Task));

        string key = new string('A', 43);
        using (var file = new MemoryStream())
        {
            Reject(file, key.Substring(1) + "B"); // Noncanonical final sextet.
            Reject(file, key + "\n");
            Digest.WriteDigest(file, key);
            Check(file.Length == 64 && Encoding.ASCII.GetString(file.ToArray()) == Reader.Hash(key));
            Reject(file, key);
        }
        return 0;
    }
}
