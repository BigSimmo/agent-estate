using System;
using System.IO;
using System.Threading;

// Compile with switchboard-stop-pipe.cs and switchboard-pipe.cs, /main:TestStopPipe.
internal static class TestStopPipe
{
    private static void Require(bool condition)
    {
        if (!condition) throw new Exception("Synthetic stop pipe check failed");
    }

    public static void Main()
    {
        int calls = 0;
        var allow = new byte[] { 0x53, 0 };
        using (var pipe = new MemoryStream(allow)) StopPipe.ServeRequest(pipe, () => { calls++; return true; });
        Require(calls == 1 && allow[1] == 1);

        var blocked = new byte[] { 0x53, 1 };
        using (var pipe = new MemoryStream(blocked)) StopPipe.ServeRequest(pipe, () => false);
        Require(blocked[1] == 0);
        blocked[1] = 1;
        using (var pipe = new MemoryStream(blocked))
            StopPipe.ServeRequest(pipe, () => { throw new InvalidOperationException(); });
        Require(blocked[1] == 0);

        using (var pipe = new MemoryStream(new byte[] { 1, 0 }))
        {
            bool refused = false;
            try { StopPipe.ServeRequest(pipe, () => { calls++; return true; }); }
            catch (IOException) { refused = true; }
            Require(refused && calls == 1);
        }

        var roundTrip = new byte[] { 0, 1 };
        Require(StopPipe.Request(() => new MemoryStream(roundTrip), 5000) && roundTrip[0] == 0x53);
        Require(!StopPipe.Request(() => new MemoryStream(new byte[] { 0, 0 }), 5000));
        Require(!StopPipe.Request(() => new MemoryStream(new byte[] { 0, 2 }), 5000));
        Require(!StopPipe.Request(() => new MemoryStream(new byte[] { 0 }), 5000));
        Require(!StopPipe.Request(() => { Thread.Sleep(100); return new MemoryStream(roundTrip); }, 10));
        Require(!StopPipe.Clear(null, null, 0));

        Console.WriteLine("PASS synthetic stop pipe decision, fail-closed and deadline checks");
    }
}
