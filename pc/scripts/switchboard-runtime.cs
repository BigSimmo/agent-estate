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
    private const int DrainMs = 500;
    // The exchange refused the relay's credential or version. A restart cannot help.
    private const int Refused = 80;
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

    private static void ObserveFault(Task abandoned)
    {
        abandoned.ContinueWith(task => GC.KeepAlive(task.Exception),
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);
    }

    internal static async Task Pump(Stream source, Stream destination, Task stop = null)
    {
        var buffer = new byte[8192];
        while (stop == null || !stop.IsCompleted)
        {
            Task<int> reading = source.ReadAsync(buffer, 0, buffer.Length);
            if (stop != null && await Task.WhenAny(reading, stop).ConfigureAwait(false) == stop)
            {
                // Shutdown may abandon an idle read. A write already in progress must settle.
                ObserveFault(reading);
                return;
            }
            int count = await reading.ConfigureAwait(false);
            if (count == 0) return;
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
                {
                    ObserveFault(write);
                    throw new TimeoutException("Pipe write timed out");
                }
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

    internal static bool TransfersCompleted(Task upload, Task download, int timeoutMs = DrainMs)
    {
        Task transfers = Task.WhenAll(upload, download);
        try
        {
            if (transfers.Wait(timeoutMs)) return true;
            ObserveFault(transfers);
            return false;
        }
        catch (AggregateException) { return false; }
    }

    internal static int ExitStatus(bool desktop, bool cleanExit, int code, bool transferred = true)
    {
        if (cleanExit && code == 0) return transferred ? 0 : 1;
        if (cleanExit && !desktop && code == Refused) return Refused;
        return desktop ? 78 : 1;
    }

    internal static int ProbeChild(string credential)
    {
        var start = ChildStart(false, Environment.GetFolderPath(Environment.SpecialFolder.Windows), null);
        start.Arguments = "--no-addons \"" + Release + @"\vm\switchboard\pc-session.mjs" + "\" probe";
        if (Console.InputEncoding.GetPreamble().Length != 0) return 1;
        using (var child = Process.Start(start))
        {
            var output = child.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            var errors = child.StandardError.BaseStream.CopyToAsync(Stream.Null);
            WriteCredential(child.StandardInput.BaseStream, credential);
            child.StandardInput.Close();
            if (!child.WaitForExit(16000)) { child.Kill(); return 1; }
            return Task.WaitAll(new[] { output, errors }, 1000) && child.ExitCode == 79 ? 79 : 1;
        }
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
            var stopping = new TaskCompletionSource<bool>();
            child.Exited += delegate { exited.TrySetResult(true); };
            bool started = false;
            bool drained = false;
            Task upload = null;
            Task download = null;
            try
            {
                if (!child.Start()) return 1;
                started = true;
                var input = (FileStream)child.StandardInput.BaseStream;
                // Close the stdin handle without flushing if a write is stalled.
                using (var inputHandle = input.SafeFileHandle)
                {
                    try
                    {
                        child.EnableRaisingEvents = true;
                        ObserveFault(child.StandardError.BaseStream.CopyToAsync(Stream.Null));
                        if (desktop)
                        {
                            input.Write(Ready, 0, Ready.Length);
                            input.Flush();
                        }
                        else WriteCredential(input, credential);
                        credential = null;
                        upload = Pump(pipe, input, stopping.Task);
                        download = Pump(child.StandardOutput.BaseStream, pipe, stopping.Task);
                        var first = Task.WhenAny(upload, download, exited.Task).GetAwaiter().GetResult();
                        // An exiting child can still have bytes buffered on stdout.
                        drained = first != exited.Task || Task.WaitAny(new[] { download }, DrainMs) != -1;
                    }
                    finally
                    {
                        stopping.TrySetResult(true);
                        Close(pipe);
                    }
                }
            }
            catch (Exception) { if (!started) return ExitStatus(desktop, false, 1); }

            try
            {
                if (child.WaitForExit(CleanupMs))
                {
                    bool transferred = upload != null && download != null && TransfersCompleted(upload, download) && drained;
                    return ExitStatus(desktop, true, child.ExitCode, transferred);
                }
            }
            catch (Exception) { }
            try
            {
                child.Kill();
                child.WaitForExit(1000);
            }
            catch (Exception) { }
            return ExitStatus(desktop, false, 1);
        }
    }

    // Matches Permit.ReadAcl strict checks: protected DACL, Admin owner, Allow-only exact ACEs.
    internal static bool ReadImageAcl(RawSecurityDescriptor descriptor, out string desktop, out string task)
    {
        desktop = null;
        task = null;
        var acl = descriptor.DiscretionaryAcl;
        if (descriptor.Owner == null || descriptor.Owner.Value != "S-1-5-32-544" ||
            (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0 ||
            acl == null || acl.Count != 4) return false;

        bool seenAdmin = false, seenSystem = false;
        const int readExecute = (int)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
        foreach (GenericAce entry in acl)
        {
            var ace = entry as CommonAce;
            if (ace == null || ace.AceType != AceType.AccessAllowed || ace.AceFlags != AceFlags.None) return false;
            string sid = ace.SecurityIdentifier.Value;
            if (sid == "S-1-5-32-544")
            {
                if (seenAdmin || ace.AccessMask != (int)FileSystemRights.FullControl) return false;
                seenAdmin = true;
            }
            else if (sid == "S-1-5-18")
            {
                if (seenSystem || ace.AccessMask != (int)FileSystemRights.FullControl) return false;
                seenSystem = true;
            }
            else if (ace.AccessMask != readExecute) return false;
            else if (sid.StartsWith("S-1-5-21-", StringComparison.Ordinal) && sid.Split('-').Length == 8)
            {
                if (desktop != null) return false;
                desktop = sid;
            }
            else if (sid.StartsWith("S-1-5-87-", StringComparison.Ordinal) && sid.Split('-').Length == 9)
            {
                if (task != null) return false;
                task = sid;
            }
            else return false;
        }
        return seenAdmin && seenSystem && desktop != null && task != null;
    }

    private static int Main(string[] args)
    {
        try
        {
            if (!String.Equals(typeof(RuntimeHost).Assembly.Location, Image, StringComparison.OrdinalIgnoreCase) ||
                (File.GetAttributes(Image) & FileAttributes.ReparsePoint) != 0) return 1;
            var descriptor = new RawSecurityDescriptor(File.GetAccessControl(Image).GetSecurityDescriptorBinaryForm(), 0);
            string desktop;
            string task;
            if (!ReadImageAcl(descriptor, out desktop, out task)) return 1;
            using (var me = WindowsIdentity.GetCurrent())
            {
                if (args.Length == 1 && args[0] == "desktop" && me.User.Value == desktop &&
                    !new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator))
                {
                    if (!ReaderProof.ContainChildren()) return 1;
                    using (var pipe = TrialPipe.Serve(task)) return RelayChild(pipe, true, null);
                }
                bool trial = args.Length == 3 && args[2] == "trial";
                if ((!trial && args.Length != 2) || args[0] != "0" || me.User.Value != "S-1-5-19") return 1;
                string[] ids = args[1].Split(',');
                if ((ids.Length != 3 && ids.Length != 10) || ids[0] != task || !ReaderProof.ContainChildren()) return 1;
                using (var pipe = TrialPipe.Connect(task, desktop))
                    return trial ? RelayChild(pipe, false, Reader.Read(0, ids)) : ProbeChild(Reader.Read(0, ids));
            }
        }
        catch (Exception) { return 1; }
    }
}
