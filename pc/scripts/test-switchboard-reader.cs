// Framework C# 5. Compile with the reader and Probe using /main:TestReader.
// No OS identity, filesystem, DPAPI, process or account operations in these fixtures.
using System;
using System.Security.AccessControl;

internal static class TestReader
{
    const string Role = "S-1-5-87-100-101-102-103-104";
    const string Admin = "O:BAG:SYD:P(A;;FA;;;BA)(A;;FA;;;SY)";
    const string Config = "O:BAG:SYD:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;" + Role + ")(A;OICI;RC;;;S-1-3-4)";
    static int checks;

    static void Check(bool ok)
    {
        if (!ok) throw new Exception("synthetic assertion failed");
        checks++;
    }

    static void Reject(Action action)
    {
        try { action(); }
        catch { checks++; return; }
        throw new Exception("unexpected acceptance");
    }

    static int Main()
    {
        Check(Reader.FailureCode("rate limit reached") == 81);
        Check(Reader.FailureCode("expired account") == 82);
        Check(Reader.FailureCode("connection refused") == 83);
        Check(Reader.FailureCode("access is denied") == 84);
        Check(Reader.FailureCode("other") == 85);
        try
        {
            string bin = Admin + "(A;;0x1200a9;;;" + Role + ")";
            Check(Reader.Acl(new RawSecurityDescriptor(bin), Role, false, false, false));
            Check(Reader.Acl(new RawSecurityDescriptor(Config), Role, true, true, false));
            Check(Reader.Acl(new RawSecurityDescriptor(Admin + "(A;;0x1200a9;;;LS)"), "S-1-5-19", false, true, false));
            foreach (string bad in new[] { bin.Replace("O:BA", "O:LS"), bin.Replace("D:P", "D:"),
                bin.Replace("1200a9", "1301bf"), bin.Replace(Role, "LS"), bin + "(A;;FR;;;BU)",
                bin.Replace("A;;0x", "A;ID;0x"), bin.Replace("A;;0x", "D;;0x") })
                Check(!Reader.Acl(new RawSecurityDescriptor(bad), Role, false, false, false));
            Check(!Reader.Acl(new RawSecurityDescriptor(Config.Replace("OICI", "OI")), Role, true, true, false));
            Check(!Reader.Acl(new RawSecurityDescriptor(Config), Role, true, true, true));
            string file = Config.Replace("D:P", "D:").Replace("OICI", "ID").Replace("O:BA", "O:LS");
            Check(Reader.Acl(new RawSecurityDescriptor(file), Role, true, false, true));
            Check(!Reader.Acl(new RawSecurityDescriptor(file.Replace("(A;ID;RC;;;S-1-3-4)", "")), Role, true, false, true));
            Check(!Reader.Acl(new RawSecurityDescriptor(file.Replace(";RC;", ";WD;")), Role, true, false, true));
            Check(!Reader.Acl(new RawSecurityDescriptor(file.Replace("O:LS", "O:BU")), Role, true, false, true));
            Check(!Reader.Acl(new RawSecurityDescriptor(Config.Replace("(A;OICI;RC;;;S-1-3-4)", "")), Role, true, true, false));
            Check(Reader.Acl(new RawSecurityDescriptor(file.Replace(";ID;", ";OICIID;")), Role, true, true, true));
            Check(!Reader.Acl(new RawSecurityDescriptor(file.Replace(";ID;", ";;")), Role, true, false, true));

            string key = new string('K', 43), vault = new string('v', 26), item = new string('i', 26);
            string token = "ops_" + new string('t', 40);
            string record = "{\"token\":\"" + token + "\",\"vault\":\"" + vault + "\",\"item\":\"" + item
                + "\",\"sha256\":\"" + Reader.Hash(key) + "\"}";
            string list = "[{\"id\":\"" + vault + "\",\"name\":\"Switchboard - PC Host\"}]";
            int calls = 0;
            Func<string,string,string> fake = (credential, command) => {
                Check(credential == token && !command.Contains(token) && !command.Contains(key));
                if (++calls == 1) { Check(command == "vault list --format=json"); return list; }
                Check(command == "read op://" + vault + "/" + item + "/password --no-newline");
                return key;
            };
            Check(Reader.Verify(0, record, fake) == key && calls == 2);
            foreach (string invalid in new[] { "[]", "null", "{}", list.Replace("PC Host", "Hermes Local"),
                list.Replace(vault, item), list.Replace("]", ",{}]") })
            {
                int reads = 0;
                Reject(() => Reader.Verify(0, record, (t,c) => { reads++; return invalid; }));
                Check(reads == 1);
            }
            foreach (string bad in new[] {record.Replace(item, "../"), record.Replace(vault, "x"),
                record.Replace("ops_", "bad_"), record.Replace(Reader.Hash(key), "00"), "{}"})
            {
                int reads = 0;
                Reject(() => Reader.Verify(0, bad, (t,c) => { reads++; return list; }));
                Check(reads == 0);
            }
            foreach (string bad in new[] { new string('B',43), key + "\n", key.Substring(1), key.Substring(1) + "=" })
                Reject(() => Reader.Verify(0, record, (t,c) => c.StartsWith("vault") ? list : bad));
            Reject(() => Reader.Verify(3, record, fake));
            Console.WriteLine("PASS synthetic reader checks: " + checks);
            return 0;
        }
        catch { Console.Error.WriteLine("Synthetic reader failed after " + checks + " checks."); return 1; }
    }
}
