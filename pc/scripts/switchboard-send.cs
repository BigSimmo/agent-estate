using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.AccessControl;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

internal static class ScheduledSend
{
    const string Root = @"C:\Program Files\SwitchboardTrial";
    const string Release = Root + @"\release1";
    const string GuardDirectory = Release + @"\guards";
    const string SenderPaths = GuardDirectory + @"\sender-paths.txt";
    const int SlotMs = 3456000, OpeningMs = 300000, MaxElapsedMs = 110000;
#if CHECKED
    // Include the desktop checks and leave time for the reader within the four-minute task limit.
    const int ChildMs = 150000;
#else
    const int ChildMs = 115000;
#endif
    const int MaxReceiptBytes = 256;
    static readonly string[] Directions = { null, "hermes-local->openclaw-cloud", "openclaw-cloud->hermes-local" };
    static readonly Regex ReceiptShape = new Regex(
        @"\A\{""id"":""(?<id>trial-[0-9]{1,16}-[0-9]{1,2})"",""index"":(?<slot>[0-9]{1,2}),""direction"":""(?<direction>[a-z>\-]+)""," +
        @"""status"":""(?<status>answered|unresolved|cancelled|unconfirmed)"",""elapsedMs"":(?<elapsed>0|[1-9][0-9]{0,5})" +
        @"(?:,""startMs"":(?<begin>0|[1-9][0-9]{0,5}))?(?:,""endMs"":(?<end>0|[1-9][0-9]{0,5}))?\}\n\z",
        RegexOptions.CultureInvariant);

    static string Decimal(long number) { return number.ToString(CultureInfo.InvariantCulture); }

    internal static bool TrialStart(string text, out long start)
    {
        return Int64.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out start) &&
            start > 0 && start <= 9007199254740991L && text == Decimal(start);
    }

    internal static int SlotAt(int reader, long start, long now)
    {
        if ((reader != 1 && reader != 2) || start <= 0 || now < start) return -1;
        long delta = now - start;
        long slot = delta / SlotMs;
        return slot < 50 && slot % 2 == reader % 2 && delta % SlotMs < OpeningMs ? (int)slot : -1;
    }

    static long Now() { return (DateTime.UtcNow.Ticks - 621355968000000000L) / TimeSpan.TicksPerMillisecond; }

    internal static string[] ParsePaths(byte[] config)
    {
        if (config.Length > 1024) throw new InvalidOperationException();
        string[] lines = new UTF8Encoding(false, true).GetString(config).Replace("\r\n", "\n").Split('\n');
        if (lines.Length == 3 && lines[2].Length == 0) Array.Resize(ref lines, 2);
        if (lines.Length != 2 || String.Equals(lines[0], lines[1], StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException();
        foreach (string path in lines)
        {
            if (!Regex.IsMatch(path, @"\A[A-Za-z]:\\[^/:""<>|?*\x00-\x1f]+\z") || path.EndsWith("\\", StringComparison.Ordinal) ||
                !String.Equals(Path.GetFullPath(path), path, StringComparison.Ordinal)) throw new InvalidOperationException();
        }
        return lines;
    }

    internal static byte[] ReadPaths()
    {
        foreach (string directory in new[] { Release, GuardDirectory })
        {
            if ((File.GetAttributes(directory) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                throw new InvalidOperationException();
        }
        if ((File.GetAttributes(SenderPaths) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw new InvalidOperationException();
        using (var file = File.Open(SenderPaths, FileMode.Open, FileAccess.Read, FileShare.Read))
            return ReadBounded(file, 1024).GetAwaiter().GetResult();
    }

    internal static ProcessStartInfo ChildStart(int reader, long start, string windows, byte[] config, Func<string, string> environment)
    {
        var child = RuntimeHost.ChildStart(false, windows, null);
#if CHECKED
        child.Arguments = "--no-addons \"" + Root + @"\pc-send-checked.mjs" + "\" " +
            Decimal(reader) + " " + Decimal(start);
#else
        string[] paths = ParsePaths(config);
        child.Arguments = "--no-addons \"" + Release + @"\vm\switchboard\pc-send.mjs" + "\" " +
            Decimal(reader) + " " + Decimal(start);
        string[] names = { "HERMES_ESTOP_PATH", "HERMES_AGENT_PAUSE_DIR" };
        for (int i = 0; i < names.Length; i++)
        {
            string value = environment(names[i]);
            if (!String.IsNullOrEmpty(value) && !String.Equals(value, paths[i], StringComparison.Ordinal))
                throw new InvalidOperationException();
            child.EnvironmentVariables[names[i]] = paths[i];
        }
        foreach (string name in new[] { "HARDSTOPS_STRICT", "ESTOP_EDGE_REQUIRED" })
        {
            string value = environment(name);
            if (!String.IsNullOrEmpty(value) && value != "0") throw new InvalidOperationException();
        }
#endif
        return child;
    }

    static int Timing(Group group) { return group.Success ? Int32.Parse(group.Value, CultureInfo.InvariantCulture) : -1; }

    internal static bool Receipt(byte[] bytes, int reader, long start, int slot)
    {
        if (bytes.Length > MaxReceiptBytes || slot < 0 || slot >= 50 || (reader != 1 && reader != 2) ||
            slot % 2 != reader % 2) return false;
        var match = ReceiptShape.Match(Encoding.ASCII.GetString(bytes));
        if (!match.Success || match.Groups["id"].Value != "trial-" + Decimal(start) + "-" + Decimal(slot) ||
            match.Groups["slot"].Value != Decimal(slot) || match.Groups["direction"].Value != Directions[reader]) return false;
        int begin = Timing(match.Groups["begin"]), end = Timing(match.Groups["end"]);
        return Timing(match.Groups["elapsed"]) <= MaxElapsedMs && begin <= MaxElapsedMs && end <= MaxElapsedMs &&
            (match.Groups["status"].Value != "answered" || (begin >= 0 && end >= begin));
    }

    internal static async Task<byte[]> ReadBounded(Stream stream, int limit)
    {
        var buffer = new byte[limit + 1];
        int count = 0;
        while (count <= limit)
        {
            int read = await stream.ReadAsync(buffer, count, buffer.Length - count).ConfigureAwait(false);
            if (read == 0)
            {
                Array.Resize(ref buffer, count);
                return buffer;
            }
            count += read;
        }
        throw new IOException();
    }

    static byte[] Run(int reader, long start, string credential)
    {
        if (Console.InputEncoding.GetPreamble().Length != 0) throw new InvalidOperationException();
#if CHECKED
        var launch = ChildStart(reader, start, Environment.GetFolderPath(Environment.SpecialFolder.Windows), null, null);
#else
        var launch = ChildStart(reader, start, Environment.GetFolderPath(Environment.SpecialFolder.Windows), ReadPaths(),
            Environment.GetEnvironmentVariable);
#endif
        using (var child = new Process { StartInfo = launch })
        {
            if (!child.Start()) throw new InvalidOperationException();
            try
            {
                var clock = Stopwatch.StartNew();
                var stdout = ReadBounded(child.StandardOutput.BaseStream, MaxReceiptBytes);
                var stderr = ReadBounded(child.StandardError.BaseStream, 0);
                var stdin = Task.Run(delegate {
                    using (Stream input = child.StandardInput.BaseStream) RuntimeHost.WriteCredential(input, credential);
                });
                if (!Task.WaitAll(new Task[] { stdin, stdout, stderr }, ChildMs) ||
                    !child.WaitForExit(Math.Max(0, ChildMs - (int)clock.ElapsedMilliseconds)) || child.ExitCode != 0)
                    throw new InvalidOperationException();
                return stdout.Result;
            }
            finally
            {
                if (!child.HasExited)
                {
                    try { child.Kill(); }
                    catch (InvalidOperationException) { }
                    child.WaitForExit(1000);
                }
            }
        }
    }

    static int Main(string[] args)
    {
        int result = 60;
        try
        {
            long start;
            if (args.Length != 3 || (args[0] != "1" && args[0] != "2") || !TrialStart(args[2], out start)) return result;
            int reader = args[0][0] - '0';
            int slot = SlotAt(reader, start, Now());
            if (slot < 0) return 0;
            if (!ReaderProof.ContainChildren()) return 74;
            string[] ids = args[1].Split(',');
            string credential = Reader.Read(reader, ids, code => result = code);

            result = 75;
            string path = Path.Combine(Root, "slot-" + Decimal(slot) + ".json");
            if ((File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return result;
            // The protected parent is verified by Reader. Hold this slot exclusively through submission.
            using (var file = File.Open(path, FileMode.Open, FileAccess.Write, FileShare.None))
            {
                if (!Digest.Acl(new RawSecurityDescriptor(file.GetAccessControl().GetSecurityDescriptorBinaryForm(), 0),
                    ids[reader])) return result;
                if (file.Length != 0 || SlotAt(reader, start, Now()) != slot) return 0;

                result = 76;
                byte[] output = Run(reader, start, credential);
                if (output.Length == 0) return 0;
                if (!Receipt(output, reader, start, slot)) return result;
                file.Write(output, 0, output.Length);
                file.Flush(true);
            }
            return 0;
        }
        catch { return result; }
    }
}
