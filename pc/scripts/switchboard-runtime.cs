using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

internal static class RuntimeHost
{
    private const string Install = @"C:\Program Files\SwitchboardTrial";
    private const string ProgramFiles = @"C:\Program Files";
    private const string Image = Install + @"\SwitchboardSession.exe";
    private const string Release = Install + @"\release1";
    private const int CleanupMs = 6500;
    private const int ReadyMs = 90000;
    private const int WriteMs = 5000;
    private static readonly byte[] Ready = Encoding.ASCII.GetBytes("READY\n");

    internal static ProcessStartInfo ChildStart(bool desktop, string windows, Func<string, string> environment)
    {
        var start = new ProcessStartInfo(ProgramFiles + @"\nodejs\node.exe",
            "--no-addons \"" + Release + @"\vm\switchboard\pc-session.mjs" + "\" " + (desktop ? "desktop" : "relay"))
        {
            WorkingDirectory = Release,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        var env = start.EnvironmentVariables;
        env.Clear();
        env["SystemRoot"] = windows;
        if (desktop)
        {
            env["ProgramFiles"] = ProgramFiles;
            foreach (string key in new[] { "USERPROFILE", "LOCALAPPDATA", "APPDATA", "USERNAME", "TEMP", "TMP",
                "ProgramData", "HARDSTOPS_STRICT", "ESTOP_EDGE_REQUIRED", "HERMES_ESTOP_PATH", "HERMES_AGENT_PAUSE_DIR" })
            {
                string value = environment(key);
                if (!String.IsNullOrEmpty(value)) env[key] = value;
            }
        }
        return start;
    }

    internal static void WriteCredential(Stream input, string credential)
    {
        if (credential == null || !Regex.IsMatch(credential, @"\A[A-Za-z0-9_-]{43}\z"))
            throw new ArgumentException("Invalid relay credential frame");
        var frame = new byte[44];
        try
        {
            Encoding.ASCII.GetBytes(credential, 0, 43, frame, 0);
            frame[43] = 10;
            input.Write(frame, 0, frame.Length);
            input.Flush();
        }
        finally { Array.Clear(frame, 0, frame.Length); }
    }

    internal static async Task Pump(Stream source, Stream destination)
    {
        var buffer = new byte[8192];
        int read;
        while ((read = await source.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) != 0)
        {
            int count = read;
            // Framework FileStream.FlushAsync waits for the OS pipe buffers to drain.
            // Flush only the managed buffer, with a deadline even on synchronous stdio.
            Task write = Task.Run(delegate
            {
                destination.Write(buffer, 0, count);
                destination.Flush();
            });
            using (var deadline = new CancellationTokenSource())
            {
                if (await Task.WhenAny(write, Task.Delay(WriteMs, deadline.Token)).ConfigureAwait(false) != write)
                    throw new TimeoutException("Pipe write timed out");
                deadline.Cancel();
            }
            await write.ConfigureAwait(false);
        }
    }

    private static void Close(Stream stream)
    {
        try { stream.Dispose(); }
        catch (IOException) { }
    }

    internal static async Task<bool> ReadReady(Stream pipe)
    {
        var buffer = new byte[Ready.Length];
        int offset = 0;
        while (offset < buffer.Length)
        {
            int read = await pipe.ReadAsync(buffer, offset, buffer.Length - offset).ConfigureAwait(false);
            if (read == 0) return false;
            offset += read;
        }
        return buffer.SequenceEqual(Ready);
    }

    internal static int ExitStatus(bool desktop, bool cleanExit, int code)
    {
        if (cleanExit && code == 0) return 0;
        return desktop ? 78 : 1;
    }

    private static int RelayChild(Stream pipe, bool desktop, string credential)
    {
        var start = ChildStart(desktop, Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            Environment.GetEnvironmentVariable);
        // Framework Process.Start auto-flushes a StreamWriter using Console.InputEncoding.
        // A code page with a preamble would put bytes before the first frame.
        if (Console.InputEncoding.GetPreamble().Length != 0) return 1;
        if (desktop)
        {
            // The desktop's own short dial timer starts only when the relay is ready.
            var ready = ReadReady(pipe);
            if (!ready.Wait(ReadyMs) || !ready.Result) return 1;
        }
        using (var child = new Process { StartInfo = start })
        {
            var exited = new TaskCompletionSource<bool>();
            child.Exited += delegate { exited.TrySetResult(true); };
            try
            {
                if (!child.Start()) return 1;
                child.EnableRaisingEvents = true;
                child.StandardError.BaseStream.CopyToAsync(Stream.Null);
                var input = (FileStream)child.StandardInput.BaseStream;
                // Close the stdin handle without flushing if a write is stalled.
                var inputHandle = input.SafeFileHandle;
                bool writeTimedOut;
                try
                {
                    if (desktop)
                    {
                        input.Write(Ready, 0, Ready.Length);
                        input.Flush();
                    }
                    else WriteCredential(input, credential);
                    credential = null;
                    Task upload = Pump(pipe, input);
                    Task download = Pump(child.StandardOutput.BaseStream, pipe);
                    var first = Task.WhenAny(upload, download, exited.Task).GetAwaiter().GetResult();
                    // An exiting child can still have bytes buffered on stdout.
                    if (first == exited.Task) Task.WaitAny(new[] { download }, 500);
                    writeTimedOut = first.IsFaulted && first.Exception.GetBaseException() is TimeoutException;
                }
                finally
                {
                    Close(pipe);
                    inputHandle.Dispose();
                }
                if (child.WaitForExit(CleanupMs))
                {
                    int status = ExitStatus(desktop, true, child.ExitCode);
                    return status == 0 && writeTimedOut ? 1 : status;
                }
                try { child.Kill(); }
                catch (InvalidOperationException) { }
                child.WaitForExit(1000);
            }
            catch (Exception) { }
            return ExitStatus(desktop, false, 1);
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            if (!String.Equals(typeof(RuntimeHost).Assembly.Location, Image, StringComparison.OrdinalIgnoreCase)) return 1;
            var rules = File.GetAccessControl(Image).GetAccessRules(true, false, typeof(SecurityIdentifier))
                .Cast<FileSystemAccessRule>().Select(rule => rule.IdentityReference.Value).ToArray();
            string desktop = rules.Single(id => id.StartsWith("S-1-5-21-", StringComparison.Ordinal));
            string task = rules.Single(id => id.StartsWith("S-1-5-87-", StringComparison.Ordinal));
            using (var me = WindowsIdentity.GetCurrent())
            {
                if (args.Length == 1 && args[0] == "desktop" && me.User.Value == desktop &&
                    !new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator))
                {
                    if (!ReaderProof.ContainChildren()) return 1;
                    using (var pipe = TrialPipe.Serve(task)) return RelayChild(pipe, true, null);
                }
                if (args.Length != 2 || args[0] != "0" || me.User.Value != "S-1-5-19") return 1;
                string[] ids = args[1].Split(',');
                if (ids.Length != 3 || ids[0] != task || !ReaderProof.ContainChildren()) return 1;
                using (var pipe = TrialPipe.Connect(task, desktop))
                    return RelayChild(pipe, false, Reader.Read(0, ids));
            }
        }
        catch (Exception) { return 1; }
    }
}
