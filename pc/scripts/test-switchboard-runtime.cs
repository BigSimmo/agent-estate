using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

// Compile with the runtime sources and /main:TestRuntime. No child or pipe is opened.
internal static class TestRuntime
{
    private sealed class BrokenWrite : MemoryStream
    {
        public override void Write(byte[] buffer, int offset, int count) { throw new IOException("Synthetic write failure"); }
    }

    private sealed class IdleRead : MemoryStream
    {
        internal readonly TaskCompletionSource<int> Pending = new TaskCompletionSource<int>();

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token)
        {
            return Pending.Task;
        }
    }

    private static void Require(bool value)
    {
        if (!value) throw new Exception("Runtime policy check failed");
    }

    public static void Main()
    {
        const string windows = @"C:\Windows";
        var desktop = RuntimeHost.ChildStart(true, windows, key => key == "USERPROFILE" ? @"C:\Users\Sample" : null);
        var relay = RuntimeHost.ChildStart(false, windows, key => { throw new Exception("Relay consulted environment"); });
        Require(desktop.FileName == @"C:\Program Files\nodejs\node.exe" && desktop.FileName == relay.FileName);
        const string arguments = "--no-addons \"C:\\Program Files\\SwitchboardTrial\\release1\\vm\\switchboard\\pc-session.mjs\" ";
        Require(desktop.Arguments == arguments + "desktop" && relay.Arguments == arguments + "relay");
        Require(!relay.UseShellExecute && relay.RedirectStandardInput && relay.RedirectStandardOutput && relay.RedirectStandardError);
        Require(desktop.EnvironmentVariables.Count == 3 && desktop.EnvironmentVariables["USERPROFILE"] == @"C:\Users\Sample");
        Require(relay.EnvironmentVariables.Count == 1 && relay.EnvironmentVariables["SystemRoot"] == windows);

        string fixture = new String('x', 41) + "-_";
        using (var bytes = new MemoryStream())
        {
            RuntimeHost.WriteCredential(bytes, fixture);
            Require(bytes.ToArray().SequenceEqual(Encoding.ASCII.GetBytes(fixture + "\n")));
            bool refused = false;
            try { RuntimeHost.WriteCredential(bytes, fixture + "\r"); }
            catch (ArgumentException) { refused = true; }
            Require(refused && bytes.Length == 44);
        }

        var payload = new byte[8201];
        for (int i = 0; i < payload.Length; i++) payload[i] = (byte)i;
        using (var input = new MemoryStream(payload))
        using (var output = new MemoryStream())
        {
            RuntimeHost.Pump(input, output).GetAwaiter().GetResult();
            Require(output.ToArray().SequenceEqual(payload));
        }
        using (var ready = new MemoryStream(Encoding.ASCII.GetBytes("READY\n{")))
        {
            Require(RuntimeHost.ReadReady(ready).GetAwaiter().GetResult());
            Require(ready.ReadByte() == '{');
        }
        using (var truncated = new MemoryStream(Encoding.ASCII.GetBytes("READY")))
            Require(!RuntimeHost.ReadReady(truncated).GetAwaiter().GetResult());

        using (var input = new MemoryStream(new byte[] { 1 }))
        using (var failed = new BrokenWrite())
        using (var idle = new IdleRead())
        {
            var stop = new TaskCompletionSource<bool>();
            Task failedPump = RuntimeHost.Pump(input, failed);
            Task idlePump = RuntimeHost.Pump(idle, Stream.Null, stop.Task);
            Require(!RuntimeHost.TransfersCompleted(idlePump, idlePump, 0));
            stop.SetResult(true);
            Require(idlePump.Wait(1000));
            idle.Pending.SetException(new IOException("Synthetic error after read abandonment"));
            Require(RuntimeHost.TransfersCompleted(idlePump, idlePump));
            bool uploadOk = RuntimeHost.TransfersCompleted(failedPump, idlePump, 3000);
            bool downloadOk = RuntimeHost.TransfersCompleted(idlePump, failedPump);
            Require(!uploadOk && !downloadOk && failedPump.IsFaulted);
            Require(RuntimeHost.ExitStatus(true, true, 0, uploadOk) == 1);
            Require(RuntimeHost.ExitStatus(false, true, 0, downloadOk) == 1);
        }

        Require(RuntimeHost.ExitStatus(true, true, 0) == 0);
        Require(RuntimeHost.ExitStatus(true, true, 78) == 78);
        Require(RuntimeHost.ExitStatus(true, true, 1) == 78);
        Require(RuntimeHost.ExitStatus(true, false, 0) == 78);
        Require(RuntimeHost.ExitStatus(false, false, 0) == 1);
        Require(RuntimeHost.ExitStatus(false, true, 80) == 80);
        Require(RuntimeHost.ExitStatus(false, true, 80, false) == 80);
        Require(RuntimeHost.ExitStatus(false, false, 80) == 1);
        Require(RuntimeHost.ExitStatus(true, true, 80) == 78);
        Console.WriteLine("PASS runtime invocation, credential framing, byte pump and exit policy");
    }
}
