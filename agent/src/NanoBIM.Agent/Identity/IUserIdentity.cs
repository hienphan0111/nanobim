using System.Runtime.Versioning;
using System.Security.Principal;

namespace NanoBIM.Agent.Identity;

public interface IUserIdentity
{
    string GetUserSid();
}

public sealed class FixedUserIdentity(string sid) : IUserIdentity
{
    public string GetUserSid() => sid;
}

[SupportedOSPlatform("windows")]
public sealed class WindowsUserIdentity : IUserIdentity
{
    public string GetUserSid()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return identity.User!.Value;
    }
}
