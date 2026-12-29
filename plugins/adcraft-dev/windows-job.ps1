param([Parameter(Mandatory)][string]$Node, [Parameter(Mandatory)][string]$Script, [switch]$Cli)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()

# Like Codex, own the only handle to a kill-on-close job without breakaway.
# Terminating this host ends the MCP server and any descendants still in the job.
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class HostJob {
    [StructLayout(LayoutKind.Sequential)] struct Basic {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Extended {
        public Basic Limits;
        public ulong Read, Write, Other, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

    public static void Enter() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        Extended info = new Extended();
        info.Limits.Flags = 0x2000;
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(Extended))) ||
            !AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
    }
}
"@
[HostJob]::Enter()
if ($Cli) {
    & $Node $Script start --json --wait-seconds 8
} else {
    & $Node $Script mcp
}
exit $LASTEXITCODE
