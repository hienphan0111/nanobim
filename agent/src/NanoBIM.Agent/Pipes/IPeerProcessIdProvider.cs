using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Microsoft.Win32.SafeHandles;

namespace NanoBIM.Agent.Pipes;

public interface IPeerProcessIdProvider
{
    int? GetClientProcessId(NamedPipeServerStream stream);
}

public sealed class NullPeerProcessIdProvider : IPeerProcessIdProvider
{
    public int? GetClientProcessId(NamedPipeServerStream stream) => null;
}

[SupportedOSPlatform("windows")]
public sealed partial class WindowsPeerProcessIdProvider : IPeerProcessIdProvider
{
    public int? GetClientProcessId(NamedPipeServerStream stream)
    {
        try
        {
            return GetNamedPipeClientProcessId(stream.SafePipeHandle, out var pid) ? (int)pid : null;
        }
        catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or IOException)
        {
            return null;
        }
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint clientProcessId);
}
