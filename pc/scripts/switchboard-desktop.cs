using System;
using System.IO;

internal static class Desktop
{
    internal static int Exchange(Stream pipe, bool desktop)
    {
        const byte challenge = 0x41;
        const byte response = 0x42;
        const byte receipt = 0x43;

        try
        {
            if (desktop)
            {
                TrialPipe.ExpectByte(pipe, challenge);
                TrialPipe.WriteByte(pipe, response);
                TrialPipe.ExpectByte(pipe, receipt);
            }
            else
            {
                TrialPipe.WriteByte(pipe, challenge);
                TrialPipe.ExpectByte(pipe, response);
                TrialPipe.WriteByte(pipe, receipt);
            }
            return 0;
        }
        catch (IOException) { return 1; }
        catch (TimeoutException) { return 1; }
        catch (ObjectDisposedException) { return 1; }
    }
}
