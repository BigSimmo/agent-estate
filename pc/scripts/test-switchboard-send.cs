using System;
using System.IO;
using System.Text;

// Compile with /main:TestScheduledSend with and without /define:CHECKED. No files, processes or actual readers.
internal static class TestScheduledSend
{
    const long Start = 1800000000000L;
    const int SlotMs = 3456000;

    static void Check(bool valid)
    {
        if (!valid) throw new Exception("Synthetic sender check failed.");
    }

    static void Reject(Action action)
    {
        try { action(); }
        catch (InvalidOperationException) { return; }
        catch (IOException) { return; }
        throw new Exception("Synthetic sender rejection failed.");
    }

    static bool Receipt(string line, int reader = 2, int slot = 0)
    {
        return ScheduledSend.Receipt(Encoding.ASCII.GetBytes(line), reader, Start, slot);
    }

    static int Main()
    {
        long start;
        Check(ScheduledSend.TrialStart("1800000000000", out start) && start == Start);
        foreach (string bad in new[] { "0", "018", "18\n", "+18", " 18", "1e9", "9007199254740992" })
            Check(!ScheduledSend.TrialStart(bad, out start));
        Check(ScheduledSend.SlotAt(2, Start, Start) == 0);
        Check(ScheduledSend.SlotAt(2, Start, Start + 299999) == 0);
        Check(ScheduledSend.SlotAt(2, Start, Start + 300000) == -1);
        Check(ScheduledSend.SlotAt(1, Start, Start) == -1);
        Check(ScheduledSend.SlotAt(1, Start, Start + SlotMs) == 1);
        Check(ScheduledSend.SlotAt(1, Start, Start + 49L * SlotMs) == 49);
        Check(ScheduledSend.SlotAt(2, Start, Start + 50L * SlotMs) == -1);
        Check(ScheduledSend.OwnedSlot(2, Start, Start + 300000) == 0);
        Check(ScheduledSend.OwnedSlot(1, Start, Start + 300000) == -1);
        Check(ScheduledSend.OwnedSlot(2, Start, Start + 50L * SlotMs) == -1);

        const string marker = @"C:\fixture\stop", pauses = @"C:\fixture\pauses";
#if CHECKED
        var child = ScheduledSend.ChildStart(2, Start, @"C:\Windows", null, name => { throw new Exception("Unexpected environment lookup"); });
        Check(child.Arguments == "--no-addons \"C:\\Program Files\\SwitchboardTrial\\pc-send-checked.mjs\" 2 1800000000000");
        Check(child.EnvironmentVariables.Count == 1 && child.EnvironmentVariables["SystemRoot"] == @"C:\Windows");
#else
        byte[] config = Encoding.UTF8.GetBytes(marker + "\n" + pauses + "\n");
        var child = ScheduledSend.ChildStart(2, Start, @"C:\Windows", config, name => null);
        Check(child.Arguments == "--no-addons \"C:\\Program Files\\SwitchboardTrial\\release1\\vm\\switchboard\\pc-send.mjs\" 2 1800000000000");
        Check(child.EnvironmentVariables.Count == 3 && child.EnvironmentVariables["HERMES_ESTOP_PATH"] == marker &&
            child.EnvironmentVariables["HERMES_AGENT_PAUSE_DIR"] == pauses);
        Reject(() => ScheduledSend.ChildStart(2, Start, @"C:\Windows", config, name => name == "HARDSTOPS_STRICT" ? "1" : null));
        Reject(() => ScheduledSend.ChildStart(2, Start, @"C:\Windows", config, name => name == "HERMES_ESTOP_PATH" ? pauses : null));
#endif
        Check(ScheduledSend.ParsePaths(Encoding.UTF8.GetBytes(marker + "\r\n" + pauses))[1] == pauses);
        foreach (string bad in new[] { marker, marker + "\n" + marker, marker + "\n" + pauses + "\n\n",
            "\uFEFF" + marker + "\n" + pauses, "relative\n" + pauses, @"C:\fixture\..\stop" + "\n" + pauses,
            marker + "\n" + pauses + "\\", marker + "\n" + pauses + ":other" })
            Reject(() => ScheduledSend.ParsePaths(Encoding.UTF8.GetBytes(bad)));
        Reject(() => ScheduledSend.ParsePaths(new byte[1025]));

        string valid = "{\"id\":\"trial-1800000000000-0\",\"index\":0,\"direction\":\"openclaw-cloud->hermes-local\","
            + "\"status\":\"answered\",\"elapsedMs\":110000,\"spawned_ms\":1,\"answered_ms\":2,\"cpu_pct\":100,\"free_mb\":2048}\n";
        Check(Receipt(valid));
        Check(Receipt(valid.Replace("\"answered\"", "\"answered_wrong\"")));
        Check(Receipt(valid.Replace(",\"cpu_pct\":100,\"free_mb\":2048", "")));
        Check(Receipt(valid.Replace("\"answered\"", "\"unresolved:host_unavailable\"").Replace(",\"answered_ms\":2", "")));
        Check(Receipt(valid.Replace("\"answered\"", "\"not_sent:stopped\"").Replace(",\"spawned_ms\":1,\"answered_ms\":2", "")));
        foreach (string status in new[] { "not_sent:window_closed", "not_sent:credential_failed", "unresolved:unconfirmed" })
            Check(ScheduledSend.Receipt(ScheduledSend.Record(2, Start, 0, status, 999999), 2, Start, 0));
        Check(!Receipt(valid, 1, 0));
        Check(!Receipt(valid, 2, 2));
        foreach (string bad in new[] { valid + valid, valid.Replace("110000", "110001"), valid.Replace("110000", "011"),
            valid.Replace("\"answered_ms\":2", "\"answered_ms\":0"), valid.Replace(",\"spawned_ms\":1", ""), valid.TrimEnd(),
            valid.Replace("\"answered_ms\":2", "\"answered_ms\":2,\"answer\":\"fixture\""),
            valid.Replace("\"answered\"", "\"unresolved:timeout\""), valid.Replace("\"answered\"", "\"unresolved\""),
            valid.Replace("\"answered\"", "\"unresolved:Free text\""), valid.Replace("\"cpu_pct\":100", "\"cpu_pct\":101"),
            valid.Replace("\"answered\"", "\"not_sent:other\"").Replace(",\"spawned_ms\":1,\"answered_ms\":2", ""),
            valid.Replace("\"elapsedMs\":110000", "\"elapsedMs\":110000,\"elapsedMs\":110000") })
            Check(!Receipt(bad));

        using (var input = new MemoryStream(new byte[] { 1, 2 }))
            Check(ScheduledSend.ReadBounded(input, 2).GetAwaiter().GetResult().Length == 2);
        using (var input = new MemoryStream(new byte[] { 1 }))
            Reject(() => ScheduledSend.ReadBounded(input, 0).GetAwaiter().GetResult());
        return 0;
    }
}
