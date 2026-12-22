using System;
using System.IO;
using System.Linq;
using System.Text;

// Compile with the runtime sources and /main:TestRuntime. No child or pipe is opened.
internal static class TestRuntime
{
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

        Require(RuntimeHost.ExitStatus(true, true, 0) == 0);
        Require(RuntimeHost.ExitStatus(true, true, 78) == 78);
        Require(RuntimeHost.ExitStatus(true, true, 1) == 78);
        Require(RuntimeHost.ExitStatus(true, false, 0) == 78);
        Require(RuntimeHost.ExitStatus(false, false, 0) == 1);
        Console.WriteLine("PASS runtime invocation, credential framing, byte pump and exit policy");
    }
}
