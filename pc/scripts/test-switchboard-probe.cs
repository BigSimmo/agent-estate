using System;
using System.IO;
class ProbeTest {
    static void Expect(bool ok) { if (!ok) throw new Exception("Expected denial"); }
    static int Main() {
        string[] ids = { "S-1-5-87-1-2-3-4-1", "S-1-5-87-1-2-3-4-2", "S-1-5-87-1-2-3-4-3" };
        for (int i=0;i<3;i++) {
            Expect(Probe.Identity(i, ids, "S-1-5-19", new []{ "S-1-5-11", ids[i] }));
            Expect(!Probe.Identity(i, ids, "S-1-5-19", ids));
            Expect(!Probe.Identity(i, ids, "S-1-5-19", new []{ids[(i+1)%3]}));
            Expect(!Probe.Identity(i, ids, "S-1-5-18", new []{ids[i]}));
            int calls=0;
            Expect(Probe.Rights(i, delegate(int j, FileAccess mode) {
                calls++;
                if (j!=i || mode!=FileAccess.Read) throw new UnauthorizedAccessException();
            }));
            Expect(calls==6);
            Expect(!Probe.Rights(i, delegate { }));
            Expect(!Probe.Rights(i, delegate { throw new UnauthorizedAccessException(); }));
            try { Probe.Rights(i, delegate { throw new FileNotFoundException(); }); return 2; }
            catch(FileNotFoundException) {}
        }
        Console.WriteLine("PASS: 3 identities, wrong user, wrong/extra groups, all 18 opens, overgrant, missing marker.");
        return 0;
    }
}
