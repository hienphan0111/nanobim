using System.Diagnostics;
using System.Runtime.Versioning;

namespace NanoBIM.Agent.Pipes;

public interface ISessionGuard
{
    bool IsAllowed();
}

public sealed class AlwaysAllowSessionGuard : ISessionGuard
{
    public bool IsAllowed() => true;
}

[SupportedOSPlatform("windows")]
public sealed class WindowsSessionGuard : ISessionGuard
{
    public bool IsAllowed()
    {
        using var process = Process.GetCurrentProcess();
        return process.SessionId != 0;
    }
}
