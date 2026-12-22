using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

// The verified channel carries one fixed request byte and one decision byte.
internal static class StopPipe
{
    private const byte Challenge = 0x53;
    private const byte Allow = 1;
    private const byte Stop = 0;
    private const int DeadlineMs = 5000;

    internal static void ServeOnce(string taskSid, int sender, Func<bool> check)
    {
        if (sender != 1 && sender != 2) throw new ArgumentOutOfRangeException("sender");
        using (var pipe = TrialPipe.Serve(taskSid, sender)) ServeRequest(pipe, check);
    }

    internal static void ServeRequest(Stream pipe, Func<bool> check)
    {
        TrialPipe.ExpectByte(pipe, Challenge);
        bool clear;
        try { clear = check(); }
        catch (Exception) { clear = false; }
        TrialPipe.WriteByte(pipe, clear ? Allow : Stop);
    }

    internal static bool Clear(string taskSid, string desktopSid, int sender)
    {
        return (sender == 1 || sender == 2) &&
            Request(delegate { return TrialPipe.Connect(taskSid, desktopSid, sender); }, DeadlineMs);
    }

    internal static bool Request(Func<Stream> connect, int timeoutMs)
    {
        var clock = Stopwatch.StartNew();
        var closed = Stream.Null;
        Stream active = null;
        Task<bool> result = Task.Run(delegate
        {
            try
            {
                if (clock.ElapsedMilliseconds >= timeoutMs) return false;
                var pipe = connect();
                if (Interlocked.CompareExchange(ref active, pipe, null) != null)
                {
                    Close(pipe);
                    return false;
                }
                try
                {
                    if (clock.ElapsedMilliseconds >= timeoutMs) return false;
                    TrialPipe.WriteByte(pipe, Challenge);
                    TrialPipe.ExpectByte(pipe, Allow);
                    return clock.ElapsedMilliseconds < timeoutMs;
                }
                finally { Close(Interlocked.Exchange(ref active, closed)); }
            }
            catch (Exception) { return false; }
        });

        int left = (int)Math.Max(0, timeoutMs - clock.ElapsedMilliseconds);
        if (result.Wait(left)) return result.Result && clock.ElapsedMilliseconds < timeoutMs;
        // A connection still authenticating will see the sentinel and close when it returns.
        Close(Interlocked.Exchange(ref active, closed));
        return false;
    }

    private static void Close(Stream pipe)
    {
        if (pipe == null || pipe == Stream.Null) return;
        try { pipe.Dispose(); }
        catch (Exception) { }
    }
}
