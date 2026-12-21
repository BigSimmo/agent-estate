// One-shot scheduled diagnostic. No output, persistent changes or message delivery.
internal static class ReaderProof
{
    public static int Main(string[] args)
    {
        int result = 60;
        try
        {
            if (args.Length != 2 || args[0].Length != 1 || args[0][0] < '0' || args[0][0] > '2')
                return result;
            Reader.Read(args[0][0] - '0', args[1].Split(','), code => result = code);
            return 0;
        }
        catch { return result; }
    }
}
