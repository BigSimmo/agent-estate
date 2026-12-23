using System;
using System.Runtime.InteropServices;

// One-shot scheduled diagnostic. No output or message delivery.
internal static class ReaderProof
{
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr Min, Max;
        public uint Processes;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int info, ref Limits limits, int size);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    // A single non-inheritable handle is owned for the process lifetime. The OS
    // closes it on exit, including forced termination by Task Scheduler.
    internal static bool ContainChildren()
    {
        var job = CreateJobObject(IntPtr.Zero, null);
        var limits = new Limits { Flags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        return job != IntPtr.Zero &&
            SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) &&
            AssignProcessToJobObject(job, GetCurrentProcess());
    }

    public static int Main(string[] args)
    {
        int result = 60;
        try
        {
            if (args.Length != 2 || args[0].Length != 1 || args[0][0] < '0' || args[0][0] > '9')
                return result;
            int index = args[0][0] - '0';
            string[] ids = args[1].Split(',');
            if ((ids.Length != 3 && ids.Length != 10) || index >= ids.Length)
                return result;
            if (!ContainChildren()) return 74;
            Reader.Read(index, ids, code => result = code);
            return 0;
        }
        catch { return result; }
    }
}
